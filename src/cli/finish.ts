import pc from "picocolors";
import { loadConfig } from "../config/config";
import { approvalCode, EXAMPLE_CODE } from "../core/approval";
import { completionExitCode, evaluateClaims, evidenceStatus, requireReason } from "../core/claims";
import { contentReader, isUnchecked } from "../core/content";
import { lacksPackages } from "../core/packages";
import { TASKS_FILE } from "../core/ownFiles";
import { findLeftOutTests } from "../core/namedTests";
import { matchesAnyPath } from "../core/pathMatcher";
import { checkChanges, isCheckPassing, isVerified } from "../core/risk";
import { NOTHING_CHANGED } from "../core/taskChange";
import { listTasks, parseTasks, verifyAndCompleteTask } from "../core/tasks";
import { AgentShieldConfig, AgentTask, CheckResult } from "../core/types";
import { commitFiles, countCommits, currentBranch, fetchTarget, githubUrl, runGitInTerminal, Target } from "../git/branchWork";
import { getGitChanges } from "../git/gitClient";
import { userGit } from "../git/workingTree";
import { askList, canAsk, confirm } from "./ask";
import { heading, printTaskOutcome } from "./output";
import { commandName, usesApprovalVariable } from "./start";

export interface FinishOptions {
  claim: string[];
  reason: string[];
  message?: string;
  task?: string;
  into?: string;
  push?: boolean;
  yes?: boolean;
}

/** Returns the exit code. Nothing is committed or pushed before the scope and every acceptance command passed. */
export async function finishTask(root: string, options: FinishOptions): Promise<number> {
  if (!options.yes && !canAsk()) {
    throw new Error("This command commits and pushes, so it asks first. Run it in a terminal, or add --yes.");
  }
  const reasons = options.reason.map((value) => requireReason(value, "--reason"));
  const config = await loadConfig(root);
  const target = await fetchTarget(root, options.into, "--into");
  const branch = await currentBranch(root);
  if (!branch || branch === target.name) {
    throw new Error(`Switch to the branch of the task first. You are ${branch ? `on ${branch}` : "not on a branch"}.`);
  }
  let task = await findTask(root, target, options.task);
  heading(`AgentShield Finish: ${task.scope}`);

  // Only this task sets the limits, also when its record is already closed.
  const code = approvalCode(task, config);
  const passes = async () => {
    const result = await checkChanges(root, config, [code], { target: target.ref });
    printBlockers(result);
    // Otherwise the commands would only show that the code from before the task works.
    if (isVerified(result) && isCheckPassing(result) && result.changedFiles.every((file) => isUnchecked(file, config))) {
      console.log("");
      console.log(pc.red("Not finished. Nothing was committed."));
      console.log(NOTHING_CHANGED);
      console.log(`Look whether the work was saved in this folder and on this branch (${branch}), then run the same command again.`);
      return 1;
    }
    return isVerified(result) ? (isCheckPassing(result) ? 0 : 2) : 1;
  };
  const before = await passes();
  if (before) {
    return before;
  }

  if (await isAlreadyVerified(root, config, task, options)) {
    console.log("The acceptance commands already passed on exactly this code, so they are not run again.");
  } else {
    const claims = options.claim.length ? options.claim : await askClaims(task);
    if (await lacksPackages(root)) {
      console.log(pc.yellow("This project's packages are not installed, so a command may fail for that reason alone. Install them first, for example with: npm ci"));
    }
    const outcome = await verifyAndCompleteTask(root, task.id, claims, { config, reasons });
    if (!outcome) {
      throw new Error(`Task not found: ${task.id}`);
    }
    task = outcome;
    console.log("");
    const missingTests = await findLeftOutTests(root, task);
    printTaskOutcome(task, missingTests);
    if (missingTests.length) {
      return 1;
    }
    if (task.status !== "completed") {
      return completionExitCode(task.evidence ?? []);
    }
    if (task.claims?.some((claim) => claim.status === "unproven")) {
      console.log(pc.yellow("A claim without a command number stays unproven, and the report will not accept the task. Example: --claim \"1: All tests pass\""));
    }
    // The commands may have changed files themselves.
    const after = await passes();
    if (after) {
      return after;
    }
  }
  return deliver(root, config, { task, target, branch, options });
}

async function findTask(root: string, target: Target, wanted?: string): Promise<AgentTask> {
  const merged = await userGit(root)(["show", `${target.ref}:./${TASKS_FILE}`]).then(parseTasks, () => []);
  const mergedIds = new Set(merged.map((task) => task.id));
  const own = (await listTasks(root)).filter((task) => !mergedIds.has(task.id));
  if (wanted) {
    const named = own.find((task) => task.id === wanted);
    if (!named) throw new Error(`Task ${wanted} was not found on this branch.`);
    return named;
  }
  const active = own.filter((task) => task.status === "active");
  const candidates = active.length ? active : own;
  if (candidates.length === 1) {
    return candidates[0];
  }
  throw new Error(candidates.length
    ? `This branch has several tasks. Name one with --task:\n${candidates.map((task) => `- ${task.id}: ${task.scope}`).join("\n")}`
    : `This branch has no task of its own. Start one with: ${commandName()} start`);
}

