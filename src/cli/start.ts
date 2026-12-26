import { spawn } from "node:child_process";
import path from "node:path";
import fs from "../utils/files";
import pc from "picocolors";
import { loadConfig } from "../config/config";
import { approvalCode } from "../core/approval";
import { evidenceStatus } from "../core/claims";
import { ownFiles, TASKS_FILE } from "../core/ownFiles";
import { lacksPackages } from "../core/packages";
import { filterIgnoredChangedFiles } from "../core/risk";
import { runOnStartingCode } from "../core/startingPoint";
import { createTask } from "../core/tasks";
import { AgentShieldConfig, AgentTask, CommandEvidence } from "../core/types";
import { countCommits, createBranch, currentBranch, fetchTarget, githubUrl } from "../git/branchWork";
import { getGitChanges } from "../git/gitClient";
import { gitLayout, userGit } from "../git/workingTree";
import { ask, askList, askRequired, canAsk, confirm } from "./ask";
import { ContractOptions, readContract } from "./contractOptions";
import { heading } from "./output";

export type StartOptions = Omit<ContractOptions, "scope" | "files"> & { scope?: string; files?: string; from?: string; try?: boolean; /** The guide has shown the contract already, and names the next step itself. */ guided?: boolean };

/** How the user starts AgentShield. A project can set its own wrapper. */
export const commandName = () => process.env.AGENTSHIELD_COMMAND || "agentshield";

export async function startTask(root: string, branch: string | undefined, options: StartOptions): Promise<void> {
  const config = await loadConfig(root);
  // Before any question, so that nobody fills in a contract that cannot be created.
  const target = await fetchTarget(root, options.from, "--from");
  await requireCleanFolder(root, config);

  const { name, contract, asked } = await completeContract(root, branch, options);
  const input = readContract(contract);
  if (!input.allowedFiles.length) {
    throw new Error("--files names no file. Use for example --files \"src/ui/**\".");
  }
  if (asked) {
    console.log("");
    console.log(pc.bold("Task contract"));
    printContract(input);
    if (!(await confirm("Create this task?"))) {
      console.log("Nothing was created.");
      return;
    }
  }

  await createBranch(root, name, target);
  const task = await createTask(root, input, config);
  heading("AgentShield Task Created");
  console.log(`Task: ${task.id}`);
  console.log(`Branch: ${name}, from ${target.ref}`);
  if (target.unpushed) {
    console.log(pc.yellow(`${target.name} is not on ${target.remote}, so the task starts from the branch on this computer.`));
  }
  const unpushed = target.remote ? await countCommits(root, `${target.ref}..refs/heads/${target.name}`) : 0;
  if (unpushed) {
    console.log(pc.yellow(`Your local ${target.name} has ${unpushed} commit(s) that ${target.ref} lacks. They are not in the new branch.`));
  }
  if (!asked && !options.guided) {
    printContract(input);
  }

  const code = approvalCode(task, config);
  if (!(await printApprovalLine(root, code))) {
    console.log("");
    console.log(`Approval code: ${code}`);
    console.log("Keep this code where the agent cannot change it. It is not shown again.");
    console.log(`Check the finished work with: ${commandName()} report --require-accepted --approved ${code}`);
  }
  if (!options.guided) {
    console.log("");
    console.log(`When the agent is done, run: ${commandName()} finish${options.from ? ` --into ${options.from}` : ""}`);
  }
  if (options.try !== false) {
    await tryCommands(root, task);
  }
}

