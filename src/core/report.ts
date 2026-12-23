import { AgentTask, ChangedFile, StatedReason } from "./types";
import { matchesAnyPath, matchesPath } from "./pathMatcher";
import { ownFiles } from "./ownFiles";
import { isTestRelated } from "./testFiles";
import { UnnoticedChanges, unnoticedDecisions } from "./unnoticedChanges";
import { UntestedLines, untestedDecisions } from "./untestedLines";

export const REPORT_SCHEMA_VERSION = 1;

export type Verdict = "accepted" | "rejected" | "insufficient_evidence";

/** "missing" means nobody has shown the check to hold or to fail. It is never treated as a pass. */
export type CheckStatus = "passed" | "failed" | "missing";

export type ReportSection = "scope" | "dependencies" | "change" | "tests" | "behaviors" | "claims" | "acceptance" | "combined";

export interface ReportCheck {
  id: string;
  section: ReportSection;
  title: string;
  status: CheckStatus;
  detail: string;
  /** What the user has to decide when the check did not pass. */
  decision?: string;
}

export interface ReportEvidence {
  status: CheckStatus;
  detail: string;
  decision?: string;
}

export interface ReportItem {
  text: string;
  evidence: ReportEvidence;
}

export interface MeasuredChange {
  baseCommit: string;
  headCommit: string;
  files: ChangedFile[];
  /** Changed files left out of the checks: ignorePaths matches and files AgentShield writes itself. */
  uncheckedFiles: string[];
  /** False when protected files that git ignores, such as .env, were not compared. */
  ignoredFilesChecked: boolean;
  /** True when the user left these files out on purpose, as in CI, where they do not exist. */
  ignoredFilesSkipped?: boolean;
  /** Digest of the checked files as they are now. Absent when it could not be computed. */
  contentDigest?: string;
}

/**
 * Everything the report is allowed to know. An undefined field means the task
 * record does not hold that data, and the report says so.
 */
export interface ReportInput {
  generatedAt: string;
  task: AgentTask;
  protectedPaths: string[];
  change?: MeasuredChange;
  changeMissingReason?: string;
  record: ReportEvidence;
  policy?: ReportEvidence;
  /** Added dependencies. Empty means none were added; undefined means nobody compared them. */
  dependencies?: ReportItem[];
  behaviors?: ReportItem[];
  claims?: ReportItem[];
  acceptance?: ReportItem[];
  commandRuns?: CommandRun[];
  /** Results of checks made elsewhere. They count toward the verdict like any other. */
  extraChecks?: ReportCheck[];
  /** Changed lines that no acceptance command ran. They do not affect the verdict. */
  untestedLines?: UntestedLines;
  /** Changes that no test tells apart from the old code. They do not affect the verdict. */
  unnoticedChanges?: UnnoticedChanges;
  /** More points for `notCovered`. */
  alsoNotCovered?: string[];
  /** Points for the user to judge that do not affect the verdict. */
  extraDecisions?: string[];
  /** Behaviors that rest on a command that was not seen to run a test. */
  behaviorsOnUsersWord?: string[];
}

export interface CommandRun {
  command: string;
  exitCode: number | null;
  ranAt: string | null;
  /** True only when the files on disk now are the files the command ran on. */
  onDeliveredCode: boolean;
}

export interface ScopeException {
  path: string;
  problem: "outside_scope" | "protected";
  /** The agent's own explanation. Null when it gave none. Nothing here has been verified. */
  agentReason: string | null;
}

/** The questions a user asks when an agent says it is done. */
export interface ReportAnswers {
  conditions: { met: string[]; failed: string[]; missing: string[] };
  scopeExceptions: ScopeException[];
  claims: { proven: string[]; disproven: string[]; unproven: string[] };
  commandRuns: CommandRun[];
  /** Null when nobody looked for them. */
  untestedLines: UntestedLines | null;
  /** Null when nobody looked for them. */
  unnoticedChanges: UnnoticedChanges | null;
  decisions: string[];
  /** Those of the decisions that do not affect the verdict. */
  hints: string[];
}

export interface DecisionReport {
  schemaVersion: number;
  generatedAt: string;
  verdict: Verdict;
  reasons: string[];
  missingEvidence: string[];
  /** What the verdict says nothing about, whatever it is. */
  notCovered: string[];
  task: AgentTask;
  change: MeasuredChange | null;
  checks: ReportCheck[];
  answers: ReportAnswers;
}

/** A failure always wins; after that, any gap blocks acceptance. */
export function decideVerdict(checks: Pick<ReportCheck, "status">[]): Verdict {
  if (checks.some((check) => check.status === "failed")) return "rejected";
  if (!checks.length || checks.some((check) => check.status === "missing")) return "insufficient_evidence";
  return "accepted";
}

