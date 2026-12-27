import pc from "picocolors";
import { loadConfig } from "../config/config";
import { EXAMPLE_CODE } from "../core/approval";
import { checkQuickly, QuickCheck, quickExitCode } from "../core/quickCheck";
import { listTasks } from "../core/tasks";
import { AgentTask } from "../core/types";
import { heading } from "./output";
import { commandName } from "./start";

async function findTask(root: string, wanted?: string): Promise<AgentTask> {
  const tasks = await listTasks(root);
  const candidates = tasks.filter((task) => (wanted ? task.id === wanted : task.status === "active"));
  if (candidates.length === 1) {
    return candidates[0];
  }
  if (wanted) {
    throw new Error(`Task not found: ${wanted}`);
  }
  throw new Error(candidates.length
    ? `Several tasks are open. Name one with --task:\n${candidates.map((task) => `- ${task.id}: ${task.scope}`).join("\n")}`
    : `No task is open. Start one with: ${commandName()} start. For a finished task, name it with --task.`);
}

/** Returns the exit code. Nothing is recorded in the task, and no result of this is ever a verdict. */
export async function quickCheck(root: string, options: { seconds: string; task?: string }): Promise<number> {
  const seconds = Number(options.seconds);
  if (!(seconds >= 1 && seconds <= 3600)) {
    throw new Error("Give --seconds a number from 1 to 3600, for example 60.");
  }
  const task = await findTask(root, options.task);
  heading(`AgentShield Quick Check: ${task.scope}`);
  const result = await checkQuickly(root, await loadConfig(root), task, seconds, (command) => console.log(pc.dim(`\nRunning: ${command}`)));
  print(result);
  return quickExitCode(result);
}

/** In a large project hundreds of tests can use the change. The closest ones come first. */
const MOST_NAMES = 20;

function shorten(tests: string[]): string[] {
  return tests.length > MOST_NAMES + 1 ? [...tests.slice(0, MOST_NAMES), `and ${tests.length - MOST_NAMES} more test files that use the change`] : tests;
}

function print(result: QuickCheck): void {
  const list = (title: string, items: string[]) => {
    if (!items.length) return;
    console.log(title);
    items.forEach((item) => console.log(`- ${item}`));
  };
  console.log("");
  if (result.outcome === "problem") {
    console.log(pc.red("Problem found."));
    result.problems.forEach((problem) => console.log(`- ${problem}`));
  } else if (result.outcome === "clear") {
    console.log(pc.bold("Nothing wrong found so far. This is not a verdict."));
    if (result.testsLeft.length && !result.testsPassed.length) {
      console.log(pc.yellow("No test of the changed code ran to its end. For more time, add for example --seconds 180."));
    }
  } else {
    console.log(pc.yellow(`Nothing is known yet. ${result.reason}`));
  }
  list("Passed:", [...result.passed, ...result.testsPassed]);
  list("No result, because the time was up, the check stopped earlier, or the file cannot be run on its own:", [...result.commandsLeft, ...shorten(result.testsLeft)]);
  list("No test is known to use this changed code:", result.unused);
  if (result.otherTests) {
    console.log(`Not run: ${result.otherTests} test file(s) without a known link to the change. They can still fail.`);
  }
  console.log(`The full check comes later: ${commandName()} finish, then ${commandName()} report --require-accepted --approved ${EXAMPLE_CODE}, with your own code in place of the example code.`);
}
