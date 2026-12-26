import { spawn } from "node:child_process";
import path from "node:path";
import fs from "../utils/files";
import { forgetGitState } from "./memory";
import { GitRunner, userGit } from "./workingTree";

export interface Target {
  /** Remote the work is pushed to. Undefined when the repository has none. */
  remote?: string;
  /** Branch the work will be merged into, without the remote. */
  name: string;
  /** The same branch as git knows it here, e.g. "origin/main". */
  ref: string;
  /** True when the repository has a remote, but this branch was never pushed to it. */
  unpushed?: boolean;
}

const succeeds = (result: Promise<string>) => result.then(() => true, () => false);
const refExists = (git: GitRunner, ref: string) => succeeds(git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]));

/** Runs git with the user's terminal, so that it can ask for a sign-in and show progress. */
export function runGitInTerminal(root: string, args: string[], input?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd: root, stdio: [input === undefined ? "inherit" : "pipe", 2, 2] });
    // Git may exit before it reads all input; the exit code reports that failure.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.find((item) => !item.startsWith("-"))} failed. Its message is above.`))));
  }).finally(forgetGitState);
}

async function findRemote(git: GitRunner): Promise<string | undefined> {
  const remotes = (await git(["remote"])).split("\n").filter(Boolean);
  if (remotes.length > 1 && !remotes.includes("origin")) {
    throw new Error("This repository has several remotes and none is called origin, so it is not clear where the work goes.");
  }
  return remotes.includes("origin") ? "origin" : remotes[0];
}

/** Gets the newest state from the remote and finds the branch that work starts from and is merged into. */
export async function fetchTarget(root: string, wanted: string | undefined, option: string): Promise<Target> {
  const git = userGit(root);
  if (!(await succeeds(git(["rev-parse", "--git-dir"])))) {
    throw new Error("This folder is not a git repository. Run \"git init\" and make a first commit.");
  }
  const remote = await findRemote(git);
  if (remote) {
    await runGitInTerminal(root, ["fetch", "--quiet", remote]);
  }
  return findTarget(root, wanted, option);
}

/** The same branch as `fetchTarget`, from what this computer already knows. */
export async function findTarget(root: string, wanted: string | undefined, option: string): Promise<Target> {
  const git = userGit(root);
  const remote = await findRemote(git);
  const folder = remote ? `refs/remotes/${remote}/` : "refs/heads/";
  const head = remote && !wanted
    ? (await git(["symbolic-ref", "--quiet", `${folder}HEAD`]).catch(() => "")).trim().slice(folder.length)
    : "";
  for (const name of wanted ? [wanted] : [head, "main", "master"].filter(Boolean)) {
    if (await refExists(git, `${folder}${name}`)) {
      return { remote, name, ref: remote ? `${remote}/${name}` : name };
    }
  }
  // Only for a branch the user named: the default branch is never silently taken from this computer.
  if (remote && wanted && await refExists(git, `refs/heads/${wanted}`)) {
    return { remote, name: wanted, ref: wanted, unpushed: true };
  }
  if (!(await refExists(git, "HEAD"))) {
    throw new Error("This repository has no commit yet. Make a first commit, then run this again.");
  }
  const place = remote ? `on ${remote}` : "in this repository";
  throw new Error(wanted
    ? `Branch ${wanted} was not found ${remote ? `on ${remote} or on this computer` : place}.`
    : `No default branch was found ${place}. ${remote ? "Push it first, or name" : "Name"} a branch with ${option}.`);
}

export async function createBranch(root: string, name: string, target: Target): Promise<void> {
  const git = userGit(root);
  await checkNewBranch(git, name, target);
  await git(["switch", "--quiet", "--no-track", "-c", name, target.ref]);
}

async function checkNewBranch(git: GitRunner, name: string, target: Target): Promise<void> {
  // An approval line is "<branch> <code>". Git itself refuses names with spaces or a leading dash.
  if (!(await succeeds(git(["check-ref-format", "--branch", name])))) {
    throw new Error(`"${name}" cannot be used as a branch name. Use for example feature/login.`);
  }
  if (await refExists(git, `refs/heads/${name}`) || (target.remote && await refExists(git, `refs/remotes/${target.remote}/${name}`))) {
    throw new Error(`Branch ${name} already exists. Choose another name, or switch to it to continue its task.`);
  }
}

export async function currentBranch(root: string): Promise<string | undefined> {
  return (await userGit(root)(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim() || undefined;
}

export async function countCommits(root: string, range: string): Promise<number> {
  return Number(await userGit(root)(["rev-list", "--count", range]).catch(() => "0"));
}

/** Commits exactly these files, given relative to `root`. */
export async function commitFiles(root: string, files: string[], message: string): Promise<void> {
  const git = userGit(root);
  // Read from stdin, because Windows limits the length of a command line. Literal: [id].ts is a name, not a pattern.
  const from = ["--pathspec-from-file=-", "--pathspec-file-nul"];
  // After "git mv" or "git rm" the old name is neither on disk nor staged. "git add" refuses it, while the commit below takes it.
  const staged = new Set((await git(["ls-files", "--cached", "-z"])).split("\0"));
  const present = await Promise.all(files.map(async (file) =>
    staged.has(file) || Boolean(await fs.lstat(path.join(root, file)).catch(() => undefined))));
  const added = files.filter((_, index) => present[index]);
  if (added.length) {
    await git(["--literal-pathspecs", "add", "--all", ...from], added.join("\0"));
  }
  // --only leaves out anything else that was already staged.
  await runGitInTerminal(root, ["--literal-pathspecs", "commit", "--quiet", "--only", "-m", message, ...from], files.join("\0"));
}

const GITHUB_ADDRESS = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/** Address of the repository on github.com, without any sign-in that the remote's own address may contain. */
export async function githubUrl(root: string, remote = "origin"): Promise<string | undefined> {
  const git = userGit(root);
  // The first applies the user's shortcuts (url.<base>.insteadOf), which may also lead away from the address that was set.
  for (const command of [["remote", "get-url", remote], ["config", "--get", `remote.${remote}.url`]]) {
    const match = GITHUB_ADDRESS.exec((await git(command).catch(() => "")).trim());
    if (match) {
      return `https://github.com/${match[1]}/${match[2]}`;
    }
  }
  return undefined;
}
