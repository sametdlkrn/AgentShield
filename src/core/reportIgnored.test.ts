import { expect, it } from "vitest";
import { buildReport } from "./report";

it.each([[undefined, "missing"], [true, undefined]])("treats ignored files without a record as a gap, unless they were skipped on purpose: %s", (ignoredFilesSkipped, status) => {
  const report = buildReport({
    generatedAt: "2026-01-01T00:00:00.000Z",
    task: {
      id: "TASK-1", agentName: "codex", scope: "Add retry", summary: "", status: "completed", allowedFiles: ["src/**"], baseCommit: "a".repeat(40),
      protectedBehaviors: [], acceptanceCommands: [], contractDigest: "sha256:x"
    },
    protectedPaths: [],
    record: { status: "passed", detail: "" },
    change: { baseCommit: "a".repeat(40), headCommit: "b".repeat(40), files: [], uncheckedFiles: [], ignoredFilesChecked: false, ...(ignoredFilesSkipped ? { ignoredFilesSkipped } : {}) }
  });
  expect(report.checks.find((check) => check.id === "change.ignored")?.status).toBe(status);
});
