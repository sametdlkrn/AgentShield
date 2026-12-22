import path from "node:path";
import fs from "fs-extra";
import { simpleGit } from "simple-git";
import { readFilesAtCommit, TargetPosition } from "../git/gitClient";
import { GitRunner, withHonestGit } from "../git/workingTree";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { copyCommit } from "./originalTests";
import { TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import type { ReportCheck } from "./report";
import { isContractEdited, parseTasks } from "./tasks";
import { isPackageManifest, isTestRelated } from "./testFiles";
import { findTestChanges, TestFileVersions } from "./testChanges";
import { AgentTask, CommandEvidence } from "./types";

/** Linked tests of a task that someone else's change removed or skipped. A permission in the other task does not matter. */
export function lostBehaviorTests(task: AgentTask, versions: TestFileVersions[]): { behavior: string; detail: string }[] {
  const certain = findTestChanges(versions).filter((finding) => finding.certainty === "certain");
  return (task.behaviorTests ?? []).flatMap(({ behavior, files }) => {
    const details = versions.filter((version) => matchesAnyPath(version.path, files)).flatMap((version) => {
      const found = certain.filter((finding) => finding.file === version.path).map((finding) => `${finding.file}: ${finding.message}`);
      return found.length || version.after !== null || version.before === null ? found : [`${version.path} was deleted.`];
    });
    return details.length ? [{ behavior, detail: details.join(" ") }] : [];
  });
}

/** Files whose change can take away a linked test. Only these need to be read. */
export function mayHoldTests(file: string, tasks: AgentTask[]): boolean {
  return isTestRelated(file) || tasks.some((task) => task.behaviorTests?.some((item) => matchesAnyPath(file, item.files)));
}

/** Tasks that reached the target after this one started. Their records come from the target, not from this branch. */
async function landedTasks(root: string, task: AgentTask, position: TargetPosition): Promise<AgentTask[]> {
  if (position.baseCommit === task.baseCommit) {
    return [];
  }
  const read = async (commit: string | null) => parseTasks((await readFilesAtCommit(root, commit, [TASKS_FILE])).get(TASKS_FILE) ?? "");
  const known = new Map((await read(task.baseCommit)).map((item) => [item.id, item.status]));
  // A record that was already there counts only when it was completed since then.
  return (await read(position.baseCommit)).filter((item) =>
    item.id !== task.id && (!known.has(item.id) || (item.status === "completed" && known.get(item.id) === "active")));
}

/** Repository folders that may hold installed packages. */
export async function packageFolders(git: GitRunner, commit: string): Promise<string[]> {
  return (await git(["ls-tree", "-r", "-z", "--name-only", commit])).split("\0").filter(isPackageManifest).map((file) => path.posix.dirname(file));
}

const byCommand = (evidence: CommandEvidence[]) => new Map(evidence.map((item) => [item.command, item]));

/** Runs the commands on the target without this change, to tell whose fault a failure is. */
async function runOnTarget(root: string, commit: string, commands: string[]): Promise<Map<string, CommandEvidence>> {
  const prefix = (await simpleGit(root).raw(["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
  return withHonestGit(root, async (git, _ordinary, topLevel) => {
    const copy = await copyCommit(git, topLevel, prefix, commit, [], await packageFolders(git, commit));
    try {
      return byCommand(await runAcceptanceCommands(copy.root, commands, "stderr"));
    } finally {
      await copy.remove();
    }
  });
}

/**
 * Checks this change together with the work that was merged into the target since the task started: whether the branch
 * holds all of it, and whether the tasks behind it still pass. `task` carries the results of its own commands on the present code.
 */
export async function landedWorkChecks(
  root: string,
  task: AgentTask,
  position: TargetPosition,
  target: string,
  { changedPaths, run }: { changedPaths: string[]; run: boolean }
): Promise<ReportCheck[]> {
  const section = "combined" as const;
  const checks: ReportCheck[] = [{
    id: "combined.current",
    section,
    title: `The branch contains everything in ${target}`,
    ...(position.missingCommits
      ? {
        status: "missing",
        detail: `${target} has ${position.missingCommits} commit(s) that this branch does not have, so the two were not tested together.`,
        decision: `Merge ${target} into this branch, then run the report again.`
      }
      : { status: "passed", detail: "The results in this report are for the combined code." })
  }];

  const landed = await landedTasks(root, task, position);
  if (!landed.length) {
    return checks;
  }
  const files = changedPaths.filter((file) => mayHoldTests(file, landed));
  const before = files.length ? await readFilesAtCommit(root, position.baseCommit, files) : new Map<string, string>();
  const versions = await Promise.all(files.map(async (file): Promise<TestFileVersions> => ({
    path: file,
    before: before.get(file) ?? null,
    after: await fs.readFile(path.join(root, file), "utf8").catch(() => null)
  })));

  const results = byCommand(task.evidence ?? []);
  for (const [index, other] of landed.entries()) {
    const add = (status: ReportCheck["status"], detail: string, decision?: string) => checks.push({
      id: `combined.${index + 1}`, section, title: `Merged task still holds: ${other.scope} (${other.id})`, status, detail, ...(decision ? { decision } : {})
    });
    const lost = lostBehaviorTests(other, versions);
    if (isContractEdited(other)) {
      add("missing", `Its record in ${target} was edited after AgentShield wrote it, so its commands were not run.`);
    } else if (lost.length) {
      add("failed", lost.map((item) => `"${item.behavior}" loses its test. ${item.detail}`).join(" "));
    } else if (!other.acceptanceCommands.length) {
      add("missing", "It has no acceptance command, so nothing shows whether it still works.");
    } else if (!run) {
      add("missing", "Its commands were not run. They run only with --approved.");
    } else {
      if (other.acceptanceCommands.some((command) => !results.has(command))) {
        for (const item of await runAcceptanceCommands(root, other.acceptanceCommands, "stderr")) {
          if (!results.has(item.command)) results.set(item.command, item);
        }
      }
      const failing = other.acceptanceCommands.filter((command) => evidenceStatus(results.get(command)) !== "verified");
      if (!failing.length) {
        add("passed", `${other.acceptanceCommands.map((command) => `"${command}"`).join(", ")} passed on the combined code.`);
        continue;
      }
      const alone = await runOnTarget(root, position.baseCommit, other.acceptanceCommands);
      const broken = failing.filter((command) => evidenceStatus(alone.get(command)) === "verified");
      const again = broken.length ? byCommand(await runAcceptanceCommands(root, other.acceptanceCommands, "stderr")) : undefined;
      const certain = broken.filter((command) => evidenceStatus(again?.get(command)) !== "verified");
      if (certain.length) {
        add("failed", `${certain.map((command) => `"${command}"`).join(", ")} passed before this change and fails with it, twice.`,
          `This change breaks "${other.scope}", which was merged while it was being made. Send the work back.`);
      } else {
        add("missing", broken.length
          ? "A command failed once and passed once on the combined code, so the result is not reliable."
          : `${failing.map((command) => `"${command}"`).join(", ")} fails in a temporary copy without this change too, so it shows nothing about this change.`);
      }
    }
  }
  return checks;
}
