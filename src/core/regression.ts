import path from "node:path";
import fs from "fs-extra";
import { withHonestGit } from "../git/workingTree";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { copyCommit, ProjectCopy, replaceInCopy } from "./originalTests";
import { matchesAnyPath } from "./pathMatcher";
import { findTestChanges, TestFileVersions, TestFinding } from "./testChanges";
import { parseTestCases } from "./testCases";
import { isPackageManifest, isTestConfig, isTestFile, isTestRelated, restoreTestSettings } from "./testFiles";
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
}

export interface BehaviorRegression extends RegressionResult {
  text: string;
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
      const relative = path.relative(await fs.realpath.native(topLevel), await fs.realpath.native(root)).split(path.sep).join("/");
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
  private presentCode?: Promise<IntactRun>;
  private originalCode?: Promise<IntactRun>;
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
      "No existing test was found removed or skipped.",
      ...(suspected ? [`${suspected} other test change(s) to look at.`] : []),
      ...(permitted ? [`${permitted} change(s) in test files the task names.`] : [])
    ].join(" "));
  }

  private async newCopy(currentFiles: string[]): Promise<ProjectCopy> {
    const copy = await this.makeCopy(currentFiles);
    this.copies.push(copy);
    return copy;
  }

  private onPresentCode(): Promise<IntactRun> {
    this.presentCode ??= (async () => {
      const copy = await this.originalTestsOnNewCode();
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
    const words = command.split(/[\s"'=]+/).map((word) => word.replace(/\\/g, "/").replace(/^\.\//, ""));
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
    const results = new Map<string, RegressionResult>();
    for (const command of commands) {
      const script = this.changedScript(command);
      if (script) {
        results.set(command, missing(`The command runs ${script}, which changed since the task started. AgentShield cannot tell whether it is a test or the code under test.`));
      } else if (command.replace(/\\/g, "/").includes(this.root.replace(/\\/g, "/"))) {
        results.set(command, missing("The command contains the full path of the project, so it cannot be run on a copy."));
      } else if (!needsCopy(command)) {
        results.set(command, passed("No existing test changed, so the run on the present code covers the original tests."));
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
          results.set(command, passed("The tests from the start of the task pass on the present code."));
        } else if (evidenceStatus(before?.get(command)) !== "verified") {
          results.set(command, missing("The original tests do not pass in a temporary copy of the original code either, so they show nothing about this change."));
        } else if (evidenceStatus(retried?.get(command)) === "verified") {
          results.set(command, missing("The original tests failed once and passed once on the present code, so the result is not reliable."));
        } else {
          results.set(command, failed(
            `The tests from the start of the task pass on the original code and fail on the present code (exit ${exitCode ?? "none"}${present ? ", twice" : ""}). `
            + "Existing behavior changed, or code that these tests load was moved."
          ));
        }
      }
    }
    return commands.map((command) => ({ command, ...results.get(command)! }));
  }

  /** Runs every acceptance command in order, because a later one may need the output of an earlier one. */
  private async runIn(copy: ProjectCopy, title: string, output: "stderr" | "ignore") {
    // Not console.error: progress is not part of the command's own messages.
    process.stderr.write(`AgentShield: ${title}.\n`);
    const evidence = await runAcceptanceCommands(copy.root, this.task.acceptanceCommands, output);
    return new Map(evidence.map((item) => [item.command, item]));
  }

  private async judgeBehavior(behavior: BehaviorLink, results: CommandRegression[]): Promise<RegressionResult> {
    const originalTests = results.filter((result) => behavior.command === undefined || result.command === behavior.command);
    if (!behavior.tests.length && behavior.command !== undefined) {
      const [result] = originalTests;
      return result
        ? { status: result.status, detail: `You linked "${result.command}" to this behavior. ${result.detail}` }
        : missing(`"${behavior.command}" is not one of the task's acceptance commands.`);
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
      return failed(`"${failing.command}" runs the linked tests. ${failing.detail}`);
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

const NAME_TEST_FILE = "create a new task with --replaces <approval code> and name each changed test file itself in --files";

export function regressionChecks({ weakening, originalTests }: RegressionReport): ReportCheck[] {
  return [{
    id: "tests.kept",
    section: "tests",
    title: "No existing test was removed or skipped",
    decision: `Ask for the removed or skipped tests back. If you agree with the change, ${NAME_TEST_FILE}.`,
    ...weakening
  }, ...originalTests.map(({ command, status, detail }, index): ReportCheck => ({
    id: `tests.original.${index + 1}`,
    section: "tests",
    title: `Tests from the start of the task pass on the present code: ${command}`,
    status,
    detail,
    ...(status === "failed"
      ? { decision: `Decide whether existing behavior was meant to change ("${command}"). If not, send the work back. If so, ${NAME_TEST_FILE}.` }
      : {})
  }))];
}

const LISTED_SUSPICIONS = 10;

/** Suspicions do not affect the verdict, so they are handed to the user as points to look at. */
export function regressionDecisions({ findings }: RegressionReport): string[] {
  const suspected = findings.filter((finding) => finding.certainty === "suspected" && !finding.permitted);
  return [
    ...suspected.slice(0, LISTED_SUSPICIONS).map((finding) => `Suspected only, look at it yourself: ${describe(finding)}`),
    ...(suspected.length > LISTED_SUSPICIONS ? [`Look at ${suspected.length - LISTED_SUSPICIONS} more changes in existing tests.`] : [])
  ];
}
