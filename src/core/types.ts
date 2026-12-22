export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface AgentShieldConfig {
  protectedPaths: string[];
  ignorePaths: string[];
  allowedRiskLevel: RiskLevel;
}

export interface ChangedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  isDeleted: boolean;
  /** True when the change since the base commit is already fully committed. */
  committedOnly?: boolean;
  /** True when a git setting or an uncommitted ignore rule keeps this change out of `git status`. */
  hiddenFromGit?: boolean;
  /** True for a file git ignores. It is compared with a snapshot from when the task was created. */
  ignoredByGit?: boolean;
}

export interface RiskFinding {
  level: RiskLevel;
  file?: string;
  message: string;
  detail?: string;
}

export interface CheckResult {
  risk: RiskLevel;
  allowedRiskLevel: RiskLevel;
  score: number;
  changedFiles: ChangedFile[];
  findings: RiskFinding[];
  protectedWarnings: RiskFinding[];
  unrelatedFiles: string[];
  isGitRepo: boolean;
  /** Set when git itself failed. The change could not be inspected. */
  gitError?: string;
  /** Commit the changes were measured from. Null means only uncommitted changes were measured. */
  baseCommit: string | null;
  /** Tasks whose record no longer matches the digest written by AgentShield. */
  editedTaskIds: string[];
  /** Approval codes that match no task record. Undefined when the check was run without codes. */
  unmatchedApprovals?: string[];
  /** False when a task has no snapshot of ignored files, or the check was told to skip them. Undefined without tasks. */
  ignoredFilesChecked?: boolean;
}

export type ClaimStatus = "verified" | "refuted" | "unproven";

export interface TaskClaim {
  text: string;
  status: ClaimStatus;
  /** Acceptance command the claim is linked to. Absent when the claim points at none. */
  command?: string;
}

export interface CommandEvidence {
  command: string;
  /** Null when the command was killed or could not be started. */
  exitCode: number | null;
  ranAt: string;
}

export interface AgentTask {
  id: string;
  agentName: string;
  scope: string;
  allowedFiles: string[];
  status: "active" | "completed";
  summary: string;
  /** Full SHA of HEAD when the task was created. Null for older records and repositories without commits. */
  baseCommit: string | null;
  /** Behaviors the agent must not break. */
  protectedBehaviors: string[];
  /** Shell commands that must pass before the task counts as done. Run by `task complete`. */
  acceptanceCommands: string[];
  /** Digest of the contract as AgentShield wrote it. Null for older records. */
  contractDigest: string | null;
  /** Digest of the snapshot of protected files that git ignores, or "none". Absent in older records. */
  ignoredFilesDigest?: string;
  /** Completion claims and command results. Absent until `task complete` has run. */
  claims?: TaskClaim[];
  evidence?: CommandEvidence[];
}

export interface TaskOverlap {
  firstTaskId: string;
  secondTaskId: string;
  pattern: string;
}
