import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { runAdvancedAnalyzer } from "./advancedAnalyzer";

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
