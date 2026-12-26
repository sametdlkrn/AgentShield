#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import fs from "../utils/files";
import { Command, InvalidArgumentError } from "commander";
import pc from "picocolors";
import { simpleGit } from "simple-git";
import { loadConfig, writeDefaultConfig } from "../config/config";
import { approvalCode, findApprovedTask, UNMATCHED_APPROVAL } from "../core/approval";
import { runAdvancedAnalyzer } from "../core/advancedAnalyzer";
import { combinationExitCode, combineBranches, renderCombination } from "../core/combination";
import { findLeftOutTests } from "../core/namedTests";
import { completionExitCode, requireReason } from "../core/claims";
import { scanProject, writeContext } from "../core/projectScanner";
import { checkBeforeMerge, premergeExitCode, renderPremerge } from "../core/premerge";
import { renderReportMarkdown } from "../core/reportMarkdown";
import { ApprovalError, createReport } from "../core/reportCollector";
import { DEFAULT_SECONDS } from "../core/quickCheck";
import { checkChanges, failOnRiskExitCode, isCheckPassing, isVerified } from "../core/risk";
import { resolveTaskConflict } from "../core/taskMerge";
import { detectTaskOverlaps, ensureTasksFile, createTask, listTasks, verifyAndCompleteTask } from "../core/tasks";
import { DEFAULT_MINUTES } from "../core/unnoticedChanges";
import { planUndo } from "../core/undoPlan";
import { renderUndoPlan, undoExitCode } from "../core/undoReport";
import { getGitChanges, revertToHead } from "../git/gitClient";
import { withGitMemory } from "../git/memory";
import { normalizeRoot } from "../utils/paths";
import { VERSION } from "../utils/version";
import { contractOptions, collect, readContract } from "./contractOptions";
import { finishTask } from "./finish";
import { setUpGithub } from "./github";
import { GITHUB_CHECKS, runGithubCheck } from "./githubChecks";
import { guide } from "./guide";
import { answerHook, readAgent, showGuard, switchGuard } from "./guard";
import { quickCheck } from "./quick";
import { printApprovalLine, printCreatedTask, startTask } from "./start";
import {
  formatProblem,
  formatWhyItMatters,
  printCheckResult,
  printNotChecked,
  formatClosing,
  impactHeading,
  printBanner,
  printAdvancedAnalysis,
  printProtectedWarnings,
  printTasks,
  printTaskOutcome,
  riskLine,
  heading
} from "./output";

function readMinutes(value: string): number {
  const minutes = Number(value);
  if (!value.trim() || !(minutes >= 0 && minutes <= 1440)) {
    throw new InvalidArgumentError("Give a number of minutes, for example 5.");
  }
  return minutes;
}

async function run(action: () => Promise<void>): Promise<void> {
  try {
    await withGitMemory(action);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(pc.red(`AgentShield error: ${message}`));
    process.exitCode = 1;
  }
}

async function initProject(root: string): Promise<void> {
  await writeDefaultConfig(root);
  await ensureTasksFile(root);

  const contextPath = path.join(root, "AGENT_CONTEXT.md");
  if (!(await fs.pathExists(contextPath))) {
    const config = await loadConfig(root);
    await writeContext(root, await scanProject(root, config));
  }

  heading("AgentShield Init");
  console.log("- Created agentshield.config.json if missing.");
  console.log("- Created AGENT_CONTEXT.md if missing.");
  console.log("- Created AGENT_TASKS.md if missing.");
  console.log("");
  console.log(pc.bold("Next action:"));
  console.log("- Run: agentshield scan");
  console.log("- Run: agentshield check");
}

async function scan(root: string): Promise<void> {
  const config = await loadConfig(root);
  const result = await scanProject(root, config);
  await writeContext(root, result);

  heading("AgentShield Scan");
  console.log(`Project: ${root}`);
  console.log(`Tech stack: ${result.techStack.join(", ") || "Unknown"}`);
  console.log(`Protected paths: ${result.protectedFiles.length}`);
  console.log(`Context updated: AGENT_CONTEXT.md`);
}