/** Tests that were broken before would later look like the agent's fault, so the user hears about them now. */
async function tryCommands(root: string, task: AgentTask): Promise<void> {
  if (!task.acceptanceCommands.length) {
    return;
  }
  console.log("");
  console.log("Trying the commands on the starting code, in a temporary copy. The task is ready, so you can stop this with Ctrl+C.");
  let results: CommandEvidence[];
  try {
    results = await runOnStartingCode(root, task);
  } catch (error) {
    console.log(pc.yellow(`The commands could not be tried: ${error instanceof Error ? error.message : String(error)}`));
    return;
  }
  const failing = results.flatMap((item, index) => (evidenceStatus(item) === "verified" ? [] : [`- ${index + 1}: ${item.command} (exit ${item.exitCode ?? "none"})`]));
  if (!failing.length) {
    console.log("Every command passes on the starting code.");
    return;
  }
  console.log(pc.yellow("These commands fail before the agent has changed anything:"));
  console.log(failing.join("\n"));
  if (await lacksPackages(root)) {
    console.log("This project's packages are not installed, which may be the only reason. Install them, for example with npm ci.");
    return;
  }
  console.log("That is fine when making them pass is the goal of this task. Otherwise the report will not accept the finished work:");
  console.log("repair these tests first, then start the task again. A command that needs .env or another file git ignores can also fail here.");
}

export async function requireCleanFolder(root: string, config: AgentShieldConfig): Promise<void> {
  const changes = await getGitChanges(root, null, undefined, { withText: false });
  if (changes.gitError) {
    throw new Error(changes.gitError);
  }
  // Looking around with check or scan writes these files, and a new one is recorded with the task.
  const left = filterIgnoredChangedFiles(changes.changedFiles, config).filter((file) => !(file.status === "??" && ownFiles.includes(file.path)));
  if (left.length) {
    throw new Error([
      "Commit, move or remove these files first. Otherwise they would count as the agent's work:",
      ...left.slice(0, 20).map((file) => `- ${file.path}`),
      ...(left.length > 20 ? [`- and ${left.length - 20} more`] : [])
    ].join("\n"));
  }
  const ignored = await userGit(root)(["check-ignore", "--no-index", TASKS_FILE]).then(() => true, () => false);
  if (ignored) {
    throw new Error(`Git ignores ${TASKS_FILE}, so the task could not be committed. Remove that rule from .gitignore.`);
  }
}

/** Asks for the parts of the contract that were not given. They are the user's decision, so none is ever filled in silently. */
async function completeContract(root: string, branch: string | undefined, options: StartOptions) {
  const missing = [
    ...(branch ? [] : ["<branch>"]),
    ...(options.scope?.trim() ? [] : ["--scope"]),
    ...(options.files?.trim() ? [] : ["--files"]),
    ...(options.preserve.length ? [] : ["--preserve"]),
    ...(options.accept.length ? [] : ["--accept"])
  ];
  if (missing.length && !canAsk()) {
    throw new Error(`Missing: ${missing.join(", ")}. Add them, or run this in a terminal to be asked.`);
  }

  const name = branch ?? await askRequired("Name of the new branch, e.g. feature/login: ");
  const scope = options.scope?.trim() || await askRequired("What should the agent do? ");
  const files = options.files?.trim() || await askRequired("Which files may it change? Separate with commas, e.g. src/ui/**,README.md: ");
  const preserve = options.preserve.length ? options.preserve : await askList("What must keep working? One per line, empty line to go on.");
  const scripts = options.accept.length ? [] : await readScripts(root);
  const accept = options.accept.length ? options.accept : await askList(
    `Which commands must pass? One per line, empty line to go on.${scripts.length ? ` This project has: ${scripts.join(", ")}` : ""}`
  );
  const behaviorCommand = [...options.behaviorCommand];
  if (missing.length && accept.length && !behaviorCommand.length && !options.behaviorTest.length) {
    for (const [index, behavior] of preserve.entries()) {
      const choices = accept.map((command, item) => `${item + 1}: ${command}`).join(", ");
      const answer = await ask(`Which command tests "${behavior}"? ${choices}. Number, or empty for none: `);
      if (answer) behaviorCommand.push(`${index + 1}: ${answer}`);
    }
  }
  return { name, asked: missing.length > 0, contract: { ...options, scope, files, preserve, accept, behaviorCommand } };
}

export async function readScripts(root: string): Promise<string[]> {
  const manifest = await fs.readJson(path.join(root, "package.json")).catch(() => undefined);
  return ["build", "test", "lint", "typecheck", "check"].filter((name) => typeof manifest?.scripts?.[name] === "string")
    .map((name) => (name === "test" ? "npm test" : `npm run ${name}`));
}

