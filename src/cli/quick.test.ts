import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { nextSize } from "../core/quickCheck";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), content);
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
    return { output: stripVTControlCharacters(lines.join("\n")), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

/**
 * Commands that match are stopped at once, as if their time was up. How long the real thing takes depends on how busy
 * the computer is, so the tests of what happens afterwards must not wait for it.
 */
function stopAtOnce(slow: RegExp): void {
  vi.doMock("../core/claims", async (original) => {
    const claims = await original<typeof import("../core/claims")>();
    return { ...claims, runWithin: ((...args) => (slow.test(args[1]) ? Promise.resolve(null) : claims.runWithin(...args))) as typeof claims.runWithin };
  });
}

const testOf = (file: string, check: string) => `const test = require("node:test");\ntest("${file}", () => { if (!(${check})) throw new Error("wrong"); });\n`;
const create = (...accept: string[]) => cli("task", "create", "--agent", "a", "--scope", "Change a", "--files", "src/**", "--preserve", "still works",
  ...(accept.length ? accept : ["node build.js", "node --test"]).flatMap((command) => ["--accept", command]));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-quick-"));
  git("init", "-q", "-b", "main");
  await write("build.js", "process.exit(require('fs').existsSync('src/broken') ? 1 : 0);\n");
  await write("slow.js", "setTimeout(() => {}, 60000);\n");
  await write("src/a.js", "module.exports = 1;\n");
  await write("src/a.test.js", testOf("a", "require('./a') < 5"));
  await write("src/far.test.js", testOf("far", "false"));
  git("add", "-A");
  git("commit", "-qm", "first");
});
afterEach(async () => {
  vi.doUnmock("../core/claims");
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("quick", () => {
  it("runs only the tests that use the change, and gives no verdict", async () => {
    await create();
    await write("src/a.js", "module.exports = 2;\n");
    await write("src/lonely.js", "");
    const record = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(0);
    expect(output).toContain("Nothing wrong found so far. This is not a verdict.");
    expect(output).toContain("Passed:\n- node build.js\n- src/a.test.js");
    expect(output).not.toContain("ran to its end");
    expect(output).toContain("No test is known to use this changed code:\n- src/lonely.js");
    expect(output).toContain("Not run: 1 test file(s) without a known link");
    expect(output).not.toMatch(/No result|accepted\b(?! --approved)/i);
    expect(await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8")).toBe(record);
  });

  it("stops at a failing test and names what has no result", async () => {
    await create();
    await write("src/a.js", "module.exports = 9;\n");
    await write("src/b.test.js", testOf("b", "require('./b') < 5"));
    await write("src/b.js", "module.exports = require('./a');\n");
    await write("src/c.test.js", testOf("c", "require('./b')"));
    git("add", "src/c.test.js", "src/b.js", "src/b.test.js");
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(2);
    expect(output).toContain("Problem found.\n- A test fails in src/b.test.js.");
    expect(output).toMatch(/No result.*:\n- src\/c\.test\.js\n- src\/a\.test\.js/);
  });

  it("stops at a failing command before any test", async () => {
    await create();
    await write("src/broken", "");
    await write("src/a.js", "module.exports = 2;\n");
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(2);
    expect(output).toContain("- \"node build.js\" fails.");
    expect(output).not.toContain("Running: node --test");
  });

  it("names a command that was stopped, and still runs the tests after it", async () => {
    stopAtOnce(/slow/);
    await create("node slow.js", "node --test");
    await write("src/a.js", "module.exports = 2;\n");
    const { output, exitCode } = await cli("quick", "--seconds", "600");
    expect(exitCode).toBe(0);
    expect(output).toContain("Passed:\n- src/a.test.js\nNo result");
    expect(output).toContain("- node slow.js");
  });

  it("does not call it clear when nothing ran to its end", async () => {
    await create("node slow.js");
    await write("src/a.js", "module.exports = 2;\n");
    const { output, exitCode } = await cli("quick", "--seconds", "2");
    expect(exitCode).toBe(1);
    expect(output).toContain("Nothing is known yet. Nothing ran to its end within 2 seconds.");
    expect(output).toContain("- node slow.js\n- src/a.test.js");
  });

  it("says so when only other commands ran to their end", async () => {
    stopAtOnce(/slow/);
    await create("node build.js", "node slow.js");
    await write("src/a.js", "module.exports = 2;\n");
    const { output, exitCode } = await cli("quick", "--seconds", "600");
    expect(exitCode).toBe(0);
    expect(output).toContain("This is not a verdict.\nNo test of the changed code ran to its end. For more time, add for example --seconds 180.\nPassed:\n- node build.js\n");
  });

  it("goes on with one test at a time after a slow one", async () => {
    stopAtOnce(/new\.test/);
    await create("node --test");
    await write("src/a.js", "module.exports = 2;\n");
    await write("src/new.test.js", "require('node:test')('slow', () => new Promise((done) => setTimeout(done, 60000)));\n");
    const { output, exitCode } = await cli("quick", "--seconds", "600");
    expect(exitCode).toBe(0);
    expect(output).toContain("Passed:\n- src/a.test.js\nNo result");
    expect(output).toContain("- src/new.test.js");
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(root, ".git/agentshield/slow-tests.json"), "utf8")))).toEqual(["src/new.test.js"]);
  });

  it("leaves a test that was too slow last time for the end, and still names it", async () => {
    stopAtOnce(/new\.test/);
    await create("node --test");
    await write("src/a.js", "module.exports = 2;\n");
    await write("src/new.test.js", testOf("new", "true"));
    await write(".git/agentshield/slow-tests.json", "{\"src/new.test.js\":900000}");
    const { output } = await cli("quick", "--seconds", "600");
    expect(output).toMatch(/Running: .*a\.test\.js[^]*Running: .*new\.test\.js/);
    expect(output).toMatch(/No result.*:\n- src\/new\.test\.js/);
  });

  it("names the closest tests and counts the rest when many have no result", async () => {
    stopAtOnce(/./);
    await create("node --test");
    await write("src/a.js", "module.exports = 2;\n");
    for (let index = 0; index < 30; index += 1) await write(`src/t${index}.test.js`, "require('./a');\n");
    const { output } = await cli("quick", "--seconds", "600");
    expect(output.match(/^- src\/.*\.test\.js$/gm)).toHaveLength(20);
    expect(output).toContain("- and 11 more test files that use the change");
  });

  it("names all files of a group in which a test fails", async () => {
    await create("node --test");
    for (const name of ["x", "y", "z"]) await write(`src/${name}.test.js`, testOf(name, String(name === "x")));
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(2);
    expect(output).toContain("- A test fails in one of these files: src/y.test.js, src/z.test.js.");
  });

  it("starts nothing when the time is already up, and says when there is no command", async () => {
    await create();
    await write("src/a.js", "module.exports = 2;\n");
    const { output, exitCode } = await cli("quick", "--seconds", "1");
    expect(exitCode).toBe(1);
    expect(output).not.toContain("Running:");
    await fs.rm(path.join(root, "AGENT_TASKS.md"));
    await cli("task", "create", "--agent", "a", "--scope", "Change a", "--files", "src/**");
    await write("src/a.js", "module.exports = 3;\n");
    expect(await cli("quick")).toMatchObject({ exitCode: 1, output: expect.stringContaining("This task has no command to run.") });
  });

  it("finds a change that is riskier than the project allows", async () => {
    await create();
    await write("src/auth/login.js", "1;\n");
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(2);
    expect(output).toMatch(/- Risk \w+ is above the allowed MEDIUM\. .*Auth or payments code changed: src\/auth\/login\.js/);
  });

  it("does not guess the task or the change", async () => {
    await create();
    await create();
    expect((await cli("quick")).output).toMatch(/Several tasks are open\. Name one with --task:\n- TASK-\d+: Change a\n- TASK-/);
    await fs.rm(path.join(root, "AGENT_TASKS.md"));
    await create();
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    expect(await cli("quick")).toMatchObject({ exitCode: 1, output: expect.stringContaining("The changes could not be checked: ") });
  });

  it("finds a file outside the task and a removed test without running anything", async () => {
    await create();
    await write("build.js", "");
    await fs.rm(path.join(root, "src/a.test.js"));
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(2);
    expect(output).toContain("- Outside the task: build.js");
    expect(output).toContain("src/a.test.js: ");
    expect(output).not.toContain("Running:");
  });

  it("runs no command of a task record that was edited", async () => {
    await create();
    await write("src/a.js", "module.exports = 2;\n");
    const file = path.join(root, "AGENT_TASKS.md");
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("node build.js", "node slow.js"));
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(2);
    expect(output).toContain("The task record was edited");
    expect(output).not.toContain("Running:");
  });

  it("says when there is nothing to look at", async () => {
    expect(await cli("quick")).toMatchObject({ exitCode: 1, output: expect.stringContaining("No task is open.") });
    for (const seconds of ["0", "soon", "4000"]) {
      expect(await cli("quick", "--seconds", seconds)).toMatchObject({ exitCode: 1, output: expect.stringContaining("Give --seconds a number") });
    }
    await create();
    expect(await cli("quick")).toMatchObject({ exitCode: 1, output: expect.stringContaining("No file changed since this task started") });
    expect(await cli("quick", "--task", "TASK-1")).toMatchObject({ exitCode: 1, output: expect.stringContaining("Task not found: TASK-1") });
  });

  it("does not blame the code when the packages are missing", async () => {
    await write("package.json", "{\"dependencies\":{\"left-pad\":\"1.0.0\"}}");
    git("add", "-A");
    git("commit", "-qm", "packages");
    await create();
    await write("src/a.js", "module.exports = 2;\n");
    const { output, exitCode } = await cli("quick");
    expect(exitCode).toBe(1);
    expect(output).toContain("packages are not installed");
  });
});

it("starts with small groups and grows only while the time allows it", () => {
  expect(nextSize(1, 100, 30_000)).toBe(3);
  expect(nextSize(20, 100, 30_000)).toBe(27);
  expect(nextSize(3, 3_000, 8_000)).toBe(4);
  expect(nextSize(1, 9_000, 10_000)).toBe(1);
});
