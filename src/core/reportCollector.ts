import path from "node:path";
import fs from "../utils/files";
import { simpleGit } from "simple-git";
import { findApprovedTask, UNMATCHED_APPROVAL } from "./approval";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { isUnchecked, readContent, contentReader } from "./content";
import { allowedReason, filesOfAllowedDependencies, findAddedDependencies, isLockfile } from "./dependencies";
import { compareWithTarget, getGitChanges } from "../git/gitClient";
import { buildReport, CommandRun, DecisionReport, MeasuredChange, readableTime, ReportEvidence, ReportItem, statedReason, whereToLook } from "./report";
import { brokenDecision, checkRegression, commandDecision, regressionChecks, regressionDecisions } from "./regression";
import { landedWorkChecks } from "./landedWork";
import { withIgnoredFiles } from "./ignoredFiles";
import { comparePackages } from "./installedPackages";
import { lacksPackages } from "./packages";
import { findMissingTests, MissingTest } from "./namedTests";
import { matchesAnyPath } from "./pathMatcher";
import { compareImports } from "./pythonImports";
import { isContractEdited, listTasks } from "./tasks";
import { findTestChecks, testCheckReport } from "./testChecks";
import { testedChangeChecks, untestedReason } from "./testedChanges";
import { DEFAULT_MINUTES, findUnnoticedChanges } from "./unnoticedChanges";
import { currentPlace, describeDifference, findEarlierResult } from "./resultDifference";
import { isCheckPassing, isRiskAllowed, levelFromScore, scoreChangedFiles } from "./risk";
import { findUntestedLines } from "./untestedLines";
import { AgentShieldConfig, AgentTask, ChangedFile, CheckResult, CommandEvidence, TaskClaim } from "./types";

const missing = (detail: string, decision?: string): ReportEvidence => ({ status: "missing", detail, ...(decision ? { decision } : {}) });

/** The code a result must belong to. */
export interface DeliveredCode {
  /** Undefined when it could not be computed. No result can then be tied to the code. */
  contentDigest: string | undefined;
  /** When a protected file that git ignores last changed. The digest does not cover those files. */
  ignoredChangedAt?: number;
  /** The commands ran without the project's packages, so a failure does not show that the code is wrong. */
  packagesMissing?: boolean;
  /** Test files that a command names although they do not exist. */
  missingTests?: MissingTest[];
}

function latestRun(task: AgentTask, command: string): CommandEvidence | undefined {
  const runs = (task.evidence ?? []).filter((item) => item.command === command);
  return runs.length ? runs.reduce((a, b) => (Date.parse(b.ranAt) >= Date.parse(a.ranAt) ? b : a)) : undefined;
}

/** Why a result says nothing about the delivered code, or undefined when it does. */
function mismatch(run: CommandEvidence, delivered: DeliveredCode): string | undefined {
  if (!delivered.contentDigest) {
    return `"${run.command}" ran at ${readableTime(run.ranAt)}, but the exact version of the delivered code could not be determined.`;
  }
  if (!run.contentDigest) {
    return `"${run.command}" ran at ${readableTime(run.ranAt)}, but the result is not tied to one version of the code: `
      + "the files changed during the run, or an older AgentShield recorded it. Run it again.";
  }
  if (run.contentDigest !== delivered.contentDigest) {
    return `"${run.command}" ran at ${readableTime(run.ranAt)} on different code than the code delivered now. Run it again.`;
  }
  return delivered.ignoredChangedAt !== undefined && delivered.ignoredChangedAt > Date.parse(run.ranAt)
    ? `"${run.command}" ran at ${readableTime(run.ranAt)}, before the latest change to a protected file that git ignores. Run it again.`
    : undefined;
}