function serializeCheckResult(result: Awaited<ReturnType<typeof checkChanges>>): string {
  const verified = isVerified(result);
  return JSON.stringify({
    verified,
    passed: isCheckPassing(result),
    risk: verified ? result.risk : null,
    allowedRiskLevel: result.allowedRiskLevel,
    score: verified ? result.score : null,
    isGitRepo: result.isGitRepo,
    gitError: result.gitError,
    baseCommit: result.baseCommit,
    editedTaskIds: result.editedTaskIds,
    unmatchedApprovals: result.unmatchedApprovals,
    ignoredFilesChecked: result.ignoredFilesChecked,
    unapprovedDependencies: result.unapprovedDependencies,
    changedFiles: result.changedFiles,
    findings: result.findings,
    protectedWarnings: result.protectedWarnings,
    unrelatedFiles: result.unrelatedFiles
  }, null, 2);
}

async function explain(root: string): Promise<void> {
  const result = await checkChanges(root, await loadConfig(root));
  heading("AgentShield Explain");
  console.log("");
  printBanner();
  console.log("");

  if (!isVerified(result)) {
    printNotChecked(result);
    return;
  }

  console.log(riskLine(result.risk, result.score));
  console.log(`Allowed: ${result.allowedRiskLevel}`);
  console.log("");
  console.log(pc.bold("Problem:"));
  for (const line of formatProblem(result)) {
    console.log(`- ${line}`);
  }

  console.log("");
  console.log(pc.bold(impactHeading(result)));
  for (const line of formatWhyItMatters(result)) {
    console.log(`- ${line}`);
  }

  console.log("");
  console.log(pc.bold("What you should do:"));
  if (result.risk === "LOW") {
    console.log("- Review the diff, then continue.");
  } else {
    console.log("- Inspect the affected files before committing.");
    console.log("- Run: agentshield check --json");
  }

  if (result.unrelatedFiles.length) {
    console.log("- Run: agentshield revert-unrelated");
  }
  console.log("");
  console.log(formatClosing(result));
}

async function revertUnrelated(root: string): Promise<void> {
  const result = await checkChanges(root, await loadConfig(root));
  heading("AgentShield Revert Unrelated");

  if (!isVerified(result)) {
    printNotChecked(result);
    process.exitCode = 1;
    return;
  }

  if (!result.unrelatedFiles.length) {
    console.log("- No unrelated changed files detected.");
    return;
  }

  console.log(pc.bold("Unrelated candidates:"));
  for (const file of result.unrelatedFiles) {
    console.log(`- ${file}`);
  }

  const rl = readline.createInterface({ input, output });
  const answer = await rl.question("\nRestore these files to the last commit? Staged and unstaged edits in them are lost; new files are kept. Type 'yes' to continue: ");
  rl.close();

  if (answer.trim().toLowerCase() !== "yes") {
    console.log("No files reverted.");
    return;
  }

  const { reverted, skipped } = await revertToHead(
    root,
    result.changedFiles.filter((file) => result.unrelatedFiles.includes(file.path))
  );

  console.log(`Reverted ${reverted.length} file(s).`);
  for (const file of reverted) {
    console.log(`- ${file}`);
  }

  if (reverted.length && result.baseCommit) {
    console.log("Edits to these files that were already committed remain. Run: agentshield check");
  }

  if (skipped.length) {
    console.log(`Not reverted, still outside task scope: ${skipped.length} file(s).`);
    for (const file of skipped) {
      console.log(`- ${file.path} (${file.reason})`);
    }
  }
}

