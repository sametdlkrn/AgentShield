import { AgentTask, ChangedFile, StatedReason } from "./types";
import { matchesAnyPath, matchesPath } from "./pathMatcher";
import { ownFiles } from "./ownFiles";
import { isTestRelated } from "./testFiles";
import { UnnoticedChanges, unnoticedDecisions, unnoticedRows } from "./unnoticedChanges";
import { UntestedLines, untestedDecisions, untestedRows } from "./untestedLines";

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

const REPLACE_TASK = "create a new task with --replaces <approval code>";

function scopeChecks(input: ReportInput): ReportCheck[] {
  const { allowedFiles } = input.task;
  const bounded = allowedFiles.length > 0 && !allowedFiles.some(isUnbounded);
  const checks: ReportCheck[] = [{
    id: "scope.record",
    section: "scope",
    title: "Task record is the one you approved",
    ...input.record
  }, {
    id: "scope.defined",
    section: "scope",
    title: "Task limits which files may change",
    status: bounded ? "passed" : "missing",
    detail: bounded
      ? `Allowed: ${allowedFiles.join(", ")}`
      : allowedFiles.length
        ? `"${allowedFiles.find(isUnbounded)}" allows every file, so it sets no limit.`
        : "The task record lists no allowed files.",
    decision: `Decide which files the agent may change, then ${REPLACE_TASK} and list them in --files.`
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
      title: "Every changed file is inside the task scope",
      status: outside.length ? "failed" : "passed",
      detail: outside.length ? `Outside scope: ${outside.join(", ")}` : `${files.length} changed file(s) checked.`,
      decision: `Keep or undo the changes outside the scope: ${outside.join(", ")}. To keep them, ${REPLACE_TASK} and add these files to --files.`
    });
  }

  const unapproved = files.filter((file) =>
    matchesAnyPath(file, input.protectedPaths) && !isExplicitlyAllowed(file, allowedFiles, input.protectedPaths));
  checks.push({
    id: "scope.protected",
    section: "scope",
    title: "No protected file changed without explicit permission",
    status: unapproved.length ? "failed" : "passed",
    detail: unapproved.length
      ? `Changed without explicit permission: ${unapproved.join(", ")}`
      : `${input.protectedPaths.length} protected path(s) checked.`,
    decision: `Keep or undo the changes to protected files: ${unapproved.join(", ")}. To keep them, ${REPLACE_TASK} and name each file in --files.`
  });
  checks.push({
    id: "scope.policy",
    section: "scope",
    title: "Change is within the project's risk policy",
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
      title: "No dependency was added without your permission",
      ...(input.dependencies
        ? { status: "passed", detail: "No added dependency found." }
        : { status: "missing", detail: "Dependencies were not compared." })
    }];
  }
  return itemChecks(section, input.dependencies, "", "");
}

