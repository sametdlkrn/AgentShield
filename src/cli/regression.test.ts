import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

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
  const progress = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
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
    for (const spy of [log, error, progress]) spy.mockRestore();
  }
}

const loginTest = `const { login } = require("./login");
const it = (title, run) => { run(); };
it("rejects a wrong password", () => { require("assert").strictEqual(login("no"), false); });
`;

async function createTask(...extra: string[]): Promise<{ id: string; code: string }> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Password reset", "--files", "src/**",
    "--preserve", "Login works", "--accept", "node verify.js", ...extra);
  return { id: /TASK-\d+/.exec(output)![0], code: /Approval code: (\S+)/.exec(output)![1] };
}

async function finish(task: { id: string; code: string }): Promise<{ report: any; exitCode: number }> {
  await cli("task", "complete", task.id, "--claim", "1: Login works");
  const { output, exitCode } = await cli("report", "--json", "--require-accepted", "--approved", task.code);
  return { report: JSON.parse(output), exitCode };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-kept-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write("src/login.js", "exports.login = (password) => password === \"ok\";\n");
  await write("src/login.test.js", loginTest);
  await write("verify.js", "require('./src/login.test.js');\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("report on existing behavior", () => {
  it("accepts a feature that leaves the linked test alone", async () => {
    const task = await createTask("--behavior-test", "1: src/login.test.js");
    await write("src/reset.js", "exports.reset = () => true;\n");
    const { report, exitCode } = await finish(task);
    expect(report.reasons).toEqual([expect.stringMatching(/^All \d+ checks passed\.$/)]);
    expect(exitCode).toBe(0);
  });

  it("rejects a broken behavior behind a test that was edited to pass", async () => {
    const task = await createTask("--behavior-test", "1: src/login.test.js");
    await write("src/login.js", "exports.login = () => true;\n");
    await write("src/login.test.js", loginTest.replace("false", "true"));
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(2);
    expect(report.answers.commandRuns[0].exitCode).toBe(0);
    expect(report.answers.conditions.failed).toEqual(expect.arrayContaining([
      "Login works", "Tests from the start of the task pass on the present code: node verify.js"
    ]));
    expect(report.answers.decisions.join("\n")).toContain("Suspected only, look at it yourself: src/login.test.js");
  });

  it("does not accept a behavior without a test, even with a passing claim", async () => {
    const task = await createTask();
    await write("src/reset.js", "exports.reset = () => true;\n");
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.claims.proven).toEqual(["Login works"]);
    expect(report.answers.conditions.missing).toEqual(["Login works"]);
  });
});