async function analyze(root: string, useAi: boolean): Promise<void> {
  const config = await loadConfig(root);
  const result = await checkChanges(root, config);

  if (!useAi) {
    printCheckResult(result);
    return;
  }

  const gitChanges = await getGitChanges(root, result.baseCommit);
  if (!isVerified(result) || !gitChanges.isGitRepo || gitChanges.gitError) {
    printCheckResult({ ...result, isGitRepo: gitChanges.isGitRepo, gitError: result.gitError ?? gitChanges.gitError });
    return;
  }

  try {
    const advanced = await runAdvancedAnalyzer({
      diffText: gitChanges.diffText,
      changedFiles: result.changedFiles
    });
    printAdvancedAnalysis(advanced);
  } catch {
    console.log("⚠️ Advanced AI analysis not available (Python not installed)");
    console.log("");
    printCheckResult(result);
  }
}

const TARGET_OPTION = "Branch the change will be merged into, e.g. origin/main; work already taken in from it is not counted as part of the change";

const program = new Command();

program
  .name("agentshield")
  .description("Check what an AI coding agent really changed. Without a command, it shows where your task stands and guides you to the next step.")
  .version(VERSION)
  .option("-C, --cwd <path>", "Project root", process.cwd());

program
  .command("init")
  .description("Create AgentShield config, context, and task files")
  .action(() => run(async () => initProject(normalizeRoot(program.opts().cwd))));

program
  .command("scan")
  .description("Scan the repository and update AGENT_CONTEXT.md")
  .action(() => run(async () => scan(normalizeRoot(program.opts().cwd))));

program
  .command("update-context")
  .description("Regenerate AGENT_CONTEXT.md")
  .action(() => run(async () => scan(normalizeRoot(program.opts().cwd))));

program
  .command("check")
  .description("Analyze git diff risk")
  .option("--json", "Print machine-readable JSON")
  .option("--approved <code>", "Approval code from task create; only matching tasks set the limits (repeatable)", collect, [])
  .option("--skip-ignored-files", "Do not check protected files that git ignores, such as .env; for a clone other than the one the task was created in")
  .option("--target <ref>", TARGET_OPTION)
  .option("--fail-on-risk", "Exit with code 2 on a policy violation (risk above allowedRiskLevel or files outside task scope), 1 when changes could not be checked")
  .action((options) => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    const result = await checkChanges(root, await loadConfig(root), options.approved, options);
    if (options.json) {
      console.log(serializeCheckResult(result));
    } else {
      printCheckResult(result);
    }
    if (options.failOnRisk) {
      process.exitCode = failOnRiskExitCode(result);
    }
  }));

program
  .command("analyze")
  .description("Run standard or optional advanced AI analysis")
  .option("--ai", "Enable optional Python-powered advanced analysis")
  .action((options) => run(async () => analyze(normalizeRoot(program.opts().cwd), Boolean(options.ai))));

program
  .command("doctor")
  .description("Check AgentShield local setup")
  .action(() => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    const config = await loadConfig(root);
    const contextExists = await fs.pathExists(path.join(root, "AGENT_CONTEXT.md"));
    const tasksExists = await fs.pathExists(path.join(root, "AGENT_TASKS.md"));
    const gitRepo = await simpleGit(root).checkIsRepo().catch(() => false);

    heading("AgentShield Doctor");
    console.log(`Project: ${root}`);
    console.log(`Git repository: ${gitRepo ? pc.green("yes") : pc.yellow("no")}`);
    console.log(`Config loaded: ${pc.green("yes")} (${config.protectedPaths.length} protected paths)`);
    console.log(`Context file: ${contextExists ? pc.green("yes") : pc.yellow("missing")}`);
    console.log(`Tasks file: ${tasksExists ? pc.green("yes") : pc.yellow("missing")}`);
    console.log("");
    console.log(pc.bold("Suggested action:"));
    if (!contextExists || !tasksExists) {
      console.log("- Run: agentshield init");
    } else if (!gitRepo) {
      console.log("- Run this inside a git repository to enable diff analysis.");
    } else {
      console.log("- Run: agentshield check --fail-on-risk");
    }
  }));

