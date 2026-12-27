import "../testing/git.mts";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { userGit, withHonestGit } from "./workingTree";

// These tests start other programs, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const found = vi.hoisted(() => ({ command: "git" }));
vi.mock("./gitProgram", () => ({
  findGit: (env: NodeJS.ProcessEnv) => ({
    command: found.command,
    env: { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "agentshield.direct", GIT_CONFIG_VALUE_0: "yes" }
  })
}));

const question = ["config", "--get", "agentshield.direct"];

describe("the git that was found", () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-direct-"));
    await userGit(root)(["init", "--quiet"]);
  });
  afterAll(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  beforeEach(() => { found.command = "git"; });

  it("answers what only reads", async () => {
    expect((await userGit(root)(question)).trim()).toBe("yes");
    expect((await withHonestGit(root, (_git, ordinary) => ordinary(question))).trim()).toBe("yes");
    found.command = "agentshield-no-such-git";
    await expect(userGit(root)(question)).rejects.toThrow("ENOENT");
  });

  it("is not used for commands that may run hooks", async () => {
    found.command = "agentshield-no-such-git";
    // The option in front makes it a command that is not known to only read.
    await expect(userGit(root)(["-c", "core.pager=cat", ...question])).rejects.toThrow("exited with code 1");
    expect(await userGit(root)(["-c", "core.pager=cat", "version"])).toContain("git version");
  });
});
