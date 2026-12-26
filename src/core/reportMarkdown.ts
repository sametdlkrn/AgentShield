import { CheckStatus, conditionTitle, DecisionReport, inline, readableTime, ReportCheck, ReportSection, Verdict } from "./report";
import { ChangedFile } from "./types";
import { untestedReason } from "./testedChanges";
import { UnnoticedChanges, unnoticedRows } from "./unnoticedChanges";
import { UntestedLines, untestedRows } from "./untestedLines";

const verdictLabels: Record<Verdict, string> = {
  accepted: "ACCEPTED",
  rejected: "REJECTED",
  insufficient_evidence: "INSUFFICIENT EVIDENCE"
};

const statusLabels: Record<CheckStatus, string> = { passed: "Passed", failed: "Failed", missing: "Not known" };
const answerLabels: Record<CheckStatus, string> = { passed: "Yes", failed: "No", missing: "Not known" };

/** One question a user asks, with the checks that answer it. */
interface Topic {
  question: string;
  heading: string;
  covers: (check: ReportCheck) => boolean;
  /** Said when all of its checks passed. */
  good: (report: DecisionReport, checks: ReportCheck[]) => string;
  /** Said instead of "Not known", when the check itself shows the gap. */
  openLabel?: string;
  /** Said instead of "Yes". */
  goodLabel?: (report: DecisionReport) => string;
  /** Left out of the short answers while all of its checks pass. */
  onlyProblems?: boolean;
}

/** The agent's words are quoted, so that they do not read as a finding of AgentShield. */
const ownWords = (check: ReportCheck) => (check.section === "claims" ? `"${check.title}"` : check.title);
const titles = (checks: ReportCheck[]) => checks.map(ownWords).join("; ");
const inSection = (section: ReportSection) => (check: ReportCheck) => check.section === section;
const nothingFound = () => "No problem found.";
const isFileLimit = (check: ReportCheck) => check.section === "scope" && check.id !== "scope.record" && check.id !== "scope.policy";

const isAboutNewCode = (check: ReportCheck) => ["tests.ran", "tests.noticed", "tests.tried"].includes(check.id);

const allowsUntested = ({ change, task }: DecisionReport) => Boolean(change?.files.some((file) => untestedReason(task, file.path) !== undefined));

const topics: Topic[] = [
  {
    question: "Is this the task you approved?",
    heading: "Your approval",
    covers: (check) => check.id === "scope.record",
    good: () => "The approval code matches."
  },
  {
    question: "Did the agent change only files you allowed?",
    heading: "Files the agent may change",
    covers: isFileLimit,
    good: ({ change }) => (change ? `${change.files.length} ${change.files.length === 1 ? "file" : "files"} changed.` : nothingFound())
  },
  {
    question: "Is the change within the risk this project allows?",
    heading: "Risk",
    covers: (check) => check.id === "scope.policy",
    good: (_report, [check]) => check.detail
  },
  {
    question: "Does what you wanted to keep still work?",
    heading: "What must keep working",
    covers: inSection("behaviors"),
    good: (_report, checks) => titles(checks)
  },
  {
    question: "Do the commands you chose pass?",
    heading: "Your commands",
    covers: inSection("acceptance"),
    good: (_report, checks) => titles(checks)
  },
  {
    question: "Are the tests from before the task still in place and passing?",
    heading: "Tests from before the task",
    covers: (check) => check.section === "tests" && !isAboutNewCode(check),
    good: nothingFound
  },
  {
    question: "Does a test notice every change in the code?",
    heading: "Tests for the changed code",
    covers: isAboutNewCode,
    good: (_report, checks) => checks[checks.length - 1].detail,
    openLabel: "No",
    goodLabel: (report) => (allowsUntested(report) ? "Yes, except where you allowed it" : "Yes")
  },
  {
    question: "Are the packages the project uses in order?",
    heading: "Packages",
    covers: inSection("dependencies"),
    good: nothingFound
  },
  {
    question: "Does a passing command stand behind everything the agent says?",
    heading: "What the agent says",
    covers: inSection("claims"),
    good: (_report, checks) => `${titles(checks)} (only the command was checked, not the words)`
  },
  {
    question: "Could AgentShield see all changes?",
    heading: "Finding the changes",
    covers: inSection("change"),
    good: nothingFound,
    onlyProblems: true
  },
  {
    question: "Does it still work together with what was merged in the meantime?",
    heading: "Together with work merged in the meantime",
    covers: inSection("combined"),
    good: nothingFound
  }
];

