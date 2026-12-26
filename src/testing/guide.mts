import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import "./git.mts";

let folder: string;
export let root: string;
/** Vitest loads this file again for the stand-in below, and both copies need the same lists. */
const shared = globalThis as unknown as { guideAnswers?: string[]; guideAsked?: string[] };
const answers = shared.guideAnswers ??= [];
/** The questions of the last run. */
export const asked = shared.guideAsked ??= [];

/** Stands in for node:readline/promises. */
export const reader = {
  default: {
    createInterface: () => ({
      question: async (text: string) => {
        asked.push(text);
        // Without this, a question that repeats would never end.
        expect(answers.length, `Answers left for: ${text}`).toBeGreaterThan(0);
        return answers.shift()!;
      },
      close: () => undefined
    })
  }
};

export const testOf = (check: string) => `require("node:test")("price", () => require("node:assert").equal(${check}));\n`;
export const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), content);
}

function terminal(value: boolean): void {
  for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value, configurable: true });
}

export async function cli(...args: string[]): Promise<{ output: string; exitCode: number }> {
  const lines: string[] = [];
  const capture = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const spies = [vi.spyOn(console, "log").mockImplementation(capture), vi.spyOn(console, "error").mockImplementation(capture),
    vi.spyOn(process.stdout, "write").mockImplementation((text) => { lines.push(String(text)); return true; }),
    vi.spyOn(process.stderr, "write").mockImplementation(() => true)];
  const [argv, code] = [process.argv, process.exitCode];
  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", root, ...args];
    vi.resetModules();
    await (await import("../cli/index")).finished;
    return { output: lines.join("\n").replace(/\u001b\[\d+m/g, ""), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = argv;
    process.exitCode = code;
    spies.forEach((spy) => spy.mockRestore());
  }
}

/** Runs "agentshield" alone and answers its questions. Every answer must be used. */
export async function guide(...given: string[]): Promise<{ output: string; exitCode: number }> {
  terminal(true);
  answers.splice(0, answers.length, ...given);
  asked.length = 0;
  const result = await cli();
  expect(answers).toEqual([]);
  return result;
}

export function addRemote(): void {
  git("init", "-q", "--bare", path.join(folder, "remote.git"));
  git("remote", "add", "origin", path.join(folder, "remote.git"));
  git("push", "-q", "origin", "main");
}

export async function createProject(): Promise<void> {
  terminal(false);
  // scripts/shield sets its own name, also while it runs these tests.
  vi.stubEnv("AGENTSHIELD_COMMAND", "");
  answers.length = 0;
  asked.length = 0;
  folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-guide-")));
  root = path.join(folder, "project");
  await fs.mkdir(root);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  await write("package.json", JSON.stringify({ scripts: { build: "node -e 1", test: "node --test" } }));
  await write("src/price.js", "exports.total = (a, b) => a + b;\n");
  await write("test/price.test.js", testOf("require('../src/price').total(1, 2), 3"));
  git("add", "-A");
  git("commit", "-qm", "first");
}

export async function removeProject(): Promise<void> {
  vi.unstubAllEnvs();
  terminal(false);
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
