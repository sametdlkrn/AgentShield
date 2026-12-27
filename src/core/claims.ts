import { ChildProcess, spawn, StdioOptions } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
import { forgetGitState } from "../git/memory";
import { TerminalOutput, terminalAt } from "./terminal";
import { ClaimStatus, CommandEvidence, StatedReason, TaskClaim } from "./types";

// "Not executable" and "not found": 126 and 127 in POSIX shells, 9009 from Windows batch files.
// cmd.exe itself exits with 1 for a missing command, so on Windows that counts as a failed command.
const NOT_RUN_EXIT_CODES = new Set([126, 127, 9009]);

export function evidenceStatus(evidence?: CommandEvidence): ClaimStatus {
  if (!evidence || evidence.exitCode === null || NOT_RUN_EXIT_CODES.has(evidence.exitCode)) {
    return "unproven";
  }
  return evidence.exitCode === 0 ? "verified" : "refuted";
}

// Claim text comes from the agent: keep it on one line and unable to forge record markers.
function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").replace(/<!--/g, "< !--").trim();
}

/**
 * Links claims to evidence. "2: text" points at the second acceptance command.
 * Claim text is only ever matched against the evidence, never executed.
 */
export function evaluateClaims(claims: string[], evidence: CommandEvidence[]): TaskClaim[] {
  return claims.map(singleLine).filter(Boolean).map((claim) => {
    const reference = claim.match(/^(\d+): (.+)$/);
    const linked = reference ? evidence[Number(reference[1]) - 1] : undefined;
    if (!reference || !linked) {
      return { text: claim, status: "unproven" };
    }
    return { text: reference[2], status: evidenceStatus(linked), command: linked.command };
  });
}

type CommandOutput = "inherit" | "stderr" | "ignore";

/**
 * Stops a process and everything below it. It looks again after each round: a process that starts between looking and
 * stopping is missed by "taskkill /T", and then runs on alone. Only what was seen is stopped, so a newer process keeps
 * a known parent. A process id can be used again, so the start times have to fit too.
 */
const stopTreeScript = (pid: number): string => [
  "$ErrorActionPreference = 'Stop'",
  "$seen = @{}",
  "for ($round = 0; $round -lt 50; $round++) {",
  "  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate | Sort-Object CreationDate)",
  `  if ($round -eq 0) { $all | Where-Object { $_.ProcessId -eq ${pid} } | ForEach-Object { $seen[[int]$_.ProcessId] = $_.CreationDate } }`,
  "  $live = @(foreach ($item in $all) {",
  "    $id = [int]$item.ProcessId; $parent = [int]$item.ParentProcessId",
  "    if ($seen.ContainsKey($id) -and $seen[$id] -ne $item.CreationDate) { $seen.Remove($id) }",
  "    if (-not $seen.ContainsKey($id) -and $seen.ContainsKey($parent) -and $item.CreationDate -ge $seen[$parent]) { $seen[$id] = $item.CreationDate }",
  "    if ($seen.ContainsKey($id)) { $id }",
  "  })",
  "  if ($live.Count -eq 0) { exit 0 }",
  "  Stop-Process -Id $live -Force -ErrorAction SilentlyContinue",
  "  Start-Sleep -Milliseconds 50",
  "}",
  "exit 1"
].join("\n");

function succeeds(program: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    spawn(program, args, { stdio: "ignore", windowsHide: true, timeout: 30_000 })
      .on("error", () => resolve(false))
      .on("close", (code) => resolve(code === 0));
  });
}

/** Ends a command together with everything it started. */
async function stopCommand(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    if (await succeeds("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", stopTreeScript(child.pid)])) return;
    if (!await succeeds("taskkill", ["/pid", String(child.pid), "/T", "/F"])) child.kill();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function runCommand(root: string, command: string, output: CommandOutput, env: NodeJS.ProcessEnv, timeLimit?: number): Promise<number | null> {
  // The command may change the repository or its settings.
  forgetGitState();
  return new Promise<number | null>((resolve) => {
    // shell: true means cmd.exe on Windows and /bin/sh elsewhere.
    // Output is only shown and never recorded, because it may contain secrets.
    const shown = output === "ignore" ? [] : [output === "stderr" ? 2 as const : 1 as const, 2 as const];
    const terminals = shown.map((fd) => terminalAt(fd));
    const child = spawn(command, {
      cwd: root,
      env,
      shell: true,
      // A group of its own, so that it can be stopped as a whole. Without a limit, Ctrl+C has to reach it as usual.
      detached: timeLimit !== undefined && process.platform !== "win32",
      stdio: ["ignore", ...(shown.length ? shown.map((fd, index) => (terminals[index] === undefined ? fd : "pipe")) : ["ignore", "ignore"])] as StdioOptions
    });
    const terminal = terminals.some((fd) => fd !== undefined) ? new TerminalOutput() : undefined;
    [child.stdout, child.stderr].forEach((stream, index) => {
      if (stream) terminal!.show(stream, terminals[index]!);
    });
    let stopping: Promise<void> | undefined;
    const timer = timeLimit === undefined ? undefined : setTimeout(() => { stopping = stopCommand(child); }, timeLimit);
    child.on("error", async () => {
      clearTimeout(timer);
      await terminal?.finish();
      resolve(null);
    });
    // On Windows a stopped command ends with a code of its own, which would look like a failure.
    // What the command started can outlive it for a moment, so this waits until all of it is gone.
    child.on("exit", async (code) => {
      clearTimeout(timer);
      await stopping;
      await terminal?.finish();
      resolve(stopping ? null : code);
    });
  }).finally(forgetGitState);
}

