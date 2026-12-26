import { createHash } from "node:crypto";
import path from "node:path";
import fs from "../utils/files";
import { AgentShieldConfig, AgentTask, AllowedDependency, BehaviorTest, StatedReason, TaskOverlap } from "./types";
import { defaultConfig } from "../config/config";
import { snapshotIgnoredFiles } from "./ignoredFiles";
import { recordPackages } from "./installedPackages";
import {
  evaluateClaims, isAccepted, parseClaims, parseEvidence, parseReason, renderClaims, renderEvidence, renderReasons, runAcceptanceCommands
} from "./claims";
import { contentReader } from "./content";
import { TASKS_FILE } from "./ownFiles";
import { findLeftOutTests } from "./namedTests";
import { matchesAnyPath, patternsMayOverlap } from "./pathMatcher";
import { currentPlace, parsePlace } from "./resultDifference";
import { hasNoChange, NOTHING_CHANGED } from "./taskChange";
import { getHeadCommit } from "../git/gitClient";

export { TASKS_FILE };
export const START = "<!-- AGENTSHIELD_TASKS_START -->";
export const END = "<!-- AGENTSHIELD_TASKS_END -->";
const NONE = "(none)";
// A list section ends where the next of these fields starts.
const CONTRACT_FIELDS = ["Base Commit", "Contract Digest", "Ignored Files Digest", "Packages Digest", "Allowed Dependencies", "Allowed Test Checks", "Allowed Untested", "Behavior Tests", "Protected Behaviors", "Acceptance Commands", "Claims", "Evidence", "Reasons", "Allowed Files"];

export type CreateTaskInput =
  Pick<AgentTask, "agentName" | "scope" | "summary" | "allowedFiles"> &
  Partial<Pick<AgentTask, "protectedBehaviors" | "acceptanceCommands" | "allowedDependencies" | "allowedTestChecks" | "allowedUntested" | "behaviorTests">>;

export async function ensureTasksFile(root: string): Promise<string> {
  const target = path.join(root, TASKS_FILE);
  if (!(await fs.pathExists(target))) {
    await fs.writeFile(target, `# AgentShield Tasks

Tasks define what each AI coding agent is allowed to touch.

## Tasks

${START}
${END}
`, "utf8");
  }
  return target;
}

const dependencyLines = (items: AllowedDependency[]) => renderReasons(items.map((item) => ({ subject: item.name, text: item.reason })));

// "2 [command 1]: a.test.ts, b.test.ts" links the second protected behavior to files and to the first acceptance command.
function behaviorTestLines(task: AgentTask, items: BehaviorTest[]): string[] {
  return items.map((item) => {
    const command = item.command === undefined ? "" : ` [command ${task.acceptanceCommands.indexOf(item.command) + 1}]`;
    return `${task.protectedBehaviors.indexOf(item.behavior) + 1}${command}: ${item.files.join(", ")}`;
  });
}

function parseBehaviorTests(lines: string[], behaviors: string[], commands: string[]): BehaviorTest[] {
  return lines.flatMap((line) => {
    const match = line.match(/^(\d+)(?: \[command (\d+)\])?:(.*)$/);
    const behavior = match ? behaviors[Number(match[1]) - 1] : undefined;
    if (!match || behavior === undefined) {
      return [];
    }
    const command = match[2] ? commands[Number(match[2]) - 1] : undefined;
    const files = match[3].split(",").map((item) => item.trim()).filter(Boolean);
    return [{ behavior, files, ...(command === undefined ? {} : { command }) }];
  });
}

function digestContract(task: AgentTask): string {
  const contract = [
    task.id, task.status, task.scope, task.baseCommit, task.protectedBehaviors, task.acceptanceCommands, task.allowedFiles,
    ...(task.ignoredFilesDigest ? [`ignored files ${task.ignoredFilesDigest}`] : []),
    ...(task.claims && task.evidence ? [renderClaims(task.claims, task.evidence), renderEvidence(task.evidence)] : []),
    ...(task.allowedDependencies ? [{ allowedDependencies: dependencyLines(task.allowedDependencies) }] : []),
    ...(task.packagesDigest ? [`packages ${task.packagesDigest}`] : []),
    ...(task.allowedTestChecks ? [{ allowedTestChecks: dependencyLines(task.allowedTestChecks) }] : []),
    ...(task.allowedUntested ? [{ allowedUntested: dependencyLines(task.allowedUntested) }] : []),
    ...(task.behaviorTests ? [{ behaviorTests: behaviorTestLines(task, task.behaviorTests) }] : []),
    ...(task.reasons ? [{ reasons: renderReasons(task.reasons) }] : [])
  ];
  return `sha256:${createHash("sha256").update(JSON.stringify(contract)).digest("hex")}`;
}