function changeChecks(input: ReportInput): ReportCheck[] {
  const { change } = input;
  if (!change) {
    return [{
      id: "change.measured",
      section: "change",
      title: "Change is measured from the task's starting commit",
      status: "missing",
      detail: input.changeMissingReason ?? "The task record holds no starting commit."
    }];
  }
  const unrecorded = !change.ignoredFilesChecked && !change.ignoredFilesSkipped;
  const ignoredNote = change.ignoredFilesChecked ? "" : " Protected files that git ignores, such as .env, were not checked.";
  const uncommitted = change.files.filter((file) => !file.committedOnly).length;
  return [{
    id: "change.measured",
    section: "change",
    title: "Change is measured from the task's starting commit",
    status: change.files.length ? "passed" : "missing",
    detail: change.files.length
      ? `${change.files.length} file(s) changed since ${change.baseCommit.slice(0, 12)}, ${uncommitted} of them with uncommitted changes. HEAD is ${change.headCommit.slice(0, 12)}.${ignoredNote}`
      : `No file changed since ${change.baseCommit.slice(0, 12)}, so there is nothing to accept.${ignoredNote}`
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
  emptyDetail: string
): ReportCheck[] {
  if (!items?.length) {
    return [{ id: `${section}.recorded`, section, title: emptyTitle, status: "missing", detail: emptyDetail }];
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
    ? ` Changed files to look at: ${listed.slice(0, LISTED_FILES).join(", ")}${listed.length > LISTED_FILES ? ` and ${listed.length - LISTED_FILES} more` : ""}.`
    : "";
}

/** A claim is only as true as its command shows, so its text alone must not read as a condition that was met. */
function conditionTitle(check: ReportCheck): string {
  return check.id.startsWith("claims.") && check.id !== "claims.recorded" ? `Command linked to the claim "${check.title}"` : check.title;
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
      ? [`Whether the linked command really tests this: ${input.behaviorsOnUsersWord.join("; ")}. AgentShield did not see it run a test.`]
      : []),
    ...(untestedLines?.places.length ? ["Changed code that no test ran. It is listed below."] : []),
    ...(input.unnoticedChanges?.changes.length ? ["Changes that no test tells apart from the old code. They are listed below."] : []),
    ...(input.unnoticedChanges?.untried || input.unnoticedChanges?.reason
      ? ["Whether a test notices each change. Not every change was tried, see below."]
      : []),
    ...(unmeasured.length ? [`Whether a test runs the changed code in: ${unmeasured.join(", ")}.`] : []),
    ...(input.alsoNotCovered ?? []),
    ...(backed.length
      ? ["Whether the agent's claims are true as written. AgentShield knows that the linked command passed. It does not read or judge the text of a claim."]
      : [])
  ];
}

function decisionFor(check: ReportCheck, look: string): string {
  if (check.decision) return check.decision;
  if (check.status === "failed") {
    return check.section === "claims"
      ? `The command linked to the agent's claim "${check.title}" failed. Send the work back.${look}`
      : `Send the work back, or undo it: ${check.title}. ${check.detail}${look}`;
  }
  return check.section === "claims" || check.section === "behaviors"
    ? `Check this yourself, or ask the agent for evidence: ${check.title}`
    : `Get the missing evidence: ${check.title}. ${check.detail}`;
}

function answer(input: ReportInput, checks: ReportCheck[], verdict: Verdict): ReportAnswers {
  const look = whereToLook(input.change?.files ?? []);
  const conditions = (status: CheckStatus) => checks.filter((check) => check.status === status).map(conditionTitle);
  const claims = (status: CheckStatus) =>
    (input.claims?.length ? checks.filter((check) => check.status === status && check.section === "claims").map((check) => check.title) : []);
  // Without a decision of its own, the policy check only repeats what the scope check says.
  const outOfScope = checks.some((check) => check.id === "scope.respected" && check.status === "failed");
  const open = checks.filter((check) => check.status !== "passed" && !(outOfScope && check.id === "scope.policy" && !check.decision));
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
      ...(input.untestedLines ? untestedDecisions(input.untestedLines) : []),
      ...(input.unnoticedChanges ? unnoticedDecisions(input.unnoticedChanges) : []),
      ...(input.extraDecisions ?? []),
      ...(verdict === "accepted" ? ["Every check passed. Read above what the verdict does not cover, review the change, and decide whether to merge it."] : [])
    ]
  };
}

export function buildReport(input: ReportInput): DecisionReport {
  const checks = [
    ...scopeChecks(input),
    ...dependencyChecks(input),
    ...changeChecks(input),
    ...itemChecks("behaviors", input.behaviors, "Preserved behaviors are recorded",
      "The task record lists no behavior that must be preserved."),
    ...itemChecks("claims", input.claims, "Completion claims are recorded",
      "The task record holds no completion claim."),
    ...itemChecks("acceptance", input.acceptance, "Acceptance commands are recorded",
      "The task record lists no acceptance command."),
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

const verdictLabels: Record<Verdict, string> = {
  accepted: "ACCEPTED",
  rejected: "REJECTED",
  insufficient_evidence: "INSUFFICIENT EVIDENCE"
};

const statusLabels: Record<CheckStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  missing: "Missing evidence"
};

/** Task text comes from an agent, so it must not be able to forge headings, rows or markup. */
export function inline(value: string): string {
  return value
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/[\\`*_[\]|]/g, "\\$&");
}

function table(headers: string[], rows: string[][]): string[] {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(inline).join(" | ")} |`)
  ];
}

function bullets(label: string, items: string[]): string[] {
  return items.length ? [`- ${label} (${items.length}):`, ...items.map((item) => `  - ${inline(item)}`)] : [];
}

function renderAnswers({ conditions, scopeExceptions: exceptions, claims, commandRuns, untestedLines, unnoticedChanges, decisions }: ReportAnswers): string[] {
  const orNone = (lines: string[], none: string) => (lines.length ? lines : [none]);
  return [
    "## What do you need to decide?",
    "",
    ...decisions.map((decision, index) => `${index + 1}. ${inline(decision)}`),
    "",
    "## Which conditions are met?",
    "",
    ...bullets("Not met", conditions.failed),
    ...bullets("Not shown", conditions.missing),
    ...bullets("Met", conditions.met),
    "",
    "## Which files went beyond the contract, and why?",
    "",
    ...(exceptions.length
      ? [
        "The reasons are the agent's own words. AgentShield has not verified them.",
        "",
        ...table(["File", "Problem", "Reason given by the agent"], exceptions.map((item) => [
          item.path,
          item.problem === "protected" ? "Protected, no explicit permission" : "Outside the task scope",
          item.agentReason ?? "None given"
        ]))
      ]
      : ["None found."]),
    "",
    "## Which of the agent's claims have a passing command?",
    "",
    ...orNone([
      ...bullets("The linked command failed", claims.disproven),
      ...bullets("Nothing shows it", claims.unproven),
      ...bullets("The linked command passed. The text of the claim was not checked", claims.proven)
    ], "The agent made no claim."),
    "",
    "## Which tests ran on the delivered code?",
    "",
    ...(commandRuns.length
      ? table(["Command", "Ran on this exact code", "Exit code", "Time"], commandRuns.map((run) => [
        run.command, run.onDeliveredCode ? "Yes" : "No, or not shown", String(run.exitCode ?? "none"), run.ranAt ?? "Never"
      ]))
      : ["The task sets no acceptance command."]),
    "",
    "## Which changed lines did no test run?",
    "",
    ...renderUntestedLines(untestedLines),
    "",
    "## Which changes does no test notice?",
    "",
    ...renderUnnoticedChanges(unnoticedChanges),
    ""
  ];
}

