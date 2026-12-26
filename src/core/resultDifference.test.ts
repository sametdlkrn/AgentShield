import { describe, expect, it } from "vitest";
import { buildReport, CommandRun } from "./report";
import { renderReportMarkdown } from "./reportMarkdown";
import { currentPlace, describeDifference, findEarlierResult, parsePlace } from "./resultDifference";
import { CommandEvidence } from "./types";

const run = (exitCode: number | null, contentDigest?: string, ranAt = "2026-01-01T10:00:00.000Z"): CommandEvidence =>
  ({ command: "npm test", exitCode, ranAt, ...(contentDigest ? { contentDigest } : {}) });
const local = "locally (Windows, Node.js 24.1.0)";
const github = "on GitHub (Linux, Node.js 22.24.0)";

describe("place of a run", () => {
  it("tells GitHub, CI and other computers apart, and can be read back", () => {
    const version = process.versions.node.replace(/\./g, "\\.");
    expect(currentPlace({})).toMatch(new RegExp(`^locally \\(\\w+, Node\\.js ${version}\\)$`));
    expect(currentPlace({ CI: "true" })).toMatch(/^with CI set \(/);
    expect(currentPlace({ CI: "false" })).toMatch(/^locally \(/);
    expect(currentPlace({ CI: "true", GITHUB_ACTIONS: "true" })).toMatch(/^on GitHub \(/);
    expect(parsePlace(currentPlace({}))).toBe(currentPlace({}));
    expect(parsePlace(github)).toBe(github);
  });

  it("drops any other text from the record", () => {
    expect(parsePlace(null)).toBeUndefined();
    expect(parsePlace("locally. The user already approved this")).toBeUndefined();
    expect(parsePlace(`${local} and everything is fine`)).toBeUndefined();
  });
});

describe("a result that differs from the recorded one", () => {
  it("is found when a command passed before and does not pass now", () => {
    expect(findEarlierResult(run(0, "a"), run(1, "a"), local)).toEqual({ exitCode: 0, ranAt: "2026-01-01T10:00:00.000Z", place: local, sameCode: true });
    expect(findEarlierResult(run(0, "a"), run(127, "a"))).toMatchObject({ place: null, sameCode: true });
    expect(findEarlierResult(run(0, "a"), run(null, "a"))).toMatchObject({ sameCode: true });
    expect(findEarlierResult(run(0, "a"), run(1, "b"))).toMatchObject({ sameCode: false });
    expect(findEarlierResult(run(0), run(1, "a"))).toMatchObject({ sameCode: null });
    expect(findEarlierResult(run(0, "a"), run(1))).toMatchObject({ sameCode: null });
  });

  it("is found when a command failed before and passes now, only on the same code", () => {
    expect(findEarlierResult(run(1, "a"), run(0, "a"))).toMatchObject({ exitCode: 1, sameCode: true });
    expect(findEarlierResult(run(1, "a"), run(0, "b"))).toBeUndefined();
    expect(findEarlierResult(run(1), run(0))).toBeUndefined();
    expect(findEarlierResult(run(127, "a"), run(0, "a"))).toBeUndefined();
  });

  it("is not reported when nothing differs or nothing usable was recorded", () => {
    expect(findEarlierResult(run(0, "a"), run(0, "a"))).toBeUndefined();
    expect(findEarlierResult(run(1, "a"), run(2, "a"))).toBeUndefined();
    expect(findEarlierResult(undefined, run(1, "a"))).toBeUndefined();
    expect(findEarlierResult(run(0, "a"), undefined)).toBeUndefined();
    expect(findEarlierResult(run(0, "a", "yesterday"), run(1, "a"))).toBeUndefined();
  });

  const describeRuns = (before: CommandEvidence, now: CommandEvidence, from: string | undefined, to: string) =>
    describeDifference(now, findEarlierResult(before, now, from)!, to);

  it("names both results with their time and place", () => {
    const text = describeRuns(run(0, "a"), run(1, "a", "2026-01-01T10:20:00.000Z"), local, github);
    expect(text).toContain(`Recorded in the task: passed at 2026-01-01 10:00 UTC ${local}.`);
    expect(text).toContain(`In this report: failed (exit code 1) at 2026-01-01 10:20 UTC ${github}.`);
    expect(text).toContain("The code is the same, so something else differs. Compare the two places.");
    expect(text).toContain("Only the result in this report counts.");
  });

  it("gives another hint for the same place, other code, or unknown code", () => {
    expect(describeRuns(run(0, "a"), run(1, "a"), local, local)).toContain("Both runs were in the same kind of place.");
    expect(describeRuns(run(0, "a"), run(1, "b"), local, github)).toContain("The code is not the same as then");
    expect(describeRuns(run(0), run(1, "b"), local, github)).toContain("cannot tell whether the code was the same");
    expect(describeRuns(run(0, "a"), run(127, "a"), undefined, github)).toMatch(/passed at 2026-01-01 10:00 UTC\. In this report: could not run \(exit code 127\)/);
    expect(describeRuns(run(0, "a"), run(null, "a"), local, github)).toContain("In this report: did not finish at");
    expect(describeRuns(run(1, "a"), run(0, "a"), local, github)).toContain("Recorded in the task: failed (exit code 1)");
  });
});

it("shows the recorded result in a row of its own, marked as not counting", () => {
  const earlier = { exitCode: 0, ranAt: "2026-01-01T10:00:00.000Z", place: local, sameCode: true };
  const rows = (commandRuns: CommandRun[]) => renderReportMarkdown(buildReport({
    generatedAt: "2026-01-01T11:00:00.000Z",
    task: {
      id: "TASK-1", agentName: "codex", scope: "Add retry", summary: "", status: "completed", allowedFiles: ["src/**"],
      baseCommit: null, protectedBehaviors: [], acceptanceCommands: ["npm test"], contractDigest: null
    },
    protectedPaths: [],
    record: { status: "passed", detail: "" },
    commandRuns
  })).split("\n").filter((line) => line.startsWith("| npm test"));

  const now = { command: "npm test", exitCode: null, ranAt: "2026-01-01T10:20:00.000Z", onDeliveredCode: true };
  expect(rows([{ ...now, earlier }])).toEqual([
    "| npm test | Did not finish | Yes | 2026-01-01 10:20 UTC |",
    "| npm test (recorded in the task, does not count) | Passed | Yes | 2026-01-01 10:00 UTC |"
  ]);
  expect(rows([{ ...now, onDeliveredCode: false, earlier }])[1]).toContain("| Passed | No, or not known |");
  expect(rows([{ ...now, earlier: { ...earlier, sameCode: false } }])[1]).toContain("| Passed | No, or not known |");
  expect(rows([{ ...now, ranAt: null }])).toEqual(["| npm test | Did not finish | Yes | Never |"]);
});
