import path from "node:path";
import fs from "fs-extra";
import { withHonestGit } from "../git/workingTree";
import { runAcceptanceCommands } from "./claims";
import { copyCommit } from "./originalTests";
import { isPackageManifest } from "./testFiles";
import { AgentTask, CommandEvidence } from "./types";

/** Runs the acceptance commands on the code the task starts from, in a temporary copy, so that the project stays clean. */
export async function runOnStartingCode(root: string, task: AgentTask): Promise<CommandEvidence[]> {
  const base = task.baseCommit;
  if (!base) {
    throw new Error("The task record holds no starting commit.");
  }
  return withHonestGit(root, async (git, _ordinary, topLevel) => {
    const relative = path.relative(await fs.realpath.native(topLevel), await fs.realpath.native(root)).split(path.sep).join("/");
    const files = (await git(["ls-tree", "-r", "-z", "--name-only", base])).split("\0").filter(Boolean);
    const packageFolders = files.filter(isPackageManifest).map((file) => path.posix.dirname(file));
    const copy = await copyCommit(git, topLevel, relative ? `${relative}/` : "", base, [], packageFolders);
    try {
      return await runAcceptanceCommands(copy.root, task.acceptanceCommands, "ignore");
    } finally {
      await copy.remove();
    }
  });
}
