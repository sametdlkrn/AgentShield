import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkRegression, RegressionReport } from "./regression";
import { getGitChanges } from "../git/gitClient";
import { runAcceptanceCommands } from "./claims";
import { AgentTask } from "./types";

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

function commit(): void {
  git("add", "-A");
  git("commit", "-qm", "base");
  baseCommit = git("rev-parse", "HEAD");
}

const loginTest = `const { test, equal } = require("tiny-test");
const { login } = require("../src/login");
test("accepts a valid password", () => { equal(login("ok"), true); });
test("rejects a wrong password", () => { equal(login("no"), false); });
`;
const command = "node tests/run.js";

/** Runs the check the way `report --approved` does: with fresh results of the acceptance commands. */
async function check(input: Partial<AgentTask> & { tests?: string[]; behaviorCommand?: string; run?: boolean } = {}): Promise<RegressionReport> {
  const { tests = ["tests/login.test.js"], behaviorCommand, run = true, ...fields } = input;
  const acceptanceCommands = fields.acceptanceCommands ?? [command];
  const task: AgentTask = {
    id: "TASK-1", agentName: "a", scope: "s", summary: "", status: "active", allowedFiles: ["src/**", "tests/**"],
    baseCommit, protectedBehaviors: [], contractDigest: null, ...fields, acceptanceCommands,
    evidence: await runAcceptanceCommands(root, acceptanceCommands, "ignore")
  };
  const changedPaths = (await getGitChanges(root, baseCommit)).changedFiles.map((file) => file.path);
  return checkRegression(root, task, { behaviors: [{ text: "Login works", tests, command: behaviorCommand }], changedPaths, run });
}

async function leftovers(): Promise<string[]> {
  return (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("agentshield-tests-"));
}

let before: string[];
let temporary: string;

