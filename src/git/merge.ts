import { GitError, GitRunner } from "./workingTree";

export interface MergeResult {
  /** Commit that holds the merged files. With conflicts, those files contain conflict markers. */
  commit: string;
  /** Files git could not merge, from the top of the repository. */
  conflicts: string[];
}

/** A merge driver or default set in .git/config could settle a conflict unseen, so only git's own merge is used. */
export async function plainMergeSettings(git: GitRunner): Promise<string[]> {
  const names = await git(["config", "-z", "--name-only", "--get-regexp", "^merge\\..*\\.driver$"]).catch(() => "");
  return ["merge.default=text", ...names.split("\0").filter(Boolean).map((name) => `${name}=false`)].flatMap((item) => ["-c", item]);
}

/**
 * Merges two commits without touching any branch or folder.
 * `settings` come from plainMergeSettings. `git` must be the runner of withHonestGit, which keeps the new objects out of the user's repository.
 */
export async function mergeCommits(git: GitRunner, settings: string[], ours: string, theirs: string): Promise<MergeResult> {
  const args = [...settings, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs];
  const output = await git(args).catch((error) => {
    // 1 means that there are conflicts. The result is still printed.
    if (error instanceof GitError && error.exitCode === 1 && error.output) return error.output;
    if (error instanceof GitError && error.exitCode === 129) throw new Error("Combining branches needs Git 2.38 or newer.");
    throw error;
  });
  const [tree, ...conflicts] = output.split("\0").filter(Boolean);
  return { commit: await commitTree(git, tree, [ours, theirs]), conflicts: [...new Set(conflicts)] };
}

function commitTree(git: GitRunner, tree: string, parents: string[]): Promise<string> {
  return git([
    "-c", "user.name=AgentShield", "-c", "user.email=agentshield@localhost",
    "commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", "AgentShield trial"
  ]).then((commit) => commit.trim());
}

/**
 * Takes the change between `parent` and `commit` back out of `ours`, as git revert does: a merge with a commit that
 * follows `commit` and holds the files of `parent`. `commit` must be part of the history of `ours`.
 */
export async function undoCommit(git: GitRunner, settings: string[], ours: string, commit: string, parent: string): Promise<MergeResult> {
  return mergeCommits(git, settings, ours, await commitTree(git, `${parent}^{tree}`, [commit]));
}

/** `commit` with other content in one file. The path starts at the top of the repository. */
export async function replaceFile(git: GitRunner, commit: string, file: string, content: string): Promise<string> {
  const blob = (await git(["hash-object", "-w", "--stdin"], content)).trim();
  await git(["read-tree", commit]);
  await git(["update-index", "-z", "--index-info"], `100644 ${blob}\t${file}\0`);
  return commitTree(git, (await git(["write-tree"])).trim(), [commit]);
}
