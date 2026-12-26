import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findTestChanges } from "./testChanges";
import { narrowCommand, onlyRunsVitestOrJest, runsTestFiles } from "./testCommands";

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

describe("onlyRunsVitestOrJest", () => {
  it.each([
    "npx vitest run", "npx vitest run --bail 1", "npx jest --ci --bail=1", "npm test", "npm test -- --bail 1", "npx vitest run --project unit --coverage",
    "node node_modules/vitest/vitest.mjs run", "npx jest --bail --runInBand", "npx jest --bail"
  ])("knows that names only shorten %s", async (command) => expect(await onlyRunsVitestOrJest(root, command)).toBe(true));

  it.each([
    "npx vitest run router", "npx vitest related src/a.ts", "npx jest --testPathPattern=unit", "npx jest --bail unit", "npx vitest run --changed", "npm test -- router",
    "npm run build", "npm run missing", "npx mocha", "node --test", "pytest -q", "npx vitest run && npm run lint", "npm test --workspaces"
  ])("is not sure about %s", async (command) => expect(await onlyRunsVitestOrJest(root, command)).toBe(false));
});

it("does not take the script of \"npm test\" for the folder \"test\"", async () => {
  await fs.mkdir(path.join(root, "test"));
  expect((await narrowCommand(root, "npm test"))?.forFiles(["test/a.test.js"])).toBe("npm test -- --passWithNoTests test/a.test.js");
  expect(await narrowCommand(root, "npm test -- test")).toBeUndefined();
  expect(await narrowCommand(root, "npx vitest run test")).toBeUndefined();
});