/** Lets a run that stopped at the commit or the push go on without repeating the tests. */
async function isAlreadyVerified(root: string, config: AgentShieldConfig, task: AgentTask, options: FinishOptions): Promise<boolean> {
  const { evidence = [], claims = [] } = task;
  if (task.status !== "completed" || !evidence.length || !claims.length || options.reason.length) {
    return false;
  }
  const given = evaluateClaims(options.claim, evidence);
  const same = given.length === claims.length && given.every((claim, index) => claim.text === claims[index].text && claim.command === claims[index].command);
  if ((given.length && !same) || evidence.some((item) => evidenceStatus(item) !== "verified")) {
    return false;
  }
  const digest = await contentReader(root, config, task)();
  return Boolean(digest) && evidence.every((item) => item.contentDigest === digest);
}

async function askClaims(task: AgentTask): Promise<string[]> {
  const example = "\"1: All tests pass\"";
  if (!canAsk()) {
    throw new Error(`Add what the agent says is done, for example --claim ${example}. The number is the acceptance command that shows it.`);
  }
  task.acceptanceCommands.forEach((command, index) => console.log(`${index + 1}: ${command}`));
  return askList(`What does the agent say is done? Start with the number of the command that shows it, e.g. ${example}. Empty line to go on.`);
}

function printBlockers(result: CheckResult): void {
  if (isVerified(result) && isCheckPassing(result)) {
    return;
  }
  console.log("");
  if (!isVerified(result)) {
    console.log(pc.red(`The changes could not be checked: ${result.gitError ?? "this is not a git repository"}`));
    return;
  }
  console.log(pc.red("Not finished. Nothing was committed."));
  if (result.unrelatedFiles.length) {
    console.log("Outside the task:");
    result.unrelatedFiles.forEach((file) => console.log(`- ${file}`));
    console.log(`Undo or move them. If you want to allow them, widen the task with: ${commandName()} task create --replaces ${EXAMPLE_CODE}, with your own code in place of the example code`);
    return;
  }
  console.log(`Risk ${result.risk} is above the allowed ${result.allowedRiskLevel}:`);
  result.findings.filter((finding) => finding.level === "HIGH" || finding.level === "CRITICAL")
    .forEach((finding) => console.log(`- ${finding.message}: ${[finding.file, finding.detail].filter(Boolean).join(", ")}`));
}

interface Delivery {
  task: AgentTask;
  target: Target;
  branch: string;
  options: FinishOptions;
}

async function deliver(root: string, config: AgentShieldConfig, { task, target, branch, options }: Delivery): Promise<number> {
  const uncommitted = async () => {
    const changes = await getGitChanges(root, null, undefined, { withText: false });
    if (changes.gitError) throw new Error(changes.gitError);
    return changes.changedFiles.map((file) => file.path);
  };
  const open = await uncommitted();
  const unchecked = open.filter((file) => matchesAnyPath(file, config.ignorePaths));
  const files = open.filter((file) => !unchecked.includes(file));
  const remote = options.push === false ? undefined : target.remote;
  const staysHere = [
    "The work stays on this computer. For the decision report, run this with your own code in place of the example code:",
    `  ${commandName()} report --require-accepted --approved ${EXAMPLE_CODE}`,
    `Your code is the one that ${commandName()} start showed you. Add only the code, without the words "Approval code:".`
  ].join("\n");

  console.log("");
  if (files.length) {
    console.log(pc.bold(`Ready to commit on ${branch}:`));
    files.forEach((file) => console.log(`- ${file}`));
  } else {
    console.log(`Everything is already committed on ${branch}.`);
  }
  if (unchecked.length) {
    console.log(pc.yellow(`Left out, because ignorePaths keeps them out of the check: ${unchecked.join(", ")}`));
  }
  const steps = [files.length ? "Commit" : "", remote ? `push to ${remote}` : ""].filter(Boolean).join(" and ");
  if (!steps) {
    console.log(staysHere);
    return 0;
  }
  if (remote && target.unpushed) {
    console.log(pc.yellow(`${target.name} is not on ${remote}. The push also publishes its commits as part of ${branch}. To merge into ${target.name} on GitHub, push ${target.name} too.`));
  }
  if (!options.yes && !(await confirm(`${steps[0].toUpperCase()}${steps.slice(1)}?`))) {
    console.log("Nothing was committed or pushed. Run the same command again to go on from here.");
    return 1;
  }

  if (files.length) {
    await commitFiles(root, files, options.message ?? task.scope);
    const left = (await uncommitted()).filter((file) => !matchesAnyPath(file, config.ignorePaths));
    if (left.length) {
      throw new Error(`Committed, but not pushed, because git left these files out:\n${left.map((file) => `- ${file}`).join("\n")}`);
    }
  }
  if (!remote) {
    console.log(`Committed. ${staysHere}`);
    return 0;
  }
  await runGitInTerminal(root, ["push", "--quiet", "-u", remote, `HEAD:refs/heads/${branch}`]);
  console.log(pc.green(`Pushed ${branch}.`));
  await printNextSteps(root, target, branch);
  return 0;
}

async function printNextSteps(root: string, target: Target, branch: string): Promise<void> {
  const missing = await countCommits(root, `HEAD..${target.ref}`);
  if (missing) {
    console.log(pc.yellow(`${target.ref} has ${missing} newer commit(s). GitHub may ask you to update the branch before you merge.`));
  }
  const repository = await githubUrl(root, target.remote);
  if (!repository) {
    return;
  }
  if (await usesApprovalVariable(root)) {
    console.log(`Is the line for ${branch} in AGENTSHIELD_APPROVALS? If not, add it first: ${repository}/settings/variables/actions`);
  }
  console.log("Open the pull request, if there is none yet:");
  console.log(`${repository}/pull/new/${branch.split("/").map(encodeURIComponent).join("/")}`);
}
