import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
let now: number;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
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

interface Task { id: string; code: string }

/** One finished task on the current branch, committed in `commits` steps. */
async function work(name: string, files: string, steps: Record<string, string | null>[], ...extra: string[]): Promise<Task> {
  // Task ids are made from the time in seconds.
  vi.setSystemTime(now += 1000);
  const { output } = await cli("task", "create", "--agent", name, "--scope", `Work on ${name}`, "--files", files, ...extra);
  const id = /TASK-\d+/.exec(output)![0];
  for (const [index, step] of steps.entries()) {
    for (const [file, content] of Object.entries(step)) {
      if (content === null) await fs.rm(path.join(root, file));
      else await write(file, content);
    }
    if (index === steps.length - 1) await cli("task", "complete", id, "--claim", "1: It works");
    // Only the last commit holds the record, as when the user commits AGENT_TASKS.md at the end.
    git("add", "-A", "--", ".", ...(index === steps.length - 1 ? [] : [":!AGENT_TASKS.md"]));
    git("commit", "-qm", `${name} ${index + 1}`);
  }
  return { id, code: /Approval code: (\S+)/.exec(output)![1] };
}

/** The same on a branch of its own, made from main. */
async function branch(name: string, ...rest: [string, Record<string, string | null>[], ...string[]]): Promise<Task> {
  git("switch", "-qc", name, "main");
  const task = await work(name, ...rest);
  git("switch", "-q", "main");
  return task;
}

/** Merges a branch into main, as a pull request does. */
async function merge(name: string): Promise<void> {
  try {
    git("merge", "-q", "--no-ff", "-m", `Merge ${name}`, name);
  } catch {
    await cli("task", "resolve");
    git("commit", "-q", "--no-edit");
  }
}

async function plan(id: string, ...extra: string[]): Promise<{ plan: any; exitCode: number }> {
  const before = [git("rev-parse", "HEAD"), git("for-each-ref"), git("status", "--porcelain"), git("count-objects")];
  const { output, exitCode } = await cli("undo-plan", id, "--from", "main", "--json", ...extra);
  expect([git("rev-parse", "HEAD"), git("for-each-ref"), git("status", "--porcelain"), git("count-objects")]).toEqual(before);
  return { plan: JSON.parse(output), exitCode };
}

const checks = (result: any, status: string): string[] =>
  result.checks.filter((check: any) => check.status === status).map((check: any) => `${check.title}: ${check.detail}`);

/** Runs the printed commands as the user would. */
async function follow(commands: string[]): Promise<string> {
  let output = "";
  for (const command of commands) {
    const words = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2]);
    const [program, ...args] = words.map((word) => word === "TASK_ID_FROM_ABOVE" ? /TASK-\d+/.exec(output)![0] : word);
    if (program === "git") {
      // A revert that needs "task resolve" exits with an error first.
      try { git(...args); } catch (error) { if (args[0] !== "revert") throw error; }
    } else {
      vi.setSystemTime(now += 1000);
      const result = await cli(...args);
      expect(result.exitCode).toBe(0);
      output += result.output;
    }
  }
  return output;
}

const read = (file: string) => fs.readFile(path.join(root, file), "utf8").catch(() => null);
const PRICE = "exports.price = () => 5;\n";
const price = (value: number) => `require('assert').strictEqual(require('../src/price').price(), ${value});\n`;

const cents = () => branch("cents", "src/price.js,test/price.test.js",
  [{ "src/price.js": "exports.price = () => 500;\n", "test/price.test.js": price(500) }], "--accept", "node test/price.test.js");
