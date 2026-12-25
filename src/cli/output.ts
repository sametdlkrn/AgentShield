import pc from "picocolors";
import { AdvancedAnalysisResult } from "../core/advancedAnalyzer";
import { CheckResult, RiskLevel, AgentTask, TaskOverlap } from "../core/types";
import type { MissingTest } from "../core/namedTests";
import { isCheckPassing, isRiskAllowed, isVerified } from "../core/risk";
import { VERSION } from "../utils/version";

const separator = "\u2501".repeat(19);
const shield = "\u{1F6E1}\uFE0F";
const isWindows = process.platform === "win32";

function riskColor(level: RiskLevel): (value: string) => string {
  if (level === "CRITICAL") return pc.bgRed;
  if (level === "HIGH") return pc.red;
  if (level === "MEDIUM") return pc.yellow;
  return pc.green;
}

function riskIcon(level: RiskLevel): string {
  const icons: Record<RiskLevel, string> = {
    CRITICAL: "\u{1F6A8}",
    HIGH: "\u26A0\uFE0F",
    MEDIUM: "\u{1F7E1}",
    LOW: "\u{1F7E2}"
  };
  return icons[level];
}

export function riskLine(level: RiskLevel, score: number): string {
  return `${riskIcon(level)} ${riskColor(level)(pc.bold(`${level} RISK`))} (${score}/100)`;
}

export function heading(value: string): void {
  console.log(pc.bold(value));
}

export function printBanner(): void {
  console.log(`${shield} AgentShield v${VERSION}`);
  console.log("AI Code Safety Layer Active");
}

export function riskBadge(level: RiskLevel): string {
  return riskColor(level)(pc.bold(`${riskIcon(level)} ${level}`));
}

function isEnvironmentFile(file?: string): boolean {
  return Boolean(file && /(^|\/)\.env($|\.)/i.test(file));
}

function shortFile(file?: string): string {
  return file ? `: ${file}` : "";
}

function destructiveCommandExample(): string {
  return isWindows ? "Remove-Item -Recurse -Force" : "rm -rf";
}

export function formatProblem(result: CheckResult): string[] {
  if (!result.findings.length) {
    return result.changedFiles.length
      ? ["Files changed, but nothing in them matches a known risk."]
      : ["No file changed."];
  }

  const protectedEnvironmentFiles = new Set(
    result.findings
      .filter((finding) => finding.message === "Protected file changed" && isEnvironmentFile(finding.file))
      .map((finding) => finding.file)
  );
  const lines: string[] = [];

  for (const finding of result.findings) {
    if (finding.message === "Environment file changed" && protectedEnvironmentFiles.has(finding.file)) {
      continue;
    }

    if (finding.message === "Protected file changed" && isEnvironmentFile(finding.file)) {
      lines.push(`AI modified protected environment file: ${finding.file}`);
    } else if (finding.message === "Protected file changed") {
      lines.push(`AI modified protected file${shortFile(finding.file)}`);
    } else if (finding.message === "Package manifest changed") {
      lines.push(`AI modified protected file: ${finding.file}`);
    } else if (finding.message === "Package lockfile changed") {
      lines.push(`AI changed dependency lockfile${shortFile(finding.file)}`);
    } else if (finding.message === "Environment file changed") {
      lines.push(`AI modified environment file${shortFile(finding.file)}`);
    } else if (finding.message === "Auth or payments code changed") {
      lines.push(`AI touched auth or payments code${shortFile(finding.file)}`);
    } else if (finding.message === "Config file changed") {
      lines.push(`AI changed project configuration${shortFile(finding.file)}`);
    } else if (finding.message === "Changed file appears outside active task scope") {
      lines.push(`File that the task does not allow${shortFile(finding.file)}`);
    } else if (finding.message === "Task record edited after creation") {
      lines.push(`Task record edited after creation: ${finding.detail}`);
    } else if (finding.message === "Dependency not allowed by the task") {
      lines.push(`Dependency not allowed by the task: ${finding.detail}`);
    } else if (finding.message === "Approved task not found" || finding.message === "Task without an approval code ignored") {
      lines.push(`${finding.message}: ${finding.detail}`);
    } else if (finding.message === "Change hidden from git status") {
      lines.push(`Change hidden from git status${shortFile(finding.file)}`);
    } else if (finding.message === "Task scope file changed") {
      lines.push(`Task scope file changed${shortFile(finding.file)}. Confirm the allowed files are still the ones you set.`);
    } else if (finding.message === "File deletion detected" || finding.message === "Large deletion detected") {
      lines.push(`${finding.message === "File deletion detected" ? "File deleted" : `Much was deleted (${finding.detail})`}${shortFile(finding.file)}`);
    } else if (finding.message === "Large refactor detected") {
      lines.push(`Very large change (${finding.detail})${shortFile(finding.file)}`);
    } else {
      lines.push(`AI likely made this change${shortFile(finding.file)}: ${finding.message}`);
    }

    if (lines.length >= 5) {
      break;
    }
  }

  return [...new Set(lines)].slice(0, 5);
}

