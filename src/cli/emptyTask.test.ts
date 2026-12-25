import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { loadConfig } from "../config/config";
import { hasNoChange } from "../core/taskChange";
import { listTasks } from "../core/tasks";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let folder: string;
let root: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", root, ...args];
    vi.resetModules();
    await (await import("./index")).finished;
    // A terminal gets colors, which would split the text these tests look for.
    return { output: stripVTControlCharacters(lines.join("\n")), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

const contract = ["--scope", "Change a", "--files", "src/**", "--preserve", "still works", "--accept", "node verify.js", "--behavior-command", "1: 1"];
const start = () => cli("start", "feature/a", ...contract, "--no-try");
const finish = (...extra: string[]) => cli("finish", "--claim", "1: It works", "--yes", ...extra);
const pushed = () => git("ls-remote", "origin", "refs/heads/feature/a");

beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-empty-"));
  root = path.join(folder, "project");
  await fs.mkdir(root);
  git("init", "-q", "-b", "main");
  await write("src/a.js", "1\n");
  await write("verify.js", "process.exit(require('fs').readFileSync('src/a.js', 'utf8').includes('bad') ? 1 : 0);\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  git("init", "-q", "--bare", path.join(folder, "remote.git"));
  git("remote", "add", "origin", path.join(folder, "remote.git"));
  git("push", "-q", "origin", "main");
});

afterEach(async () => {
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("a task without work", () => {
  it.each(["nothing", "only its own record", "only a file in ignorePaths"])("does not finish when %s changed", async (what) => {
    await write("agentshield.config.json", JSON.stringify({ ignorePaths: ["notes/**"] }));
    await write("verify.js", "require('fs').writeFileSync(require('path').join(__dirname, '..', 'ran.txt'), '');\n");
    git("add", "-A");
    git("commit", "-qm", "settings");
    git("push", "-q", "origin", "main");
    await start();
    if (what === "only its own record") {
      git("add", "AGENT_TASKS.md");
      git("commit", "-qm", "task");
    }
    if (what === "only a file in ignorePaths") await write("notes/a.md", "x\n");
    const before = git("rev-parse", "HEAD");
    const record = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");

    const { output, exitCode } = await finish();
    expect(exitCode).toBe(1);
    expect(output).toContain("Not finished. Nothing was committed.");
    expect(output).toContain("No file changed since this task started");
    expect(output).not.toContain("VERIFIED");
    const single = await cli("task", "complete", /TASK-\d+/.exec(record)![0], "--claim", "1: It works");
    expect(single.exitCode).toBe(1);
    expect(single.output).toContain("No file changed since this task started");

    const report = await cli("report", /TASK-\d+/.exec(record)![0], "--require-accepted");
    expect(report.exitCode).toBe(1);
    expect(report.output).toContain("Look whether the work was saved in this folder and on this branch.");

    expect(await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8")).toBe(record);
    await expect(fs.access(path.join(folder, "ran.txt"))).rejects.toThrow();
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(pushed()).toBe("");
  });

  it("does not count work that only came in from the target branch", async () => {
    await start();
    git("switch", "-q", "main");
    await write("src/other.js", "1\n");
    git("add", "src/other.js");
    git("commit", "-qm", "work of someone else");
    git("push", "-q", "origin", "main");
    git("switch", "-q", "feature/a");
    git("merge", "-q", "--no-edit", "main");
    const { output, exitCode } = await finish();
    expect(exitCode).toBe(1);
    expect(output).toContain("No file changed since this task started");
  });

  it("does not finish when a command names a test file that does not exist", async () => {
    // Stands in for a test runner that passes without a word about a name it does not find.
    await write("package.json", JSON.stringify({ scripts: { test: "node verify.js vitest" } }));
    git("add", "-A");
    git("commit", "-qm", "manifest");
    git("push", "-q", "origin", "main");
    const named = "npm test -- src/new.test.js";
    const created = await cli("start", "feature/a", "--scope", "Change a", "--files", "src/**", "--preserve", "still works", "--accept", named, "--behavior-command", "1: 1", "--no-try");
    const code = /Approval code: (\S+)/.exec(created.output)![1];
    await write("src/a.js", "2\n");
    const { output, exitCode } = await finish();
    expect(exitCode).toBe(1);
    expect(output).toContain(`- src/new.test.js [${named}]`);
    expect(output).toContain("UNPROVEN It works");
    expect(output).toMatch(/TASK-\d+ stays active\.$/);
    const single = await cli("task", "complete", /TASK-\d+/.exec(output)![0], "--claim", "1: It works");
    expect(single.exitCode).toBe(1);
    expect(single.output).toContain(`- src/new.test.js [${named}]`);
    expect(git("log", "-1", "--format=%s")).toBe("manifest");

    const report = JSON.parse((await cli("report", "--json", "--skip-ignored-files", "--approved", code)).output);
    expect(report.verdict).toBe("insufficient_evidence");
    expect(report.answers.claims.unproven).toEqual(["It works"]);
    expect(report.answers.decisions.filter((text: string) => text.includes("names test files that do not exist"))).toHaveLength(1);

    await write("src/new.test.js", "1\n");
    expect((await finish()).exitCode).toBe(0);
  });

  it("does not claim that nothing changed when that cannot be told", async () => {
    await write(".gitignore", ".env\n");
    git("add", "-A");
    git("commit", "-qm", "ignore");
    git("push", "-q", "origin", "main");
    await write(".env", "SECRET=1\n");
    await start();
    const [task] = await listTasks(root);
    const config = await loadConfig(root);
    expect(await hasNoChange(root, config, task)).toBe(true);
    await write(".env", "SECRET=2\n");
    expect(await hasNoChange(root, config, task)).toBe(false);
    // Without the record of .env, as in another clone.
    await fs.rm(path.join(root, ".git", "agentshield"), { recursive: true });
    expect(await hasNoChange(root, config, task)).toBe(false);
    expect(await hasNoChange(root, config, { ...task, baseCommit: null })).toBe(false);
    await fs.rename(path.join(root, ".git"), path.join(folder, "moved"));
    expect(await hasNoChange(root, config, task)).toBe(false);
  });
});
