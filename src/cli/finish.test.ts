import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubUrl } from "../git/branchWork";

const answers: string[] = [];
vi.mock("node:readline/promises", () => ({
  default: { createInterface: () => ({ question: async () => answers.shift() ?? "", close: () => undefined }) }
}));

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
    return { output: lines.join("\n"), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

/** Answers questions as a person at the terminal would. */
function atTerminal(...given: string[]): void {
  answers.push(...given);
  terminal(true);
}

function terminal(value: boolean): void {
  for (const stream of [process.stdin, process.stdout]) {
    Object.defineProperty(stream, "isTTY", { value, configurable: true });
  }
}

const contract = ["--scope", "Change a", "--files", "src/**", "--preserve", "still works", "--accept", "node verify.js", "--behavior-command", "1: 1"];
const start = (...extra: string[]) => cli("start", "feature/a", ...contract, ...extra);
const finish = (...extra: string[]) => cli("finish", "--claim", "1: It works", "--yes", ...extra);
const pushed = () => git("ls-remote", "origin", "refs/heads/feature/a");

beforeEach(async () => {
  answers.length = 0;
  terminal(false);
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-finish-"));
  root = path.join(folder, "project");
  await fs.mkdir(root);
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) {
    git("config", key, value);
  }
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

describe("start", () => {
  it("creates the branch from the pushed default branch and works without init", async () => {
    await write("src/local.js", "not pushed\n");
    git("add", "-A");
    git("commit", "-qm", "local only");
    const { output, exitCode } = await start();
    expect(exitCode).toBe(0);
    expect(git("branch", "--show-current")).toBe("feature/a");
    expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "origin/main"));
    expect(output).toContain("Your local main has 1 commit(s) that origin/main lacks");
    expect(output).toContain("still works (tested by node verify.js)");
    expect(output).toMatch(/Approval code: (\w{4}-){3}\w{4}/);
    expect(output).not.toContain("AGENTSHIELD_APPROVALS");
  });

  it("shows the whole approval line when the project checks pull requests on GitHub", async () => {
    await write(".github/workflows/scope.yml", "env:\n  APPROVALS: ${{ vars.AGENTSHIELD_APPROVALS }}\n");
    git("add", "-A");
    git("commit", "-qm", "workflow");
    git("push", "-q", "origin", "main");
    // The address is GitHub's, while git talks to the local copy.
    git("remote", "set-url", "origin", "https://github.com/someone/project.git");
    git("config", `url.${path.join(folder, "remote.git").replace(/\\/g, "/")}.insteadOf`, "https://github.com/someone/project.git");

    const { output } = await start();
    expect(output).toMatch(/^feature\/a (\w{4}-){3}\w{4}$/m);
    expect(output).toContain("below the lines that are already there");
    expect(output).toContain("https://github.com/someone/project/settings/variables/actions");

    await write("src/a.js", "2\n");
    const done = await finish();
    expect(done.output).toContain("https://github.com/someone/project/pull/new/feature/a");
    // The code is shown only once, or a changed record could be approved by mistake.
    expect(done.output).not.toMatch(/(\w{4}-){3}\w{4}/);
  });

  it("names the commands that already fail before the agent starts, and leaves the project clean", async () => {
    await write("verify.js", "require('fs').writeFileSync('left.txt', ''); process.exit(1);\n");
    git("commit", "-qam", "broken before");
    git("push", "-q", "origin", "main");
    const { output, exitCode } = await start("--accept", "node -e 0");
    expect(exitCode).toBe(0);
    expect(output).toContain("These commands fail before the agent has changed anything:");
    expect(output).toContain("\n- 1: node verify.js (exit 1)\nThat is fine when");
    expect(output).not.toContain("- 2: node -e 0 (exit");
    expect(git("status", "--porcelain")).toBe("?? AGENT_TASKS.md");
  });

  it("says when every command passes on the starting code, and can leave the try out", async () => {
    expect((await start()).output).toContain("Every command passes on the starting code.");
    git("switch", "-q", "main");
    await fs.rm(path.join(root, "AGENT_TASKS.md"));
    expect((await cli("start", "feature/b", ...contract, "--no-try")).output).not.toContain("starting code");
  });

  it("starts from a named branch that was never pushed", async () => {
    git("switch", "-qc", "base/tests");
    await write("src/local.js", "not pushed\n");
    git("add", "-A");
    git("commit", "-qm", "local only");
    git("switch", "-q", "main");
    const { output, exitCode } = await start("--from", "base/tests");
    expect(exitCode).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "base/tests"));
    expect(output).toContain("Branch: feature/a, from base/tests");
    expect(output).toContain("base/tests is not on origin");
    expect(output).toContain("finish --into base/tests");
  });

  it("uses the pushed version of a named branch when there is one", async () => {
    git("switch", "-qc", "base/tests");
    git("push", "-q", "origin", "base/tests");
    git("commit", "-qm", "local only", "--allow-empty");
    const { output, exitCode } = await start("--from", "base/tests");
    expect(exitCode).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "origin/base/tests"));
    expect(output).toContain("Your local base/tests has 1 commit(s) that origin/base/tests lacks");
    expect(output).not.toContain("is not on origin");
  });

  it("refuses a named branch that does not exist anywhere", async () => {
    const { output, exitCode } = await start("--from", "base/tests");
    expect(exitCode).toBe(1);
    expect(output).toContain("Branch base/tests was not found on origin or on this computer.");
    expect(git("branch", "--show-current")).toBe("main");
  });

  it("names what is missing instead of filling it in", async () => {
    const { output, exitCode } = await cli("start", "feature/a", "--scope", "Change a", "--files", "src/**");
    expect(exitCode).toBe(1);
    expect(output).toContain("Missing: --preserve, --accept");
    expect(git("branch", "--show-current")).toBe("main");
  });

  it("asks for what is missing at a terminal and shows the contract before creating it", async () => {
    atTerminal("feature/b", "Change a", "src/**", "still works", "", "node verify.js", "", "1", "y");
    const { output, exitCode } = await cli("start");
    expect(exitCode).toBe(0);
    expect(output).toContain("still works (tested by node verify.js)");
    expect(git("branch", "--show-current")).toBe("feature/b");
  });

  it("creates nothing when the contract is not confirmed", async () => {
    atTerminal("Change a", "src/**", "", "", "");
    const { output } = await cli("start", "feature/a");
    expect(output).toContain("The report cannot accept this task");
    expect(output).toContain("Nothing was created.");
    expect(git("branch", "--show-current")).toBe("main");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("refuses unfinished files, a used branch name and a bad one", async () => {
    await write("left.patch", "x");
    expect((await start()).output).toContain("- left.patch");
    await fs.rm(path.join(root, "left.patch"));
    git("branch", "feature/a");
    expect((await start()).output).toContain("already exists");
    expect((await cli("start", "two words", ...contract)).output).toContain("cannot be used as a branch name");
    expect(git("branch", "--show-current")).toBe("main");
  });
});

