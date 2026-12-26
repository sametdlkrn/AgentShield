import path from "node:path";
import fs from "../utils/files";
import { withHonestGit } from "../git/workingTree";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { copyCommit, ProjectCopy, replaceInCopy } from "./originalTests";
import { matchesAnyPath } from "./pathMatcher";
import { findTestChanges, TestFileVersions, TestFinding } from "./testChanges";
import { parseTestCases } from "./testCases";
import { commandWords, runsTestFiles } from "./testCommands";
import { CODE_FILE, isPackageManifest, isTestConfig, isTestFile, isTestRelated, restoreTestSettings } from "./testFiles";
import type { ReportCheck } from "./report";
import { AgentTask, CommandEvidence } from "./types";

export interface RegressionResult {
  status: "passed" | "failed" | "missing";
  detail: string;
}

export interface BehaviorLink {
  text: string;
  /** Paths or globs of the tests that show the behavior. */
  tests: string[];
  /** Acceptance command that tests it. Every command counts when this is absent. */
  command?: string;
}

export interface CommandRegression extends RegressionResult {
  command: string;
  /** The command does not pass on the starting commit either. */
  failedBefore?: boolean;
  /** The command passes even when every test file fails, so its exit code shows nothing. */
  ignoresFailures?: boolean;
  /** The command is no test command, and it passes even when every test file fails. */
  runsNoTests?: boolean;
  /** Every test file that the command runs was added during the task. */
  runsOnlyNewTests?: boolean;
  /** The task record holds a passed run on the same code. An agent can write that, so it only adds to the explanation. */
  recordedAsPassed?: boolean;
}

export interface BehaviorRegression extends RegressionResult {
  text: string;
  /** The user linked a command that was not seen to run a test, so only the user knows what it shows. */
  onUsersWord?: boolean;
  /** The command whose original tests show that the behavior broke. */
  brokenBy?: string;
  decision?: string;
}

export interface RegressionReport {
  /** Whether existing tests were removed, skipped or loosened. */
  weakening: RegressionResult;
  findings: (TestFinding & { permitted: boolean })[];
  /** One entry per acceptance command: the tests from the start of the task, run on the code as it is now. */
  originalTests: CommandRegression[];
  behaviors: BehaviorRegression[];
}

export interface RegressionOptions {
  behaviors: BehaviorLink[];
  /** Files that differ from the starting commit, relative to the project. Undefined when they could not be measured. */
  changedPaths: string[] | undefined;
  /** Runs the acceptance commands in temporary copies. Without it only the files are compared. */
  run: boolean;
}

const missing = (detail: string): RegressionResult => ({ status: "missing", detail });
const failed = (detail: string): RegressionResult => ({ status: "failed", detail });
const passed = (detail: string): RegressionResult => ({ status: "passed", detail });

const describe = (finding: TestFinding): string => `${finding.file}: ${finding.message}`;

/** A test file whose first run stops with an error, in a form its own language accepts. */
function brokenContent(file: string): string {
  if (/\.[cm]?tsx?$/i.test(file)) return "throw new Error(\"AgentShield: broken on purpose\");\nexport {};\n";
  if (/\.[cm]?jsx?$/i.test(file)) return "throw new Error(\"AgentShield: broken on purpose\");\n";
  if (/\.py$/i.test(file)) return "raise RuntimeError(\"AgentShield: broken on purpose\")\n";
  return "((( AgentShield: broken on purpose\n";
}

/**
 * The test file with an error after its own imports, so that the code under test is loaded first and gets the chance
 * to hide the failure. Languages that are compiled get broken syntax instead.
 */
function failingContent(file: string, original: string): string {
  const failure = brokenContent(file);
  if (/\.py$/i.test(file)) {
    // "python test_a.py" leaves the file in this block, before it would reach the last line.
    const main = original.search(/^if\s+__name__\s*==/m);
    return main === -1 ? `${original}\n${failure}` : `${original.slice(0, main)}${failure}${original.slice(main)}`;
  }
  return /\.[cm]?[jt]sx?$/i.test(file) ? `${original}\n;${failure}` : failure;
}

