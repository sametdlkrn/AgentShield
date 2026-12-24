import { createHash, createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import fs from "../utils/files";
import { findGitDirectory, listIgnored } from "../git/workingTree";
import { matchesAnyPath } from "./pathMatcher";
import { AgentShieldConfig, AgentTask, ChangedFile } from "./types";

/** Recorded instead of a digest when there was nothing to remember, so that no stored snapshot is needed. */
const EMPTY = "none";

interface Snapshot {
  /** Random key. Without it, a short secret could be guessed from the digest in the committed task record. */
  key: string;
  files: [path: string, fingerprint: string][];
}

export function isEnvironmentFile(file: string): boolean {
  return /(^|\/)\.env($|\.)/i.test(file);
}

/** Files that pytest loads by itself, even when git ignores them. A new one can make failing tests report success. */
function isLoadedByPytest(file: string): boolean {
  return /(^|\/)(conftest\.py|\.?pytest\.ini|[^/]+\.egg-info\/entry_points\.txt)$/.test(file)
    && !/(^|\/)(site-packages|node_modules|\.?venv)\//.test(file);
}

/** True for a file that is checked even when git ignores it. */
export function isGuarded(file: string, config: AgentShieldConfig): boolean {
  return isEnvironmentFile(file) || isLoadedByPytest(file) || matchesAnyPath(file, config.protectedPaths);
}

/** Protected, environment and pytest files that git ignores. Git keeps no version of them to compare with. */
async function listGuardedFiles(root: string, config: AgentShieldConfig): Promise<string[]> {
  const skipped = (file: string) => matchesAnyPath(file, config.ignorePaths);
  const files = await listIgnored(root, skipped);
  return files
    .filter((file) => !skipped(file) && isGuarded(file, config))
    .sort();
}

async function fingerprint(root: string, file: string, key: string): Promise<string> {
  const target = path.join(root, file);
  const hmac = createHmac("sha256", Buffer.from(key, "hex"));
  if ((await fs.lstat(target)).isSymbolicLink()) {
    hmac.update(`link ${await fs.readlink(target)}\0`);
    // A link to a folder, or to nothing, has no content of its own.
    if (!(await fs.stat(target).catch(() => undefined))?.isFile()) {
      return hmac.digest("hex");
    }
  }
  return hmac.update(await fs.readFile(target)).digest("hex");
}

const digestOf = (content: string): string => `sha256:${createHash("sha256").update(content).digest("hex")}`;

/** Under .git, so it is never committed. Named by its digest, so tasks cannot overwrite each other's snapshot. */
async function snapshotPath(root: string, digest: string): Promise<string> {
  const gitDirectory = await findGitDirectory(root);
  if (!gitDirectory) {
    throw new Error("The project is not a readable git repository.");
  }
  return path.join(gitDirectory, "agentshield", `ignored-${digest.replace(/[^0-9a-f]/gi, "")}.json`);
}

/** Remembers the guarded files as they are now, and returns the digest for the task record. Undefined outside git. */
export async function snapshotIgnoredFiles(root: string, config: AgentShieldConfig): Promise<string | undefined> {
  if (!(await findGitDirectory(root))) {
    return undefined;
  }
  const guarded = await listGuardedFiles(root, config);
  if (!guarded.length) {
    return EMPTY;
  }
  const key = randomBytes(32).toString("hex");
  const files = await Promise.all(guarded.map(async (file): Promise<[string, string]> => [file, await fingerprint(root, file, key)]));
  const snapshot: Snapshot = { key, files };
  const content = JSON.stringify(snapshot);
  const digest = digestOf(content);
  await fs.outputFile(await snapshotPath(root, digest), content, "utf8");
  return digest;
}

async function readSnapshot(root: string, digest: string): Promise<Snapshot> {
  if (digest === EMPTY) {
    return { key: "", files: [] };
  }
  const content = await fs.readFile(await snapshotPath(root, digest), "utf8").catch(() => undefined);
  if (content === undefined || digestOf(content) !== digest) {
    throw new Error(
      "The record of protected files that git ignores, such as .env, is missing or was changed, so these files cannot be checked. " +
      "It exists only in the clone where the task was created. In another clone, for example in CI, pass --skip-ignored-files."
    );
  }
  return JSON.parse(content) as Snapshot;
}

/** Guarded files that were added, changed or deleted since the task was created. Older tasks have nothing to compare. */
export async function ignoredFileChanges(root: string, config: AgentShieldConfig, task: AgentTask): Promise<ChangedFile[]> {
  if (!task.ignoredFilesDigest) {
    return [];
  }
  const { key, files } = await readSnapshot(root, task.ignoredFilesDigest);
  const before = new Map(files);
  const change = (file: string, status: string): ChangedFile => ({
    path: file, status, additions: 0, deletions: 0, isDeleted: status === "D", committedOnly: false, ignoredByGit: true
  });

  const changes = await Promise.all([...before].map(async ([file, expected]) => {
    if (!(await fs.lstat(path.join(root, file)).catch(() => undefined))) {
      return [change(file, "D")];
    }
    return (await fingerprint(root, file, key)) === expected ? [] : [change(file, "M")];
  }));
  const added = (await listGuardedFiles(root, config)).filter((file) => !before.has(file)).map((file) => change(file, "A"));
  return [...changes.flat(), ...added];
}

/** Adds the changes git cannot see. A file that git does report, for example after `git add -f`, keeps git's entry. */
export async function withIgnoredFiles(
  root: string,
  config: AgentShieldConfig,
  tasks: AgentTask[],
  changedFiles: ChangedFile[]
): Promise<ChangedFile[]> {
  const all = new Map(changedFiles.map((file) => [file.path, file]));
  for (const task of tasks) {
    for (const file of await ignoredFileChanges(root, config, task)) {
      if (!all.has(file.path)) {
        all.set(file.path, file);
      }
    }
  }
  return [...all.values()];
}
