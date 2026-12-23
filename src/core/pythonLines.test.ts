import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGitChanges } from "../git/gitClient";
import { runAcceptanceCommands } from "./claims";
import { AgentTask } from "./types";
import { findUntestedLines, UntestedLines, untestedRows } from "./untestedLines";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

/** A Python that can measure lines, or undefined. Set AGENTSHIELD_TEST_PYTHON to try another version. */
const python = [process.env.AGENTSHIELD_TEST_PYTHON, "python3", "python"].find((name) => {
  try {
    return name && execFileSync(name, ["-c", "import sys; print(sys.version_info >= (3, 11))"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "True";
  } catch {
    return false;
  }
});

let root: string;
let baseCommit: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8"
  }).trim();
}

async function write(file: string, content: string): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

async function find(command = `${python} -m unittest -q tests/test_app.py`): Promise<UntestedLines> {
  const task: AgentTask = {
    id: "TASK-1", agentName: "a", scope: "s", summary: "", status: "active", allowedFiles: ["src/**"], baseCommit,
    protectedBehaviors: [], contractDigest: null, acceptanceCommands: [command],
    evidence: await runAcceptanceCommands(root, [command], "ignore")
  };
  expect(task.evidence![0].exitCode).toBe(0);
  const changedPaths = (await getGitChanges(root, baseCommit)).changedFiles.map((file) => file.path);
  return findUntestedLines(root, task, { changedPaths, isUnchecked: () => false, run: true });
}

const test = (body: string) => `import unittest\nimport app\n\nclass Tests(unittest.TestCase):\n    def test_app(self):\n        ${body}\n`;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-python-lines-")));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await write(".gitignore", "__pycache__/\n");
  await write("app.py", "def price(n):\n    return n * 2\n");
  await write("tests/__init__.py", "");
  await write("tests/test_app.py", test("self.assertEqual(app.price(2), 4)"));
  git("add", "-A");
  git("commit", "-qm", "base");
  baseCommit = git("rev-parse", "HEAD");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe.skipIf(!python)("changed Python lines", () => {
  it("finds nothing when the tests run the change", async () => {
    await write("app.py", [
      "\"\"\"Prices.\"\"\"", "RATES = {", "    'a': 1,", "    'b': 2,", "}", "", "def price(n):", "    \"\"\"Doubles.\"\"\"", "    # a comment",
      "    total = 0", "    for rate in range(2):", "        total += n", "    return total", ""
    ].join("\n"));
    expect(await find()).toMatchObject({ measured: true, places: [], unmeasured: [], notes: [] });
    expect(git("status", "--porcelain")).toBe("M app.py");
  });

  it("lists statements, branches and parts of a line that did not run", async () => {
    await write("app.py", [
      "import sys",
      "def price(n):",
      "    if n > 100:",
      "        n = 100",
      "    if n > 1:",
      "        n = n + 0",
      "    big = 'large' if n > 50 else 'small'",
      "    text = str(n) if n else repr(n)",
      "    ok = n < 9 or len(text) > 3",
      "    if n is not None and ok:",
      "        n = n * 1",
      "    if n is None:",
      "        return 0",
      "    try:",
      "        value = n * 2",
      "    except ValueError:",
      "        value = 0",
      "    pick = [item for item in [1, 2] if item > 0]",
      "    key = lambda item: item + 1",
      "    for item in text[9:]:",
      "        print(item)",
      "    return value",
      "",
      "def idle(a, b):",
      "    return a",
      "",
      "class Shop:",
      "    size = 1",
      "    def close(self):",
      "        return self.size",
      ""
    ].join("\n"));
    expect(untestedRows(await find())).toEqual([
      ["app.py", "4", "n = 100"],
      ["app.py", "5 (part)", "\"n > 1\" was never false"],
      ["app.py", "7 (part)", "'large'"],
      ["app.py", "8 (part)", "repr(n)"],
      ["app.py", "9 (part)", "\"len(text) > 3\" was never reached"],
      ["app.py", "10 (part)", "\"n is not None and ok\" was never false"],
      ["app.py", "13", "return 0"],
      ["app.py", "16-17", "except ValueError:"],
      ["app.py", "18 (part)", "\"item > 0\" was never false"],
      ["app.py", "19 (part)", "item + 1"],
      ["app.py", "21", "print(item)"],
      ["app.py", "24-25", "def idle(a, b):"],
      ["app.py", "29-30", "def close(self):"]
    ]);
  });

  it("shows code that only runs outside a test", async () => {
    await write("app.py", "import sys\ndef price(n):\n    return n * 2 if 'unittest' in sys.modules else n * 3\n");
    expect(untestedRows(await find())).toEqual([["app.py", "3 (part)", "n * 3"]]);
  });

  it("sees code that runs in a thread or in another process", async () => {
    await write("app.py", "import threading\ndef work(out):\n    out.append(4)\ndef price(n):\n    out = []\n    thread = threading.Thread(target=work, args=(out,))\n    thread.start()\n    thread.join()\n    return out[0]\n");
    await write("tool.py", "value = 1\nprint(value)\n");
    await write("tests/test_app.py", `import subprocess, sys\n${test("self.assertEqual(app.price(2), 4); subprocess.run([sys.executable, 'tool.py'], check=True)")}`);
    expect((await find()).places).toEqual([]);
  });

  it("says why it could not measure", async () => {
    await write("app.py", "def price(n):\n    return n + n\n");
    expect((await find(`${python} -E -m unittest -q tests/test_app.py`)).unmeasured).toEqual([{ file: "app.py", reason: "AgentShield could not see any Python test run" }]);
  });
});
