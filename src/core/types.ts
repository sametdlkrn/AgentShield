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
  /** Added dependencies that no active task allows. Undefined without tasks. */
  unapprovedDependencies?: string[];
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
  /** Digest of the project files the command ran on. Absent in older records, and when the files changed during the run. */
  contentDigest?: string;
}

export interface AllowedDependency {
  name: string;
  reason: string;
}

/** Shows how a protected behavior is tested. Set by the user. */
export interface BehaviorTest {
  behavior: string;
  /** Test files or globs. Empty when only a command is linked. */
  files: string[];
  /** Acceptance command that runs those tests. */
  command?: string;
}

/** Why the agent says it went beyond the contract. A statement, never evidence. */
export interface StatedReason {
  /** Changed file or added dependency. */
  subject: string;
  text: string;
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
  /** Digest of the record of installed packages, or "none". Absent in older records. */
  packagesDigest?: string;
  /** Files whose changed code may look at whether a test is running. Absent when there are none. */
  allowedTestChecks?: AllowedDependency[];
  /** Files whose changed code counts without a test that notices it. Absent when there are none. */
  allowedUntested?: AllowedDependency[];
  /** Dependencies the user allows the agent to add. Absent when there are none. */
  allowedDependencies?: AllowedDependency[];
  /** Tests linked to protected behaviors. Absent when there are none. */
  behaviorTests?: BehaviorTest[];
  /** Completion claims and command results. Absent until `task complete` has run. */
  claims?: TaskClaim[];
  evidence?: CommandEvidence[];
  /** Where the commands behind `evidence` ran. Only for information: the contract digest does not cover it. */
  evidencePlace?: string;
  reasons?: StatedReason[];
}

export interface TaskOverlap {
  firstTaskId: string;
  secondTaskId: string;
  pattern: string;
}
