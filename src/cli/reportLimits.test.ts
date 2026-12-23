import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root });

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

const TEST = "node test/price.test.js";

interface Contract {
  accept?: string[];
  /** Number of the command linked to the behavior. */
  linked?: number;
  claim?: string;
}

/** Starts a task, lets `work` play the agent, and closes the task. Returns the approval code. */
async function doTask(work: () => Promise<void>, { accept = [TEST], linked = 1, claim = "1: All tests pass" }: Contract = {}): Promise<string> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Round", "--files", "src/**", "--preserve", "Totals stay correct",
    ...accept.flatMap((command) => ["--accept", command]), "--behavior-command", `1: ${linked}`, "--allow-untested", "src/**: other tests cover this rule");
  await work();
  await cli("task", "complete", /TASK-\d+/.exec(output)![0], "--claim", claim);
  return /Approval code: (\S+)/.exec(output)![1];
}

async function report(code: string, ...options: string[]): Promise<{ report: any; exitCode: number }> {
  const { output, exitCode } = await cli("report", "--json", "--require-accepted", "--approved", code, ...options);
  return { report: JSON.parse(output), exitCode };
}

const good = "exports.total = (prices) => prices.reduce((sum, price) => sum + price, 0) + 0;\n";
const bad = good.replace("sum + price", "sum - price");

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-limits-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write(".gitignore", ".env\n");
  await write(".env", "SECRET=1\n");
  await write("src/price.js", good.replace(" + 0;", ";"));
  await write("src/old.js", "1;\n");
  await write("src/older.js", "2;\n");
  await write("build.js", "require('./src/price.js');\n");
  await write("dist/app.js", "1;\n");
  await write("test/price.test.js", "require('node:assert').equal(require('../src/price.js').total([10, 5]), 15);\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("accepting only what was shown", () => {
  it("does not accept a broken behavior behind a command that looks at nothing", async () => {
    const code = await doTask(() => write("src/price.js", bad), { accept: ["node -e 0"] });
    const { report: result, exitCode } = await report(code);
    expect(exitCode).toBe(1);
    expect(result.answers.conditions.missing).toContain("Totals stay correct");
    const decisions = result.answers.decisions.join("\n");
    expect(decisions).toContain("\"node -e 0\" does not look at the code");
    expect(decisions).toContain("No acceptance command runs the tests this project already has");
  });

  it("does not accept a link to a command that looks at nothing, even when another command runs the tests", async () => {
    const code = await doTask(() => write("src/price.js", good), { accept: [TEST, "node -e 0"], linked: 2 });
    const { report: result, exitCode } = await report(code);
    expect(exitCode).toBe(1);
    expect(result.answers.conditions.missing).toEqual(["Totals stay correct"]);
  });

  it("does not accept when only a build ran and the project has tests", async () => {
    const code = await doTask(() => write("src/price.js", bad), { accept: ["node build.js"] });
    const { report: result, exitCode } = await report(code);
    expect(exitCode).toBe(1);
    expect(result.answers.conditions.missing).toEqual(["The tests from before the task still pass: node build.js"]);
  });

  it("accepts a link to a build next to the tests, and says that no test was seen", async () => {
    const code = await doTask(() => write("src/price.js", good), { accept: [TEST, "node build.js"], linked: 2 });
    const { report: result, exitCode } = await report(code);
    expect(result.missingEvidence).toEqual([]);
    expect(exitCode).toBe(0);
    expect(result.answers.conditions.met).toContain("The command passes, without running a test: node build.js");
    expect(result.notCovered.join("\n")).toContain("Whether the command you linked really tests this: Totals stay correct.");
  });
});

describe("what a verdict does not cover", () => {
  it("does not present the text of a claim as proven", async () => {
    const code = await doTask(() => write("src/price.js", good), { claim: "1: The payment system is secure" });
    const { output, exitCode } = await cli("report", "--require-accepted", "--approved", code);
    expect(exitCode).toBe(0);
    expect(output.indexOf("does not read or judge the text of a claim")).toBeLessThan(output.indexOf("## What to do now"));
    expect(output).toContain("**Yes.** \"The payment system is secure\" (only the command was checked, not the words)");
    expect(output).toContain("| Passed | Command behind the claim \"The payment system is secure\" |");
    expect(output).not.toContain("| Passed | The payment system is secure |");
  });

  it("separates a report that skipped ignored files from one that compared them", async () => {
    const code = await doTask(() => write("src/price.js", good));
    const local = await report(code);
    const ci = await report(code, "--skip-ignored-files");
    expect([local.exitCode, ci.exitCode]).toEqual([0, 0]);
    expect(local.report.notCovered.join("\n")).not.toContain(".env");
    expect(ci.report.notCovered[0]).toContain("the two reports do not cover the same");

    await write(".env", "SECRET=2\n");
    expect((await report(code)).exitCode).toBe(2);
    expect((await report(code, "--skip-ignored-files")).exitCode).toBe(0);
  });

  it("names changed files that ignorePaths leaves out, and code in a language it cannot measure", async () => {
    const code = await doTask(async () => {
      await write("src/price.js", good);
      await write("src/tool.py", "print(1)\n");
      await write("dist/app.js", "2;\n");
    });
    const text = (await report(code)).report.notCovered.join("\n");
    expect(text).toContain("Look at them yourself: dist/app.js.");
    expect(text).toContain("Whether a test runs the changed code in: src/tool.py.");
  });
});

describe("a rejected change", () => {
  it("names the command, the changed files and what rests on them, once", async () => {
    const code = await doTask(async () => {
      await write("src/price.js", bad);
      await write("src/old.js", "3;\n");
    });
    const { report: result, exitCode } = await report(code);
    expect(exitCode).toBe(2);
    const about = result.answers.decisions.filter((item: string) => item.includes("Send the work back"));
    expect(about).toEqual(["Something that worked before is now broken: Totals stay correct. The tests from before the task pass with the old code "
      + `and fail with the new code ("${TEST}"). Look here first: src/old.js, src/price.js. Send the work back. Only if you wanted this to change, `
      + "create the task again with --replaces <approval code> and name each changed test file itself in --files."]);
  });

  it("names the files that make a change too risky", async () => {
    const code = await doTask(async () => {
      await write("src/price.js", good);
      await fs.rm(path.join(root, "src/old.js"));
      await fs.rm(path.join(root, "src/older.js"));
    });
    const { report: result, exitCode } = await report(code);
    expect(exitCode).toBe(2);
    expect(result.reasons.join("\n")).toContain("src/old.js: file deletion");
    expect(result.answers.decisions[0]).toContain("src/older.js: file deletion");
    expect(result.answers.decisions[0]).not.toContain("src/price.js");
  });
});
