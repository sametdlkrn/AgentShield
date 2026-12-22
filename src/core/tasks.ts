import { createHash } from "node:crypto";
import path from "node:path";
import fs from "fs-extra";
import { AgentShieldConfig, AgentTask, TaskOverlap } from "./types";
import { defaultConfig } from "../config/config";
import { snapshotIgnoredFiles } from "./ignoredFiles";
import { evaluateClaims, isAccepted, parseClaims, parseEvidence, renderClaims, renderEvidence, runAcceptanceCommands } from "./claims";
import { matchesAnyPath, patternsMayOverlap } from "./pathMatcher";
import { getHeadCommit } from "../git/gitClient";

export const TASKS_FILE = "AGENT_TASKS.md";
const START = "<!-- AGENTSHIELD_TASKS_START -->";
const END = "<!-- AGENTSHIELD_TASKS_END -->";
const NONE = "(none)";
// A list section ends where the next of these fields starts.
const CONTRACT_FIELDS = ["Base Commit", "Contract Digest", "Ignored Files Digest", "Protected Behaviors", "Acceptance Commands", "Claims", "Evidence", "Allowed Files"];

export type CreateTaskInput =
  Pick<AgentTask, "agentName" | "scope" | "summary" | "allowedFiles"> &
  Partial<Pick<AgentTask, "protectedBehaviors" | "acceptanceCommands">>;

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

function digestContract(task: AgentTask): string {
  const contract = [
    task.id, task.status, task.scope, task.baseCommit, task.protectedBehaviors, task.acceptanceCommands, task.allowedFiles,
    ...(task.ignoredFilesDigest ? [`ignored files ${task.ignoredFilesDigest}`] : []),
    ...(task.claims && task.evidence ? [renderClaims(task.claims, task.evidence), renderEvidence(task.evidence)] : [])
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
`
    : "";
  return `### ${task.id}
- Agent: ${task.agentName}
- Status: ${task.status}
- Scope: ${task.scope}
- Summary: ${task.summary}
- Base Commit: ${task.baseCommit ?? NONE}
- Contract Digest: ${task.contractDigest ?? NONE}
${task.ignoredFilesDigest ? `- Ignored Files Digest: ${task.ignoredFilesDigest}\n` : ""}- Protected Behaviors:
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
      ...(hasOutcome ? { claims: parseClaims(list("Claims"), evidence), evidence } : {})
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

export async function createTask(root: string, input: CreateTaskInput, config: AgentShieldConfig = defaultConfig): Promise<AgentTask> {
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
    baseCommit: await getHeadCommit(root),
    contractDigest: null,
    ignoredFilesDigest: await snapshotIgnoredFiles(root, config),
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
  outcome: Pick<AgentTask, "status" | "claims" | "evidence"> = { status: "completed" }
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
 * The task stays active unless every acceptance command passed.
 */
export async function verifyAndCompleteTask(root: string, taskId: string, claims: string[]): Promise<AgentTask | undefined> {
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
  const evidence = await runAcceptanceCommands(root, task.acceptanceCommands);
  const outcome = {
    status: isAccepted(evidence) ? "completed" as const : "active" as const,
    claims: evaluateClaims(claims, evidence),
    evidence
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
