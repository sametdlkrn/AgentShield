import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
let outside: string;
let code: string;

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root
  });
}

async function write(file: string, content: string): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

/** Runs the real command line entry point against `root`. */
async function cli(...args: string[]): Promise<{ output: string; exitCode: number }> {
  const lines: string[] = [];
  const capture = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const log = vi.spyOn(console, "log").mockImplementation(capture);
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;

  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", root, ...args];
    vi.resetModules();
    await (await import("./index")).finished;
    return { output: lines.join("\n"), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

async function createTask(...extra: string[]): Promise<string> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Add subtraction", "--files", "src/**",
    "--preserve", "add still sums two numbers", "--accept", "node verify.js", "--behavior-command", "1: 1", ...extra);
  code = /Approval code: (\S+)/.exec(output)![1];
  return /TASK-\d+/.exec(output)![0];
}

async function report(id: string): Promise<{ exitCode: number; report: any }> {
  const { output, exitCode } = await cli("report", id, "--json", "--require-accepted", ...(code ? ["--approved", code] : []));
  return { exitCode, report: JSON.parse(output) };
}

const working = "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n";
const claims = ["--claim", "1: add still sums two numbers"];

beforeEach(async () => {
  code = "";
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-report-"));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-out-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write("src/math.js", "exports.add = (a, b) => a + b;\n");
  await write("verify.js", "process.exit(require('./src/math.js').add(2, 3) === 5 ? 0 : 1);\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(async () => {
  // Windows can hold a handle for a moment after git exits.
  for (const directory of [root, outside]) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const allowed = ["--allow-untested", "src/math.js: subtraction is tested by hand"];

describe("report command", () => {
  it("accepts a committed change whose claims are backed by a passing command", async () => {
    const id = await createTask(...allowed);
    await write("src/math.js", working);
    git("add", "-A");
    git("commit", "-qm", "work");
    await cli("task", "complete", id, ...claims);

    const result = await report(id);
    expect(result.report.reasons).toEqual([expect.stringMatching(/^All \d+ checks passed\.$/)]);
    expect(result.report.verdict).toBe("accepted");
    expect(result.report.change.files).toEqual([expect.objectContaining({ path: "src/math.js", committedOnly: true })]);
    expect(result.exitCode).toBe(0);
  });

  it("does not accept changed code that no test ran, unless the user allows it", async () => {
    const id = await createTask();
    await write("src/math.js", working);
    await cli("task", "complete", id, ...claims);

    const { output, exitCode } = await cli("report", id, "--require-accepted", "--approved", code);
    expect(exitCode).toBe(1);
    expect(output).toContain("**Verdict: INSUFFICIENT EVIDENCE**");
    expect(output).toContain("| src/math.js | 2 (part) | (a, b) => a - b");
    expect(output).toContain("No test ran some of the changed code: src/math.js (line 2 (part)).");
    expect(output).toContain("- Does a test notice every change in the code? **No.**");

    // The task keeps its starting point, so the same work is measured again.
    const created = await cli("task", "create", "--replaces", code, "--agent", "test", "--scope", "Add subtraction", "--files", "src/**",
      "--preserve", "add still sums two numbers", "--accept", "node verify.js", "--behavior-command", "1: 1", ...allowed);
    const [, newId] = /Task: (TASK-\d+)/.exec(created.output)!;
    const newCode = /Approval code: (\S+)/.exec(created.output)![1];
    expect(newCode).not.toBe(code);
    await cli("task", "complete", newId, ...claims);
    const accepted = await cli("report", "--require-accepted", "--approved", newCode);
    expect(accepted.exitCode).toBe(0);
    expect(accepted.output).toContain("- Whether the changed code is right in the files you allowed without a test: src/math.js (subtraction is tested by hand).");
    expect(accepted.output).toContain("**Yes, except where you allowed it.**");
  });

  it("rejects when the command contradicts the claim", async () => {
    const id = await createTask();
    await write("src/math.js", "exports.add = (a, b) => a - b;\n");
    await cli("task", "complete", id, ...claims);

    const result = await report(id);
    expect(result.report.verdict).toBe("rejected");
    expect(result.report.reasons.join("\n")).toContain('"node verify.js" failed (exit code 1)');
    expect(result.exitCode).toBe(2);
  });

  it("rejects a committed file outside the task scope", async () => {
    const id = await createTask();
    await write("src/math.js", working);
    await write("other.js", "x\n");
    git("add", "-A");
    git("commit", "-qm", "work");
    await cli("task", "complete", id, ...claims);

    const result = await report(id);
    expect(result.report.verdict).toBe("rejected");
    expect(result.report.reasons.join("\n")).toContain("other.js");
  });

  it("reports insufficient evidence before the task is closed", async () => {
    const id = await createTask();
    await write("src/math.js", working);

    const result = await report(id);
    expect(result.report.verdict).toBe("insufficient_evidence");
    expect(result.report.missingEvidence.join("\n")).toContain("Nobody recorded what the agent says is done");
    expect(result.exitCode).toBe(1);
  });

  it("does not count a recorded result when a file changes after the command ran", async () => {
    const id = await createTask(...allowed);
    await write("src/math.js", working);
    await cli("task", "complete", id, ...claims);
    expect((await report(id)).report.verdict).toBe("accepted");

    // The old file time is restored, so only the content shows the change.
    const { atime, mtime } = await fs.stat(path.join(root, "src/math.js"));
    await write("src/math.js", `${working}// later\n`);
    await fs.utimes(path.join(root, "src/math.js"), atime, mtime);
    code = "";
    const result = await report(id);
    expect(result.report.verdict).toBe("insufficient_evidence");
    expect(result.report.missingEvidence.join("\n")).toContain("Run it again");
  });

  it("does not count a recorded result when a file is deleted after the command ran", async () => {
    await write("src/lib/extra.js", "x\n");
    git("add", "-A");
    git("commit", "-qm", "extra");
    const id = await createTask();
    await write("src/math.js", working);
    await cli("task", "complete", id, ...claims);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await fs.rm(path.join(root, "src/lib/extra.js"));

    code = "";
    const result = await report(id);
    expect(result.report.verdict).toBe("insufficient_evidence");
    expect(result.report.missingEvidence.join("\n")).toContain("Run it again");
  });

  it("rejects a task record edited after it was closed", async () => {
    const id = await createTask();
    await write("src/math.js", "exports.add = (a, b) => a - b;\n");
    await cli("task", "complete", id, ...claims);
    const record = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    await write("AGENT_TASKS.md", record.replace("exit 1", "exit 0").replace("[refuted]", "[verified]"));
    code = "";

    const result = await report(id);
    expect(result.report.verdict).toBe("rejected");
    expect(result.report.reasons.join("\n")).toContain("digest");
  });

  it("does not accept a task record from before contracts existed", async () => {
    await write("AGENT_TASKS.md", "### TASK-1\n- Agent: old\n- Status: completed\n- Scope: x\n- Summary:\n- Allowed Files:\n  - src/**\n");
    await write("src/math.js", working);

    const result = await report("TASK-1");
    expect(result.report.verdict).toBe("insufficient_evidence");
    expect(result.report.change).toBeNull();
  });

  it("writes JSON and Markdown files, and fails for an unknown task", async () => {
    const id = await createTask();
    await cli("report", id, "--out", outside);
    expect(JSON.parse(await fs.readFile(path.join(outside, `${id}.json`), "utf8")).task.id).toBe(id);
    expect(await fs.readFile(path.join(outside, `${id}.md`), "utf8")).toContain("**Verdict: INSUFFICIENT EVIDENCE**");

    expect((await cli("report", "TASK-404")).exitCode).toBe(1);
  });
});
