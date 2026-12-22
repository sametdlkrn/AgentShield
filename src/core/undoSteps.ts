import path from "node:path";
import { resolveRef } from "../git/gitClient";
import { findAddedLines, HistoryCommit, listMainline, readHistory } from "../git/history";
import { replaceFile, undoCommit } from "../git/merge";
import { ownFiles, TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { mergeTaskFiles } from "./taskMerge";
import { isContractEdited, parseTasks } from "./tasks";
import { Trial } from "./trial";
import { AgentTask } from "./types";
import { Settlement, short } from "./undoReport";

export interface UndoOptions {
  task: string;
  /** Branch that holds the task's work. */
  from: string;
  /** Tasks that may be undone together with it. */
  also: string[];
  /** Commits that make up the work, when the history does not show it. */
  commits: string[];
  /** Open branches that must still work after the undo. */
  branches: string[];
  approvals: string[];
}

const RECORD = /^### \S/;
const LISTED = 10;
const TASK_ID = /^[\w.-]+$/;

export const describeCommit = ({ commit, subject }: Pick<HistoryCommit, "commit" | "subject">) => `${short(commit)} "${subject}"`;
export const listSome = (items: string[]) => [...items.slice(0, LISTED), ...(items.length > LISTED ? [`and ${items.length - LISTED} more`] : [])].join(", ");
export const describeTask = (task: AgentTask) => `${task.scope} (${task.id})`;

/** Finds the commits behind a task and takes them out of a trial copy. */
export class UndoSteps extends Trial {
  protected separable = true;
  protected undone: AgentTask[] = [];
  protected remaining: AgentTask[] = [];
  /** Record ids by the commit that brought them. */
  protected readonly broughtBy = new Map<string, string[]>();
  protected history: HistoryCommit[] = [];
  protected steps: HistoryCommit[] = [];
  /** After each step: whether the user has to settle AGENT_TASKS.md. */
  protected readonly settle: Settlement[] = [];

  /** The work cannot be taken out on its own. */
  protected block(title: string, detail: string): void {
    this.separable = false;
    this.add("failed", title, detail);
  }

  protected async selectTasks(records: AgentTask[], options: UndoOptions): Promise<AgentTask[]> {
    const selected: AgentTask[] = [];
    for (const id of [...new Set([options.task, ...options.also])]) {
      const matches = records.filter((task) => task.id === id);
      if (matches.length > 1) {
        throw new Error(`${TASKS_FILE} on ${this.into} holds two records with the id ${id}.`);
      }
      if (!matches.length) {
        const holders: string[] = [];
        for (const name of options.branches) {
          const other = await this.read(await resolveRef(this.git, name), TASKS_FILE);
          if (parseTasks(other ?? "").some((task) => task.id === id)) holders.push(name);
        }
        throw new Error(`${id} is not in ${this.into}, so there is nothing to undo there. `
          + (holders.length
            ? `It is on ${holders.join(", ")}. Leave that work unmerged, or pass the branch as --from to take only this task out of it.`
            : "Work that was never committed is not covered. If the task is on another branch, pass that branch as --from."));
      }
      if (!TASK_ID.test(id)) {
        throw new Error("The task id holds characters that AgentShield never writes.");
      }
      selected.push(matches[0]);
    }
    return selected;
  }

  protected projectFiles(commit: HistoryCommit): string[] {
    return commit.files.map((file) => path.posix.relative(this.prefix, file)).filter((file) => !ownFiles.includes(file));
  }

  /** Finds the commits that brought the tasks. A merge is certain, single commits may leave part of the work out. */
  protected async findSteps(named: string[]): Promise<void> {
    const mainline = await listMainline(this.git, this.target);
    const position = new Map(mainline.map((commit, index) => [commit, index]));
    const recordChanges = await findAddedLines(this.git, this.target, `${this.prefix}${TASKS_FILE}`, RECORD);
    for (const { commit, added } of recordChanges) {
      this.broughtBy.set(commit, added.map((line) => line.slice(4).trim()));
    }
    const sources = new Map<AgentTask, string>();
    for (const task of this.undone) {
      const commits = [...this.broughtBy].filter(([, ids]) => ids.includes(task.id)).map(([commit]) => commit);
      if (commits.length !== 1) {
        this.block(`The work of ${describeTask(task)} can be found`,
          commits.length ? `Its record was added ${commits.length} times: ${commits.map(short).join(", ")}. The work was taken out and put back before.` : "No commit shows when its record was added.");
        return;
      }
      sources.set(task, commits[0]);
    }

    const chosen = new Set(sources.values());
    const resolved = await Promise.all(named.map((name) => resolveRef(this.git, name)));
    for (const [index, commit] of resolved.entries()) {
      if (!position.has(commit)) {
        throw new Error(`${named[index]} is not a commit made on ${this.into} itself. For merged work, name the merge commit.`);
      }
      chosen.add(commit);
    }
    const missing = named.length ? [...new Set(sources.values())].filter((commit) => !resolved.includes(commit)) : [];
    if (missing.length) {
      throw new Error(`${missing.map(short).join(", ")} brought the task record, so it belongs to the work. Name it with --commit too.`);
    }

    const bases = this.undone.map((task) => task.baseCommit);
    const oldestStep = Math.max(...[...chosen].map((commit) => position.get(commit)!));
    const start = Math.max(oldestStep + 1, ...bases.map((base) => position.get(base ?? "") ?? 0));
    if (start >= mainline.length) {
      this.block("The state before the work is known", `${short(mainline[oldestStep])} is the first commit this copy of the repository has.`);
      return;
    }
    this.history = await readHistory(this.git, mainline[start], this.target);
    this.steps = this.history.filter(({ commit }) => chosen.has(commit));
    if (!named.length) {
      for (const [task, source] of sources) {
        await this.checkCompleteness(task, source, position);
      }
    }
  }

  /** Looks for commits that may hold more of the task's work than the one that brought its record. */
  private async checkCompleteness(task: AgentTask, source: string, position: Map<string, number>): Promise<void> {
    const at = position.get(source)!;
    const step = this.steps.find(({ commit }) => commit === source)!;
    const isMerge = step.parents.length > 1;
    const original = parseTasks(await this.read(source, TASKS_FILE) ?? "").find((item) => item.id === task.id);
    const finished = original?.status === "completed" && JSON.stringify(original) === JSON.stringify(task);
    const start = position.get(task.baseCommit ?? "");
    const doubtful = this.history.filter((commit) => {
      const index = position.get(commit.commit)!;
      const inTime = index < at ? !finished : index > at && !isMerge && start !== undefined && index < start;
      return inTime && !this.steps.includes(commit) && !this.broughtBy.get(commit.commit)?.length
        && this.projectFiles(commit).some((file) => matchesAnyPath(file, task.allowedFiles));
    });
    const title = `All work of ${describeTask(task)} is found`;
    const advice = `Look at them, then name every commit of this task with --commit, ${short(source)} included.`;
    if (doubtful.length) {
      this.add("missing", title, `These commits changed files the task could change, and no record says whose they are: ${listSome(doubtful.map(describeCommit))}. ${advice}`);
    } else if (!isMerge && start === undefined) {
      this.add("missing", title, `The task started from a commit that ${this.into} does not contain, so earlier commits may hold part of the work. If ${short(source)} holds all of it, pass --commit ${short(source)}.`);
    } else {
      this.add("passed", title, `${describeCommit(step)} brought it${isMerge ? " as one merge" : ""}.`);
    }
  }

  /** Whether the commits to undo hold someone else's work as well. */
  protected checkOwnership(): void {
    if (!this.steps.length) return;
    for (const task of this.undone.filter(isContractEdited)) {
      this.add("missing", `The record of ${describeTask(task)} is intact`, "It was edited after AgentShield wrote it, so its starting point and its allowed files may be wrong.");
    }
    const others = this.steps.flatMap(({ commit }) => this.broughtBy.get(commit) ?? []).filter((id) => !this.undone.some((task) => task.id === id));
    const known = others.map((id) => this.remaining.find((task) => task.id === id)).filter((task) => task !== undefined);
    if (known.length) {
      this.block("Only this task's work is undone",
        `The same commit also brought ${known.map(describeTask).join(", ")}, so git cannot undo one without the other. `
        + `If they belong together, for example after task create --replaces, add ${known.map((task) => `--also ${task.id}`).join(" ")}.`);
    }
    const allowed = [...this.undone, ...known].flatMap((task) => task.allowedFiles);
    const foreign = [...new Set(this.steps.flatMap((step) => this.projectFiles(step)))].filter((file) => !matchesAnyPath(file, allowed));
    if (foreign.length) {
      this.add("missing", "Every undone file belongs to the task", `The task was not allowed to change ${listSome(foreign)}. That may be someone else's work, and the undo takes it back too.`);
    }
  }

  protected async undo(): Promise<string | undefined> {
    let current = this.target;
    let records = await this.read(current, TASKS_FILE);
    let clean = true;
    for (const step of this.steps) {
      const [parent] = step.parents;
      const result = await undoCommit(this.git, this.settings, current, step.commit, parent);
      current = result.commit;
      const inProject = result.conflicts.map((file) => path.posix.relative(this.prefix, file));
      const conflicts = inProject.filter((file) => !ownFiles.includes(file));
      if (conflicts.length) {
        clean = false;
        const later = this.history.slice(0, this.history.indexOf(step)).filter((commit) => !this.steps.includes(commit));
        const bySource = new Map<string, string[]>();
        for (const file of conflicts) {
          const source = listSome(later.filter((commit) => this.projectFiles(commit).includes(file)).map((commit) => this.describeSource(commit)));
          bySource.set(source, [...bySource.get(source) ?? [], file]);
        }
        for (const [source, files] of bySource) {
          this.block(`${listSome(files)} can be separated`, source
            ? `Later work changed the same or neighboring lines, or changed a file the undo would delete: ${source}. Git cannot tell the two apart.`
            : `Git cannot take ${short(step.commit)} back out.`);
        }
      }
      if (inProject.includes(TASKS_FILE)) {
        const [base, before] = [await this.read(step.commit, TASKS_FILE), await this.read(parent, TASKS_FILE)];
        try {
          if (records === null || before === null) throw new Error("There is no version to go back to.");
          records = mergeTaskFiles(base, records, before);
          current = await replaceFile(this.git, current, path.posix.normalize(`${this.prefix}${TASKS_FILE}`), records);
          this.settle.push("resolve");
        } catch {
          this.settle.push("by hand");
        }
      } else {
        records = await this.read(current, TASKS_FILE);
        this.settle.push("no");
      }
      if (!clean) return undefined;
    }
    this.add("passed", "The change can be taken out on its own", `Git undoes it in ${this.into} without a conflict.`);
    return current;
  }

  protected describeSource(commit: HistoryCommit): string {
    const tasks = (this.broughtBy.get(commit.commit) ?? []).flatMap((id) => this.remaining.find((task) => task.id === id) ?? []);
    return tasks.length ? `${short(commit.commit)} ${tasks.map(describeTask).join(", ")}` : describeCommit(commit);
  }
}