export function formatWhyItMatters(result: CheckResult): string[] {
  const reasons = new Set<string>();
  const protectedEnvironmentFiles = new Set(
    result.findings
      .filter((finding) => finding.message === "Protected file changed" && isEnvironmentFile(finding.file))
      .map((finding) => finding.file)
  );

  for (const finding of result.findings) {
    if (finding.message === "Environment file changed" && protectedEnvironmentFiles.has(finding.file)) {
      continue;
    }

    if (finding.message === "Protected file changed" && isEnvironmentFile(finding.file)) {
      reasons.add("Environment configs affect deployment and secrets.");
      reasons.add("This may break deployments or expose secrets.");
    } else if (finding.message === "Protected file changed") {
      reasons.add("Protected files are high-impact areas that should not change unexpectedly.");
    } else if (finding.message === "Package manifest changed" || finding.message === "Package lockfile changed") {
      reasons.add("Dependency changes can break builds.");
      reasons.add("May introduce vulnerabilities.");
    } else if (finding.message === "Environment file changed" || finding.message === "Config file changed") {
      reasons.add("Configuration changes can alter build, deployment, or runtime behavior.");
    } else if (finding.message === "Auth or payments code changed") {
      reasons.add("Auth and payments code controls access, money movement, and trust boundaries.");
    } else if (finding.message === "Changed file appears outside active task scope") {
      reasons.add("The agent worked on something you did not ask for.");
    } else if (finding.message === "Task record edited after creation") {
      reasons.add("The limits in this record may not be the ones you set. Restore it, or complete the task and create a new one.");
    } else if (finding.message === "Dependency not allowed by the task") {
      reasons.add("A new dependency runs code from someone else, so the task must allow it with a reason.");
    } else if (finding.message === "Approved task not found") {
      reasons.add("Without the task you approved, nothing shows which files the agent was allowed to change.");
    } else if (finding.message === "Task without an approval code ignored") {
      reasons.add("A task you did not approve cannot widen what counts as allowed.");
    } else if (finding.message === "Change hidden from git status") {
      reasons.add("A git setting or a new ignore rule keeps this change out of git status, so a normal review would miss it.");
    } else if (finding.message === "Task scope file changed") {
      reasons.add("The scope check trusts this file, so an edit here can widen what counts as allowed.");
    } else if (finding.message === "File deletion detected" || finding.message === "Large deletion detected") {
      reasons.add("Deleted code may remove behavior, tests, or safety checks without review.");
    } else if (finding.message === "Large refactor detected") {
      reasons.add("Large changes are hard to review, so a mistake in them is easy to miss.");
    }
  }

  if (!reasons.size) {
    reasons.add(result.changedFiles.length
      ? "No protected file, deletion or file outside the task was found."
      : "There is nothing to review.");
  }

  return [...reasons].slice(0, 4);
}

export function printNoGitRepo(): void {
  console.log(`${riskIcon("CRITICAL")} ${pc.bold("No git repository detected")}`);
  console.log("AgentShield needs git to track AI changes.");
  console.log("");
  console.log(pc.bold("Run:"));
  console.log("git init");
}

