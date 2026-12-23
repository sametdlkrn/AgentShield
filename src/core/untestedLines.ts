import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { GitRunner, withHonestGit } from "../git/workingTree";
import { evidenceStatus, runAcceptanceCommands } from "./claims";
import { copyCommit, replaceInCopy } from "./originalTests";
import { probeFile, ProbedFile, UnrunPlace } from "./probes";
import { isPackageManifest, isTestFile, isTestRelated } from "./testFiles";
import type { AgentTask } from "./types";

export interface UntestedPlace extends UnrunPlace {
  file: string;
}

export interface UntestedLines {
  /** False when nobody can say which changed lines ran. `notes` then holds the reason. */
  measured: boolean;
  places: UntestedPlace[];
  /** Changed code files that were left out, with the reason. */
  unmeasured: { file: string; reason: string }[];
  notes: string[];
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const DECLARATIONS = /\.d\.([\w-]+\.)?[cm]?ts$/i;
const OTHER_CODE = /\.(py|go|rs|rb|php|java|kt|kts|scala|groovy|cs|fs|vb|swift|dart|exs?|c|cc|cpp|h|hpp|m|mm|lua|sh|ps1|sql|vue|svelte|astro)$/i;

const unmeasured = (note: string): UntestedLines => ({ measured: false, places: [], unmeasured: [], notes: [note] });

/** Loaded into every Node process the commands start. Test runners hand `process` on to code in a sandbox of its own. */
const listener = (record: string) =>
  `const { appendFileSync } = require("node:fs");\nprocess.__agentshieldRan = (place) => appendFileSync(${JSON.stringify(record)}, place + "\\n");\n`;

/** What a call in the copy does. It must never disturb the code around it, so every problem is swallowed. */
const report = (record: string, place: string) =>
  `try{if(process.__agentshieldRan)process.__agentshieldRan(${place});`
  + `else process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(record)},${place}+"\\n")}catch(e){}`;

/** Line numbers in the present file that differ from the starting commit. */
async function changedLines(git: GitRunner, base: string, repositoryPath: string, source: string, existed: boolean): Promise<Set<number>> {
  if (!existed) {
    return new Set(source.split("\n").map((_, index) => index + 1));
  }
  const diff = await git(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--text", "-U0", base, "--", repositoryPath]);
  return new Set([...diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].flatMap(([, start, count]) =>
    Array.from({ length: Number(count ?? 1) }, (_, index) => Number(start) + index)));
}

/**
 * Finds changed lines that no acceptance command ran. The commands run once more in a temporary copy of the present
 * code, in which every changed place reports that it was reached. A line that ran may still be tested badly, so this
 * only ever points at gaps and never proves anything.
 */
export async function findUntestedLines(root: string, task: AgentTask, options: {
  /** Files that differ from the starting commit, relative to the project. Undefined when they could not be measured. */
  changedPaths: string[] | undefined;
  /** Files outside the checks. */
  isUnchecked: (file: string) => boolean;
  run: boolean;
}): Promise<UntestedLines> {
  const { changedPaths } = options;
  if (!task.baseCommit || !changedPaths) {
    return unmeasured("Not measured, because the change itself could not be measured.");
  }
  const present: string[] = [];
  for (const file of [...changedPaths].sort()) {
    const isCode = (SCRIPT.test(file) && !DECLARATIONS.test(file)) || OTHER_CODE.test(file);
    if (isCode && !isTestRelated(file) && !options.isUnchecked(file)
      && (await fs.lstat(path.join(root, file)).catch(() => undefined))?.isFile()) {
      present.push(file);
    }
  }
  const scripts = present.filter((file) => SCRIPT.test(file));
  const skipped = present.filter((file) => !SCRIPT.test(file)).map((file) => ({ file, reason: "Only JavaScript and TypeScript can be measured" }));
  if (!scripts.length) {
    return { measured: !skipped.length, places: [], unmeasured: skipped, notes: skipped.length ? [] : ["No program code changed."] };
  }
  if (!options.run) {
    return { ...unmeasured("Not measured. The lines are measured only with --approved."), unmeasured: skipped };
  }
  const commands = task.acceptanceCommands;
  const passing = commands.filter((command) => evidenceStatus(task.evidence?.find((item) => item.command === command)) === "verified");
  if (!passing.length) {
    return { ...unmeasured("Not measured, because no acceptance command passes."), unmeasured: skipped };
  }
  if (commands.some((command) => command.replace(/\\/g, "/").includes(root.replace(/\\/g, "/")))) {
    return { ...unmeasured("Not measured, because a command contains the full path of the project and cannot run on a copy."), unmeasured: skipped };
  }

  const base = task.baseCommit;
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-lines-"));
  try {
    return await withHonestGit(root, async (git, _ordinary, topLevel) => {
      const relative = path.relative(await fs.realpath.native(topLevel), await fs.realpath.native(root)).split(path.sep).join("/");
      const prefix = relative ? `${relative}/` : "";
      const repositoryFiles = (await git(["ls-tree", "-r", "-z", "--name-only", base])).split("\0").filter(Boolean);
      const baseFiles = new Set(repositoryFiles);
      const record = path.join(scratch, "ran.txt").split(path.sep).join("/");
      const hook = path.join(scratch, "listener.cjs").split(path.sep).join("/");
      await fs.writeFile(record, "");
      await fs.writeFile(hook, listener(record));

      const probed: { file: string; index: number; probes: ProbedFile }[] = [];
      for (const [index, file] of scripts.entries()) {
        const source = await fs.readFile(path.join(root, file), "utf8");
        const repositoryPath = path.posix.normalize(`${prefix}${file}`);
        const lines = await changedLines(git, base, repositoryPath, source, baseFiles.has(repositoryPath));
        try {
          const name = `__agentshieldRan${index}`;
          const once = `var s=${name}.seen||(${name}.seen={});if(s[n])return;s[n]=1;`;
          const probes = probeFile(file, source, lines, name, `${once}${report(record, `"${index}:"+n`)}`);
          if (probes) probed.push({ file, index, probes });
        } catch {
          skipped.push({ file, reason: "AgentShield could not read its syntax" });
        }
      }
      if (!probed.length) {
        return { measured: !skipped.length, places: [], unmeasured: skipped, notes: skipped.length ? [] : ["No changed line holds code that runs."] };
      }

      const packageFolders = repositoryFiles.filter(isPackageManifest).map((file) => path.posix.dirname(file));
      const copy = await copyCommit(git, topLevel, prefix, base, changedPaths, packageFolders);
      try {
        for (const { file, probes } of probed) {
          await replaceInCopy(copy, file, (target) => fs.writeFile(target, probes.code));
        }
        // Shows that code run by the tests can be seen at all. Without it, silence would look like untested lines.
        const projectFiles = repositoryFiles.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length));
        for (const file of new Set([...projectFiles, ...changedPaths])) {
          const target = path.join(copy.root, file);
          if (isTestFile(file) && SCRIPT.test(file) && (await fs.lstat(target).catch(() => undefined))?.isFile()) {
            await fs.appendFile(target, `\n// @ts-ignore\n;(function(){${report(record, "\"test\"")}})();\n`);
          }
        }

        process.stderr.write("AgentShield: Checking which changed lines the acceptance commands run.\n");
        const nodeOptions = [process.env.NODE_OPTIONS, `--require "${hook}"`].filter(Boolean).join(" ");
        const results = await runAcceptanceCommands(copy.root, commands, "stderr", undefined, { ...process.env, NODE_OPTIONS: nodeOptions });
        const seen = (await fs.readFile(record, "utf8")).split("\n").filter(Boolean);
        const failed = results.filter((item) => passing.includes(item.command) && evidenceStatus(item) !== "verified").map((item) => `"${item.command}"`);
        if (!seen.length) {
          return {
            ...unmeasured(failed.length
              ? `Not measured, because ${failed.join(", ")} did not pass in the temporary copy.`
              : "Not measured, because AgentShield could not see any test run. Tests in a browser or outside Node.js are not visible to it."),
            unmeasured: skipped
          };
        }
        const places = probed.flatMap(({ file, index, probes }) => {
          const hits = new Set(seen.filter((item) => item.startsWith(`${index}:`)).map((item) => Number(item.split(":")[1])));
          return probes.unrun(hits).map((place): UntestedPlace => ({ file, ...place }));
        });
        return {
          measured: true,
          places,
          unmeasured: skipped,
          notes: failed.length ? [`${failed.join(", ")} passed in the project but not in the temporary copy. Lines that only it runs may be listed here by mistake.`] : []
        };
      } finally {
        await copy.remove();
      }
    });
  } catch (error) {
    return { ...unmeasured(`Not measured: ${error instanceof Error ? error.message : String(error)}`), unmeasured: skipped };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const lineRange = ({ startLine, endLine, wholeLine }: UntestedPlace): string =>
  `${startLine === endLine ? startLine : `${startLine}-${endLine}`}${wholeLine ? "" : " (part)"}`;

const LISTED_PLACES = 20;

/** Rows for the report: file, lines, what did not run. */
export function untestedRows({ places }: UntestedLines): string[][] {
  return [
    ...places.slice(0, LISTED_PLACES).map((place) => [place.file, lineRange(place), place.detail]),
    ...(places.length > LISTED_PLACES ? [["...", "", `${places.length - LISTED_PLACES} more`]] : [])
  ];
}

/** Untested lines do not affect the verdict, so they are handed to the user as one point to look at. */
export function untestedDecisions({ places }: UntestedLines): string[] {
  if (!places.length) {
    return [];
  }
  const files = [...new Set(places.map((place) => place.file))];
  const listed = files.slice(0, 5).map((file) => `${file} (line ${places.filter((place) => place.file === file).slice(0, 5).map(lineRange).join(", ")}${places.filter((place) => place.file === file).length > 5 ? ", ..." : ""})`);
  return [`No test ran some of the changed code: ${listed.join("; ")}${files.length > 5 ? `; and ${files.length - 5} more file(s)` : ""}. Look at it yourself, or ask for a test.`];
}
