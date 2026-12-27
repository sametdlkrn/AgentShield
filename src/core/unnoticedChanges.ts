import path from "node:path";
import fs from "../utils/files";
import { LineChange, lineChanges, projectAtCommit } from "../git/lineChanges";
import { withHonestGit } from "../git/workingTree";
import { evidenceStatus, runWithin, withFreshPython } from "./claims";
import { copyCommit, replaceInCopy } from "./originalTests";
import { RelatedTests } from "./relatedTests";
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
  /** Changes that could not be tried. */
  untried: number;
  untriedFiles: string[];
  /** Why nothing could be tried, when it was not only the time. */
  reason?: string;
  /** How long trying all of them would take, when that can be told. */
  minutesNeeded?: number;
}

export const DEFAULT_MINUTES = 10;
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
  /** Null when the file did not exist. */
  content: string | null;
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
 * normal for a pure refactoring, but only the user can say that it is one. It works for every language.
 */
export async function findUnnoticedChanges(root: string, task: AgentTask, options: {
  changedPaths: string[] | undefined;
  isUnchecked: (file: string) => boolean;
  /** Already known to be untested, so trying them would only repeat it. */
  untested: UntestedPlace[];
  /** New files are tried as a whole, unless their lines were measured. */
  isMeasured: (file: string) => boolean;
  minutes: number;
}): Promise<UnnoticedChanges> {
  const nothing: UnnoticedChanges = { changes: [], tried: 0, untried: 0, untriedFiles: [] };
  const base = task.baseCommit;
  const files = (options.changedPaths ?? []).filter((file) => CODE_FILE.test(file) && !isTestRelated(file) && !options.isUnchecked(file)).sort();
  if (!base || !files.length) {
    return nothing;
  }
  const commands = task.acceptanceCommands;
  // Known before any run, so that every change that stays open is counted.
  let trials: Trial[] = [];
  const untriedFrom = (index: number, reason?: string, minutesNeeded?: number) => ({
    untried: trials.length - index,
    untriedFiles: [...new Set(trials.slice(index).map((trial) => trial.file))].sort(),
    ...(reason ? { reason } : {}),
    ...(minutesNeeded === undefined ? {} : { minutesNeeded })
  });
  const untriedAll = (reason: string) => ({ ...nothing, ...untriedFrom(0, reason) });

  try {
    return await withHonestGit(root, async (git, _ordinary, topLevel) => {
      const { prefix, repositoryFiles, packageFolders } = await projectAtCommit(git, topLevel, root, base);
      const existing = new Set(repositoryFiles);
      const groups: Trial[][] = [];
      for (const file of files) {
        const repositoryPath = path.posix.normalize(`${prefix}${file}`);
        const after = await fs.readFile(path.join(root, file), "utf8").catch(() => undefined);
        // A deleted file is not tried: with it back in place, nothing has to use it.
        if (after === undefined) continue;
        if (!existing.has(repositoryPath)) {
          // Going back to the old state means that the file is gone.
          if (!options.isMeasured(file) && linesOf(after).some((line) => !COMMENT.test(line))) {
            groups.push([{ file, startLine: 1, endLine: after.replace(/\n$/, "").split("\n").length, before: "(no file)", after: "(new file)", content: null }]);
          }
          continue;
        }
        const before = await git(["cat-file", "blob", `${base}:${repositoryPath}`]);
        // The copy gets the line ends of the present file, which on Windows can differ from what git stores.
        const oldText = /\r\n/.test(after) ? before.replace(/\r?\n/g, "\r\n") : before;
        const known = options.untested.filter((place) => place.file === file && place.wholeLine);
        groups.push(trialsFor(file, oldText, after, await lineChanges(git, base, repositoryPath))
          .filter((trial) => !known.some((place) => place.startLine <= trial.startLine && trial.endLine <= place.endLine)));
      }
      trials = takeTurns(groups);
      if (!trials.length) {
        return nothing;
      }
      if (!commands.length || !commands.every((command) => evidenceStatus(task.evidence?.find((item) => item.command === command)) === "verified")) {
        return untriedAll("Not every one of your commands passes.");
      }
      if (commands.some((command) => command.replace(/\\/g, "/").includes(root.replace(/\\/g, "/")))) {
        return untriedAll("A command contains the full path of the project, so it cannot run on a copy.");
      }
      if (options.minutes <= 0) {
        return untriedAll("--try-minutes is 0.");
      }

      const copy = await copyCommit(git, topLevel, prefix, base, options.changedPaths!, packageFolders);
      try {
        return await withFreshPython(process.env, async (env): Promise<UnnoticedChanges> => {
          const end = Date.now() + options.minutes * 60_000;
          const changes: UnnoticedChange[] = [];
          process.stderr.write(`AgentShield: Putting back the old code, one change at a time, to see whether a test notices. This stops after ${options.minutes} minute(s).\n`);
          // Shows that the commands pass here at all, and how long they take.
          const started = Date.now();
          const times = new Map<string, number>();
          for (const command of commands) {
            const begin = Date.now();
            const left = end - Date.now();
            if (left <= 0 || await runWithin(copy.root, command, env, left) !== 0) {
              return untriedAll(Date.now() >= end
                ? `One run of your commands takes longer than ${options.minutes} minute(s). Allow more with --try-minutes.`
                : `"${command}" did not pass in the temporary copy.`);
            }
            times.set(command, Date.now() - begin);
          }
          const oneRun = Date.now() - started;
          const patience = Math.max(10_000, 5 * oneRun);
          const related = await RelatedTests.create(root, options.changedPaths!, base, times);
          let tried = 0;
          let writes = 0;
          // Python and other tools tell versions apart by size and by the second, so each version gets a second of its own.
          const put = async (file: string, content: string | Buffer | null) => replaceInCopy(copy, file, async (target) => {
            if (content === null) {
              await fs.rm(target, { force: true });
              return;
            }
            await fs.writeFile(target, content);
            const time = Date.now() / 1000 + 2 * (writes += 1);
            await fs.utimes(target, time, time);
          });
          const run = (command: string, limit = patience) => runWithin(copy.root, command, env, Math.max(1, Math.min(limit, end - Date.now())));
          /** Whether a command fails with the old code. The answer counts only while there is time left. */
          const isNoticed = async (file: string, content: string | null, original: Buffer): Promise<boolean> => {
            await put(file, content);
            for (const [index, command] of commands.entries()) {
              if (Date.now() >= end) return false;
              const first = await related.runFor(command, file);
              const result = first ? await run(first.command, first.limit) : 0;
              // Too slow to be of use, or stuck. The whole command finds out which.
              if (first && result === null) related.shorten(command, file, first);
              if (first && result) {
                if (first.passes) return true;
                // On their own these tests may fail for another reason, so they have to pass on the present code.
                await put(file, original);
                // They may use what an earlier command built, and that still comes from the old code.
                for (const earlier of commands.slice(0, index)) await run(earlier);
                first.passes = await run(first.command) === 0;
                if (first.passes) return true;
                related.leaveOut(command, file);
                return isNoticed(file, content, original);
              }
              // Code that no longer ends by itself was noticed too.
              if (Date.now() < end && await run(command) !== 0) return true;
            }
            return false;
          };
          for (const { content, ...change } of trials) {
            const original = await fs.readFile(path.join(copy.root, change.file));
            const noticed = await isNoticed(change.file, content, original);
            await put(change.file, original);
            if (Date.now() >= end) break;
            tried += 1;
            if (!noticed) changes.push(change);
          }
          const sorted = changes.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine);
          // A run that finds nothing takes the longest, so this is enough on the same computer.
          return { changes: sorted, tried, ...untriedFrom(tried, undefined, tried < trials.length ? Math.ceil((trials.length + 1) * oneRun * (related.inUse ? 1.6 : 1.2) / 60_000) + 1 : undefined) };
        });
      } finally {
        await copy.remove();
      }
    });
  } catch (error) {
    const message = `It could not be tried: ${error instanceof Error ? error.message : String(error)}`;
    // Without a list of the changes, each file stands for one.
    return trials.length ? untriedAll(message) : { ...nothing, untried: files.length, untriedFiles: files, reason: message };
  }
}

const LISTED = 15;
export const lineRange = ({ startLine, endLine }: UnnoticedChange) => (startLine === endLine ? String(startLine) : `${startLine}-${endLine}`);

export function unnoticedRows({ changes }: UnnoticedChanges): string[][] {
  return [
    ...changes.slice(0, LISTED).map((change) => [change.file, lineRange(change), change.before || "(nothing)", change.after || "(removed)"]),
    ...(changes.length > LISTED ? [["...", "", "", `${changes.length - LISTED} more`]] : [])
  ];
}
