import path from "node:path";
import fs from "../utils/files";
import { userGit } from "../git/workingTree";
import { isAccepted } from "./claims";
import { commandWords, packageScript } from "./testCommands";
import { isTestFile } from "./testFiles";
import { AgentTask } from "./types";

/** A test file that a command names although it does not exist. */
export interface MissingTest {
  command: string;
  file: string;
}

/** These read a file name as a filter, and pass without a word about a name that matches nothing while another one matches. */
const FILTERING_RUNNER = /(^|[\s/\\"'])(vitest|jest|playwright|mocha)(?![\w-])/i;
/** A pattern or a variable may stand for anything, so it is not judged. */
const NOT_A_NAME = /[*?[\](){}^$|!%]/;
const LEAVES_OUT = /^-.*(exclude|ignore|skip)/i;

async function namedTests(root: string, command: string): Promise<string[]> {
  if (!FILTERING_RUNNER.test(command) && !FILTERING_RUNNER.test(await packageScript(root, command) ?? "")) {
    return [];
  }
  const words = commandWords(command);
  return words.filter((word, index) => isTestFile(word) && !NOT_A_NAME.test(word) && !LEAVES_OUT.test(words[index - 1]));
}

/** A runner accepts a part of a path too, and a command may enter a folder first. Both count as found. */
async function exists(root: string, command: string, file: string, projectFiles: string[]): Promise<boolean> {
  const places = [root, ...commandWords(command).filter((word) => word && !NOT_A_NAME.test(word)).map((word) => path.resolve(root, word))];
  const candidates = [
    ...places.map((place) => path.resolve(place, file)),
    ...projectFiles.filter((item) => item.toLowerCase().includes(file.toLowerCase())).map((item) => path.join(root, item))
  ];
  for (const candidate of candidates) {
    if (await fs.pathExists(candidate)) return true;
  }
  return false;
}

/** Look after the commands ran, because an earlier one may build the tests. */
export async function findMissingTests(root: string, commands: string[]): Promise<MissingTest[]> {
  const named: MissingTest[] = [];
  for (const command of new Set(commands)) {
    named.push(...[...new Set(await namedTests(root, command))].map((file) => ({ command, file })));
  }
  if (!named.length) {
    return [];
  }
  const projectFiles = await userGit(root)(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .then((output) => output.split("\0").filter(Boolean), () => []);
  const found = await Promise.all(named.map(({ command, file }) => exists(root, command, file, projectFiles)));
  return named.filter((_, index) => !found[index]);
}

/** Missing test files of a task whose commands all passed. While a command fails, that is the first thing to settle. */
export async function findLeftOutTests(root: string, task: AgentTask): Promise<MissingTest[]> {
  return task.evidence && isAccepted(task.evidence) ? findMissingTests(root, task.acceptanceCommands) : [];
}
