import { describe, expect, it } from "vitest";
import { behaviorEvidence, commandEvidence } from "./reportCollector";
import { AgentTask } from "./types";

const ranAt = "2026-01-01T10:00:00.000Z";

function task(exitCode: number | null): AgentTask {
  return {
    id: "TASK-1",
    agentName: "codex",
    scope: "Add retry",
    summary: "",
    status: "completed",
    allowedFiles: ["src/**"],
    baseCommit: null,
    protectedBehaviors: ["Timeout stays 30s"],
    acceptanceCommands: ["npm test"],
    contractDigest: null,
    claims: [{ text: "Timeout stays 30s", status: "verified", command: "npm test" }],
    evidence: [{ command: "npm test", exitCode, ranAt }]
  };
}

describe("report evidence", () => {
  it.each([
    [0, "passed"],
    [1, "failed"],
    [126, "missing"],
    [127, "missing"],
    [null, "missing"]
  ])("reads exit code %s as %s", (exitCode, status) => {
    expect(commandEvidence(task(exitCode), "npm test").status).toBe(status);
  });

  it("does not trust a verified claim whose command failed or never ran", () => {
    expect(behaviorEvidence(task(1), "Timeout stays 30s").status).toBe("failed");
    expect(behaviorEvidence({ ...task(0), evidence: [] }, "Timeout stays 30s").status).toBe("missing");
  });

  it("ignores a run of a command the task did not set", () => {
    expect(commandEvidence({ ...task(0), acceptanceCommands: [] }, "npm test").status).toBe("missing");
  });

  it("treats a run older than the last file change as missing", () => {
    expect(commandEvidence(task(0), "npm test", Date.parse(ranAt) - 1).status).toBe("passed");
    expect(commandEvidence(task(0), "npm test", Date.parse(ranAt) + 1).status).toBe("missing");
  });

  it("leaves a behavior without a matching claim as missing", () => {
    expect(behaviorEvidence(task(0), "Errors are logged").status).toBe("missing");
  });
});