function isUnbounded(pattern: string): boolean {
  return /^(\.\/)?\*+(\/\*+)*$/.test(pattern.trim());
}

/**
 * A protected file needs its own permission: the task must name the file, or
 * repeat the protected pattern. A broad glob that happens to cover it is not enough.
 */
function isExplicitlyAllowed(file: string, allowedFiles: string[], protectedPaths: string[]): boolean {
  const matchedProtected = protectedPaths.filter((pattern) => matchesPath(file, pattern));
  return allowedFiles.some((pattern) => pattern === file || matchedProtected.includes(pattern));
}

/** Finds the agent's explanation for a file or dependency. Windows-style paths are accepted. */
export function statedReason(reasons: StatedReason[] | undefined, subject: string): string | null {
  return reasons?.find((reason) => reason.subject === subject || reason.subject.replace(/\\/g, "/").replace(/^\.\//, "") === subject)?.text ?? null;
}

function scopeExceptions(input: ReportInput): ScopeException[] {
  const { allowedFiles, reasons } = input.task;
  return (input.change?.files ?? []).flatMap(({ path }): ScopeException[] => {
    const problem = allowedFiles.length && !matchesAnyPath(path, allowedFiles)
      ? "outside_scope"
      : matchesAnyPath(path, input.protectedPaths) && !isExplicitlyAllowed(path, allowedFiles, input.protectedPaths)
        ? "protected"
        : undefined;
    return problem ? [{ path, problem, agentReason: statedReason(reasons, path) }] : [];
  });
}

const REPLACE_TASK = "create the task again with --replaces <approval code>";

function scopeChecks(input: ReportInput): ReportCheck[] {
  const { allowedFiles } = input.task;
  const bounded = allowedFiles.length > 0 && !allowedFiles.some(isUnbounded);
  const checks: ReportCheck[] = [{
    id: "scope.record",
    section: "scope",
    title: "The task is the one you approved",
    ...input.record
  }, {
    id: "scope.defined",
    section: "scope",
    title: "The task limits which files may change",
    status: bounded ? "passed" : "missing",
    detail: bounded
      ? `Allowed: ${allowedFiles.join(", ")}`
      : allowedFiles.length
        ? `"${allowedFiles.find(isUnbounded)}" allows every file, so it sets no limit.`
        : "The task record lists no allowed files.",
    decision: `The task does not limit which files the agent may change. Decide which ones, then ${REPLACE_TASK} and list them in --files.`
  }];

  if (!input.change) {
    return checks;
  }

  const files = input.change.files.map((file) => file.path);
  if (bounded) {
    const outside = files.filter((file) => !matchesAnyPath(file, allowedFiles));
    checks.push({
      id: "scope.respected",
      section: "scope",
      title: "Only files the task allows were changed",
      status: outside.length ? "failed" : "passed",
      detail: outside.length ? `Not allowed by the task: ${outside.join(", ")}.` : `${files.length} changed file(s) checked.`,
      decision: `The agent changed files you did not allow: ${outside.join(", ")}. Undo these changes. If you want to keep them, ${REPLACE_TASK} and add these files to --files.`
    });
  }

  const unapproved = files.filter((file) =>
    matchesAnyPath(file, input.protectedPaths) && !isExplicitlyAllowed(file, allowedFiles, input.protectedPaths));
  checks.push({
    id: "scope.protected",
    section: "scope",
    title: "No protected file changed without your permission",
    status: unapproved.length ? "failed" : "passed",
    detail: unapproved.length
      ? `Protected files that changed although the task does not name them: ${unapproved.join(", ")}.`
      : `${input.protectedPaths.length} protected path(s) checked.`,
    decision: `The agent changed protected files: ${unapproved.join(", ")}. Undo these changes. If you want to keep them, ${REPLACE_TASK} and name each file in --files.`
  });
  checks.push({
    id: "scope.policy",
    section: "scope",
    title: "The change is within the risk this project allows",
    ...(input.policy ?? { status: "missing", detail: "The risk check did not run." })
  });
  return checks;
}

function dependencyChecks(input: ReportInput): ReportCheck[] {
  if (!input.change) {
    return [];
  }
  const section = "dependencies" as const;
  if (!input.dependencies?.length) {
    return [{
      id: "dependencies.none",
      section,
      title: "No package was added without your permission",
      ...(input.dependencies
        ? { status: "passed", detail: "No added package found." }
        : { status: "missing", detail: "The packages were not compared." })
    }];
  }
  return itemChecks(section, input.dependencies, "", "", "");
}

function changeChecks(input: ReportInput): ReportCheck[] {
  const { change } = input;
  if (!change) {
    return [{
      id: "change.measured",
      section: "change",
      title: "The changes since the start of the task were found",
      status: "missing",
      detail: input.changeMissingReason ?? "The task record holds no starting commit, so nobody can say what changed."
    }];
  }
  const unrecorded = !change.ignoredFilesChecked && !change.ignoredFilesSkipped;
  const ignoredNote = change.ignoredFilesChecked ? "" : " Protected files that git ignores, such as .env, were not checked.";
  const uncommitted = change.files.filter((file) => !file.committedOnly).length;
  return [{
    id: "change.measured",
    section: "change",
    title: "The changes since the start of the task were found",
    status: change.files.length ? "passed" : "missing",
    detail: change.files.length
      ? `${change.files.length} file(s) changed since the start of the task (commit ${change.baseCommit.slice(0, 12)}).${uncommitted ? ` ${uncommitted} of them have changes that are not committed yet.` : ""}${ignoredNote}`
      : `No file changed since the start of the task (commit ${change.baseCommit.slice(0, 12)}), so there is nothing to accept.${ignoredNote}`
  }, ...(unrecorded ? [{
    id: "change.ignored",
    section: "change" as const,
    title: "Protected files that git ignores, such as .env, did not change",
    status: "missing" as const,
    detail: "The task holds no record of these files, so they were not compared.",
    decision: `To have files such as .env checked, ${REPLACE_TASK}. To leave them out on purpose, add --skip-ignored-files.`
  }] : [])];
}

function itemChecks(
  section: "dependencies" | "behaviors" | "claims" | "acceptance",
  items: ReportItem[] | undefined,
  emptyTitle: string,
  emptyDetail: string,
  emptyDecision: string
): ReportCheck[] {
  if (!items?.length) {
    return [{ id: `${section}.recorded`, section, title: emptyTitle, status: "missing", detail: emptyDetail, decision: emptyDecision }];
  }
  return items.map((item, index) => ({
    id: `${section}.${index + 1}`,
    section,
    title: item.text,
    status: item.evidence.status,
    detail: item.evidence.detail,
    ...(item.evidence.decision ? { decision: item.evidence.decision } : {})
  }));
}

const LISTED_FILES = 5;

/** Names the changed files that may have caused a failure. Which one it was is not known. */
export function whereToLook(files: ChangedFile[]): string {
  const paths = files.map((file) => file.path);
  const code = paths.filter((file) => !isTestRelated(file) && !/\.(md|mdx|txt)$/i.test(file));
  const listed = code.length ? code : paths;
  return listed.length
    ? ` Look here first: ${listed.slice(0, LISTED_FILES).join(", ")}${listed.length > LISTED_FILES ? ` and ${listed.length - LISTED_FILES} more` : ""}.`
    : "";
}

/** A claim is only as true as its command shows, so its text alone must not read as a condition that was met. */
export function conditionTitle(check: ReportCheck): string {
  return check.id.startsWith("claims.") && check.id !== "claims.recorded" ? `Command behind the claim "${check.title}"` : check.title;
}

/** Points the verdict says nothing about. They stand next to it, so that nobody reads more into it. */
function notCovered(input: ReportInput): string[] {
  const { change, untestedLines } = input;
  const backed = (input.claims ?? []).filter((claim) => claim.evidence.status === "passed");
  const outside = (change?.uncheckedFiles ?? []).filter((file) => !ownFiles.includes(file));
  const unmeasured = untestedLines?.unmeasured.map((item) => item.file) ?? [];
  return [
    ...(change?.ignoredFilesSkipped
      ? ["Protected files that git ignores, such as .env. This report was told to skip them, as in CI. Only a report on the computer where the task was created compares them, so the two reports do not cover the same."]
      : []),
    ...(outside.length ? [`Changed files that ignorePaths leaves out. Look at them yourself: ${outside.join(", ")}.`] : []),
    ...(input.behaviorsOnUsersWord?.length
      ? [`Whether the command you linked really tests this: ${input.behaviorsOnUsersWord.join("; ")}. AgentShield did not see it run a test.`]
      : []),
    ...(untestedLines?.places.length ? ["Whether all changed code works. No test ran some of it. It is listed below."] : []),
    ...(input.unnoticedChanges?.changes.length ? ["Whether every change is right. For some, no test notices the difference to the old code. They are listed below."] : []),
    ...(input.unnoticedChanges?.untried || input.unnoticedChanges?.reason
      ? ["Whether a test notices each change. Not every change was tried, see below."]
      : []),
    ...(unmeasured.length ? [`Whether a test runs the changed code in: ${unmeasured.join(", ")}.`] : []),
    ...(input.alsoNotCovered ?? []),
    ...(backed.length
      ? ["Whether the agent's words are true. AgentShield only knows that the command behind them passed. It does not read or judge the text of a claim."]
      : [])
  ];
}

function decisionFor(check: ReportCheck, look: string): string {
  if (check.decision) return check.decision;
  if (check.status === "failed") {
    return check.section === "claims"
      ? `The agent says "${check.title}", but the command behind this failed.${look} Send the work back.`
      : check.section === "behaviors"
        ? `No longer works: ${check.title}. ${check.detail}${look} Send the work back, or undo it.`
        : `This check failed: ${check.title}. ${check.detail}${look} Send the work back, or undo it.`;
  }
  return check.section === "claims"
    ? `The agent says "${check.title}", but nothing shows it. ${check.detail} Check it yourself, or ask the agent for a test that shows it.`
    : `Not known: ${check.title}. ${check.detail}`;
}

function answer(input: ReportInput, checks: ReportCheck[], verdict: Verdict): ReportAnswers {
  const look = whereToLook(input.change?.files ?? []);
  const conditions = (status: CheckStatus) => checks.filter((check) => check.status === status).map(conditionTitle);
  const claims = (status: CheckStatus) =>
    (input.claims?.length ? checks.filter((check) => check.status === status && check.section === "claims").map((check) => check.title) : []);
  // Without a decision of its own, the policy check only repeats what the scope check says.
  const outOfScope = checks.some((check) => check.id === "scope.respected" && check.status === "failed");
  const open = checks.filter((check) => check.status !== "passed" && !(outOfScope && check.id === "scope.policy" && !check.decision));
  const hints = [
    ...(input.untestedLines ? untestedDecisions(input.untestedLines) : []),
    ...(input.unnoticedChanges ? unnoticedDecisions(input.unnoticedChanges) : []),
    ...(input.extraDecisions ?? [])
  ];
  return {
    conditions: { met: conditions("passed"), failed: conditions("failed"), missing: conditions("missing") },
    scopeExceptions: scopeExceptions(input),
    claims: { proven: claims("passed"), disproven: claims("failed"), unproven: claims("missing") },
    commandRuns: input.commandRuns ?? [],
    untestedLines: input.untestedLines ?? null,
    unnoticedChanges: input.unnoticedChanges ?? null,
    decisions: [
      // One cause can leave several checks open. The user decides on it once.
      ...new Set(open.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed")).map((check) => decisionFor(check, look))),
      ...hints,
      ...(verdict === "accepted" ? ["Read the change yourself, then decide whether to merge it."] : [])
    ],
    hints
  };
}

export function buildReport(input: ReportInput): DecisionReport {
  const checks = [
    ...scopeChecks(input),
    ...dependencyChecks(input),
    ...changeChecks(input),
    ...itemChecks("behaviors", input.behaviors, "The task says what must keep working",
      "The task does not say what must keep working.",
      `The task does not say what must keep working. To add it, ${REPLACE_TASK} and add --preserve, linked to a test.`),
    ...itemChecks("claims", input.claims, "The agent said what is done",
      "Nobody recorded what the agent says is done.",
      "Nobody recorded what the agent says is done. Run agentshield finish and add it, for example with --claim \"1: All tests pass\". The number is the command that shows it."),
    ...itemChecks("acceptance", input.acceptance, "The task names a command that must pass",
      "The task names no command that must pass.",
      `The task names no command that must pass, so nothing was tested. To add one, ${REPLACE_TASK} and add --accept, for example with npm test.`),
    ...(input.extraChecks ?? [])
  ].map(({ decision, ...check }): ReportCheck => (decision && check.status !== "passed" ? { ...check, decision } : check));
  const describe = (check: ReportCheck) => `${check.title}: ${check.detail}`;
  const verdict = decideVerdict(checks);
  const missingEvidence = checks.filter((check) => check.status === "missing").map(describe);

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: input.generatedAt,
    verdict,
    reasons: verdict === "accepted"
      ? [`All ${checks.length} checks passed.`]
      : verdict === "rejected"
        ? checks.filter((check) => check.status === "failed").map(describe)
        : missingEvidence,
    missingEvidence,
    notCovered: notCovered(input),
    task: input.task,
    change: input.change ?? null,
    checks,
    answers: answer(input, checks, verdict)
  };
}

/** Task text comes from an agent, so it must not be able to forge headings, rows or markup. */
export function inline(value: string): string {
  return value
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/[\\`*_[\]|]/g, "\\$&");
}

/** "2026-01-31T09:05:00.000Z" as "2026-01-31 09:05 UTC". Text that is no such time stays as it is. */
export function readableTime(value: string): string {
  return value.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d):\d\d(\.\d+)?Z$/, "$1 $2 UTC");
}
