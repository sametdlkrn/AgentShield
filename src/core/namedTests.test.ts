import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findMissingTests } from "./namedTests";

// These tests start other programs, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-named-"));
  await fs.mkdir(path.join(root, "app", "src"), { recursive: true });
  await fs.writeFile(path.join(root, "app", "src", "a.test.ts"), "");
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run", check: "node verify.js" } }));
});
afterEach(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("findMissingTests", () => {
  it.each([
    ["npx vitest run src/new.test.ts app/src/a.test.ts", "src/new.test.ts"],
    ["npx vitest run .\\src\\new.test.ts", "src/new.test.ts"],
    ["npm test -- \"src/new.test.ts\"", "src/new.test.ts"],
    ["npx jest new.test.ts", "new.test.ts"]
  ])("finds the missing file in %s", async (command, file) =>
    expect(await findMissingTests(root, [command, "npm test"])).toEqual([{ command, file }]));

  it.each([
    "npm test", "npx vitest run app/src/a.test.ts", "cd app && npx vitest run src/a.test.ts", "npx vitest run src/**/new.test.ts",
    "npx vitest run --exclude src/new.test.ts", "npx vitest run --exclude=src/new.test.ts", "npm run check -- src/new.test.ts",
    // These runners fail by themselves when a file is missing.
    "node --test src/new.test.ts", "python -m pytest tests/test_new.py"
  ])("has nothing to say about %s", async (command) => expect(await findMissingTests(root, [command])).toEqual([]));

  it("accepts a part of a path, as the runners do", async () => {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q"], { cwd: root });
    expect(await findMissingTests(root, ["npx vitest run a.test.ts"])).toEqual([]);
  });
});