function renderUntestedLines(lines: UntestedLines | null): string[] {
  if (!lines) {
    return ["Not measured."];
  }
  const { measured, places, unmeasured, notes } = lines;
  return [
    ...(places.length
      ? [
        "No acceptance command ran this code, so nothing shows that it works. This does not affect the verdict. Code that runs only in a browser is listed too.",
        "",
        ...table(["File", "Line", "Did not run"], untestedRows(lines))
      ]
      : measured && !notes.length ? ["None found. A line that ran can still be wrong: a test must also check its result."] : []),
    ...notes.flatMap((note, index) => [...(places.length || index ? [""] : []), inline(note)]),
    ...(unmeasured.length
      ? [...(places.length || notes.length ? [""] : []), ...bullets("Not measured", unmeasured.map(({ file, reason }) => `${file}: ${reason}.`))]
      : [])
  ];
}

function renderUnnoticedChanges(unnoticed: UnnoticedChanges | null): string[] {
  if (!unnoticed) {
    return ["Not tried."];
  }
  const { changes, tried, untried, reason } = unnoticed;
  if (reason) {
    return [inline(reason)];
  }
  if (!tried && !untried) {
    return ["No change in existing code that could be tried."];
  }
  return [
    ...(changes.length
      ? [
        "AgentShield put the old code back at these places, one at a time, and every command still passed. So nobody checked that the new code is right there. In a pure refactoring that is expected. This does not affect the verdict.",
        "",
        ...table(["File", "Line", "Before", "Now"], unnoticedRows(unnoticed))
      ]
      : tried ? [`None found in ${tried} change(s): with the old code put back, a command failed each time.`] : []),
    ...(untried ? [...(tried ? [""] : []), `Not tried, because the time was up: ${untried} change(s). Allow more with --try-minutes.`] : [])
  ];
}

export function renderReportMarkdown(report: DecisionReport): string {
  const checkTable = (section: ReportSection) => table(
    ["Result", "Check", "Evidence"],
    report.checks
      .filter((check) => check.section === section)
      .map((check) => [statusLabels[check.status], check.title, check.detail])
  );

  const lines = [
    `# Decision report: ${inline(report.task.id)}`,
    "",
    `**Verdict: ${verdictLabels[report.verdict]}**`,
    "",
    ...(report.notCovered.length ? ["The verdict does not cover:", "", ...report.notCovered.map((item) => `- ${inline(item)}`), ""] : []),
    ...renderAnswers(report.answers),
    "# Evidence",
    "",
    `Generated ${report.generatedAt}`,
    ...(report.change?.contentDigest ? ["", `Delivered code: ${report.change.contentDigest}`] : []),
    "",
    "## Scope",
    "",
    `- Agent: ${inline(report.task.agentName)}`,
    `- Task: ${inline(report.task.scope)}`,
    ...(report.task.summary ? [`- Summary: ${inline(report.task.summary)}`] : []),
    `- Task status: ${report.task.status}`,
    "",
    ...checkTable("scope"),
    "",
    "## Dependencies",
    "",
    ...checkTable("dependencies"),
    "",
    "## Change",
    "",
    ...checkTable("change")
  ];

  if (report.change?.files.length) {
    lines.push("", ...table(
      ["File", "Status", "Added", "Deleted"],
      report.change.files.map((file) => [file.path, file.status, String(file.additions), String(file.deletions)])
    ));
  }
  if (report.change?.uncheckedFiles.length) {
    lines.push("", `Changed but not checked (ignorePaths or AgentShield's own files): ${report.change.uncheckedFiles.map(inline).join(", ")}`);
  }

  lines.push("", "## Existing tests", "", ...checkTable("tests"));
  lines.push("", "## Preserved behaviors", "", ...checkTable("behaviors"));
  lines.push("", "## Completion claims", "", ...checkTable("claims"));
  lines.push("", "## Acceptance commands", "", ...checkTable("acceptance"));
  if (report.checks.some((check) => check.section === "combined")) {
    lines.push("", "## Together with work merged in the meantime", "", ...checkTable("combined"));
  }
  return `${lines.join("\n")}\n`;
}
