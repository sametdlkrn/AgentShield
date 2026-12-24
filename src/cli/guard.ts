import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { InvalidArgumentError } from "commander";
import pc from "picocolors";
import { AgentEvent, judgeEdit, judgeStop } from "../core/guard";
import { heading } from "./output";
import { commandName } from "./start";

type AgentName = "claude" | "codex";

interface Agent {
  title: string;
  /** Folder with the user's settings. The agent is taken as installed when it exists. */
  folder: () => string;
  file: string;
  /** Tools of the agent that change a file. */
  editTools: string;
  hint: string;
}

const AGENTS: Record<AgentName, Agent> = {
  claude: {
    title: "Claude Code",
    folder: () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    file: "settings.json",
    editTools: "Edit|MultiEdit|Write|NotebookEdit",
    hint: "Start Claude Code again if it is running."
  },
  codex: {
    title: "Codex",
    folder: () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    file: "hooks.json",
    editTools: "apply_patch",
    hint: "Codex does not use it until you allow it: start Codex, enter /hooks and trust the two AgentShield hooks."
  }
};

interface Group { matcher?: string; hooks?: { command?: unknown }[] }
type Settings = Record<string, unknown> & { hooks?: Record<string, Group[]> };

const CALL = "guard hook";
const isOurs = (command: unknown): command is string =>
  typeof command === "string" && command.startsWith("node \"") && command.endsWith(`/cli.js" ${CALL}`);

/** Starts with a plain "node", because that reads the same in sh, cmd.exe and PowerShell. */
export function hookCommand(folder = path.resolve(__dirname, "..")): string {
  const script = path.join(folder, "cli.js").replace(/\\/g, "/");
  if (/["$`%]/.test(script)) {
    throw new Error(`AgentShield is installed in a folder whose name a terminal would misread: ${script}`);
  }
  return `node "${script}" ${CALL}`;
}

export function readAgent(value: string): AgentName {
  if (!Object.keys(AGENTS).includes(value)) {
    throw new InvalidArgumentError("Use claude or codex.");
  }
  return value as AgentName;
}

const settingsFile = (agent: Agent) => path.join(agent.folder(), agent.file);

async function readSettings(file: string): Promise<Settings> {
  if (!(await fs.pathExists(file))) return {};
  const content = (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "");
  const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  try {
    const settings = content.trim() ? JSON.parse(content) : {};
    const groups = Object.values(settings.hooks ?? {});
    if (isObject(settings) && isObject(settings.hooks ?? {}) && groups.every((group) => Array.isArray(group) && group.every(isObject))) {
      return settings;
    }
  } catch {
    // Said below, together with a file of another shape.
  }
  throw new Error(`${file} could not be read as settings, so it was left as it is. Repair it, then try again.`);
}

/** The settings without AgentShield's own entries. Everything else keeps its place. */
function withoutGuard(settings: Settings): Settings {
  const hooks = Object.entries(settings.hooks ?? {}).flatMap(([event, groups]): [string, Group[]][] => {
    const kept = groups.flatMap((group) => {
      const others = group.hooks?.filter((hook) => !isOurs(hook.command));
      return others?.length === group.hooks?.length ? [group] : others?.length ? [{ ...group, hooks: others }] : [];
    });
    return kept.length || !groups.length ? [[event, kept]] : [];
  });
  const { hooks: _, ...rest } = settings;
  return hooks.length ? { ...rest, hooks: Object.fromEntries(hooks) } : rest;
}

function withGuard(settings: Settings, agent: Agent): Settings {
  const others = withoutGuard(settings);
  const hooks = [{ type: "command", command: hookCommand(), timeout: 60 }];
  return {
    ...others,
    hooks: {
      ...others.hooks,
      PreToolUse: [...others.hooks?.PreToolUse ?? [], { matcher: agent.editTools, hooks }],
      Stop: [...others.hooks?.Stop ?? [], { hooks }]
    }
  };
}

async function chooseAgents(wanted?: AgentName): Promise<Agent[]> {
  if (wanted) return [AGENTS[wanted]];
  const found = await Promise.all(Object.values(AGENTS).map(async (agent) => (await fs.pathExists(agent.folder()) ? [agent] : [])));
  if (!found.flat().length) {
    throw new Error("Neither Claude Code nor Codex was found for your user account. Name one with --agent claude or --agent codex.");
  }
  return found.flat();
}

export async function switchGuard(state: "on" | "off", wanted?: AgentName): Promise<void> {
  const agents = await chooseAgents(wanted);
  heading("AgentShield Guard");
  for (const agent of agents) {
    const file = settingsFile(agent);
    const before = await readSettings(file);
    const after = state === "on" ? withGuard(before, agent) : withoutGuard(before);
    // An unchanged file is not written again, so that Codex keeps your permission.
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await fs.outputFile(file, `${JSON.stringify(after, null, 2)}\n`, "utf8");
    }
    console.log(`${agent.title}: ${state} (${file})`);
    if (state === "on") console.log(`  ${agent.hint}`);
  }
  if (state === "on") {
    console.log("");
    console.log("While a task is active, an edit outside it is stopped, and the agent is told why. Without a task nothing changes.");
    console.log("Changes made from the terminal are not stopped. The report still decides.");
  }
}

export async function showGuard(): Promise<void> {
  heading("AgentShield Guard");
  for (const agent of Object.values(AGENTS)) {
    const settings = await readSettings(settingsFile(agent));
    const called = (event: string) => (settings.hooks?.[event] ?? []).flatMap((group) => group.hooks ?? []).map((hook) => hook.command).filter(isOurs);
    const commands = [...called("PreToolUse"), ...called("Stop")];
    const scripts = await Promise.all(commands.map((command) => fs.pathExists(command.slice("node \"".length, -`" ${CALL}`.length))));
    const state = !commands.length
      ? "off"
      : commands.length === 2 && scripts.every(Boolean) ? pc.green("on") : pc.yellow(`broken, repair it with: ${commandName()} guard on`);
    console.log(`${agent.title}: ${state}`);
  }
  console.log("");
  console.log(`Switch it with: ${commandName()} guard on, or ${commandName()} guard off`);
  console.log("For Codex this shows only the settings. Whether you allowed the hooks is shown in Codex under /hooks.");
}

/** Answers one event of the agent. Printing nothing lets the agent go on. */
export async function answerHook(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AgentEvent;
  if (event.hook_event_name === "PreToolUse") {
    const reason = await judgeEdit(event);
    if (reason) {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
      }));
    }
  } else if (event.hook_event_name === "Stop") {
    const reason = await judgeStop(event);
    if (reason) console.log(JSON.stringify({ decision: "block", reason }));
  }
}
