import path from "node:path";
import fs from "fs-extra";
import { loadConfig } from "../config/config";
import { userGit } from "../git/workingTree";
import { toPosixPath } from "../utils/paths";
import { isGuarded } from "./ignoredFiles";
import { ownFiles, TASKS_FILE } from "./ownFiles";
import { matchesAnyPath } from "./pathMatcher";
import { isExplicitlyAllowed } from "./report";
import { checkChanges, isVerified } from "./risk";
import { detectUnrelatedFiles, parseTasks } from "./tasks";
import { AgentShieldConfig, AgentTask } from "./types";

/** The part of an agent's event that AgentShield reads. Claude Code and Codex use the same names. */
export interface AgentEvent {
  hook_event_name?: string;
  cwd?: string;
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
    const found = await fs.realpath.native(current).catch(() => undefined);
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

async function findProblem(target: string, cwd: string): Promise<string | undefined> {
  const file = await realPath(path.resolve(cwd, target));
  const [near, here] = await Promise.all([locate(path.dirname(file)), realPath(cwd).then(locate)]);
  const project = await readProject(near.project) ?? (near.repository === here.repository ? await readProject(here.project) : undefined);
  if (!project) return undefined;

  const { root, tasks } = project;
  const name = toPosixPath(path.relative(root, file));
  if (name === TASKS_FILE) {
    return `${name} holds the task that the user approved. Only AgentShield's own commands change it.`;
  }
  const config = await loadConfig(root);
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

/**
 * What the agent should hear before it ends its turn. It is told once: when it goes on after that, it may end.
 * No test runs here. That is left to `finish` and `report`.
 */
export async function judgeStop(event: AgentEvent): Promise<string | undefined> {
  if (event.stop_hook_active) return undefined;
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
  // Always set while a task is active.
  const packages = result.unapprovedDependencies!;
  const problems = [
    ...(outside.length ? [`Changed outside the task: ${outside.join(", ")}. The task allows: ${allowedBy(tasks).join(", ")}.`] : []),
    ...(guarded.length ? [`Protected files changed that the task does not name: ${guarded.join(", ")}.`] : []),
    ...(packages.length ? [`Dependencies added that the task does not allow: ${packages.join(", ")}.`] : []),
    ...(result.editedTaskIds.length ? [`The task record in ${TASKS_FILE} was edited by hand: ${result.editedTaskIds.join(", ")}.`] : [])
  ];
  if (!problems.length) return undefined;
  const commands = [...new Set(tasks.flatMap((task) => task.acceptanceCommands))];
  return [
    `AgentShield compared the files with the task ${quoted(tasks)}. It would not be accepted like this:`,
    ...problems.map((item) => `- ${item}`),
    "Undo what you changed there yourself. Leave changes alone that you did not make, because they may be the user's work. " +
    "If one is needed, keep it and tell the user which one and why. Only the user can widen the task.",
    ...(commands.length ? [`These commands must also pass. AgentShield did not run them now: ${commands.join("; ")}`] : [])
  ].join("\n");
}