/** Details name files such as price.js, so only a full stop before a new sentence counts. */
const firstSentence = (text: string): string => text.split(/(?<=\.)\s+(?=[A-Z"])/)[0];

/** The title of these checks is text from the task. The titles of all others are sentences about a good result. */
const hasOwnWords = (check: ReportCheck) => /^(behaviors|claims|acceptance)\.\d+$/.test(check.id);

function shortAnswers(report: DecisionReport): string[] {
  // The question about allowed files already reports this.
  const outOfScope = report.checks.some((check) => check.id === "scope.respected" && check.status === "failed");
  const checks = report.checks.filter((check) => !(outOfScope && check.id === "scope.policy" && !check.decision));
  return topics.flatMap((topic) => {
    const own = checks.filter(topic.covers);
    const open = (["failed", "missing"] as const).flatMap((status) => own.filter((check) => check.status === status));
    if (!own.length || (topic.onlyProblems && !open.length)) {
      return [];
    }
    const status = open[0]?.status ?? "passed";
    // A change that was not tried stays unknown.
    const label = status === "missing" && topic.openLabel && open.some((check) => check.id !== "tests.tried") ? topic.openLabel
      : status === "passed" && topic.goodLabel ? topic.goodLabel(report) : answerLabels[status];
    const text = open.length
      ? [...new Set(open.map((check) => (hasOwnWords(check) ? `${ownWords(check)}${check.status === status ? "" : " (not known)"}` : firstSentence(check.detail).replace(/\.$/, ""))))].join("; ")
      : topic.good(report, own);
    return [`- ${topic.question} **${label}.** ${inline(text)}`];
  });
}

function meaning(report: DecisionReport): string {
  const { verdict, checks } = report;
  const count = (status: CheckStatus) => checks.filter((check) => check.status === status).length;
  if (verdict === "accepted") {
    const tested = checks.some((check) => check.id === "tests.noticed");
    return "The work keeps to the task you approved, your commands and the tests from before the task pass"
      + `${allowsUntested(report) ? ", and a test notices every change except in the files you allowed without one" : tested ? ", and a test notices every change in the code" : ""} `
      + `(${checks.length} of ${checks.length} checks). This does not prove that the code is free of errors. Read the change before you merge it.`;
  }
  if (verdict === "rejected") {
    const unknown = count("missing");
    return `Do not merge this work yet. ${count("failed")} of ${checks.length} checks failed${unknown ? `, and the result of ${unknown} is not known` : ""}.`;
  }
  return `Do not merge this work yet. No check failed, but the result of ${count("missing")} of ${checks.length} checks is not known. The work may be fine; nothing shows it yet.`;
}

function table(headers: string[], rows: string[][]): string[] {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(inline).join(" | ")} |`)
  ];
}

const section = (title: string, lines: string[]): string[] => (lines.length ? [title, "", ...lines, ""] : []);

function scopeExceptions({ answers }: DecisionReport): string[] {
  return answers.scopeExceptions.length
    ? [
      "The reasons are the agent's own words. AgentShield has not verified them.",
      "",
      ...table(["File", "Problem", "Reason given by the agent"], answers.scopeExceptions.map((item) => [
        item.path,
        item.problem === "protected" ? "Protected, and you did not name it" : "Outside the task",
        item.agentReason ?? "None given"
      ]))
    ]
    : [];
}

const result = (exitCode: number | null) =>
  (exitCode === null ? "Did not finish" : exitCode === 0 ? "Passed" : `Failed (exit code ${exitCode})`);

function commandRuns({ answers }: DecisionReport): string[] {
  return answers.commandRuns.length
    ? table(["Command", "Result", "Ran on the code as it is now", "Time"], answers.commandRuns.flatMap(({ command, exitCode, onDeliveredCode, ranAt, earlier }) => [
      [command, result(exitCode), onDeliveredCode ? "Yes" : "No, or not known", ranAt ? readableTime(ranAt) : "Never"],
      ...(earlier
        ? [[`${command} (recorded in the task, does not count)`, result(earlier.exitCode), onDeliveredCode && earlier.sameCode ? "Yes" : "No, or not known", readableTime(earlier.ranAt)]]
        : [])
    ]))
    : ["The task names no command."];
}

function untestedLines(lines: UntestedLines | null): string[] {
  if (!lines) {
    return ["Not measured."];
  }
  const { measured, places, unmeasured, notes } = lines;
  return [
    ...(places.length
      ? [
        "None of your commands ran this code, so nothing shows that it works. The work is accepted only when a test runs it or you allow it. Code that runs only in a browser is listed too.",
        "",
        ...table(["File", "Line", "Did not run"], untestedRows(lines))
      ]
      : measured && !notes.length ? ["None found. A line that ran can still be wrong: a test must also check its result."] : []),
    ...notes.flatMap((note, index) => [...(places.length || index ? [""] : []), inline(note)]),
    ...(unmeasured.length
      ? [...(places.length || notes.length ? [""] : []), "Not measured:", "", ...unmeasured.map(({ file, reason }) => `- ${inline(`${file}: ${reason}.`)}`)]
      : [])
  ];
}

function unnoticedChanges(unnoticed: UnnoticedChanges | null): string[] {
  if (!unnoticed) {
    return ["Not tried."];
  }
  const { changes, tried, untried, untriedFiles, reason } = unnoticed;
  if (!tried && !untried) {
    return ["There was no change to try."];
  }
  return [
    ...(changes.length
      ? [
        "AgentShield put the old code back at these places, one at a time, and your commands still passed. So no test shows that the new code is right there. If the change was only meant to tidy up the code, that is expected, but you have to say so in the task.",
        "",
        ...table(["File", "Line", "Before", "Now"], unnoticedRows(unnoticed))
      ]
      : tried ? [`None found in ${tried} change(s): with the old code put back, a command failed each time.`] : []),
    ...(untried ? [...(tried ? [""] : []), inline(`Not tried: ${untried} change(s) in ${untriedFiles.join(", ")}. ${reason ?? "The time was up."}`)] : [])
  ];
}

const FILE_STATUS: Record<string, string> = { A: "New", M: "Changed", D: "Deleted", R: "Renamed", "?": "New" };

function changedFiles({ change }: DecisionReport): string[] {
  const describe = (file: ChangedFile) => (file.isDeleted ? "Deleted" : FILE_STATUS[file.status.charAt(0)] ?? file.status);
  return [
    ...(change?.files.length
      ? table(["File", "What happened", "Lines added", "Lines removed"],
        change.files.map((file) => [file.path, describe(file), String(file.additions), String(file.deletions)]))
      : []),
    ...(change?.uncheckedFiles.length
      ? [...(change.files.length ? [""] : []), `Changed but not checked (ignorePaths or AgentShield's own files): ${change.uncheckedFiles.map(inline).join(", ")}`]
      : [])
  ];
}

/** The verdict and the next steps come first, in words that need no knowledge of AgentShield. The evidence follows. */
export function renderReportMarkdown(report: DecisionReport): string {
  const { answers, change, task, verdict } = report;
  // Next to an accepted verdict the limits matter most. Otherwise the reader first needs to know what is wrong.
  const limits = section("## What this verdict does not tell you", report.notCovered.map((item) => `- ${inline(item)}`));
  const steps = answers.decisions.filter((decision) => !answers.hints.includes(decision));
  const lines = [
    `# AgentShield report: ${inline(task.scope || task.id)}`,
    "",
    `**Verdict: ${verdictLabels[verdict]}**`,
    "",
    meaning(report),
    "",
    ...(verdict === "accepted" ? limits : []),
    ...section("## What to do now", [
      ...steps.map((step, index) => `${index + 1}. ${inline(step)}`),
      ...(verdict === "accepted" ? [] : [`${steps.length + 1}. Then run this report again.`])
    ]),
    ...section("## Short answers", shortAnswers(report)),
    ...section("## Worth a look", answers.hints.length
      ? ["These points do not change the verdict.", "", ...answers.hints.map((hint) => `- ${inline(hint)}`)]
      : []),
    ...(verdict === "accepted" ? [] : limits),
    "# Details",
    "",
    "Everything below shows where the answers above come from.",
    "",
    ...section("## Files that went beyond the task", scopeExceptions(report)),
    ...section("## Your commands", commandRuns(report)),
    ...section("## Changed code that no test ran", untestedLines(answers.untestedLines)),
    ...section("## Changes that no test notices", unnoticedChanges(answers.unnoticedChanges)),
    ...section("## Changed files", changedFiles(report)),
    "## Every check",
    "",
    ...topics.flatMap((topic) => {
      const checks = report.checks.filter(topic.covers);
      return section(`### ${topic.heading}`, checks.length
        ? table(["Result", "Check", "What AgentShield saw"], checks.map((check) => [statusLabels[check.status], conditionTitle(check), check.detail]))
        : []);
    }),
    "## About this report",
    "",
    `- Task: ${inline(task.scope)} (${inline(task.id)}, ${task.status})`,
    `- Agent: ${inline(task.agentName)}`,
    ...(task.summary ? [`- Summary: ${inline(task.summary)}`] : []),
    ...(change ? [`- Compared: commit ${change.baseCommit.slice(0, 12)} with the files as they are now (last commit ${change.headCommit.slice(0, 12)})`] : []),
    ...(change?.contentDigest ? [`- Fingerprint of the code: ${change.contentDigest}`] : []),
    `- Created: ${readableTime(report.generatedAt)}`
  ];
  return `${lines.join("\n")}\n`;
}
