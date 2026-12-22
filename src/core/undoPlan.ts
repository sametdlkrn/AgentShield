import fs from "fs-extra";
import path from "node:path";
import { simpleGit } from "simple-git";
import { CONFIG_FILE, defaultConfig, parseConfig } from "../config/config";
import { resolveRef } from "../git/gitClient";
import { mergeCommits } from "../git/merge";
import { withHonestGit } from "../git/workingTree";
import { comparePackages, isPackageJson, OTHER_MANIFESTS, packageScripts } from "./dependencies";
import { TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { decideVerdict } from "./report";
import { filterIgnoredChangedFiles, isRiskAllowed, levelFromScore, scoreChangedFiles } from "./risk";
import { FileChange, findSharedWork, importedFiles, SCRIPT, withoutExtension } from "./sharedWork";
import { isContractEdited, parseTasks } from "./tasks";
import { COPY_LIMITS, Outcome, Side, TrialCheck, Version } from "./trial";
import { AgentTask } from "./types";
import { undoCommands, UndoPlan } from "./undoReport";
import { describeCommit, describeTask, listSome, UndoOptions, UndoSteps } from "./undoSteps";

export async function planUndo(root: string, options: UndoOptions): Promise<UndoPlan> {
  const prefix = (await simpleGit(root).raw(["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
  return withHonestGit(root, async (git, _ordinary, topLevel) => {
    const trial = new UndoTrial(git, topLevel, prefix, options.from, await resolveRef(git, options.from));
    try {
      return await trial.plan(options);
    } finally {
      await trial.close();
    }
  });
}

class UndoTrial extends UndoSteps {
  private suspicions: string[] = [];
  private files: string[] = [];
  /** Set when the undo needs packages other than the installed ones, so a failing command is no proof. */
  private packagesDiffer = false;

  async plan(options: UndoOptions): Promise<UndoPlan> {
    await this.prepare();
    // Copies change the index that git uses here, so this comes first.
    if ((await this.git(["status", "--porcelain=v1"])).trim()) {
      this.notes.push("The project folder has uncommitted changes. They are not part of this plan. Commit or stash them before you run the commands.");
    }
    const records = parseTasks(await this.read(this.target, TASKS_FILE) ?? "");
    this.undone = await this.selectTasks(records, options);
    this.remaining = records.filter((task) => !this.undone.includes(task));
    await this.findSteps(options.commits);
    this.checkOwnership();

    const undone = this.steps.length && this.separable ? await this.undo() : undefined;
    if (undone) {
      this.files = await this.changedFiles(this.target, undone);
      if (!this.files.length) {
        this.add("missing", "There is work to undo", `${this.into} no longer contains any change from these commits. It may have been undone already.`);
      } else {
        await this.noteRisk(undone);
        await this.checkPackages(undone);
        await this.checkReferences(undone);
        await this.checkRemainingTasks(undone);
      }
    }
    for (const name of [...new Set(options.branches)]) {
      this.sides.push(await this.readSide(name));
    }
    await this.matchApprovals(options.approvals);
    if (undone && this.files.length) {
      for (const side of this.sides) {
        await this.checkBranch(side, undone);
      }
    }

    const verdict = decideVerdict(this.checks);
    const result: UndoPlan = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      verdict: !this.separable ? "not_separable" : verdict === "accepted" ? "safe" : verdict === "rejected" ? "breaks_other_work" : "uncertain",
      from: { name: this.into, commit: this.target },
      tasks: this.undone.map(({ id, scope }) => ({ id, scope })),
      steps: this.steps.map(({ commit, subject, parents }) => ({ commit, subject, merge: parents.length > 1 })),
      files: this.files,
      branches: this.sides.map(({ name, commit, files, tasks }) => ({ name, commit, files, tasks })),
      checks: this.checks,
      suspicions: this.suspicions,
      notes: this.notes,
      commands: []
    };
    if (this.files.length && (result.verdict === "safe" || result.verdict === "uncertain")) {
      const accept = [...new Set(this.remaining.filter((task) => !isContractEdited(task)).flatMap((task) => task.acceptanceCommands))];
      const { commands, notes } = undoCommands(result, this.settle, accept);
      result.commands = commands;
      result.notes.push(...notes);
    }
    return result;
  }

  /** An undo can be a large change itself. The user should not learn that only from a rejected pull request. */
  private async noteRisk(undone: string): Promise<void> {
    const rules = await this.read(this.target, CONFIG_FILE);
    const config = rules === null ? defaultConfig : parseConfig(JSON.parse(rules.replace(/^\uFEFF/, "")));
    const [output, tree] = [await this.git(["diff-tree", "-r", "-z", "--no-renames", "--numstat", this.target, undone]), await this.projectTree(undone)];
    const files = output.split("\0").filter(Boolean).map((line) => {
      const [additions, deletions, file] = line.split("\t");
      const name = path.posix.relative(this.prefix, file);
      return { path: name, status: "M", additions: Number(additions) || 0, deletions: Number(deletions) || 0, isDeleted: !tree.includes(name) };
    }).filter((file) => this.files.includes(file.path));
    const risk = levelFromScore(scoreChangedFiles(filterIgnoredChangedFiles(files, config), config, []).score);
    if (!isRiskAllowed(risk, config.allowedRiskLevel)) {
      this.notes.push(`The undo is itself a ${risk} risk change, for example because it deletes files, and ${CONFIG_FILE} allows ${config.allowedRiskLevel}. check and report will reject it until you decide otherwise.`);
    }
  }

  /** The copy uses the packages that are installed now, which may not be the ones the undone code gets. */
  private async checkPackages(undone: string): Promise<void> {
    const title = "The commands ran with the right packages";
    const other = this.files.filter((file) => OTHER_MANIFESTS.test(file));
    const removed = new Set<string>();
    const changed = new Set<string>(other);
    for (const file of this.files.filter(isPackageJson)) {
      try {
        const difference = comparePackages(await this.read(this.target, file), await this.read(undone, file));
        difference.removed.forEach((name) => removed.add(name));
        difference.changed.forEach((name) => changed.add(name));
      } catch {
        changed.add(file);
      }
    }
    if (changed.size) {
      this.packagesDiffer = true;
      this.add("missing", title, `The undo changes ${listSome([...changed])}, but the copy has the packages that are installed now. After the undo, install the packages and run the commands again.`);
    }
    if (removed.size) {
      const { root } = await this.copyOf(undone);
      const used = new Map<string, string>();
      for (const file of await this.projectTree(undone)) {
        if (!SCRIPT.test(file) && !isPackageJson(file)) continue;
        const content = await fs.readFile(path.join(root, file), "utf8").catch(() => "");
        const text = isPackageJson(file) ? packageScripts(content) : content;
        for (const name of removed) {
          const pattern = name.replace(/^override /, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (!used.has(name) && new RegExp(isPackageJson(file) ? `(^|[\\s/])${pattern}($|\\s)` : `["'\`]${pattern}(/[^"'\`]*)?["'\`]`).test(text)) used.set(name, file);
        }
      }
      if (used.size) {
        this.add("missing", "The remaining code does not need the removed packages",
          `The undo removes ${[...used].map(([name, file]) => `${name}, which ${file} still names`).join("; ")}. The commands could not notice, because the copy still has the package.`);
      }
      this.notes.push(`The undo removes ${listSome([...removed])} from package.json. Install the packages again afterwards.`);
    }
  }

  private async projectTree(commit: string): Promise<string[]> {
    return (await this.git(["ls-tree", "-r", "-z", "--name-only", commit])).split("\0").filter(Boolean)
      .map((file) => path.posix.relative(this.prefix, file)).filter((file) => !file.startsWith("../"));
  }

  /** Later work that uses the undone code without sharing a line with it, which git does not notice. */
  private async checkReferences(undone: string): Promise<void> {
    const { root } = await this.copyOf(undone);
    const read = (file: string) => fs.readFile(path.join(root, file), "utf8").catch(() => null);
    const oldest = this.history.indexOf(this.steps[this.steps.length - 1]);
    const later = this.history.slice(0, oldest).filter((commit) => !this.steps.includes(commit));
    const changes = new Map<string, FileChange>();
    for (const file of this.files) {
      changes.set(`undo\n${file}`, { branch: "the undo", path: file, content: await read(file) });
    }
    for (const commit of later) {
      const branch = this.describeSource(commit);
      for (const file of this.projectFiles(commit)) {
        changes.set(`${branch}\n${file}`, { branch, path: file, content: await read(file) });
      }
    }
    // What two later tasks share has nothing to do with this undo.
    this.suspicions.push(...findSharedWork([...changes.values()], "the undo"));

    const unrecorded = later.filter((commit) => !this.broughtBy.get(commit.commit)?.length && this.projectFiles(commit).length);
    if (unrecorded.length) {
      this.notes.push(`${unrecorded.length} later commit(s) belong to no task, so only the commands of other tasks cover them: ${listSome(unrecorded.map(describeCommit))}.`);
    }

    const tree = await this.projectTree(undone);
    const deleted = new Set<string>();
    const present = new Set(tree.filter((file) => SCRIPT.test(file)).map(withoutExtension));
    for (const file of this.files.filter((item) => SCRIPT.test(item) && !tree.includes(item))) {
      const name = withoutExtension(file);
      for (const spelling of [name, name.replace(/\/index$/, "")]) {
        if (!present.has(spelling) && !present.has(`${spelling}/index`)) deleted.add(spelling);
      }
    }
    if (deleted.size) {
      const users: string[] = [];
      for (const file of tree.filter((item) => SCRIPT.test(item))) {
        const lost = [...importedFiles({ path: file, content: await read(file) })].filter((name) => deleted.has(name));
        if (lost.length) users.push(`${file} imports ${lost.join(", ")}`);
      }
      if (users.length) {
        this.add("missing", "Nothing still imports a deleted file", `${listSome(users)}. The undo deletes what they import. A command that does not load these files cannot notice.`);
      }
    }
  }

  private judge(outcome: Outcome, after: string): Omit<TrialCheck, "title"> {
    switch (outcome) {
      case "passes":
        return { status: "passed", detail: `It passes ${after}.` };
      case "fails without the change":
        return { status: "missing", detail: `It fails without the undo too, so it shows nothing about it. ${COPY_LIMITS}` };
      case "unreliable":
        return { status: "missing", detail: `It failed once and passed once ${after}, so the result is not reliable.` };
      case "broken":
        return this.packagesDiffer
          ? { status: "missing", detail: `It passes now and fails, twice, ${after}. That may come from the installed packages, which the undo changes.` }
          : { status: "failed", detail: `It passes now and fails, twice, ${after}. This work needs the change you want to undo.` };
    }
  }

  private async checkCommands(owner: string, tasks: AgentTask[], commands: string[], after: Version, before: Version, when: string): Promise<void> {
    for (const task of tasks) {
      const label = `${owner}${describeTask(task)}`;
      if (!task.acceptanceCommands.length) {
        this.add("missing", `${label}: still works`, "The task has no acceptance command, so nothing shows whether the undo breaks it.");
      }
      for (const command of task.acceptanceCommands) {
        this.checks.push({ title: `${label}: ${command}`, ...this.judge(await this.compare(command, commands, after, before), when) });
      }
    }
  }

  /** A linked test can come from the undone work. The behavior then loses its proof, even if every command still passes. */
  private async checkLinkedTests(owner: string, tasks: AgentTask[], before: string, after: string): Promise<void> {
    if (!tasks.some((task) => task.behaviorTests?.some((link) => link.files.length))) return;
    const [now, then] = [await this.projectTree(before), await this.projectTree(after)];
    for (const task of tasks) {
      for (const { behavior, files } of task.behaviorTests ?? []) {
        const tests = now.filter((file) => matchesAnyPath(file, files));
        const lost = tests.filter((file) => !then.includes(file));
        if (lost.length && lost.length === tests.length) {
          this.add("failed", `${owner}${describeTask(task)}: ${behavior}`, `The undo removes its only test: ${listSome(lost)}.`);
        } else if (lost.length) {
          this.suspicions.push(`The undo removes ${listSome(lost)}, one of the tests for "${behavior}" of ${owner}${describeTask(task)}.`);
        }
      }
    }
  }

  private async checkRemainingTasks(undone: string): Promise<void> {
    const intact = this.remaining.filter((task) => !isContractEdited(task));
    for (const task of this.remaining.filter((item) => !intact.includes(item))) {
      this.add("missing", `${describeTask(task)}: still works`, `Its record in ${this.into} was edited after AgentShield wrote it, so its commands were not run.`);
    }
    if (!this.remaining.length) {
      this.add("missing", "The remaining code still works", `${this.into} holds no other task, so there is no command that shows it.`);
    }
    const commands = [...new Set(intact.flatMap((task) => task.acceptanceCommands))];
    await this.checkCommands("", intact, commands,
      { commit: undone, title: `${this.into} without the undone work` }, { commit: this.target, title: `${this.into} as it is` }, "after the undo");
    await this.checkLinkedTests("", intact, this.target, undone);
    const unlinked = intact.filter((task) => task.protectedBehaviors.some((behavior) => !task.behaviorTests?.some((link) => link.behavior === behavior)));
    if (unlinked.length) {
      this.notes.push(`Some protected behaviors have no linked test, so only the commands speak for them: ${listSome(unlinked.map(describeTask))}.`);
    }
  }

  /** An open branch was made for the code before the undo. It has to work on the code after it. */
  private async checkBranch(side: Side, undone: string): Promise<void> {
    if (side.conflicts.length) {
      this.add("missing", `${side.name} still merges after the undo`, `Git cannot merge ${side.conflicts.join(", ")} even without the undo, so nothing can be said about it.`);
      return;
    }
    const merge = await mergeCommits(this.git, this.settings, undone, side.commit);
    const conflicts = this.codeFiles(merge.conflicts);
    if (conflicts.length) {
      this.add("failed", `${side.name} still merges after the undo`, `It merges now. After the undo, git reports a conflict in ${conflicts.join(", ")}.`);
      return;
    }
    // A branch that got the work some other way than from here brings it back: git does not know that it was undone.
    const records = parseTasks(await this.read(side.commit, TASKS_FILE) ?? "");
    if (this.undone.some((task) => records.some((record) => record.id === task.id))) {
      const returned = (await this.changedFiles(undone, merge.commit)).filter((file) => this.files.includes(file));
      const contained = await Promise.all(this.steps.map(({ commit }) =>
        this.git(["merge-base", "--is-ancestor", commit, side.commit]).then(() => true, () => false)));
      if (returned.length && !contained.every(Boolean)) {
        this.add("failed", `${side.name} does not bring the undone work back`,
          `The branch holds its own copy of that work, so merging it after the undo changes ${listSome(returned)} again.`);
        return;
      }
    }
    this.add("passed", `${side.name} still merges after the undo`, "Git reports no conflict in the code.");
    const commands = [...new Set(side.approved.flatMap((task) => task.acceptanceCommands))];
    await this.checkCommands(`${side.name}, `, side.approved, commands,
      { commit: merge.commit, title: `${side.name} after the undo` }, { commit: side.alone, title: `${side.name} without the undo` },
      `when ${side.name} is merged after the undo`);
    await this.checkLinkedTests(`${side.name}, `, side.approved, side.alone, merge.commit);
  }
}
