import { createHash } from "node:crypto";
import { AgentShieldConfig, AgentTask } from "./types";

// Crockford base32: no I, L, O or U, so a code can be copied from paper.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 16;

/** Shows the form of a code. It matches no task. */
export const EXAMPLE_CODE = "7KQ2-9XWM-4T8C-P13N";

function format(code: string): string {
  return code.match(/.{4}/g)!.join("-");
}

/**
 * Short digest of the contract and the rules it is checked under. It is not a secret: it protects the task
 * only because the user keeps a copy where the agent cannot change it, and passes that copy to the check.
 * Status, claims and evidence are left out, because the agent's own work changes them.
 * So are the agent's stated reasons.
 */
export function approvalCode(task: AgentTask, config: AgentShieldConfig): string {
  const approved = [
    task.id, task.agentName, task.scope, task.summary, task.baseCommit,
    task.protectedBehaviors, task.acceptanceCommands, task.allowedFiles,
    config.protectedPaths, config.ignorePaths, config.allowedRiskLevel,
    ...(task.ignoredFilesDigest ? [task.ignoredFilesDigest] : []),
    ...(task.allowedDependencies ? [{ allowedDependencies: task.allowedDependencies.map((item) => [item.name, item.reason]) }] : []),
    ...(task.packagesDigest ? [{ packages: task.packagesDigest }] : []),
    ...(task.allowedTestChecks ? [{ allowedTestChecks: task.allowedTestChecks.map((item) => [item.name, item.reason]) }] : []),
    ...(task.allowedUntested ? [{ allowedUntested: task.allowedUntested.map((item) => [item.name, item.reason]) }] : []),
    ...(task.behaviorTests ? [{ behaviorTests: task.behaviorTests.map((item) => [item.behavior, item.files, item.command ?? null]) }] : [])
  ];
  const digest = createHash("sha256").update(JSON.stringify(approved)).digest();
  // 256 divides evenly by 32, so each character carries five unbiased bits: 80 bits in total.
  return format([...digest.subarray(0, CODE_LENGTH)].map((byte) => ALPHABET[byte % 32]).join(""));
}

export function normalizeApprovalCode(value: string): string {
  const code = value.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (code.length !== CODE_LENGTH || [...code].some((character) => !ALPHABET.includes(character))) {
    throw new Error(`"${value}" is not an approval code. Use the code printed by task create, for example ${EXAMPLE_CODE}.`);
  }
  return format(code);
}

/** Finds the task by its contract, not by its id, because an agent can write a different record under the same id. */
export function findApprovedTask(tasks: AgentTask[], config: AgentShieldConfig, code: string): AgentTask | undefined {
  const wanted = normalizeApprovalCode(code);
  return tasks.find((task) => approvalCode(task, config) === wanted);
}

export const UNMATCHED_APPROVAL =
  "No task record matches this approval code. The record was deleted, changed or replaced, or the rules in agentshield.config.json changed.";
