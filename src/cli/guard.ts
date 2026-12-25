import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
import { InvalidArgumentError } from "commander";
import pc from "picocolors";
import { AgentEvent, judgeAfterCommand, judgeCommand, judgeEdit, judgeStop, isTerminal } from "../core/guard";
import { heading } from "./output";
import { commandName } from "./start";

type AgentName = "claude" | "codex";

interface Agent {
  title: string;
  /** Folder with the user's settings. The agent is taken as installed when it exists. */
  folder: () => string;
  file: string;
  /** The events that AgentShield answers, each with the tools it is about. */
  events: Record<string, string | undefined>;
  /** What the user has to do before the agent uses the settings. */
  steps: string[];
}

const AGENTS: Record<AgentName, Agent> = {
  claude: {
    title: "Claude Code",
    folder: () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    file: "settings.json",
    // A command that exits with an error is an event of its own.
    events: {
      PreToolUse: "Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell",
      PostToolUse: "Bash|PowerShell",
      PostToolUseFailure: "Bash|PowerShell",
      Stop: undefined
    },
    steps: ["Start Claude Code again if it is running."]
  },
  codex: {
    title: "Codex",
    folder: () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    file: "hooks.json",
    // The terminal is called "Bash" on every system.
    events: { PreToolUse: "apply_patch|Bash", PostToolUse: "Bash", Stop: undefined },
    steps: [
      "Codex stops nothing until you trust the three AgentShield hooks. The desktop app may not ask you to.",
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
/**
 * Written when the agent asks before a change, and when it reports a finished command. Only this shows that it really
 * uses the settings, whatever they say. Codex can allow one hook and not the other.
 */
const CALL_FILES = { before: "agentshield-last-call.txt", after: "agentshield-last-check.txt" };
type CallKind = keyof typeof CALL_FILES;
const callFile = (agent: Agent, kind: CallKind) => path.join(agent.folder(), CALL_FILES[kind]);

/** When the agent last called with the command that is set now. Its permission ends when the command changes. */
async function lastCall(agent: Agent, kind: CallKind, command: string): Promise<string | undefined> {
  const [time, called] = (await fs.readFile(callFile(agent, kind), "utf8").catch(() => "")).split("\n");
  return called === command ? time : undefined;
}

async function rememberCall(event: AgentEvent, kind: CallKind): Promise<void> {
  // Only Codex sends a turn_id.
  const agent = event.turn_id === undefined ? AGENTS.claude : AGENTS.codex;
  // The answer to the agent matters more than this note.
  await fs.writeFile(callFile(agent, kind), `${new Date().toISOString()}\n${hookCommand()}\n`).catch(() => undefined);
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
      ...Object.fromEntries(Object.entries(agent.events).map(([event, matcher]) =>
        [event, [...others.hooks?.[event] ?? [], { ...(matcher ? { matcher } : {}), hooks }]]))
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
      // What was seen before says nothing about the new entries.
      await Promise.all([fs.remove(callFile(agent, "before")), fs.remove(callFile(agent, "after"))]);
    }
    console.log(`${agent.title}: ${state === "on" ? "added to" : "removed from"} ${file}`);
    if (state === "on") printSteps(agent);
  }
  if (state === "on") {
    console.log("");
    console.log("While a task is active, an edit outside it is stopped, and the agent is told why. Without a task nothing changes.");
    console.log("So is a terminal command that openly writes to such a file. What a script or another program writes cannot be seen beforehand.");
    console.log("The agent hears about that right after the command. The report still decides.");
    console.log(`To see whether it works, let the agent run any terminal command once, then run: ${commandName()} guard`);
  }
}

export async function showGuard(): Promise<void> {
  heading("AgentShield Guard");
  for (const agent of Object.values(AGENTS)) {
    const settings = await readSettings(settingsFile(agent));
    const entries = Object.entries(settings.hooks ?? {}).flatMap(([event, groups]) => groups.flatMap((group) =>
      (group.hooks ?? []).map((hook) => hook.command).filter(isOurs).map((command) => ({ event, matcher: group.matcher, command }))));
    const isComplete = entries.length === Object.keys(agent.events).length
      && entries.every(({ event, matcher }) => event in agent.events && matcher === agent.events[event]);
    const scripts = await Promise.all(entries.map(({ command }) => fs.pathExists(command.slice("node \"".length, -`" ${CALL}`.length))));
    if (!entries.length) {
      console.log(`${agent.title}: off`);
    } else if (!isComplete || !scripts.every(Boolean)) {
      console.log(`${agent.title}: ${pc.yellow(`broken or from an older version, repair it with: ${commandName()} guard on`)}`);
    } else {
      const before = await lastCall(agent, "before", entries[0].command);
      const after = await lastCall(agent, "after", entries[0].command);
      const shown = (time: string) => new Date(time).toLocaleString("sv-SE");
      console.log(`${agent.title}: ${before
        ? `${pc.green("on")}, last asked before an edit or a command at ${shown(before)}`
        : pc.yellow("set up, but it has not asked about an edit or a command yet, so nothing shows that it works")}`);
      if (before) {
        console.log(after
          ? `  - Files last compared after a command at ${shown(after)}`
          : `  - ${pc.yellow("It has not reported a finished command yet, so nothing shows that files are compared after commands.")}`);
      }
      if (!before || !after) printSteps(agent);
    }
  }
  console.log("");
  console.log(`Switch it with: ${commandName()} guard on, or ${commandName()} guard off`);
  console.log("To test an agent, let it run any terminal command once, for example git status, then run this again.");
}

/** Answers one event of the agent. Printing nothing lets the agent go on. */
export async function answerHook(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AgentEvent;
  const name = event.hook_event_name;
  if (name === "PreToolUse") {
    await rememberCall(event, "before");
    const reason = await (isTerminal(event) ? judgeCommand(event) : judgeEdit(event));
    if (reason) {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: name, permissionDecision: "deny", permissionDecisionReason: reason }
      }));
    }
  } else if (name === "PostToolUse" || name === "PostToolUseFailure") {
    await rememberCall(event, "after");
    const message = await judgeAfterCommand(event);
    // Not a "block", because Codex then hides what the command printed.
    if (message) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: message } }));
  } else if (name === "Stop") {
    const reason = await judgeStop(event);
    if (reason) console.log(JSON.stringify({ decision: "block", reason }));
  }
}