const greeting = () => branch("greeting", "src/greeting.js", [{ "src/greeting.js": "exports.greeting = 'hi';\n" }], "--accept", "node src/greeting.js");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: now = Date.UTC(2026, 0, 1) });
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-undo-"));
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  await write("src/price.js", PRICE);
  await write("test/price.test.js", price(5));
  await cli("task", "list");
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("undo-plan for single commits", () => {
  it("asks which commits belong to the task, then undoes all of them", async () => {
    const first = await work("one", "src/one.js,src/price.js", [{ "src/price.js": "exports.price = () => 6;\n" }, { "src/one.js": "" }], "--accept", "node src/one.js");
    await work("two", "src/two.js", [{ "src/two.js": "" }], "--accept", "node src/two.js");
    const { plan: open, exitCode } = await plan(first.id);
    expect([open.verdict, exitCode]).toEqual(["uncertain", 1]);
    expect(checks(open, "missing")).toEqual([expect.stringContaining("\"one 1\"")]);

    const [, last, earlier] = git("rev-list", "main").split("\n");
    expect((await cli("undo-plan", first.id, "--from", "main", "--commit", earlier)).output).toContain("Name it with --commit too");
    const { plan: result } = await plan(first.id, "--commit", earlier, "--commit", last);
    expect(result.verdict).toBe("safe");
    await follow(result.commands);
    expect([await read("src/price.js"), await read("src/one.js"), await read("src/two.js")]).toEqual([PRICE, null, ""]);
    expect(await read("AGENT_TASKS.md")).not.toContain(`### ${first.id}`);

    git("switch", "-q", "main");
    git("merge", "-q", `undo/${first.id}`);
    expect((await cli("undo-plan", first.id, "--from", "main")).output).toContain("is not in main");
  });
});

describe("undo-plan with open branches", () => {
  it("finds an open branch that needs the undone work, and accepts one that does not", async () => {
    const first = await cents();
    await merge("cents");
    const other = await greeting();
    const needs = await branch("total", "src/total.js", [{ "src/total.js": "require('assert').strictEqual(require('./price').price(), 500);\n" }], "--accept", "node src/total.js");
    await branch("quiet", "src/quiet.js", [{ "src/quiet.js": "" }], "--accept", "node src/quiet.js");
    await merge("quiet");
    const { plan: result } = await plan(first.id, "--with", "greeting", "--with", "total", "--approved", other.code, "--approved", needs.code);
    expect(checks(result, "failed")).toEqual([expect.stringMatching(/^total, .*node src\/total\.js: It passes now and fails, twice, when total is merged after the undo/)]);
    expect(checks(result, "passed")).toContainEqual(expect.stringMatching(/^greeting, .*node src\/greeting\.js: It passes/));
    expect((await plan(first.id, "--with", "total")).plan.checks).toContainEqual(expect.objectContaining({ title: "Commands of total are known", status: "missing" }));
  });

  it("notices a branch that would bring the undone work back", async () => {
    const first = await cents();
    git("switch", "-q", "cents");
    git("switch", "-qc", "stacked");
    const next = await work("next", "src/next.js", [{ "src/next.js": "" }], "--accept", "node src/next.js");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "cents");
    git("commit", "-qm", "cents squashed");
    const { plan: result } = await plan(first.id, "--with", "stacked", "--approved", next.code);
    expect(checks(result, "failed")).toEqual([expect.stringContaining("stacked does not bring the undone work back: The branch holds its own copy")]);
  });

  it("says that unmerged work needs no undo, and can take one task out of its branch", async () => {
    git("switch", "-qc", "shared");
    const first = await work("one", "src/one.js", [{ "src/one.js": "" }], "--accept", "node src/one.js");
    await work("two", "src/two.js", [{ "src/two.js": "" }], "--accept", "node src/two.js");
    git("switch", "-q", "main");
    const { output, exitCode } = await cli("undo-plan", first.id, "--from", "main", "--with", "shared");
    expect(exitCode).toBe(1);
    expect(output).toContain("It is on shared. Leave that work unmerged");
    const inside = await cli("undo-plan", first.id, "--from", "shared");
    expect(inside.exitCode).toBe(0);
    expect(inside.output).toContain("SAFE TO UNDO");
  });
});
