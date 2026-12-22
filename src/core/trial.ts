import path from "node:path";
import { CONFIG_FILE, defaultConfig, parseConfig } from "../config/config";
import { resolveRef } from "../git/gitClient";
import { mergeCommits, plainMergeSettings } from "../git/merge";
import { GitRunner } from "../git/workingTree";
import { findApprovedTask } from "./approval";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { packageFolders } from "./landedWork";
import { copyCommit, ProjectCopy } from "./originalTests";
import { ownFiles, TASKS_FILE } from "./ownFiles";
import type { CheckStatus } from "./report";
import { parseTasks } from "./tasks";
import { AgentTask, CommandEvidence } from "./types";

export interface TrialCheck {
  title: string;
  status: CheckStatus;
  detail: string;
  /** Branch or approval code that causes this by itself, whatever it is merged with. */
  cause?: string;
}

export interface TrialBranch {
  name: string;
  commit: string;
  /** What the branch would change in the target, measured on its own. */
  files: string[];
  tasks: string[];
}

export interface Side extends TrialBranch {
  /** The target with only this branch merged in. */
  alone: string;
  conflicts: string[];
  approved: AgentTask[];
}

type Results = Map<string, CommandEvidence>;

/** A commit to run commands on. The title names it in progress messages. */
export interface Version {
  commit: string;
  title: string;
}

export type Outcome = "passes" | "fails without the change" | "unreliable" | "broken";

export const COPY_LIMITS = "The code may be broken already, or the command needs something a temporary copy lacks, such as a package that is not installed or .env.";

export const passes = (results: Results, command: string): boolean => evidenceStatus(results.get(command)) === "verified";

/** Tries out merges in temporary copies. The user's branches and project folder are only read. */
export class Trial {
  private readonly copies = new Map<string, ProjectCopy>();
  private readonly firstRuns = new Map<string, Results>();
  private readonly secondRuns = new Map<string, Results>();
  protected readonly checks: TrialCheck[] = [];
  protected readonly notes: string[] = [];
  protected sides: Side[] = [];
  protected settings: string[] = [];
  protected tasksFileConflicts = false;

  constructor(
    protected readonly git: GitRunner,
    private readonly topLevel: string,
    protected readonly prefix: string,
    protected readonly into: string,
    protected readonly target: string
  ) {}

  async close(): Promise<void> {
    for (const copy of this.copies.values()) {
      await copy.remove();
    }
  }

  protected async prepare(): Promise<void> {
    this.settings = await plainMergeSettings(this.git);
  }

  protected add(status: CheckStatus, title: string, detail: string, cause?: string): void {
    this.checks.push({ title, status, detail, ...(cause === undefined ? {} : { cause }) });
  }

  /** AgentShield's own files are left out: task resolve settles them, and they hold no code. */
  protected codeFiles(files: string[]): string[] {
    const inProject = files.map((file) => path.posix.relative(this.prefix, file));
    if (inProject.includes(TASKS_FILE)) this.tasksFileConflicts = true;
    return inProject.filter((file) => !ownFiles.includes(file));
  }

  protected read(commit: string, file: string): Promise<string | null> {
    return this.git(["cat-file", "blob", `${commit}:${path.posix.normalize(`${this.prefix}${file}`)}`]).catch(() => null);
  }

  protected async changedFiles(from: string, to: string): Promise<string[]> {
    const output = await this.git(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]);
    return output.split("\0").filter(Boolean).map((file) => path.posix.relative(this.prefix, file)).filter((file) => !ownFiles.includes(file));
  }

  protected async readSide(name: string, ref = name): Promise<Side> {
    const commit = await resolveRef(this.git, ref);
    if (await this.git(["merge-base", "--is-ancestor", commit, this.target]).then(() => true, () => false)) {
      throw new Error(`${name} has no commit that ${this.into} lacks, so there is nothing to check.`);
    }
    const merge = await mergeCommits(this.git, this.settings, this.target, commit);
    const conflicts = this.codeFiles(merge.conflicts);
    return { name, commit, alone: merge.commit, conflicts, files: await this.changedFiles(this.target, merge.commit), tasks: [], approved: [] };
  }

  /** The records and rules come from each branch, so a code matches only the contract the user approved. */
  protected async matchApprovals(approvals: string[]): Promise<void> {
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
        this.add("missing", `Commands of ${side.name} are known`, "No approval code matches a task on this branch, so nothing shows what it must keep.", side.name);
      }
    }
    for (const code of unmatched) {
      this.add("failed", `Approval code ${code} matches a task`,
        "No branch holds that task as you approved it. Commit AGENT_TASKS.md, or check whether the record or agentshield.config.json changed.", code);
    }
  }

  protected async copyOf(commit: string): Promise<ProjectCopy> {
    const copy = this.copies.get(commit)
      ?? await copyCommit(this.git, this.topLevel, this.prefix, commit, [], await packageFolders(this.git, commit));
    this.copies.set(commit, copy);
    return copy;
  }

  private async runOn({ commit, title }: Version, commands: string[]): Promise<Results> {
    const copy = await this.copyOf(commit);
    process.stderr.write(`AgentShield: Running the acceptance commands on ${title}.\n`);
    return new Map((await runAcceptanceCommands(copy.root, commands, "stderr")).map((item) => [item.command, item]));
  }

  /** Runs the commands once per version. The same version must always get the same commands. */
  protected async firstRun(version: Version, commands: string[]): Promise<Results> {
    const results = this.firstRuns.get(version.commit) ?? await this.runOn(version, commands);
    this.firstRuns.set(version.commit, results);
    return results;
  }

  /** Whether `command` still passes after a change. The version before it, and a second run, are needed only to explain a failure. */
  protected async compare(command: string, commands: string[], after: Version, before: Version): Promise<Outcome> {
    if (passes(await this.firstRun(after, commands), command)) return "passes";
    if (!passes(await this.firstRun(before, commands), command)) return "fails without the change";
    const again = this.secondRuns.get(after.commit) ?? await this.runOn({ ...after, title: `${after.title} once more` }, commands);
    this.secondRuns.set(after.commit, again);
    return passes(again, command) ? "unreliable" : "broken";
  }
}