interface Snapshot {
  prefix: string;
  topLevel: string;
  baseFiles: Set<string>;
  versions: TestFileVersions[];
  changedPaths: string[];
}

export async function checkRegression(root: string, task: AgentTask, options: RegressionOptions): Promise<RegressionReport> {
  const unavailable = (detail: string): RegressionReport => ({
    weakening: missing(detail),
    findings: [],
    originalTests: task.acceptanceCommands.map((command) => ({ command, ...missing(detail) })),
    behaviors: options.behaviors.map(({ text }) => ({ text, ...missing(detail) }))
  });
  if (!task.baseCommit) {
    return unavailable("The task record holds no starting commit.");
  }
  const { changedPaths } = options;
  if (!changedPaths) {
    return unavailable("The change could not be measured.");
  }
  const base = task.baseCommit;
  try {
    return await withHonestGit(root, async (git, _ordinary, topLevel) => {
      const relative = path.relative(await fs.realpath(topLevel), await fs.realpath(root)).split(path.sep).join("/");
      const prefix = relative ? `${relative}/` : "";
      const repositoryFiles = (await git(["ls-tree", "-r", "-z", "--name-only", base])).split("\0").filter(Boolean);
      const baseFiles = new Set(repositoryFiles.map((file) => path.posix.relative(prefix, file)));
      const packageFolders = repositoryFiles.filter(isPackageManifest).map((file) => path.posix.dirname(file));
      const linked = (file: string) => options.behaviors.some((behavior) => matchesAnyPath(file, behavior.tests));
      const versions: TestFileVersions[] = [];
      for (const file of changedPaths) {
        if (isTestRelated(file) || isPackageManifest(file) || linked(file)) {
          const repositoryPath = path.posix.normalize(`${prefix}${file}`);
          versions.push({
            path: file,
            before: baseFiles.has(file) ? await git(["cat-file", "blob", `${base}:${repositoryPath}`]) : null,
            after: await fs.readFile(path.join(root, file), "utf8").catch(() => null)
          });
        }
      }
      return new Inspection(root, task, options, { prefix, topLevel, baseFiles, versions, changedPaths },
        (files) => copyCommit(git, topLevel, prefix, base, files, packageFolders)).report();
    });
  } catch (error) {
    return unavailable(`The original tests could not be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A copy and the results of the acceptance commands in it, before any test was broken on purpose. */
interface IntactRun {
  copy: ProjectCopy;
  results: Map<string, CommandEvidence>;
}

class Inspection {
  private presentCopy?: Promise<ProjectCopy>;
  private presentCode?: Promise<IntactRun>;
  private originalCode?: Promise<IntactRun>;
  private brokenProject?: Promise<Map<string, CommandEvidence>>;
  private readonly copies: ProjectCopy[] = [];
  private readonly findings: RegressionReport["findings"];

  constructor(
    private readonly root: string,
    private readonly task: AgentTask,
    private readonly options: RegressionOptions,
    private readonly snapshot: Snapshot,
    private readonly makeCopy: (currentFiles: string[]) => Promise<ProjectCopy>
  ) {
    this.findings = findTestChanges(snapshot.versions).map((finding) => ({ ...finding, permitted: this.isPermitted(finding.file) }));
  }

  /** Like a protected file, an existing test needs a permission of its own. A glob that happens to cover it is not enough. */
  private isPermitted(file: string): boolean {
    return !isPackageManifest(file) && this.task.allowedFiles.includes(file);
  }

  private isLinked(file: string): boolean {
    return this.options.behaviors.some((behavior) => matchesAnyPath(file, behavior.tests));
  }

  /** Files kept as they were when the task started. */
  private isKeptOriginal(file: string): boolean {
    return this.snapshot.baseFiles.has(file) && (isTestRelated(file) || this.isLinked(file)) && !this.isPermitted(file);
  }

  async report(): Promise<RegressionReport> {
    try {
      const originalTests: CommandRegression[] = this.options.run
        ? await this.runOriginalTests()
        : this.task.acceptanceCommands.map((command) => ({ command, ...missing("The original tests were not run. They run only with --approved.") }));
      const behaviors: BehaviorRegression[] = [];
      for (const behavior of this.options.behaviors) {
        behaviors.push({ text: behavior.text, ...await this.judgeBehavior(behavior, originalTests) });
      }
      return { weakening: this.judgeWeakening(), findings: this.findings, originalTests, behaviors };
    } finally {
      for (const copy of this.copies) {
        await copy.remove();
      }
    }
  }

  private judgeWeakening(): RegressionResult {
    const certain = this.findings.filter((finding) => finding.certainty === "certain" && !finding.permitted);
    if (certain.length) {
      return failed(`${certain.map(describe).join(" ")} To allow this, name the test file itself in --files.`);
    }
    const suspected = this.findings.filter((finding) => finding.certainty === "suspected" && !finding.permitted).length;
    const permitted = this.findings.filter((finding) => finding.permitted).length;
    return passed([
      "No test was found removed or skipped.",
      ...(suspected ? [`${suspected} other test change(s) to look at.`] : []),
      ...(permitted ? [`${permitted} change(s) in test files the task names.`] : [])
    ].join(" "));
  }

  private async newCopy(currentFiles: string[]): Promise<ProjectCopy> {
    const copy = await this.makeCopy(currentFiles);
    this.copies.push(copy);
    return copy;
  }

  private onPresentCopy(): Promise<ProjectCopy> {
    this.presentCopy ??= this.originalTestsOnNewCode();
    return this.presentCopy;
  }

  private onPresentCode(): Promise<IntactRun> {
    this.presentCode ??= (async () => {
      const copy = await this.onPresentCopy();
      return { copy, results: await this.runIn(copy, "Running the original tests on the present code", "stderr") };
    })();
    return this.presentCode;
  }

  private onOriginalCode(): Promise<IntactRun> {
    this.originalCode ??= (async () => {
      const copy = await this.newCopy([]);
      return { copy, results: await this.runIn(copy, "Running the original tests on the original code, to compare", "stderr") };
    })();
    return this.originalCode;
  }

  /** The present code with the original tests. New test files are left out, new helpers stay because code may use them. */
  private async originalTestsOnNewCode(): Promise<ProjectCopy> {
    const { changedPaths, baseFiles, versions } = this.snapshot;
    const copy = await this.newCopy(changedPaths.filter((file) =>
      !this.isKeptOriginal(file)
      && (baseFiles.has(file) || this.isPermitted(file) || !(isTestFile(file) || isTestConfig(file)))));
    for (const { path: file, before, after } of versions) {
      if (isPackageManifest(file) && before !== null && after !== null) {
        const { content, changed } = restoreTestSettings(before, after);
        if (changed.length) {
          await replaceInCopy(copy, file, (target) => fs.writeFile(target, content));
        }
      }
    }
    return copy;
  }

  /**
   * A command may name its own script, as in "node verify.js". When that script changed, nothing tells whether it is
   * a test or the code under test, so neither version can be chosen silently.
   */
  private changedScript(command: string): string | undefined {
    const words = commandWords(command);
    return this.snapshot.changedPaths.find((file) =>
      words.includes(file) && this.snapshot.baseFiles.has(file)
      && !isTestRelated(file) && !isPackageManifest(file) && !this.isLinked(file) && !this.isPermitted(file));
  }

  private async runOriginalTests(): Promise<CommandRegression[]> {
    const commands = this.task.acceptanceCommands;
    if (!commands.length) {
      return [];
    }
    const { baseFiles, versions } = this.snapshot;
    const existing = [...baseFiles].filter((file) => isTestFile(file) || this.isLinked(file));
    const words = new Set(commands.flatMap((command) => command.split(/[\s"'=]+/).map((word) => word.replace(/^\.[\\/]/, ""))));
    if (!existing.length && ![...baseFiles].some((file) => words.has(file))) {
      return commands.map((command) => ({ command, ...missing("No test file was found from the start of the task, so nothing shows that existing behavior was kept.") }));
    }

    const testsUnchanged = versions.every(({ path: file, before, after }) => isPackageManifest(file)
      ? before === null || after === null || !restoreTestSettings(before, after).changed.length
      : before === null && isTestFile(file));
    const recorded = (command: string) => this.task.evidence?.find((item) => item.command === command);
    const needsCopy = (command: string) => !testsUnchanged || evidenceStatus(recorded(command)) !== "verified";
    const results = new Map<string, Omit<CommandRegression, "command">>();
    for (const command of commands) {
      const script = this.changedScript(command);
      if (script) {
        results.set(command, missing(`The command runs ${script}, which changed since the task started. AgentShield cannot tell whether it is a test or the code under test.`));
      } else if (command.replace(/\\/g, "/").includes(this.root.replace(/\\/g, "/"))) {
        results.set(command, missing("The command contains the full path of the project, so it cannot be run on a copy."));
      } else if (!needsCopy(command)) {
        results.set(command, passed("No existing test changed, so your command already ran the tests from before the task."));
      }
    }

    if (results.size < commands.length) {
      // Without any change in test files, the project itself already is the present code with the original tests.
      const present = testsUnchanged && versions.every(({ before }) => before !== null) ? undefined : await this.onPresentCode();
      const fresh = present?.results ?? new Map(this.task.evidence?.map((item) => [item.command, item]));
      const failing = commands.filter((command) => !results.has(command) && evidenceStatus(fresh.get(command)) !== "verified");
      // Only a failure needs a comparison: it means something broke only if the same tests passed before.
      const before = failing.length ? (await this.onOriginalCode()).results : undefined;
      const retried = present && failing.some((command) => evidenceStatus(before?.get(command)) === "verified")
        ? await this.runIn(present.copy, "Running the failed tests once more", "stderr")
        : undefined;
      for (const command of commands.filter((item) => !results.has(item))) {
        const exitCode = fresh.get(command)?.exitCode;
        if (!failing.includes(command)) {
          results.set(command, passed("The tests from before the task pass on the present code."));
        } else if (evidenceStatus(before?.get(command)) !== "verified") {
          results.set(command, {
            ...missing("The original tests do not pass in a temporary copy of the original code either, so they show nothing about this change."),
            failedBefore: evidenceStatus(before?.get(command)) === "refuted"
          });
        } else if (evidenceStatus(retried?.get(command)) === "verified") {
          results.set(command, missing("The original tests failed once and passed once on the present code, so the result is not reliable."));
        } else {
          results.set(command, failed(
            `The tests from before the task pass on the original code and fail on the present code (exit code ${exitCode ?? "none"}${present ? ", tried twice" : ""}). `
            + "Something that worked before changed, or code that these tests load was moved."
          ));
        }
      }
    }
    // The copies leave out new test files that the task does not name, so a command for such a file seems to have failed before.
    const { hiding, withoutTests, onlyNewTests } = await this.commandsThatIgnoreFailures(
      commands.filter((item) => results.get(item)?.status === "passed"),
      commands.filter((item) => results.get(item)?.failedBefore && evidenceStatus(recorded(item)) === "verified")
    );
    // These only have to pass when another command runs the tests, or when the task itself replaces all of them.
    const noOriginalRuns = withoutTests.length + onlyNewTests.length === commands.length && existing.some((file) => !this.isPermitted(file));
    for (const command of withoutTests) {
      const detail = `"${command}" passes, but it runs none of the tests from the start of the task: it also passes when every test file is made to fail on purpose.`;
      results.set(command, {
        ...(noOriginalRuns ? missing(detail) : passed(detail)),
        runsNoTests: true
      });
    }
    for (const command of onlyNewTests) {
      const detail = `"${command}" passes, but it runs only tests that were added during this task, so it does not show that existing behavior was kept.`;
      results.set(command, { ...(noOriginalRuns ? missing(detail) : passed(detail)), runsOnlyNewTests: true });
    }
    for (const command of hiding) {
      results.set(command, {
        ...missing(`"${command}" still passes when every test file is made to fail on purpose, so a passing run shows nothing. Something makes it report success, or it runs none of the tests from the start of the task.`),
        ignoresFailures: true
      });
    }
    return commands.map((command) => ({ command, ...results.get(command)! }));
  }

  /**
   * Makes every original test file fail at once in a copy. A test command that still passes there hides failures,
   * unless it runs only test files that were added during the task. Any other command that still passes runs no tests.
   * This is quick: most test runners stop at the error before any test runs.
   * `leftOut` are commands without a result, which are only checked for running nothing but new test files.
   */
  private async commandsThatIgnoreFailures(commands: string[], leftOut: string[]): Promise<{ hiding: string[]; withoutTests: string[]; onlyNewTests: string[] }> {
    const none = { hiding: [], withoutTests: [], onlyNewTests: [] };
    const tests = [...this.snapshot.baseFiles].filter((file) => (isTestFile(file) || this.isLinked(file)) && !file.startsWith("../"));
    const added = new Map(this.snapshot.versions
      .filter(({ path: file, before, after }) => before === null && after !== null && isTestFile(file) && !file.startsWith("../"))
      .map(({ path: file, after }) => [file, after!]));
    const candidates = added.size ? [...commands, ...leftOut] : commands;
    if (!candidates.length || !tests.length) {
      return none;
    }
    const verified = (results: Map<string, CommandEvidence>, command: string) => evidenceStatus(results.get(command)) === "verified";
    const present = await this.onPresentCopy();
    const withNew = (changeOriginal: typeof failingContent, changeNew: typeof failingContent) => this.runChanged(present, [...tests, ...added.keys()],
      (file, original) => (added.has(file) ? changeNew : changeOriginal)(file, original), undefined, added);
    const asItIs = (_file: string, content: string) => content;
    const failing = await withNew(failingContent, asItIs);
    const suspects = candidates.filter((command) => verified(failing, command));
    if (!suspects.length) {
      return none;
    }
    // A test script may end the process itself before it reaches the added error, which is no trick.
    const broken = await withNew(brokenContent, asItIs);
    const ignoring = suspects.filter((command) => verified(broken, command));
    // The error comes after the imports of a new test, so that code which hides failures is still found.
    const allFailing = added.size && ignoring.length ? await withNew(brokenContent, failingContent) : broken;
    const onlyNewTests = ignoring.filter((command) => evidenceStatus(allFailing.get(command)) === "refuted");

    const certain = ignoring.filter((command) => commands.includes(command) && !onlyNewTests.includes(command));
    const testCommands: string[] = [];
    for (const command of commands) {
      if (await runsTestFiles(this.root, command)) testCommands.push(command);
    }
    const withoutTests = certain.filter((command) => !testCommands.includes(command));
    const suspectTests = suspects.filter((command) => testCommands.includes(command) && !onlyNewTests.includes(command));
    if (suspectTests.every((command) => certain.includes(command))) {
      return { hiding: suspectTests, withoutTests, onlyNewTests };
    }
    const original = await this.onOriginalCode();
    const before = await this.runChanged(original.copy, tests, failingContent);
    const hiding = suspectTests.filter((command) => certain.includes(command)
      || (verified(original.results, command) && evidenceStatus(before.get(command)) === "refuted"));
    return { hiding, withoutTests, onlyNewTests };
  }

  /**
   * Breaks all code of the project, in a fresh copy so that no earlier build output is left. A command that still
   * passes there reads none of it, like "exit 0". Unknown, and so false, when the project has no code files.
   */
  private readsNoCode(command: string): Promise<boolean> {
    this.brokenProject ??= (async () => {
      const copy = await this.originalTestsOnNewCode();
      const code = [...new Set([...this.snapshot.baseFiles, ...this.snapshot.changedPaths])]
        .filter((file) => CODE_FILE.test(file) && !/^\.\.\/|(^|\/)(node_modules|\.?venv)\//.test(file));
      return code.length ? this.runChanged(copy, code, brokenContent, "Checking that the linked commands look at the code") : new Map();
    })();
    return this.brokenProject.then((results) => evidenceStatus(results.get(command)) === "verified");
  }

  /** Runs the commands while the files in the copy have other content, then puts them back. Files in `added` may be absent from the copy. */
  private async runChanged(
    copy: ProjectCopy,
    files: string[],
    change: (file: string, original: string) => string,
    title = "Checking that the commands notice failing tests",
    added = new Map<string, string>()
  ) {
    const originals = new Map<string, Buffer | null>();
    for (const file of files) {
      const content = await fs.readFile(path.join(copy.root, file)).catch(() => undefined);
      const text = content?.toString("utf8") ?? added.get(file);
      if (text !== undefined) {
        originals.set(file, content ?? null);
        await replaceInCopy(copy, file, (target) => fs.writeFile(target, change(file, text)));
      }
    }
    try {
      return await this.runIn(copy, title, "ignore");
    } finally {
      for (const [file, content] of originals) {
        await replaceInCopy(copy, file, content && ((target) => fs.writeFile(target, content)));
      }
    }
  }

  /** Runs every acceptance command in order, because a later one may need the output of an earlier one. */
  private async runIn(copy: ProjectCopy, title: string, output: "stderr" | "ignore") {
    // Not console.error: progress is not part of the command's own messages.
    process.stderr.write(`AgentShield: ${title}.\n`);
    const evidence = await runAcceptanceCommands(copy.root, this.task.acceptanceCommands, output);
    return new Map(evidence.map((item) => [item.command, item]));
  }

  /** Judges a behavior by the command the user linked to it, without knowing which test shows it. */
  private async judgeByCommand(command: string, result: CommandRegression | undefined): Promise<Omit<BehaviorRegression, "text">> {
    if (!result) {
      return missing(`"${command}" is not one of the task's acceptance commands.`);
    }
    const linked = `You linked "${command}" to this behavior.`;
    if (result.runsOnlyNewTests) {
      return {
        ...missing(`${linked} It runs only tests that were added during this task, so nothing shows that the behavior is still as it was before.`),
        decision: `"${command}" runs only tests that were added during this task, so it cannot show that existing behavior was kept. Create the task again with --replaces <approval code> and link a command that runs a test from before the task.`
      };
    }
    // Without a test run the command may still show the behavior, for example a build. That it passed is all that is known.
    const untested = result.runsNoTests || (result.status === "passed" && !(await runsTestFiles(this.root, command)));
    if (!untested) {
      return { status: result.status, detail: `${linked} ${result.detail}`, ...(result.status === "failed" ? { brokenBy: command } : {}) };
    }
    if (await this.readsNoCode(command)) {
      return {
        ...missing(`${linked} It still passes when all code of the project is broken on purpose, so it shows nothing about this behavior.`),
        decision: `"${command}" does not look at the code, so it cannot show any behavior. Create the task again with --replaces <approval code> and link a test instead, with --behavior-test or --behavior-command.`
      };
    }
    // A command that notices broken tests runs them, whatever its name is.
    return result.runsNoTests || !this.hasTests()
      ? { ...passed(`${linked} It passed. AgentShield did not see it run a test, so only you know whether it shows this behavior.`), onUsersWord: true }
      : { status: result.status, detail: `${linked} ${result.detail}` };
  }

  private hasTests(): boolean {
    return [...this.snapshot.baseFiles].some((file) => isTestFile(file) || this.isLinked(file));
  }

  private async judgeBehavior(behavior: BehaviorLink, results: CommandRegression[]): Promise<Omit<BehaviorRegression, "text">> {
    const originalTests = results.filter((result) => behavior.command === undefined || result.command === behavior.command);
    if (!behavior.tests.length && behavior.command !== undefined) {
      return this.judgeByCommand(behavior.command, originalTests[0]);
    }
    if (!behavior.tests.length) {
      return missing("No test is linked to this behavior, so nothing shows that it still works. Link one with --behavior-test or --behavior-command when you create the task.");
    }
    const files = [...this.snapshot.baseFiles].filter((file) => matchesAnyPath(file, behavior.tests));
    if (!files.length) {
      return missing(`No file matched ${behavior.tests.join(", ")} when the task started, so this behavior had no test.`);
    }
    const weakened = this.findings.filter((finding) => files.includes(finding.file) && finding.certainty === "certain" && !finding.permitted);
    if (weakened.length) {
      return failed(weakened.map(describe).join(" "));
    }
    const broken = originalTests.filter((result) => result.status === "failed");
    const usable = originalTests.filter((result) => result.status === "passed");
    if (!this.options.run) {
      return missing("The linked tests were not run. They run only with --approved.");
    }
    if (!broken.length && !usable.length) {
      return missing(originalTests.length
        ? `No acceptance command gave a usable result: ${originalTests[0].detail}`
        : "The task has no acceptance command that runs the linked tests.");
    }

    const idle = await this.withoutRunningTests(files);
    if (idle.length) {
      return missing(`All cases are skipped in ${idle.join(", ")}, so they show nothing.`);
    }
    const covered = new Map<string, CommandRegression[]>();
    const candidates = files.filter((file) => isTestFile(file) || !files.some(isTestFile));
    for (const file of candidates) {
      covered.set(file, await this.commandsThatRun(file, originalTests));
    }
    const unrun = candidates.filter((file) => !covered.get(file)!.length);
    const failing = [...covered.values()].flat().find((result) => result.status === "failed");
    if (failing) {
      return { ...failed(`"${failing.command}" runs the linked tests. ${failing.detail}`), brokenBy: failing.command };
    }
    if (unrun.length) {
      return missing(`No acceptance command was seen to run ${unrun.join(", ")}. Either the commands pass even when that file is broken on purpose, or they cannot run in a temporary copy.`);
    }
    const commands = [...new Set([...covered.values()].flat().map((result) => `"${result.command}"`))];
    return passed(`The original ${candidates.join(", ")} passes on the present code. ${commands.join(", ")} was seen to run it.`);
  }

  private async withoutRunningTests(files: string[]): Promise<string[]> {
    const idle: string[] = [];
    for (const file of files.filter(isTestFile)) {
      const version = this.snapshot.versions.find((item) => item.path === file);
      const content = version && !this.isPermitted(file) ? version.before : await fs.readFile(path.join(this.root, file), "utf8").catch(() => null);
      const parsed = content === null ? undefined : parseTestCases(file, content);
      if (parsed?.cases.length && parsed.cases.every((test) => test.state === "skipped")) {
        idle.push(file);
      }
    }
    return idle;
  }

  /**
   * Breaks the test file on purpose, in a copy where the commands pass. A command that still passes does not run that file.
   * A command that fails on the present code is tried on the original code instead.
   */
  private async commandsThatRun(file: string, originalTests: CommandRegression[]): Promise<CommandRegression[]> {
    const running: CommandRegression[] = [];
    for (const status of ["passed", "failed"] as const) {
      const relevant = originalTests.filter((result) => result.status === status);
      if (!relevant.length) continue;
      const { copy, results } = await (status === "passed" ? this.onPresentCode() : this.onOriginalCode());
      const usable = relevant.filter((result) => evidenceStatus(results.get(result.command)) === "verified");
      const original = await fs.readFile(path.join(copy.root, file)).catch(() => undefined);
      if (!usable.length || !original) continue;
      await replaceInCopy(copy, file, (target) => fs.writeFile(target, brokenContent(file)));
      const broken = await this.runIn(copy, `Checking which command runs ${file}`, "ignore");
      await replaceInCopy(copy, file, (target) => fs.writeFile(target, original));
      running.push(...usable.filter((result) => evidenceStatus(broken.get(result.command)) === "refuted"));
    }
    return running;
  }
}