/** Judges a command by its recorded exit code. With `delivered`, only a run on exactly that code counts. */
export function commandEvidence(task: AgentTask, command: string, delivered?: DeliveredCode): ReportEvidence {
  if (!task.acceptanceCommands.includes(command)) {
    return missing(`"${command}" is not one of the task's acceptance commands.`);
  }
  const latest = latestRun(task, command);
  if (!latest) {
    return missing(`No recorded run of "${command}".`);
  }

  if (Number.isNaN(Date.parse(latest.ranAt))) {
    return missing(`The run of "${command}" has no valid time.`);
  }
  const status = evidenceStatus(latest);
  if (status === "unproven") {
    return missing(`"${command}" did not finish at ${readableTime(latest.ranAt)}.`);
  }
  const problem = delivered && mismatch(latest, delivered);
  if (problem) {
    return missing(problem);
  }
  if (status === "refuted" && delivered?.packagesMissing) {
    return missing(
      `"${command}" failed (exit code ${latest.exitCode}) at ${readableTime(latest.ranAt)}, but this project's packages are not installed. The failure may come from that alone.`,
      "Install this project's packages, for example with npm ci, then run this report again. Until then, a failed command does not show that the agent's work is wrong."
    );
  }
  const absent = (delivered?.missingTests ?? []).filter((item) => item.command === command).map((item) => item.file);
  if (status === "verified" && absent.length) {
    return missing(
      `"${command}" passed at ${readableTime(latest.ranAt)}, but these test files that it names do not exist: ${absent.join(", ")}. A test runner may leave such a name out and pass.`,
      `"${command}" names test files that do not exist: ${absent.join(", ")}. Ask the agent for these tests. If the name is wrong, create the task again with --replaces <approval code> and the right command.`
    );
  }
  return {
    status: status === "verified" ? "passed" : "failed",
    detail: `"${command}" ${status === "verified" ? "passed" : `failed (exit code ${latest.exitCode})`} at ${readableTime(latest.ranAt)}.`
  };
}

/** The recorded claim status is not trusted on its own; the command result decides. */
function claimEvidence(task: AgentTask, claim: TaskClaim, delivered?: DeliveredCode): ReportEvidence {
  return claim.command
    ? commandEvidence(task, claim.command, delivered)
    : missing("It is not linked to a command.");
}

/** Claims are stored with single spaces and with "<!--" broken up, so compare in that form. */
const normalizeText = (value: string) => value.trim().replace(/\s+/g, " ").replace(/<!--/g, "< !--");

