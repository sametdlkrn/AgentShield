import path from "node:path";
import fs from "fs-extra";
import { simpleGit } from "simple-git";
import { findApprovedTask, UNMATCHED_APPROVAL } from "./approval";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { getGitChanges } from "../git/gitClient";
import { buildReport, DecisionReport, MeasuredChange, ReportEvidence, ReportItem } from "./report";
import { withIgnoredFiles } from "./ignoredFiles";
import { matchesAnyPath } from "./pathMatcher";
import { isContractEdited, listTasks } from "./tasks";
import { isCheckPassing, levelFromScore, ownFiles, scoreChangedFiles } from "./risk";
import { AgentShieldConfig, AgentTask, ChangedFile, CheckResult, TaskClaim } from "./types";

const missing = (detail: string): ReportEvidence => ({ status: "missing", detail });

/**
 * Judges a command by its recorded exit code. `lastChangeAt` is when the measured
 * files last changed: a result older than that describes different code.
 */
export function commandEvidence(task: AgentTask, command: string, lastChangeAt?: number): ReportEvidence {
  if (!task.acceptanceCommands.includes(command)) {
    return missing(`"${command}" is not one of the task's acceptance commands.`);
  }
  const runs = (task.evidence ?? []).filter((item) => item.command === command);
  if (!runs.length) {
    return missing(`No recorded run of "${command}".`);
  }

  const latest = runs.reduce((a, b) => (Date.parse(b.ranAt) >= Date.parse(a.ranAt) ? b : a));
  const ranAt = Date.parse(latest.ranAt);
  if (Number.isNaN(ranAt)) {
    return missing(`The run of "${command}" has no valid time.`);
  }
  const status = evidenceStatus(latest);
  if (status === "unproven") {
    return missing(`"${command}" did not run to completion at ${latest.ranAt}.`);
  }
  if (lastChangeAt !== undefined && lastChangeAt > ranAt) {
    return missing(`"${command}" ran at ${latest.ranAt}, before the latest file change. Run it again.`);
  }
  return {
    status: status === "verified" ? "passed" : "failed",
    detail: `"${command}" exited ${latest.exitCode} at ${latest.ranAt}.`
  };
}

/** The recorded claim status is not trusted on its own; the command result decides. */
function claimEvidence(task: AgentTask, claim: TaskClaim, lastChangeAt?: number): ReportEvidence {
  return claim.command
    ? commandEvidence(task, claim.command, lastChangeAt)
    : missing("The claim is not linked to a command.");
}

/** Claims are stored with single spaces and with "<!--" broken up, so compare in that form. */
const normalizeText = (value: string) => value.trim().replace(/\s+/g, " ").replace(/<!--/g, "< !--");

/** A behavior counts as preserved only when a claim with the same text has evidence. */
export function behaviorEvidence(task: AgentTask, behavior: string, lastChangeAt?: number): ReportEvidence {
  const results = (task.claims ?? [])
    .filter((claim) => normalizeText(claim.text) === normalizeText(behavior))
    .map((claim) => claimEvidence(task, claim, lastChangeAt));
  return results.find((result) => result.status === "failed")
    ?? results.find((result) => result.status === "passed")
    ?? results[0]
    ?? missing("No completion claim covers this behavior.");
}

/** Modification time of the path, or of the nearest folder left when the path was deleted. */
async function modifiedAt(target: string): Promise<number> {
  const stat = await fs.stat(target).catch(() => undefined);
  return stat ? stat.mtimeMs : modifiedAt(path.dirname(target));
}

async function lastChangeTime(root: string, files: ChangedFile[]): Promise<number | undefined> {
  const times = await Promise.all(files.map((file) => modifiedAt(path.join(root, file.path))));
  return times.length ? Math.max(...times) : undefined;
}