beforeEach(async () => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  // A temporary folder of its own: other test files make copies at the same time.
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-temporary-")));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  before = await leftovers();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-regression-")));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write(".gitignore", "node_modules/\n");
  // An installed package, so that the copy only works when dependencies are linked in.
  await write("node_modules/tiny-test/index.js", `
    exports.test = (name, run) => { try { run(); } catch (error) { console.log(name, error.message); process.exitCode = 1; } };
    exports.test.skip = () => undefined;
    exports.equal = (a, b) => { if (a !== b) throw new Error(a + " is not " + b); };
  `);
  await write("tests/run.js", `
    const fs = require("fs");
    for (const file of fs.readdirSync(__dirname)) if (file.endsWith(".test.js")) require("./" + file);
  `);
  await write("tests/login.test.js", loginTest);
  await write("src/login.js", "exports.login = (password) => password === \"ok\";\n");
  await write("src/pay.js", "exports.pay = () => 1;\n");
  commit();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const folder of [root, temporary]) {
    await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("existing behavior", () => {
  it("shows a kept behavior when a feature only adds code and tests", async () => {
    await write("src/reset.js", "exports.reset = () => true;\n");
    await write("tests/reset.test.js", "const { test } = require(\"tiny-test\");\ntest(\"resets\", () => {});\n");
    const result = await check();
    expect(result.originalTests).toEqual([expect.objectContaining({ command, status: "passed" })]);
    expect(result.behaviors[0]).toMatchObject({ status: "passed" });
    expect(result.behaviors[0].detail).toContain("tests/login.test.js");
    expect(result.weakening.status).toBe("passed");
    expect(result.findings).toEqual([]);
    expect(await leftovers()).toEqual(before);
  });

  it("catches a broken behavior whose test was changed to match", async () => {
    await write("src/login.js", "exports.login = () => true;\n");
    await write("tests/login.test.js", loginTest.replace("login(\"no\"), false", "login(\"no\"), true"));
    git("add", "-A");
    git("commit", "-qm", "agent");
    const result = await check();
    expect(result.originalTests[0].status).toBe("failed");
    expect(result.originalTests[0].detail).toContain("pass on the original code and fail on the present code");
    expect(result.behaviors[0].status).toBe("failed");
    expect(result.findings).toEqual([expect.objectContaining({ certainty: "suspected", file: "tests/login.test.js" })]);
    // The project itself is left as it was.
    expect(await fs.readFile(path.join(root, "src/login.js"), "utf8")).toBe("exports.login = () => true;\n");
    expect(await fs.readdir(path.join(root, "node_modules"))).toEqual(["tiny-test"]);
    expect(git("status", "--porcelain")).toBe("");
    expect(await leftovers()).toEqual(before);
  });

  it("catches a broken behavior whose test was deleted or whose runner was changed", async () => {
    await write("src/login.js", "exports.login = () => true;\n");
    await fs.rm(path.join(root, "tests/login.test.js"));
    await write("tests/run.js", "");
    const result = await check();
    expect(result.originalTests[0].status).toBe("failed");
    expect(result.weakening.status).toBe("failed");
    expect(result.weakening.detail).toContain("\"rejects a wrong password\" was removed");
    expect(result.behaviors[0].status).toBe("failed");
  });

  it("reports a skipped test even when the behavior still works", async () => {
    await write("tests/login.test.js", loginTest.replace("test(\"rejects", "test.skip(\"rejects"));
    const result = await check({ tests: [] });
    expect(result.weakening.status).toBe("failed");
    expect(result.originalTests[0].status).toBe("passed");
  });

  it("uses the new version of a test file that the task names", async () => {
    await write("src/login.js", "exports.login = () => true;\n");
    await write("tests/login.test.js", loginTest.replace("login(\"no\"), false", "login(\"no\"), true"));
    const result = await check({ allowedFiles: ["src/**", "tests/login.test.js"] });
    expect(result.originalTests[0].status).toBe("passed");
    expect(result.weakening.status).toBe("passed");
    expect(result.findings[0].permitted).toBe(true);
  });

  it("restores the test script from package.json", async () => {
    await write("package.json", JSON.stringify({ scripts: { test: "node tests/run.js" } }));
    commit();
    await write("package.json", JSON.stringify({ scripts: { test: "node -e 0" } }));
    await write("src/login.js", "exports.login = () => true;\n");
    const result = await check({ acceptanceCommands: ["npm test"] });
    expect(result.originalTests[0].status).toBe("failed");
    expect(result.findings[0].message).toContain("scripts.test");
  });
});

describe("a behavior linked to a command", () => {
  it("follows the original tests of that command only", async () => {
    await write("pay-check.js", "process.exit(require('./src/pay').pay() === 1 ? 0 : 1);\n");
    commit();
    await write("src/pay.js", "exports.pay = () => 2;\n");
    const acceptanceCommands = [command, "node pay-check.js"];
    expect((await check({ acceptanceCommands, tests: [], behaviorCommand: command })).behaviors[0].status).toBe("passed");
    expect((await check({ acceptanceCommands, tests: [], behaviorCommand: "node pay-check.js" })).behaviors[0].status).toBe("failed");
  });
});

describe("a failing command", () => {
  it("does not blame existing behavior for a new test that fails", async () => {
    await write("tests/reset.test.js", "process.exitCode = 1;\n");
    const result = await check();
    expect(result.originalTests[0].status).toBe("passed");
    expect(result.behaviors[0].status).toBe("passed");
  });

  it("compares with the original code only once when no test changed", async () => {
    await write("src/login.js", "exports.login = () => true;\n");
    const result = await check({ tests: [], behaviorCommand: command });
    expect(result.behaviors[0].status).toBe("failed");
    expect(vi.mocked(process.stderr.write).mock.calls.map(([line]) => line)).toEqual([
      "AgentShield: Running the original tests on the original code, to compare.\n"
    ]);
  });
});

describe("missing evidence", () => {
  it("does not present a behavior without a test as kept", async () => {
    expect((await check({ tests: [] })).behaviors[0]).toMatchObject({ status: "missing", detail: expect.stringContaining("No test is linked") });
    expect((await check({ tests: ["tests/pay.test.js"] })).behaviors[0]).toMatchObject({ status: "missing", detail: expect.stringContaining("had no test") });
  });

  it("does not count a test that no command runs", async () => {
    await write("spec/pay.test.js", "const { test } = require(\"tiny-test\");\ntest(\"pays\", () => {});\n");
    commit();
    await write("src/pay.js", "exports.pay = () => 2;\n");
    expect((await check({ tests: ["spec/pay.test.js"] })).behaviors[0]).toMatchObject({
      status: "missing", detail: expect.stringContaining("was seen to run spec/pay.test.js")
    });
  });

  it("does not count a test that was already skipped", async () => {
    await write("tests/login.test.js", loginTest.replace(/^test\(/gm, "test.skip("));
    commit();
    expect((await check()).behaviors[0]).toMatchObject({ status: "missing", detail: expect.stringContaining("skipped") });
  });

  it("does not blame the change when the original tests already failed", async () => {
    await write("src/login.js", "exports.login = () => true;\n");
    commit();
    await write("src/pay.js", "exports.pay = () => 2;\n");
    const result = await check();
    expect(result.originalTests[0]).toMatchObject({ status: "missing", detail: expect.stringContaining("original code either") });
    expect(result.behaviors[0].status).toBe("missing");
  });

  it("does not guess whether a changed script is a test", async () => {
    await write("verify.js", "process.exit(require('./src/login').login('no') ? 1 : 0);\n");
    commit();
    await write("verify.js", "process.exit(0);\n");
    const result = await check({ acceptanceCommands: ["node verify.js"], tests: [] });
    expect(result.originalTests[0]).toMatchObject({ status: "missing", detail: expect.stringContaining("runs verify.js") });
    // Linking the script to a behavior says that it is a test, so its original version is used.
    await write("src/login.js", "exports.login = () => true;\n");
    expect((await check({ acceptanceCommands: ["node verify.js"], tests: ["verify.js"] })).behaviors[0].status).toBe("failed");
  });

  it("runs nothing without permission to run", async () => {
    await write("src/login.js", "exports.login = () => true;\n");
    const result = await check({ run: false });
    expect(result.originalTests[0].status).toBe("missing");
    expect(result.behaviors[0].status).toBe("missing");
  });
});

describe("temporary copies", () => {
  // Git on Windows does not store a junction as a link.
  it.skipIf(process.platform === "win32")("never writes through a link that leads out of the copy", async () => {
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-outside-")));
    try {
      await fs.writeFile(path.join(outside, "keep.js"), "keep");
      await fs.symlink(outside, path.join(root, "linked"), "junction");
      git("config", "core.symlinks", "true");
      commit();
      await fs.unlink(path.join(root, "linked"));
      await write("linked/keep.js", "new");
      await write("tests/login.test.js", `${loginTest}// edited\ntest("more", () => {});\n`);
      await write("src/pay.js", "exports.pay = () => 2;\n");
      await check();
      expect(await fs.readFile(path.join(outside, "keep.js"), "utf8")).toBe("keep");
    } finally {
      await fs.rm(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("works in a project below the repository root and with workspace packages", async () => {
    await write("app/package.json", "{}");
    await write("app/src/login.js", "exports.login = require('lib').login;\n");
    await write("app/tests/login.test.js", loginTest);
    await write("app/tests/run.js", "require('./login.test.js');\n");
    await write("lib/index.js", "exports.login = (password) => password === 'ok';\n");
    await fs.symlink(path.join(root, "lib"), path.join(root, "node_modules/lib"), "junction");
    commit();
    await write("lib/index.js", "exports.login = () => true;\n");
    const repository = root;
    root = path.join(repository, "app");
    try {
      const result = await check();
      expect(result.originalTests[0].status).toBe("failed");
      expect(result.behaviors[0].status).toBe("failed");
      expect(await fs.readFile(path.join(repository, "lib/index.js"), "utf8")).toBe("exports.login = () => true;\n");
    } finally {
      root = repository;
    }
  });
});
