import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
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
  /** What the user has to do before the agent uses the settings. */
  steps: string[];
}

const AGENTS: Record<AgentName, Agent> = {
  claude: {
    title: "Claude Code",
    folder: () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    file: "settings.json",
    editTools: "Edit|MultiEdit|Write|NotebookEdit",
    steps: ["Start Claude Code again if it is running."]
  },
  codex: {
    title: "Codex",
    folder: () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    file: "hooks.json",
    editTools: "apply_patch",
    steps: [
      "Codex stops nothing until you trust the two AgentShield hooks. The desktop app may not ask you to.",
      "In the desktop app: open Settings > Hooks. Entering /hooks in the chat does nothing there.",
      "In the terminal: start codex and enter /hooks. If the app shows no hooks, do it this way, then start the app again."
    ]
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
/** Written when the agent asks about an edit. Only this shows that it really uses the settings, whatever they say. */
const callFile = (agent: Agent) => path.join(agent.folder(), "agentshield-last-call.txt");

/** When the agent last asked about an edit with the command that is set now. Its permission ends when the command changes. */
async function lastCall(agent: Agent, command: string): Promise<string | undefined> {
  const [time, called] = (await fs.readFile(callFile(agent), "utf8").catch(() => "")).split("\n");
  return called === command ? time : undefined;
}

async function rememberCall(event: AgentEvent): Promise<void> {
  // Only Codex sends a turn_id.
  const agent = event.turn_id === undefined ? AGENTS.claude : AGENTS.codex;
  // The answer to the agent matters more than this note.
  await fs.writeFile(callFile(agent), `${new Date().toISOString()}\n${hookCommand()}\n`).catch(() => undefined);
}

const printSteps = (agent: Agent) => agent.steps.forEach((step) => console.log(`  - ${step}`));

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
    if (state === "off") await fs.remove(callFile(agent));
    console.log(`${agent.title}: ${state === "on" ? "added to" : "removed from"} ${file}`);
    if (state === "on") printSteps(agent);
  }
  if (state === "on") {
    console.log("");
    console.log("While a task is active, an edit outside it is stopped, and the agent is told why. Without a task nothing changes.");
    console.log("Changes made from the terminal are not stopped. The report still decides.");
    console.log(`To see whether it works, let the agent edit any file once, then run: ${commandName()} guard`);
  }
}

export async function showGuard(): Promise<void> {
  heading("AgentShield Guard");
  for (const agent of Object.values(AGENTS)) {
    const settings = await readSettings(settingsFile(agent));
    const called = (event: string) => (settings.hooks?.[event] ?? []).flatMap((group) => group.hooks ?? []).map((hook) => hook.command).filter(isOurs);
    const commands = [...called("PreToolUse"), ...called("Stop")];
    const scripts = await Promise.all(commands.map((command) => fs.pathExists(command.slice("node \"".length, -`" ${CALL}`.length))));
    if (!commands.length) {
      console.log(`${agent.title}: off`);
    } else if (commands.length !== 2 || !scripts.every(Boolean)) {
      console.log(`${agent.title}: ${pc.yellow(`broken, repair it with: ${commandName()} guard on`)}`);
    } else {
      const time = await lastCall(agent, commands[0]);
      console.log(`${agent.title}: ${time
        ? `${pc.green("on")}, last asked about an edit at ${new Date(time).toLocaleString("sv-SE")}`
        : pc.yellow("set up, but it has not asked about an edit yet, so nothing shows that it works")}`);
      if (!time) printSteps(agent);
    }
  }
  console.log("");
  console.log(`Switch it with: ${commandName()} guard on, or ${commandName()} guard off`);
  console.log("To test an agent, let it edit any file once with its own editing tool, then run this again.");
}

/** Answers one event of the agent. Printing nothing lets the agent go on. */
export async function answerHook(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AgentEvent;
  if (event.hook_event_name === "PreToolUse") {
    await rememberCall(event);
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