/**
 * Runs `action` with settings that make Python compile the source it finds. Otherwise it may load an older compiled
 * version from __pycache__, which git ignores, and the commands would judge code that is not in the project.
 */
export async function withFreshPython<T>(env: NodeJS.ProcessEnv, action: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-py-"));
  try {
    return await action({ ...env, PYTHONPYCACHEPREFIX: cache });
  } finally {
    await fs.rm(cache, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Runs one command and returns its exit code, or null when it did not end by itself within `timeLimit` milliseconds. */
export function runWithin(root: string, command: string, env: NodeJS.ProcessEnv, timeLimit: number, output: CommandOutput = "ignore"): Promise<number | null> {
  return runCommand(root, command, output, env, timeLimit);
}

/**
 * Runs the commands stored in the user's task record, in order. "stderr" keeps their output out of a report on stdout.
 * `readContent` returns the digest of the project files. It is read around each command, so a result is tied to a
 * version of the code only when that code stayed the same during the run.
 */
export async function runAcceptanceCommands(
  root: string,
  commands: string[],
  output: CommandOutput = "inherit",
  readContent: () => Promise<string | undefined> = async () => undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<CommandEvidence[]> {
  const evidence: CommandEvidence[] = [];
  let before = commands.length ? await readContent() : undefined;
  await withFreshPython(env, async (pythonEnv) => {
    for (const command of commands) {
      const exitCode = await runCommand(root, command, output, pythonEnv);
      const ranAt = new Date().toISOString();
      const after = await readContent();
      evidence.push({ command, exitCode, ranAt, ...(after && after === before ? { contentDigest: after } : {}) });
      before = after;
    }
  });
  return evidence;
}

/** All acceptance commands passed. True when the task defines none. */
export function isAccepted(evidence: CommandEvidence[]): boolean {
  return evidence.every((item) => evidenceStatus(item) === "verified");
}

/** 0: every command passed, 1: a command could not run, 2: a command failed. */
export function completionExitCode(evidence: CommandEvidence[]): 0 | 1 | 2 {
  if (evidence.some((item) => evidenceStatus(item) === "refuted")) {
    return 2;
  }
  return isAccepted(evidence) ? 0 : 1;
}

export function renderClaims(claims: TaskClaim[], evidence: CommandEvidence[]): string[] {
  return claims.map((claim) => {
    const index = evidence.findIndex((item) => item.command === claim.command);
    return `[${claim.status}] ${index === -1 ? "-" : index + 1}: ${claim.text}`;
  });
}

export function parseClaims(items: string[], evidence: CommandEvidence[]): TaskClaim[] {
  return items.flatMap((item) => {
    const match = item.match(/^\[(verified|refuted|unproven)\] (\d+|-): (.*)$/);
    if (!match) {
      return [];
    }
    const command = evidence[Number(match[2]) - 1]?.command;
    const claim: TaskClaim = { text: match[3], status: match[1] as ClaimStatus };
    return [command === undefined ? claim : { ...claim, command }];
  });
}

export function renderEvidence(evidence: CommandEvidence[]): string[] {
  return evidence.map((item, index) =>
    `${index + 1}: exit ${item.exitCode ?? "none"} at ${item.ranAt}${item.contentDigest ? ` on ${item.contentDigest}` : ""}: ${item.command}`);
}

export function parseEvidence(items: string[]): CommandEvidence[] {
  return items.flatMap((item) => {
    const match = item.match(/^\d+: exit (-?\d+|none) at (\S+)(?: on (sha256:[0-9a-f]{64}))?: (.+)$/);
    return match
      ? [{
        command: match[4],
        exitCode: match[1] === "none" ? null : Number(match[1]),
        ranAt: match[2],
        ...(match[3] ? { contentDigest: match[3] } : {})
      }]
      : [];
  });
}

/** Reads "subject: text", for example "zod: validates the form". */
export function parseReason(value: string): StatedReason | undefined {
  const match = singleLine(value).match(/^(.+?): (.+)$/);
  return match ? { subject: match[1], text: match[2] } : undefined;
}

export function requireReason(value: string, option: string): StatedReason {
  const reason = parseReason(value);
  if (!reason) {
    throw new Error(`${option} "${value}" has no reason. Write it as "<name>: <reason>".`);
  }
  return reason;
}

export function renderReasons(reasons: StatedReason[]): string[] {
  return reasons.map((reason) => `${reason.subject}: ${reason.text}`);
}
