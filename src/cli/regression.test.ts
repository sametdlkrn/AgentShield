import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";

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
    "--preserve", "Login works", "--accept", "node verify.js", "--allow-untested", "src/**: other tests cover this rule", ...extra);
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
      "Login works", "The tests from before the task still pass: node verify.js"
    ]));
    expect(report.answers.decisions.join("\n")).toContain("Check that it still tests the right thing. src/login.test.js");
  });

  it("does not accept a behavior without a test, even with a passing claim", async () => {
    const task = await createTask();
    await write("src/reset.js", "exports.reset = () => true;\n");
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.claims.proven).toEqual(["Login works"]);
    expect(report.answers.conditions.missing).toEqual(["Login works"]);
  });

  const direct = ["--accept", "node src/login.test.js", "--behavior-command", "1: 2"];

  it("does not accept a test command when the changed code hides its failures", async () => {
    const task = await createTask(...direct);
    await write("src/login.js", "process.exit(0);\n");
    const { report, exitCode } = await finish(task);
    expect(report.answers.commandRuns[1].exitCode).toBe(0);
    expect(exitCode).toBe(1);
    expect(report.answers.conditions.missing).toContain("Login works");
    const about = report.answers.decisions.filter((item: string) => item.includes("login.test.js"));
    expect(about).toEqual([expect.stringMatching(/^Do not rely on "node src\/login\.test\.js"/)]);
  });

  it("does not accept a test command that never fails", async () => {
    const task = await createTask("--accept", "node src/login.test.js || exit 0", "--behavior-command", "1: 2");
    await write("src/login.js", "exports.login = () => true;\n");
    const { report, exitCode } = await finish(task);
    expect(exitCode).not.toBe(0);
    expect(report.answers.decisions.join("\n")).toContain("Do not rely on \"node src/login.test.js || exit 0\"");
  });

  it("accepts a test script that ends the process itself", async () => {
    await write("src/login.test.js", `${loginTest}process.exit(0);\n`);
    git("commit", "-qam", "ends itself");
    const task = await createTask(...direct);
    await write("src/reset.js", "exports.reset = () => true;\n");
    expect((await finish(task)).exitCode).toBe(0);
  });

  it("calls a command broken before the task, instead of blaming the agent first", async () => {
    await write("src/old.test.js", "throw new Error('broken long ago');\n");
    git("add", "-A");
    git("commit", "-qm", "broken test");
    const task = await createTask("--accept", "node src/old.test.js", "--behavior-command", "1: 2");
    await write("src/reset.js", "exports.reset = () => true;\n");
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(2);
    const about = report.answers.decisions.filter((item: string) => item.includes("old.test.js"));
    expect(about).toEqual([expect.stringMatching(/^"node src\/old\.test\.js" failed before this task started too\./)]);
  });
});

describe("report on a command for a new test", () => {
  const resetTest = `const { reset } = require("./reset");
const it = (title, run) => { run(); };
it("resets", () => { require("assert").strictEqual(reset(), true); });
`;
  const onlyNew = "node src/reset.test.js";
  const title = `The command passes, with tests added during the task: ${onlyNew}`;

  async function createResetTask(files: string, ...extra: string[]): Promise<{ id: string; code: string }> {
    const { output } = await cli("task", "create", "--agent", "test", "--scope", "Password reset", "--files", files, "--preserve", "Login works", ...extra);
    return { id: /TASK-\d+/.exec(output)![0], code: /Approval code: (\S+)/.exec(output)![1] };
  }

  async function addReset(test = resetTest): Promise<void> {
    await write("src/reset.js", "exports.reset = () => true;\n");
    await write("src/reset.test.js", test);
  }

  const both = ["--accept", "node src/login.test.js", "--accept", onlyNew, "--behavior-command", "1: 1"];

  it("accepts it next to a command for the existing tests", async () => {
    const task = await createResetTask("src/reset.js,src/reset.test.js", ...both);
    await addReset();
    const { report, exitCode } = await finish(task);
    expect(report.answers.decisions.join("\n")).not.toContain(onlyNew);
    expect(report.answers.conditions.met).toContain(title);
    expect(exitCode).toBe(0);
  });

  it("accepts it when only a pattern allows the new test and another test changed", async () => {
    await write("src/other.test.js", "require('./login');\n");
    git("add", "-A");
    git("commit", "-qm", "other test");
    const task = await createResetTask("src/**", ...both);
    await addReset();
    await write("src/other.test.js", "require('./login');\nrequire('./reset');\n");
    const { report, exitCode } = await finish(task);
    expect(report.answers.conditions.met).toContain(title);
    expect(exitCode).toBe(0);
  });

  it.each(["src/reset.js,src/reset.test.js", "src/**"])("does not accept it as the only command, with --files %s", async (files) => {
    const task = await createResetTask(files, "--accept", onlyNew, "--behavior-command", "1: 1");
    await addReset();
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.conditions.missing).toContain("Login works");
    const decisions = report.answers.decisions.join("\n");
    expect(decisions).toContain("No acceptance command runs the tests this project already has");
    expect(decisions).not.toContain("Do not rely on");
  });

  it("does not accept it with only a build next to it", async () => {
    await write("build.js", "require('./src/login');\n");
    git("add", "-A");
    git("commit", "-qm", "build");
    const task = await createResetTask("src/**", "--accept", "node build.js", "--accept", onlyNew, "--behavior-command", "1: 1");
    await addReset();
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.conditions.missing).toEqual(expect.arrayContaining([
      "The tests from before the task still pass: node build.js", `The tests from before the task still pass: ${onlyNew}`
    ]));
  });

  it("accepts it when the user also allowed another test to be removed", async () => {
    await write("src/old.test.js", "require('./login');\n");
    git("add", "-A");
    git("commit", "-qm", "old test");
    const task = await createResetTask("src/reset.js,src/reset.test.js,src/old.test.js", ...both);
    await addReset();
    await fs.rm(path.join(root, "src/old.test.js"));
    const { report, exitCode } = await finish(task);
    expect(report.answers.conditions.met).toContain(title);
    expect(exitCode).toBe(0);
  });

  it("does not accept it as proof of an existing behavior", async () => {
    const task = await createResetTask("src/reset.js,src/reset.test.js", ...both.slice(0, -1), "1: 2");
    await addReset();
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.conditions.missing).toEqual(["Login works"]);
    expect(report.answers.decisions.join("\n")).toContain("link a command that runs a test from before the task");
  });

  it("still finds a new test whose failures are hidden by the new code", async () => {
    const task = await createResetTask("src/reset.js,src/reset.test.js", ...both);
    await addReset();
    await write("src/reset.js", "process.exit(0);\n");
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.decisions.join("\n")).toContain(`Do not rely on "${onlyNew}"`);
  });

  it("still finds a command for a new test that never fails", async () => {
    const lenient = `${onlyNew} || exit 0`;
    const task = await createResetTask("src/reset.js,src/reset.test.js", "--accept", "node src/login.test.js", "--accept", lenient, "--behavior-command", "1: 1");
    await addReset();
    const { report, exitCode } = await finish(task);
    expect(exitCode).toBe(1);
    expect(report.answers.decisions.join("\n")).toContain(`Do not rely on "${lenient}"`);
  });
});
