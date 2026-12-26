import path from "node:path";
import pc from "picocolors";
import { loadConfig } from "../config/config";
import { matchesPath } from "../core/pathMatcher";
import { runsTestFiles } from "../core/testCommands";
import { AgentTask } from "../core/types";
import { fetchTarget } from "../git/branchWork";
import { userGit } from "../git/workingTree";
import fs from "../utils/files";
import { ask, askRequired, confirm } from "./ask";
import { readContract } from "./contractOptions";
import { commandName, printContract, readScripts, requireCleanFolder, startTask } from "./start";

/** Offered when the user names nothing else. The original tests are what the report compares with. */
const USUAL_BEHAVIOR = "What the existing tests check";
const LISTED = 12;

/** Asks for one part of the task after the other, with an example and what this project has. Returns false when nothing was created. */
export async function guideStart(root: string): Promise<boolean> {
  // Before any question, so that nobody describes a task that cannot be created.
  await fetchTarget(root, undefined, "--from");
  await requireCleanFolder(root, await loadConfig(root));

  console.log("Five short questions. Nothing is created before you have seen the whole task and said yes.");
  question(1, "What should the agent do?", "One sentence, for example: Add a login form");
  const scope = await askRequired("> ");
  const files = await askFiles(root);
  const { accept, tests } = await askCommands(root);
  const { preserve, behaviorCommand } = await askBehaviors(accept, tests);
  const branch = await askBranch(scope);

  const contract = {
    agent: "agent", scope, files: files.join(","), summary: "", preserve, accept, behaviorCommand,
    behaviorTest: [], allowDependency: [], allowTestCheck: [], allowUntested: []
  };
  console.log("");
  console.log(pc.bold("This is the task:"));
  printContract(readContract(contract));
  console.log(`New branch: ${branch}`);
  if (!(await confirm("Create this task?"))) {
    console.log("Nothing was created.");
    return false;
  }
  console.log("");
  await startTask(root, branch, { ...contract, guided: true });
  return true;
}

function question(number: number, text: string, ...help: string[]): void {
  console.log("");
  console.log(pc.bold(`${number}/5  ${text}`));
  help.forEach((line) => console.log(`     ${line}`));
}

async function askFiles(root: string): Promise<string[]> {
  const known = (await userGit(root)(["ls-files", "-z"])).split("\0").filter(Boolean);
  const top = [...new Set(known.map((file) => (file.includes("/") ? `${file.split("/")[0]}/` : file)))].sort((a, b) => Number(b.endsWith("/")) - Number(a.endsWith("/")) || a.localeCompare(b));
  question(2, "Which files may the agent change?",
    "Separate them with commas, for example: src/login/**, README.md",
    "Everything else stops the task at the end, so name only what it needs. New behavior needs a test, so include the place for a new test file.",
    `This project has: ${top.slice(0, LISTED).join(", ")}${top.length > LISTED ? `, and ${top.length - LISTED} more` : ""}`);
  for (;;) {
    const answer = (await askRequired("> ")).split(",").map((item) => item.trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);
    // "src" alone would allow only a file of that name.
    const files = await Promise.all(answer.map(async (item) =>
      ((await fs.stat(path.join(root, item)).catch(() => undefined))?.isDirectory() ? `${item.replace(/\/+$/, "")}/**` : item)));
    const counts = files.map((pattern) => known.filter((file) => matchesPath(file, pattern)).length);
    files.forEach((pattern, index) => console.log(`     ${pattern}: ${counts[index] ? `${counts[index]} file(s) today` : pc.yellow("no file today, so this allows only new files")}`));
    if (files.length && (counts.every(Boolean) || await confirm("Is that right?"))) {
      return files;
    }
  }
}

/** Commands that this project is likely to have, the tests first. */
async function likelyCommands(root: string): Promise<string[]> {
  const has = (file: string) => fs.pathExists(path.join(root, file));
  const scripts = await readScripts(root);
  const others: [string, string][] = [["pytest.ini", "python -m pytest"], ["pyproject.toml", "python -m pytest"], ["requirements.txt", "python -m pytest"], ["go.mod", "go test ./..."], ["Cargo.toml", "cargo test"]];
  const found = (await Promise.all(others.map(async ([file, command]) => (await has(file) ? [command] : [])))).flat();
  return [...new Set([...scripts.filter((script) => script === "npm test"), ...found, ...scripts])];
}