export function printContract(input: ReturnType<typeof readContract>): void {
  const behaviors = input.protectedBehaviors ?? [];
  const commands = input.acceptanceCommands ?? [];
  const linked = (behavior: string) => input.behaviorTests?.find((item) => item.behavior === behavior);
  console.log(`Scope: ${input.scope}`);
  console.log(`May change: ${input.allowedFiles.join(", ")}`);
  console.log("Must keep working:");
  for (const behavior of behaviors) {
    const link = linked(behavior);
    const tests = [link?.command, ...(link?.files ?? [])].filter(Boolean).join(", ");
    console.log(`- ${behavior} ${tests ? `(tested by ${tests})` : pc.yellow("(no test linked)")}`);
  }
  if (!behaviors.length) console.log(pc.yellow("- nothing named"));
  console.log("Must pass:");
  commands.forEach((command, index) => console.log(`- ${index + 1}: ${command}`));
  if (!commands.length) console.log(pc.yellow("- nothing named"));
  if (!commands.length || !behaviors.length || !behaviors.every(linked)) {
    console.log(pc.yellow("The report cannot accept this task until every behavior has a test and there is a command that must pass."));
  }
}

export function printCreatedTask(task: AgentTask): void {
  heading("AgentShield Task Created");
  console.log(`Task: ${task.id}`);
  console.log(`Allowed files: ${task.allowedFiles.join(", ")}`);
  console.log(`Base commit: ${task.baseCommit ?? "(none)"}`);
  console.log(`Protected behaviors: ${task.protectedBehaviors.length}`);
  console.log(`Acceptance commands: ${task.acceptanceCommands.length}`);
  console.log(`Allowed new dependencies: ${task.allowedDependencies?.map((item) => item.name).join(", ") || "none"}`);
}

/** True when a workflow in this repository reads approval codes from the repository variable. */
export async function usesApprovalVariable(root: string): Promise<boolean> {
  const top = await gitLayout(root).then((layout) => layout.topLevel, () => root);
  const folder = path.join(top, ".github", "workflows");
  const files = (await fs.readdir(folder).catch(() => [] as string[])).filter((file) => /\.ya?ml$/.test(file));
  const contents = await Promise.all(files.map((file) => fs.readFile(path.join(folder, file), "utf8").catch(() => "")));
  return contents.some((content) => content.includes("vars.AGENTSHIELD_APPROVALS"));
}

/**
 * Shows the complete line for the repository variable. AgentShield does not write the variable itself: an agent on this
 * computer could then do the same, and the code would protect nothing.
 */
export async function printApprovalLine(root: string, code: string, replaces = false): Promise<boolean> {
  if (!(await usesApprovalVariable(root))) {
    return false;
  }
  const branch = await currentBranch(root);
  const repository = branch && await githubUrl(root);
  if (!repository) {
    return false;
  }
  const line = `${branch} ${code}`;
  console.log("");
  console.log(pc.bold(replaces
    ? "On GitHub, put this whole line in AGENTSHIELD_APPROVALS in place of the old one for this branch:"
    : "On GitHub, add this whole line to AGENTSHIELD_APPROVALS, below the lines that are already there:"));
  console.log("");
  console.log(line);
  console.log("");
  if (await copyToClipboard(line)) {
    console.log("It is copied, so you can paste it.");
  }
  console.log(`${repository}/settings/variables/actions`);
  console.log("The line is not shown again. Add it before you open the pull request.");
  return true;
}

/** Best effort: the line is on the screen in any case. */
async function copyToClipboard(text: string): Promise<boolean> {
  const command = process.platform === "win32" ? "clip" : process.platform === "darwin" ? "pbcopy" : undefined;
  if (!command || !process.stdout.isTTY) {
    return false;
  }
  return new Promise((resolve) => {
    const child = spawn(command, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.on("error", () => resolve(false));
    child.on("close", (exitCode) => resolve(exitCode === 0));
    child.stdin.on("error", () => undefined);
    child.stdin.end(text);
  });
}
