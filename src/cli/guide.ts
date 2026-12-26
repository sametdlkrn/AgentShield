import path from "node:path";
import pc from "picocolors";
import { loadConfig } from "../config/config";
import { approvalCode, EXAMPLE_CODE, normalizeApprovalCode } from "../core/approval";
import { isUnchecked } from "../core/content";
import { TASKS_FILE } from "../core/ownFiles";
import { DEFAULT_SECONDS } from "../core/quickCheck";
import { createReport } from "../core/reportCollector";
import { renderReportMarkdown } from "../core/reportMarkdown";
import { checkChanges, isVerified } from "../core/risk";
import { parseTasks } from "../core/tasks";
import { runsTestFiles } from "../core/testCommands";
import { AgentTask } from "../core/types";
import { currentBranch, findTarget, Target } from "../git/branchWork";
import { getGitChanges } from "../git/gitClient";
import { userGit } from "../git/workingTree";
import fs from "../utils/files";
import { ask, canAsk, choose, confirm } from "./ask";
import { finishTask } from "./finish";
import { setUpGithub } from "./github";
import { showGuard, switchGuard } from "./guard";
import { guideStart, printForAgent } from "./guideStart";
import { heading } from "./output";
import { quickCheck } from "./quick";
import { commandName } from "./start";

type Step = "start" | "quick" | "finish" | "report" | "text" | "again" | "setup" | "help";

interface Position {
  branch?: string;
  target: Target;
  open: AgentTask[];
  finished: AgentTask[];
}

const LISTED = 10;

/** Shows where the task stands and leads to the next step. Each step is an ordinary command, which it names. */
export async function guide(root: string, showHelp: () => void): Promise<number> {
  heading("AgentShield");
  if (!(await hasCommit(root))) {
    return 1;
  }
  if (!canAsk()) {
    const position = await findPosition(root);
    const { usual } = await describe(root, position, await pickTask(position) ?? undefined);
    const next = usual && { start: "start", quick: "quick", finish: "finish", report: `report --require-accepted --approved ${EXAMPLE_CODE}` }[usual as string];
    if (next) console.log(`Next step: ${commandName()} ${next}`);
    console.log(`In a terminal, ${commandName()} guides you through each step. ${commandName()} --help lists every command.`);
    return 0;
  }

  let result = 0;
  let looked: string | undefined;
  let picked: string | undefined;
  for (;;) {
    const position = await findPosition(root);
    const task = await pickTask(position, picked);
    if (task === null) return result;
    picked = task?.id;
    const state = await describe(root, position, task);
    const usual = state.usual === "quick" && looked === task?.id ? "finish" : state.usual;
    console.log("");
    const step = await choose(state.items, state.items.some(([name]) => name === usual) ? usual : state.usual);
    if (!step) return result;
    console.log("");
    if (step === "help") {
      showHelp();
      return result;
    }
    if (step === "setup") {
      await setUp(root);
    } else if (step === "start") {
      if (await guideStart(root)) {
        printForAgent((await findPosition(root)).open.at(-1)!);
        return 0;
      }
    } else if (step === "text") {
      printForAgent(task!);
      return result;
    } else if (step === "quick") {
      result = await quickCheck(root, { seconds: String(DEFAULT_SECONDS), task: task!.id });
      looked = result === 0 ? task!.id : undefined;
    } else if (step === "finish") {
      result = await finish(root, position, task!);
      if (result) return result;
    } else if (step === "report") {
      return report(root, task!);
    }
    console.log("");
  }
}

async function hasCommit(root: string): Promise<boolean> {
  const git = userGit(root);
  const isRepository = await git(["rev-parse", "--git-dir"]).then(() => true, () => false);
  if (isRepository && await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then(() => true, () => false)) {
    return true;
  }
  console.log(isRepository ? "This git repository has no commit yet." : `This folder is not a git repository: ${root}`);
  console.log("AgentShield compares the agent's work with the last state you saved in git.");
  console.log(isRepository ? "Save the present state first:" : "Go to the folder of your project. If it does not use git yet, save its present state first:");
  [...(isRepository ? [] : ["git init -b main"]), "git add .", "git commit -m \"First version\""].forEach((line) => console.log(`  ${line}`));
  console.log(`Then run this again: ${commandName()}`);
  return false;
}

