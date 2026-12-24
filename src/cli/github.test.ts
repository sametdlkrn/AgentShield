import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { isNewer, REPORT_FILE, RULESET_FILE, SCOPE_FILE } from "../core/githubWorkflows";
import { VERSION } from "../utils/version";
import { findSetup } from "./github";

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

const read = (file: string) => fs.readFile(path.join(root, file), "utf8");
const exists = (file: string) => fs.access(path.join(root, file)).then(() => true, () => false);

/** Runs the real command line entry point in `cwd`. */
async function cliIn(cwd: string, ...args: string[]): Promise<{ output: string; exitCode: number }> {
  const lines: string[] = [];
  const capture = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const log = vi.spyOn(console, "log").mockImplementation(capture);
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", cwd, ...args];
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
const cli = (...args: string[]) => cliIn(root, ...args);

beforeEach(async () => {
  // These tests may themselves run in a workflow, or through scripts/shield.js.
  for (const name of ["AGENTSHIELD_COMMAND", "AGENTSHIELD_APPROVALS", "GITHUB_EVENT_PATH", "GITHUB_STEP_SUMMARY"]) {
    vi.stubEnv(name, undefined);
  }
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-github-"));
  root = path.join(folder, "project");
  await fs.mkdir(root);
  git("init", "-q", "-b", "main");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("github", () => {
  it("writes the workflows and the rules, and names the steps on GitHub", async () => {
    await write("package-lock.json", "{}");
    git("remote", "add", "origin", "https://github.com/someone/shop.git");
    const { output, exitCode } = await cli("github");
    expect(exitCode).toBe(0);
    expect(output).toContain("https://github.com/someone/shop/settings/rules");
    expect(output).toContain("install your project with: npm ci");
    expect(output).toContain(path.join(root, RULESET_FILE));

    const report = await read(REPORT_FILE);
    expect(report.match(/^ {10}npm ci$/gm)).toHaveLength(2);
    expect(report).not.toContain("setup-python");
    const checks = JSON.parse(await read(RULESET_FILE)).rules.find((rule: { type: string }) => rule.type === "required_status_checks");
    expect(checks.parameters.required_status_checks.map((item: { context: string }) => item.context)).toEqual(["AgentShield scope", "AgentShield report"]);
    expect(await read(SCOPE_FILE)).toContain("name: AgentShield scope");
  });

  it("keeps the scope check apart from everything that runs code of the pull request", async () => {
    await write("package-lock.json", "{}");
    await cli("github");
    const scope = await read(SCOPE_FILE);
    const report = await read(REPORT_FILE);
    // Only two commands: installing a fixed AgentShield before the pull request is there, and the check itself.
    const commands = [...scope.matchAll(/^ +(?:- )?run: (.*)$/gm)].map((match) => match[1]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatch(new RegExp(`^npm install --global --ignore-scripts --before=\\S+Z agentshield-contract@${VERSION}$`));
    expect(commands[1]).toBe("agentshield github scope");
    expect(scope.indexOf("npm install")).toBeLessThan(scope.indexOf("actions/checkout"));
    expect(scope).toMatch(/^on:\n {2}pull_request_target:$/m);
    expect(report).toMatch(/^on:\n {2}pull_request:$/m);
    expect(report).not.toContain("name: AgentShield scope");
    for (const content of [scope, report]) {
      expect(content).toMatch(/^permissions:\n {2}contents: read$/m);
      expect(content).not.toMatch(/\{\{\s*secrets/);
      for (const [, action] of content.matchAll(/uses: (\S+)/g)) expect(action).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it("changes only the version when it runs again, and leaves a removed rules file away", async () => {
    await cli("github");
    expect((await cli("github")).output).toContain(`unchanged, uses AgentShield ${VERSION}`);
    await fs.rm(path.join(root, RULESET_FILE));
    const current = await read(REPORT_FILE);
    const edited = current.replace(/--before=\S+ agentshield-contract@\S+/g, "--before=2026-01-01T00:00:00.000Z agentshield-contract@0.1.0")
      .replace("node-version: 22", "node-version: 24");
    await write(REPORT_FILE, edited);
    const { output } = await cli("github");
    expect(output).toContain(`updated from AgentShield 0.1.0 to ${VERSION}`);
    expect(output).toContain("Commit these files and merge them");
    const updated = await read(REPORT_FILE);
    expect(updated.match(new RegExp(`agentshield-contract@${VERSION.replace(/\./g, "\\.")}`, "g"))).toHaveLength(2);
    expect(updated).not.toContain("2026-01-01");
    expect(updated).toContain("node-version: 24");
    expect(await exists(RULESET_FILE)).toBe(false);
  });

  it("does not go back to an older version", async () => {
    await cli("github");
    const newer = (await read(SCOPE_FILE)).replace(/agentshield-contract@\S+/, "agentshield-contract@99.0.0");
    await write(SCOPE_FILE, newer);
    expect((await cli("github")).output).toContain("unchanged, uses AgentShield 99.0.0");
    expect(await read(SCOPE_FILE)).toBe(newer);
    expect(isNewer("0.10.0", "0.9.5")).toBe(true);
    expect(isNewer("0.9.5", "0.10.0")).toBe(false);
  });

  it("writes nothing over a workflow that somebody else made", async () => {
    await write(SCOPE_FILE, "name: mine\n");
    const { output, exitCode } = await cli("github");
    expect(exitCode).toBe(1);
    expect(output).toContain(SCOPE_FILE);
    expect(await read(SCOPE_FILE)).toBe("name: mine\n");
    expect(await exists(REPORT_FILE)).toBe(false);
  });

  it("stops when a workflow cannot be read", async () => {
    await fs.mkdir(path.join(root, SCOPE_FILE), { recursive: true });
    const { output, exitCode } = await cli("github");
    expect(exitCode).toBe(1);
    expect(output).toContain("AgentShield error");
    expect(await exists(REPORT_FILE)).toBe(false);
  });

  it("works only in the top folder of a repository", async () => {
    await fs.mkdir(path.join(root, "app"));
    expect((await cliIn(path.join(root, "app"), "github")).output).toContain("top folder of the repository");
    expect((await cliIn(folder, "github")).output).toContain("not a git repository");
  });

  it("says so when it finds nothing to install", async () => {
    const { output } = await cli("github");
    expect(output).toContain("No list of packages was found");
    expect(output).toContain("Your repository on GitHub > Settings > Rules > Rulesets");
    expect(await read(REPORT_FILE)).toContain("Nothing to install");
  });
});

describe("findSetup", () => {
  it.each<[Record<string, string>, string[], boolean]>([
    [{ "package.json": "{}" }, ["npm install --no-package-lock"], false],
    [{ "npm-shrinkwrap.json": "{}" }, ["npm ci"], false],
    [{ "package.json": "{}", "pnpm-lock.yaml": "" }, ["corepack enable", "pnpm install --frozen-lockfile"], false],
    [{ "yarn.lock": "# yarn lockfile v1\n" }, ["corepack enable", "yarn install --frozen-lockfile"], false],
    [{ "yarn.lock": "__metadata:\n" }, ["corepack enable", "yarn install --immutable"], false],
    [{ "requirements.txt": "", "requirements-dev.txt": "" }, ["python -m pip install -r requirements.txt -r requirements-dev.txt"], true],
    [{ "pyproject.toml": "" }, [], true]
  ])("reads %j", async (files, commands, python) => {
    for (const [file, content] of Object.entries(files)) await write(file, content);
    expect(await findSetup(root)).toEqual({ commands, python });
  });

  it("sets up Python in the report only", async () => {
    await write("requirements.txt", "");
    await cli("github");
    expect((await read(REPORT_FILE)).match(/setup-python/g)).toHaveLength(2);
    expect(await read(SCOPE_FILE)).not.toContain("setup-python");
  });
});

describe("the checks that the workflows run", () => {
  let summary: string;
  let code: string;

  /** Leaves the repository as actions/checkout does: the pull request is checked out, without a branch. */
  beforeEach(async () => {
    summary = path.join(folder, "summary.md");
    await write("a.js", "1\n");
    // Fails when it sees the approval lines, which it must not.
    await write("verify.js", "process.exit(process.env.AGENTSHIELD_APPROVALS ? 1 : 0);\n");
    git("add", "-A");
    git("commit", "-qm", "first");
    git("init", "-q", "--bare", "-b", "main", path.join(folder, "remote.git"));
    git("remote", "add", "origin", path.join(folder, "remote.git"));
    git("push", "-q", "origin", "main");
    const { output } = await cli("start", "feature/a", "--no-try", "--scope", "Change a", "--files", "a.js", "--preserve", "still works",
      "--accept", "node verify.js", "--behavior-command", "1: 1", "--allow-untested", "a.js: checked by hand");
    code = /Approval code: (\S+)/.exec(output)![1];
    await write("a.js", "2\n");
    await cli("finish", "--yes", "--claim", "1: It works");
    git("switch", "-q", "--detach");
  });

  async function check(name: string, approvals: string | undefined) {
    const event = path.join(folder, "event.json");
    await fs.writeFile(event, JSON.stringify({ pull_request: { head: { ref: "feature/a" }, base: { ref: "other" } }, repository: { default_branch: "main" } }));
    vi.stubEnv("GITHUB_EVENT_PATH", event);
    vi.stubEnv("GITHUB_STEP_SUMMARY", summary);
    vi.stubEnv("AGENTSHIELD_APPROVALS", approvals);
    return cli("github", name);
  }

  it("pass for work that keeps to its task", async () => {
    const lines = `feature/other 7KQ2-9XWM-4T8C-P13N\r\nfeature/a ${code}\r\n`;
    expect((await check("scope", lines)).exitCode).toBe(0);
    const report = await check("report", lines);
    expect(report.output).toContain("Verdict: ACCEPTED");
    expect(report.exitCode).toBe(0);
    expect(await fs.readFile(summary, "utf8")).toContain("Verdict: ACCEPTED");
    const premerge = await check("premerge", lines);
    expect(premerge.output).toContain("No other open branch has an approval line");
    expect(premerge.exitCode).toBe(0);
  });

  it("fail for a file outside the task", async () => {
    await write("b.js", "1\n");
    git("add", "-A");
    git("commit", "-qm", "more");
    const scope = await check("scope", `feature/a ${code}`);
    expect(scope.exitCode).toBe(2);
    expect(scope.output).toContain("b.js");
    const report = await check("report", `feature/a ${code}`);
    expect(report.exitCode).toBe(1);
    expect(report.output).toContain("Verdict: REJECTED");
  });

  it("fail for a branch without a line, and say what is wrong with the variable", async () => {
    for (const [name, lines] of [["scope", undefined], ["report", ""], ["premerge", ""]] as const) {
      const { output, exitCode } = await check(name, lines);
      expect(exitCode).toBe(1);
      expect(output).toContain("::error::No approval code for branch feature/a. Put the line \"feature/a <code>\"");
    }
    expect((await check("scope", `other line\n${code}`)).output).toContain("has only a code");
    expect((await check("scope", "nonsense")).output).not.toContain("has only a code");
  });

  it("only warn when another branch leaves something open, and fail when two break each other", async () => {
    git("switch", "-q", "-c", "feature/b", "origin/main");
    await write("b.js", "1\n");
    git("add", "-A");
    git("commit", "-qm", "b");
    git("push", "-q", "origin", "feature/b");
    git("switch", "-q", "--detach", "feature/a");
    // This code belongs to no task on that branch.
    const lines = `feature/a ${code}\nfeature/b 7KQ2-9XWM-4T8C-P13N`;
    const open = await check("premerge", lines);
    expect(open.output).toContain("::warning::");
    expect(open.exitCode).toBe(0);

    git("switch", "-q", "feature/b");
    await write("a.js", "3\n");
    git("commit", "-qam", "conflict");
    git("push", "-q", "origin", "feature/b");
    git("switch", "-q", "--detach", "feature/a");
    summary = "";
    const conflict = await check("premerge", lines);
    expect(conflict.output).toContain("CONFLICT");
    expect(conflict.exitCode).toBe(2);
  });

  it("explain themselves outside a pull request", async () => {
    const { output, exitCode } = await cli("github", "scope");
    expect(exitCode).toBe(1);
    expect(output).toContain("runs in the workflows on GitHub");
  });
});
