import { approvalCode } from "./approval";
import { findAffectedTests } from "./affectedTests";
import { runWithin, withFreshPython } from "./claims";
import { isUnchecked } from "./content";
import { lacksPackages } from "./packages";
import { checkRegression } from "./regression";
import { SlowTests } from "./slowTests";
import { checkChanges, isCheckPassing, isVerified } from "./risk";
import { NOTHING_CHANGED } from "./taskChange";
import { NarrowCommand, narrowCommand } from "./testCommands";
import { AgentShieldConfig, AgentTask } from "./types";

export const DEFAULT_SECONDS = 60;
/** Too little time to start a test runner. */
const SHORTEST_RUN = 1_000;
/** Windows limits the length of a command line. */
const LARGEST_GROUP = 27;

export interface QuickCheck {
  /** "problem": something is wrong. "clear": what ran, passed. "unknown": nothing ran to its end, so nothing is known. */
  outcome: "problem" | "clear" | "unknown";
  problems: string[];
  /** Why nothing could be checked. */
  reason?: string;
  passed: string[];
  /** Test files that changed or use changed code, and that ran and passed. */
  testsPassed: string[];
  /** The same kind of test files, without a result. */
  testsLeft: string[];
  /** Commands without a result. */
  commandsLeft: string[];
  /** Changed program files that no test is known to use. */
  unused: string[];
  otherTests: number;
}

/** As many files as should fit into half of the time that is left for them. */
export function nextSize(files: number, took: number, available: number): number {
  const fitting = Math.floor(available / 2 / (Math.max(took, 1) / files));
  return Math.max(1, Math.min(fitting, files * 3, LARGEST_GROUP));
}

/**
 * Looks for a mistake as fast as possible: the files outside the task first, then the commands, with only the tests
 * that belong to the change. It writes nothing into the task, and what it finds is never a verdict on the task.
 */
export async function checkQuickly(
  root: string,
  config: AgentShieldConfig,
  task: AgentTask,
  seconds: number,
  announce: (command: string) => void
): Promise<QuickCheck> {
  const result: QuickCheck = { outcome: "unknown", problems: [], passed: [], testsPassed: [], testsLeft: [], commandsLeft: [], unused: [], otherTests: 0 };
  const change = await checkChanges(root, config, [approvalCode(task, config)]);
  if (!isVerified(change)) {
    return { ...result, reason: `The changes could not be checked: ${change.gitError ?? "this is not a git repository"}` };
  }
  const changedPaths = change.changedFiles.filter((file) => !isUnchecked(file, config)).map((file) => file.path);
  if (change.editedTaskIds?.length) {
    result.problems.push("The task record was edited after AgentShield wrote it.");
  }
  if (change.unrelatedFiles.length) {
    result.problems.push(`Outside the task: ${change.unrelatedFiles.join(", ")}`);
  }
  if (!result.problems.length && !isCheckPassing(change)) {
    const causes = change.findings.filter((item) => item.level === "HIGH" || item.level === "CRITICAL")
      .map((item) => `${item.message}: ${[item.file, item.detail].filter(Boolean).join(", ")}`);
    result.problems.push(`Risk ${change.risk} is above the allowed ${change.allowedRiskLevel}. ${causes.join("; ")}`);
  }
  if (!result.problems.length && !changedPaths.length) {
    return { ...result, reason: NOTHING_CHANGED };
  }
  const { weakening } = await checkRegression(root, task, { behaviors: [], changedPaths, run: false });
  if (weakening.status === "failed") {
    result.problems.push(weakening.detail);
  }
  if (result.problems.length) {
    // The commands come from the record, so they are not started when that is in doubt either.
    return { ...result, outcome: "problem", commandsLeft: task.acceptanceCommands };
  }
  if (await lacksPackages(root)) {
    return { ...result, reason: "This project's packages are not installed. Install them first, for example with: npm ci", commandsLeft: task.acceptanceCommands };
  }

  const affected = await findAffectedTests(root, changedPaths, task.baseCommit);
  Object.assign(result, { unused: affected.unused, otherTests: affected.others });
  let waiting = affected.tests;
  const slow = await SlowTests.read(root);
  const steps: { command: string; narrow?: NarrowCommand }[] = [];
  for (const command of task.acceptanceCommands) {
    steps.push({ command, narrow: await narrowCommand(root, command) });
  }

  const end = Date.now() + seconds * 1000;
  await withFreshPython(process.env, async (env) => {
    /** One slow step must not use up the time of everything after it. */
    const attempt = async (command: string, more: boolean): Promise<"passed" | "failed" | "stopped"> => {
      const left = end - Date.now();
      if (left <= SHORTEST_RUN) return "stopped";
      announce(command);
      const code = await runWithin(root, command, env, more ? left / 2 : left, "inherit");
      return code === null ? "stopped" : code === 0 ? "passed" : "failed";
    };
    for (const [index, { command, narrow }] of steps.entries()) {
      const moreSteps = index + 1 < steps.length;
      if (!narrow) {
        const outcome = await attempt(command, moreSteps);
        if (outcome === "failed") {
          result.problems.push(`"${command}" fails.`);
          return;
        }
        (outcome === "passed" ? result.passed : result.commandsLeft).push(command);
        continue;
      }
      // A test that was too slow for this much time before would only hold up the others.
      const mine = slow.last(waiting.filter((file) => narrow.takes(file)), (end - Date.now()) / 2);
      waiting = waiting.filter((file) => !mine.includes(file));
      // One file first: the time it needs is not known, and a stopped group gives no result at all.
      let size = 1;
      while (mine.length) {
        const group = mine.splice(0, size);
        const started = Date.now();
        const outcome = await attempt(narrow.forFiles(group), moreSteps || mine.length > 0);
        if (outcome === "failed") {
          result.problems.push(`A test fails in ${group.length > 1 ? "one of these files: " : ""}${group.join(", ")}.`);
          result.testsLeft.push(...mine);
          return;
        }
        (outcome === "passed" ? result.testsPassed : result.testsLeft).push(...group);
        await slow.note(group, Date.now() - started, outcome === "stopped");
        size = outcome === "passed" ? nextSize(group.length, Date.now() - started, (end - Date.now()) / 2) : 1;
      }
    }
  });
  result.testsLeft.push(...waiting);
  const ran = result.passed.length + result.testsPassed.length > 0;
  return {
    ...result,
    outcome: result.problems.length ? "problem" : ran ? "clear" : "unknown",
    ...(ran || result.problems.length ? {} : {
      reason: task.acceptanceCommands.length ? `Nothing ran to its end within ${seconds} seconds.` : "This task has no command to run."
    })
  };
}

/** 0: nothing wrong found so far, 1: nothing is known, 2: a problem. */
export function quickExitCode({ outcome }: QuickCheck): 0 | 1 | 2 {
  return outcome === "problem" ? 2 : outcome === "clear" ? 0 : 1;
}
