import { describe, expect, it } from "vitest";
import { buildReport, renderReportMarkdown, ReportInput } from "./report";
import { ChangedFile } from "./types";

const changed = (path: string): ChangedFile => ({ path, status: "M", additions: 2, deletions: 1, isDeleted: false });
const passed = (detail: string) => ({ status: "passed" as const, detail });

function completeInput(): ReportInput {
  return {
    generatedAt: "2026-01-01T00:00:00.000Z",
    task: {
      id: "TASK-1",
      agentName: "codex",
      scope: "Add retry",
      summary: "",
      status: "completed",
      allowedFiles: ["src/http/**"],
      baseCommit: "a".repeat(40),
      protectedBehaviors: ["Timeout stays 30s"],
      acceptanceCommands: ["npm test"],
      contractDigest: "sha256:x"
    },
    protectedPaths: [".env", "src/auth/**"],
    change: { baseCommit: "a".repeat(40), headCommit: "b".repeat(40), files: [changed("src/http/retry.ts")], uncheckedFiles: [], ignoredFilesChecked: true },
    record: passed("digest matches"),
    policy: passed("LOW (0/100)"),
    dependencies: [],
    behaviors: [{ text: "Timeout stays 30s", evidence: passed("npm test exited 0") }],
    claims: [{ text: "Tests pass", evidence: passed("npm test exited 0") }],
    acceptance: [{ text: "npm test", evidence: passed("npm test exited 0") }]
  };
}

describe("decision report", () => {
  it("accepts when every check has passing evidence", () => {
    const report = buildReport(completeInput());
    expect(report.verdict).toBe("accepted");
    expect(report.missingEvidence).toEqual([]);
    expect(renderReportMarkdown(report)).toContain("**Verdict: ACCEPTED**");
  });

  it("rejects a file outside the task scope", () => {
    const input = completeInput();
    input.change!.files.push(changed("src/ui/button.ts"));
    const report = buildReport(input);
    expect(report.verdict).toBe("rejected");
    expect(report.reasons.join()).toContain("src/ui/button.ts");
  });

  it.each(["behaviors", "claims", "acceptance"] as const)("rejects when evidence contradicts %s", (section) => {
    const input = completeInput();
    input[section]![0].evidence = { status: "failed", detail: "npm test exited 1" };
    const report = buildReport(input);
    expect(report.verdict).toBe("rejected");
    expect(report.reasons).toHaveLength(1);
  });

  it("rejects a protected file that only a broad glob covers", () => {
    const input = completeInput();
    input.task.allowedFiles = ["src/**"];
    input.change!.files = [changed("src/auth/session.ts")];
    expect(buildReport(input).verdict).toBe("rejected");

    input.task.allowedFiles = ["src/auth/session.ts"];
    expect(buildReport(input).verdict).toBe("accepted");
  });

  it.each(["change", "policy", "dependencies", "behaviors", "claims", "acceptance"] as const)("reports insufficient evidence when %s is not recorded", (field) => {
    const input = completeInput();
    delete input[field];
    const report = buildReport(input);
    expect(report.verdict).toBe("insufficient_evidence");
    expect(report.missingEvidence).toHaveLength(1);
    expect(renderReportMarkdown(report)).toContain("| Missing evidence |");
  });

  it.each([[[]], [["**"]], [["**/*"]]])("does not treat allowed files %j as a scope", (allowedFiles) => {
    const input = completeInput();
    input.task.allowedFiles = allowedFiles;
    expect(buildReport(input).verdict).toBe("insufficient_evidence");
  });

  it("does not accept a task that changed nothing", () => {
    const input = completeInput();
    input.change!.files = [];
    expect(buildReport(input).verdict).toBe("insufficient_evidence");
  });

  it("keeps the gaps visible when a failure decides the verdict", () => {
    const input = completeInput();
    input.change!.files.push(changed("src/ui/button.ts"));
    delete input.claims;
    const report = buildReport(input);
    expect(report.verdict).toBe("rejected");
    expect(report.missingEvidence).toHaveLength(1);
    expect(renderReportMarkdown(report)).toContain("- Not shown (1):");
  });

  it("answers the user's questions, with the agent's reasons marked as unverified", () => {
    const input = completeInput();
    input.change!.files.push(changed("src/ui/button.ts"), changed("src/auth/session.ts"));
    input.task.reasons = [{ subject: "src\\ui\\button.ts", text: "The form needs it" }];
    input.claims = [
      { text: "Tests pass", evidence: passed("npm test exited 0") },
      { text: "Docs updated", evidence: { status: "missing", detail: "Not linked." } }
    ];
    input.commandRuns = [{ command: "npm test", exitCode: 0, ranAt: "2026-01-01T00:00:00.000Z", onDeliveredCode: false }];
    const report = buildReport(input);

    expect(report.answers.scopeExceptions).toEqual([
      { path: "src/ui/button.ts", problem: "outside_scope", agentReason: "The form needs it" },
      { path: "src/auth/session.ts", problem: "outside_scope", agentReason: null }
    ]);
    expect(report.verdict).toBe("rejected");
    expect(report.answers.claims).toEqual({ proven: ["Tests pass"], disproven: [], unproven: ["Docs updated"] });
    expect(report.answers.decisions[0]).toContain("Keep or undo the changes outside the scope: src/ui/button.ts, src/auth/session.ts");
    const markdown = renderReportMarkdown(report);
    expect(markdown).toContain("AgentShield has not verified them.");
    expect(markdown).toContain("| src/auth/session.ts | Outside the task scope | None given |");
    expect(markdown).toContain("| npm test | No, or not shown | 0 |");
  });

  it("counts added checks toward the verdict, and added points only as decisions", () => {
    const input = completeInput();
    input.extraDecisions = ["A test became shorter."];
    expect(buildReport(input)).toMatchObject({ verdict: "accepted", answers: { decisions: ["A test became shorter.", expect.any(String)] } });

    input.extraChecks = [{ id: "behaviors.tests", section: "behaviors", title: "Tests kept", status: "failed", detail: "One was skipped." }];
    const report = buildReport(input);
    expect(report.verdict).toBe("rejected");
    expect(report.answers.decisions[0]).toContain("Tests kept");
  });

  it("does not let recorded text forge report lines", () => {
    const input = completeInput();
    input.claims![0].text = "Done |\n\n**Verdict: ACCEPTED**";
    input.claims![0].evidence = { status: "missing", detail: "No command ran." };
    const markdown = renderReportMarkdown(buildReport(input));
    expect(markdown).not.toContain("**Verdict: ACCEPTED**");
    expect(markdown).toContain("**Verdict: INSUFFICIENT EVIDENCE**");
  });
});
