import { TASKS_FILE } from "./ownFiles";
import { CheckStatus, inline } from "./report";
import { CODE_FILE, isTestRelated } from "./testFiles";
import { TrialBranch, TrialCheck } from "./trial";

export type UndoVerdict = "safe" | "breaks_other_work" | "not_separable" | "uncertain";

export interface UndoStep {
  commit: string;
  subject: string;
  /** A merge is undone as a whole, compared with the branch it was merged into. */
  merge: boolean;
}

export interface UndoPlan {
  schemaVersion: 1;
  generatedAt: string;
  verdict: UndoVerdict;
  from: { name: string; commit: string };
  tasks: { id: string; scope: string }[];
  /** Commits to undo, newest first. */
  steps: UndoStep[];
  /** What the undo changes. Empty when git cannot do it. */
  files: string[];
  branches: TrialBranch[];
  /** Facts, each from the history, a merge or a command that ran. */
  checks: TrialCheck[];
  /** Places to look at. They do not affect the verdict. */
  suspicions: string[];
  notes: string[];
  /** For the user to run. AgentShield does not run them. */
  commands: string[];
}

/** What git leaves to do in AGENT_TASKS.md after one step of the undo. */
export type Settlement = "no" | "resolve" | "by hand";

export const short = (commit: string) => commit.slice(0, 12);

/** Quoted for PowerShell and POSIX shells alike. Undefined when no quoting works in both. */
export function quoteForShells(value: string): string | undefined {
  // PowerShell ends a string at typographic quotes too, and older versions lose double quotes on the way to a program.
  return /['"‘’‚‛“”„]|\p{C}|\\$/u.test(value) ? undefined : `'${value}'`;
}

/** The undo as commands, and what to know before running them. AGENT_TASKS.md needs help after a step when `settle` says so. */
export function undoCommands(plan: UndoPlan, settle: Settlement[], accept: string[]): { commands: string[]; notes: string[] } {
  const notes: string[] = [];
  const [{ id }] = plan.tasks;
  const lines = [`git switch -c undo/${id} ${plan.from.commit}`];
  plan.steps.forEach((step, index) => {
    lines.push(`git revert --no-commit ${step.merge ? "-m 1 " : ""}${step.commit}`);
    if (settle[index] === "resolve") {
      lines.push("agentshield task resolve");
    } else if (settle[index] === "by hand") {
      lines.push(`# Git reports a conflict in ${TASKS_FILE}. Delete the record of ${plan.tasks.map((task) => task.id).join(", ")} by hand, then: git add ${TASKS_FILE}`);
    }
  });
  const files = quoteForShells(plan.files.join(","));
  // The old code comes back, and no test has to notice that. The user decides so by running these commands.
  const untested = plan.files.filter((file) => CODE_FILE.test(file) && !isTestRelated(file)).map((file) => ` --allow-untested ${quoteForShells(`${file}: Undoes ${id}`)}`).join("");
  const quoted = accept.flatMap((command) => quoteForShells(command) ?? []);
  if (files === undefined || plan.files.some((file) => /[,*?]/.test(file))) {
    lines.push("# A file name cannot be quoted safely here. Create a task by hand that allows exactly the files listed above.");
  } else {
    lines.push(["agentshield task create --agent me", `--scope 'Undo ${id}'`, `--files ${files}${untested}`,
      ...quoted.map((command, index) => `--accept ${command} --preserve 'Other work passes command ${index + 1}' --behavior-command '${index + 1}: ${index + 1}'`)].join(" "));
    lines.push(`agentshield task complete TASK_ID_FROM_ABOVE${quoted.length ? " --claim '1: Other work still passes'" : ""}`);
  }
  if (quoted.length < accept.length) {
    notes.push(`${accept.length - quoted.length} acceptance command(s) hold quotes or other characters that shells read differently, so they are left out of the task create line. Add them with --accept.`);
  }
  lines.push(`git add ${TASKS_FILE}`, `git commit -m 'Undo ${id}'`);
  notes.push(`Later, merging the undone work again brings nothing back, because git counts it as merged. Undo the commit 'Undo ${id}' instead.`);
  return { commands: lines, notes };
}

/** 0: safe, 1: not known, 2: other work breaks or the change cannot be separated. */
export function undoExitCode({ verdict }: Pick<UndoPlan, "verdict">): 0 | 1 | 2 {
  return verdict === "safe" ? 0 : verdict === "uncertain" ? 1 : 2;
}

const VERDICTS: Record<UndoVerdict, [label: string, advice: string]> = {
  safe: ["SAFE TO UNDO", "You can take this work back. Every command of the other tasks still passes without it. What no command tests is not covered."],
  breaks_other_work: ["BREAKS OTHER WORK", "Do not undo this on its own. Change the work listed below first, or undo it as well."],
  not_separable: ["CANNOT BE UNDONE ON ITS OWN", "The change is tied to other work, for the reasons below. Fix it with a new change instead, or undo both."],
  uncertain: ["UNCERTAIN", "No problem was found, but the points under \"Not known\" are open. Settle them before you undo anything."]
};

export function renderUndoPlan(plan: UndoPlan): string {
  const [label, advice] = VERDICTS[plan.verdict];
  const list = (title: string, items: string[]) => (items.length ? ["", `## ${title}`, "", ...items.map((item) => `- ${item}`)] : []);
  const checks = (status: CheckStatus) => plan.checks.filter((check) => check.status === status).map((check) => `${inline(check.title)}: ${inline(check.detail)}`);
  return `${[
    "# Can this work be undone?",
    "",
    `**Verdict: ${label}**`,
    "",
    advice,
    "",
    ...plan.tasks.map((task) => `- Undo: ${inline(task.scope)} (${task.id})`),
    `- From ${inline(plan.from.name)} at ${short(plan.from.commit)}, tried in a temporary copy. Nothing was changed.`,
    ...plan.steps.map((step) => `- ${step.merge ? "Merge" : "Commit"} ${short(step.commit)}: ${inline(step.subject)}`),
    ...list("Problems: these stand in the way", checks("failed")),
    ...list("Not known", checks("missing")),
    ...list("Worth a look (does not change the verdict)", plan.suspicions.map(inline)),
    ...list("Checked and fine", checks("passed")),
    ...list("Files the undo changes", plan.files.map(inline)),
    ...list("Good to know", plan.notes.map(inline)),
    ...(plan.commands.length ? ["", "## Commands", "", "Run them yourself, one at a time. They work on a new branch.", "", "```", ...plan.commands, "```"] : [])
  ].join("\n")}\n`;
}
