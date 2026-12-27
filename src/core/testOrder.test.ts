import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { userGit } from "../git/workingTree";
import { findAffectedTests } from "./affectedTests";
import { RelatedTests } from "./relatedTests";
import { SlowTests } from "./slowTests";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root: string;
async function write(files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
}
async function commit(): Promise<string> {
  const git = userGit(root);
  await git(["add", "-A"]);
  await git(["commit", "--quiet", "-m", "state"]);
  return (await git(["rev-parse", "HEAD"])).trim();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-order-"));
  await userGit(root)(["init", "--quiet"]);
});
afterEach(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("the order of affected tests", () => {
  const project = {
    "shop/__init__.py": "from .core import *\n",
    "shop/core.py": "def parse_price(text):\n    return int(text)\n\ndef show_total(value):\n    return str(value)\n",
    "tests/test_a.py": "import shop\nshop.other()\n",
    "tests/test_money.py": "import shop\nimport shop.core\nshop.parse_price('1')\n",
    "tests/test_total.py": "import shop\nshop.show_total(1)\n"
  };

  it("starts with the test that uses the changed function, also when the change is committed", async () => {
    await write(project);
    const base = await commit();
    await write({ "shop/core.py": project["shop/core.py"].replace("int(text)", "float(text)") });
    expect((await findAffectedTests(root, ["shop/core.py"], base)).tests[0]).toBe("tests/test_money.py");
    await write({ "shop/core.py": project["shop/core.py"].replace("str(value)", "repr(value)") });
    await commit();
    const { tests } = await findAffectedTests(root, ["shop/core.py"], base);
    expect(tests[0]).toBe("tests/test_total.py");
    // The order changes, but no test is left out.
    expect([...tests].sort()).toEqual(["tests/test_a.py", "tests/test_money.py", "tests/test_total.py"]);
  });

  it("starts with the test that has the name of the changed file, also for a new file and without a commit", async () => {
    await write({ "src/price.ts": "export const x = 1;", "src/all.test.ts": "import './price';", "src/price.test.ts": "import './price'; import './big';", "src/big.ts": "" });
    expect((await findAffectedTests(root, ["src/price.ts"])).tests).toEqual(["src/price.test.ts", "src/all.test.ts"]);
  });

  it("takes the folder's name for an index file, and counts a name that is only similar for less", async () => {
    await write({
      "src/basket/index.ts": "export const x = 1;", "src/all.test.ts": "import './basket';", "src/basket-view.test.ts": "import './basket'; import './big';",
      "src/basket.test.ts": "import './basket'; import './big'; import './other';", "src/big.ts": "", "src/other.ts": ""
    });
    expect((await findAffectedTests(root, ["src/basket/index.ts"])).tests).toEqual(["src/basket.test.ts", "src/basket-view.test.ts", "src/all.test.ts"]);
  });

  it("keeps changed tests in any language, also empty ones", async () => {
    await write({ "price_test.go": "package price", "empty.test.js": "", "price.go": "package price" });
    expect((await findAffectedTests(root, ["price.go", "price_test.go", "empty.test.js"])).tests).toEqual(["price_test.go", "empty.test.js"]);
  });

  it("gives the report the same order for a change that is committed", async () => {
    await write({
      "package.json": "{\"devDependencies\":{\"vitest\":\"1\"}}", "src/money.ts": "export const parse = 1;\nexport const total = 1;\n",
      "src/a.test.ts": "import { parse } from './money'; parse;", "src/b.test.ts": "import { total } from './money'; total;"
    });
    const base = await commit();
    await write({ "src/money.ts": "export const parse = 1;\nexport const total = 2;\n" });
    await commit();
    const related = await RelatedTests.create(root, ["src/money.ts"], base, new Map([["npx vitest run", 60_000]]));
    expect((await related.runFor("npx vitest run", "src/money.ts"))?.command).toMatch(/b\.test\.ts.*a\.test\.ts/);
  });

  it("finds the tests of another package in the same repository", async () => {
    await write({
      "packages/core/package.json": "{\"name\":\"@shop/the-core\"}", "packages/core/src/index.ts": "export * from './price';", "packages/core/src/price.ts": "",
      "packages/core/src/v2/index.ts": "import '../price';", "packages/broken/package.json": "{",
      "packages/app/a.test.ts": "import { price } from '@shop/the-core';", "packages/app/b.test.ts": "import '@shop/the-core/v2';", "packages/app/c.test.ts": "import '@shop/the-core/none';"
    });
    expect((await findAffectedTests(root, ["packages/core/src/price.ts"])).tests).toEqual(["packages/app/a.test.ts", "packages/app/b.test.ts"]);
  });
});

describe("SlowTests", () => {
  it("puts a test last only while it is known to need more time than there is", async () => {
    await (await SlowTests.read(root)).note(["a"], 30_000, true);
    const slow = await SlowTests.read(root);
    expect(slow.last(["a", "b"], 20_000)).toEqual(["b", "a"]);
    expect(slow.last(["a", "b"], 60_000)).toEqual(["a", "b"]);
    await slow.note(["a", "b"], 9_000, true);
    expect(slow.last(["a", "b"], 20_000)).toEqual(["b", "a"]);
    await slow.note(["a", "b"], 9_000, false);
    expect((await SlowTests.read(root)).last(["a", "b"], 5_000)).toEqual(["a", "b"]);
    expect(await userGit(root)(["status", "--porcelain"])).toBe("");
  });

  it("remembers a slow test that passed, and forgets it once it is fast", async () => {
    const slow = await SlowTests.read(root);
    await slow.note(["a"], 8_000, false);
    await slow.note(["b"], 4_000, false);
    expect(slow.last(["a", "b"], 3_000)).toEqual(["b", "a"]);
    await slow.note(["a"], 10_000, true);
    expect(slow.last(["a", "b"], 9_000)).toEqual(["b", "a"]);
    await slow.note(["a"], 1_000, false);
    expect(slow.last(["a", "b"], 900)).toEqual(["a", "b"]);
  });

  it("does not fail when it cannot write", async () => {
    await write({ ".git/agentshield": "a file, not a folder" });
    const slow = await SlowTests.read(root);
    await slow.note(["a"], 8_000, false);
    expect(slow.last(["a", "b"], 5_000)).toEqual(["b", "a"]);
  });

  it("goes on without a readable file", async () => {
    await write({ ".git/agentshield/slow-tests.json": "{\"a\":\"long\",\"b\":" });
    expect((await SlowTests.read(root)).last(["a", "b"], 1)).toEqual(["a", "b"]);
    await write({ ".git/agentshield/slow-tests.json": "{\"a\":\"long\",\"b\":7000}" });
    expect((await SlowTests.read(root)).last(["b", "a"], 6_000)).toEqual(["a", "b"]);
  });
});
