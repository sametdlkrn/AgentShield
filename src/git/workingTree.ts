import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";

/** Commands git-lfs installs itself. Any other content filter could show git the old content of a changed file. */
const LFS_COMMANDS = new Set(["git-lfs clean -- %f", "git-lfs filter-process"]);

export interface GitRunner {
  (args: string[], input?: string): Promise<string>;
}

/** A git command that exited with an error. Some commands, such as merge-tree, still print a result. */
export class GitError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly output: string) {
    super(message);
  }
}

function createRunner(root: string, env: NodeJS.ProcessEnv): GitRunner {
  return (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => errors.push(chunk));
    // Git may exit before it reads all input; the exit code reports that failure.
    child.stdin.on("error", () => undefined);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(output).toString("utf8"));
      } else {
        const message = Buffer.concat(errors).toString("utf8").trim() || `git ${args[0]} exited with code ${code}`;
        reject(new GitError(message, code, Buffer.concat(output).toString("utf8")));
      }
    });
    child.stdin.end(input);
  });
}

/** The user's own git, with their settings and hooks. */
export function userGit(root: string): GitRunner {
  return createRunner(root, process.env);
}

function withConfig(env: NodeJS.ProcessEnv, settings: [string, string][]): NodeJS.ProcessEnv {
  const result = { ...env };
  let count = Number(env.GIT_CONFIG_COUNT) || 0;
  for (const [key, value] of settings) {
    result[`GIT_CONFIG_KEY_${count}`] = key;
    result[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  result.GIT_CONFIG_COUNT = String(count);
  return result;
}

async function customFilterOverrides(git: GitRunner): Promise<[string, string][]> {
  // Exits with 1 when nothing matches.
  const entries = await git(["config", "-z", "--get-regexp", "^filter\\..*\\.(clean|process)$"]).catch(() => "");
  return entries.split("\0").filter(Boolean).flatMap((entry): [string, string][] => {
    const split = entry.indexOf("\n");
    const key = split === -1 ? entry : entry.slice(0, split);
    if (split !== -1 && LFS_COMMANDS.has(entry.slice(split + 1))) {
      return [];
    }
    return [[key, ""], [key.replace(/\.[^.]+$/, ".required"), "false"]];
  });
}

/**
 * Runs `action` with a git that reports what is really on disk. Settings under .git are never part of a commit
 * or a diff, so an agent can use them to hide a change:
 * - a copy of the index drops assume-unchanged and skip-worktree flags and cached file times, so every file is read again;
 * - fsmonitor, custom content filters, replaced commits and rewritten parents are turned off.
 * `git` runs from the top of the repository, and `ordinary` is the same without these measures, to tell what was hidden.
 * Objects that `git` writes go to a temporary folder, so the user's repository does not change.
 */
export async function withHonestGit<T>(
  root: string,
  action: (git: GitRunner, ordinary: GitRunner, topLevel: string) => Promise<T>
): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-index-"));
  try {
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_GRAFT_FILE: path.join(directory, "no-grafts"),
      GIT_OPTIONAL_LOCKS: "0"
    };
    const topLevel = (await createRunner(root, base)(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
    const ordinary = createRunner(topLevel, base);

    const env = withConfig(base, [
      ["core.fsmonitor", "false"],
      ["core.untrackedCache", "false"],
      ["core.sparseCheckout", "false"],
      ...await customFilterOverrides(ordinary)
    ]);
    const objects = path.resolve(topLevel, (await ordinary(["rev-parse", "--git-path", "objects"])).replace(/\r?\n$/, ""));
    const scratch = path.join(directory, "objects");
    await fs.ensureDir(scratch);
    const git = createRunner(topLevel, {
      ...env,
      GIT_INDEX_FILE: path.join(directory, "index"),
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, ...(process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ?? "").split(path.delimiter)]
        .filter(Boolean).join(path.delimiter)
    });
    const entries = await createRunner(topLevel, env)(["ls-files", "--stage", "-z"]);
    await git(["update-index", "-z", "--index-info"], entries);
    return await action(git, ordinary, topLevel);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const list = (output: string): string[] => output.split("\0").filter(Boolean);

/**
 * Untracked files that git leaves out, except those ignored by a rule that a .gitignore already had at `base`.
 * Rules from .git/info/exclude, from core.excludesFile, or added to a .gitignore since then do not count.
 */
export async function listHiddenUntracked(git: GitRunner, base: string): Promise<string[]> {
  const rulesAtBase = new Map<string, Promise<Set<string>>>();
  const readRules = (file: string): Promise<Set<string>> => {
    const rules = rulesAtBase.get(file) ?? git(["cat-file", "blob", `${base}:${file}`]).then(
      (content) => new Set(content.split(/\r?\n/).map((line) => line.trimEnd())),
      () => new Set<string>()
    );
    rulesAtBase.set(file, rules);
    return rules;
  };
  const withoutTrustedRule = async (files: string[]): Promise<string[]> => {
    if (!files.length) {
      return [];
    }
    // Exits with 1 when no path matches a rule. Prints four fields per match: source, line, pattern, path.
    const fields = (await git(["check-ignore", "-v", "-z", "--no-index", "--stdin"], `${files.join("\0")}\0`).catch(() => "")).split("\0");
    const trusted = new Set<string>();
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [source, , pattern, file] = fields.slice(i, i + 4);
      if (/(^|\/)\.gitignore$/.test(source) && !path.isAbsolute(source) && (await readRules(source)).has(pattern.trimEnd())) {
        trusted.add(file);
      }
    }
    return files.filter((file) => !trusted.has(file));
  };

  // Folders come first as one entry, so that a large ignored folder such as node_modules is not listed file by file.
  const candidates = await withoutTrustedRule(
    list(await git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))
  );
  const folders = candidates.filter((file) => file.endsWith("/"));
  const inside = folders.length
    ? await withoutTrustedRule(list(await git(["--literal-pathspecs", "ls-files", "--others", "-z", "--", ...folders])))
    : [];
  return [...new Set([...candidates.filter((file) => !file.endsWith("/")), ...inside])];
}

/** Folder with git's own data, or null outside a repository. */
export async function findGitDirectory(root: string): Promise<string | null> {
  return createRunner(root, process.env)(["rev-parse", "--absolute-git-dir"])
    .then((output) => output.replace(/\r?\n$/, ""), () => null);
}

/** Every file git ignores inside `root`, relative to it. Folders for which `skipFolder` holds are not opened. */
export async function listIgnored(root: string, skipFolder: (folder: string) => boolean): Promise<string[]> {
  const git = createRunner(root, process.env);
  const entries = list(await git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]));
  const folders = entries.filter((entry) => entry.endsWith("/") && !skipFolder(entry));
  const inside = folders.length
    ? list(await git(["--literal-pathspecs", "ls-files", "--others", "-z", "--", ...folders]))
    : [];
  return [...new Set([...entries, ...inside])].filter((entry) => !entry.endsWith("/"));
}
