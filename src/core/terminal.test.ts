import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync, read, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import tty from "node:tty";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAcceptanceCommands, runWithin } from "./claims";
import { terminalAt } from "./terminal";

// These tests start other programs, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const readSome = promisify(read);

/** Takes the place of the terminal: a file, or a pipe that nobody reads. */
const terminal = vi.hoisted(() => ({ fd: undefined as number | undefined }));
vi.mock("./terminal", async (original) => ({ ...await original<typeof import("./terminal")>(), terminalAt: vi.fn(() => terminal.fd) }));

let root: string;
const file = (name: string) => path.join(root, name);
const shown = () => readFileSync(file("terminal"), "utf8");

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "agentshield-terminal-"));
  terminal.fd = openSync(file("terminal"), "w");
});
afterEach(async () => {
  if (terminal.fd !== undefined) closeSync(terminal.fd);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it("knows which streams end in a terminal", async () => {
  const { terminalAt: real } = await vi.importActual<typeof import("./terminal")>("./terminal");
  const isatty = vi.spyOn(tty, "isatty").mockImplementation((fd) => fd === 2);
  expect([real(1), real(2)]).toEqual([undefined, 2]);
  isatty.mockRestore();
});

it("shows everything a command prints, and keeps its exit code", async () => {
  await writeFile(file("print.js"), "console.log('✓ şey '.repeat(50000) + 'end'); console.error('problem'); process.exitCode = 3;");
  const [evidence] = await runAcceptanceCommands(root, ["node print.js"]);
  expect(evidence.exitCode).toBe(3);
  // The two streams arrive on their own, so only the order within each one is certain.
  expect(shown().includes("problem\n")).toBe(true);
  expect(shown().replace("problem\n", "") === `${"✓ şey ".repeat(50000)}end\n`).toBe(true);
  expect(vi.mocked(terminalAt).mock.calls).toEqual([[1], [2]]);
  vi.mocked(terminalAt).mockClear();
  await runAcceptanceCommands(root, ["node print.js"], "stderr");
  expect(vi.mocked(terminalAt).mock.calls).toEqual([[2], [2]]);
});

it.skipIf(process.platform === "win32")("lets a command end while the terminal takes nothing", async () => {
  closeSync(terminal.fd!);
  execFileSync("mkfifo", [file("pipe")]);
  terminal.fd = openSync(file("pipe"), constants.O_RDWR);
  // More than any pipe holds, written the way that waits for the reader.
  await writeFile(file("print.js"), "const fs = require('fs'); for (let i = 0; i < 40; i += 1) fs.writeSync(1, 'x'.repeat(50000)); fs.writeFileSync('ended', '');");
  let ended = false;
  const running = runAcceptanceCommands(root, ["node print.js"]).then((evidence) => { ended = true; return evidence; });
  await vi.waitFor(() => expect(existsSync(file("ended"))).toBe(true), { timeout: 300_000 });
  expect(ended).toBe(false);
  // Reading must not hold up this process: it still has to pass on the last part of the output.
  for (let received = 0; received < 2_000_000;) received += (await readSome(terminal.fd, Buffer.alloc(65536))).bytesRead;
  expect((await running)[0].exitCode).toBe(0);
});

it("does not wait for a program that the command leaves running", async () => {
  await writeFile(file("leave.js"), `
    const child = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 900000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
    child.unref();
    require("fs").writeFileSync("pid", String(child.pid));
    console.log("left");
  `);
  expect((await runAcceptanceCommands(root, ["node leave.js"]))[0].exitCode).toBe(0);
  const pid = Number(readFileSync(file("pid"), "utf8"));
  expect(() => process.kill(pid, 0)).not.toThrow();
  process.kill(pid);
  expect(shown()).toContain("left");
});

it("still stops a command whose time is up, and says when one cannot start", async () => {
  expect(await runWithin(root, "node -e \"setTimeout(() => {}, 900000)\"", process.env, 1_500, "inherit")).toBeNull();
  expect((await runAcceptanceCommands(file("missing"), ["exit 0"]))[0].exitCode).toBeNull();
});

it("keeps the result when the terminal is gone", async () => {
  const gone = terminal.fd!;
  closeSync(gone);
  terminal.fd = 987_654;
  expect((await runAcceptanceCommands(root, ["echo hello"]))[0].exitCode).toBe(0);
  terminal.fd = undefined;
});

it("gives a command the same output as before when there is no terminal", async () => {
  closeSync(terminal.fd!);
  terminal.fd = undefined;
  await writeFile(file("tty.js"), "require('fs').writeFileSync('ran', '');");
  expect((await runAcceptanceCommands(root, ["node tty.js"]))[0].exitCode).toBe(0);
  expect(existsSync(file("ran"))).toBe(true);
});
