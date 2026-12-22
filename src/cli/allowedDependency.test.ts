import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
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

const write = (file: string, content: string) => fs.writeFile(path.join(root, file), content);
const manifest = { name: "project", scripts: { test: "node verify.js" }, dependencies: { right: "^1.0.0" } };
const lockfile = (lines: number) => JSON.stringify({ packages: Array.from({ length: lines }, (_, index) => index) }, null, 1);
let code: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-allowed-"));
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) {
    git("config", key, value);
  }
  await write("package.json", JSON.stringify(manifest));
  await write("package-lock.json", lockfile(1));
  await write("verify.js", "process.exit(0);\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  const { output } = await cli("start", "feature/a", "--scope", "Add left", "--files", "package.json,package-lock.json",
    "--preserve", "still works", "--accept", "node verify.js", "--behavior-command", "1: 1", "--allow-dependency", "left: pads");
  code = /Approval code: (\S+)/.exec(output)![1];
  // A real lockfile often grows by hundreds of lines for one package.
  await write("package-lock.json", lockfile(400));
});

afterEach(async () => {
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const check = async () => {
  const { output, exitCode } = await cli("check", "--json", "--fail-on-risk", "--approved", code);
  return { exitCode, ...JSON.parse(output) };
};

it("accepts a dependency the user allowed, and points at the lockfile", async () => {
  await write("package.json", JSON.stringify({ ...manifest, dependencies: { left: "^1.0.0", right: "^1.0.0" } }));
  const result = await check();
  expect(result.exitCode).toBe(0);
  expect(result.findings.map((finding: { file: string }) => finding.file)).toEqual(expect.arrayContaining(["package.json", "package-lock.json"]));

  await cli("finish", "--no-push", "--yes", "--claim", "1: It works");
  const report = await cli("report", "--json", "--require-accepted", "--approved", code);
  expect(report.exitCode).toBe(0);
  expect(JSON.parse(report.output).answers.decisions.join("\n")).toContain("Look at the change in package-lock.json");
});

it.each([
  ["another dependency", { dependencies: { left: "^1.0.0", right: "^1.0.0", other: "1.0.0" } }],
  ["a script", { dependencies: { left: "^1.0.0", right: "^1.0.0" }, scripts: { test: "node verify.js", postinstall: "node x.js" } }],
  ["another version of a known package", { dependencies: { left: "^1.0.0", right: "^2.0.0" } }],
  ["a removed package", { dependencies: { left: "^1.0.0" } }],
  ["the allowed name from another source", { dependencies: { left: "github:someone/left", right: "^1.0.0" } }],
  ["an override", { dependencies: { left: "^1.0.0", right: "^1.0.0" }, overrides: { right: "1.0.1" } }],
  ["no added dependency", { description: "x" }]
])("still rejects %s", async (_name, change) => {
  await write("package.json", JSON.stringify({ ...manifest, ...change }));
  const result = await check();
  expect(result.exitCode).toBe(2);
  expect(["HIGH", "CRITICAL"]).toContain(result.risk);
});
