import { getGitChanges } from "../git/gitClient";
import { isUnchecked } from "./content";
import { withIgnoredFiles } from "./ignoredFiles";
import { AgentShieldConfig, AgentTask } from "./types";

export const NOTHING_CHANGED = "No file changed since this task started, so there is no work to finish. "
  + "AgentShield's own files and files in ignorePaths do not count.";

/** True only when git shows that the task has no change. When that cannot be told, the answer is no. */
export async function hasNoChange(root: string, config: AgentShieldConfig, task: AgentTask): Promise<boolean> {
  if (!task.baseCommit) {
    return false;
  }
  const changes = await getGitChanges(root, task.baseCommit, undefined, { withText: false });
  if (!changes.isGitRepo || changes.gitError) {
    return false;
  }
  const files = await withIgnoredFiles(root, config, [task], changes.changedFiles).catch(() => undefined);
  return files !== undefined && files.every((file) => isUnchecked(file, config));
}
