import simpleGit from "simple-git";
import { ChangedFile } from "../core/types";
import { toPosixPath } from "../utils/paths";

export interface GitChangeSet {
  isGitRepo: boolean;
  gitError?: string;
  changedFiles: ChangedFile[];
  diffText: string;
}

function normalizeStatus(index: string, workingTree: string): string {
  const value = `${index}${workingTree}`.trim();
  return value || "M";
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim();
}

export async function getGitChanges(root: string): Promise<GitChangeSet> {
  let isRepo = false;

  try {
    const git = simpleGit(root);
    isRepo = await git.checkIsRepo();
    if (!isRepo) {
      return { isGitRepo: false, changedFiles: [], diffText: "" };
    }

    const [status, unstagedSummary, stagedSummary, diffText, stagedDiffText] = await Promise.all([
      git.status(),
      git.diffSummary(),
      git.diffSummary(["--cached"]),
      git.diff(),
      git.diff(["--cached"])
    ]);

    const statByFile = new Map<string, { additions: number; deletions: number }>();
    for (const file of [...unstagedSummary.files, ...stagedSummary.files]) {
      const key = toPosixPath(file.file);
      const existing = statByFile.get(key) ?? { additions: 0, deletions: 0 };
      existing.additions += "insertions" in file ? file.insertions : 0;
      existing.deletions += "deletions" in file ? file.deletions : 0;
      statByFile.set(key, existing);
    }

    const changedFiles = status.files.map((file) => {
      const projectPath = toPosixPath(file.path);
      const stats = statByFile.get(projectPath) ?? { additions: 0, deletions: 0 };
      const statusCode = normalizeStatus(file.index, file.working_dir);
      return {
        path: projectPath,
        status: statusCode,
        additions: stats.additions,
        deletions: stats.deletions,
        isDeleted: statusCode.includes("D")
      };
    });

    return {
      isGitRepo: true,
      changedFiles,
      diffText: [stagedDiffText, diffText].filter(Boolean).join("\n")
    };
  } catch (error) {
    return { isGitRepo: isRepo, gitError: errorMessage(error), changedFiles: [], diffText: "" };
  }
}

export interface RevertResult {
  reverted: string[];
  skipped: { path: string; reason: string }[];
}

function isConflicted(status: string): boolean {
  return status.includes("U") || status === "AA" || status === "DD";
}

/**
 * Restores files to their last committed content, dropping staged and unstaged edits.
 * Files with no committed version are left alone, because reverting them would mean deleting them.
 */
export async function revertToHead(root: string, files: ChangedFile[]): Promise<RevertResult> {
  const result: RevertResult = { reverted: [], skipped: [] };
  if (!files.length) {
    return result;
  }

  // Status paths are relative to the repository root, which may be above `root`.
  const topLevel = (await simpleGit(root).revparse(["--show-toplevel"])).trim();
  const git = simpleGit(topLevel);
  const hasCommit = (await git.raw(["rev-list", "-n", "1", "--all"])).trim() !== "";
  const committed = new Set(
    hasCommit ? (await git.raw(["ls-tree", "-r", "-z", "--name-only", "HEAD"])).split("\0") : []
  );

  for (const file of files) {
    if (isConflicted(file.status)) {
      result.skipped.push({ path: file.path, reason: "merge conflict, resolve it first" });
    } else if (!committed.has(file.path)) {
      result.skipped.push({ path: file.path, reason: "new file, no committed version to restore" });
    } else {
      result.reverted.push(file.path);
    }
  }

  if (result.reverted.length) {
    // Literal pathspecs: a name such as [id].ts must not match other files.
    await git.raw(["--literal-pathspecs", "checkout", "HEAD", "--", ...result.reverted]);
  }
  return result;
}
