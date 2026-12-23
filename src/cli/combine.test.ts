import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  });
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
  const progress = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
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
    for (const spy of [log, error, progress]) spy.mockRestore();
  }
}

interface Branch { name: string; code: string }

/** A branch from main with one finished task. `change` does the agent's work. */
async function agentBranch(name: string, files: string, change: () => Promise<void>, ...extra: string[]): Promise<Branch> {
  git("switch", "-qc", name, "main");
  const { output } = await cli("task", "create", "--agent", name, "--scope", `Work on ${name}`, "--files", files, ...extra);
  const id = /TASK-\d+/.exec(output)![0];
  await change();
  await cli("task", "complete", id, "--claim", "1: It works");
  git("add", "-A");
  git("commit", "-qm", name);
  // Task ids are made from the time in seconds.
  await new Promise((resolve) => { setTimeout(resolve, 1100); });
  return { name, code: /Approval code: (\S+)/.exec(output)![1] };
}

async function combine(...branches: Branch[]): Promise<{ result: any; exitCode: number }> {
  git("switch", "-q", "main");
  const { output, exitCode } = await cli("combine", ...branches.map((branch) => branch.name), "--into", "main", "--json",
    ...branches.flatMap((branch) => ["--approved", branch.code]));
  return { result: JSON.parse(output), exitCode };
}

const titles = (result: any, status: string): string[] =>
  result.checks.filter((check: any) => check.status === status).map((check: any) => check.title);

// Prices change from whole units to cents, while another agent adds code that still expects whole units.
const toCents = () => agentBranch("cents", "src/price.js,test/price.test.js", async () => {
  await write("src/price.js", "exports.price = () => 500;\n");
  await write("test/price.test.js", "require('assert').strictEqual(require('../src/price').price(), 500);\n");
}, "--accept", "node test/price.test.js", "--preserve", "Price is known", "--behavior-command", "1: 1");
const total = () => agentBranch("total", "src/total.js,test/total.test.js", async () => {
  await write("src/total.js", "const { price } = require('./price');\nexports.total = (count) => count * price();\n");
  await write("test/total.test.js", "require('assert').strictEqual(require('../src/total').total(2), 10);\n");
}, "--accept", "node test/total.test.js", "--preserve", "Total is right", "--behavior-command", "1: 1");
const greeting = (...more: string[]) => agentBranch("greeting", "src/greeting.js", async () => {
  await write("src/greeting.js", "exports.greeting = 'hi';\n");
}, "--accept", "node src/greeting.js", "--preserve", "Greeting loads", "--behavior-command", "1: 1", ...more);

