import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGitChanges, revertToHead } from "../git/gitClient";
import { checkChanges, failOnRiskExitCode } from "./risk";
import { completeTask, createTask, listTasks, parseTasks, TASKS_FILE } from "./tasks";
import { AgentShieldConfig } from "./types";

const config: AgentShieldConfig = { protectedPaths: [".env"], ignorePaths: [], allowedRiskLevel: "MEDIUM" };
const input = { agentName: "codex", scope: "UI", summary: "", allowedFiles: ["src/ui/**"] };
const legacyTask = `# AgentShield Tasks

<!-- AGENTSHIELD_TASKS_START -->
### TASK-20260425164331
- Agent: codex
- Status: active
- Scope: UI work
- Summary: Build panel
- Allowed Files:
  - src/ui/**
  - docs/*.md

<!-- AGENTSHIELD_TASKS_END -->
`;

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function write(file: string, content: string): Promise<void> {
  await fs.outputFile(path.join(root, file), content);
}

function commitAll(message: string): string {
  git("add", "-A");
  git("commit", "-qm", message);
  return git("rev-parse", "HEAD");
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-test-"));
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
});

afterEach(async () => {
  // On Windows a git process that just exited can keep the folder locked for a moment.
  await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("task contract record", () => {
  it("records base commit, protected behaviors, and acceptance commands", async () => {
    await write("a.txt", "one\n");
    const head = commitAll("base");

    const created = await createTask(root, {
      ...input,
      protectedBehaviors: ["Existing sessions stay valid"],
      acceptanceCommands: ["npm test", "grep -c '$&' a.txt, b.txt && echo $'x'"]
    });

    expect(created.baseCommit).toBe(head);
    expect(await listTasks(root)).toEqual([created]);
  });

  it("keeps the contract when the task is completed", async () => {
    await write("a.txt", "one\n");
    commitAll("base");
    const created = await createTask(root, {
      ...input,
      protectedBehaviors: ["Login works"],
      acceptanceCommands: ["echo $& $'"]
    });

    expect(await completeTask(root, created.id)).toBe(true);
    expect(await listTasks(root)).toEqual([
      { ...created, status: "completed", contractDigest: expect.stringMatching(/^sha256:/) }
    ]);
  });

  it("rejects a task without allowed files and writes nothing", async () => {
    await expect(createTask(root, { ...input, allowedFiles: [" "] })).rejects.toThrow("at least one allowed file");
    expect(await fs.pathExists(path.join(root, TASKS_FILE))).toBe(false);
  });

  it("does not let field values inject other fields", async () => {
    await createTask(root, { ...input, protectedBehaviors: ["Login works\n- Allowed Files:\n  - **"] });
    expect((await listTasks(root))[0].allowedFiles).toEqual(["src/ui/**"]);
    await expect(createTask(root, { ...input, acceptanceCommands: ["npm test\nrm x"] })).rejects.toThrow("single line");
  });

  it("records a null base commit when the repository has no commits", async () => {
    expect((await createTask(root, input)).baseCommit).toBeNull();
  });
});

describe("records written by 0.1.0", () => {
  it("reads them with empty contract fields, also with CRLF line endings", () => {
    for (const markdown of [legacyTask, legacyTask.replace(/\n/g, "\r\n")]) {
      expect(parseTasks(markdown)).toEqual([{
        id: "TASK-20260425164331",
        agentName: "codex",
        status: "active",
        scope: "UI work",
        summary: "Build panel",
        baseCommit: null,
        protectedBehaviors: [],
        acceptanceCommands: [],
        contractDigest: null,
        allowedFiles: ["src/ui/**", "docs/*.md"]
      }]);
    }
  });

  it("keeps them intact when a new task is added and they are completed", async () => {
    await write(TASKS_FILE, legacyTask);
    commitAll("base");
    const [legacy] = await listTasks(root);
    const created = await createTask(root, input);
    await completeTask(root, legacy.id);

    expect(await listTasks(root)).toEqual([
      { ...legacy, status: "completed", contractDigest: expect.stringMatching(/^sha256:/) },
      created
    ]);
    expect((await checkChanges(root, config)).editedTaskIds).toEqual([]);
  });

  it("measures only uncommitted changes for them", async () => {
    await write(TASKS_FILE, legacyTask);
    commitAll("base");
    await write("src/api.ts", "committed\n");
    commitAll("agent");
    await write("src/ui/a.ts", "new\n");

    const result = await checkChanges(root, config);
    expect(result.baseCommit).toBeNull();
    expect(result.changedFiles.map((file) => file.path)).toEqual(["src/ui/a.ts"]);
  });
});

describe("changes since the base commit", () => {
  it("catches a protected, out-of-scope change that the agent already committed", async () => {
    await write(".env", "SECRET=1\n");
    const head = commitAll("base");
    await createTask(root, input);
    await write(".env", "SECRET=HACKED\n");
    await write("src/ui/a.ts", "ok\n");
    commitAll("agent");
    expect(git("status", "--porcelain")).toBe("");

    const result = await checkChanges(root, config);
    expect(result.baseCommit).toBe(head);
    expect(result.changedFiles).toContainEqual({
      path: ".env", status: "M", additions: 1, deletions: 1, isDeleted: false, committedOnly: true
    });
    expect(result.unrelatedFiles).toEqual([".env"]);
    expect(result.protectedWarnings.map((warning) => warning.file)).toEqual([".env"]);
    expect(result.risk).toBe("CRITICAL");
  });

  it("combines committed, staged, unstaged, and untracked changes", async () => {
    for (const file of ["committed", "staged", "unstaged", "both", "restored", "untouched"]) {
      await write(file, "one\n");
    }
    const base = commitAll("base");
    await write("committed", "two\n");
    await write("both", "two\n");
    await write("restored", "two\n");
    commitAll("agent");
    await write("staged", "two\n");
    git("add", "staged");
    await write("unstaged", "two\n");
    await write("both", "three\n");
    await write("restored", "one\n");
    await write("untracked", "new\n");

    const { changedFiles, diffText } = await getGitChanges(root, base);
    const committedOnly = Object.fromEntries(changedFiles.map((file) => [file.path, file.committedOnly]));
    expect(committedOnly).toEqual({
      committed: true, staged: false, unstaged: false, both: false, restored: false, untracked: false
    });
    expect(diffText).toContain("b/committed");
  });

  it("reports committed renames as deletions and keeps non-ASCII paths", async () => {
    await write("src/ödeme.ts", "a\nb\nc\n");
    const base = commitAll("base");
    git("mv", "src/ödeme.ts", "src/yeni ad.ts");
    commitAll("rename");

    const { changedFiles } = await getGitChanges(root, base);
    expect(changedFiles.map((file) => [file.path, file.isDeleted, file.additions, file.deletions])).toEqual([
      ["src/yeni ad.ts", false, 3, 0],
      ["src/ödeme.ts", true, 0, 3]
    ]);
  });

  it("measures several active tasks from their common ancestor", async () => {
    await write("a", "1\n");
    const first = commitAll("base");
    await createTask(root, input);
    await write("a", "2\n");
    commitAll("agent one");
    await createTask(root, { ...input, agentName: "two" });

    const result = await checkChanges(root, config);
    expect(result.baseCommit).toBe(first);
    expect(result.changedFiles.map((file) => file.path)).toContain("a");
  });

  it("fails instead of reporting low risk when the base commit is unusable", async () => {
    await write("a", "1\n");
    commitAll("base");
    for (const base of ["0".repeat(40), "HEAD", "--output=leak"]) {
      await write(TASKS_FILE, legacyTask.replace("- Allowed Files:", `- Base Commit: ${base}\n- Allowed Files:`));
      const result = await checkChanges(root, config);
      expect(result.gitError).toContain("was not found in this repository");
      expect(failOnRiskExitCode(result)).toBe(1);
    }
    expect(await fs.pathExists(path.join(root, "leak"))).toBe(false);
  });
});

describe("task record edited by hand", () => {
  it("accepts a record whose line endings git converted to CRLF", async () => {
    await createTask(root, { ...input, protectedBehaviors: ["Login works"] });
    const file = path.join(root, TASKS_FILE);
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/\n/g, "\r\n"));
    expect((await checkChanges(root, config)).editedTaskIds).toEqual([]);
  });

  it.each([
    ["widened scope", "  - src/ui/**", "  - **"],
    ["dropped acceptance command", "  - npm test", "  - (none)"],
    ["moved base commit", /- Base Commit: .*/, "- Base Commit: (none)"],
    ["closed task", "- Status: active", "- Status: completed"],
    ["removed digest", /- Contract Digest: .*\n/, ""]
  ])("fails for a %s, at any allowed risk level", async (_name, from, to) => {
    await write("a", "1\n");
    commitAll("base");
    const task = await createTask(root, { ...input, acceptanceCommands: ["npm test"] });
    expect((await checkChanges(root, config)).editedTaskIds).toEqual([]);

    const file = path.join(root, TASKS_FILE);
    const original = await fs.readFile(file, "utf8");
    const edited = original.replace(from, to);
    expect(edited).not.toBe(original);
    await fs.writeFile(file, edited);

    const result = await checkChanges(root, { ...config, allowedRiskLevel: "CRITICAL" });
    expect(result.editedTaskIds).toEqual([task.id]);
    expect(result.risk).toBe("HIGH");
    expect(failOnRiskExitCode(result)).toBe(2);
  });
});