export function printNotChecked(result: CheckResult): void {
  if (!result.gitError) {
    printNoGitRepo();
  } else {
    console.log(`${riskIcon("CRITICAL")} ${pc.bold("Changes could not be checked")}`);
    console.log(result.gitError);
  }
  console.log("");
  console.log(formatClosing(result));
}

export function impactHeading(result: CheckResult): string {
  return result.findings.length ? "Why this matters:" : "What this means:";
}

export function formatClosing(result: CheckResult): string {
  if (!isVerified(result)) {
    return "Not checked. This result says nothing about whether the changes are safe.";
  }
  if (!isCheckPassing(result)) {
    return "Not within the rules. AgentShield has not blocked or undone anything; review these changes before you commit.";
  }
  if (!result.changedFiles.length) {
    return "No changes to check.";
  }
  if (result.findings.length) {
    return `Within the rules, with ${result.findings.length} point(s) to review before you commit.`;
  }
  return "No known risk found. This does not prove the changes are correct.";
}

export function printCheckResult(result: CheckResult): void {
  heading("AgentShield Check");
  console.log("");
  printBanner();

  if (!isVerified(result)) {
    console.log("");
    console.log(separator);
    console.log("");
    printNotChecked(result);
    return;
  }

  console.log("");
  console.log(riskLine(result.risk, result.score));
  console.log(`Allowed: ${result.allowedRiskLevel}`);
  console.log(`Measured from: ${result.baseCommit ?? "HEAD (uncommitted changes only)"}`);
  if (!isRiskAllowed(result.risk, result.allowedRiskLevel)) {
    console.log(pc.red("Too risky: the risk is above the level this project allows (allowedRiskLevel)."));
  }
  if (!result.unmatchedApprovals) {
    console.log("Approval: not checked. An agent could have changed the task. Add --approved with your approval code to rule that out.");
  } else if (result.unmatchedApprovals.length) {
    console.log(pc.red(`Not approved: no task matches the approval code ${result.unmatchedApprovals.join(", ")}.`));
  } else {
    console.log("Approval: the task is the one you approved.");
  }
  if (result.ignoredFilesChecked === false) {
    console.log("Ignored files: not checked. Changes to protected files that git ignores, such as .env, are not visible.");
  }
  if (result.editedTaskIds.length) {
    console.log(pc.red(`The task was edited after you created it: ${result.editedTaskIds.join(", ")}.`));
  }
  if (result.unapprovedDependencies?.length) {
    console.log(pc.red(`New package that the task does not allow: ${result.unapprovedDependencies.join(", ")}.`));
  }
  if (result.unrelatedFiles.length) {
    console.log(pc.red(`${result.unrelatedFiles.length} changed file(s) that the task does not allow.`));
  }

  console.log("");
  console.log(separator);
  console.log("");
  console.log(result.findings.length
    ? `${riskIcon(result.risk)} CHANGES NEED REVIEW`
    : `${riskIcon("LOW")} NO KNOWN RISK PATTERN FOUND`);
  console.log("");

  console.log(pc.bold("Problem:"));
  for (const line of formatProblem(result)) {
    console.log(`- ${line}`);
  }

  console.log("");
  console.log(pc.bold(impactHeading(result)));
  for (const line of formatWhyItMatters(result)) {
    console.log(`- ${line}`);
  }

  console.log("");
  console.log(pc.bold("What you should do:"));
  if (result.risk === "LOW") {
    console.log("- Review the diff before commit.");
  } else {
    console.log("- Run: agentshield explain");
    console.log("- Review changes before commit.");
    if (result.unrelatedFiles.length) {
      console.log("- Run: agentshield revert-unrelated");
    }
  }

  console.log("");
  console.log(separator);
  console.log("");
  console.log(`${shield} ${formatClosing(result)}`);
}

