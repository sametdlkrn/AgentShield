import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completeTask } from "../core/tasks";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root
  });
}

function commit(): void {
  git("add", "-A");
  git("commit", "-qm", "work");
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

async function createTask(files = "src/**", command = "node verify.js"): Promise<{ id: string; code: string }> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Work", "--files", files,
    "--preserve", "still works", "--accept", command, "--behavior-command", "1: 1", "--allow-untested", "src/**: other tests cover this rule");
  return { id: /TASK-\d+/.exec(output)![0], code: /Approval code: (\S+)/.exec(output)![1] };
}

const emptyTasks = "# AgentShield Tasks\n\n<!-- AGENTSHIELD_TASKS_START -->\n<!-- AGENTSHIELD_TASKS_END -->\n";
const check = (...codes: string[]) => cli("check", "--fail-on-risk", ...codes.flatMap((code) => ["--approved", code]));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-approval-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write("src/a.js", "1\n");
  await write("verify.js", "process.exit(1);\n");
  commit();
});

afterEach(async () => {
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("check --approved", () => {
  it("passes for work inside the approved scope, however the code is typed", async () => {
    const { code } = await createTask();
    await write("src/a.js", "2\n");
    commit();

    const result = await check(code.toLowerCase().replace(/-/g, " "));
    expect(result.output).toContain("Approval: the task is the one you approved.");
    expect(result.exitCode).toBe(0);
  });

  it("fails when the record was deleted, even with nothing else changed", async () => {
    const { code } = await createTask();
    commit();
    await write("AGENT_TASKS.md", emptyTasks);
    commit();

    expect((await check()).exitCode).toBe(0);
    const result = await check(code);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain(`no task matches the approval code ${code}`);
    expect(result.output).toContain("Not within the rules");
  });

  it("fails when the record was replaced by a wider task", async () => {
    const { code } = await createTask();
    await write("AGENT_TASKS.md", emptyTasks);
    await createTask("**");
    await write("other.js", "x\n");
    commit();

    expect((await check()).exitCode).toBe(0);
    expect((await check(code)).exitCode).toBe(2);
  });

  it("does not let an extra task widen the scope", async () => {
    const { code } = await createTask();
    const extra = await createTask("**");
    await write("other.js", "x\n");
    commit();

    expect((await check()).exitCode).toBe(0);
    const result = JSON.parse((await cli("check", "--json", "--approved", code)).output);
    expect(result.passed).toBe(false);
    expect(result.unrelatedFiles).toEqual(["other.js"]);
    expect(result.findings).toContainEqual(expect.objectContaining({ message: "Task without an approval code ignored", detail: extra.id }));
  });

  it("uses the scope of every approved task", async () => {
    const first = await createTask();
    const second = await createTask("other.js");
    await write("src/a.js", "2\n");
    await write("other.js", "x\n");
    commit();

    expect((await check(first.code, second.code)).exitCode).toBe(0);
  });

  it("keeps the limits of an approved task that was closed", async () => {
    const { id, code } = await createTask();
    await completeTask(root, id);
    await write("other.js", "x\n");
    commit();

    expect((await check()).exitCode).toBe(0);
    expect((await check(code)).exitCode).toBe(2);
  });

  it("fails when the project rules were loosened after approval", async () => {
    const { code } = await createTask();
    await write("other.js", "x\n");
    await write("agentshield.config.json", JSON.stringify({ ignorePaths: ["**"], allowedRiskLevel: "CRITICAL" }));
    commit();

    expect((await check()).exitCode).toBe(0);
    expect((await check(code)).exitCode).toBe(2);
  });

  it("does not pass when the approved task has no starting commit", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    git("init", "-q");
    const { code } = await createTask("**");
    commit();

    const result = await check(code);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("no starting commit");
  });

  it("rejects a malformed code instead of ignoring it", async () => {
    await createTask();
    const result = await check("1234");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("is not an approval code");
  });
});

describe("report --approved", () => {
  const report = (id: string, ...args: string[]) => cli("report", id, "--require-accepted", ...args);

  it("never accepts without the code, even when every other check passes", async () => {
    await write("verify.js", "process.exit(0);\n");
    commit();
    const { id, code } = await createTask();
    await write("src/a.js", "2\n");
    await cli("task", "complete", id, "--claim", "1: still works");

    const without = await report(id);
    expect(without.output).toContain("Verdict: INSUFFICIENT EVIDENCE");
    expect(without.output).toContain("No approval code was given");
    expect(without.exitCode).toBe(1);
    expect((await report(id, "--approved", code)).exitCode).toBe(0);
  });

  it("finds the task by its code alone, and needs one of the two", async () => {
    const { id, code } = await createTask();
    expect((await cli("report", "--approved", code)).output).toContain(`(${id}, `);

    const neither = await cli("report");
    expect(neither.exitCode).toBe(1);
    expect(neither.output).toContain("Give a task id");
  });

  it("refuses a different task written under the same id", async () => {
    const { id, code } = await createTask();
    const record = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    await write("AGENT_TASKS.md", record.replace("node verify.js", "node -e 0"));

    const result = await report(id, "--approved", code);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain(`${id} is not approved`);
    expect(result.output).not.toContain("Verdict");
  });

  it("runs the commands again instead of trusting a forged result", async () => {
    const { id, code } = await createTask();
    await write("src/a.js", "2\n");
    // Written through AgentShield's own code, so the record carries a valid digest.
    await completeTask(root, id, {
      status: "completed",
      claims: [{ text: "still works", status: "verified", command: "node verify.js" }],
      evidence: [{ command: "node verify.js", exitCode: 0, ranAt: new Date(Date.now() + 1000).toISOString() }]
    });

    const result = await cli("report", id, "--json", "--require-accepted", "--approved", code);
    const parsed = JSON.parse(result.output);
    expect(parsed.verdict).toBe("rejected");
    expect(parsed.task.claims[0].status).toBe("refuted");
    expect(result.exitCode).toBe(2);
  });
});