program
  .command("explain")
  .description("Explain the current risk score")
  .action(() => run(async () => explain(normalizeRoot(program.opts().cwd))));

program
  .command("revert-unrelated")
  .description("Suggest and optionally discard uncommitted edits outside active task scope; for committed work use undo-plan")
  .action(() => run(async () => revertUnrelated(normalizeRoot(program.opts().cwd))));

contractOptions(program.command("start"), false)
  .argument("[branch]", "Name of the new branch, e.g. feature/login")
  .option("--from <branch>", "Branch to start from, pushed or only on this computer; the default branch of the repository when left out")
  .option("--no-try", "Do not run the commands once on the starting code")
  .description("Start a task: create a branch from the newest default branch, record the contract, and show the approval line; asks for what is missing")
  .action((branch, options) => run(async () => startTask(normalizeRoot(program.opts().cwd), branch, options)));

program
  .command("quick")
  .option("--seconds <seconds>", "How long the commands and tests may take together", String(DEFAULT_SECONDS))
  .option("--task <taskId>", "Task to look at, when more than one is open or it is already finished")
  .description("Look for a mistake before a commit: the scope, then the commands with only the tests that use the changed code; never a verdict")
  .action((options) => run(async () => {
    process.exitCode = await quickCheck(normalizeRoot(program.opts().cwd), options);
  }));

program
  .command("finish")
  .option("--claim <claim>", "What the agent says is done; start with an acceptance command number to link it, e.g. \"1: All tests pass\" (repeatable)", collect, [])
  .option("--reason <reason>", "Why a new dependency was needed, e.g. \"zod: validates the form\" (repeatable)", collect, [])
  .option("-m, --message <message>", "Commit message; the task scope when left out")
  .option("--task <taskId>", "Task to finish, when the branch has more than one")
  .option("--into <branch>", "Branch the work will be merged into; the default branch of the repository when left out")
  .option("--no-push", "Only commit, and keep the work on this computer")
  .option("--yes", "Commit and push without asking")
  .description("Finish the task of this branch: check the scope, run the acceptance commands, then commit and push after you confirm")
  .action((options) => run(async () => {
    process.exitCode = await finishTask(normalizeRoot(program.opts().cwd), options);
  }));

const guard = program.command("guard")
  .description("Stop Claude Code and Codex when they edit a file outside the task; shows whether it is on")
  .action(() => run(showGuard));

for (const state of ["on", "off"] as const) {
  guard
    .command(state)
    .option("--agent <agent>", "Only this agent: claude or codex; every agent found on this computer when left out", readAgent)
    .description(state === "on" ? "Add AgentShield to the settings of the agents on this computer" : "Remove AgentShield from those settings")
    .action((options) => run(() => switchGuard(state, options.agent)));
}

guard
  .command("hook", { hidden: true })
  .description("Called by the agent, not by you: reads one event and answers it")
  .action(() => run(answerHook));

const github = program.command("github")
  .description("Write the workflows that check every pull request on GitHub, and show the settings to make there; run it again after an update of AgentShield")
  .action(() => run(() => setUpGithub(normalizeRoot(program.opts().cwd))));

for (const name of GITHUB_CHECKS) {
  github
    .command(name, { hidden: true })
    .description("Called by the workflows, not by you")
    .action(() => run(async () => {
      process.exitCode = await runGithubCheck(normalizeRoot(program.opts().cwd), name);
    }));
}

const task = program.command("task").description("Manage AgentShield task locks");