/** A behavior counts as preserved when the command the user linked to it, or else a claim with the same text, has evidence. */
export function behaviorEvidence(task: AgentTask, behavior: string, delivered?: DeliveredCode): ReportEvidence {
  const linked = task.behaviorTests?.find((item) => item.behavior === behavior && item.command !== undefined);
  if (linked?.command !== undefined) {
    return commandEvidence(task, linked.command, delivered);
  }
  const results = (task.claims ?? [])
    .filter((claim) => normalizeText(claim.text) === normalizeText(behavior))
    .map((claim) => claimEvidence(task, claim, delivered));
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
): Promise<{ change?: MeasuredChange; changedPaths?: string[]; reason?: string }> {
  if (!task.baseCommit) {
    return { reason: "The task record holds no starting commit." };
  }

  try {
    const changes = await getGitChanges(root, task.baseCommit, undefined, { withText: false });
    if (changes.gitError) {
      return { reason: `Git failed: ${changes.gitError}` };
    }
    if (!changes.isGitRepo) {
      return { reason: "The project is not a readable git repository." };
    }
    const changedFiles = skipIgnoredFiles ? changes.changedFiles : await withIgnoredFiles(root, config, [task], changes.changedFiles);
    const unchecked = (file: ChangedFile) => isUnchecked(file, config);
    return {
      changedPaths: changes.changedFiles.map((file) => file.path),
      change: {
        baseCommit: task.baseCommit,
        headCommit: (await simpleGit(root).revparse(["HEAD"])).trim(),
        files: changedFiles.filter((file) => !unchecked(file)),
        uncheckedFiles: changedFiles.filter(unchecked).map((file) => file.path),
        ignoredFilesChecked: !skipIgnoredFiles && Boolean(task.ignoredFilesDigest),
        ...(skipIgnoredFiles ? { ignoredFilesSkipped: true } : {})
      }
    };
  } catch (error) {
    return { reason: `The change could not be measured: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function recordEvidence(task: AgentTask, approved: boolean): ReportEvidence {
  if (isContractEdited(task)) {
    return { status: "failed", detail: "The task record was edited after AgentShield wrote it: it no longer matches its digest." };
  }
  // An agent can write a record with a valid digest, so only the user's code shows whose contract this is.
  return approved
    ? { status: "passed", detail: "The task and the project rules match your approval code." }
    : missing("No approval code was given, so nothing shows that this is the task you created.",
      "Run this report again with --approved and the approval code you kept. Without it, everything here is only the agent's word.");
}

/** Applies the same policy as `check --fail-on-risk`, but to this task's change and scope only. */
function policyEvidence(config: AgentShieldConfig, task: AgentTask, change: MeasuredChange, allowedDependencyFiles: ReadonlySet<string>): ReportEvidence {
  // With no allowed files there is no scope to violate; the report shows that gap as missing evidence.
  const unrelatedFiles = task.allowedFiles.length
    ? change.files.map((file) => file.path).filter((file) => !matchesAnyPath(file, task.allowedFiles))
    : [];
  const scored = scoreChangedFiles(change.files, config, unrelatedFiles, allowedDependencyFiles);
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
  const tooRisky = !isRiskAllowed(result.risk, result.allowedRiskLevel);
  // The scope check already names the files outside the task.
  const causes = new Map<string, Set<string>>();
  for (const { file, message, detail } of tooRisky ? scored.findings : []) {
    if (!file || unrelatedFiles.includes(file) || allowedDependencyFiles.has(file)) continue;
    const reason = message.replace(" detected", "").toLowerCase();
    causes.set(file, (causes.get(file) ?? new Set()).add(/^\d/.test(detail ?? "") ? `${reason} (${detail})` : reason));
  }
  const raisedBy = causes.size ? ` Raised by ${[...causes].map(([file, reasons]) => `${file}: ${[...reasons].join(", ")}`).join("; ")}.` : "";
  return {
    status: isCheckPassing(result) ? "passed" : "failed",
    detail: `The risk is ${result.risk} (${result.score} of 100 points). This project allows up to ${result.allowedRiskLevel}.`
      + (unrelatedFiles.length ? ` ${unrelatedFiles.length} changed file(s) are not allowed by the task.` : "")
      + raisedBy,
    ...(!tooRisky ? {} : {
      decision: `The change is riskier than this project allows (${result.risk}, allowed ${result.allowedRiskLevel}).${raisedBy} `
        + "Have it split into smaller tasks, or review it yourself. Allowing more files does not change this."
    })
  };
}

/** The agent's own reason leaves the decision open: only the task the user approved can allow a dependency. */
async function dependencyItems(root: string, task: AgentTask, change: MeasuredChange): Promise<ReportItem[]> {
  return (await findAddedDependencies(root, change.baseCommit, change.files)).map((item) => {
    const allowed = allowedReason(task, item);
    const reason = statedReason(task.reasons, item.name);
    const approve = `To allow it, create the task again with --replaces <approval code> and --allow-dependency "${item.name}: <reason>".`;
    const evidence: ReportEvidence = allowed
      ? { status: "passed", detail: `${item.detail}. You allowed it: ${allowed}` }
      : reason
        ? missing(
          `${item.detail}. Reason given by the agent, not verified: ${reason}`,
          `Decide whether ${item.name} is needed. The agent says: ${reason}. ${approve}`
        )
        : {
          status: "failed",
          detail: `${item.detail}, without a reason.`,
          decision: `Have ${item.name} removed, or ask the agent why it is needed. ${approve}`
        };
    return { text: `Dependency: ${item.name}`, evidence };
  });
}

/** `recorded` is the task as the record holds it, when `task` holds results of new runs. */
function commandRuns(task: AgentTask, delivered: DeliveredCode, recorded?: AgentTask): CommandRun[] {
  return task.acceptanceCommands.map((command) => {
    const run = latestRun(task, command);
    const earlier = recorded && findEarlierResult(latestRun(recorded, command), run, recorded.evidencePlace);
    return {
      command,
      exitCode: run?.exitCode ?? null,
      ranAt: run?.ranAt ?? null,
      onDeliveredCode: Boolean(run && !mismatch(run, delivered)),
      ...(earlier ? { earlier } : {})
    };
  });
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
async function withFreshEvidence(root: string, config: AgentShieldConfig, task: AgentTask): Promise<AgentTask> {
  const evidence = await runAcceptanceCommands(root, task.acceptanceCommands, "stderr", contentReader(root, config, task));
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
  options: { skipIgnoredFiles?: boolean; target?: string; tryMinutes?: number } = {}
): Promise<DecisionReport> {
  const recorded = await selectTask(root, config, taskId, approval);
  const record = recordEvidence(recorded, approval !== undefined);
  const position = options.target !== undefined && recorded.baseCommit
    ? await compareWithTarget(root, recorded.baseCommit, options.target)
    : undefined;
  // Work that came in from the target belongs to other tasks, so this one is measured from the newest commit both have.
  const measured: AgentTask = position ? { ...recorded, baseCommit: position.baseCommit } : recorded;
  // An edited record fails the report anyway.
  const run = approval !== undefined && record.status === "passed";
  const task = run ? await withFreshEvidence(root, config, measured) : measured;
  const { change, changedPaths, reason } = await measureChange(root, config, task, Boolean(options.skipIgnoredFiles));
  // The original tests run on copies, and only when the commands themselves were allowed to run.
  const regression = await checkRegression(root, task, {
    behaviors: task.protectedBehaviors.map((text) => {
      const link = task.behaviorTests?.find((item) => item.behavior === text);
      return { text, tests: link?.files ?? [], command: link?.command };
    }),
    changedPaths,
    run
  });
  const leftOut = (file: string) => isUnchecked({ path: file }, config);
  const untestedLines = await findUntestedLines(root, task, { changedPaths, isUnchecked: leftOut, run });
  const unnoticedChanges = run
    ? await findUnnoticedChanges(root, task, {
      changedPaths,
      // What the user accepts without a test needs no trial. This also keeps slow tests from deciding about it.
      isUnchecked: (file) => leftOut(file) || untestedReason(task, file) !== undefined,
      untested: untestedLines.places,
      isMeasured: (file) => untestedLines.measured && !untestedLines.unmeasured.some((item) => item.file === file),
      minutes: options.tryMinutes ?? DEFAULT_MINUTES
    })
    : undefined;
  const checkedPaths = change?.files.map((file) => file.path) ?? [];
  // While a command fails, that is the first thing to settle, and there is nothing to learn from trying.
  const allPass = task.acceptanceCommands.length > 0
    && task.acceptanceCommands.every((command) => evidenceStatus(task.evidence?.find((item) => item.command === command)) === "verified");
  const tested = unnoticedChanges && allPass
    ? testedChangeChecks(task, change?.files ?? [], untestedLines, unnoticedChanges)
    : { checks: [], notCovered: [] };
  // After the runs, so that the packages are compared as the commands used them.
  const packages = change ? await comparePackages(root, task, change.files, Boolean(options.skipIgnoredFiles)) : undefined;
  // This starts the project's own Python, so it needs the same permission as the commands.
  const imports = run ? await compareImports(root, task, checkedPaths, untestedLines.pythonTests) : { notCovered: [] };
  const testChecks = testCheckReport(await findTestChecks(root, task, checkedPaths, leftOut), task);
  const combined = position && options.target !== undefined
    ? await landedWorkChecks(root, { ...task, baseCommit: recorded.baseCommit }, position, options.target, { changedPaths: changedPaths ?? [], run })
    : [];
  if (change) {
    // Read last. If a file changed since the commands ran, their results no longer match this digest and do not count.
    const contentDigest = await readContent(root, config, task).catch(() => undefined);
    Object.assign(change, contentDigest ? { contentDigest } : {});
  }
  const delivered: DeliveredCode = {
    contentDigest: change?.contentDigest,
    // Looked up after the run, because a command may install the packages itself.
    packagesMissing: run && await lacksPackages(root),
    missingTests: await findMissingTests(root, task.acceptanceCommands),
    ignoredChangedAt: change && await lastChangeTime(root, change.files.filter((file) => file.ignoredByGit))
  };
  const allowedDependencyFiles = change
    ? await filesOfAllowedDependencies(root, change.baseCommit, change.files, [task])
    : new Set<string>();
  const runs = commandRuns(task, delivered, run ? recorded : undefined);
  const differences = runs.flatMap(({ command, earlier }) => {
    const now = latestRun(task, command);
    return now && earlier ? describeDifference(now, earlier, currentPlace()) : [];
  });
  const passedBefore = (command: string) => runs.some((item) => item.command === command && item.earlier?.sameCode && item.earlier.exitCode === 0);
  for (const result of regression.originalTests) {
    result.recordedAsPassed = passedBefore(result.command);
  }
  const look = whereToLook(change?.files ?? []);
  const failure = (command: string): string => {
    const resting = [
      ...task.protectedBehaviors.filter((text) => task.behaviorTests?.some((item) => item.behavior === text && item.command === command)).map((text) => `"${text}"`),
      ...(task.claims ?? []).filter((claim) => claim.command === command).map((claim) => `the claim "${claim.text}"`)
    ];
    return `"${command}" fails on the finished code (exit code ${latestRun(task, command)?.exitCode ?? "none"}). Its output names what failed.${look}`
      + (resting.length ? ` This depends on it: ${resting.join(", ")}.` : "")
      + (passedBefore(command)
        ? " The task record says that it passed on the same code before. Compare the two results under \"Worth a look\" before you send the work back or undo it."
        : " Send the work back, or undo it.");
  };
  // One cause gets one decision, wherever the command is used: a condition, a claim or a behavior.
  const explained = (command: string | undefined, evidence: ReportEvidence): ReportEvidence => {
    const result = regression.originalTests.find((item) => item.command === command);
    const decision = (result && (result.status === "failed" ? brokenDecision(regression, result.command, look) : commandDecision(result))) ?? (command && evidence.status === "failed" ? failure(command) : undefined);
    return decision && !evidence.decision && evidence.status !== "passed" ? { ...evidence, decision } : evidence;
  };

  return buildReport({
    generatedAt: new Date().toISOString(),
    task: { ...task, baseCommit: recorded.baseCommit },
    protectedPaths: config.protectedPaths,
    record,
    change,
    changeMissingReason: reason,
    // The recorded task: its digest covers the recorded results, not the fresh ones.
    policy: change && policyEvidence(config, recorded, change, allowedDependencyFiles),
    dependencies: change && await dependencyItems(root, task, change),
    behaviorsOnUsersWord: regression.behaviors.filter((item) => item.onUsersWord && item.status === "passed").map((item) => item.text),
    behaviors: regression.behaviors.map(({ text, status, detail, decision, brokenBy }) => {
      // A failed command or claim disproves a behavior. Only its original test can show that it was kept.
      const present = behaviorEvidence(task, text, delivered);
      const command = task.behaviorTests?.find((item) => item.behavior === text)?.command;
      return {
        text,
        evidence: present.status === "failed"
          ? explained(command, present)
          // The command itself passed, so a failure here comes from the original tests and keeps its own words.
          : status === "failed" ? { status, detail, ...(brokenBy === undefined ? {} : { decision: brokenDecision(regression, brokenBy, look) }) } : explained(command, { status, detail, ...(decision ? { decision } : {}) })
      };
    }),
    claims: task.claims?.map((claim) => ({ text: claim.text, evidence: explained(claim.command, claimEvidence(task, claim, delivered)) })),
    acceptance: task.acceptanceCommands.map((text) => ({ text, evidence: explained(text, commandEvidence(task, text, delivered)) })),
    commandRuns: runs,
    untestedLines,
    unnoticedChanges,
    alsoNotCovered: [...tested.notCovered, ...(packages?.notCovered ?? []), ...imports.notCovered],
    extraChecks: [
      ...[packages?.check, imports.check].flatMap((check) => check ?? []), ...regressionChecks(regression, look), ...testChecks, ...tested.checks, ...combined
    ],
    extraDecisions: [
      ...differences,
      ...regressionDecisions(regression),
      ...[...allowedDependencyFiles].filter(isLockfile).map((file) =>
        `Look at the change in ${file} yourself. You allowed the dependency, but AgentShield does not read lockfiles.`)
    ]
  });
}
