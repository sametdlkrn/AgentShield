import { GitRunner } from "./workingTree";

export interface HistoryCommit {
  commit: string;
  parents: string[];
  subject: string;
  /** Files it changed compared with its first parent, from the top of the repository. */
  files: string[];
}

// User settings that would add lines to the output or leave some out.
const LOG = ["-c", "log.showSignature=false", "-c", "log.follow=false", "-c", "log.showRoot=true", "--literal-pathspecs", "log", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--no-color"];

/** Commits of a branch itself, newest first. What a merge brought in counts as one step. */
export async function listMainline(git: GitRunner, ref: string): Promise<string[]> {
  return (await git(["rev-list", "--first-parent", ref])).split("\n").filter(Boolean);
}

/** The commits between `after` and `ref`, newest first. */
export async function readHistory(git: GitRunner, after: string, ref: string): Promise<HistoryCommit[]> {
  const output = await git([...LOG, "--name-only", "-z", "--format=%x01%H%x02%P%x02%s%x02", `${after}..${ref}`]);
  return output.split(/\x01(?=[0-9a-f]{40,64}\x02)/).slice(1).map((entry) => {
    const [commit, parents, subject, ...files] = entry.split("\x02");
    return {
      commit,
      parents: parents.split(" ").filter(Boolean),
      subject,
      files: files.join("\x02").split("\0").map((file) => file.replace(/^\n/, "")).filter(Boolean)
    };
  });
}

/** For each commit that changed `file`, newest first, the added lines that `pattern` matches and the removed line does not repeat. */
export async function findAddedLines(git: GitRunner, ref: string, file: string, pattern: RegExp): Promise<{ commit: string; added: string[] }[]> {
  const output = await git([...LOG, "-p", "-U0", "--text", "--no-ext-diff", "--no-textconv", "--format=%x01%H", ref, "--", file]);
  const found: { commit: string; added: string[]; removed: Set<string> }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const current = found[found.length - 1];
    if (line.startsWith("\x01")) {
      found.push({ commit: line.slice(1), added: [], removed: new Set() });
    } else if (/^[+-]/.test(line) && pattern.test(line.slice(1))) {
      if (line[0] === "+") current.added.push(line.slice(1));
      else current.removed.add(line.slice(1));
    }
  }
  return found.map(({ commit, added, removed }) => ({ commit, added: added.filter((line) => !removed.has(line)) }));
}