contractOptions(task.command("create"), true)
  .option("--replaces <code>", "Approval code of an earlier task; the new task keeps its starting point, so the work done since then is still measured")
  .description("Create an active task")
  .action((options) => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    const config = await loadConfig(root);
    const replaced = options.replaces && findApprovedTask(await listTasks(root), config, options.replaces);
    if (options.replaces && !replaced) {
      throw new Error(UNMATCHED_APPROVAL);
    }
    const created = await createTask(root, readContract(options), config, replaced);
    printCreatedTask(created);
    if (replaced) {
      console.log(`Replaces: ${replaced.id}. Use only the new code from now on.`);
    }
    if (!created.baseCommit) {
      console.log(pc.yellow("No commit found. Committed changes will not be measured for this task."));
    }
    const code = approvalCode(created, config);
    console.log("");
    console.log(`Approval code: ${code}`);
    console.log("Keep this code where the agent cannot change it. It is not a secret, and it is not shown again.");
    console.log("Pass it to check and report with --approved.");
    await printApprovalLine(root, code, Boolean(replaced));
  }));

task
  .command("list")
  .description("List tasks and overlap warnings")
  .action(() => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    const tasks = await listTasks(root);
    printTasks(tasks, detectTaskOverlaps(tasks));
  }));

task
  .command("resolve")
  .description("Settle a merge conflict in AGENT_TASKS.md by keeping the task records of both branches")
  .action(() => run(async () => {
    await resolveTaskConflict(normalizeRoot(program.opts().cwd));
    console.log("AGENT_TASKS.md holds the records of both branches and is staged. Resolve any other conflict, then commit.");
  }));

task
  .command("complete")
  .argument("<taskId>", "Task id")
  .option("--claim <claim>", "Completion claim; prefix with an acceptance command number to link it, e.g. \"1: All tests pass\" (repeatable)", collect, [])
  .option("--reason <reason>", "Why a file outside the scope or a new dependency was needed, e.g. \"src/api.ts: the form calls it\"; shown as the agent's word, not as evidence (repeatable)", collect, [])
  .description("Run the task's acceptance commands, check completion claims, and close the task if every command passes")
  .action((taskId, options) => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    const result = await verifyAndCompleteTask(root, taskId, options.claim, {
      config: await loadConfig(root),
      reasons: options.reason.map((value: string) => requireReason(value, "--reason"))
    });
    heading("AgentShield Task Complete");
    if (!result) {
      console.log(`Task not found: ${taskId}`);
      process.exitCode = 1;
      return;
    }
    const missingTests = await findLeftOutTests(root, result);
    printTaskOutcome(result, missingTests);
    process.exitCode = completionExitCode(result.evidence ?? []);
    if (missingTests.length) {
      process.exitCode = 1;
    }
  }));

program
  .command("report")
  .argument("[taskId]", "Task id; not needed with --approved")
  .option("--json", "Print JSON instead of Markdown")
  .option("--out <directory>", "Write <taskId>.json and <taskId>.md to this directory")
  .option("--approved <code>", "Approval code from task create; runs the acceptance commands again and is needed for an accepted verdict")
  .option("--skip-ignored-files", "Do not check protected files that git ignores, such as .env; for a clone other than the one the task was created in")
  .option("--target <ref>", `${TARGET_OPTION}, and tasks merged there in the meantime are checked again`)
  .option("--try-minutes <minutes>", "How long to try whether a test notices each change; a change that was not tried is missing evidence", readMinutes, DEFAULT_MINUTES)
  .option("--require-accepted", "Exit with code 2 when the verdict is rejected, 1 when evidence is insufficient")
  .description("Build the decision report for one task")
  .action((taskId, options) => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    const config = await loadConfig(root);
    const report = await createReport(root, config, taskId, options.approved, options).catch((error) => {
      if (!(error instanceof ApprovalError)) throw error;
      console.error(pc.red(error.message));
      process.exitCode = 2;
      return undefined;
    });
    if (!report) return;
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const markdown = renderReportMarkdown(report);

    if (options.out) {
      const directory = path.resolve(options.out);
      const base = path.join(directory, report.task.id.replace(/[^\w.-]/g, "_"));
      await fs.outputFile(`${base}.json`, json, "utf8");
      await fs.outputFile(`${base}.md`, markdown, "utf8");
      console.error(`Verdict: ${report.verdict}. Wrote ${base}.json and ${base}.md`);
    } else {
      console.log((options.json ? json : markdown).trimEnd());
    }
    if (options.requireAccepted && report.verdict !== "accepted") {
      process.exitCode = report.verdict === "rejected" ? 2 : 1;
    }
  }));

