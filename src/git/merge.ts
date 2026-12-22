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
  const commit = await git([
    "-c", "user.name=AgentShield", "-c", "user.email=agentshield@localhost",
    "commit-tree", tree, "-p", ours, "-p", theirs, "-m", "AgentShield trial merge"
  ]);
  return { commit: commit.trim(), conflicts: [...new Set(conflicts)] };
}
