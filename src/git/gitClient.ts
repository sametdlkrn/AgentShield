import { createHash } from "node:crypto";
import path from "node:path";
import fs from "../utils/files";
import { ChangedFile } from "../core/types";
import { gitLayout, GitRunner, isOutsideRepository, listHiddenUntracked, userGit, withHonestGit } from "./workingTree";

export interface GitChangeSet {
  isGitRepo: boolean;
  gitError?: string;
  /** Commit the changes were measured from, or null when only uncommitted changes were measured. */
  baseCommit: string | null;
  changedFiles: ChangedFile[];
  diffText: string;
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim();
}

export async function getHeadCommit(root: string): Promise<string | null> {
  try {
    return (await userGit(root)(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim() || null;
  } catch {
    return null;
  }
}

// Git reports paths from the repository root, while config and task patterns are written from the project folder.
function toProjectPaths(files: ChangedFile[], prefix: string): ChangedFile[] {
  return prefix ? files.map((file) => ({ ...file, path: path.posix.relative(prefix, file.path) })) : files;
}

async function resolveBaseCommit(git: GitRunner, baseCommit: string): Promise<string> {
  // The value comes from an editable markdown file. Accept only a SHA so it can never act as a git option.
  if (/^[0-9a-f]{7,64}$/i.test(baseCommit)) {
    const resolved = await git(["rev-parse", "--verify", "--quiet", `${baseCommit}^{commit}`])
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
async function findCommonBase(git: GitRunner, baseCommits: string[]): Promise<string | null> {
  if (!baseCommits.length) {
    return null;
  }
  const resolved = await Promise.all([...new Set(baseCommits)].map((commit) => resolveBaseCommit(git, commit)));
  const unique = [...new Set(resolved)];
  if (unique.length === 1) {
    return unique[0];
  }

  const common = await git(["merge-base", "--octopus", ...unique]).then((value) => value.trim(), () => "");
  if (!common) {
    throw new Error("Active tasks start from unrelated commits. Complete one of them before checking changes.");
  }
  return common;
}

/** Resolves a branch, tag or commit that the user named. */
export async function resolveRef(git: GitRunner, ref: string): Promise<string> {
  const commit = ref.startsWith("-") ? "" : await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then((value) => value.trim(), () => "");
  if (!commit) {
    throw new Error(`"${ref}" was not found in this repository. Run "git fetch" if it is a branch on the server.`);
  }
  return commit;
}

/**
 * Where to measure a task from when its branch has taken in newer work from `target`: the newest commit the two share.
 * Everything up to there is already in the target, so it is not this task's change. The base stays as it is
 * when the branch took in nothing newer.
 */
async function moveBase(git: GitRunner, base: string, target: string): Promise<string> {
  const shared = await git(["merge-base", "--all", await resolveRef(git, target), "HEAD"]).catch(() => "");
  for (const commit of shared.split("\n").filter(Boolean)) {
    if (await git(["merge-base", "--is-ancestor", base, commit]).then(() => true, () => false)) {
      return commit;
    }
  }
  return base;
}

export interface TargetPosition {
  /** Commit to measure the task from. */
  baseCommit: string;
  /** Number of commits in the target that the branch does not have yet. */
  missingCommits: number;
}

export async function compareWithTarget(root: string, baseCommit: string, target: string): Promise<TargetPosition> {
  return withHonestGit(root, async (git) => ({
    baseCommit: await moveBase(git, await resolveBaseCommit(git, baseCommit), target),
    missingCommits: Number(await git(["rev-list", "--count", `HEAD..${await resolveRef(git, target)}`]))
  }));
}

interface StatusEntry {
  path: string;
  code: string;
}

async function readStatus(git: GitRunner): Promise<StatusEntry[]> {
  const output = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]);
  return output.split("\0").filter(Boolean).map((entry) => ({ path: entry.slice(3), code: entry.slice(0, 2).trim() }));
}

// Renames are reported as a deletion plus an addition so that moving a protected file away stays visible.
async function collectChangesSince(git: GitRunner, ordinary: GitRunner, base: string): Promise<ChangedFile[]> {
  const [diff, visible, hiddenUntracked, ordinaryStatus] = await Promise.all([
    git(["diff", "--no-renames", "--no-ext-diff", "--no-relative", "--ignore-submodules=none", "-z", "--raw", "--numstat", base]),
    readStatus(git),
    listHiddenUntracked(git, base),
    readStatus(ordinary)
  ]);

  const status = [...visible, ...hiddenUntracked.map((file) => ({ path: file, code: "??" }))];
  const uncommitted = new Set(status.map((file) => file.path));
  const shown = new Set(ordinaryStatus.map((file) => file.path));
  const isHidden = (file: string) => (uncommitted.has(file) && !shown.has(file) ? { hiddenFromGit: true } : {});
  const stats = new Map<string, { additions: number; deletions: number }>();
  const statuses: [file: string, status: string][] = [];
  const fields = diff.split("\0").filter(Boolean);
  for (let i = 0; i < fields.length; i += 1) {
    // ":<modes> <ids> <status>" is followed by the name. A line count holds the name itself.
    if (fields[i].startsWith(":")) {
      statuses.push([fields[i + 1], fields[i].slice(fields[i].lastIndexOf(" ") + 1)]);
      i += 1;
      continue;
    }
    const [additions, deletions, ...file] = fields[i].split("\t");
    // Binary files report "-" instead of a line count.
    stats.set(file.join("\t"), { additions: Number(additions) || 0, deletions: Number(deletions) || 0 });
  }

  const conflicts = new Map(status.filter((file) => isConflicted(file.code)).map((file) => [file.path, file.code]));
  const changed = new Map<string, ChangedFile>();
  for (const [file, state] of statuses) {
    changed.set(file, {
      path: file,
      status: conflicts.get(file) ?? state,
      additions: stats.get(file)?.additions ?? 0,
      deletions: stats.get(file)?.deletions ?? 0,
      isDeleted: state === "D",
      committedOnly: !uncommitted.has(file),
      ...isHidden(file)
    });
  }

  // Untracked files, and edits that differ from HEAD but match the base, are missing from the diff above.
  for (const file of status) {
    if (!changed.has(file.path)) {
      changed.set(file.path, {
        path: file.path,
        status: file.code,
        additions: 0,
        deletions: 0,
        isDeleted: file.code.includes("D"),
        committedOnly: false,
        ...isHidden(file.path)
      });
    }
  }

  return [...changed.values()];
}

/**
 * Git counts the lines of a file only once it knows the file. Without this, a new file would seem empty until it is
 * committed, and the same work would then carry more risk than before. It changes the index, so it has to come last.
 */
async function countNewFiles(git: GitRunner, topLevel: string, files: ChangedFile[]): Promise<ChangedFile[]> {
  // A name that ends with a slash is a repository of its own. A file that cannot be read must not stop the whole check.
  const names = (await Promise.all(files.filter((file) => file.status === "??" && !file.path.endsWith("/"))
    .map((file) => fs.access(path.join(topLevel, file.path), fs.constants.R_OK).then(() => [file.path], () => [])))).flat();
  if (!names.length) {
    return files;
  }
  await git(["--literal-pathspecs", "add", "--intent-to-add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], names.join("\0"));
  const counts = await git(["diff", "--no-renames", "--no-ext-diff", "--no-relative", "--ignore-submodules=all", "-z", "--numstat"]);
  const added = new Map(counts.split("\0").filter(Boolean).map((entry) => {
    const [additions, , ...file] = entry.split("\t");
    return [file.join("\t"), Number(additions) || 0] as const;
  }));
  return files.map((file) => (file.status === "??" ? { ...file, additions: added.get(file.path) ?? 0 } : file));
}

/**
 * Collects changes since the base commit, including committed ones. Several bases are measured from their common ancestor.
 * Without a base commit only uncommitted changes are collected.
 * With `target`, work that the branch took in from there is left out.
 * Paths are relative to `root`; a change elsewhere in the repository starts with "../".
 * The text of the change is left empty with `withText: false`.
 */
export async function getGitChanges(root: string, baseCommit?: string | string[] | null, target?: string, { withText = true } = {}): Promise<GitChangeSet> {
  let isRepo = false;

  try {
    const { prefix, isInside } = await gitLayout(root);
    isRepo = isInside;
    if (!isRepo) {
      return { isGitRepo: false, baseCommit: null, changedFiles: [], diffText: "" };
    }
    return await withHonestGit(root, async (git, ordinary, topLevel) => {
      const started = await findCommonBase(git, [baseCommit ?? []].flat());
      const base = started && target ? await moveBase(git, started, target) : started;
      const head = () => git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then((value) => value.trim());
      const from = base ?? await head().catch(async () => (await git(["hash-object", "-t", "tree", "--stdin"])).trim());
      const [files, diffText] = await Promise.all([
        collectChangesSince(git, ordinary, from),
        withText ? git(["diff", "--no-ext-diff", "--no-relative", from]) : ""
      ]);
      return { isGitRepo: true, baseCommit: base, changedFiles: toProjectPaths(await countNewFiles(git, topLevel, files), prefix), diffText };
    });
  } catch (error) {
    if (!isRepo && isOutsideRepository(error)) {
      return { isGitRepo: false, baseCommit: null, changedFiles: [], diffText: "" };
    }
    return { isGitRepo: isRepo, baseCommit: null, gitError: errorMessage(error), changedFiles: [], diffText: "" };
  }
}

/**
 * Digest of every file in the repository as it is on disk now, apart from excluded and ignored ones. The same files give
 * the same digest before and after a commit, and in another clone, because git's line ending rules are applied first.
 */
export async function getContentDigest(
  root: string,
  baseCommit: string | null,
  exclude: (projectPath: string) => boolean
): Promise<string> {
  const { prefix } = await gitLayout(root);
  return withHonestGit(root, async (git, _ordinary, topLevel, tracked) => {
    const parseIndex = (entries: string) => new Map(entries.split("\0").filter(Boolean).map((entry) => {
      const tab = entry.indexOf("\t");
      return [entry.slice(tab + 1), entry.slice(0, tab)] as const;
    }));
    const base = baseCommit ? await resolveBaseCommit(git, baseCommit) : "HEAD";
    const included = (file: string) => !exclude(prefix ? path.posix.relative(prefix, file) : file);
    const index = parseIndex(tracked);
    const [status, hidden] = await Promise.all([readStatus(git), listHiddenUntracked(git, base)]);

    const present: string[] = [];
    const gone: string[] = [];
    for (const file of new Set([...status.map((entry) => entry.path), ...hidden])) {
      if (!included(file)) {
        continue;
      }
      const stat = await fs.lstat(path.join(topLevel, file)).catch(() => undefined);
      const recorded = index.get(file);
      if (stat?.isDirectory() && (!recorded || recorded.startsWith("160000"))) {
        throw new Error(`"${file}" is a separate git repository with changes of its own, so the exact version cannot be determined.`);
      }
      (stat && !stat.isDirectory() ? present : gone).push(file);
    }
    const update = (option: string[], files: string[]) =>
      files.length ? git(["update-index", ...option, "-z", "--stdin"], `${files.join("\0")}\0`) : undefined;
    await update(["--force-remove"], gone);
    await update(["--add", "--replace"], present);

    const updated = gone.length || present.length ? await git(["ls-files", "--stage", "-z"]) : tracked;
    const files = [...parseIndex(updated)].filter(([file]) => included(file)).sort(([a], [b]) => (a < b ? -1 : 1));
    return `sha256:${createHash("sha256").update(JSON.stringify(files)).digest("hex")}`;
  });
}

/** Contents of project files at a commit, or at HEAD without one. Files that did not exist there are left out. */
export async function readFilesAtCommit(root: string, commit: string | null, files: string[]): Promise<Map<string, string>> {
  const { prefix } = await gitLayout(root);
  return withHonestGit(root, async (git) => {
    const from = commit ? await resolveBaseCommit(git, commit) : "HEAD";
    const contents = await Promise.all(files.map(async (file): Promise<[string, string][]> => {
      const content = await git(["cat-file", "blob", `${from}:${path.posix.normalize(`${prefix}${file}`)}`]).catch(() => undefined);
      return content === undefined ? [] : [[file, content]];
    }));
    return new Map(contents.flat());
  });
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
  const { prefix, topLevel } = await gitLayout(root);
  const git = userGit(topLevel);
  const hasCommit = (await git(["rev-list", "-n", "1", "--all"])).trim() !== "";
  const committed = new Set(
    hasCommit ? (await git(["ls-tree", "-r", "-z", "--name-only", "HEAD"])).split("\0") : []
  );

  const restore: string[] = [];
  for (const file of files) {
    const repoPath = path.posix.normalize(`${prefix}${file.path}`);
    if (file.committedOnly) {
      result.skipped.push({ path: file.path, reason: "already committed, undo it with a new commit" });
    } else if (isConflicted(file.status)) {
      result.skipped.push({ path: file.path, reason: "merge conflict, resolve it first" });
    } else if (!committed.has(repoPath)) {
      result.skipped.push({
        path: file.path,
        reason: file.ignoredByGit ? "ignored by git, no committed version to restore" : "new file, no committed version to restore"
      });
    } else {
      result.reverted.push(file.path);
      restore.push(repoPath);
    }
  }

  if (restore.length) {
    // Checkout skips a file that is flagged in the index, or that has the size and time git remembered,
    // so drop those index entries first. Checkout writes them back.
    await git(["update-index", "--force-remove", "--", ...restore]);
    // Literal pathspecs: a name such as [id].ts must not match other files.
    await git(["--literal-pathspecs", "checkout", "HEAD", "--", ...restore]);
  }
  return result;
}
