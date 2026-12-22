import { getContentDigest } from "../git/gitClient";
import { ownFiles } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { AgentShieldConfig, AgentTask, ChangedFile } from "./types";

/** Files the checks leave out: ignorePaths matches and files AgentShield writes itself. */
export function isUnchecked(file: Pick<ChangedFile, "path">, config: AgentShieldConfig): boolean {
  return ownFiles.includes(file.path) || matchesAnyPath(file.path, config.ignorePaths);
}

/** Digest of the project as it is now, without the unchecked files. Throws when git cannot read it. */
export function readContent(root: string, config: AgentShieldConfig, task: AgentTask): Promise<string> {
  return getContentDigest(root, task.baseCommit, (path) => isUnchecked({ path }, config));
}

/** For running commands: without a readable repository a result is still recorded, but not tied to a version. */
export function contentReader(root: string, config: AgentShieldConfig, task: AgentTask): () => Promise<string | undefined> {
  return () => readContent(root, config, task).catch(() => undefined);
}