/** Reads the records only. Looking around must not create a file. */
async function findPosition(root: string): Promise<Position> {
  const target = await findTarget(root, undefined, "--into").catch((error: Error) => {
    throw new Error(`${error.message}\nTo name the branch yourself, use: ${commandName()} start --from <branch>, and at the end ${commandName()} finish --into <branch>`);
  });
  const branch = await currentBranch(root);
  const tasks = parseTasks(await fs.readFile(path.join(root, TASKS_FILE), "utf8").catch(() => ""));
  const merged = new Set((await userGit(root)(["show", `${target.ref}:./${TASKS_FILE}`]).then(parseTasks, () => [])).map((task) => task.id));
  const own = tasks.filter((task) => !merged.has(task.id));
  return {
    branch,
    target,
    open: (branch === target.name ? tasks : own).filter((task) => task.status === "active"),
    finished: own.filter((task) => task.status !== "active")
  };
}

/** Returns null when the user stops instead of choosing one. */
async function pickTask({ open, finished }: Position, picked?: string): Promise<AgentTask | null | undefined> {
  // The newest finished one: earlier ones on this branch were replaced or already looked at.
  if (open.length < 2 || !canAsk()) return open.at(-1) ?? finished.at(-1);
  const known = open.find((task) => task.id === picked);
  if (known) return known;
  console.log("Several tasks are open. Which one?");
  const id = await choose(open.map((task): [string, string] => [task.id, `${task.scope} (${task.id})`]), open.at(-1)!.id);
  console.log("");
  return open.find((task) => task.id === id) ?? null;
}

/** Prints the state in a few lines and returns what fits it. `usual` is the step that Enter stands for. */
async function describe(root: string, position: Position, task: AgentTask | undefined): Promise<{ items: [Step, string][]; usual?: Step }> {
  const { branch, target } = position;
  const more: [Step, string][] = [["setup", "Set up more protection: stop agents while they work, check pull requests on GitHub"], ["help", "Show every command"]];
  console.log(`Branch: ${branch ?? "none"}`);
  if (!task) {
    console.log("No task is open here.");
    console.log("Before an agent starts, write down what it may change and how you will know that the work is right.");
    return { items: [["start", "Start a task"], ...more], usual: "start" };
  }

  console.log(`Task: ${task.scope}`);
  const config = await loadConfig(root);
  if (task.status !== "active") {
    const waiting = await hasUndelivered(root, position);
    console.log(`It is finished: your commands passed.${waiting ? " Some of the work is not committed or pushed yet." : ""}`);
    console.log("Whether to merge it is decided by the report, which also uses the tests from before the task.");
    return {
      items: [["report", "Get the verdict"], ...(waiting ? [["finish", "Commit and push the rest"] as [Step, string]] : []), ["start", "Start another task"], ...more],
      usual: waiting ? "finish" : "report"
    };
  }

  const change = await checkChanges(root, config, [approvalCode(task, config)]);
  if (!isVerified(change)) {
    throw new Error(`The changes could not be checked: ${change.gitError}`);
  }
  const files = change.changedFiles.filter((file) => !isUnchecked(file, config)).map((file) => file.path);
  if (!files.length) {
    console.log("No file has changed yet, so it is the agent's turn. Come back when it says it is done.");
    return { items: [["text", "Show the text for the agent"], ["again", "Look again"], ...more] };
  }
  console.log(`Changed: ${list(files)}`);
  if (change.unrelatedFiles.length) {
    console.log(pc.yellow(`The task does not allow: ${list(change.unrelatedFiles)}`));
    console.log("Let the agent undo these changes, or move them. The task cannot be finished before that.");
    console.log(`To allow them instead, record the task again with all its options: ${commandName()} task create --replaces <your approval code> ...`);
    return { items: [["again", "Look again"], ["quick", "Look for a mistake anyway"], ...more] };
  }
  const items: [Step, string][] = [["quick", "Look for a mistake, in about a minute (no verdict)"]];
  if (branch && branch !== target.name) {
    items.push(["finish", "The agent says it is done: run every command, then commit"]);
  } else {
    console.log(`This task was recorded on ${branch ?? "no branch"}, where nothing can be committed for you. Close it with: ${commandName()} task complete ${task.id} --claim "1: All tests pass"`);
  }
  return { items: [...items, ["text", "Show the text for the agent"], ...more], usual: "quick" };
}