export function printTasks(tasks: AgentTask[], overlaps: TaskOverlap[]): void {
  heading("AgentShield Tasks");
  if (!tasks.length) {
    console.log("- No active AI task locks found.");
  }

  for (const task of tasks) {
    const status = task.status === "active" ? pc.green(task.status) : pc.dim(task.status);
    console.log(`- ${pc.bold(task.id)} ${status}`);
    console.log(`  Agent: ${task.agentName}`);
    console.log(`  Scope: ${task.scope}`);
    console.log(`  Allowed: ${task.allowedFiles.join(", ") || "(none)"}`);
    console.log(`  Base commit: ${task.baseCommit ?? "(none, uncommitted changes only)"}`);
    for (const behavior of task.protectedBehaviors) {
      console.log(`  Must keep: ${behavior}`);
    }
    for (const command of task.acceptanceCommands) {
      console.log(`  Must pass: ${command}`);
    }
    for (const item of task.allowedDependencies ?? []) {
      console.log(`  May add dependency: ${item.name} (${item.reason})`);
    }
    if (task.summary) {
      console.log(`  Summary: ${task.summary}`);
    }
  }

  if (overlaps.length) {
    console.log("");
    console.log(pc.bold(pc.yellow("Tasks that can get in each other's way:")));
    for (const overlap of overlaps) {
      console.log(`- ${overlap.firstTaskId} and ${overlap.secondTaskId} may both change: ${overlap.pattern}`);
    }
  }
}

export function printTaskOutcome(task: AgentTask, missingTests: MissingTest[]): void {
  const color = { verified: pc.green, refuted: pc.red, unproven: pc.yellow };
  const evidence = task.evidence ?? [];
  const claims = task.claims ?? [];

  console.log(pc.bold("Acceptance commands:"));
  if (!evidence.length) {
    console.log("- None defined, so nothing was verified.");
  }
  evidence.forEach((item, index) => {
    console.log(`- ${index + 1}: ${item.command} (exit ${item.exitCode ?? "none"})`);
  });

  console.log(pc.bold("Claims:"));
  if (!claims.length) {
    console.log("- None given.");
  }
  for (const claim of claims) {
    console.log(`- ${color[claim.status](claim.status.toUpperCase())} ${claim.text}${claim.command ? ` [${claim.command}]` : ""}`);
  }

  if (claims.some((claim) => claim.status === "verified")) {
    console.log("VERIFIED means that the linked command passed. The text of the claim itself was not checked.");
  }

  if (task.reasons?.length) {
    console.log(pc.bold("Reasons given, not verified:"));
    for (const reason of task.reasons) {
      console.log(`- ${reason.subject}: ${reason.text}`);
    }
  }

  if (missingTests.length) {
    console.log("");
    console.log(pc.red("These test files do not exist, although a command names them:"));
    missingTests.forEach(({ command, file }) => console.log(`- ${file} [${command}]`));
    console.log("A test runner may leave such a name out and pass, so the result does not show what they should test. Add the files. If a name is wrong, create the task again with --replaces and the right command.");
  }

  console.log("");
  console.log(task.status === "completed"
    ? `Completed ${task.id}.`
    : missingTests.length ? pc.red(`${task.id} stays active.`)
    : pc.red(`${task.id} stays active: not every acceptance command passed.`));
}

export function printProtectedWarnings(result: CheckResult): void {
  heading("Protected File Warnings");
  if (!isVerified(result)) {
    printNotChecked(result);
    return;
  }

  if (!result.protectedWarnings.length) {
    console.log("- No protected AI changes detected.");
    return;
  }

  for (const warning of result.protectedWarnings) {
    const message = isEnvironmentFile(warning.file)
      ? `AI modified a protected environment file (${warning.file}). This may break deployments or expose secrets.`
      : `A protected file changed: ${warning.file}.`;
    console.log(`- ${riskBadge(warning.level)} ${message}`);
  }

  console.log(`- Destructive command pattern to review carefully on this OS: ${destructiveCommandExample()}`);
}

export function printAdvancedAnalysis(result: AdvancedAnalysisResult): void {
  heading("AgentShield Analyze");
  console.log("");
  printBanner();
  console.log("");
  console.log("🧠 Advanced AI Analysis Enabled");
  console.log("");
  console.log(`Risk: ${result.risk} (${result.score}/100)`);
  console.log("Reasons:");
  for (const reason of result.reasons) {
    console.log(`- ${reason}`);
  }
}
