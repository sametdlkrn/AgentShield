import path from "node:path";
import fs from "../utils/files";
import { userGit } from "../git/workingTree";

/** More paths than this could make the command line longer than Windows allows. */
const MOST_PATHS = 200;
const WORD = /[A-Za-z_$][\w$]{2,}/g;

/** The part of a file name that a test shares with the code it is for: "price" for price.ts, price.test.ts and test_price.py. */
function subject(file: string): string {
  const own = path.posix.basename(file).replace(/\.[^.]+$/, "").replace(/^test_|[._-](test|tests|spec|e2e|cy)$/gi, "");
  const name = /^(index|__init__|mod)$/.test(own) ? path.posix.basename(path.posix.dirname(file)) : own;
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function sameSubject(one: string, other: string): number {
  if (one === other) return 1;
  return Math.min(one.length, other.length) > 3 && (one.includes(other) || other.includes(one)) ? 0.5 : 0;
}

/**
 * The names in the changed lines, and how much each one counts. Git also names the function around a change, but often
 * takes the one before it, so that counts for half. A file that git does not know yet counts as a whole.
 */
async function changedWords(root: string, files: string[], base: string | null): Promise<Map<string, number>> {
  const looked = files.slice(0, MOST_PATHS);
  const git = userGit(root);
  const diff = await git(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", base ?? "HEAD", "--", ...looked]).catch(() => "");
  const lines = diff.split(/\r?\n/);
  const around = lines.filter((line) => line.startsWith("@@")).map((line) => line.replace(/^@@.*?@@/, ""));
  const changed = lines.filter((line) => /^[+-](?!\+\+ |-- )/.test(line)).map((line) => line.slice(1));
  const known = new Set((await git(["ls-files", "-z"])).split("\0"));
  const added = await Promise.all(looked.filter((file) => !known.has(file)).map((file) => fs.readFile(path.join(root, file), "utf8")));
  const words = (texts: string[], counts: number) => texts.flatMap((text) => text.match(WORD) ?? []).map((word) => [word, counts] as const);
  return new Map([...words(around, 0.5), ...words([...changed, ...added], 1)]);
}

/**
 * Says how likely each test is to be about the change: it has the name of a changed file, or it uses names from the
 * changed lines. A name that few tests use says more than one that all of them use. This decides only what runs first.
 */
export async function closeness(root: string, changed: string[], base: string | null, tests: ReadonlyMap<string, string>): Promise<Map<string, number>> {
  const words = await changedWords(root, changed, base);
  const used = new Map([...tests].map(([test, source]) => [test, [...new Set(source.match(WORD) ?? [])].filter((word) => words.has(word))]));
  const users = new Map<string, number>();
  for (const word of [...used.values()].flat()) users.set(word, (users.get(word) ?? 0) + 1);
  const shared = new Map([...used].map(([test, own]) => [test, own.reduce((sum, word) => sum + words.get(word)! * Math.log((tests.size + 1) / users.get(word)!), 0)]));
  const most = [...shared.values()].reduce((a, b) => Math.max(a, b), 0) || 1;
  const subjects = changed.map(subject);
  return new Map([...tests.keys()].map((test) => {
    const own = subject(test);
    return [test, subjects.reduce((best, item) => Math.max(best, sameSubject(item, own)), 0) + shared.get(test)! / most];
  }));
}
