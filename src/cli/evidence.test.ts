import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
let clone: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8"
  });
}

function commit(): void {
  git(root, "add", "-A");
  git(root, "commit", "-qm", "work");
}

async function write(file: string, content: string): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

/** Runs the real command line entry point. */
async function cliIn(cwd: string, ...args: string[]): Promise<{ output: string; exitCode: number }> {
  const lines: string[] = [];
  const capture = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const log = vi.spyOn(console, "log").mockImplementation(capture);
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", cwd, ...args];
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

const cli = (...args: string[]) => cliIn(root, ...args);

async function createTask(...extra: string[]): Promise<{ id: string; code: string; output: string }> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Form", "--files", "src/**,package.json",
    "--preserve", "Login works", "--accept", "node verify.js", "--behavior-command", "1: 1", ...extra);
  return { id: /TASK-\d+/.exec(output)?.[0] ?? "", code: /Approval code: (\S+)/.exec(output)?.[1] ?? "", output };
}

async function report(...args: string[]): Promise<any> {
  return JSON.parse((await cli("report", "--json", ...args)).output);
}

const manifest = (dependencies: Record<string, string>) => `${JSON.stringify({ name: "demo", dependencies }, null, 2)}\n`;
const claim = ["--claim", "1: Login works"];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-evidence-"));
  clone = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-clone-"));
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  // package.json scores 50 on its own, which MEDIUM allows. A dependency has to fail for its own reason.
  await write("agentshield.config.json", JSON.stringify({ protectedPaths: [], ignorePaths: [], allowedRiskLevel: "CRITICAL" }));
  await write("package.json", manifest({ zod: "^4.0.0" }));
  await write("src/a.js", "one\n");
  await write("verify.js", "process.exit(0);\n");
  commit();
});

afterEach(async () => {
  // Windows can hold a handle for a moment after git exits.
  for (const directory of [root, clone]) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("added dependencies", () => {
  it("rejects one without a reason, leaves one with the agent's reason to the user, and accepts an allowed one", async () => {
    const first = await createTask();
    await write("package.json", manifest({ zod: "^4.1.0", "left-pad": "^1.0.0" }));
    commit();

    await cli("task", "complete", first.id, ...claim);
    let result = await report("--approved", first.code);
    expect(result.verdict).toBe("rejected");
    expect(result.reasons.join("\n")).toContain("left-pad ^1.0.0 added in package.json, without a reason");
    expect(result.reasons.join("\n")).not.toContain("zod");

    await cli("task", "complete", first.id, ...claim, "--reason", "left-pad: aligns the labels");
    result = await report("--approved", first.code);
    expect(result.verdict).toBe("insufficient_evidence");
    expect(result.missingEvidence).toEqual([expect.stringContaining("not verified: aligns the labels")]);
    const check = await cli("check", "--fail-on-risk", "--approved", first.code);
    expect(check.exitCode).toBe(2);
    expect(check.output).toContain("not allowed by the task: left-pad");

    // Ids have a resolution of one second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = await createTask("--replaces", first.code, "--allow-dependency", "left-pad: aligns the labels");
    expect(second.code).not.toBe(first.code);
    await cli("task", "complete", second.id, ...claim);
    result = await report("--approved", second.code);
    expect(result.verdict).toBe("accepted");
    expect(result.change.files.map((file: any) => file.path)).toEqual(["package.json"]);
    expect((await cli("check", "--fail-on-risk", "--approved", second.code)).exitCode).toBe(0);
  });

  it.each([
    ["another source for a known name", "package.json", manifest({ zod: "npm:other@1.0.0" }), "zod"],
    ["an override", "package.json", JSON.stringify({ dependencies: { zod: "^4.0.0" }, overrides: { ms: "2.0.0" } }), "override ms"],
    ["a new manifest", "src/package.json", manifest({ ms: "2.0.0" }), "ms"],
    ["a manifest it cannot read", "src/requirements.txt", "requests\n", "src/requirements.txt"],
    ["a broken package.json", "package.json", "{", "package.json"]
  ])("notices %s", async (_name, file, content, dependency) => {
    const { id } = await createTask();
    await write(file, content);
    expect((await report(id)).answers.conditions.failed).toEqual([`Dependency: ${dependency}`]);
  });

  it("does not count a moved package.json", async () => {
    const { id } = await createTask();
    await fs.rename(path.join(root, "package.json"), path.join(root, "src/package.json"));
    expect((await report(id)).answers.conditions.failed).toEqual([]);
  });

  it("requires a reason and a valid code when the task is created", async () => {
    expect((await createTask("--allow-dependency", "left-pad")).output).toContain("has no reason");
    expect((await createTask("--replaces", "7KQ2-9XWM-4T8C-P13N")).output).toContain("No task record matches");
  });
});

describe("evidence and the delivered code", () => {
  it("gives the same digest before and after a commit, and in another clone", async () => {
    const { id } = await createTask();
    await write("src/a.js", "two\n");
    await write("src/new file ö.js", "new\n");
    await fs.rm(path.join(root, "verify.js"));
    const before = (await report(id)).change.contentDigest;
    expect(before).toMatch(/^sha256:[0-9a-f]{64}$/);

    commit();
    expect((await report(id)).change.contentDigest).toBe(before);
    // Windows line endings on disk, as git may write them there.
    git(clone, "clone", "-q", "-c", "core.autocrlf=true", root, "copy");
    expect(await fs.readFile(path.join(clone, "copy/src/a.js"), "utf8")).toBe("two\r\n");
    const copy = JSON.parse((await cliIn(path.join(clone, "copy"), "report", id, "--json", "--skip-ignored-files")).output);
    expect(copy.change.contentDigest).toBe(before);

    await write("src/a.js", "three\n");
    expect((await report(id)).change.contentDigest).not.toBe(before);
  });

  it("does not write to the user's repository", async () => {
    const { id } = await createTask();
    await write("src/a.js", "not stored\n");
    const objects = git(root, "count-objects");
    await report(id);
    expect(git(root, "count-objects")).toBe(objects);
  });

  it("ties a result to the code it ran on, also after the code changes and changes back", async () => {
    const { id } = await createTask();
    await write("src/a.js", "two\n");
    await cli("task", "complete", id, ...claim);
    expect((await report(id)).answers.commandRuns).toEqual([expect.objectContaining({ exitCode: 0, onDeliveredCode: true })]);

    await write("src/a.js", "three\n");
    const changed = await report(id);
    expect(changed.answers.commandRuns[0].onDeliveredCode).toBe(false);
    expect(changed.answers.claims.unproven).toEqual(["Login works"]);

    await write("src/a.js", "two\n");
    expect((await report(id)).answers.commandRuns[0].onDeliveredCode).toBe(true);
  });

  it("does not tie a result to code that the command itself changed", async () => {
    await write("verify.js", "require('fs').writeFileSync('src/a.js', String(Date.now()));\n");
    commit();
    const { code } = await createTask();
    const result = await report("--approved", code);
    expect(result.answers.commandRuns[0]).toMatchObject({ exitCode: 0, onDeliveredCode: false });
    expect(result.missingEvidence.join("\n")).toContain("the files changed during the run");
  });
});

describe("contract record", () => {
  it("tells the user when the risk alone blocks the change, next to a scope problem", async () => {
    await write("agentshield.config.json", JSON.stringify({ protectedPaths: [], ignorePaths: [], allowedRiskLevel: "MEDIUM" }));
    commit();
    const { id } = await createTask();
    await write("other.js", "x\n");
    expect((await report(id)).answers.decisions.join("\n")).not.toContain("riskier");
    await write("src/auth/reset.js", "x\n");
    const decisions = (await report(id)).answers.decisions.join("\n");
    expect(decisions).toContain("files you did not allow: other.js");
    expect(decisions).toContain("riskier than this project allows (CRITICAL, allowed MEDIUM)");
  });

  it("keeps behavior links and stated reasons, and covers the links with the approval code", async () => {
    await write("src/login.test.js", "// passes\n");
    await write("verify.js", "require('./src/login.test.js');\n");
    commit();
    const plain = await createTask();
    // Two tasks created in the same second would share an id.
    await fs.rm(path.join(root, "AGENT_TASKS.md"));
    const { id, code } = await createTask("--behavior-test", "1: src/login.test.js, src/auth/**/*.test.js", "--behavior-command", "1: 1");
    expect(code).not.toBe(plain.code);
    await write("src/a.js", "two\n");
    await write("other.js", "x\n");
    await cli("task", "complete", id, "--reason", "other.js: the form loads it");

    const result = await report("--approved", code);
    expect(result.task.behaviorTests).toEqual([
      { behavior: "Login works", files: ["src/login.test.js", "src/auth/**/*.test.js"], command: "node verify.js" }
    ]);
    // The linked test and command are enough. No claim was made.
    expect(result.answers.conditions.met).toContain("Login works");
    expect(result.answers.scopeExceptions).toEqual([{ path: "other.js", problem: "outside_scope", agentReason: "the form loads it" }]);
    expect(result.verdict).toBe("rejected");

    const file = path.join(root, "AGENT_TASKS.md");
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("the form loads it", "approved by the user"));
    expect((await report(id)).answers.conditions.failed).toContain("The task is the one you approved");
  });

  it.each([["--behavior-test", "2: a.test.js"], ["--behavior-command", "1: 5"]])("rejects %s %s", async (option, value) => {
    expect((await createTask(option, value)).output).toContain("AgentShield error");
  });
});
