import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { runAdvancedAnalyzer } from "./advancedAnalyzer";

// These tests start other programs, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const hasPython = (() => {
  try {
    execFileSync("python", ["-c", ""], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

it.skipIf(!hasPython)("hands the changed files to the Python analyzer", async () => {
  const file = { path: "src/auth/login.ts", status: "M", additions: 1, deletions: 0, isDeleted: false };
  const result = await runAdvancedAnalyzer({ diffText: "", changedFiles: [file] });
  expect(result.score).toBe(75);
  expect(result.reasons).toContain("Auth or payment code changed");
});