async function askCommands(root: string): Promise<{ accept: string[]; tests: number }> {
  const likely = await likelyCommands(root);
  question(3, "Which commands must pass when the work is done?",
    "AgentShield runs them itself. At least one must run your tests.",
    likely.length ? "Enter a number, or type another command:" : "Type a command, for example: npm test");
  likely.forEach((command, index) => console.log(`     ${index + 1}. ${command}`));
  const accept: string[] = [];
  for (;;) {
    const answer = await ask(accept.length ? "Another one, or Enter to go on: " : likely.length ? `Number or command, Enter for "${likely[0]}": ` : "> ");
    if (!answer && accept.length) break;
    const command = answer ? (/^\d+$/.test(answer) ? likely[Number(answer) - 1] : answer) : likely[0];
    if (!command) {
      console.log(answer ? `There is no number ${answer}.` : "Without a command, nothing can show that the work is right.");
    } else if (!accept.includes(command)) {
      accept.push(command);
    }
  }
  const tests = (await Promise.all(accept.map((command) => runsTestFiles(root, command)))).indexOf(true);
  return { accept, tests: Math.max(tests, 0) };
}

async function askBehaviors(accept: string[], tests: number): Promise<{ preserve: string[]; behaviorCommand: string[] }> {
  question(4, "What must keep working?",
    "One thing per line, for example: Logout still works",
    `Enter alone stands for: ${USUAL_BEHAVIOR}`);
  const preserve: string[] = [];
  for (;;) {
    const answer = await ask(preserve.length ? "Another one, or Enter to go on: " : "> ");
    if (!answer) break;
    preserve.push(answer);
  }
  if (!preserve.length) preserve.push(USUAL_BEHAVIOR);
  const behaviorCommand: string[] = [];
  for (const [index, behavior] of preserve.entries()) {
    behaviorCommand.push(`${index + 1}: ${accept.length === 1 ? 1 : await askTester(behavior, accept, tests)}`);
  }
  return { preserve, behaviorCommand };
}

async function askTester(behavior: string, accept: string[], tests: number): Promise<number> {
  console.log(`Which command tests "${behavior}"?`);
  accept.forEach((command, index) => console.log(`     ${index + 1}. ${command}`));
  for (;;) {
    const answer = await ask(`Number, Enter for ${tests + 1}: `);
    const number = answer ? Number(answer) : tests + 1;
    if (accept[number - 1]) return number;
    console.log(`Enter a number from 1 to ${accept.length}.`);
  }
}

/** "Add a login form" becomes "task/add-a-login-form". */
export function branchFor(scope: string): string {
  const words = scope.replace(/[ıİ]/g, "i").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  let name = "";
  for (const word of words) {
    if (name && name.length + word.length > 40) break;
    name += `${name ? "-" : ""}${word.slice(0, 40)}`;
  }
  return `task/${name || "work"}`;
}

async function askBranch(scope: string): Promise<string> {
  const usual = branchFor(scope);
  question(5, "What should the new branch be called?", "The work is kept apart there until you merge it.");
  return await ask(`Name, Enter for "${usual}": `) || usual;
}

/** What to do after the task exists, with a text the user can give to the agent. */
export function printForAgent(task: AgentTask): void {
  console.log("");
  console.log(pc.bold("Now give the task to your agent. You can copy this text:"));
  console.log("");
  console.log(task.scope);
  console.log(`Change only these files: ${task.allowedFiles.join(", ")}`);
  console.log(`Keep working: ${task.protectedBehaviors.join("; ")}`);
  console.log(`These commands must pass: ${task.acceptanceCommands.join("; ")}`);
  console.log("Add a test for new behavior. Do not change existing tests. If you need another file or a new package, ask me first.");
  console.log("");
  console.log(`When the agent says it is done, run this again: ${commandName()}`);
}
