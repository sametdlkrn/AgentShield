import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_CODE } from "../core/approval";
import { VERSION } from "../utils/version";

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

/** Starts a task whose only command needs the package "left", and returns its approval code. */
async function startTask(command: string): Promise<string> {
  const { output } = await cli("start", "feature/a", "--scope", "Change a", "--files", "a.js", "--preserve", "still works",
    "--accept", command, "--behavior-command", "1: 1", "--allow-untested", "a.js: other tests cover this rule");
  await fs.writeFile(path.join(root, "a.js"), "2\n");
  return /Approval code: (\S+)/.exec(output)![1];
}

const install = () => fs.mkdir(path.join(root, "node_modules/left"), { recursive: true })
  .then(() => fs.writeFile(path.join(root, "node_modules/left/index.js"), ""));

beforeEach(async () => {
  // scripts/shield.js sets this, also when it runs these tests as an acceptance command.
  vi.stubEnv("AGENTSHIELD_COMMAND", undefined);
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-release-"));
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) {
    git("config", key, value);
  }
  await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n");
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: { left: "1.0.0" } }));
  await fs.writeFile(path.join(root, "a.js"), "1\n");
  await fs.writeFile(path.join(root, "verify.js"), "require('left');\n");
  git("add", "-A");
  git("commit", "-qm", "first");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it("has the version of package.json", async () => {
  expect(JSON.parse(await fs.readFile(path.resolve(__dirname, "../../package.json"), "utf8")).version).toBe(VERSION);
});

describe("the report command shown by finish --no-push", () => {
  it("works when only the example code is replaced", async () => {
    await install();
    const code = await startTask("node verify.js");
    const { output } = await cli("finish", "--no-push", "--yes", "--claim", "1: It works");
    const line = output.split("\n").find((item) => item.includes("report --require-accepted"))!.trim();
    expect(line).toBe(`agentshield report --require-accepted --approved ${EXAMPLE_CODE}`);
    expect(output).not.toContain(code);
    expect((await cli(...line.replace(EXAMPLE_CODE, code).split(" ").slice(1))).exitCode).toBe(0);
  });
});

describe("report without the project's packages", () => {
  async function report(code: string) {
    const { output, exitCode } = await cli("report", "--json", "--require-accepted", "--approved", code);
    return { exitCode, ...JSON.parse(output) };
  }

  it("asks for the packages instead of blaming the agent", async () => {
    await install();
    const code = await startTask("node verify.js");
    await cli("finish", "--no-push", "--yes", "--claim", "1: It works");
    await fs.rm(path.join(root, "node_modules"), { recursive: true });

    const result = await report(code);
    expect(result.verdict).toBe("insufficient_evidence");
    expect(result.exitCode).toBe(1);
    expect(result.answers.claims.disproven).toEqual([]);
    expect(result.answers.decisions.join("\n")).not.toContain("is wrong. Send");
    expect(result.answers.decisions.filter((item: string) => item.includes("npm ci"))).toHaveLength(1);
  });

  it("still rejects a failure when the packages are there", async () => {
    await install();
    const code = await startTask("node verify.js && node a.js");
    await cli("finish", "--no-push", "--yes", "--claim", "1: It works");
    await fs.writeFile(path.join(root, "a.js"), "process.exit(1);\n");
    const result = await report(code);
    expect(result.verdict).toBe("rejected");
    expect(result.answers.claims.disproven).toEqual(["It works"]);
  });
});