async function measureChange(
  root: string,
  config: AgentShieldConfig,
  task: AgentTask,
  skipIgnoredFiles: boolean
): Promise<{ change?: MeasuredChange; reason?: string }> {
  if (!task.baseCommit) {
    return { reason: "The task record holds no starting commit." };
  }

  try {
    const changes = await getGitChanges(root, task.baseCommit);
    if (changes.gitError) {
      return { reason: `Git failed: ${changes.gitError}` };
    }
    if (!changes.isGitRepo) {
      return { reason: "The project is not a readable git repository." };
    }
    const changedFiles = skipIgnoredFiles ? changes.changedFiles : await withIgnoredFiles(root, config, [task], changes.changedFiles);
    const unchecked = (file: ChangedFile) => ownFiles.includes(file.path) || matchesAnyPath(file.path, config.ignorePaths);
    return {
      change: {
        baseCommit: task.baseCommit,
        headCommit: (await simpleGit(root).revparse(["HEAD"])).trim(),
        files: changedFiles.filter((file) => !unchecked(file)),
        uncheckedFiles: changedFiles.filter(unchecked).map((file) => file.path),
        ignoredFilesChecked: !skipIgnoredFiles && Boolean(task.ignoredFilesDigest)
      }
    };
  } catch (error) {
    return { reason: `The change could not be measured: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function recordEvidence(task: AgentTask, approved: boolean): ReportEvidence {
  if (isContractEdited(task)) {
    return { status: "failed", detail: "The task record no longer matches the digest AgentShield wrote." };
  }
  // An agent can write a record with a valid digest, so only the user's code shows whose contract this is.
  return approved
    ? { status: "passed", detail: "The task record and the project rules match the approval code." }
    : missing("No approval code was given, so nothing shows that this is the task you created. Pass --approved with the code from task create.");
}

/** Applies the same policy as `check --fail-on-risk`, but to this task's change and scope only. */
function policyEvidence(config: AgentShieldConfig, task: AgentTask, change: MeasuredChange): ReportEvidence {
  // With no allowed files there is no scope to violate; the report shows that gap as missing evidence.
  const unrelatedFiles = task.allowedFiles.length
    ? change.files.map((file) => file.path).filter((file) => !matchesAnyPath(file, task.allowedFiles))
    : [];
  const scored = scoreChangedFiles(change.files, config, unrelatedFiles);
  const result: CheckResult = {
    ...scored,
    risk: levelFromScore(scored.score),
    allowedRiskLevel: config.allowedRiskLevel,
    changedFiles: change.files,
    unrelatedFiles,
    isGitRepo: true,
    baseCommit: change.baseCommit,
    editedTaskIds: isContractEdited(task) ? [task.id] : []
  };
  return {
    status: isCheckPassing(result) ? "passed" : "failed",
    detail: `Risk is ${result.risk} (${result.score}/100), policy allows ${result.allowedRiskLevel}.`
      + (unrelatedFiles.length ? ` ${unrelatedFiles.length} file(s) outside the task scope.` : "")
  };
}

/** The approval code matches no record with this id, so there is no trusted contract to report on. */
export class ApprovalError extends Error {}

async function selectTask(
  root: string,
  config: AgentShieldConfig,
  taskId: string | undefined,
  approval?: string
): Promise<AgentTask> {
  const matches = (await listTasks(root)).filter((item) => taskId === undefined || item.id === taskId);
  if (approval !== undefined) {
    const task = findApprovedTask(matches, config, approval);
    if (!task) {
      throw new ApprovalError(`${taskId ?? "This task"} is not approved. ${UNMATCHED_APPROVAL}`);
    }
    return task;
  }
  if (taskId === undefined) {
    throw new Error("Give a task id, or --approved with its approval code.");
  }
  if (matches.length !== 1) {
    throw new Error(matches.length ? `More than one task has the id ${taskId}.` : `Task not found: ${taskId}`);
  }
  return matches[0];
}

/** Replaces recorded results, which an agent could have written, with results from running the commands now. */
async function withFreshEvidence(root: string, task: AgentTask): Promise<AgentTask> {
  const evidence = await runAcceptanceCommands(root, task.acceptanceCommands, "stderr");
  return {
    ...task,
    evidence,
    claims: task.claims?.map((claim) => ({
      ...claim,
      status: evidenceStatus(evidence.find((item) => item.command === claim.command))
    }))
  };
}

/** With an approval code the acceptance commands are run again. The task record is not changed. */
export async function createReport(
  root: string,
  config: AgentShieldConfig,
  taskId: string | undefined,
  approval?: string,
  options: { skipIgnoredFiles?: boolean } = {}
): Promise<DecisionReport> {
  const recorded = await selectTask(root, config, taskId, approval);
  const record = recordEvidence(recorded, approval !== undefined);
  // An edited record fails the report anyway.
  const task = approval !== undefined && record.status === "passed" ? await withFreshEvidence(root, recorded) : recorded;
  const { change, reason } = await measureChange(root, config, task, Boolean(options.skipIgnoredFiles));
  const lastChangeAt = change ? await lastChangeTime(root, change.files) : undefined;
  const items = (texts: string[], evidence: (text: string) => ReportEvidence): ReportItem[] =>
    texts.map((text) => ({ text, evidence: evidence(text) }));

  return buildReport({
    generatedAt: new Date().toISOString(),
    task,
    protectedPaths: config.protectedPaths,
    record,
    change,
    changeMissingReason: reason,
    // The recorded task: its digest covers the recorded results, not the fresh ones.
    policy: change && policyEvidence(config, recorded, change),
    behaviors: items(task.protectedBehaviors, (text) => behaviorEvidence(task, text, lastChangeAt)),
    claims: task.claims?.map((claim) => ({ text: claim.text, evidence: claimEvidence(task, claim, lastChangeAt) })),
    acceptance: items(task.acceptanceCommands, (command) => commandEvidence(task, command, lastChangeAt))
  });
}
