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

describe("undo-plan for merged work", () => {
  it("keeps the other agent's work, and its commands do what was tested", async () => {
    const [first, second] = [await cents(), await greeting()];
    await merge("cents");
    await merge("greeting");
    const { plan: result, exitCode } = await plan(first.id);
    expect(checks(result, "failed").concat(checks(result, "missing"))).toEqual([]);
    expect([result.verdict, exitCode]).toEqual(["safe", 0]);
    expect(result.files).toEqual(["src/price.js", "test/price.test.js"]);
    expect(result.notes).toEqual([expect.stringContaining("brings nothing back")]);

    const code = /Approval code: (\S+)/.exec(await follow(result.commands))![1];
    expect(git("status", "--porcelain")).toBe("");
    expect(await read("src/price.js")).toBe(PRICE);
    expect(await read("src/greeting.js")).toContain("hi");
    const records = await read("AGENT_TASKS.md");
    expect(records).toContain(`### ${second.id}`);
    expect(records).not.toContain(`### ${first.id}`);
    // The undo is itself a task that stays inside its scope.
    expect((await cli("check", "--fail-on-risk", "--approved", code, "--target", "main")).exitCode).toBe(0);
    const report = await cli("report", "--approved", code, "--target", "main", "--require-accepted");
    expect(report.output).toContain("ACCEPTED");
    expect(report.exitCode).toBe(0);
  });

  it("finds later work that needs the change, although git can undo it", async () => {
    const first = await cents();
    await merge("cents");
    const second = await branch("total", "src/total.js", [{
      "src/total.js": "const { price } = require('./price');\nrequire('assert').strictEqual(price() * 2, 1000);\n"
    }], "--accept", "node src/total.js");
    await merge("total");
    const { plan: result, exitCode } = await plan(first.id);
    expect([result.verdict, exitCode]).toEqual(["breaks_other_work", 2]);
    expect(checks(result, "failed")).toEqual([expect.stringMatching(new RegExp(`${second.id}.*node src/total.js: It passes now and fails, twice`))]);
    expect(result.suspicions).toEqual([expect.stringContaining("uses src/price.js, which the undo changed")]);
    expect(result.commands).toEqual([]);
  });

  it("says that it cannot when later work changed the same lines, and names that work", async () => {
    const first = await cents();
    await merge("cents");
    const second = await branch("euro", "src/price.js", [{ "src/price.js": "exports.price = () => 700;\n" }], "--accept", "node src/price.js");
    await merge("euro");
    const { plan: result, exitCode } = await plan(first.id);
    expect([result.verdict, exitCode]).toEqual(["not_separable", 2]);
    expect(checks(result, "failed")).toEqual([expect.stringContaining(second.id)]);
    expect(result.commands).toEqual([]);
  });

  it("separates changes in different places of one file and points at the file", async () => {
    const lines = (first: string, last: string) => [first, ...Array.from({ length: 10 }, (_, index) => `// ${index}`), last, ""].join("\n");
    await write("src/both.js", lines("// top", "// end"));
    git("add", "-A");
    git("commit", "-qm", "both");
    const first = await branch("top", "src/both.js", [{ "src/both.js": lines("exports.top = 1;", "// end") }], "--accept", "node src/both.js");
    await merge("top");
    await branch("end", "src/both.js", [{ "src/both.js": lines("exports.top = 1;", "exports.end = 1;") }], "--accept", "node src/both.js");
    await merge("end");
    const { plan: result } = await plan(first.id);
    expect(result.verdict).toBe("safe");
    expect(result.suspicions).toEqual([expect.stringMatching(/^src\/both\.js was changed by the undo and .*in different places/)]);
  });

  it("does not call it safe when untested code imports a deleted file, or a removed package", async () => {
    await write("package.json", "{}\n");
    git("add", "-A");
    git("commit", "-qm", "package");
    const first = await branch("helper", "src/helper.js,package.json",
      [{ "src/helper.js": "", "package.json": "{ \"dependencies\": { \"left-pad\": \"1.0.0\" } }\n" }],
      "--accept", "node src/helper.js", "--allow-dependency", "left-pad: pads");
    await merge("helper");
    await branch("user", "src/user.js,src/ok.js", [{ "src/user.js": "require('./helper');\nrequire('left-pad');\n", "src/ok.js": "" }], "--accept", "node src/ok.js");
    await merge("user");
    const { plan: result, exitCode } = await plan(first.id);
    expect([result.verdict, exitCode]).toEqual(["uncertain", 1]);
    expect(checks(result, "missing")).toEqual([
      expect.stringContaining("left-pad, which src/user.js still names"),
      expect.stringContaining("src/user.js imports src/helper")
    ]);
  });

  it("reports a behavior that loses its only test", async () => {
    const first = await branch("tests", "test/greeting.test.js", [{ "test/greeting.test.js": "" }], "--accept", "node test/greeting.test.js");
    await merge("tests");
    await branch("keeper", "src/k.js", [{ "src/k.js": "" }], "--accept", "node src/k.js", "--preserve", "Greeting works", "--behavior-test", "1: test/greeting.test.js");
    await merge("keeper");
    const { plan: result } = await plan(first.id);
    expect(result.verdict).toBe("breaks_other_work");
    expect(checks(result, "failed")).toEqual([expect.stringContaining("Greeting works: The undo removes its only test")]);
  });

  it("does not split a merge that brought two tasks, unless both may go", async () => {
    await greeting();
    await merge("greeting");
    git("switch", "-qc", "pair");
    const first = await work("one", "src/one.js", [{ "src/one.js": "" }], "--accept", "node src/one.js");
    const second = await work("two", "src/two.js", [{ "src/two.js": "" }], "--accept", "node src/two.js");
    git("switch", "-q", "main");
    await merge("pair");
    const { plan: alone } = await plan(first.id);
    expect(alone.verdict).toBe("not_separable");
    expect(checks(alone, "failed")).toEqual([expect.stringContaining(`--also ${second.id}`)]);
    const { plan: both } = await plan(first.id, "--also", second.id);
    expect(both.verdict).toBe("safe");
    expect(both.files).toEqual(["src/one.js", "src/two.js"]);
    expect(both.notes).toContainEqual(expect.stringContaining("The undo is itself a HIGH risk change"));
  });
});