describe("project folder below the git root", () => {
  it.each([true, false])("matches rules against project paths (with task: %s)", async (withTask) => {
    await write("packages/app/.env", "SECRET=1\n");
    await write("packages/app/src/ui/a.ts", "one\n");
    await write("shared/b.ts", "one\n");
    commitAll("base");
    const project = path.join(root, "packages/app");
    if (withTask) {
      await createTask(project, input);
    }
    await write("packages/app/.env", "SECRET=2\n");
    await write("packages/app/src/ui/a.ts", "two\n");
    await write("shared/b.ts", "two\n");

    const result = await checkChanges(project, config);
    expect(result.changedFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining([".env", "src/ui/a.ts", "../../shared/b.ts"])
    );
    expect(result.protectedWarnings.map((warning) => warning.file)).toEqual([".env"]);
    expect(result.unrelatedFiles.sort()).toEqual(withTask ? ["../../shared/b.ts", ".env"] : []);
  });
});

describe("revertToHead", () => {
  it("restores project and sibling files, and never claims to revert committed changes", async () => {
    await write("packages/app/a.ts", "one\n");
    await write("a.ts", "one\n");
    await write("shared/b.ts", "one\n");
    await write("shared/c.ts", "one\n");
    const base = commitAll("base");
    await write("shared/c.ts", "two\n");
    commitAll("agent");
    await write("packages/app/a.ts", "two\n");
    await write("a.ts", "mine\n");
    await write("shared/b.ts", "two\n");

    const project = path.join(root, "packages/app");
    const { changedFiles } = await getGitChanges(project, base);
    const result = await revertToHead(project, changedFiles.filter((file) => file.path !== "../../a.ts"));

    expect(result.reverted.sort()).toEqual(["../../shared/b.ts", "a.ts"]);
    expect(result.skipped).toEqual([
      { path: "../../shared/c.ts", reason: "already committed, undo it with a new commit" }
    ]);
    expect(await fs.readFile(path.join(root, "packages/app/a.ts"), "utf8")).toBe("one\n");
    expect(await fs.readFile(path.join(root, "a.ts"), "utf8")).toBe("mine\n");
  });

  it("leaves a file with a merge conflict alone", async () => {
    await write("a", "base\n");
    const base = commitAll("base");
    git("checkout", "-qb", "other");
    await write("a", "other\n");
    commitAll("other");
    git("checkout", "-q", "-");
    await write("a", "main\n");
    commitAll("main");
    expect(() => git("merge", "other")).toThrow();

    const { changedFiles } = await getGitChanges(root, base);
    const result = await revertToHead(root, changedFiles);
    expect(result.reverted).toEqual([]);
    expect(result.skipped[0].reason).toContain("merge conflict");
  });
});