program
  .command("combine")
  .argument("<branches...>", "Branches to merge in a temporary copy")
  .requiredOption("--into <ref>", "Branch they will be merged into, e.g. origin/main")
  .option("--approved <code>", "Approval code of a task on one of the branches; its acceptance commands run on the combined code (repeatable)", collect, [])
  .option("--json", "Print JSON instead of Markdown")
  .description("Check whether the work on several branches still holds when it is merged together; exits with 2 on a conflict and 1 when evidence is missing")
  .action((branches, options) => run(async () => {
    const result = await combineBranches(normalizeRoot(program.opts().cwd), { branches, into: options.into, approvals: options.approved });
    console.log((options.json ? JSON.stringify(result, null, 2) : renderCombination(result)).trimEnd());
    process.exitCode = combinationExitCode(result);
  }));

program
  .command("premerge")
  .argument("<branch>", "Branch that is about to be merged, without the name of the remote")
  .requiredOption("--into <ref>", "Branch it will be merged into, e.g. origin/main; the other branches are looked up in the same place")
  .requiredOption("--approvals <file>", "File with one \"<branch> <approval code>\" line for each open task, as in AGENTSHIELD_APPROVALS")
  .option("--json", "Print JSON instead of Markdown")
  .description("Try a branch together with each other open branch, one at a time, before any of them is merged; exits with 2 on a conflict and 1 when evidence is missing")
  .action((branch, options) => run(async () => {
    const approvals = await fs.readFile(path.resolve(options.approvals), "utf8");
    const result = await checkBeforeMerge(normalizeRoot(program.opts().cwd), { branch, into: options.into, approvals });
    console.log((options.json ? JSON.stringify(result, null, 2) : renderPremerge(result)).trimEnd());
    process.exitCode = premergeExitCode(result);
  }));

program
  .command("undo-plan")
  .argument("<taskId>", "Task whose committed work should be undone")
  .requiredOption("--from <ref>", "Branch that holds the work, e.g. origin/main; the commands in its task records are run")
  .option("--with <branch>", "Open branch that must still work after the undo (repeatable)", collect, [])
  .option("--approved <code>", "Approval code of a task on a --with branch; its acceptance commands run after the undo (repeatable)", collect, [])
  .option("--also <taskId>", "Another task that may be undone together with this one (repeatable)", collect, [])
  .option("--commit <sha>", "Commit that belongs to the work, when the history does not show it; name all of them (repeatable)", collect, [])
  .option("--json", "Print JSON instead of Markdown")
  .description("Check in a temporary copy whether one task can be undone without breaking other work, and print the commands for it; exits with 2 when it cannot and 1 when that is not known")
  .action((taskId, options) => run(async () => {
    const plan = await planUndo(normalizeRoot(program.opts().cwd), {
      task: taskId, from: options.from, also: options.also, commits: options.commit, branches: options.with, approvals: options.approved
    });
    console.log((options.json ? JSON.stringify(plan, null, 2) : renderUndoPlan(plan)).trimEnd());
    process.exitCode = undoExitCode(plan);
  }));

program
  .command("protected")
  .description("Show protected file warnings for the current diff")
  .action(() => run(async () => {
    const root = normalizeRoot(program.opts().cwd);
    printProtectedWarnings(await checkChanges(root, await loadConfig(root)));
  }));

// Only without a command, so that a mistyped one still gets an error and a suggestion.
const given = program.parseOptions(process.argv.slice(2));
if (!given.operands.length && !given.unknown.length) {
  program.action(() => run(async () => {
    process.exitCode = await guide(normalizeRoot(program.opts().cwd), () => program.outputHelp());
  }));
}

export const finished = program.parseAsync(process.argv);
