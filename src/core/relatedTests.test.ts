import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../testing/git.mts";
import type { AgentTask } from "./types";
import { findUnnoticedChanges, UnnoticedChanges } from "./unnoticedChanges";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

/** What ran in the copy, in order. */
let ran: string[];
let stuck: RegExp | undefined;

vi.mock("./claims", async (original) => {
  const claims = await original<typeof import("./claims")>();
  return {
    ...claims,
    // The clock is moved by hand, so that these tests do not depend on the speed of the computer.
    runWithin: async (root: string, command: string, env: NodeJS.ProcessEnv) => {
      ran.push(command.replace(`${ALL} --passWithNoTests`, "only").replace(ALL, "all"));
      vi.setSystemTime(Date.now() + (command.endsWith(" run") ? 20_000 : 1_000));
      return stuck?.test(command) ? null : claims.runWithin(root, command, env, 300_000);
    }
  };
});

const ALL = "node node_modules/vitest/vitest.mjs run";
let root: string;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), content);
}
/** The lines between keep the first and the last line two changes of their own. */
const source = (first: string, last = "") => `${first}\n${"// same\n".repeat(5)}${last}\n`;
const testOf = (check: string, name = "a") => `const value = require("../src/${name}");\nif (!(${check})) process.exit(1);\n`;

beforeEach(async () => {
  ran = [];
  stuck = undefined;
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-related-")));
  git("init", "-q");
  await write(".gitignore", "node_modules/\n");
  // Runs each test file in the same process, all of them or only the named ones.
  await write("node_modules/vitest/vitest.mjs", `
    import fs from "node:fs"; import path from "node:path"; import { createRequire } from "node:module";
    const load = createRequire(path.resolve("tests/x.js"));
    const named = process.argv.slice(3).filter((word) => !word.startsWith("-"));
    globalThis.named = named.length > 0;
    for (const file of fs.readdirSync("tests").sort()) if (!named.length || named.includes("tests/" + file)) load("./" + file);
  `);
  await write("src/a.js", source("module.exports = 1;"));
  await write("src/b.js", "module.exports = 1;\n");
  await write("tests/b.test.js", testOf("value === 1", "b"));
  await write("tests/a.test.js", testOf("value > 0"));
  git("add", "-A");
  git("commit", "-qm", "first");
  await write("src/a.js", source("module.exports = 2;"));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function find(changedPaths: string[], commands = [ALL], minutes = 10): Promise<UnnoticedChanges> {
  const task = {
    id: "TASK-1", agentName: "a", scope: "s", summary: "", status: "active", allowedFiles: ["src/**"], baseCommit: git("rev-parse", "HEAD"), protectedBehaviors: [],
    contractDigest: null, acceptanceCommands: commands, evidence: commands.map((command) => ({ command, exitCode: 0 }))
  } as unknown as AgentTask;
  return findUnnoticedChanges(root, task, { changedPaths, isUnchecked: () => false, untested: [], isMeasured: () => false, minutes });
}

it("needs only the related tests when they notice the change, and checks once that they pass without it", async () => {
  await write("tests/a.test.js", testOf("value === 2"));
  await write("src/a.js", source("module.exports = 2;", "module.exports.more = 1;"));
  await write("tests/more.test.js", testOf("value === 2"));
  const result = await find(["src/a.js", "tests/a.test.js", "tests/more.test.js"]);
  expect(result).toMatchObject({ tried: 2, untried: 0 });
  // The second change is seen by no test, so there everything ran.
  expect(result.changes).toMatchObject([{ startLine: 7 }]);
  const only = "only tests/a.test.js tests/more.test.js";
  expect(ran).toEqual(["all", only, only, only, "all"]);
});

it("runs everything before it says that no test notices a change", async () => {
  expect((await find(["src/a.js"])).changes).toMatchObject([{ file: "src/a.js", before: "module.exports = 1;" }]);
  expect(ran).toEqual(["all", "only tests/a.test.js", "all"]);
});

it("finds what only a test without a known link notices", async () => {
  await write("tests/hidden.test.js", "const name = '../src/' + 'a';\nif (require(name) !== 2) process.exit(1);\n");
  expect(await find(["src/a.js", "tests/hidden.test.js"])).toMatchObject({ changes: [], tried: 1 });
  expect(ran).toEqual(["all", "only tests/a.test.js", "all"]);
});

it("does not count related tests that fail for another reason", async () => {
  await write("tests/a.test.js", `${testOf("value > 0")}if (globalThis.named) process.exit(1);\n`);
  await write("build.js", "");
  const result = await find(["src/a.js", "tests/a.test.js", "build.js"], ["node build.js", ALL]);
  expect(result).toMatchObject({ changes: [{ file: "src/a.js" }], tried: 1 });
  const only = "only tests/a.test.js";
  // With the old code, then on the present code, then the change again from the start.
  expect(ran).toEqual(["node build.js", "all", "node build.js", only, "node build.js", only, "node build.js", "all"]);
});

it("goes on with the whole command when the related tests take too long, and names fewer the next time", async () => {
  stuck = /passWithNoTests/;
  await write("tests/more.test.js", testOf("value > 0"));
  await write("src/a.js", source("module.exports = 2;", "module.exports.more = 1;"));
  expect(await find(["src/a.js", "tests/more.test.js"])).toMatchObject({ changes: [{}, {}], tried: 2 });
  expect(ran).toEqual(["all", "only tests/more.test.js tests/a.test.js", "all", "only tests/more.test.js", "all"]);
});

it("checks only once that the related tests pass without the change", async () => {
  await write("src/a.js", source("module.exports = 2;", "globalThis.more = 1;"));
  await write("tests/a.test.js", testOf("value === 2 && globalThis.more === 1"));
  expect(await find(["src/a.js", "tests/a.test.js"])).toMatchObject({ changes: [], tried: 2 });
  const only = "only tests/a.test.js";
  expect(ran).toEqual(["all", only, only, only]);
});

it("runs everything at once for a file that no test is known to use", async () => {
  await write("src/c.js", "module.exports = 1;\n");
  expect(await find(["src/c.js"])).toMatchObject({ changes: [{ file: "src/c.js" }], tried: 1 });
  expect(ran).toEqual(["all", "all"]);
});

it.each([[ALL, 4], ["node build.js run", 3]])("does not count a change that %s had no time for, and says how long all would take", async (slow, minutesNeeded) => {
  await write("build.js", "");
  await write("src/b.js", source("module.exports = 1;", "globalThis.other = 1;"));
  await write("src/a.js", source("module.exports = 2;", "globalThis.more = 1;"));
  const result = await find(["src/a.js", "src/b.js", "build.js"], [slow, "node build.js"], 1);
  expect(result).toMatchObject({ tried: 1, untried: 2, minutesNeeded });
  expect(result.changes).toHaveLength(1);
});
