import { AgentTask, ChangedFile } from "./types";
import { matchesAnyPath, matchesPath } from "./pathMatcher";

export const REPORT_SCHEMA_VERSION = 1;

export type Verdict = "accepted" | "rejected" | "insufficient_evidence";

/** "missing" means nobody has shown the check to hold or to fail. It is never treated as a pass. */
export type CheckStatus = "passed" | "failed" | "missing";

export type ReportSection = "scope" | "change" | "behaviors" | "claims" | "acceptance";

export interface ReportCheck {
  id: string;
  section: ReportSection;
  title: string;
  status: CheckStatus;
  detail: string;
}

export interface ReportEvidence {
  status: CheckStatus;
  detail: string;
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
  behaviors?: ReportItem[];
  claims?: ReportItem[];
  acceptance?: ReportItem[];
}

export interface DecisionReport {
  schemaVersion: number;
  generatedAt: string;
  verdict: Verdict;
  reasons: string[];
  missingEvidence: string[];
  task: AgentTask;
  change: MeasuredChange | null;
  checks: ReportCheck[];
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
        : "The task record lists no allowed files."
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
      detail: outside.length ? `Outside scope: ${outside.join(", ")}` : `${files.length} changed file(s) checked.`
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
      : `${input.protectedPaths.length} protected path(s) checked.`
  });
  checks.push({
    id: "scope.policy",
    section: "scope",
    title: "Change is within the project's risk policy",
    ...(input.policy ?? { status: "missing", detail: "The risk check did not run." })
  });
  return checks;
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
  }];
}

function itemChecks(
  section: "behaviors" | "claims" | "acceptance",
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
    detail: item.evidence.detail
  }));
}

export function buildReport(input: ReportInput): DecisionReport {
  const checks = [
    ...scopeChecks(input),
    ...changeChecks(input),
    ...itemChecks("behaviors", input.behaviors, "Preserved behaviors are recorded",
      "The task record lists no behavior that must be preserved."),
    ...itemChecks("claims", input.claims, "Completion claims are recorded",
      "The task record holds no completion claim."),
    ...itemChecks("acceptance", input.acceptance, "Acceptance commands are recorded",
      "The task record lists no acceptance command.")
  ];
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
    task: input.task,
    change: input.change ?? null,
    checks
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
function inline(value: string): string {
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
    ...report.reasons.map((reason) => `- ${inline(reason)}`),
    "",
    `Generated ${report.generatedAt}`,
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

  lines.push("", "## Preserved behaviors", "", ...checkTable("behaviors"));
  lines.push("", "## Completion claims", "", ...checkTable("claims"));
  lines.push("", "## Acceptance commands", "", ...checkTable("acceptance"));
  if (report.verdict === "rejected" && report.missingEvidence.length) {
    lines.push("", "## Also missing", "", ...report.missingEvidence.map((item) => `- ${inline(item)}`));
  }
  return `${lines.join("\n")}\n`;
}
