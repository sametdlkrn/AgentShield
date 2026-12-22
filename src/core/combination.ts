import path from "node:path";
import fs from "fs-extra";
import { simpleGit } from "simple-git";
import { CONFIG_FILE, defaultConfig, parseConfig } from "../config/config";
import { resolveRef } from "../git/gitClient";
import { mergeCommits, plainMergeSettings } from "../git/merge";
import { GitRunner, withHonestGit } from "../git/workingTree";
import { findApprovedTask } from "./approval";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { lostBehaviorTests, mayHoldTests, packageFolders } from "./landedWork";
import { copyCommit, ProjectCopy } from "./originalTests";
import { ownFiles, TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { CheckStatus, decideVerdict, inline } from "./report";
import { findSharedWork, FileChange } from "./sharedWork";
import { isContractEdited, parseTasks } from "./tasks";
import { AgentTask, CommandEvidence } from "./types";

export type CombinationVerdict = "compatible" | "conflict" | "insufficient_evidence";

export interface CombinationCheck {
  title: string;
  status: CheckStatus;
  detail: string;
}

export interface CombinedBranch {
  name: string;
  commit: string;
  /** What the branch would change in the target, measured on its own. */
  files: string[];
  tasks: string[];
}

export interface Combination {
  schemaVersion: 1;
  generatedAt: string;
  verdict: CombinationVerdict;
  into: { name: string; commit: string };
  branches: CombinedBranch[];
  /** Facts, each from a merge or a command that ran. */
  checks: CombinationCheck[];
  /** Places where the branches meet. They do not affect the verdict. */
  suspicions: string[];
  notes: string[];
}

export interface CombineOptions {
  branches: string[];
  into: string;
  approvals: string[];
}

interface Side extends CombinedBranch {
  /** The target with only this branch merged in. */
  alone: string;
  conflicts: string[];
  approved: AgentTask[];
}

type Results = Map<string, CommandEvidence>;

const quote = (items: string[]) => items.map((item) => `"${item}"`).join(", ");
const passes = (results: Results, command: string) => evidenceStatus(results.get(command)) === "verified";

export async function combineBranches(root: string, options: CombineOptions): Promise<Combination> {
  const names = [...new Set(options.branches)];
  const prefix = (await simpleGit(root).raw(["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
  return withHonestGit(root, async (git, _ordinary, topLevel) => {
    const trial = new Trial(git, topLevel, prefix, options.into, await resolveRef(git, options.into));
    try {
      return await trial.run(names, options.approvals);
    } finally {
      await trial.close();
    }
  });
}

class Trial {
  private readonly copies = new Map<string, ProjectCopy>();
  private readonly results = new Map<string, Results>();
  private readonly checks: CombinationCheck[] = [];
  private readonly notes: string[] = [];
  private sides: Side[] = [];
  private commands: string[] = [];
  private settings: string[] = [];

  constructor(
    private readonly git: GitRunner,
    private readonly topLevel: string,
    private readonly prefix: string,
    private readonly into: string,
    private readonly target: string
  ) {}

  async close(): Promise<void> {
    for (const copy of this.copies.values()) {
      await copy.remove();
    }
  }

  async run(names: string[], approvals: string[]): Promise<Combination> {
    this.settings = await plainMergeSettings(this.git);
    for (const name of names) {
      this.sides.push(await this.readSide(name));
    }
    await this.matchApprovals(approvals);
    await this.noteUncommittedWork();
    this.commands = [...new Set(this.sides.flatMap((side) => side.approved.flatMap((task) => task.acceptanceCommands)))];

    const merged = await this.mergeAll();
    let suspicions: string[] = [];
    if (merged) {
      suspicions = findSharedWork(await this.readChanges(merged));
      await this.checkTasks(merged);
    } else if (this.commands.length) {
      this.add("missing", "Acceptance commands pass on the combined code", "They did not run, because the branches cannot be merged as they are.");
    }
    const verdict = decideVerdict(this.checks);
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      verdict: verdict === "accepted" ? "compatible" : verdict === "rejected" ? "conflict" : verdict,
      into: { name: this.into, commit: this.target },
      branches: this.sides.map(({ name, commit, files, tasks }) => ({ name, commit, files, tasks })),
      checks: this.checks,
      suspicions,
      notes: this.notes
    };
  }

  private add(status: CheckStatus, title: string, detail: string): void {
    this.checks.push({ title, status, detail });
  }

  /** AgentShield's own files are left out: task resolve settles them, and they hold no code. */
  private codeFiles(files: string[]): string[] {
    const inProject = files.map((file) => path.posix.relative(this.prefix, file));
    if (inProject.includes(TASKS_FILE) && !this.notes.length) {
      this.notes.push(`Git will report a conflict in ${TASKS_FILE}, because several branches added a task. Run "agentshield task resolve" during the merge.`);
    }
    return inProject.filter((file) => !ownFiles.includes(file));
  }

  private read(commit: string, file: string): Promise<string | null> {
    return this.git(["cat-file", "blob", `${commit}:${path.posix.normalize(`${this.prefix}${file}`)}`]).catch(() => null);
  }

  private async changedFiles(from: string, to: string): Promise<string[]> {
    const output = await this.git(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]);
    return output.split("\0").filter(Boolean).map((file) => path.posix.relative(this.prefix, file)).filter((file) => !ownFiles.includes(file));
  }

  private async readSide(name: string): Promise<Side> {
    const commit = await resolveRef(this.git, name);
    if (await this.git(["merge-base", "--is-ancestor", commit, this.target]).then(() => true, () => false)) {
      throw new Error(`${name} has no commit that ${this.into} lacks, so there is nothing to combine.`);
    }
    const merge = await mergeCommits(this.git, this.settings, this.target, commit);
    const conflicts = this.codeFiles(merge.conflicts);
    return { name, commit, alone: merge.commit, conflicts, files: await this.changedFiles(this.target, merge.commit), tasks: [], approved: [] };
  }

  /** The records and rules come from each branch, so a code matches only the contract the user approved. */
  private async matchApprovals(approvals: string[]): Promise<void> {
    const known = new Set(parseTasks(await this.read(this.target, TASKS_FILE) ?? "").map((task) => task.id));
    const unmatched = new Set(approvals);
    for (const side of this.sides) {
      const tasks = parseTasks(await this.read(side.commit, TASKS_FILE) ?? "").filter((task) => !known.has(task.id));
      const rules = await this.read(side.commit, CONFIG_FILE);
      const config = rules === null ? defaultConfig : parseConfig(JSON.parse(rules.replace(/^\uFEFF/, "")));
      for (const code of approvals) {
        const task = findApprovedTask(tasks, config, code);
        if (task) {
          unmatched.delete(code);
          if (!side.approved.includes(task)) side.approved.push(task);
        }
      }
      side.tasks = side.approved.map((task) => task.id);
      if (!side.approved.length) {
        this.add("missing", `Commands of ${side.name} are known`, "No approval code matches a task on this branch, so nothing shows what it must keep.");
      }
    }
    for (const code of unmatched) {
      this.add("failed", `Approval code ${code} matches a task`,
        "No branch holds that task as you approved it. Commit AGENT_TASKS.md, or check whether the record or agentshield.config.json changed.");
    }
  }

  private async noteUncommittedWork(): Promise<void> {
    const head = await this.git(["rev-parse", "HEAD"]).then((value) => value.trim(), () => "");
    const open = this.sides.find((side) => side.commit === head);
    if (open && (await this.git(["status", "--porcelain=v1", "--untracked-files=all"])).trim()) {
      this.add("missing", `All work on ${open.name} is committed`, "The project folder has uncommitted changes. They are not part of this result.");
    }
  }

  /** Merges every branch into the target, one after the other. Returns nothing when git cannot do it. */
  private async mergeAll(): Promise<string | undefined> {
    let merged: string | undefined;
    const before: Side[] = [];
    for (const side of this.sides) {
      if (side.conflicts.length) {
        this.add("failed", `${side.name} merges into ${this.into}`, `Git cannot merge ${side.conflicts.join(", ")}, even without the other branches.`);
        continue;
      }
      if (merged) {
        const step = await mergeCommits(this.git, this.settings, merged, side.commit);
        const files = this.codeFiles(step.conflicts);
        if (files.length) {
          await this.reportMergeConflict(side, before, files);
          continue;
        }
        merged = step.commit;
      } else {
        merged = side.alone;
      }
      before.push(side);
    }
    if (before.length < this.sides.length) {
      return undefined;
    }
    this.add("passed", "The branches merge without a conflict", `${this.sides.map((side) => side.name).join(", ")} merge into ${this.into}.`);
    return merged;
  }

  private async reportMergeConflict(side: Side, before: Side[], files: string[]): Promise<void> {
    let found = false;
    for (const other of before) {
      const pair = this.codeFiles((await mergeCommits(this.git, this.settings, other.alone, side.commit)).conflicts);
      if (pair.length) {
        found = true;
        this.add("failed", `${other.name} and ${side.name} merge`, `Git cannot join their changes to ${pair.join(", ")}.`);
      }
    }
    if (!found) {
      this.add("failed", `${side.name} merges with the other branches`, `Git cannot merge ${files.join(", ")} after ${before.map((item) => item.name).join(", ")}.`);
    }
  }

  private async copyOf(commit: string): Promise<ProjectCopy> {
    const copy = this.copies.get(commit)
      ?? await copyCommit(this.git, this.topLevel, this.prefix, commit, [], await packageFolders(this.git, commit));
    this.copies.set(commit, copy);
    return copy;
  }

  private async runOn(commit: string, title: string): Promise<Results> {
    const copy = await this.copyOf(commit);
    process.stderr.write(`AgentShield: Running the acceptance commands on ${title}.\n`);
    return new Map((await runAcceptanceCommands(copy.root, this.commands, "stderr")).map((item) => [item.command, item]));
  }

  /** Results without the other branches, needed only to explain a failure. */
  private async runAlone(commit: string, title: string): Promise<Results> {
    const results = this.results.get(commit) ?? await this.runOn(commit, title);
    this.results.set(commit, results);
    return results;
  }

  private async checkTasks(merged: string): Promise<void> {
    const results = this.commands.length ? await this.runOn(merged, "the combined code") : new Map();
    let again: Results | undefined;
    const outcomes = new Map<string, Omit<CombinationCheck, "title">>();

    const judge = async (side: Side, command: string): Promise<Omit<CombinationCheck, "title">> => {
      if (passes(results, command)) {
        return { status: "passed", detail: "It passes on the combined code." };
      }
      if (!passes(await this.runAlone(side.alone, `${side.name} alone`), command)) {
        return {
          status: "missing",
          detail: `It fails with ${side.name} alone too, so it shows nothing about the combination. `
            + "The branch may be broken, or the command needs something a temporary copy lacks, such as a package that is not installed or .env."
        };
      }
      again ??= await this.runOn(merged, "the combined code once more");
      if (passes(again, command)) {
        return { status: "missing", detail: "It failed once and passed once on the combined code, so the result is not reliable." };
      }
      const others = this.sides.filter((other) => other !== side);
      const culprits: string[] = [];
      if (passes(await this.runAlone(this.target, `${this.into} alone`), command)) {
        for (const other of others) {
          if (!passes(await this.runAlone(other.alone, `${other.name} alone`), command)) culprits.push(other.name);
        }
      }
      return {
        status: "failed",
        detail: `It passes with ${side.name} alone and fails, twice, together with ${others.map((other) => other.name).join(", ")}. `
          + (culprits.length ? `${culprits.join(", ")} breaks it even without ${side.name}.` : "No other branch was seen to break it on its own.")
      };
    };

    for (const side of this.sides) {
      // Only the other branches can have changed these files after this one was merged.
      const candidates = side.approved.some((task) => task.behaviorTests) ? await this.changedFiles(side.alone, merged) : [];
      const versions = await Promise.all(candidates.filter((file) => mayHoldTests(file, side.approved)).map(async (file) => ({
        path: file, before: await this.read(side.alone, file), after: await this.read(merged, file)
      })));
      const linksFiles = side.approved.some((task) => task.behaviorTests?.some((item) => item.files.length));
      const present = (linksFiles ? await this.git(["ls-tree", "-r", "-z", "--name-only", side.alone]) : "").split("\0").filter(Boolean)
        .map((file) => path.posix.relative(this.prefix, file));
      for (const task of side.approved) {
        const label = `${side.name} (${task.scope})`;
        if (isContractEdited(task)) {
          this.add("missing", `${label}: the task record is intact`, "The record was edited after AgentShield wrote it.");
        }
        if (!task.acceptanceCommands.length) {
          this.add("missing", `${label}: acceptance commands pass`, "The task has none, so nothing shows whether it still works.");
        }
        for (const command of task.acceptanceCommands) {
          const key = `${side.name}\n${command}`;
          const outcome = outcomes.get(key) ?? await judge(side, command);
          outcomes.set(key, outcome);
          this.checks.push({ title: `${label}: ${command}`, ...outcome });
        }
        const lost = lostBehaviorTests(task, versions);
        for (const behavior of task.protectedBehaviors) {
          const { status, detail } = this.judgeBehavior(task, behavior, present, lost.find((item) => item.behavior === behavior)?.detail,
            (command) => outcomes.get(`${side.name}\n${command}`));
          this.add(status, `${label}: ${behavior}`, detail);
        }
      }
    }
  }

  private judgeBehavior(
    task: AgentTask,
    behavior: string,
    present: string[],
    lost: string | undefined,
    outcome: (command: string) => Omit<CombinationCheck, "title"> | undefined
  ): Omit<CombinationCheck, "title"> {
    const link = task.behaviorTests?.find((item) => item.behavior === behavior);
    if (!link) {
      return { status: "missing", detail: "No test is linked to this behavior, so nothing shows that it survives the combination." };
    }
    if (lost) {
      return { status: "failed", detail: `Another branch takes away its test. ${lost}` };
    }
    if (link.files.length && !present.some((file) => matchesAnyPath(file, link.files))) {
      return { status: "missing", detail: `No file matches ${link.files.join(", ")}.` };
    }
    const commands = link.command === undefined ? task.acceptanceCommands : [link.command];
    const open = commands.filter((command) => outcome(command)?.status !== "passed");
    if (!commands.length || open.length) {
      return { status: "missing", detail: open.length ? `See the result of ${quote(open)}.` : "The task has no command that runs its test." };
    }
    return { status: "passed", detail: `Its test is still there, and ${quote(commands)} passes on the combined code.` };
  }

  private async readChanges(merged: string): Promise<FileChange[]> {
    const { root } = await this.copyOf(merged);
    return Promise.all(this.sides.flatMap((side) => side.files.map(async (file) => ({
      branch: side.name, path: file, content: await fs.readFile(path.join(root, file), "utf8").catch(() => null)
    }))));
  }
}

/** 0: compatible, 1: evidence is missing, 2: a conflict was shown. */
export function combinationExitCode({ verdict }: Pick<Combination, "verdict">): 0 | 1 | 2 {
  return verdict === "conflict" ? 2 : verdict === "compatible" ? 0 : 1;
}

const VERDICTS: Record<CombinationVerdict, [label: string, advice: string]> = {
  compatible: ["COMPATIBLE", "Nothing these tasks test breaks when the branches are merged. Each branch still needs its own report."],
  conflict: ["CONFLICT", "Do not merge all of these branches as they are. Merge one, bring the others up to date with it, and have the failures below fixed there."],
  insufficient_evidence: ["INSUFFICIENT EVIDENCE", "No conflict was shown, but the points below were not tested."]
};

export function renderCombination(result: Combination): string {
  const [label, advice] = VERDICTS[result.verdict];
  const section = (title: string, status: CheckStatus) => {
    const checks = result.checks.filter((check) => check.status === status);
    return checks.length ? ["", `## ${title}`, "", ...checks.map((check) => `- ${inline(check.title)}: ${inline(check.detail)}`)] : [];
  };
  const list = (title: string, items: string[]) => (items.length ? ["", `## ${title}`, "", ...items.map((item) => `- ${inline(item)}`)] : []);
  return `${[
    "# Combined result",
    "",
    `**Verdict: ${label}**`,
    "",
    advice,
    "",
    ...result.branches.map((branch) => `- ${inline(branch.name)} at ${branch.commit.slice(0, 12)}: ${branch.files.length} file(s) changed`),
    `- Merged into ${inline(result.into.name)} at ${result.into.commit.slice(0, 12)}, in a temporary copy`,
    ...section("Certain: broken by the combination", "failed"),
    ...section("Not shown", "missing"),
    ...list("Suspected only, look at these yourself", result.suspicions),
    ...section("Holds on the combined code", "passed"),
    ...list("Good to know", result.notes)
  ].join("\n")}\n`;
}
