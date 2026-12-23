import path from "node:path";
import fs from "fs-extra";
import { isPackageManifest } from "../core/testFiles";
import { GitRunner } from "./workingTree";

/** Where the project lies in its repository, and what the repository held at a commit. Paths are relative to the repository. */
export interface ProjectAtCommit {
  prefix: string;
  repositoryFiles: string[];
  /** Folders that may hold installed packages. */
  packageFolders: string[];
}

/** `git` must run at `topLevel`. */
export async function projectAtCommit(git: GitRunner, topLevel: string, root: string, commit: string): Promise<ProjectAtCommit> {
  const relative = path.relative(await fs.realpath.native(topLevel), await fs.realpath.native(root)).split(path.sep).join("/");
  const repositoryFiles = (await git(["ls-tree", "-r", "-z", "--name-only", commit])).split("\0").filter(Boolean);
  return {
    prefix: relative ? `${relative}/` : "",
    repositoryFiles,
    packageFolders: repositoryFiles.filter(isPackageManifest).map((file) => path.posix.dirname(file))
  };
}

/** A run of changed lines. Line numbers count from 1; `newStart` is the line before a pure deletion. */
export interface LineChange {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/** What differs between `base` and the file on disk. */
export async function lineChanges(git: GitRunner, base: string, repositoryPath: string): Promise<LineChange[]> {
  const diff = await git([
    "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--text", "-U0", base, "--", repositoryPath
  ]);
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(([, oldStart, oldCount, newStart, newCount]) => ({
    oldStart: Number(oldStart), oldCount: Number(oldCount ?? 1), newStart: Number(newStart), newCount: Number(newCount ?? 1)
  }));
}

/** Line numbers in the present file that differ from `base`. A file that did not exist there is new as a whole. */
export async function changedLines(git: GitRunner, base: string, repositoryPath: string, source: string, existed: boolean): Promise<Set<number>> {
  if (!existed) {
    return new Set(source.split("\n").map((_, index) => index + 1));
  }
  return new Set((await lineChanges(git, base, repositoryPath)).flatMap(({ newStart, newCount }) =>
    Array.from({ length: newCount }, (_, index) => newStart + index)));
}
