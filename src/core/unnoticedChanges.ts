import path from "node:path";
import fs from "fs-extra";
import { LineChange, lineChanges, projectAtCommit } from "../git/lineChanges";
import { withHonestGit } from "../git/workingTree";
import { evidenceStatus, runWithin, withFreshPython } from "./claims";
import { copyCommit, replaceInCopy } from "./originalTests";
import { CODE_FILE, isTestRelated } from "./testFiles";
import { AgentTask } from "./types";
import type { UntestedPlace } from "./untestedLines";

export interface UnnoticedChange {
  file: string;
  /** Lines in the present file. For a pure deletion both are the line before it. */
  startLine: number;
  endLine: number;
  before: string;
  after: string;
}

export interface UnnoticedChanges {
  /** Changes for which the old code was put back and no command failed. */
  changes: UnnoticedChange[];
  tried: number;
  /** Changes left out because the time was up. */
  untried: number;
  /** Set when nothing could be tried. */
  reason?: string;
}

export const DEFAULT_MINUTES = 3;
/** Changes this close together belong to one edit. Put back alone, a part of it would often not even run. */
const SAME_EDIT = 3;
const COMMENT = /^\s*($|\/\/|\/\*|\*|#(?!!)|<!--|--\s|[{}()[\];,]+\s*$)/;

/** Git names a side without lines by the line before it. */
const side = (first: number, count: number): [number, number] => [count ? first : first - 1, count];

function joinNearby(changes: LineChange[]): LineChange[] {
  const joined: LineChange[] = [];
  for (const change of changes) {
    const last = joined.at(-1);
    // For a side without lines git names the line before, so this is the first line of the edit on that side.
    const first = change.newCount ? change.newStart : change.newStart + 1;
    const lastEnd = last && (last.newCount ? last.newStart + last.newCount : last.newStart + 1);
    if (last && lastEnd !== undefined && first - lastEnd < SAME_EDIT) {
      const oldFirst = last.oldCount ? last.oldStart : last.oldStart + 1;
      const newFirst = last.newCount ? last.newStart : last.newStart + 1;
      const oldEnd = change.oldCount ? change.oldStart + change.oldCount : change.oldStart + 1;
      const newEnd = change.newCount ? change.newStart + change.newCount : change.newStart + 1;
      const [oldStart, oldCount] = side(oldFirst, oldEnd - oldFirst);
      const [newStart, newCount] = side(newFirst, newEnd - newFirst);
      joined[joined.length - 1] = { oldStart, oldCount, newStart, newCount };
    } else {
      joined.push(change);
    }
  }
  return joined;
}

const linesOf = (source: string): string[] => source.split(/(?<=\n)/);
const from = (start: number, count: number) => (count ? start - 1 : start);

interface Trial extends UnnoticedChange {
  content: string;
}

/** One version of the file for each edit, with only that edit taken back. */
export function trialsFor(file: string, before: string, after: string, changes: LineChange[]): Trial[] {
  const [old, now] = [linesOf(before), linesOf(after)];
  return joinNearby(changes).flatMap((change): Trial[] => {
    const oldLines = old.slice(from(change.oldStart, change.oldCount), from(change.oldStart, change.oldCount) + change.oldCount);
    const at = from(change.newStart, change.newCount);
    const newLines = now.slice(at, at + change.newCount);
    // Indentation means nothing in most languages, but it does in Python.
    const code = (lines: string[]) => lines.filter((line) => !COMMENT.test(line)).map((line) => (file.endsWith(".py") ? line.trimEnd() : line.trim())).join("\n");
    if (code(oldLines) === code(newLines)) {
      return [];
    }
    return [{
      file,
      startLine: change.newStart,
      endLine: change.newStart + Math.max(change.newCount, 1) - 1,
      before: summary(oldLines, newLines),
      after: summary(newLines, oldLines),
      content: [...now.slice(0, at), ...oldLines, ...now.slice(at + change.newCount)].join("")
    }];
  });
}

const WIDTH = 80;

/** The first line that the other version does not have, shortened to what differs when it is long. */
function summary(lines: string[], other: string[]): string {
  const clean = (line: string) => line.replace(/\s+/g, " ").trim();
  const known = new Set(other.map(clean));
  const differs = (line: string) => !COMMENT.test(line) && !known.has(clean(line));
  const text = clean(lines.find(differs) ?? "");
  if (text.length <= WIDTH) {
    return text;
  }
  // In a long line only the words that differ matter.
  const mine = new Set(lines.map(clean));
  const opposite = new Set(clean(other.find((line) => !COMMENT.test(line) && !mine.has(clean(line))) ?? "").split(" "));
  const words = text.split(" ").map((word) => (opposite.has(word) ? "..." : word)).filter((word, index, all) => word !== "..." || all[index - 1] !== "...").join(" ");
  const short = words === "..." ? text : words;
  return short.length > 2 * WIDTH ? `${short.slice(0, 2 * WIDTH - 3)}...` : short;
}

/** Takes one change from each file in turn, so that a short time limit does not leave whole files out. */
function takeTurns<T>(groups: T[][]): T[] {
  return Array.from({ length: Math.max(0, ...groups.map((group) => group.length)) }, (_, index) => groups.flatMap((group) => group.slice(index, index + 1))).flat();
}

/**
 * Puts the old code back, one change at a time, in a temporary copy, and runs the commands. When all of them still
 * pass, no test can tell the old behavior from the new one, so nobody checked that the change is right. That is
 * normal for a pure refactoring. It works for every language and never affects the verdict.
 */
export async function findUnnoticedChanges(root: string, task: AgentTask, options: {
  changedPaths: string[] | undefined;
  isUnchecked: (file: string) => boolean;
  /** Already known to be untested, so trying them would only repeat it. */
  untested: UntestedPlace[];
  minutes: number;
}): Promise<UnnoticedChanges> {
  const nothing = (reason?: string): UnnoticedChanges => ({ changes: [], tried: 0, untried: 0, ...(reason ? { reason } : {}) });
  const base = task.baseCommit;
  const files = (options.changedPaths ?? []).filter((file) => CODE_FILE.test(file) && !isTestRelated(file) && !options.isUnchecked(file)).sort();
  if (!base || !files.length) {
    return nothing();
  }
  const commands = task.acceptanceCommands;
  if (!commands.length || !commands.every((command) => evidenceStatus(task.evidence?.find((item) => item.command === command)) === "verified")) {
    return nothing("Not tried, because not every acceptance command passes.");
  }
  if (commands.some((command) => command.replace(/\\/g, "/").includes(root.replace(/\\/g, "/")))) {
    return nothing("Not tried, because a command contains the full path of the project and cannot run on a copy.");
  }
  if (options.minutes <= 0) {
    return nothing("Not tried, because --try-minutes is 0.");
  }

  try {
    return await withHonestGit(root, async (git, _ordinary, topLevel) => {
      const { prefix, repositoryFiles, packageFolders } = await projectAtCommit(git, topLevel, root, base);
      const existing = new Set(repositoryFiles);
      const groups: Trial[][] = [];
      for (const file of files) {
        const repositoryPath = path.posix.normalize(`${prefix}${file}`);
        const after = await fs.readFile(path.join(root, file), "utf8").catch(() => undefined);
        // A new or deleted file has no old version to go back to. Its lines are measured elsewhere.
        if (after === undefined || !existing.has(repositoryPath)) continue;
        const before = await git(["cat-file", "blob", `${base}:${repositoryPath}`]);
        // The copy gets the line ends of the present file, which on Windows can differ from what git stores.
        const oldText = /\r\n/.test(after) ? before.replace(/\r?\n/g, "\r\n") : before;
        const known = options.untested.filter((place) => place.file === file && place.wholeLine);
        groups.push(trialsFor(file, oldText, after, await lineChanges(git, base, repositoryPath))
          .filter((trial) => !known.some((place) => place.startLine <= trial.startLine && trial.endLine <= place.endLine)));
      }
      const trials = takeTurns(groups);
      if (!trials.length) {
        return nothing();
      }

      const copy = await copyCommit(git, topLevel, prefix, base, options.changedPaths!, packageFolders);
      try {
        return await withFreshPython(process.env, async (env): Promise<UnnoticedChanges> => {
          const end = Date.now() + options.minutes * 60_000;
          const changes: UnnoticedChange[] = [];
          process.stderr.write(`AgentShield: Putting back the old code, one change at a time, to see whether a test notices. This stops after ${options.minutes} minute(s).\n`);
          // Shows that the commands pass here at all, and how long they take.
          const started = Date.now();
          for (const command of commands) {
            const left = end - Date.now();
            if (left <= 0 || await runWithin(copy.root, command, env, left) !== 0) {
              return nothing(Date.now() >= end
                ? `Not tried, because one run of the commands takes longer than ${options.minutes} minute(s). Allow more with --try-minutes.`
                : `Not tried, because "${command}" did not pass in the temporary copy.`);
            }
          }
          const patience = Math.max(10_000, 5 * (Date.now() - started));
          let tried = 0;
          let writes = 0;
          // Python and other tools tell versions apart by size and by the second, so each version gets a second of its own.
          const put = async (file: string, content: string | Buffer) => replaceInCopy(copy, file, async (target) => {
            await fs.writeFile(target, content);
            const time = Date.now() / 1000 + 2 * (writes += 1);
            await fs.utimes(target, time, time);
          });
          for (const { content, ...change } of trials) {
            const original = await fs.readFile(path.join(copy.root, change.file));
            await put(change.file, content);
            let noticed = false;
            for (const command of commands) {
              // Code that no longer ends by itself was noticed too.
              const limit = Math.min(patience, end - Date.now());
              if (limit <= 0) break;
              noticed = await runWithin(copy.root, command, env, limit) !== 0;
              if (noticed) break;
            }
            await put(change.file, original);
            if (Date.now() >= end) break;
            tried += 1;
            if (!noticed) changes.push(change);
          }
          return { changes: changes.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine), tried, untried: trials.length - tried };
        });
      } finally {
        await copy.remove();
      }
    });
  } catch (error) {
    return nothing(`Not tried: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const LISTED = 15;
const lineRange = ({ startLine, endLine }: UnnoticedChange) => (startLine === endLine ? String(startLine) : `${startLine}-${endLine}`);

export function unnoticedRows({ changes }: UnnoticedChanges): string[][] {
  return [
    ...changes.slice(0, LISTED).map((change) => [change.file, lineRange(change), change.before || "(nothing)", change.after || "(removed)"]),
    ...(changes.length > LISTED ? [["...", "", "", `${changes.length - LISTED} more`]] : [])
  ];
}

export function unnoticedDecisions({ changes }: UnnoticedChanges): string[] {
  return changes.length
    ? [`No test notices ${changes.length} of the changes: ${changes.slice(0, 5).map((change) => `${change.file} (line ${lineRange(change)})`).join("; ")}${changes.length > 5 ? "; ..." : ""}. `
      + "With the old code put back there, every command still passes. If the change was only meant to tidy up the code, that is expected. Otherwise check these lines yourself, or ask for a test."]
    : [];
}
