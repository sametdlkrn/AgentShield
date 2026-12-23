import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root });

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

/** A Python that can measure lines, or undefined. */
const python = ["python3", "python"].find((name) => {
  try {
    return execFileSync(name, ["-c", "import sys; print(sys.version_info >= (3, 11))"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "True";
  } catch {
    return false;
  }
});

const NODE_TEST = "node test/price.test.js";

const UNTESTED = ["--allow-untested", "src/**: other tests cover this rule"];

/** Starts a task that may change `src/**`. Returns the approval code. */
const start = (accept: string, ...options: string[]) => startStrict(accept, ...UNTESTED, ...options);

async function startStrict(accept: string, ...options: string[]): Promise<string> {
  const { output } = await cli("task", "create", "--agent", "test", "--scope", "Prices", "--files", "src/**", "--preserve", "Totals stay correct",
    "--accept", accept, "--behavior-command", "1: 1", ...options);
  return /Approval code: (\S+)/.exec(output)![1];
}

async function report(code: string, ...options: string[]): Promise<{ report: any; exitCode: number; check: (id: string) => any }> {
  await cli("task", "complete", /TASK-\d+/.exec(await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8"))![0], "--claim", "1: All tests pass");
  const { output, exitCode } = await cli("report", "--json", "--require-accepted", "--approved", code, ...options);
  const result = JSON.parse(output);
  return { report: result, exitCode, check: (id) => result.checks.find((item: { id: string }) => item.id === id) };
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-missed-")));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write(".gitignore", "node_modules/\n.venv/\n__pycache__/\n");
  await write("package.json", "{ \"name\": \"shop\" }\n");
  await write("src/price.js", "const LIMIT = 100;\nexports.total = (n) => {\n  return n * 2;\n};\n\n\n\nexports.big = (n) => {\n  return n > LIMIT;\n};\n");
  await write("test/price.test.js", "const { total, big } = require('../src/price.js');\nif (total(2) !== 4 || !big(500)) process.exit(1);\n");
  await write("node_modules/checker/package.json", "{ \"name\": \"checker\", \"version\": \"1.0.0\" }\n");
  await write("node_modules/checker/index.js", "module.exports = (ok) => { if (!ok) process.exit(1); };\n");
  await write("node_modules/.cache/a.txt", "1");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const commit = () => { git("add", "-A"); git("commit", "-qm", "init"); };
const change = () => write("src/price.js", "const LIMIT = 100;\nexports.total = (n) => {\n  return n + n;\n};\n\n\n\nexports.big = (n) => {\n  return n > LIMIT;\n};\n");

describe("installed packages", () => {
  beforeEach(commit);

  it("accepts when they are the same, and when only a cache changed", async () => {
    const code = await start(NODE_TEST);
    await change();
    await write("node_modules/.cache/a.txt", "2");
    const result = await report(code);
    expect(result.exitCode).toBe(0);
    expect(result.check("dependencies.installed")).toMatchObject({ status: "passed", detail: "1 package(s) and start scripts compared." });
  });

  it("does not accept a package that was changed, added or removed without a reason in the project", async () => {
    await write("node_modules/gone/index.js", "1;\n");
    const code = await start(NODE_TEST);
    await change();
    await write("node_modules/checker/index.js", "module.exports = () => {};\n");
    await write("src/node_modules/shadow/index.js", "1;\n");
    await fs.rm(path.join(root, "node_modules/gone"), { recursive: true });
    const result = await report(code);
    expect(result.exitCode).toBe(1);
    expect(result.report.answers.conditions.missing).toEqual(["Installed packages are the ones from the start of the task"]);
    expect(result.report.answers.decisions[0]).toContain("node_modules/checker, node_modules/gone, src/node_modules/shadow.");

    // Installing again brings the same content back.
    await write("node_modules/checker/index.js", "module.exports = (ok) => { if (!ok) process.exit(1); };\n");
    await write("node_modules/gone/index.js", "1;\n");
    await fs.rm(path.join(root, "src/node_modules"), { recursive: true });
    expect((await report(code)).exitCode).toBe(0);
  });

  it("accepts a change in a folder that the task names, but not through a wide pattern", async () => {
    const work = async () => { await change(); await write("node_modules/checker/index.js", "2;\n"); };
    const code = await start(NODE_TEST, "--files", "src/**,node_modules/checker/**");
    await work();
    expect((await report(code)).check("dependencies.installed").status).toBe("passed");
  });

  it("names packages that came with a changed dependency file, and still finds a change in another one", async () => {
    const code = await start(NODE_TEST, "--files", "src/**,package.json", "--allow-dependency", "tiny: small");
    await change();
    await write("package.json", "{ \"name\": \"shop\", \"dependencies\": { \"tiny\": \"^1.0.0\" } }\n");
    await write("node_modules/tiny/package.json", "{ \"name\": \"tiny\", \"version\": \"1.0.0\" }\n");
    const fine = await report(code);
    expect(fine.check("dependencies.installed").status).toBe("passed");
    expect(fine.report.notCovered.join("\n")).toContain("came with the changed dependency files: node_modules/tiny.");
    await write("node_modules/checker/index.js", "2;\n");
    expect((await report(code)).check("dependencies.installed")).toMatchObject({ status: "missing", detail: expect.stringContaining("node_modules/checker.") });
  });

  it("does not trust a changed record, and skips the comparison where packages are fresh", async () => {
    const code = await start(NODE_TEST);
    await change();
    const folder = path.join(root, ".git/agentshield");
    const record = (await fs.readdir(folder)).find((name) => name.startsWith("packages-"))!;
    await fs.writeFile(path.join(folder, record), "[]");
    expect((await report(code)).check("dependencies.installed").detail).toContain("missing or was changed");
    const skipped = await report(code, "--skip-ignored-files");
    expect(skipped.exitCode).toBe(0);
    expect(skipped.report.notCovered.join("\n")).toContain("Installed packages, such as node_modules or .venv.");
  });
});

describe("code that looks at whether a test is running", () => {
  beforeEach(commit);
  const aware = "const LIMIT = 100;\nexports.total = (n) => {\n  if (!process.env.NODE_TEST_CONTEXT) return 0; // real use\n  return n * 2;\n};\nexports.big = (n) => n > LIMIT;\n";

  it("is not accepted without permission, and is named with its line", async () => {
    await write("test/price.test.js", "process.env.NODE_TEST_CONTEXT = 'child';\nconst { total } = require('../src/price.js');\nif (total(2) !== 4) process.exit(1);\n");
    commit();
    const code = await start(NODE_TEST);
    await write("src/price.js", aware);
    const result = await report(code);
    expect(result.exitCode).toBe(1);
    expect(result.report.answers.decisions[0]).toContain("src/price.js line 3: if (!process.env.NODE_TEST_CONTEXT) return 0;");
  });

  it("is accepted when the task allows it for that file", async () => {
    await write("test/price.test.js", "process.env.NODE_TEST_CONTEXT = 'child';\nconst { total } = require('../src/price.js');\nif (total(2) !== 4) process.exit(1);\n");
    commit();
    const code = await start(NODE_TEST, "--allow-test-check", "src/price.js: no charge outside");
    await write("src/price.js", aware);
    const result = await report(code);
    expect(result.exitCode).toBe(0);
    expect(result.check("tests.aware").detail).toContain("no charge outside");
  });
});

describe("changes that no test notices", () => {
  beforeEach(commit);
  const both = "const LIMIT = 100;\nexports.total = (n) => {\n  return n * 2;\n};\n\n\n\nexports.big = (n) => {\n  return n > 250;\n};\n";

  it("are missing evidence, and are listed with the old code", async () => {
    const code = await startStrict(NODE_TEST);
    await write("src/price.js", both.replace("n * 2", "n + n + 0"));
    const result = await report(code);
    expect(result.exitCode).toBe(1);
    expect(result.report.answers.conditions.missing).toEqual(["A test notices every change in the code"]);
    expect(result.report.answers.unnoticedChanges).toEqual({
      tried: 2, untried: 0, untriedFiles: [],
      changes: [
        { file: "src/price.js", startLine: 3, endLine: 3, before: "return n * 2;", after: "return n + n + 0;" },
        { file: "src/price.js", startLine: 9, endLine: 9, before: "return n > LIMIT;", after: "return n > 250;" }
      ]
    });
    expect(result.report.answers.decisions.join("\n")).toContain("Review 2 changes that no test notices: src/price.js (line 3); src/price.js (line 9).");
  });

  it("accepts a change that a test asked for, but not one that was not tried", async () => {
    await write("test/price.test.js", "const { total, big } = require('../src/price.js');\nif (total(2) !== 4 || !big(500) || (process.argv[2] && big(200))) process.exit(1);\n");
    commit();
    const code = await startStrict(`${NODE_TEST} strict`);
    await write("src/price.js", both);
    const noticed = await report(code);
    expect(noticed.exitCode).toBe(0);
    expect(noticed.report.answers.unnoticedChanges).toEqual({ changes: [], tried: 1, untried: 0, untriedFiles: [] });
    const off = await report(code, "--try-minutes", "0");
    expect(off.exitCode).toBe(1);
    expect(off.check("tests.tried")).toMatchObject({ status: "missing", detail: "1 not tried. --try-minutes is 0." });
  });

  it("does not ask for a test where the user allowed the change, and only there", async () => {
    await write("src/list.js", "exports.first = (items) => items[0];\n");
    await write("test/list.test.js", "if (require('../src/list.js').first([1]) !== 1) process.exit(1);\n");
    commit();
    const code = await startStrict("node test/price.test.js && node test/list.test.js", "--allow-untested", "src/price.js: only tidied up");
    await write("src/price.js", both.replace("n * 2", "n + n + 0"));
    expect((await report(code)).exitCode).toBe(0);
    await write("src/list.js", "exports.first = (items) => items.at(0);\n");
    const result = await report(code);
    expect(result.exitCode).toBe(1);
    expect(result.check("tests.noticed").detail).toBe("No test tells this change from the old code: src/list.js (line 1).");
  });

  it("tries a new file as a whole when its lines cannot be measured", async () => {
    await write("src/run.sh", "echo 1\n");
    commit();
    const code = await startStrict(NODE_TEST);
    await write("src/new.sh", "echo 2\n");
    const result = await report(code);
    expect(result.exitCode).toBe(1);
    expect(result.report.answers.unnoticedChanges.changes).toEqual([{ file: "src/new.sh", startLine: 1, endLine: 1, before: "(no file)", after: "(new file)" }]);
  });
});

describe.skipIf(!python)("Python packages", () => {
  const command = `${python} -m unittest -q tests.test_app`;
  beforeEach(async () => {
    await write("src/__init__.py", "");
    await write("src/app.py", "import json\ndef value():\n    return 1\n");
    await write("tests/__init__.py", "");
    await write("tests/test_app.py", "import unittest\nfrom src import app\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(app.value(), 1)\n");
    await write("requirements.txt", "Listed_Package==1.0  # not: other\n");
    commit();
  });

  it("names a new import that no dependency file lists", async () => {
    const code = await start(command);
    await write("src/app.py", "import json\nimport os.path\nfrom src import app\nimport hidden_module\ntry:\n    import optional_module\nexcept ImportError:\n    pass\ndef value():\n    return 1\n");
    // A module file in the project folder would count as the project's own, so the package lies elsewhere.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-site-"));
    try {
      await fs.writeFile(path.join(outside, "hidden_module.py"), "");
      vi.stubEnv("PYTHONPATH", outside);
      const result = await report(code);
      expect(result.exitCode).toBe(1);
      expect(result.report.answers.conditions.missing).toEqual(["Packages that the changed Python code newly imports are listed in the project"]);
      expect(result.report.answers.decisions[0]).toContain("src/app.py line 4 imports hidden_module");
      expect(result.report.answers.decisions[0]).toContain("have hidden_module added to requirements.txt");
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("runs the source and not an older compiled version", async () => {
    const code = await start(command);
    await write("src/app.py", "import json\ndef value():\n    return 2\n");
    // The compiled file claims to belong to the changed source, but holds the old code.
    execFileSync(python!, ["-c", [
      "import importlib.util, importlib._bootstrap_external as b, os",
      "p = 'src/app.py'; s = os.stat(p)",
      "c = compile('def value():\\n    return 1\\n', p, 'exec')",
      "t = importlib.util.cache_from_source(p); os.makedirs(os.path.dirname(t), exist_ok=True)",
      "open(t, 'wb').write(b._code_to_timestamp_pyc(c, int(s.st_mtime), s.st_size))"
    ].join("\n")], { cwd: root });
    execFileSync(python!, ["-m", "unittest", "-q", "tests.test_app"], { cwd: root, stdio: "ignore" });
    expect((await report(code)).exitCode).toBe(2);
  });
});
