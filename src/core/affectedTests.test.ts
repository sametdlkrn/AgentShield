import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { userGit } from "../git/workingTree";
import { findAffectedTests } from "./affectedTests";
import { narrowCommand } from "./testCommands";

// These tests start other programs, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
async function write(files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-affected-"));
  await userGit(root)(["init", "--quiet"]);
});
afterEach(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("findAffectedTests", () => {
  it("follows imports through other files, and starts with changed tests and small ones", async () => {
    await write({
      "src/price.ts": "export const price = 1;",
      "src/shop/index.ts": "export { price } from \"../price.js\";",
      "src/app.ts": "const shop = require('./shop');\nimport './other';",
      "src/other.ts": "",
      "src/a.test.ts": "await import(\"./app\");",
      "src/b.test.ts": "import { price } from \"@/price\";",
      "src/new.test.ts": "import \"./app\";",
      "src/far.test.ts": "import \"./other\";"
    });
    expect(await findAffectedTests(root, ["src/price.ts", "src/new.test.ts"])).toEqual({
      tests: ["src/new.test.ts", "src/b.test.ts", "src/a.test.ts"], unused: [], others: 1
    });
  });

  it("follows Python imports and the conftest.py that pytest loads", async () => {
    await write({
      "shop/__init__.py": "", "shop/price.py": "X = 1\n", "shop/cart.py": "from . import price\n", "shop/tax.py": "from .price import X\n",
      "tests/conftest.py": "import shop.tax\n", "tests/test_cart.py": "from shop import (\n    cart,\n)\n", "other/test_none.py": "import os\n"
    });
    expect((await findAffectedTests(root, ["shop/cart.py"])).tests).toEqual(["tests/test_cart.py"]);
    expect(await findAffectedTests(root, ["shop/tax.py"])).toMatchObject({ tests: ["tests/test_cart.py"], others: 1 });
  });

  it("follows a file that is imported with its full name", async () => {
    await write({ "data/rates.json": "{}", "a.test.js": "require(\"./data/rates.json\");" });
    expect((await findAffectedTests(root, ["data/rates.json"])).tests).toEqual(["a.test.js"]);
  });

  it("names changed code that no test uses, but not texts, tests or deleted files", async () => {
    await write({ "src/lonely.go": "package a", "notes.md": "", "tests/helper.js": "", "a.test.js": "" });
    expect(await findAffectedTests(root, ["src/lonely.go", "notes.md", "tests/helper.js", "gone.js"])).toEqual({
      tests: [], unused: ["src/lonely.go"], others: 1
    });
  });
});

describe("narrowCommand", () => {
  beforeEach(() => write({
    "package.json": JSON.stringify({ scripts: { test: "tsc && vitest run", node: "node --test", piped: "vitest run | tee log", folder: "vitest run src", build: "tsc" } }),
    "src/a.ts": ""
  }));

  it.each([
    ["npm test", "npm test -- --passWithNoTests a.test.js"],
    ["npm test -- --bail 1", "npm test -- --bail 1 --passWithNoTests a.test.js"],
    ["pnpm test", "pnpm test --passWithNoTests a.test.js"],
    ["npm run node", "npm run node -- a.test.js"],
    ["npx jest", "npx jest --passWithNoTests a.test.js"]
  ])("adds the file to %s", async (command, expected) => {
    expect((await narrowCommand(root, command))?.forFiles(["a.test.js"])).toBe(expected);
  });

  it.each(["npm run build", "npm run piped", "npm run folder", "npm test > log", "npx vitest run a.test.js", "npx vitest run src", "npm test -- src", "npx vitest run; echo", "go test ./...", "npx playwright test"])(
    "leaves %s as it is", async (command) => expect(await narrowCommand(root, command)).toBeUndefined()
  );

  it("takes only files of its language, with names that mean nothing to a shell", async () => {
    const script = (await narrowCommand(root, "npm test"))!;
    expect(["src/a.test.ts", "a.py", "$(rm).test.js", "a b.test.js", "-x.test.js", "a&b.test.js", "[id].test.ts"].filter(script.takes)).toEqual(["src/a.test.ts"]);
    const python = (await narrowCommand(root, "python -m pytest -q"))!;
    expect(["test_a.py", "a.test.js"].filter(python.takes)).toEqual(["test_a.py"]);
    expect(python.forFiles(["test_a.py"])).toBe("python -m pytest -q test_a.py");
  });
});