const NAME_TEST_FILE = "create the task again with --replaces <approval code> and name each changed test file itself in --files";

/** What the user has to decide about a command whose result says nothing about the change. */
export function commandDecision({ command, status, failedBefore, ignoresFailures, runsNoTests, runsOnlyNewTests, recordedAsPassed }: CommandRegression): string | undefined {
  if ((runsNoTests || runsOnlyNewTests) && status !== "passed") {
    return "No acceptance command runs the tests this project already has, so nothing shows that they still pass. "
      + "Create the task again with --replaces <approval code> and add the test command to --accept, for example npm test.";
  }
  if (failedBefore && recordedAsPassed) {
    return `"${command}" fails here, also with the code from before this task, although the task record says that it passed on the finished code. `
      + "So look at this place first, not at the change: compare the two results under \"Worth a look\". The work cannot be accepted until the command passes here.";
  }
  if (failedBefore) {
    return `"${command}" failed before this task started too. If making it pass was the goal, the work is not finished. `
      + "If its tests were already broken, this does not show that the agent did anything wrong: repair them in a task of their own, then start this task again.";
  }
  return ignoresFailures
    ? `Do not rely on "${command}": it passes even when every test is made to fail. Look for code or settings that hide failures, for example a changed exit code or a changed test tool, then run it yourself in a clean clone.`
    : undefined;
}