/** True when the record changed after AgentShield wrote it. Records from 0.1.0 have no digest and cannot be judged. */
export function isContractEdited(task: AgentTask): boolean {
  if (task.contractDigest) {
    return task.contractDigest !== digestContract(task);
  }
  return Boolean(task.baseCommit || task.protectedBehaviors.length || task.acceptanceCommands.length);
}

function listToMarkdown(items: string[]): string {
  return items.map((item) => `  - ${item}`).join("\n") || `  - ${NONE}`;
}

// Allowed Files stays last: AgentShield 0.1.0 reads every list item after it as an allowed path.
function taskToMarkdown(task: AgentTask): string {
  const outcome = task.claims && task.evidence
    ? `- Claims:
${listToMarkdown(renderClaims(task.claims, task.evidence))}
- Evidence:
${listToMarkdown(renderEvidence(task.evidence))}
${task.reasons ? `- Reasons:\n${listToMarkdown(renderReasons(task.reasons))}\n` : ""}`
    : "";
  return `### ${task.id}
- Agent: ${task.agentName}
- Status: ${task.status}
- Scope: ${task.scope}
- Summary: ${task.summary}
- Base Commit: ${task.baseCommit ?? NONE}
- Contract Digest: ${task.contractDigest ?? NONE}
${task.evidence && task.evidencePlace ? `- Commands Ran: ${task.evidencePlace}\n` : ""}${task.ignoredFilesDigest ? `- Ignored Files Digest: ${task.ignoredFilesDigest}\n` : ""}${
  task.packagesDigest ? `- Packages Digest: ${task.packagesDigest}\n` : ""}${
  task.allowedTestChecks ? `- Allowed Test Checks:\n${listToMarkdown(dependencyLines(task.allowedTestChecks))}\n` : ""}${
  task.allowedUntested ? `- Allowed Untested:\n${listToMarkdown(dependencyLines(task.allowedUntested))}\n` : ""}${
  task.allowedDependencies ? `- Allowed Dependencies:\n${listToMarkdown(dependencyLines(task.allowedDependencies))}\n` : ""}${
  task.behaviorTests ? `- Behavior Tests:\n${listToMarkdown(behaviorTestLines(task, task.behaviorTests))}\n` : ""}- Protected Behaviors:
${listToMarkdown(task.protectedBehaviors)}
- Acceptance Commands:
${listToMarkdown(task.acceptanceCommands)}
${outcome}- Allowed Files:
${listToMarkdown(task.allowedFiles)}
`;
}

