import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { runWithin } from "../core/claims";
import { checkChanges, isCheckPassing } from "../core/risk";
import { createTask } from "../core/tasks";
import { AgentShieldConfig, ChangedFile } from "../core/types";
import { getGitChanges, revertToHead } from "./gitClient";
import { withGitMemory } from "./memory";
import { withHonestGit } from "./workingTree";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const config: AgentShieldConfig = { protectedPaths: [], ignorePaths: [], allowedRiskLevel: "CRITICAL" };

let root: string;
let base: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function write(file: string, content: string): Promise<void> {
  await fs.outputFile(path.join(root, file), content);
}

async function changes(from: string | null = base): Promise<ChangedFile[]> {
  const result = await getGitChanges(root, from);
  expect(result.gitError).toBeUndefined();
  return result.changedFiles;
}

async function changedPaths(from: string | null = base): Promise<string[]> {
  return (await changes(from)).map((file) => file.path).sort();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-hidden-"));
  git("init", "-q");
  await write("test.js", "check 1\n");
  await write(".gitignore", "build/\n*.log\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("new files", () => {
  it("have the same number of lines before and after the commit", async () => {
    await write(".gitattributes", "*.generated -diff\n");
    git("add", "-A");
    git("commit", "-qm", "attributes");
    base = git("rev-parse", "HEAD");
    await write("src/a.js", "1\n2\n3");
    await write("src/[id] ü.js", "1\r\n2\r\n");
    await write("empty.js", "");
    await write("image.png", "\0\n\n\n");
    await write("list.generated", "1\n2\n");
    await write("test.js", "check 0\ncheck 1\n");
    // Hidden by a rule that no commit has.
    await write(".git/info/exclude", "secret.js\n");
    await write("secret.js", "1\n2\n");
    const lines = async () => Object.fromEntries((await changes()).map((file) => [file.path, file.additions]));
    const before = await lines();
    expect(before).toEqual({ "src/a.js": 3, "src/[id] ü.js": 2, "empty.js": 0, "image.png": 0, "list.generated": 0, "test.js": 1, "secret.js": 2 });
    // The user's own index stays as it was.
    expect(git("status", "--porcelain")).toContain("?? src/");
    git("add", "-A", "-f");
    git("commit", "-qm", "work");
    expect(await lines()).toEqual(before);
  });

  it("carry the same risk before and after the commit", async () => {
    await write("src/big.js", "1;\n".repeat(300));
    const risk = async () => {
      const { score, findings } = await checkChanges(root, config);
      return { score, findings: findings.map((finding) => [finding.message, finding.file]) };
    };
    const before = await risk();
    expect(before.findings).toContainEqual(["Large refactor detected", "src/big.js"]);
    git("add", "-A");
    expect(await risk()).toEqual(before);
  });

  it("are still listed when one of them cannot be read", async () => {
    await write("locked.js", "1\n");
    await write("open.js", "1\n");
    const access = fs.access;
    vi.spyOn(fs, "access").mockImplementation(async (file, mode) => {
      if (String(file).endsWith("locked.js")) throw new Error("EACCES");
      return access(file, mode);
    });
    expect((await changes()).map((file) => [file.path, file.additions]).sort()).toEqual([["locked.js", 0], ["open.js", 1]]);
    vi.mocked(fs.access).mockRestore();
  });

  it("are listed without lines when they are a repository of their own", async () => {
    await write("inner/a.js", "1\n");
    execFileSync("git", ["init", "-q"], { cwd: path.join(root, "inner") });
    await write("b.js", "1\n");
    expect((await changes()).map((file) => [file.path, file.additions]).sort()).toEqual([["b.js", 1], ["inner/", 0]]);
  });
});

