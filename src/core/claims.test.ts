import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateClaims, isAccepted, parseClaims, parseEvidence, renderClaims, renderEvidence, runAcceptanceCommands, runWithin } from "./claims";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

describe("claims", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agentshield-claims-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("verifies a claim whose acceptance command passes", async () => {
    const evidence = await runAcceptanceCommands(root, ["exit 0"]);
    expect(evaluateClaims(["1: Tests pass"], evidence)).toEqual([
      { text: "Tests pass", status: "verified", command: "exit 0" }
    ]);
    expect(isAccepted(evidence)).toBe(true);
  });

  it("refutes a claim whose acceptance command fails", async () => {
    const evidence = await runAcceptanceCommands(root, ["exit 0", "exit 3"]);
    expect(evidence[1].exitCode).toBe(3);
    expect(evaluateClaims(["2: Build passes"], evidence)[0].status).toBe("refuted");
    expect(isAccepted(evidence)).toBe(false);
  });

  it("leaves claims without evidence unproven", async () => {
    const evidence = await runAcceptanceCommands(root, ["exit 0"]);
    expect(evaluateClaims(["Docs are updated", " ", "7: Lint passes", "0: Lint passes"], evidence)).toEqual([
      { text: "Docs are updated", status: "unproven" },
      { text: "7: Lint passes", status: "unproven" },
      { text: "0: Lint passes", status: "unproven" }
    ]);
  });

  it("does not treat a command that could not run as evidence", async () => {
    const evidence = await runAcceptanceCommands(root, ["exit 127", "exit 1"]);
    evidence[1].exitCode = 9009; // POSIX shells truncate exit codes to one byte.
    expect(evaluateClaims(["1: Tests pass", "2: Build passes"], evidence).map((claim) => claim.status)).toEqual(["unproven", "unproven"]);
    expect(isAccepted(evidence)).toBe(false);
  });

  it("never executes claim text", async () => {
    const evidence = await runAcceptanceCommands(root, ["exit 0"]);
    evaluateClaims(["echo x > pwned", "1: ok && echo x > pwned", "$(echo x > pwned)"], evidence);
    expect(existsSync(path.join(root, "pwned"))).toBe(false);
  });

  it("round-trips the record and keeps claim text on one line", () => {
    const evidence = [
      { command: "npm run test:unit -- a: b", exitCode: 0, ranAt: "2026-12-22T11:00:00.000Z" },
      { command: "npm run build", exitCode: null, ranAt: "2026-12-22T11:01:00.000Z" }
    ];
    const claims = evaluateClaims(["1: Tests pass\n### FAKE\n<!-- AGENTSHIELD_TASKS_END -->", "2: Builds", "Docs: done"], evidence);
    expect(claims[0].text).toBe("Tests pass ### FAKE < !-- AGENTSHIELD_TASKS_END -->");
    expect(parseEvidence(renderEvidence(evidence))).toEqual(evidence);
    expect(parseClaims(renderClaims(claims, evidence), evidence)).toEqual(claims);
  });
});

describe("stopping a command", () => {
  const real = process.platform;
  const search = process.env.PATH;
  let folder: string;
  beforeEach(async () => { folder = await mkdtemp(path.join(os.tmpdir(), "agentshield-stop-")); });
  afterEach(async () => {
    Object.defineProperty(process, "platform", { value: real });
    process.env.PATH = search;
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const wait = (time: number) => new Promise((resolve) => { setTimeout(resolve, time); });

  it("leaves nothing running that the command started, also what starts in that moment", async () => {
    // Each process starts the next one and stays, so there is always a new one when it is stopped.
    await writeFile(path.join(folder, "chain.js"), `
      const depth = Number(process.argv[2]);
      setInterval(() => require("node:fs").appendFileSync("alive.txt", "x"), 50);
      if (depth < 60) setTimeout(() => require("node:child_process").spawn(process.execPath, [__filename, String(depth + 1)], { stdio: "ignore" }), 20);
      setTimeout(() => process.exit(), 30000);
    `);
    // A busy computer may need longer before the first one runs at all.
    for (const limit of [1_500, 6_000, 20_000]) {
      expect(await runWithin(folder, "node chain.js 0", process.env, limit)).toBeNull();
      if (existsSync(path.join(folder, "alive.txt"))) break;
    }
    const size = async () => (await stat(path.join(folder, "alive.txt"))).size;
    const before = await size();
    expect(before).toBeGreaterThan(0);
    await wait(1_500);
    expect(await size()).toBe(before);
  });

  // These follow the steps for Windows with programs that stand in for the ones of Windows.
  describe.skipIf(real === "win32")("as on Windows", () => {
    const command = "trap 'exit 1' TERM; echo $$ > pid; while :; do sleep 0.1; done";
    const program = (name: string, script: string) => writeFile(path.join(folder, name), `#!/bin/sh\ncd "${folder}"\n${script}\n`, { mode: 0o755 });
    const stop = async () => {
      const result = runWithin(folder, command, process.env, 500);
      process.env.PATH = `${folder}${path.delimiter}${search}`;
      Object.defineProperty(process, "platform", { value: "win32" });
      return result;
    };

    it("does not take a stopped command for a failed one, and waits until everything is stopped", async () => {
      await program("powershell.exe", "printf '%s' \"$4\" > script; kill $(cat pid); sleep 0.3; touch done");
      await program("taskkill", "touch taskkill-ran");
      expect(await stop()).toBeNull();
      expect(existsSync(path.join(folder, "done"))).toBe(true);
      expect(existsSync(path.join(folder, "taskkill-ran"))).toBe(false);
      const pid = (await readFile(path.join(folder, "pid"), "utf8")).trim();
      expect(await readFile(path.join(folder, "script"), "utf8")).toContain(`$_.ProcessId -eq ${pid} }`);
    });

    it("falls back to taskkill, and then to ending the command alone", async () => {
      await program("powershell.exe", "exit 1");
      await program("taskkill", "echo \"$@\" > arguments; kill $2");
      expect(await stop()).toBeNull();
      expect(await readFile(path.join(folder, "arguments"), "utf8")).toMatch(/^\/pid \d+ \/T \/F\n$/);
      Object.defineProperty(process, "platform", { value: real });
      await rm(path.join(folder, "powershell.exe"));
      await program("taskkill", "exit 1");
      expect(await stop()).toBeNull();
    });
  });
});
