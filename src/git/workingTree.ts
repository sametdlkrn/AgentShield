import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
import { findGit } from "./gitProgram";
import { forgetGitState, rememberObject, rememberState } from "./memory";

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

/** `direct` leaves out the small program that starts git on Windows. */
function createRunner(root: string, env: NodeJS.ProcessEnv, direct = true): GitRunner {
  const program = direct ? findGit(env) : { command: "git", env };
  return (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn(program.command, args, { cwd: root, env: program.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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

/** Git commands that change nothing. Any other one makes what is known about the repository out of date. */
const READS = new Set(["rev-parse", "ls-files", "rev-list", "check-ref-format", "remote", "symbolic-ref", "config"]);

/** The user's own git, with their settings and hooks. */
export function userGit(root: string): GitRunner {
  const reading = createRunner(root, process.env);
  // Hooks run only here, and they get exactly the surroundings they have in the user's own terminal.
  const writing = createRunner(root, process.env, false);
  return async (args, input) => {
    const reads = READS.has(args[0]);
    try {
      return await (reads ? reading : writing)(args, input);
    } finally {
      if (!reads) forgetGitState();
    }
  };
}

export interface GitLayout {
  topLevel: string;
  /** False when the settings of the repository point at another folder. */
  isInside: boolean;
  /** Folder of the project inside the repository, such as "packages/app/", or "" at the top. */
  prefix: string;
  /** Folder with git's own data. */
  gitDirectory: string;
  objects: string;
  index: string;
  config: string;
}

/** Where the repository around `root` keeps its things. Fails outside a repository. */
export function gitLayout(root: string): Promise<GitLayout> {
  return rememberState(`layout ${root}`, async () => {
    // Error messages in English, so that isOutsideRepository can tell them apart.
    const git = createRunner(root, { ...process.env, LC_ALL: "C" });
    const questions = [["--show-toplevel"], ["--is-inside-work-tree"], ["--show-prefix"], ["--absolute-git-dir"], ["--git-path", "objects"], ["--git-path", "index"], ["--git-path", "config"]];
    let answers = (await git(["rev-parse", ...questions.flat()])).replace(/\r?\n$/, "").split(/\r?\n/);
    if (answers.length !== questions.length) {
      // A folder name holds a line break.
      answers = await Promise.all(questions.map(async (question) => (await git(["rev-parse", ...question])).replace(/\r?\n$/, "")));
    }
    const [topLevel, isInside, prefix, gitDirectory, ...files] = answers;
    const [objects, index, config] = files.map((file) => path.resolve(root, file));
    return { topLevel, isInside: isInside === "true", prefix, gitDirectory, objects, index, config };
  });
}

export function isOutsideRepository(error: unknown): boolean {
  return error instanceof GitError && /not a git repository|must be run in a work tree/i.test(error.message);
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

/** Differs as soon as the file is written again, also with the same content. */
async function versionOf(file: string): Promise<string> {
  const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
  return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-") : "none";
}

const FULL_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** Reads the files and the file list of a commit only once. That is safe only when the commit is named by its full id. */
function rememberingObjects(topLevel: string, git: GitRunner): GitRunner {
  return (args, input) => {
    const last = args[args.length - 1];
    const fixed = (args[0] === "cat-file" && args[1] === "blob" && FULL_ID.test(last.split(":")[0]))
      || (args[0] === "ls-tree" && FULL_ID.test(last))
      || (args[0] === "rev-parse" && args[1] === "--verify" && FULL_ID.test(last.replace("^{commit}", "")));
    return fixed ? rememberObject(JSON.stringify([topLevel, ...args]), () => git(args, input)) : git(args, input);
  };
}

/**
 * Runs `action` with a git that reports what is really on disk. Settings under .git are never part of a commit
 * or a diff, so an agent can use them to hide a change:
 * - a copy of the index drops assume-unchanged and skip-worktree flags and cached file times, so every file is read again;
 * - fsmonitor, custom content filters, replaced commits and rewritten parents are turned off.
 * `git` runs from the top of the repository, and `ordinary` is the same without these measures, to tell what was hidden.
 * `tracked` is what "ls-files --stage -z" answers at the start. Objects that `git` writes go to a temporary folder, so the user's repository does not change.
 */
export async function withHonestGit<T>(
  root: string,
  action: (git: GitRunner, ordinary: GitRunner, topLevel: string, tracked: string) => Promise<T>
): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-index-"));
  try {
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_GRAFT_FILE: path.join(directory, "no-grafts"),
      GIT_OPTIONAL_LOCKS: "0"
    };
    const { topLevel, objects, ...layout } = await gitLayout(root);
    const ordinary = createRunner(topLevel, base);
    const scratch = path.join(directory, "objects");
    await fs.ensureDir(scratch);
    const index = path.join(directory, "index");
    const runner = (env: NodeJS.ProcessEnv) => createRunner(topLevel, {
      ...env,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, ...(process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ?? "").split(path.delimiter)]
        .filter(Boolean).join(path.delimiter)
    });

    const start = await rememberState(`index ${topLevel} ${await versionOf(layout.index)} ${await versionOf(layout.config)}`, async () => {
      const settings: [string, string][] = [
        ["core.fsmonitor", "false"],
        ["core.untrackedCache", "false"],
        ["core.sparseCheckout", "false"],
        ...await customFilterOverrides(ordinary)
      ];
      const env = withConfig(base, settings);
      const entries = await createRunner(topLevel, env)(["ls-files", "--stage", "-z"]);
      await runner(env)(["update-index", "-z", "--index-info"], entries);
      return { settings, entries, content: await fs.readFile(index).catch(() => undefined) };
    });
    // Each action gets a copy of its own, because it may change the index.
    if (start.content) {
      await fs.writeFile(index, start.content);
    }
    const git = rememberingObjects(topLevel, runner(withConfig(base, start.settings)));
    return await action(git, ordinary, topLevel, start.entries);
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
  return gitLayout(root).then((layout) => layout.gitDirectory, () => null);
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
