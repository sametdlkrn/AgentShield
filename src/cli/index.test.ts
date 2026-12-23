import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:readline/promises", () => ({
  default: { createInterface: () => ({ question: async () => "yes", close: () => undefined }) }
}));

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf8"
  });
}

async function write(file: string, content: string): Promise<void> {
  await fs.outputFile(path.join(root, file), content);
}

async function read(file: string): Promise<string> {
  return fs.readFile(path.join(root, file), "utf8");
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

async function initRepo(allowedRiskLevel = "MEDIUM"): Promise<void> {
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await fs.writeJson(path.join(root, "agentshield.config.json"), { protectedPaths: [".env"], allowedRiskLevel });
  await write("src/ui/button.ts", "button\n");
  await write("src/other.ts", "original\n");
  git("add", "-A");
  git("commit", "-qm", "init");
}

async function createUiTask(): Promise<void> {
  await cli("task", "create", "--agent", "test", "--scope", "ui", "--files", "src/ui/**");
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-cli-"));
});

afterEach(async () => {
  // When one git command fails, others may still be running. Windows keeps their folder locked until they exit.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("files outside the task scope", () => {
  it.each(["LOW", "MEDIUM", "CRITICAL"])("fails for one ordinary file when %s risk is allowed", async (allowed) => {
    await initRepo(allowed);
    await createUiTask();
    await write("src/other.ts", "changed\n");

    const { output, exitCode } = await cli("check", "--json", "--fail-on-risk");
    expect(exitCode).toBe(2);
    expect(JSON.parse(output)).toMatchObject({
      verified: true,
      passed: false,
      risk: "MEDIUM",
      unrelatedFiles: ["src/other.ts"]
    });
  });

  it("passes for a file inside the scope, and still reports the task file", async () => {
    await initRepo();
    await createUiTask();
    await write("src/ui/button.ts", "changed\n");

    const { output, exitCode } = await cli("check", "--json", "--fail-on-risk");
    const result = JSON.parse(output);
    expect(exitCode).toBe(0);
    expect(result).toMatchObject({ passed: true, risk: "LOW", unrelatedFiles: [] });
    expect(result.findings).toEqual([{ level: "LOW", file: "AGENT_TASKS.md", message: "Task scope file changed" }]);
  });
});

describe("changes that could not be checked", () => {
  it("fails outside a git repository", async () => {
    const { output, exitCode } = await cli("check", "--fail-on-risk");
    expect(exitCode).toBe(1);
    expect(output).toContain("No git repository detected");
    expect(output).toContain("Not checked.");
    expect(output).not.toContain("LOW RISK");
  });

  it("fails and shows the reason when git breaks", async () => {
    await initRepo();
    await write(".git/index", "corrupt");

    const text = await cli("check", "--fail-on-risk");
    expect(text.exitCode).toBe(1);
    expect(text.output).toContain("Changes could not be checked");
    expect(text.output).not.toContain("No git repository detected");

    const json = await cli("check", "--json", "--fail-on-risk");
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.output)).toMatchObject({
      verified: false,
      passed: false,
      risk: null,
      score: null,
      gitError: expect.stringContaining("index")
    });
  });

  it("does not report protected files as unchanged", async () => {
    const { output } = await cli("protected");
    expect(output).not.toContain("No protected AI changes detected");
    expect(output).toContain("Not checked.");
  });
});

describe("closing statement", () => {
  it.each(["check", "explain"])("%s claims no prevented issue, with or without risk", async (command) => {
    await initRepo();
    await cli("task", "list");
    git("add", "-A");
    git("commit", "-qm", "tasks");

    const clean = await cli(command);
    expect(clean.output).toContain("No changes to check.");
    expect(clean.output).not.toMatch(/prevented|dangerous:/i);

    await write("src/other.ts", "changed\n");
    const ordinary = await cli(command);
    expect(ordinary.output).toContain("This does not prove the changes are correct.");
    expect(ordinary.output).not.toMatch(/prevented|dangerous:/i);

    await write(".env", "SECRET=1\n");
    const risky = await cli(command);
    expect(risky.output).toContain("Not within the rules. AgentShield has not blocked or undone anything");
    expect(risky.output).not.toMatch(/prevented/i);
  });
});

describe("revert-unrelated", () => {
  it("restores tracked files when untracked files are also listed", async () => {
    await initRepo();
    await createUiTask();
    await write("src/other.ts", "changed\n");
    await write("src/ui/button.ts", "in scope\n");
    await write("notes.txt", "new\n");

    const { output, exitCode } = await cli("revert-unrelated");
    expect(exitCode).toBe(0);
    expect(output).toContain("Reverted 1 file(s).");
    expect(output).toContain("notes.txt (new file, no committed version to restore)");
    expect(await read("src/other.ts")).toBe("original\n");
    expect(await read("src/ui/button.ts")).toBe("in scope\n");
    expect(await read("notes.txt")).toBe("new\n");
    expect(await read("AGENT_TASKS.md")).toContain("src/ui/**");
  });

  it("restores staged edits and deletions, and keeps staged new files", async () => {
    await initRepo();
    await write("removed.ts", "keep me\n");
    git("add", "-A");
    git("commit", "-qm", "more");
    await createUiTask();
    await write("src/other.ts", "changed\n");
    await write("added.ts", "new\n");
    await fs.remove(path.join(root, "removed.ts"));
    git("add", "-A");

    const { output } = await cli("revert-unrelated");
    expect(output).toContain("Reverted 2 file(s).");
    expect(output).toContain("added.ts (new file");
    expect(await read("src/other.ts")).toBe("original\n");
    expect(await read("removed.ts")).toBe("keep me\n");
    expect(await read("added.ts")).toBe("new\n");
  });

  it("treats special characters in file names literally", async () => {
    await initRepo();
    await write("src/pages/[id].ts", "original\n");
    await write("src/pages/i.ts", "original\n");
    git("add", "-A");
    git("commit", "-qm", "pages");
    await cli("task", "create", "--agent", "test", "--scope", "page", "--files", "src/pages/i.ts");
    await write("src/pages/[id].ts", "changed\n");
    await write("src/pages/i.ts", "in scope\n");

    await cli("revert-unrelated");
    expect(await read("src/pages/[id].ts")).toBe("original\n");
    expect(await read("src/pages/i.ts")).toBe("in scope\n");
  });
});
