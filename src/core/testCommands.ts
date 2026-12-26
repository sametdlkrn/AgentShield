import path from "node:path";
import fs from "../utils/files";
import { isTestFile } from "./testFiles";

const RUNNER = /(^|[\s/\\"'])(pytest|py\.test|unittest|vitest|jest|mocha|ava|jasmine|playwright|cypress|tox|nox|rspec|phpunit)(?![\w-])|\s--test(?![\w-])|(^|[\s/\\"'])(go|cargo|dotnet|mvn|deno|bun|gradlew?|make)\s+test(?![\w-])/i;
const PACKAGE_SCRIPT = /^\s*(?:npm|pnpm|yarn)\s+(?:run\s+)?(\S+)/i;

/** Words of a command that may name a file, relative to the project. */
export function commandWords(command: string): string[] {
  return command.split(/[\s"'=]+/).map((word) => word.replace(/\\/g, "/").replace(/^\.\//, ""));
}

function startsTests(command: string): boolean {
  return RUNNER.test(command) || commandWords(command).some(isTestFile);
}

/** The script of package.json that a command such as "npm test" starts. */
export async function packageScript(root: string, command: string): Promise<string | undefined> {
  const name = PACKAGE_SCRIPT.exec(command)?.[1];
  if (!name) {
    return undefined;
  }
  const manifest = await fs.readJson(path.join(root, "package.json")).catch(() => undefined);
  const script = manifest?.scripts?.[name === "t" ? "test" : name];
  return typeof script === "string" ? script : undefined;
}

/**
 * True when the command is known to run test files, so it must fail when every test file fails. Other commands,
 * such as a build or a script of the project's own, may pass for good reasons.
 */
export async function runsTestFiles(root: string, command: string): Promise<boolean> {
  return startsTests(await packageScript(root, command) ?? command);
}

/** Test runners that take the names of the test files to run. `quiet` keeps a file that their settings leave out from being an error. */
const FILE_RUNNERS: { runner: RegExp; tests: RegExp; quiet?: string }[] = [
  { runner: /(^|[\s/\\"'])(vitest|jest)(?![\w-])/i, tests: /\.[cm]?[jt]sx?$/i, quiet: "--passWithNoTests" },
  { runner: /(^|[\s/\\"'])mocha(?![\w-])|(^|[\s/\\"'])node(\.exe)?"?\s(.*\s)?--test(?![\w-])/i, tests: /\.[cm]?[jt]sx?$/i },
  { runner: /(^|[\s/\\"'])(pytest|py\.test)(?![\w-])/i, tests: /\.py$/i }
];
/** Names come from the project and end up in a shell, so anything a shell could read in another way stays out. */
const PLAIN_NAME = /^[\w@+][\w@+./-]*$/;

export interface NarrowCommand {
  /** Whether the command can run this test file. */
  takes(file: string): boolean;
  /** The command for only these test files. */
  forFiles(files: string[]): string;
}

/** How to run single test files with the user's own command. Undefined when it is not certain that this works. */
export async function narrowCommand(root: string, command: string): Promise<NarrowCommand | undefined> {
  const script = await packageScript(root, command);
  // Added names reach only the last part of a script. A pipe or a redirect may lead them somewhere else.
  const last = (script ?? command).split("&&").at(-1)!;
  const known = FILE_RUNNERS.find(({ runner }) => runner.test(last));
  if (!known || /[|;<>&]/.test(last) || (script !== undefined && /[|;<>&]/.test(command))) {
    return undefined;
  }
  // A command that already names tests or folders would run those as well.
  // The name of the script is no path: "npm test" does not name a folder "test".
  for (const word of [...commandWords(last), ...(script === undefined ? [] : commandWords(command.replace(PACKAGE_SCRIPT, "")))]) {
    if (isTestFile(word) || (word && (await fs.stat(path.join(root, word)).catch(() => undefined))?.isDirectory())) return undefined;
  }
  // Only npm keeps options for itself unless they come after "--".
  const separator = script !== undefined && /^\s*npm\s/i.test(command) && !/\s--(\s|$)/.test(command) ? " --" : "";
  return {
    takes: (file) => known.tests.test(file) && PLAIN_NAME.test(file),
    forFiles: (files) => [`${command}${separator}`, ...(known.quiet ? [known.quiet] : []), ...files].join(" ")
  };
}

/** Options after which Vitest and Jest still only leave out tests when test files are named. */
const HARMLESS_FLAG = /^(--?(run|silent|ci|verbose|coverage|no-coverage|coverage\.enabled|passWithNoTests|runInBand|i|no-cache|globals|no-color|forceExit|detectOpenHandles|bail|b)(=\w+)?|--)$/;
const HARMLESS_VALUE = /^(--?(bail|b|project|config|c|reporter|reporters|pool|maxWorkers|w|environment|testTimeout))$/;

/**
 * True when named test files can only make the command run fewer tests. Vitest and Jest take names as a filter on what
 * they would run anyway, but next to another filter the names may add tests instead.
 */
export async function onlyRunsVitestOrJest(root: string, command: string): Promise<boolean> {
  const script = await packageScript(root, command);
  const words = (script ?? command).split("&&").at(-1)!.trim().split(/\s+/);
  const runner = words.findIndex((word) => /(^|[\\/])(vitest|jest)(\.[cm]?js|\.cmd)?$/i.test(word));
  if (runner < 0) return false;
  const rest = words.slice(runner + 1);
  // What follows "npm test" ends up behind the script.
  if (script !== undefined) rest.push(...command.replace(PACKAGE_SCRIPT, "").trim().split(/\s+/).filter(Boolean));
  for (let index = rest[0] === "run" ? 1 : 0; index < rest.length; index += 1) {
    const [name] = rest[index].split("=");
    if (HARMLESS_VALUE.test(name)) {
      // A value of its own, as in "--bail 1".
      if (!rest[index].includes("=") && /^[^-]/.test(rest[index + 1] ?? "") && (!/^--?b(ail)?$/.test(name) || /^\d+$/.test(rest[index + 1]))) index += 1;
    } else if (!HARMLESS_FLAG.test(rest[index])) {
      return false;
    }
  }
  return true;
}
