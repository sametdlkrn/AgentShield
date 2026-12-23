import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findTestChanges } from "./testChanges";
import { runsTestFiles } from "./testCommands";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-commands-"));
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run", check: "node verify.js", build: "tsc" } }));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe("runsTestFiles", () => {
  it.each([
    "python -m pytest -q", "py -3 -m unittest discover", ".venv\\Scripts\\pytest", "npx vitest run", "node --test", "node --test tests/a.test.mjs",
    "npm test", "npm run test", "npm t", "go test ./...", "node test/price.test.js", "python tests/test_a.py"
  ])("knows %s", async (command) => expect(await runsTestFiles(root, command)).toBe(true));

  it.each([
    "npm run build", "npm run check", "npm run missing", "node verify.js", "python scripts/test-data/make.py", "npx tsc --noEmit", "node src/latest.js", "go build ./..."
  ])("leaves %s to the user", async (command) => expect(await runsTestFiles(root, command)).toBe(false));
});

it("points at a new helper that the test runner loads by itself", () => {
  const added = (file: string) => findTestChanges([{ path: file, before: null, after: "" }]);
  expect(added("tests/conftest.py")).toMatchObject([{ certainty: "suspected" }]);
  expect(added("src/__mocks__/api.ts")).toMatchObject([{ certainty: "suspected" }]);
  expect(added("tests/helpers.py")).toEqual([]);
});
