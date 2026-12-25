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