export function parseTasks(markdown: string): AgentTask[] {
  const taskBlocks = markdown.split(/^### /m).slice(1);
  return taskBlocks.map((block) => {
    const lines = block.trim().split(/\r?\n/);
    const id = lines[0].trim();
    const field = (name: string) => {
      const prefix = `- ${name}:`;
      return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim() ?? "";
    };
    const isContractField = (line: string) => CONTRACT_FIELDS.some((name) => line.startsWith(`- ${name}:`));
    const list = (name: string) => {
      const start = lines.findIndex((line) => line.startsWith(`- ${name}:`));
      if (start === -1) {
        return [];
      }
      const rest = lines.slice(start + 1);
      const end = rest.findIndex(isContractField);
      return (end === -1 ? rest : rest.slice(0, end))
        .filter((line) => line.trim().startsWith("- "))
        .map((line) => line.trim().slice(2).trim())
        .filter((line) => line && line !== NONE);
    };

    const optionalField = (name: string) => {
      const value = field(name);
      return value && value !== NONE ? value : null;
    };
    const evidence = parseEvidence(list("Evidence"));
    const hasOutcome = lines.some((line) => line.startsWith("- Evidence:"));
    const ignoredFilesDigest = optionalField("Ignored Files Digest");
    // Kept out of the digest and the list sections, so that older versions still accept the record.
    const evidencePlace = parsePlace(optionalField("Commands Ran"));
    const reasons = (name: string) => list(name).flatMap((line) => parseReason(line) ?? []);
    const packagesDigest = optionalField("Packages Digest");
    const named = (name: string) => reasons(name).map((item) => ({ name: item.subject, reason: item.text }));
    const allowedDependencies = named("Allowed Dependencies");
    const allowedTestChecks = named("Allowed Test Checks");
    const allowedUntested = named("Allowed Untested");
    const behaviorTests = parseBehaviorTests(list("Behavior Tests"), list("Protected Behaviors"), list("Acceptance Commands"));
    const statedReasons = reasons("Reasons");
    const status = field("Status") === "completed" ? "completed" : "active";
    return {
      id,
      agentName: field("Agent") || "unknown",
      status,
      scope: field("Scope") || "(none)",
      summary: field("Summary") || "",
      baseCommit: optionalField("Base Commit"),
      contractDigest: optionalField("Contract Digest"),
      protectedBehaviors: list("Protected Behaviors"),
      acceptanceCommands: list("Acceptance Commands"),
      allowedFiles: list("Allowed Files"),
      ...(ignoredFilesDigest ? { ignoredFilesDigest } : {}),
      ...(packagesDigest ? { packagesDigest } : {}),
      ...(allowedTestChecks.length ? { allowedTestChecks } : {}),
      ...(allowedUntested.length ? { allowedUntested } : {}),
      ...(allowedDependencies.length ? { allowedDependencies } : {}),
      ...(behaviorTests.length ? { behaviorTests } : {}),
      ...(statedReasons.length ? { reasons: statedReasons } : {}),
      ...(hasOutcome ? { claims: parseClaims(list("Claims"), evidence), evidence, ...(evidencePlace ? { evidencePlace } : {}) } : {})
    };
  });
}

async function readTasksMarkdown(root: string): Promise<string> {
  await ensureTasksFile(root);
  return fs.readFile(path.join(root, TASKS_FILE), "utf8");
}

export async function listTasks(root: string): Promise<AgentTask[]> {
  return parseTasks(await readTasksMarkdown(root));
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanCommand(value: string): string {
  const command = value.trim();
  if (/[\r\n]/.test(command)) {
    throw new Error("Acceptance commands must be a single line.");
  }
  return command;
}

/**
 * `replaced` is a task the user approved earlier. The new one keeps its starting point, so that what the agent
 * has done since then is still measured.
 */
export async function createTask(
  root: string,
  input: CreateTaskInput,
  config: AgentShieldConfig = defaultConfig,
  replaced?: AgentTask
): Promise<AgentTask> {
  const allowedFiles = input.allowedFiles.map(singleLine).filter(Boolean);
  if (!allowedFiles.length) {
    throw new Error("A task needs at least one allowed file pattern, for example --files \"src/ui/**\".");
  }

  const task: AgentTask = {
    agentName: singleLine(input.agentName),
    scope: singleLine(input.scope),
    summary: singleLine(input.summary),
    allowedFiles,
    protectedBehaviors: (input.protectedBehaviors ?? []).map(singleLine).filter(Boolean),
    acceptanceCommands: (input.acceptanceCommands ?? []).map(cleanCommand).filter(Boolean),
    ...(input.allowedDependencies?.length ? { allowedDependencies: input.allowedDependencies } : {}),
    ...(input.allowedTestChecks?.length ? { allowedTestChecks: input.allowedTestChecks } : {}),
    ...(input.allowedUntested?.length ? { allowedUntested: input.allowedUntested } : {}),
    ...(input.behaviorTests?.length ? { behaviorTests: input.behaviorTests } : {}),
    baseCommit: replaced ? replaced.baseCommit : await getHeadCommit(root),
    contractDigest: null,
    ignoredFilesDigest: replaced ? replaced.ignoredFilesDigest : await snapshotIgnoredFiles(root, config),
    packagesDigest: replaced ? replaced.packagesDigest : await recordPackages(root),
    id: `TASK-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`,
    status: "active"
  };
  const markdown = await readTasksMarkdown(root);
  task.contractDigest = digestContract(task);
  const rendered = taskToMarkdown(task);

  const updated = markdown.includes(START) && markdown.includes(END)
    ? markdown.replace(END, () => `${rendered}\n${END}`)
    : `${markdown.trim()}\n\n${rendered}`;

  await fs.writeFile(path.join(root, TASKS_FILE), updated, "utf8");
  // As it will be read back, so an approval code computed from it matches later.
  return parseTasks(rendered)[0];
}

export async function completeTask(
  root: string,
  taskId: string,
  outcome: Pick<AgentTask, "status" | "claims" | "evidence" | "reasons"> = { status: "completed" }
): Promise<boolean> {
  const markdown = await readTasksMarkdown(root);
  const tasks = parseTasks(markdown);
  let found = false;
  const rendered = tasks.map((task) => {
    if (task.id === taskId) {
      found = true;
      const completed: AgentTask = { ...task, ...outcome };
      // An edited record keeps its old digest, so completing it does not hide the edit.
      return taskToMarkdown(isContractEdited(task) ? completed : { ...completed, contractDigest: digestContract(completed) });
    }
    return taskToMarkdown(task);
  }).join("\n");

  const updated = markdown.includes(START) && markdown.includes(END)
    ? markdown.replace(new RegExp(`${START}[\\s\\S]*${END}`), () => `${START}\n${rendered}\n${END}`)
    : rendered;

  await fs.writeFile(path.join(root, TASKS_FILE), updated, "utf8");
  return found;
}

/**
 * Runs the task's own acceptance commands, checks the claims against the results, and records both.
 * The task stays active unless every acceptance command passed and every test file that a command names exists.
 * Throws when the task has no change, because the commands would then only show that the code from before it works.
 */
export async function verifyAndCompleteTask(
  root: string,
  taskId: string,
  claims: string[],
  options: { config?: AgentShieldConfig; reasons?: StatedReason[] } = {}
): Promise<AgentTask | undefined> {
  const config = options.config ?? defaultConfig;
  const task = (await listTasks(root)).find((item) => item.id === taskId);
  if (!task) {
    return undefined;
  }
  if (isContractEdited(task)) {
    throw new Error(
      `${taskId} was edited by hand in ${TASKS_FILE}, so its acceptance commands were not run. ` +
      "Restore the record, or delete it and create a new task."
    );
  }
  if (await hasNoChange(root, config, task)) {
    throw new Error(`${NOTHING_CHANGED} The commands were not run, and ${taskId} was not closed.`);
  }
  const evidence = await runAcceptanceCommands(
    root,
    task.acceptanceCommands,
    "inherit",
    contentReader(root, config, task)
  );
  const missingTests = await findLeftOutTests(root, { ...task, evidence });
  const outcome = {
    status: isAccepted(evidence) && !missingTests.length ? "completed" as const : "active" as const,
    claims: evaluateClaims(claims, evidence).map((claim) =>
      (missingTests.some((item) => item.command === claim.command) ? { ...claim, status: "unproven" as const } : claim)),
    evidence,
    evidencePlace: currentPlace(),
    reasons: options.reasons?.length ? options.reasons : undefined
  };
  // Reads the file again, so records changed while the commands ran are kept.
  return (await completeTask(root, taskId, outcome))
    ? (await listTasks(root)).find((item) => item.id === taskId)
    : undefined;
}

export function detectTaskOverlaps(tasks: AgentTask[]): TaskOverlap[] {
  const active = tasks.filter((task) => task.status === "active");
  const overlaps: TaskOverlap[] = [];

  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      for (const firstPattern of active[i].allowedFiles) {
        const matched = active[j].allowedFiles.find((secondPattern) => patternsMayOverlap(firstPattern, secondPattern));
        if (matched) {
          overlaps.push({
            firstTaskId: active[i].id,
            secondTaskId: active[j].id,
            pattern: `${firstPattern} <> ${matched}`
          });
        }
      }
    }
  }

  return overlaps;
}

export function detectUnrelatedFiles(changedFiles: string[], activeTasks: AgentTask[]): string[] {
  const active = activeTasks.filter((task) => task.status === "active");
  if (!active.length) {
    return [];
  }

  const allowedPatterns = active.flatMap((task) => task.allowedFiles);
  if (!allowedPatterns.length) {
    return changedFiles;
  }

  return changedFiles.filter((file) => !matchesAnyPath(file, allowedPatterns));
}
