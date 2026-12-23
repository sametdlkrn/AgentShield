import { AgentShieldConfig, AgentTask, ChangedFile, CheckResult, RiskFinding, RiskLevel } from "./types";
import { findApprovedTask, normalizeApprovalCode, UNMATCHED_APPROVAL } from "./approval";
import { allowedReason, filesOfAllowedDependencies, findAddedDependencies, isLockfile, isPackageJson } from "./dependencies";
import { isEnvironmentFile, withIgnoredFiles } from "./ignoredFiles";
import { ownFiles, TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { detectUnrelatedFiles, isContractEdited, listTasks } from "./tasks";
import { getGitChanges } from "../git/gitClient";

const riskOrder: RiskLevel[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
const mediumThreshold = 30;
const highThreshold = 60;

export function levelFromScore(score: number): RiskLevel {
  if (score >= 85) return "CRITICAL";
  if (score >= highThreshold) return "HIGH";
  if (score >= mediumThreshold) return "MEDIUM";
  return "LOW";
}

export function isRiskAllowed(actual: RiskLevel, allowed: RiskLevel): boolean {
  return riskOrder.indexOf(actual) <= riskOrder.indexOf(allowed);
}

/** False when git was unavailable: an empty result then means "unknown", not "safe". */
export function isVerified(result: CheckResult): boolean {
  return result.isGitRepo && !result.gitError;
}

export function isCheckPassing(result: CheckResult): boolean {
  return isVerified(result)
    && isRiskAllowed(result.risk, result.allowedRiskLevel)
    && result.unrelatedFiles.length === 0
    && result.editedTaskIds.length === 0
    && !result.unmatchedApprovals?.length
    && !result.unapprovedDependencies?.length;
}

/** Exit code for `check --fail-on-risk`: 1 = could not check, 2 = policy violated. */
export function failOnRiskExitCode(result: CheckResult): number {
  if (!isVerified(result)) return 1;
  return isCheckPassing(result) ? 0 : 2;
}

function isSensitivePath(file: string): boolean {
  if (/\.(md|mdx|txt)$/i.test(file)) {
    return false;
  }
  return /(^|\/)(auth|payment|payments)(\/|\.|$)/i.test(file);
}

function isEnvOrConfig(file: string): boolean {
  return /(^|\/)(app|agent|agentshield|next|vite|vitest|webpack|rollup|eslint|prettier|firebase)\.config\.([cm]?[jt]s|json)$|(^|\/)(tsconfig(\.[^/]+)?\.json|agentshield\.config\.json|firebase\.rules|vercel\.json|netlify\.toml|dockerfile|docker-compose\.ya?ml)$/i.test(file);
}

function addFinding(
  findings: RiskFinding[],
  level: RiskLevel,
  message: string,
  file?: string,
  detail?: string
): void {
  findings.push({ level, file, message, detail });
}

export function scoreChangedFiles(
  changedFiles: ChangedFile[],
  config: AgentShieldConfig,
  unrelatedFiles: string[],
  /** Files that only add dependencies the user allowed. They are still listed, but add no risk. */
  allowedDependencyFiles: ReadonlySet<string> = new Set()
): { score: number; findings: RiskFinding[]; protectedWarnings: RiskFinding[] } {
  let score = 0;
  const findings: RiskFinding[] = [];
  const protectedWarnings: RiskFinding[] = [];

  for (const file of changedFiles) {
    const protectedPathMatched = matchesAnyPath(file.path, config.protectedPaths);
    const scoreBefore = score;

    if (protectedPathMatched) {
      const finding: RiskFinding = {
        level: "HIGH",
        file: file.path,
        message: "Protected file changed",
        detail: "This path matches agentshield.config.json protectedPaths."
      };
      protectedWarnings.push(finding);
      findings.push(finding);
    }

    if (file.hiddenFromGit) {
      addFinding(findings, "HIGH", "Change hidden from git status", file.path);
    }

    if (isEnvironmentFile(file.path)) {
      addFinding(findings, "HIGH", "Environment file changed", file.path);
      score += 70;
    }

    if (isPackageJson(file.path)) {
      addFinding(findings, "HIGH", "Package manifest changed", file.path);
      score += 50;
    }

    if (isLockfile(file.path)) {
      addFinding(findings, "MEDIUM", "Package lockfile changed", file.path);
      score += 20;
    }

    if (isSensitivePath(file.path)) {
      addFinding(findings, "CRITICAL", "Auth or payments code changed", file.path);
      score += 80;
    }

    if (isEnvOrConfig(file.path)) {
      addFinding(findings, "HIGH", "Config file changed", file.path);
      score += 60;
    }

    if (file.isDeleted || file.deletions >= 80) {
      addFinding(
        findings,
        "HIGH",
        file.isDeleted ? "File deletion detected" : "Large deletion detected",
        file.path,
        `${file.deletions} deleted lines`
      );
      score += 30;
    }

    if (file.additions + file.deletions >= 300) {
      addFinding(
        findings,
        "HIGH",
        "Large refactor detected",
        file.path,
        `${file.additions + file.deletions} changed lines`
      );
      score += 30;
    }

    if (
      protectedPathMatched &&
      !isEnvironmentFile(file.path) &&
      !isPackageJson(file.path) &&
      !isLockfile(file.path) &&
      !isSensitivePath(file.path) &&
      !isEnvOrConfig(file.path)
    ) {
      score += 50;
    }

    if (allowedDependencyFiles.has(file.path)) {
      score = scoreBefore;
    }
  }

  for (const file of unrelatedFiles) {
    findings.push({
      level: "MEDIUM",
      file,
      message: "Changed file appears outside active task scope"
    });
    score += 20;
  }

  if (unrelatedFiles.length) {
    score = Math.max(score, mediumThreshold);
  }

  return { score: Math.min(score, 100), findings, protectedWarnings };
}

export function filterIgnoredChangedFiles(changedFiles: ChangedFile[], config: AgentShieldConfig): ChangedFile[] {
  return changedFiles.filter((file) => !matchesAnyPath(file.path, config.ignorePaths));
}

/**
 * With approval codes, only the tasks they match set the scope and the starting commit. Their recorded status
 * is ignored, because an agent could close a task to end its limits. Every other record is reported, not trusted.
 */
export async function checkChanges(
  root: string,
  config: AgentShieldConfig,
  approvals: string[] = [],
  options: { skipIgnoredFiles?: boolean; target?: string } = {}
): Promise<CheckResult> {
  const recorded = await listTasks(root);
  const codes = approvals.map(normalizeApprovalCode);
  const unmatchedApprovals = codes.filter((code) => !findApprovedTask(recorded, config, code));
  const approved = new Set(codes.map((code) => findApprovedTask(recorded, config, code)));
  const tasks = codes.length
    ? recorded.filter((task) => approved.has(task)).map((task): AgentTask => ({ ...task, status: "active" }))
    : recorded;
  const gitChanges = await getGitChanges(
    root,
    tasks.flatMap((task) => (task.status === "active" && task.baseCommit ? [task.baseCommit] : [])),
    options.target,
    { withText: false }
  );
  const active = tasks.filter((task) => task.status === "active");
  let allChanges = gitChanges.changedFiles;
  let ignoredFilesError: string | undefined;
  if (gitChanges.isGitRepo && !gitChanges.gitError && !options.skipIgnoredFiles) {
    try {
      allChanges = await withIgnoredFiles(root, config, active, allChanges);
    } catch (error) {
      ignoredFilesError = error instanceof Error ? error.message : String(error);
    }
  }
  const changedFiles = filterIgnoredChangedFiles(allChanges, config);
  const unrelatedFiles = detectUnrelatedFiles(
    changedFiles.map((file) => file.path).filter((file) => !ownFiles.includes(file)),
    tasks
  );
  const allowedDependencyFiles = active.length && gitChanges.isGitRepo && !gitChanges.gitError
    ? await filesOfAllowedDependencies(root, gitChanges.baseCommit, changedFiles, active)
    : undefined;
  const scored = scoreChangedFiles(changedFiles, config, unrelatedFiles, allowedDependencyFiles);

  if (tasks.some((task) => task.status === "active") && changedFiles.some((file) => file.path === TASKS_FILE)) {
    addFinding(scored.findings, "LOW", "Task scope file changed", TASKS_FILE);
  }

  const unapproved = active.length && gitChanges.isGitRepo && !gitChanges.gitError
    ? (await findAddedDependencies(root, gitChanges.baseCommit, changedFiles)).filter((item) => active.every((task) => !allowedReason(task, item)))
    : [];
  for (const item of unapproved) {
    addFinding(scored.findings, "HIGH", "Dependency not allowed by the task", item.manifest, item.detail);
  }

  for (const code of unmatchedApprovals) {
    addFinding(scored.findings, "HIGH", "Approved task not found", TASKS_FILE, `${code}: ${UNMATCHED_APPROVAL}`);
  }
  for (const task of codes.length ? recorded.filter((item) => !approved.has(item) && item.status === "active") : []) {
    addFinding(scored.findings, "LOW", "Task without an approval code ignored", TASKS_FILE, task.id);
  }

  const editedTaskIds = (codes.length ? recorded.filter((task) => approved.has(task)) : recorded).filter(isContractEdited).map((task) => task.id);
  for (const id of editedTaskIds) {
    addFinding(scored.findings, "HIGH", "Task record edited after creation", TASKS_FILE, id);
  }
  const score = editedTaskIds.length || unmatchedApprovals.length || unapproved.length
    ? Math.max(scored.score, highThreshold)
    : scored.score;

  return {
    risk: levelFromScore(score),
    allowedRiskLevel: config.allowedRiskLevel,
    score,
    changedFiles,
    findings: scored.findings,
    protectedWarnings: scored.protectedWarnings,
    unrelatedFiles,
    isGitRepo: gitChanges.isGitRepo,
    gitError: gitChanges.gitError ?? ignoredFilesError ?? (codes.length && tasks.some((task) => !task.baseCommit)
      ? "An approved task has no starting commit, so changes that were already committed cannot be seen. Commit once, then create the task again."
      : undefined),
    baseCommit: gitChanges.baseCommit,
    editedTaskIds,
    ...(codes.length ? { unmatchedApprovals } : {}),
    ...(active.length
      ? {
        ignoredFilesChecked: !options.skipIgnoredFiles && active.every((task) => Boolean(task.ignoredFilesDigest)),
        unapprovedDependencies: [...new Set(unapproved.map((item) => item.name))]
      }
      : {})
  };
}
