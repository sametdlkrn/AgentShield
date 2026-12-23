import { spawn } from "node:child_process";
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

function runCommand(root: string, command: string, output: CommandOutput, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve) => {
    // shell: true means cmd.exe on Windows and /bin/sh elsewhere.
    // Output goes straight to the terminal; it is not recorded because it may contain secrets.
    const child = spawn(command, { cwd: root, env, shell: true, stdio: ["ignore", output === "stderr" ? 2 : output, output === "ignore" ? "ignore" : "inherit"] });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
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
  for (const command of commands) {
    const exitCode = await runCommand(root, command, output, env);
    const ranAt = new Date().toISOString();
    const after = await readContent();
    evidence.push({ command, exitCode, ranAt, ...(after && after === before ? { contentDigest: after } : {}) });
    before = after;
  }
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
