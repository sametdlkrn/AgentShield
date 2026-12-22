import path from "node:path";
import simpleGit, { SimpleGit } from "simple-git";
import { ChangedFile } from "../core/types";
import { toPosixPath } from "../utils/paths";

export interface GitChangeSet {
  isGitRepo: boolean;
  gitError?: string;
  /** Commit the changes were measured from, or null when only uncommitted changes were measured. */
  baseCommit: string | null;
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

export async function getHeadCommit(root: string): Promise<string | null> {
  try {
    return (await simpleGit(root).raw(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim() || null;
  } catch {
    return null;
  }
}

/** Folder of the project inside the repository, such as "packages/app/", or "" at the repository root. */
async function projectPrefix(git: SimpleGit): Promise<string> {
  return (await git.raw(["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
}

// Git reports paths from the repository root, while config and task patterns are written from the project folder.
function toProjectPaths(files: ChangedFile[], prefix: string): ChangedFile[] {
  return prefix ? files.map((file) => ({ ...file, path: path.posix.relative(prefix, file.path) })) : files;
}

async function resolveBaseCommit(git: SimpleGit, baseCommit: string): Promise<string> {
  // The value comes from an editable markdown file. Accept only a SHA so it can never act as a git option.
  if (/^[0-9a-f]{7,64}$/i.test(baseCommit)) {
    const resolved = await git
      .raw(["rev-parse", "--verify", "--quiet", `${baseCommit}^{commit}`])
      .then((value) => value.trim(), () => "");
    if (resolved) {
      return resolved;
    }
  }
  throw new Error(
    `Task base commit "${baseCommit}" was not found in this repository, so changes since the task started cannot be measured. ` +
    "Fetch the missing history, or complete the task and create a new one."
  );
}

/** Returns the commit that covers every given base: the base itself, or the common ancestor of several. */
async function findCommonBase(git: SimpleGit, baseCommits: string[]): Promise<string | null> {
  if (!baseCommits.length) {
    return null;
  }
  const resolved = await Promise.all([...new Set(baseCommits)].map((commit) => resolveBaseCommit(git, commit)));
  const unique = [...new Set(resolved)];
  if (unique.length === 1) {
    return unique[0];
  }

  const common = await git.raw(["merge-base", "--octopus", ...unique]).then((value) => value.trim(), () => "");
  if (!common) {
    throw new Error("Active tasks start from unrelated commits. Complete one of them before checking changes.");
  }
  return common;
}

// Renames are reported as a deletion plus an addition so that moving a protected file away stays visible.
async function collectChangesSince(git: SimpleGit, base: string): Promise<ChangedFile[]> {
  const diff = ["diff", "--no-renames", "--no-ext-diff", "-z"];
  const [nameStatus, numstat, status] = await Promise.all([
    git.raw([...diff, "--name-status", base]),
    git.raw([...diff, "--numstat", base]),
    git.status()
  ]);

  const uncommitted = new Set(status.files.flatMap((file) => [file.path, file.from ?? ""]).map(toPosixPath));
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const entry of numstat.split("\0").filter(Boolean)) {
    const [additions, deletions, ...file] = entry.split("\t");
    // Binary files report "-" instead of a line count.
    stats.set(file.join("\t"), { additions: Number(additions) || 0, deletions: Number(deletions) || 0 });
  }

  const conflicts = new Map(
    status.files
      .map((file) => [toPosixPath(file.path), normalizeStatus(file.index, file.working_dir)] as const)
      .filter(([, code]) => isConflicted(code))
  );
  const changed = new Map<string, ChangedFile>();
  const fields = nameStatus.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1];
    changed.set(file, {
      path: file,
      status: conflicts.get(file) ?? fields[i],
      additions: stats.get(file)?.additions ?? 0,
      deletions: stats.get(file)?.deletions ?? 0,
      isDeleted: fields[i] === "D",
      committedOnly: !uncommitted.has(file)
    });
  }

  // Untracked files, and edits that differ from HEAD but match the base, are missing from the diff above.
  for (const file of status.files) {
    const projectPath = toPosixPath(file.path);
    if (!changed.has(projectPath)) {
      const statusCode = normalizeStatus(file.index, file.working_dir);
      changed.set(projectPath, {
        path: projectPath,
        status: statusCode,
        additions: 0,
        deletions: 0,
        isDeleted: statusCode.includes("D"),
        committedOnly: false
      });
    }
  }

  return [...changed.values()];
}

/**
 * Collects changes since the base commit, including committed ones. Several bases are measured from their common ancestor.
 * Without a base commit only uncommitted changes are collected.
 * Paths are relative to `root`; a change elsewhere in the repository starts with "../".
 */
export async function getGitChanges(root: string, baseCommit?: string | string[] | null): Promise<GitChangeSet> {
  let isRepo = false;

  try {
    const git = simpleGit(root);
    isRepo = await git.checkIsRepo();
    if (!isRepo) {
      return { isGitRepo: false, baseCommit: null, changedFiles: [], diffText: "" };
    }

    const prefix = await projectPrefix(git);
    const base = await findCommonBase(git, [baseCommit ?? []].flat());
    if (base) {
      const [files, diffText] = await Promise.all([collectChangesSince(git, base), git.diff([base])]);
      return { isGitRepo: true, baseCommit: base, changedFiles: toProjectPaths(files, prefix), diffText };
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
      baseCommit: null,
      changedFiles: toProjectPaths(changedFiles, prefix),
      diffText: [stagedDiffText, diffText].filter(Boolean).join("\n")
    };
  } catch (error) {
    return { isGitRepo: isRepo, baseCommit: null, gitError: errorMessage(error), changedFiles: [], diffText: "" };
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

  // Changed file paths are relative to `root`, while git lists and restores from the repository root.
  const prefix = await projectPrefix(simpleGit(root));
  const topLevel = (await simpleGit(root).revparse(["--show-toplevel"])).trim();
  const git = simpleGit(topLevel);
  const hasCommit = (await git.raw(["rev-list", "-n", "1", "--all"])).trim() !== "";
  const committed = new Set(
    hasCommit ? (await git.raw(["ls-tree", "-r", "-z", "--name-only", "HEAD"])).split("\0") : []
  );

  const restore: string[] = [];
  for (const file of files) {
    const repoPath = path.posix.normalize(`${prefix}${file.path}`);
    if (file.committedOnly) {
      result.skipped.push({ path: file.path, reason: "already committed, undo it with a new commit" });
    } else if (isConflicted(file.status)) {
      result.skipped.push({ path: file.path, reason: "merge conflict, resolve it first" });
    } else if (!committed.has(repoPath)) {
      result.skipped.push({ path: file.path, reason: "new file, no committed version to restore" });
    } else {
      result.reverted.push(file.path);
      restore.push(repoPath);
    }
  }

  if (restore.length) {
    // Literal pathspecs: a name such as [id].ts must not match other files.
    await git.raw(["--literal-pathspecs", "checkout", "HEAD", "--", ...restore]);
  }
  return result;
}