describe("finish", () => {
  it("commits a file that was moved with git mv or removed with git rm", async () => {
    await write("src/old.js", "1\n");
    await write("agentshield.config.json", JSON.stringify({ allowedRiskLevel: "HIGH" }));
    await write("src/gone.js", "2\n");
    git("add", "-A");
    git("commit", "-qm", "more files");
    git("push", "-q", "origin", "main");
    await start();
    git("mv", "src/old.js", "src/new.js");
    git("rm", "-q", "src/gone.js");
    const { output, exitCode } = await finish("--no-push");
    expect(output).toContain("Committed.");
    expect(exitCode).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("ls-tree", "--name-only", "HEAD", "src/").split("\n")).toEqual(["src/a.js", "src/new.js"]);
  });

  it("commits when the only change is a file removed with git rm", async () => {
    await write("src/gone.js", "2\n");
    await write("agentshield.config.json", JSON.stringify({ allowedRiskLevel: "HIGH" }));
    git("add", "-A");
    git("commit", "-qm", "more files");
    git("push", "-q", "origin", "main");
    await start();
    git("add", "AGENT_TASKS.md");
    git("commit", "-qm", "task");
    git("rm", "-q", "src/gone.js");
    expect((await finish("--no-push")).exitCode).toBe(0);
    expect(git("ls-tree", "-r", "--name-only", "HEAD").split("\n")).not.toContain("src/gone.js");
  });

  it("checks, commits everything including the task record, and pushes", async () => {
    await start();
    await write("src/a.js", "2\n");
    await write("src/[new].js", "3\n");
    const { output, exitCode } = await finish();
    expect(output).toContain("Pushed feature/a.");
    expect(exitCode).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
    expect(pushed()).toContain(git("rev-parse", "HEAD"));
    expect(git("log", "-1", "--format=%s")).toBe("Change a");
    expect(git("show", "--name-only", "--format=", "HEAD").split("\n")).toEqual(["AGENT_TASKS.md", "src/[new].js", "src/a.js"]);
  });

  it("finishes a task that started from a branch that was never pushed", async () => {
    git("switch", "-qc", "base/tests");
    await write("other.js", "not part of the task\n");
    git("add", "-A");
    git("commit", "-qm", "local only");
    await start("--from", "base/tests");
    await write("src/a.js", "2\n");
    const local = await finish("--into", "base/tests", "--no-push");
    expect(local.exitCode).toBe(0);
    expect(local.output).not.toContain("publishes its commits");
    expect(pushed()).toBe("");

    const { output, exitCode } = await finish("--into", "base/tests");
    expect(exitCode).toBe(0);
    expect(output).toContain("The push also publishes its commits as part of feature/a");
    expect(pushed()).toContain(git("rev-parse", "HEAD"));
    expect(git("ls-remote", "origin", "refs/heads/base/tests")).toBe("");
  });

  it("commits nothing when a file is outside the task", async () => {
    await start();
    await write("other.js", "2\n");
    const { output, exitCode } = await finish();
    expect(exitCode).toBe(2);
    expect(output).toContain("- other.js");
    expect(git("log", "-1", "--format=%s")).toBe("first");
    expect(pushed()).toBe("");
  });

  it("commits nothing when an acceptance command fails", async () => {
    await start();
    await write("src/a.js", "bad\n");
    const { output, exitCode } = await finish();
    expect(exitCode).toBe(2);
    expect(output).toContain("stays active");
    expect(git("log", "-1", "--format=%s")).toBe("first");
    expect(pushed()).toBe("");
  });

  it("does not commit or push without an answer, and then goes on without repeating the tests", async () => {
    await start();
    await write("src/a.js", "2\n");
    expect((await cli("finish", "--claim", "1: It works")).output).toContain("add --yes");
    atTerminal("n");
    const refused = await cli("finish", "--claim", "1: It works");
    expect(refused.exitCode).toBe(1);
    expect(git("log", "-1", "--format=%s")).toBe("first");
    atTerminal("y");
    const accepted = await cli("finish", "--claim", "1: It works");
    expect(accepted.output).toContain("not run again");
    expect(accepted.exitCode).toBe(0);
    expect(pushed()).toContain(git("rev-parse", "HEAD"));
  });

  it("runs the tests again when the code changed after they passed", async () => {
    await start();
    await write("src/a.js", "2\n");
    atTerminal("n");
    await cli("finish", "--claim", "1: It works");
    await write("src/a.js", "bad\n");
    const { exitCode } = await finish();
    expect(exitCode).toBe(2);
    expect(pushed()).toBe("");
  });

  it("says when packages are not installed, so that a failed command is not blamed on the agent", async () => {
    await write("package.json", JSON.stringify({ dependencies: { left: "1.0.0" } }));
    git("add", "-A");
    git("commit", "-qm", "manifest");
    git("push", "-q", "origin", "main");
    await start();
    await write("src/a.js", "2\n");
    expect((await finish()).output).toContain("packages are not installed");
  });

  it("refuses the default branch", async () => {
    const { output, exitCode } = await finish();
    expect(exitCode).toBe(1);
    expect(output).toContain("You are on main");
  });

  it.each(["--no-push", "no remote"])("only commits with %s", async (reason) => {
    if (reason === "no remote") git("remote", "remove", "origin");
    await start();
    await write("src/a.js", "2\n");
    const { output, exitCode } = await (reason === "no remote" ? finish() : finish(reason));
    expect(output).toContain("The work stays on this computer");
    if (reason === "--no-push") expect(pushed()).toBe("");
    expect(exitCode).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
  });
});

describe("githubUrl", () => {
  it.each([
    ["https://github.com/some-one/project.git", "https://github.com/some-one/project"],
    ["https://user:secret@github.com/a/b.c", "https://github.com/a/b.c"],
    ["git@github.com:a/b.git", "https://github.com/a/b"],
    ["ssh://git@github.com/a/b.git", "https://github.com/a/b"],
    ["https://example.com/github.com/a/b", undefined]
  ])("reads %s", async (address, expected) => {
    git("remote", "set-url", "origin", address);
    expect(await githubUrl(root)).toBe(expected);
  });
});
