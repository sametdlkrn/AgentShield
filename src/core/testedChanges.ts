import { matchesAnyPath } from "./pathMatcher";
import type { CheckStatus, ReportCheck } from "./report";
import { isLockfile } from "./dependencies";
import { ownFiles } from "./ownFiles";
import { CODE_FILE, isTestRelated } from "./testFiles";
import { AgentTask, ChangedFile } from "./types";
import { lineRange, UnnoticedChanges } from "./unnoticedChanges";
import { untestedByFile, UntestedLines } from "./untestedLines";

/** The user's reason to accept changed code in this file without a test that notices it. */
export function untestedReason(task: AgentTask, file: string): string | undefined {
  return task.allowedUntested?.find((item) => matchesAnyPath(file, [item.name]))?.reason;
}

const LISTED = 5;
const list = (items: string[], separator = "; ") =>
  `${items.slice(0, LISTED).join(separator)}${items.length > LISTED ? `${separator}and ${items.length - LISTED} more` : ""}`;

/**
 * Whether passing tests say anything about the changed code. A change that no test tells apart from the old code was
 * not verified by anyone, and neither was one that nobody tried. Only the user can accept it like that, in the task.
 */
export function testedChangeChecks(
  task: AgentTask,
  files: ChangedFile[],
  untested: UntestedLines,
  unnoticed: UnnoticedChanges
): { checks: ReportCheck[]; notCovered: string[] } {
  const code = files.filter((file) => CODE_FILE.test(file.path) && !isTestRelated(file.path));
  const changedCode = code.filter((file) => !file.isDeleted).map((file) => file.path);
  const deletedCode = code.filter((file) => file.isDeleted).map((file) => file.path);
  const otherFiles = files.map((file) => file.path).filter((file) =>
    !CODE_FILE.test(file) && !isTestRelated(file) && !isLockfile(file) && !ownFiles.includes(file) && !/(\.(mdx?|txt|rst)|(^|\/)LICENSE)$/i.test(file));
  const isOpen = ({ file }: { file: string }) => untestedReason(task, file) === undefined;
  const allowed = changedCode.filter((file) => !isOpen({ file }));
  const allowedNote = allowed.length ? ` You allowed without a test: ${list(allowed.map((file) => `${file} (${untestedReason(task, file)})`))}.` : "";
  const places = untested.places.filter(isOpen);
  const changes = unnoticed.changes.filter(isOpen);
  const { untried, minutesNeeded, reason } = unnoticed;
  const allow = (file: string) => "If it was only meant to tidy up the code, or you checked it yourself, create the task again with "
    + `--replaces <approval code> and --allow-untested "${file}: <reason>", once for each file.`;
  const check = (id: string, title: string, status: CheckStatus, detail: string, decision?: string): ReportCheck =>
    ({ id, section: "tests", title, status, detail, ...(decision ? { decision } : {}) });

  const ran = "Your commands run all changed code";
  const noticed = "A test notices every change in the code";
  const checks: ReportCheck[] = [];
  if (places.length) {
    const where = list(untestedByFile(places));
    checks.push(check("tests.ran", ran, "missing", `None of your commands ran this changed code: ${where}.`,
      `No test ran some of the changed code: ${where}. Nothing shows that it works. Ask for a test that runs it and checks its result. ${allow(places[0].file)}`));
  } else if (untested.measured && changedCode.length) {
    checks.push(check("tests.ran", ran, "passed", `${allowed.length ? "Apart from the files you allowed, your" : "Your"} commands ran all changed code that could be measured.`));
  }

  if (changes.length) {
    const where = list(changes.map((change) => `${change.file} (line ${lineRange(change)})`));
    checks.push(check("tests.noticed", noticed, "missing",
      `No test tells ${changes.length === 1 ? "this change" : `these ${changes.length} changes`} from the old code: ${where}.${untried ? ` ${untried} more could not be tried.` : ""}`,
      `Review ${changes.length === 1 ? "1 change" : `${changes.length} changes`} that no test notices: ${where}.${changes.length === 1 && changes[0].after ? ` New code: ${changes[0].after}` : ""} With the old code put back there, every command still passes, `
        + `so nothing shows that the new behavior is right. Ask for a test that fails with the old code. ${allow(changes[0].file)}`));
  }
  if (untried) {
    const why = reason ?? "The time was up.";
    const more = minutesNeeded === undefined
      ? "Solve this, then run the report again."
      : `Run the report again with --try-minutes ${minutesNeeded}.`;
    const decision = `${untried} ${untried === 1 ? "change was" : "changes were"} not tried, so nobody knows whether a test notices ${untried === 1 ? "it" : "them"}. ${why} ${more} `
      + `Or accept the files without this, with --replaces <approval code> and --allow-untested "${unnoticed.untriedFiles[0]}: <reason>", once for each file: ${list(unnoticed.untriedFiles, ", ")}.`;
    checks.push(check("tests.tried", "Every change in the code was tried", "missing", `${untried} not tried. ${why}`, decision));
  } else if (!changes.length && changedCode.length) {
    checks.push(check("tests.noticed", noticed, "passed", (unnoticed.tried
      ? `Tried ${unnoticed.tried}. With the old code put back, a command failed each time.`
      : "There was no change left to try.") + allowedNote));
  }
  return {
    checks,
    notCovered: [
      ...(allowed.length
        ? [`Whether the changed code is right in the files you allowed without a test: ${list(allowed.map((file) => `${file} (${untestedReason(task, file)})`))}.`]
        : []),
      ...(deletedCode.length ? [`Whether deleted code was still needed. No test was tried with it back in place: ${list(deletedCode, ", ")}.`] : []),
      ...(otherFiles.length ? [`Whether a test notices the changes in files that are not program code: ${list(otherFiles, ", ")}.`] : [])
    ]
  };
}
