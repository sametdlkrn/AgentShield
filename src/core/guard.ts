import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
import { loadConfig } from "../config/config";
import { gitLayout, userGit } from "../git/workingTree";
import { toPosixPath } from "../utils/paths";
import { ignoredFileChanges, isGuarded } from "./ignoredFiles";
import { ownFiles, TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { isExplicitlyAllowed } from "./report";
import { checkChanges, isVerified } from "./risk";
import { readShellChanges, ShellChange } from "./shellChanges";
import { detectUnrelatedFiles, parseTasks } from "./tasks";
import { AgentShieldConfig, AgentTask } from "./types";

/** The part of an agent's event that AgentShield reads. Claude Code and Codex use the same names. */
export interface AgentEvent {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  /** Sent only by Codex. */
  turn_id?: string;
  tool_input?: { file_path?: unknown; notebook_path?: unknown; command?: unknown };
  /** True when the agent is already going on because a hook asked it to. */
  stop_hook_active?: boolean;
}

interface Project {
  root: string;
  tasks: AgentTask[];
}

/** The nearest folder with a task file, and the repository around it. */
async function locate(folder: string): Promise<{ project?: string; repository?: string }> {
  let project: string | undefined;
  for (let current = folder; ; current = path.dirname(current)) {
    if (!project && await fs.pathExists(path.join(current, TASKS_FILE))) project = current;
    if (await fs.pathExists(path.join(current, ".git"))) return { project, repository: current };
    if (current === path.dirname(current)) return {};
  }
}

/** The project with its active tasks. Undefined when no task is active, because then nothing is limited. */
async function readProject(root: string | undefined): Promise<Project | undefined> {
  if (!root) return undefined;
  const tasks = parseTasks(await fs.readFile(path.join(root, TASKS_FILE), "utf8")).filter((task) => task.status === "active");
  return tasks.length ? { root, tasks } : undefined;
}

/** Where a path really is. The file, and folders above it, may not exist yet. */
async function realPath(target: string): Promise<string> {
  let missing = "";
  for (let current = target; current !== path.dirname(current); current = path.dirname(current)) {
    const found = await fs.realpath(current).catch(() => undefined);
    if (found) return path.join(found, missing);
    missing = path.join(path.basename(current), missing);
  }
  return target;
}

/** Files that an edit is about to change. Codex sends the text of a patch, Claude Code the name of one file. */
export function editedFiles(event: AgentEvent): string[] {
  const { file_path: file, notebook_path: notebook, command } = event.tool_input ?? {};
  const named = [file, notebook].filter((item): item is string => typeof item === "string" && item !== "");
  const patched = typeof command === "string"
    ? [...command.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((match) => match[1])
    : [];
  return [...named, ...patched];
}

export const isTerminal = (event: AgentEvent) => event.tool_name === "Bash" || event.tool_name === "PowerShell";

/** Codex also calls the terminal "Bash", but on Windows it uses PowerShell. Only Codex sends a turn_id. */
const usesPowerShell = (event: AgentEvent) =>
  event.tool_name === "PowerShell" || (process.platform === "win32" && event.turn_id !== undefined);

/** True for a file that the check does not see either, because a .gitignore covers it. */
async function isLeftOut(root: string, file: string, config: AgentShieldConfig): Promise<boolean> {
  if (isGuarded(file, config)) return false;
  // Prints "<source>:<line>:<pattern>", also for a pattern with "!" that takes the file back in.
  const rule = await userGit(root)(["check-ignore", "-v", "--", file]).catch(() => "");
  return /^(?:[^:]*\/)?\.gitignore:\d+:(?!!)/.test(rule);
}

const quoted = (tasks: AgentTask[]) => tasks.map((task) => `"${task.scope}"`).join(", ");
const allowedBy = (tasks: AgentTask[]) => [...new Set(tasks.flatMap((task) => task.allowedFiles))];
const lacksPermission = (file: string, tasks: AgentTask[], config: AgentShieldConfig) =>
  matchesAnyPath(file, config.protectedPaths) && !tasks.some((task) => isExplicitlyAllowed(file, task.allowedFiles, config.protectedPaths));

interface Place {
  project: Project;
  /** Relative to the project. */
  name: string;
  config: AgentShieldConfig;
}

/** Where a file belongs, or undefined when no active task limits it. */
async function placeOf(file: string, cwd: string, folder = path.dirname(file)): Promise<Place | undefined> {
  const [near, here] = await Promise.all([locate(folder), realPath(cwd).then(locate)]);
  const project = await readProject(near.project) ?? (near.repository === here.repository ? await readProject(here.project) : undefined);
  return project && { project, name: toPosixPath(path.relative(project.root, file)), config: await loadConfig(project.root) };
}

async function judgeFile({ project: { root, tasks }, name, config }: Place): Promise<string | undefined> {
  if (name === TASKS_FILE) {
    return `${name} holds the task that the user approved. Only AgentShield's own commands change it.`;
  }
  if (ownFiles.includes(name) || matchesAnyPath(name, config.ignorePaths)) {
    return undefined;
  }
  if (detectUnrelatedFiles([name], tasks).length) {
    return await isLeftOut(root, name, config)
      ? undefined
      : `${name} is outside the task ${quoted(tasks)}. The task allows: ${allowedBy(tasks).join(", ")}.`;
  }
  return lacksPermission(name, tasks, config)
    ? `${name} is a protected file, and the task ${quoted(tasks)} does not name it.`
    : undefined;
}

async function findProblem(target: string, cwd: string): Promise<string | undefined> {
  const place = await placeOf(await realPath(path.resolve(cwd, target)), cwd);
  return place && judgeFile(place);
}

/**
 * A new file may go, because that is how an agent takes back what it should not have made. So only files count that
 * were there when the task started: those in the commit, and protected ones that git ignores.
 */
async function findDeletionProblems(target: string, cwd: string): Promise<string[]> {
  // Deleting a link leaves the file alone that it points to.
  const file = path.join(await realPath(path.dirname(target)), path.basename(target));
  const isFolder = (await fs.lstat(file).catch(() => undefined))?.isDirectory();
  const place = await placeOf(file, cwd, isFolder ? file : undefined);
  if (!place) return [];
  const { project: { root, tasks }, name, config } = place;
  const { topLevel, prefix } = await gitLayout(root);
  const inside = path.posix.normalize(`${prefix}${name}`).replace(/\/$/, "");
  // Fails before the first commit.
  const listed = await userGit(topLevel)(["ls-tree", "-r", "-z", "--name-only", tasks[0].baseCommit ?? "HEAD", ...(inside === "." || !inside ? [] : ["--", inside])]).catch(() => "");
  const committed = listed.split("\0").filter(Boolean).map((item) => path.posix.relative(prefix, item));
  const mayGo = committed.length || !isGuarded(name, config) || !(await fs.pathExists(file))
    || (await Promise.all(tasks.map((task) => ignoredFileChanges(root, config, task)))).flat().some((change) => change.path === name && change.status === "A");
  const problems = await Promise.all([...committed, ...(mayGo ? [] : [name])].map((item) => judgeFile({ ...place, name: item })));
  return problems.filter((item): item is string => item !== undefined);
}

async function findChangeProblems({ how, path: target, sources }: ShellChange, cwd: string): Promise<string[]> {
  if (how === "delete") return findDeletionProblems(target, cwd);
  // An existing file keeps its content.
  if (how === "create" && await fs.pathExists(target)) return [];
  const isFolder = async (file: string) => (await fs.stat(file).catch(() => undefined))?.isDirectory() ?? false;
  const goesInside = sources && await isFolder(target);
  const written = sources
    // What a copied folder holds is compared after the command.
    ? (await Promise.all(sources.map(async (source) => (source === undefined || await isFolder(source)
      ? []
      : [goesInside ? path.join(target, path.basename(source)) : target])))).flat()
    : [target];
  return (await Promise.all(written.map((file) => findProblem(file, cwd)))).filter((item): item is string => item !== undefined);
}

const MOST_NAMED = 10;

function listProblems(problems: string[]): string[] {
  const more = problems.length - MOST_NAMED;
  return [...problems.slice(0, MOST_NAMED).map((item) => `- ${item}`), ...(more > 0 ? [`- and ${more} more`] : [])];
}

/** Codex may not write to .git, so "git restore" fails there. The second way only changes the file itself. */
const HOW_TO_UNDO = "To take back your own change to a file that had no other uncommitted changes, use `git restore <file>`, " +
  "or `git diff HEAD -- <file> | git apply -R` if git may not write to its folder. A new file of yours can be deleted.";

/** Why a terminal command must not run, as far as its text shows which files it changes. */
export async function judgeCommand(event: AgentEvent): Promise<string | undefined> {
  const cwd = event.cwd ?? process.cwd();
  const { command } = event.tool_input ?? {};
  if (typeof command !== "string") return undefined;
  const changes = readShellChanges(command, cwd, usesPowerShell(event) ? "ps" : "sh");
  const problems: string[] = [];
  // One after another: a command names few files, and most of these questions start git.
  for (const change of changes) problems.push(...await findChangeProblems(change, cwd));
  const found = [...new Set(problems)];
  return found.length
    ? [
      "AgentShield stopped this command before it ran. Nothing was changed.",
      ...listProblems(found),
      "Go on within the task. If you cannot finish without this change, do not make it another way, for example with a script. " +
      "Tell the user which file you need and why. Only the user can widen the task.",
      `Put temporary files in the temporary folder of the system. ${HOW_TO_UNDO}`
    ].join("\n")
    : undefined;
}

/** Why an edit must not happen, or undefined when nothing speaks against it. */
export async function judgeEdit(event: AgentEvent): Promise<string | undefined> {
  const cwd = event.cwd ?? process.cwd();
  const problems = await Promise.all(editedFiles(event).map((file) => findProblem(file, cwd)));
  const found = [...new Set(problems.filter((item): item is string => item !== undefined))];
  return found.length
    ? [
      "AgentShield stopped this edit. Nothing was changed.",
      ...found.map((item) => `- ${item}`),
      "Go on within the task. If you cannot finish without this change, do not make it another way, for example from the terminal. " +
      "Tell the user which file you need and why. Only the user can widen the task."
    ].join("\n")
    : undefined;
}

interface Finding {
  kind: "outside" | "guarded" | "package" | "record";
  name: string;
}

/** What `report` would not accept, apart from the commands. Undefined when no task is active. */
async function compareWithTask(event: AgentEvent): Promise<{ project: Project; findings: Finding[] } | undefined> {
  const project = await readProject((await locate(await realPath(event.cwd ?? process.cwd()))).project);
  if (!project) return undefined;

  const { root, tasks } = project;
  const config = await loadConfig(root);
  const result = await checkChanges(root, config);
  if (!isVerified(result)) {
    throw new Error(`The changes could not be checked: ${result.gitError ?? "this is not a git repository"}`);
  }
  const outside = result.unrelatedFiles;
  const guarded = result.changedFiles.map((file) => file.path).filter((file) => !outside.includes(file) && lacksPermission(file, tasks, config));
  const all = (kind: Finding["kind"], names: string[]) => names.map((name): Finding => ({ kind, name }));
  return {
    project,
    // The packages are always set while a task is active.
    findings: [...all("outside", outside), ...all("guarded", guarded), ...all("package", result.unapprovedDependencies!), ...all("record", result.editedTaskIds)]
  };
}

function describeFindings(findings: Finding[], tasks: AgentTask[]): string[] {
  const names = (kind: Finding["kind"]) => findings.filter((item) => item.kind === kind).map((item) => item.name).join(", ");
  const [outside, guarded, packages, records] = [names("outside"), names("guarded"), names("package"), names("record")];
  return [
    ...(outside ? [`- Changed outside the task: ${outside}. The task allows: ${allowedBy(tasks).join(", ")}.`] : []),
    ...(guarded ? [`- Protected files changed that the task does not name: ${guarded}.`] : []),
    ...(packages ? [`- Dependencies added that the task does not allow: ${packages}.`] : []),
    ...(records ? [`- The task record in ${TASKS_FILE} was edited by hand: ${records}.`] : [])
  ];
}

const UNDO = "Undo what you changed there yourself. Leave changes alone that you did not make, because they may be the user's work. " +
  "If one is needed, keep it and tell the user which one and why. Only the user can widen the task.\n" + HOW_TO_UNDO;

/** What the agent was already told in this session, so that it does not hear the same after every command. */
function toldFile(root: string, event: AgentEvent): string {
  const id = createHash("sha256").update(`${root}\0${event.session_id ?? ""}`).digest("hex").slice(0, 32);
  return path.join(os.tmpdir(), `agentshield-told-${id}.json`);
}

/**
 * What the agent should hear right after a terminal command. Each change is told once, and again when the file gets
 * another content. Nobody can tell from the files who changed them, so the text does not blame the command.
 */
export async function judgeAfterCommand(event: AgentEvent): Promise<string | undefined> {
  const compared = await compareWithTask(event);
  if (!compared) return undefined;
  const { project: { root, tasks }, findings } = compared;
  const contentOf = async ({ kind, name }: Finding) => (kind === "outside" || kind === "guarded"
    ? fs.readFile(path.join(root, name)).then((content) => createHash("sha256").update(content).digest("hex"), () => "none")
    : "");
  const now = await Promise.all(findings.map(async (item): Promise<[string, string]> => [`${item.kind} ${item.name}`, await contentOf(item)]));
  const file = toldFile(root, event);
  // Without a readable note, everything is told again.
  const told = await fs.readFile(file, "utf8").then((content) => new Map<string, string>(JSON.parse(content)), () => new Map<string, string>());
  const fresh = findings.filter((_, index) => told.get(now[index][0]) !== now[index][1]);
  if (JSON.stringify([...told]) !== JSON.stringify(now)) {
    await fs.writeFile(file, JSON.stringify(now), { mode: 0o600 });
  }
  return fresh.length
    ? [
      `AgentShield compared the files with the task ${quoted(tasks)} after this command. This does not fit the task:`,
      ...describeFindings(fresh, tasks),
      UNDO
    ].join("\n")
    : undefined;
}

/**
 * What the agent should hear before it ends its turn. It is told once: when it goes on after that, it may end.
 * No test runs here. That is left to `finish` and `report`.
 */
export async function judgeStop(event: AgentEvent): Promise<string | undefined> {
  const compared = event.stop_hook_active ? undefined : await compareWithTask(event);
  if (!compared?.findings.length) return undefined;
  const { project: { tasks }, findings } = compared;
  const commands = [...new Set(tasks.flatMap((task) => task.acceptanceCommands))];
  return [
    `AgentShield compared the files with the task ${quoted(tasks)}. It would not be accepted like this:`,
    ...describeFindings(findings, tasks),
    UNDO,
    ...(commands.length ? [`These commands must also pass. AgentShield did not run them now: ${commands.join("; ")}`] : [])
  ].join("\n");
}
