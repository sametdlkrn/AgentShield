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

  it("counts only a run on exactly the delivered code", () => {
    const run = task(0);
    expect(commandEvidence(run, "npm test", { contentDigest: "sha256:a" }).status).toBe("missing");
    run.evidence![0].contentDigest = "sha256:a";
    expect(commandEvidence(run, "npm test", { contentDigest: "sha256:a" }).status).toBe("passed");
    expect(commandEvidence(run, "npm test", { contentDigest: "sha256:b" }).status).toBe("missing");
    expect(commandEvidence(run, "npm test", { contentDigest: undefined }).status).toBe("missing");
  });

  it("treats a run older than the last change to an ignored protected file as missing", () => {
    const run = task(0);
    run.evidence![0].contentDigest = "sha256:a";
    const delivered = (ignoredChangedAt: number) => ({ contentDigest: "sha256:a", ignoredChangedAt });
    expect(commandEvidence(run, "npm test", delivered(Date.parse(ranAt) - 1)).status).toBe("passed");
    expect(commandEvidence(run, "npm test", delivered(Date.parse(ranAt) + 1)).status).toBe("missing");
  });

  it("uses the command the user linked to a behavior, without a claim", () => {
    const linked = { ...task(0), claims: [], behaviorTests: [{ behavior: "Timeout stays 30s", files: [], command: "npm test" }] };
    expect(behaviorEvidence(linked, "Timeout stays 30s").status).toBe("passed");
    expect(behaviorEvidence({ ...linked, evidence: task(1).evidence }, "Timeout stays 30s").status).toBe("failed");
  });

  it("leaves a behavior without a matching claim as missing", () => {
    expect(behaviorEvidence(task(0), "Errors are logged").status).toBe("missing");
  });
});
