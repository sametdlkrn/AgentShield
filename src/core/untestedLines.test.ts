import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGitChanges } from "../git/gitClient";
import { runAcceptanceCommands } from "./claims";
import { AgentTask } from "./types";
import { findUntestedLines, untestedDecisions, UntestedLines, untestedRows } from "./untestedLines";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
let baseCommit: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8"
  }).trim();
}

async function write(file: string, content: string): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

async function find(commands = ["node tests/price.test.js"], run = true): Promise<UntestedLines> {
  const task: AgentTask = {
    id: "TASK-1", agentName: "a", scope: "s", summary: "", status: "active", allowedFiles: ["src/**"], baseCommit,
    protectedBehaviors: [], contractDigest: null, acceptanceCommands: commands,
    evidence: await runAcceptanceCommands(root, commands, "ignore")
  };
  const changedPaths = (await getGitChanges(root, baseCommit)).changedFiles.map((file) => file.path);
  return findUntestedLines(root, task, { changedPaths, isUnchecked: (file) => file.startsWith("dist/"), run });
}

/** Node reads the temporary folder from these on each use. A folder of its own keeps other tests out of the comparison. */
const TEMPORARY = ["TMPDIR", "TEMP", "TMP"];
let directory: string;

beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-untested-")));
  root = path.join(directory, "project");
  await fs.mkdir(root);
  await fs.mkdir(path.join(directory, "tmp"));
  TEMPORARY.forEach((name) => vi.stubEnv(name, path.join(directory, "tmp")));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write("src/price.js", "exports.price = (n) => {\n  return n * 2;\n};\nexports.idle = () => {\n  return 1;\n};\n");
  await write("src/screen.js", "exports.show = () => 1;\n");
  await write("tests/price.test.js", "const { price } = require('../src/price');\nif (price(2) !== 4) process.exit(1);\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  baseCommit = git("rev-parse", "HEAD");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("findUntestedLines", () => {
  it("lists the changed lines that no command ran, and nothing else", async () => {
    await write("src/price.js", "exports.price = (n) => {\n  if (typeof window !== 'undefined') return 0;\n  return n * 2;\n};\nexports.idle = () => {\n  return 2;\n};\n");
    await write("src/screen.js", "exports.show = () => 2;\n");
    git("add", "-A");
    git("commit", "-qm", "half of the work");
    await write("src/new.js", "exports.added = () => 3;\n");
    const before = git("status", "--porcelain");

    const result = await find();
    expect(result).toMatchObject({ measured: true, notes: [], unmeasured: [] });
    expect(untestedRows(result)).toEqual([
      ["src/new.js", "1", "exports.added = () => 3;"],
      ["src/price.js", "2 (part)", "return 0;"],
      ["src/price.js", "6", "return 2;"],
      ["src/screen.js", "1", "exports.show = () => 2;"]
    ]);
    expect(untestedDecisions(result)).toEqual([expect.stringContaining("src/price.js (line 2 (part), 6)")]);
    expect(git("status", "--porcelain")).toBe(before);
    expect(await fs.readFile(path.join(root, "src/new.js"), "utf8")).toBe("exports.added = () => 3;\n");
    expect(await fs.readdir(path.join(directory, "tmp"))).toEqual([]);
  });

  it("finds nothing when the tests run the change", async () => {
    await write("src/price.js", "exports.price = (n) => {\n  return n + n;\n};\nexports.idle = () => {\n  return 1;\n};\n");
    expect(await find()).toEqual({ measured: true, places: [], unmeasured: [], notes: [] });
  });

  it("works for a project in a folder of a larger repository", async () => {
    const repository = root;
    root = path.join(repository, "app");
    await write("src/price.js", "exports.price = () => 4;\n");
    await write("tests/price.test.js", "require('../src/price').price();\n");
    git("add", "-A");
    git("commit", "-qm", "app");
    baseCommit = git("rev-parse", "HEAD");
    await write("src/price.js", "exports.price = (n) => n ? 5 : 4;\n");
    expect(untestedRows(await find())).toEqual([["src/price.js", "1 (part)", "5"]]);
  });

  it("does not run a command on a copy when it names the project folder", async () => {
    await write("src/screen.js", "exports.show = () => 2;\n");
    const result = await find([`node "${path.join(root, "tests/price.test.js")}"`]);
    expect(result).toMatchObject({ measured: false, notes: [expect.stringContaining("full path")] });
  });

  it("sees code that a command starts in another process", async () => {
    await write("src/screen.js", "console.log(2);\n");
    await write("tests/price.test.js", "require('node:child_process').execFileSync(process.execPath, [require.resolve('../src/screen.js')]);\n");
    expect((await find()).places).toEqual([]);
  });

  it("does not call lines untested when it cannot see the tests", async () => {
    await write("src/screen.js", "exports.show = () => 2;\n");
    const blind = await find([process.platform === "win32" ? "ver" : "true"]);
    expect(blind).toMatchObject({ measured: false, places: [], notes: [expect.stringContaining("could not see any test run")] });
    expect(await find(undefined, false)).toMatchObject({ measured: false, notes: [expect.stringContaining("--approved")] });
    expect(await find(["node missing.js"])).toMatchObject({ measured: false, notes: [expect.stringContaining("no acceptance command passes")] });
  });

  it("names the code it cannot measure and leaves out files that are not code", async () => {
    await write("src/tool.py", "print(1)\n");
    await write("src/broken.js", "const = ;\n");
    await write("README.md", "text\n");
    await write("dist/out.js", "idle();\n");
    const result = await find();
    expect(result.places).toEqual([]);
    expect(result.unmeasured.map((item) => item.file)).toEqual(["src/broken.js", "src/tool.py"]);
    expect(result.measured).toBe(false);
  });
});
