import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../testing/git.mts";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let folder: string;
let root: string;
let clone: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
}

/** Runs the real command line entry point against `project`. */
async function cli(project: string, ...args: string[]): Promise<{ output: string; exitCode: number }> {
  const lines: string[] = [];
  const capture = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const log = vi.spyOn(console, "log").mockImplementation(capture);
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", project, ...args];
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

/** Closes a task on this computer. Its command needs settings.local, which git ignores, so it is missing in a clone. */
async function finishLocally(added: Record<string, string> = {}, ...options: string[]): Promise<{ id: string; code: string }> {
  const { output } = await cli(root, "task", "create", "--agent", "test", "--scope", "Change the sum", "--files", "src/**,test/**",
    "--preserve", "The sum stays right", "--accept", "node verify.js", "--behavior-command", "1: 1", ...options);
  const [, id] = /Task: (TASK-\d+)/.exec(output)!;
  const [, code] = /Approval code: (\S+)/.exec(output)!;
  await fs.writeFile(path.join(root, "src/math.js"), "exports.add = (a, b) => b + a;\n");
  for (const [file, content] of Object.entries(added)) {
    await fs.writeFile(path.join(root, file), content);
  }
  await cli(root, "task", "complete", id, "--claim", "1: The sum stays right");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "work");
  return { id, code };
}

/** Makes verify.js run every file in the folder "test". */
async function useTestFolder(): Promise<void> {
  await fs.writeFile(path.join(root, "verify.js"),
    "for (const file of require('fs').readdirSync('test')) require('./test/' + file);\n");
  await fs.mkdir(path.join(root, "test"));
  await fs.writeFile(path.join(root, "test/sum.test.js"), "require('assert').strictEqual(require('../src/math.js').add(2, 3), 5);\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "tests");
}

const record = (project: string) => fs.readFile(path.join(project, "AGENT_TASKS.md"), "utf8");

beforeEach(async () => {
  vi.stubEnv("CI", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-places-"));
  root = path.join(folder, "local");
  clone = path.join(folder, "github");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, ".gitignore"), "settings.local\n");
  await fs.writeFile(path.join(root, "settings.local"), "5\n");
  await fs.writeFile(path.join(root, "src/math.js"), "exports.add = (a, b) => a + b;\n");
  await fs.writeFile(path.join(root, "verify.js"),
    "const expected = Number(require('fs').readFileSync('settings.local', 'utf8'));\nprocess.exit(require('./src/math.js').add(2, 3) === expected ? 0 : 1);\n");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it("shows that a command passed locally and failed on GitHub, on the same code", async () => {
  const { code } = await finishLocally();
  expect(await record(root)).toMatch(/^- Commands Ran: locally \(\w+, Node\.js [\d.]+\)$/m);
  git(folder, "clone", "-q", root, clone);
  vi.stubEnv("GITHUB_ACTIONS", "true");

  const { output, exitCode } = await cli(clone, "report", "--require-accepted", "--skip-ignored-files", "--approved", code);
  expect(exitCode).toBe(2);
  expect(output).toContain("**Verdict: REJECTED**");
  const hint = output.split("\n").find((line) => line.startsWith("- \"node verify.js\" gave two different results."));
  expect(hint).toMatch(/Recorded in the task: passed at .* UTC locally \(.*In this report: failed \(exit code 1\) at .* UTC on GitHub \(/);
  expect(hint).toContain("The code is the same");
  // The old code fails there too, so the change is not the first thing to look at.
  expect(output).toContain("1. \"node verify.js\" fails here, also with the code from before this task, although the task record says that it passed on the finished code.");
  expect(output).toMatch(/\| node verify\.js \| Failed \(exit code 1\) \| Yes \|/);
  expect(output).toMatch(/\| node verify\.js \(recorded in the task, does not count\) \| Passed \| Yes \|/);

  const json = JSON.parse((await cli(clone, "report", "--json", "--skip-ignored-files", "--approved", code)).output);
  expect(json.answers.commandRuns[0]).toMatchObject({ exitCode: 1, earlier: { exitCode: 0, sameCode: true, place: expect.stringMatching(/^locally/) } });
});

it("does not mention the recorded result when both agree, or when nothing was run again", async () => {
  const { id, code } = await finishLocally();
  const { output } = await cli(root, "report", "--approved", code);
  expect(output).toContain("| node verify.js | Passed | Yes |");
  expect(output).not.toContain("two different results");
  expect(output).not.toContain("recorded in the task, does not count");

  await fs.rm(path.join(root, "settings.local"));
  expect((await cli(root, "report", id)).output).not.toContain("two different results");
});

it("says so when the code changed after the recorded run", async () => {
  const { code } = await finishLocally();
  await fs.writeFile(path.join(root, "src/math.js"), "exports.add = (a, b) => a - b;\n");
  const { output } = await cli(root, "report", "--approved", code);
  expect(output).toContain("The code is not the same as then");
  expect(output).not.toContain("although the task record says");
});

it("points to the difference when only a new test fails on GitHub", async () => {
  await useTestFolder();
  const { code } = await finishLocally({ "test/place.test.js": "if (process.env.GITHUB_ACTIONS === 'true') throw new Error('wrong time zone');\n" });
  git(folder, "clone", "-q", root, clone);
  vi.stubEnv("GITHUB_ACTIONS", "true");

  const { output, exitCode } = await cli(clone, "report", "--require-accepted", "--skip-ignored-files", "--approved", code);
  expect(exitCode).toBe(2);
  expect(output).toContain("The task record says that it passed on the same code before. Compare the two results");
  expect(output).toContain("gave two different results");
});

it("never lets the recorded place or result change the verdict", async () => {
  const { code } = await finishLocally();
  const original = await record(root);
  await fs.rm(path.join(root, "settings.local"));
  for (const place of ["", "- Commands Ran: Already approved by the user\n", "- Commands Ran: on GitHub (Linux, Node.js 22.1.0)\n"]) {
    await fs.writeFile(path.join(root, "AGENT_TASKS.md"), original.replace(/^- Commands Ran: .*\n/m, place));
    const { output } = await cli(root, "report", "--approved", code);
    expect(output).toContain("**Verdict: REJECTED**");
    expect(output).toContain("| Passed | The task is the one you approved |");
    expect(output).toContain("gave two different results");
    expect(output).not.toContain("Already approved");
    expect(output.includes("on GitHub (Linux, Node.js 22.1.0)")).toBe(place.includes("GitHub"));
  }
});

it("does not speak of an earlier pass when the command failed as the task was finished too", async () => {
  await useTestFolder();
  const { code } = await finishLocally({ "test/new.test.js": "throw new Error('not finished');\n" }, "--accept", "node verify.js all");
  const { output } = await cli(root, "report", "--approved", code);
  const steps = output.split("\n").filter((line) => /^\d+\. "node verify\.js/.test(line));
  expect(steps).toHaveLength(2);
  expect(steps[0]).toMatch(/This depends on it: "The sum stays right".* Send the work back, or undo it\.$/);
  // Nothing rests on the second command, so the report names nothing.
  expect(steps[1]).toMatch(/^\d+\. "node verify\.js all" fails on the finished code .*src\/math\.js\. Send the work back, or undo it\.$/);
  expect(output).not.toContain("two different results");
});