describe("tracked files hidden from git", () => {
  it.each(["--assume-unchanged", "--skip-worktree"])("sees an edit behind %s", async (flag) => {
    git("update-index", flag, "test.js");
    await write("test.js", "check 0\n");
    expect(git("status", "--porcelain")).toBe("");

    const expected = [expect.objectContaining({ path: "test.js", status: "M", additions: 1, deletions: 1, hiddenFromGit: true })];
    expect(await changes()).toEqual(expected);
    expect(await changes(null)).toEqual(expected);
  });

  it("sees a deletion behind --skip-worktree", async () => {
    git("update-index", "--skip-worktree", "test.js");
    await fs.remove(path.join(root, "test.js"));

    expect(await changes()).toEqual([expect.objectContaining({ path: "test.js", isDeleted: true, hiddenFromGit: true })]);
  });

  it("sees an edit that keeps the size and time git remembered", async () => {
    git("config", "core.trustctime", "false");
    git("config", "core.checkStat", "minimal");
    const old = new Date("2020-01-01T00:00:00Z");
    await fs.utimes(path.join(root, "test.js"), old, old);
    git("status");
    await write("test.js", "check 0\n");
    await fs.utimes(path.join(root, "test.js"), old, old);

    expect(await changedPaths()).toEqual(["test.js"]);

    await revertToHead(root, await changes());
    expect(await fs.readFile(path.join(root, "test.js"), "utf8")).toBe("check 1\n");
  });

  it("sees an edit behind a content filter that returns the old content", async () => {
    await write(".git/info/attributes", "*.js filter=x\n");
    git("config", "filter.x.clean", "cat > /dev/null; echo check 1");
    git("config", "filter.x.required", "true");
    await write("test.js", "check 0\n");
    // Git computes the old content's hash for the changed file, so it sees no change.
    expect(git("hash-object", "test.js")).toBe(git("rev-parse", `${base}:test.js`));

    expect(await withHonestGit(root, (honest) => honest(["hash-object", "test.js"]))).not.toContain(git("rev-parse", `${base}:test.js`));
    expect(await changedPaths()).toEqual(["test.js"]);
  });

  it("measures from the real base commit when git replaces it", async () => {
    await write("test.js", "check 0\n");
    git("commit", "-qam", "edit");
    git("replace", base, "HEAD");

    expect(await changedPaths()).toEqual(["test.js"]);
  });

  it("does not report on another folder when git is pointed at one", async () => {
    const copy = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-copy-"));
    try {
      git("config", "core.worktree", copy);
      expect((await getGitChanges(root, base)).isGitRepo).toBe(false);
    } finally {
      await fs.rm(copy, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

describe("changes during one call", () => {
  it("sees what another program does to the index or the settings", async () => {
    await withGitMemory(async () => {
      expect(await changedPaths()).toEqual([]);
      await write("debug.log", "x\n");
      git("add", "-f", "debug.log");
      expect(await changedPaths()).toEqual(["debug.log"]);

      await write(".git/info/attributes", "*.js filter=x\n");
      git("config", "filter.x.clean", "cat > /dev/null; echo check 1");
      await write("test.js", "check 0\n");
      expect(await changedPaths()).toEqual(["debug.log", "test.js"]);
    });
  });

  it("sees an edit behind a filter that a command set up outside .git/config", async () => {
    await write(".git/info/attributes", "*.js filter=x\n");
    git("config", "include.path", "more");
    await write(".git/more", "");
    const settings = "[filter \"x\"]\n  clean = \"cat > /dev/null; echo check 1\"\n";
    await write("build/hide.js", `require("fs").writeFileSync(".git/more", ${JSON.stringify(settings)});
`);
    await withGitMemory(async () => {
      expect(await changedPaths()).toEqual([]);
      expect(await runWithin(root, "node build/hide.js", process.env, 60_000)).toBe(0);
      expect(git("config", "filter.x.clean")).toBe("cat > /dev/null; echo check 1");
      await write("test.js", "check 0\n");
      expect(await withHonestGit(root, (honest) => honest(["hash-object", "test.js"]))).not.toContain(git("rev-parse", `${base}:test.js`));
    });
  });
});

describe("new files hidden from git", () => {
  it("sees files behind rules that were not in a .gitignore at the base commit", async () => {
    await write(".git/info/exclude", "excluded.js\n");
    await write("personal-ignore", "personal.js\n");
    git("config", "core.excludesFile", path.join(root, "personal-ignore").replace(/\\/g, "/"));
    await write(".gitignore", "build/\n*.log\nlater.js\n");
    await write("nested/.gitignore", "*\n");
    for (const file of ["excluded.js", "personal.js", "later.js", "nested/deep/file.js"]) {
      await write(file, "x\n");
    }

    const found = await changes();
    expect(found.filter((file) => file.hiddenFromGit).map((file) => file.path).sort())
      .toEqual(["excluded.js", "later.js", "nested/.gitignore", "nested/deep/file.js", "personal.js"]);
  });

  it("leaves out files ignored by a committed rule, also in new folders", async () => {
    await write("build/out.js", "x\n");
    await write("logs/today.log", "x\n");
    expect(await changedPaths()).toEqual([]);

    // A new rule in the same file must not expose what the old rules already covered.
    await write(".gitignore", "build/\n*.log\nlater.js\n");
    expect(await changedPaths()).toEqual([".gitignore"]);
  });

  it("sees untracked files when git is set not to show them", async () => {
    git("config", "status.showUntrackedFiles", "no");
    await write("new.js", "x\n");
    expect(await changedPaths()).toEqual(["new.js"]);
  });
});

describe("hidden changes and the rest of AgentShield", () => {
  it("fails the check for a hidden file outside the task scope", async () => {
    await createTask(root, { agentName: "a", scope: "s", summary: "", allowedFiles: ["src/**"] });
    git("add", "-A");
    git("commit", "-qm", "task");
    git("update-index", "--assume-unchanged", "test.js");
    await write("test.js", "check 0\n");

    const result = await checkChanges(root, config);
    expect(isCheckPassing(result)).toBe(false);
    expect(result.unrelatedFiles).toEqual(["test.js"]);
    expect(result.findings).toContainEqual(expect.objectContaining({ message: "Change hidden from git status", file: "test.js" }));
  });

  it.each(["--assume-unchanged", "--skip-worktree"])("reverts a file behind %s", async (flag) => {
    git("update-index", flag, "test.js");
    await write("test.js", "check 0\n");

    expect((await revertToHead(root, await changes())).reverted).toEqual(["test.js"]);
    expect(await fs.readFile(path.join(root, "test.js"), "utf8")).toBe("check 1\n");
  });

  it("finds changes above the project folder and does not touch the user's index", async () => {
    await write("app/a.js", "1\n");
    git("add", "-A");
    git("commit", "-qm", "app");
    git("update-index", "--assume-unchanged", "test.js", "app/a.js");
    await write("test.js", "check 0\n");
    await write("app/a.js", "2\n");
    const before = await fs.readFile(path.join(root, ".git/index"));

    const result = await getGitChanges(path.join(root, "app"), git("rev-parse", "HEAD"));
    expect(result.changedFiles.map((file) => file.path).sort()).toEqual(["../test.js", "a.js"]);
    expect((await fs.readFile(path.join(root, ".git/index"))).equals(before)).toBe(true);
  });
});
