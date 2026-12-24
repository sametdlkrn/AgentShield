import path from "node:path";
import fs from "../utils/files";
import { simpleGit } from "simple-git";
import { TASKS_FILE } from "./ownFiles";
import { END, START } from "./tasks";

interface TaskFile {
  before: string;
  /** Record text by task id. */
  records: Map<string, string>;
  after: string;
}

function split(content: string): TaskFile {
  const text = content.replace(/\r\n/g, "\n");
  const start = text.indexOf(START);
  const end = text.lastIndexOf(END);
  if (start === -1 || end < start) {
    throw new Error(`${TASKS_FILE} has no AgentShield task section on one of the branches. Merge it by hand.`);
  }
  const records = new Map<string, string>();
  for (const block of text.slice(start + START.length, end).split(/^(?=### )/m).filter((item) => item.startsWith("### "))) {
    const id = block.slice(4, block.indexOf("\n")).trim();
    if (records.has(id)) {
      throw new Error(`${TASKS_FILE} holds two records with the id ${id}. Merge it by hand.`);
    }
    records.set(id, `${block.trimEnd()}\n`);
  }
  return { before: text.slice(0, start), records, after: text.slice(end + END.length) };
}

/**
 * Joins the task records of two branches. Git merges this file line by line, which conflicts whenever both branches
 * added a task and can mix two records. Records are kept whole here, and their text is not changed.
 */
export function mergeTaskFiles(base: string | null, ours: string, theirs: string): string {
  const original = base === null ? new Map<string, string>() : split(base).records;
  const mine = split(ours);
  const other = split(theirs).records;
  const merged = [...new Set([...original.keys(), ...mine.records.keys(), ...other.keys()])].flatMap((id) => {
    const [before, a, b] = [original.get(id), mine.records.get(id), other.get(id)];
    if (a === b || b === before) return a ?? [];
    if (a === before) return b ?? [];
    throw new Error(`The two branches hold different versions of the record ${id}. Merge ${TASKS_FILE} by hand.`);
  });
  return `${mine.before}${START}\n${merged.join("\n")}\n${END}${mine.after}`;
}

/** Settles a merge conflict in AGENT_TASKS.md and stages the file. */
export async function resolveTaskConflict(root: string): Promise<void> {
  const git = simpleGit(root);
  const entries = (await git.raw(["ls-files", "-u", "-z", "--", TASKS_FILE])).split("\0").filter(Boolean);
  const blobs = new Map(entries.map((entry) => {
    const [, blob, stage] = entry.split("\t")[0].split(" ");
    return [stage, blob] as const;
  }));
  if (!blobs.size) {
    throw new Error(`${TASKS_FILE} has no merge conflict.`);
  }
  const read = async (stage: string) => {
    const blob = blobs.get(stage);
    return blob === undefined ? null : git.raw(["cat-file", "blob", blob]);
  };
  const [base, ours, theirs] = [await read("1"), await read("2"), await read("3")];
  if (ours === null || theirs === null) {
    throw new Error(`One branch deleted ${TASKS_FILE}. Restore it, because it holds the approved tasks.`);
  }
  await fs.writeFile(path.join(root, TASKS_FILE), mergeTaskFiles(base, ours, theirs), "utf8");
  await git.raw(["add", "--", TASKS_FILE]);
}