const list = (files: string[]) => `${files.slice(0, LISTED).join(", ")}${files.length > LISTED ? `, and ${files.length - LISTED} more` : ""}`;

async function hasUndelivered(root: string, { branch, target }: Position): Promise<boolean> {
  if (!branch || branch === target.name) return false;
  const { changedFiles } = await getGitChanges(root, null, undefined, { withText: false });
  if (changedFiles.length) return true;
  if (!target.remote) return false;
  const unpushed = await userGit(root)(["rev-list", "--count", `refs/remotes/${target.remote}/${branch}..HEAD`]).catch(() => undefined);
  // A branch that was never pushed was kept here on purpose.
  return unpushed !== undefined && Number(unpushed) > 0;
}

async function finish(root: string, { target }: Position, task: AgentTask): Promise<number> {
  const claim = task.status === "active" ? await askClaims(root, task) : [];
  let push = true;
  if (target.remote) {
    console.log("Where should the work go when everything passes?");
    const place = await choose([["push", `Commit and push to ${target.remote}`], ["keep", "Only commit, and keep it on this computer"]], "push");
    if (!place) return 1;
    push = place === "push";
  }
  console.log("");
  return finishTask(root, { claim, reason: [], task: task.id, push });
}

/** The agent's words stay the agent's. The user only says which command shows them. */
async function askClaims(root: string, task: AgentTask): Promise<string[]> {
  const { acceptanceCommands: commands } = task;
  const found = (await Promise.all(commands.map((command) => runsTestFiles(root, command)))).indexOf(true);
  const tests = Math.max(found, 0) + 1;
  const usual = found < 0 ? "The work is done" : "All tests pass";
  console.log(`What does the agent say is done? One thing per line. Enter alone stands for: ${usual}`);
  const claims: string[] = [];
  for (;;) {
    const answer = await ask(claims.length ? "Another one, or Enter to go on: " : "> ");
    if (!answer && claims.length) return claims;
    const text = answer || usual;
    if (/^\d+: /.test(text) || !commands.length) {
      claims.push(text);
    } else if (!answer || commands.length === 1) {
      claims.push(`${tests}: ${text}`);
    } else {
      console.log("Which command shows it?");
      const number = await choose(commands.map((command, index): [string, string] => [String(index + 1), command]), String(tests));
      if (number) claims.push(`${number}: ${text}`);
    }
    if (!answer) return claims;
  }
}

async function report(root: string, task: AgentTask): Promise<number> {
  const config = await loadConfig(root);
  console.log("The report runs your commands several times, also with the tests from before the task. With slow tests this can take many minutes.");
  let code: string | undefined;
  for (;;) {
    const answer = await ask("Approval code that you kept when the task started, or Enter if you do not have it: ");
    if (!answer) break;
    try {
      // The whole line for GitHub, "<branch> <code>", works too.
      code = normalizeApprovalCode(answer.split(/[\s:]+/).at(-1)!);
      break;
    } catch (error) {
      console.log((error as Error).message);
    }
  }
  if (!code) {
    console.log(pc.yellow("Without the code nothing is run again, and the verdict cannot be ACCEPTED. The code is not shown a second time."));
  }
  const result = await createReport(root, config, code ? undefined : task.id, code);
  const [short, details] = renderReportMarkdown(result).split(/^(?=# Details$)/m);
  console.log("");
  console.log(short.trimEnd());
  console.log("");
  if (await confirm("Show the details too?")) console.log(details.trimEnd());
  console.log(`The same report again: ${commandName()} report --require-accepted --approved ${EXAMPLE_CODE}, with your own code in place of the example code.`);
  return { accepted: 0, rejected: 2, insufficient_evidence: 1 }[result.verdict];
}

async function setUp(root: string): Promise<void> {
  const step = await choose([
    ["guard", "Stop Claude Code and Codex when they change a file outside the task"],
    ["state", "Show whether that is on"],
    ["github", "Check every pull request on GitHub"]
  ]);
  console.log("");
  if (step === "guard") {
    console.log("This adds AgentShield to the settings of the agents on this computer. It works in every project, and does nothing where no task is open.");
    if (await confirm("Add it?")) await switchGuard("on");
  } else if (step === "state") {
    await showGuard();
  } else if (step === "github") {
    console.log("This writes two workflows and a file with rules into this project, and shows the settings to make on GitHub.");
    if (await confirm("Write them?")) await setUpGithub(root);
  }
}