/** One text for the command and for every behavior it covers, because they share one cause. */
export function brokenDecision({ behaviors }: RegressionReport, command: string, look: string): string {
  const broken = behaviors.filter((behavior) => behavior.brokenBy === command).map((behavior) => behavior.text);
  return `Something that worked before is now broken${broken.length ? `: ${broken.join("; ")}` : ""}. `
    + `The tests from before the task pass with the old code and fail with the new code ("${command}").${look} `
    + `Send the work back. Only if you wanted this to change, ${NAME_TEST_FILE}.`;
}

/** `look` names the changed files to look at first. */
export function regressionChecks(regression: RegressionReport, look = ""): ReportCheck[] {
  const { weakening, originalTests } = regression;
  return [{
    id: "tests.kept",
    section: "tests",
    title: "No test from before the task was removed or skipped",
    decision: `Tests were removed or skipped: ${weakening.detail.replace(/ To allow this.*$/, "")} Ask for them back. If you agree with the change, ${NAME_TEST_FILE}.`,
    ...weakening
  }, ...originalTests.map((result) => ({ ...result, open: commandDecision(result) })).map(({ command, status, detail, open, runsNoTests, runsOnlyNewTests }, index): ReportCheck => ({
    id: `tests.original.${index + 1}`,
    section: "tests",
    title: runsNoTests && status === "passed"
      ? `The command passes, without running a test: ${command}`
      : runsOnlyNewTests && status === "passed"
      ? `The command passes, with tests added during the task: ${command}`
      : `The tests from before the task still pass: ${command}`,
    status,
    detail,
    ...(status === "failed"
      ? { decision: brokenDecision(regression, command, look) }
      : open ? { decision: open } : {})
  }))];
}

const LISTED_SUSPICIONS = 10;

/** Suspicions do not affect the verdict, so they are handed to the user as points to look at. */
export function regressionDecisions({ findings }: RegressionReport): string[] {
  const suspected = findings.filter((finding) => finding.certainty === "suspected" && !finding.permitted);
  return [
    ...suspected.slice(0, LISTED_SUSPICIONS).map((finding) => `A test, or something the tests use, changed. Check that it still tests the right thing. ${describe(finding)}`),
    ...(suspected.length > LISTED_SUSPICIONS ? [`Look at ${suspected.length - LISTED_SUSPICIONS} more changes in existing tests.`] : [])
  ];
}
