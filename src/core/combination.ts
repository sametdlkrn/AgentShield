import path from "node:path";
import fs from "fs-extra";
import { simpleGit } from "simple-git";
import { resolveRef } from "../git/gitClient";
import { mergeCommits } from "../git/merge";
import { withHonestGit } from "../git/workingTree";
import { lostBehaviorTests, mayHoldTests } from "./landedWork";
import { comparePackages, isPackageJson, OTHER_MANIFESTS } from "./dependencies";
import { TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { CheckStatus, decideVerdict, inline } from "./report";
import { findSharedWork, FileChange } from "./sharedWork";
import { isContractEdited } from "./tasks";
import { COPY_LIMITS, passes, Side, Trial, TrialBranch, TrialCheck } from "./trial";
import { AgentTask } from "./types";

export type CombinationVerdict = "compatible" | "conflict" | "insufficient_evidence";

export interface Combination {
  schemaVersion: 1;
  generatedAt: string;
  verdict: CombinationVerdict;
  into: { name: string; commit: string };
  branches: TrialBranch[];
  /** Facts, each from a merge or a command that ran. */
  checks: TrialCheck[];
  /** Places where the branches meet. They do not affect the verdict. */
  suspicions: string[];
  notes: string[];
}

export interface NamedRef {
  /** How the result calls the branch. */
  name: string;
  ref: string;
}

export interface CombineOptions {
  branches: (string | NamedRef)[];
  into: string;
  approvals: string[];
}

const quote = (items: string[]) => items.map((item) => `"${item}"`).join(", ");

export async function combineBranches(root: string, options: CombineOptions): Promise<Combination> {
  const branches = new Map(options.branches.map((item) => (typeof item === "string" ? [item, item] : [item.name, item.ref])));
  const prefix = (await simpleGit(root).raw(["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
  return withHonestGit(root, async (git, _ordinary, topLevel) => {
    const trial = new CombinationTrial(git, topLevel, prefix, options.into, await resolveRef(git, options.into));
    try {
      return await trial.run(branches, options.approvals);
    } finally {
      await trial.close();
    }
  });
}

class CombinationTrial extends Trial {
  private commands: string[] = [];

  async run(branches: Map<string, string>, approvals: string[]): Promise<Combination> {
    await this.prepare();
    for (const [name, ref] of branches) {
      this.sides.push(await this.readSide(name, ref));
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
    if (this.tasksFileConflicts) {
      this.notes.push(`Git will report a conflict in ${TASKS_FILE}, because several branches added a task. Run "agentshield task resolve" during the merge.`);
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
        this.add("failed", `${side.name} merges into ${this.into}`, `Git cannot merge ${side.conflicts.join(", ")}, even without the other branches.`, side.name);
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

  private async checkTasks(merged: string): Promise<void> {
    const combined = { commit: merged, title: "the combined code" };
    if (this.commands.length) await this.firstRun(combined, this.commands);
    const outcomes = new Map<string, Omit<TrialCheck, "title">>();

    const judge = async (side: Side, command: string): Promise<Omit<TrialCheck, "title">> => {
      const outcome = await this.compare(command, this.commands, combined, { commit: side.alone, title: `${side.name} alone` });
      if (outcome === "passes") {
        return { status: "passed", detail: "It passes on the combined code." };
      }
      if (outcome === "fails without the change") {
        return {
          status: "missing",
          detail: `It fails with ${side.name} alone too, so it shows nothing about the combination. ${COPY_LIMITS}`
        };
      }
      if (outcome === "unreliable") {
        return { status: "missing", detail: "It failed once and passed once on the combined code, so the result is not reliable." };
      }
      const others = this.sides.filter((other) => other !== side);
      const otherPackages: string[] = [];
      for (const other of others) {
        if (await this.changesPackages(other)) otherPackages.push(other.name);
      }
      if (otherPackages.length) {
        return {
          status: "missing",
          detail: `It passes with ${side.name} alone and fails, twice, on the combined code. But ${otherPackages.join(", ")} changes dependencies, and the temporary copy has only the packages installed here, so a missing package may be the only reason.`
        };
      }
      const culprits: string[] = [];
      if (passes(await this.firstRun({ commit: this.target, title: `${this.into} alone` }, this.commands), command)) {
        for (const other of others) {
          if (!passes(await this.firstRun({ commit: other.alone, title: `${other.name} alone` }, this.commands), command)) culprits.push(other.name);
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
    outcome: (command: string) => Omit<TrialCheck, "title"> | undefined
  ): Omit<TrialCheck, "title"> {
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

  /** Whether a branch needs packages that the project folder may not have. */
  private async changesPackages(side: Side): Promise<boolean> {
    for (const file of side.files) {
      if (OTHER_MANIFESTS.test(file)) return true;
      if (!isPackageJson(file)) continue;
      try {
        if (comparePackages(await this.read(this.target, file), await this.read(side.alone, file)).changed.length) return true;
      } catch {
        return true;
      }
    }
    return false;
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
  compatible: ["COMPATIBLE", "The branches work together, as far as the commands of these tasks test it. Each branch still needs its own report."],
  conflict: ["CONFLICT", "Do not merge all of these branches as they are. Merge one, bring the others up to date with it, and have the failures below fixed there."],
  insufficient_evidence: ["INSUFFICIENT EVIDENCE", "No conflict was found, but nobody knows yet whether the branches work together. Settle the points under \"Not known\", then run this again."]
};

export function renderCombination(result: Combination): string {
  const [label, advice] = VERDICTS[result.verdict];
  const section = (title: string, status: CheckStatus) => {
    const checks = result.checks.filter((check) => check.status === status);
    return checks.length ? ["", `## ${title}`, "", ...checks.map((check) => `- ${inline(check.title)}: ${inline(check.detail)}`)] : [];
  };
  const list = (title: string, items: string[]) => (items.length ? ["", `## ${title}`, "", ...items.map((item) => `- ${inline(item)}`)] : []);
  return `${[
    "# Do these branches work together?",
    "",
    `**Verdict: ${label}**`,
    "",
    advice,
    "",
    ...result.branches.map((branch) => `- ${inline(branch.name)} at ${branch.commit.slice(0, 12)}: ${branch.files.length} file(s) changed`),
    `- Merged into ${inline(result.into.name)} at ${result.into.commit.slice(0, 12)}, in a temporary copy`,
    ...section("Problems: these break when the branches are merged", "failed"),
    ...section("Not known", "missing"),
    ...list("Worth a look (does not change the verdict)", result.suspicions),
    ...section("Works on the merged code", "passed"),
    ...list("Good to know", result.notes)
  ].join("\n")}\n`;
}
