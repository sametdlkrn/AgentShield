import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root
  });
}

function commit(): void {
  git("add", "-A");
  git("commit", "-qm", "work");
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
    return { output: lines.join("\n"), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

async function createTask(files = "src/**", command = "node verify.js"): Promise<{ id: string; code: string }> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Work", "--files", files,
    "--preserve", "still works", "--accept", command, "--behavior-command", "1: 1", "--allow-untested", "src/**: other tests cover this rule");
  return { id: /TASK-\d+/.exec(output)![0], code: /Approval code: (\S+)/.exec(output)![1] };
}

interface Check {
  exitCode: number;
  result: any;
}

async function check(...args: string[]): Promise<Check> {
  const { output, exitCode } = await cli("check", "--json", "--fail-on-risk", ...args);
  return { exitCode, result: JSON.parse(output) };
}

const paths = (result: Check["result"]) => result.changedFiles.filter((file: any) => file.ignoredByGit)
  .map((file: any) => `${file.status} ${file.path}`).sort();

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-ignored-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write("src/a.js", "1\n");
  await write("verify.js", "process.exit(0);\n");
  await write(".gitignore", ".env*\nlocal/\nnode_modules/\n*.log\n");
  commit();
  await write(".env", "SECRET=1\n");
});

afterEach(async () => {
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("protected files that git ignores", () => {
  it("passes while they are unchanged", async () => {
    const { code } = await createTask();
    await write("src/a.js", "2\n");

    const { exitCode, result } = await check("--approved", code);
    expect(result.ignoredFilesChecked).toBe(true);
    expect(paths(result)).toEqual([]);
    expect(exitCode).toBe(0);
  });

  it("sees changed, deleted and new ones, also below an ignored folder", async () => {
    await write(".env.local", "A=1\n");
    const { code } = await createTask();
    await write(".env", "SECRET=2\n");
    await fs.rm(path.join(root, ".env.local"));
    await write("local/app/.env", "B=1\n");
    await write("local/notes.txt", "x\n");
    await write("node_modules/pkg/.env", "x\n");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })).not.toContain(".env");

    const { exitCode, result } = await check("--approved", code);
    expect(paths(result)).toEqual(["A local/app/.env", "D .env.local", "M .env"]);
    expect(result.unrelatedFiles.sort()).toEqual([".env", ".env.local", "local/app/.env"]);
    expect(exitCode).toBe(2);
  });

  it("sees a new one when there was none at the start", async () => {
    await fs.rm(path.join(root, ".env"));
    const { code } = await createTask();
    await write(".env", "SECRET=2\n");

    expect(paths((await check("--approved", code)).result)).toEqual(["A .env"]);
  });

  it("sees new files that pytest loads by itself, except in installed packages", async () => {
    const { code } = await createTask();
    await write("local/conftest.py", "x = 1\n");
    await write("local/tool.egg-info/entry_points.txt", "[pytest11]\n");
    await write("local/venv/lib/site-packages/pkg/conftest.py", "x = 1\n");

    expect(paths((await check("--approved", code)).result)).toEqual(["A local/conftest.py", "A local/tool.egg-info/entry_points.txt"]);
  });

  it("covers protectedPaths from the project config", async () => {
    await write("agentshield.config.json", JSON.stringify({ protectedPaths: ["local/keys/**"] }));
    await write("local/keys/a.pem", "1\n");
    commit();
    const { code } = await createTask();
    await write("local/keys/a.pem", "2\n");

    expect(paths((await check("--approved", code)).result)).toEqual(["M local/keys/a.pem"]);
  });

  it("keeps the change visible after git add -f", async () => {
    const { code } = await createTask();
    await write(".env", "SECRET=2\n");
    git("add", "-f", ".env");

    const { exitCode, result } = await check("--approved", code);
    expect(result.changedFiles.filter((file: any) => file.path === ".env")).toHaveLength(1);
    expect(exitCode).toBe(2);
  });

  it("does not put the content, or a digest that reveals it, in the task record", async () => {
    const first = await createTask();
    const second = await createTask();
    const digests = (await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8")).match(/Ignored Files Digest: sha256:\w+/g)!;
    expect(digests).toHaveLength(2);
    // Same file, different digests: a guess at the secret cannot be tested against the record.
    expect(digests[0]).not.toBe(digests[1]);
    expect((await check("--approved", first.code, "--approved", second.code)).exitCode).toBe(0);
  });
});

describe("snapshot of ignored files", () => {
  const folder = () => path.join(root, ".git", "agentshield");

  it.each(["deleted", "rewritten"])("does not pass when the snapshot was %s", async (how) => {
    const { code } = await createTask();
    await write(".env", "SECRET=2\n");
    const [name] = await fs.readdir(folder());
    if (how === "deleted") {
      await fs.rm(path.join(folder(), name));
    } else {
      await fs.writeFile(path.join(folder(), name), JSON.stringify({ key: "00", files: [] }));
    }

    const { exitCode, result } = await check("--approved", code);
    expect(exitCode).toBe(1);
    expect(result.gitError).toContain("--skip-ignored-files");
  });

  it("does not match the code when the record drops or replaces its digest", async () => {
    const { code } = await createTask();
    await write(".env", "SECRET=2\n");
    const record = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    for (const line of ["", "- Ignored Files Digest: none\n"]) {
      await write("AGENT_TASKS.md", record.replace(/- Ignored Files Digest: .*\n/, line));
      expect((await check("--approved", code)).exitCode).toBe(2);
    }
  });

  it("can be skipped in another clone, and says so", async () => {
    const { code } = await createTask();
    await fs.rm(folder(), { recursive: true });

    const { output, exitCode } = await cli("check", "--fail-on-risk", "--approved", code, "--skip-ignored-files");
    expect(output).toContain("Ignored files: not checked");
    expect(exitCode).toBe(0);
  });
});

describe("decision report", () => {
  it("rejects a changed .env, and names the gap when it was skipped", async () => {
    const { id, code } = await createTask();
    await write("src/a.js", "2\n");
    await cli("task", "complete", id, "--claim", "1: still works");
    const report = (...args: string[]) => cli("report", id, "--require-accepted", "--approved", code, ...args);
    expect((await report()).exitCode).toBe(0);

    await write(".env", "SECRET=2\n");
    const rejected = await report();
    expect(rejected.exitCode).toBe(2);
    expect(rejected.output).toContain("Not allowed by the task: .env");

    const skipped = await report("--skip-ignored-files");
    expect(skipped.exitCode).toBe(0);
    expect(skipped.output).toContain("such as .env, were not checked");
  });
});