/** Merges main into the current branch and settles the conflict in AGENT_TASKS.md. */
async function takeInMain(): Promise<void> {
  expect(() => git("merge", "main")).toThrow();
  expect((await cli("task", "resolve")).exitCode).toBe(0);
  git("commit", "-q", "--no-edit");
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-combine-"));
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  await write("src/price.js", "exports.price = () => 5;\n");
  await write("test/price.test.js", "require('assert').strictEqual(require('../src/price').price(), 5);\n");
  await cli("task", "list");
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("combine", () => {
  it("finds a break that git merges without a conflict", async () => {
    const { result, exitCode } = await combine(await toCents(), await total());
    expect(exitCode).toBe(2);
    expect(titles(result, "failed")).toEqual(["total (Work on total): node test/total.test.js"]);
    expect(titles(result, "passed")).toContain("The branches merge without a conflict");
    expect(result.suspicions).toEqual(["src/total.js (total) uses src/price.js, which cents changed."]);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("accepts branches that work together", async () => {
    const { result, exitCode } = await combine(await toCents(), await greeting());
    expect(titles(result, "failed").concat(titles(result, "missing"))).toEqual([]);
    expect(result.verdict).toBe("compatible");
    expect(exitCode).toBe(0);
  });

  it("names the branches behind a git conflict and runs nothing", async () => {
    const other = agentBranch("euro", "src/price.js", () => write("src/price.js", "exports.price = () => 7;\n"), "--accept", "node src/price.js");
    const { result, exitCode } = await combine(await other, await toCents());
    expect(exitCode).toBe(2);
    expect(titles(result, "failed")).toEqual(["euro and cents merge"]);
    expect(titles(result, "missing")).toEqual(["Acceptance commands pass on the combined code"]);
  });

  it("does not blame the combination for a command that fails on its own branch", async () => {
    const broken = await agentBranch("broken", "src/x.js", () => write("src/x.js", "process.exit(3);\n"), "--accept", "node src/x.js");
    const { result, exitCode } = await combine(broken, await greeting());
    expect(exitCode).toBe(1);
    expect(titles(result, "missing")).toEqual(["broken (Work on broken): node src/x.js"]);
  });

  it("reports a linked test that another branch deletes, even with permission", async () => {
    const keeper = await agentBranch("keeper", "src/k.js", () => write("src/k.js", "exports.k = 1;\n"),
      "--accept", "node src/k.js", "--preserve", "Price is right", "--behavior-test", "1: test/price.test.js");
    const remover = await agentBranch("remover", "test/price.test.js", () => fs.rm(path.join(root, "test/price.test.js")), "--accept", "node src/price.js");
    const { result, exitCode } = await combine(keeper, remover);
    expect(exitCode).toBe(2);
    expect(titles(result, "failed")).toEqual(["keeper (Work on keeper): Price is right"]);
  });

  it("does not run commands of a task nobody approved", async () => {
    const branch = await agentBranch("quiet", "src/q.js", () => write("src/q.js", ""), "--accept", "node -e \"process.exit(9)\"");
    git("switch", "-q", "main");
    const { output, exitCode } = await cli("combine", branch.name, "--into", "main");
    expect(exitCode).toBe(1);
    expect(output).toContain("INSUFFICIENT EVIDENCE");
    expect((await cli("combine", branch.name, "--into", "main", "--approved", "7KQ2-9XWM-4T8C-P13N")).exitCode).toBe(2);
  });
});

describe("premerge", () => {
  async function premerge(branch: string, lines: string[]): Promise<{ result: any; exitCode: number }> {
    git("switch", "-q", "main");
    const { output, exitCode } = await cli("premerge", branch, "--into", "main", "--approvals", await approvals(lines), "--json");
    return { result: JSON.parse(output), exitCode };
  }

  /** Inside .git, so that it does not count as uncommitted work. */
  async function approvals(lines: string[]): Promise<string> {
    await write(".git/approvals.txt", `${lines.join("\r\n")}\r\n`);
    return path.join(root, ".git/approvals.txt");
  }

  const line = ({ name, code }: Branch) => `${name} ${code}`;
  const verdicts = (result: any) => Object.fromEntries(result.pairs.map((pair: any) => [pair.branch, pair.verdict]));

  it("tries a branch with each other open branch and blames only the one that breaks it", async () => {
    const [cents, sum, hello] = [await toCents(), await total(), await greeting()];
    git("branch", "unplanned", hello.name);
    const lines = [line(cents), line(sum), line(hello), "gone 7KQ2-9XWM-4T8C-P13N"];

    const broken = await premerge(sum.name, lines);
    expect(broken.exitCode).toBe(2);
    expect(verdicts(broken.result)).toEqual({ cents: "conflict", greeting: "compatible" });
    expect(broken.result.pairs[0].conflicts.map((check: any) => check.title)).toEqual(["total (Work on total): node test/total.test.js"]);
    expect(broken.result.unchecked).toEqual(["unplanned"]);
    expect(broken.result.notes).toEqual([expect.stringContaining("gone")]);

    // The other two break each other, which says nothing about this one.
    const fine = await premerge(hello.name, lines);
    expect(verdicts(fine.result)).toEqual({ cents: "compatible", total: "compatible" });
    expect(fine.exitCode).toBe(0);

    // A merged branch is part of the target and is not tried again. It now breaks total without any help from greeting.
    git("merge", "-q", cents.name);
    const later = await premerge(hello.name, lines);
    expect(verdicts(later.result)).toEqual({ total: "insufficient_evidence" });
    expect(later.exitCode).toBe(1);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("does not fail a branch for what is wrong with another one alone", async () => {
    const hello = await greeting();
    const euro = await agentBranch("euro", "src/price.js", () => write("src/price.js", "exports.price = () => 7;\n"), "--accept", "node src/price.js");
    git("switch", "-q", "main");
    await write("src/price.js", "exports.price = () => 6;\n");
    git("commit", "-qam", "new price");
    const { result, exitCode } = await premerge(hello.name, [line(hello), line(euro), "euro 7KQ2-9XWM-4T8C-P13N"]);
    expect(verdicts(result)).toEqual({ euro: "insufficient_evidence" });
    expect(result.pairs[0].conflicts).toEqual([]);
    expect(result.pairs[0].open.map((check: any) => check.title)).toContain("euro merges into main");
    expect(exitCode).toBe(1);
  });

  it("does not take a package that is not installed for a conflict", async () => {
    // Like a type check of the whole project: it needs the packages of every file.
    const all = "node -e \"require('fs').readdirSync('src').forEach((f) => require('./src/' + f))\"";
    const hello = await agentBranch("hello", "src/hello.js", () => write("src/hello.js", "exports.hello = 1;\n"), "--accept", all);
    const adder = await agentBranch("adder", "src/adder.js,package.json", async () => {
      await write("package.json", JSON.stringify({ dependencies: { "not-installed-here": "^1.0.0" } }));
      await write("src/adder.js", "require('not-installed-here');\n");
    }, "--accept", "node -e 0");
    const { result, exitCode } = await premerge(hello.name, [line(hello), line(adder)]);
    expect(result.pairs[0].open.map((check: any) => check.detail)).toContainEqual(expect.stringContaining("adder changes dependencies"));
    expect(exitCode).toBe(1);
  });

  it("says when there is nothing to try, and refuses a branch without a code", async () => {
    const hello = await greeting();
    const file = await approvals([line(hello)]);
    const alone = await cli("premerge", hello.name, "--into", "main", "--approvals", file);
    expect(alone.output).toContain("No other open branch has an approval line");
    expect(alone.output).not.toContain("COMPATIBLE");
    expect(alone.exitCode).toBe(0);
    const unknown = await cli("premerge", "other", "--into", "main", "--approvals", file);
    expect(unknown.output).toContain("No approval code for branch other");
    expect(unknown.exitCode).toBe(1);
  });
});

describe("a branch that takes in newer work from its target", () => {
  it("is measured without the other task's files, and keeps its approval", async () => {
    // A report is only accepted when some command runs the tests that the project already has.
    const [first, second] = [await toCents(), await greeting("--accept", "node test/price.test.js")];
    git("switch", "-q", "main");
    git("merge", "-q", first.name);
    git("switch", "-q", second.name);
    const behind = await cli("report", "--require-accepted", "--approved", second.code, "--target", "main");
    expect(behind.exitCode).toBe(1);
    expect(behind.output).toContain("so the two were not tested together");

    await takeInMain();
    expect((await cli("check", "--fail-on-risk", "--approved", second.code)).exitCode).toBe(2);
    expect((await cli("check", "--fail-on-risk", "--approved", second.code, "--target", "main")).exitCode).toBe(0);
    const { output, exitCode } = await cli("report", "--json", "--require-accepted", "--approved", second.code, "--target", "main");
    const report = JSON.parse(output);
    expect(report.reasons).toEqual([expect.stringMatching(/^All \d+ checks passed\.$/)]);
    expect(report.change.files.map((file: any) => file.path)).toEqual(["src/greeting.js"]);
    expect(report.checks.filter((check: any) => check.section === "combined").map((check: any) => check.status)).toEqual(["passed", "passed"]);
    expect(exitCode).toBe(0);
  });

  it("is rejected when it breaks a task that was merged first", async () => {
    const first = await total();
    const second = await toCents();
    git("switch", "-q", "main");
    git("merge", "-q", first.name);
    git("switch", "-q", second.name);
    await takeInMain();
    const { output, exitCode } = await cli("report", "--json", "--require-accepted", "--approved", second.code, "--target", "main");
    expect(exitCode).toBe(2);
    expect(JSON.parse(output).answers.conditions.failed).toEqual([expect.stringContaining("Merged task still holds: Work on total")]);
  });

  it("still counts an edit to the other task's files", async () => {
    const [first, second] = [await toCents(), await greeting()];
    git("switch", "-q", "main");
    git("merge", "-q", first.name);
    git("switch", "-q", second.name);
    await takeInMain();
    await write("src/price.js", "exports.price = () => 5;\n");
    git("commit", "-qam", "undo the other task");
    const { output, exitCode } = await cli("check", "--fail-on-risk", "--json", "--approved", second.code, "--target", "main");
    expect(exitCode).toBe(2);
    expect(JSON.parse(output).unrelatedFiles).toEqual(["src/price.js"]);
  });

  it("cannot be checked against a target that does not exist", async () => {
    const branch = await greeting();
    expect((await cli("check", "--fail-on-risk", "--approved", branch.code, "--target", "origin/main")).exitCode).toBe(1);
  });
});
