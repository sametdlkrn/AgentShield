import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../testing/git.mts";
import { hookCommand, readAgent } from "./guard";

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

let folder: string;
let root: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function write(file: string, content: string): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

/** Runs the real command line entry point against `root`. */
async function cli(...args: string[]): Promise<{ output: string; exitCode: number }> {
  const lines: string[] = [];
  const capture = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const log = vi.spyOn(console, "log").mockImplementation(capture);
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    process.argv = ["node", "agentshield", "-C", root, ...args];
    vi.resetModules();
    await (await import("./index")).finished;
    // Colors are on by default on Windows.
    return { output: lines.join("\n").replace(/\u001b\[\d+m/g, ""), exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

/** Sends one event as an agent does, and returns what the agent gets back. */
async function hook(event: object): Promise<{ output: string; exitCode: number }> {
  const input = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([JSON.stringify({ cwd: root, ...event })]) as never);
  try {
    return await cli("guard", "hook");
  } finally {
    input.mockRestore();
  }
}

async function reasonAgainst(toolInput: object, cwd = root, more: object = {}): Promise<string> {
  const { output, exitCode } = await hook({ hook_event_name: "PreToolUse", cwd, tool_input: toolInput, ...more });
  expect(exitCode).toBe(0);
  if (!output) return "";
  const answer = JSON.parse(output).hookSpecificOutput;
  expect(answer).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  return answer.permissionDecisionReason;
}

const edit = (file: string, cwd?: string) => reasonAgainst({ file_path: file }, cwd);

const run = (command: string, tool = "Bash", cwd = root) => reasonAgainst({ command }, cwd, { tool_name: tool });

/** What the agent hears after a command. */
async function after(event: object = {}): Promise<string> {
  const { output, exitCode } = await hook({ hook_event_name: "PostToolUse", session_id: folder, tool_name: "Bash", ...event });
  expect(exitCode).toBe(0);
  return output ? JSON.parse(output).hookSpecificOutput.additionalContext : "";
}

async function stop(event: object = {}): Promise<string> {
  const { output, exitCode } = await hook({ hook_event_name: "Stop", stop_hook_active: false, ...event });
  expect(exitCode).toBe(0);
  if (!output) return "";
  const answer = JSON.parse(output);
  expect(answer.decision).toBe("block");
  return answer.reason;
}

const createTask = (files: string, ...extra: string[]) =>
  cli("task", "create", "--agent", "codex", "--scope", "Change a", "--files", files, "--accept", "node verify.js", ...extra);

beforeEach(async () => {
  // scripts/shield.js sets this, also when it runs these tests as an acceptance command.
  vi.stubEnv("AGENTSHIELD_COMMAND", undefined);
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-guard-"));
  root = path.join(folder, "project");
  // What an agent was told is kept in the temporary folder.
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, folder);
  // Every event leaves a note there, so never use the real folders.
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(folder, "claude"));
  vi.stubEnv("CODEX_HOME", path.join(folder, "codex"));
  await fs.mkdir(root);
  git("init", "-q", "-b", "main");
  await write(".gitignore", "coverage/*\n!coverage/keep.txt\n.env\n");
  await write("src/a.js", "1\n");
  await write("other.js", "1\n");
  await write("package.json", "{}\n");
  git("add", "-A");
  git("commit", "-qm", "first");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Windows can hold a handle for a moment after git exits.
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("before an edit", () => {
  it("stops a file outside the task and says what the task allows", async () => {
    await createTask("src/**");
    const reason = await edit(path.join(root, "other.js"));
    expect(reason).toContain("AgentShield stopped this edit.");
    expect(reason).toContain("- other.js is outside the task \"Change a\". The task allows: src/**.");
    expect(reason).toContain("Tell the user which file you need and why.");
    expect(await reasonAgainst({ notebook_path: "note.ipynb" })).toContain("note.ipynb is outside");
  });

  it("lets files of the task through, also new ones and from another folder", async () => {
    await createTask("src/**");
    expect(await edit(path.join(root, "src/a.js"))).toBe("");
    expect(await edit("new/deep/b.js", path.join(root, "src"))).toBe("");
    expect(await edit("../other.js", path.join(root, "src"))).toContain("- other.js is outside");
    expect(await edit("src/../other.js")).toContain("- other.js is outside");
  });

  it("uses the folder it runs in when the agent names none", async () => {
    await createTask("src/**");
    await write("other.js", "2\n");
    const folderOfProcess = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const { output } = await hook({ hook_event_name: "PreToolUse", cwd: undefined, tool_input: { file_path: "other.js" } });
      expect(output).toContain("other.js is outside");
      expect(await reasonAgainst({ command: "rm other.js" }, undefined, { tool_name: "Bash", cwd: undefined })).toContain("other.js is outside");
      expect(await stop({ cwd: undefined })).toContain("Changed outside the task: other.js");
    } finally {
      folderOfProcess.mockRestore();
    }
  });

  it("answers nothing to other events and to tools that name no file", async () => {
    await createTask("src/**");
    await write("other.js", "2\n");
    expect(await hook({ hook_event_name: "SessionStart" })).toEqual({ output: "", exitCode: 0 });
    expect(await hook({ hook_event_name: "PreToolUse" })).toEqual({ output: "", exitCode: 0 });
    expect(await edit(path.join(path.parse(root).root, "agentshield-missing", "a.js"))).toBe("");
  });

  it("reads every file of a Codex patch", async () => {
    await createTask("src/**");
    const patch = (...lines: string[]) => reasonAgainst({ command: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });
    expect(await patch("*** Update File: src/a.js", "@@", "-1", "+2")).toBe("");
    const reason = await patch(
      "*** Update File: src/a.js", "*** Move to: moved.js", "@@", "-1", "+*** Add File: quoted.js",
      "*** Add File: added.js", "+1", "*** Delete File: other.js"
    );
    expect(reason).toContain("- moved.js is outside");
    expect(reason).toContain("- added.js is outside");
    expect(reason).toContain("- other.js is outside");
    expect(reason).not.toContain("src/a.js is");
    expect(reason).not.toContain("quoted.js");
  });

  it("limits nothing without an active task", async () => {
    expect(await edit("other.js")).toBe("");
    await cli("init");
    expect(await edit("other.js")).toBe("");
    expect(await stop()).toBe("");
  });

  it("leaves files alone that the check does not count either", async () => {
    await createTask("src/**");
    expect(await edit("node_modules/left/index.js")).toBe("");
    expect(await edit("AGENT_CONTEXT.md")).toBe("");
    expect(await edit("coverage/report.txt")).toBe("");
    expect(await edit(path.join(folder, "notes.txt"))).toBe("");
    expect(await edit("coverage/keep.txt")).toContain("coverage/keep.txt is outside");
    expect(await edit(".env")).toContain(".env is outside");
  });

  it("does not trust a personal ignore rule", async () => {
    await createTask("src/**");
    await write(".git/info/exclude", "hidden.js\n");
    expect(await edit("hidden.js")).toContain("hidden.js is outside");
  });

  it("asks for a protected file to be named, as the report does", async () => {
    await createTask("**");
    expect(await edit("other.js")).toBe("");
    expect(await edit("package.json")).toContain("package.json is a protected file, and the task \"Change a\" does not name it.");
    await createTask("package.json");
    expect(await edit("package.json")).toBe("");
  });

  it("protects the task record", async () => {
    await createTask("**");
    expect(await edit("AGENT_TASKS.md")).toContain("AGENT_TASKS.md holds the task that the user approved.");
  });

  it("follows a link to the file it really changes", async () => {
    await createTask("src/**");
    // A junction needs no special right on Windows.
    await fs.mkdir(path.join(root, "lib"));
    await fs.symlink(path.join(root, "lib"), path.join(root, "src/link"), "junction");
    expect(await edit("src/link/b.js")).toContain("lib/b.js is outside");
  });

  it("covers the whole repository for a project in a subfolder, but no other repository", async () => {
    await write("app/src/a.js", "1\n");
    const app = path.join(root, "app");
    await cli("-C", app, "task", "create", "--agent", "codex", "--scope", "App", "--files", "src/**");
    expect(await edit("app/src/a.js")).toBe("");
    expect(await edit("app/b.js")).toContain("- b.js is outside the task \"App\"");
    expect(await edit("../other.js", app)).toContain("- ../other.js is outside");
    await fs.mkdir(path.join(folder, "second/.git"), { recursive: true });
    expect(await edit(path.join(folder, "second/a.js"), app)).toBe("");
  });

  it("reports settings it cannot read without stopping the agent", async () => {
    await createTask("src/**");
    await write("agentshield.config.json", "{");
    const { output, exitCode } = await hook({ hook_event_name: "PreToolUse", tool_input: { file_path: "other.js" } });
    expect(exitCode).toBe(1);
    expect(output).toContain("AgentShield error:");
  });
});

describe("before a terminal command", () => {
  it("stops a command that openly writes outside the task", async () => {
    await createTask("src/**");
    const reason = await run("echo 2 > src/a.js && echo 2 > other.js");
    expect(reason).toContain("AgentShield stopped this command before it ran.");
    expect(reason).toContain("- other.js is outside the task \"Change a\". The task allows: src/**.");
    expect(reason).not.toContain("src/a.js is");
    expect(reason).toContain("Tell the user which file you need and why.");
    expect(await run("Set-Content -Path other.js -Value 2", "PowerShell")).toContain("- other.js is outside");
    expect(await run("echo 2 > ../other.js", "Bash", path.join(root, "src"))).toContain("- other.js is outside");
  });

  it("lets commands through that stay in the task or change nothing it can see", async () => {
    await createTask("src/**");
    for (const command of ["cat other.js", "echo 2 > src/b.js", "node build.js", `echo 2 > '${path.join(folder, "note.txt")}'`, "echo 2 > coverage/a.txt", "touch other.js", "cp other.js src/c.js"]) {
      expect(await run(command), command).toBe("");
    }
    expect(await reasonAgainst({}, root, { tool_name: "Bash" })).toBe("");
    expect(await hook({ hook_event_name: "PreToolUse", tool_name: "Bash" })).toEqual({ output: "", exitCode: 0 });
  });

  it("limits nothing without an active task", async () => {
    expect(await run("echo 2 > other.js; rm other.js")).toBe("");
  });

  it("does not take text in a command for a Codex patch", async () => {
    await createTask("src/**");
    expect(await run("cat <<'EOF' > src/note.md\n*** Add File: other.md\nEOF")).toBe("");
  });

  it("reads a Codex command as PowerShell on Windows only", async () => {
    await createTask("src/**");
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    const asCodex = async (platform: string) => {
      const { judgeCommand } = await import("../core/guard");
      Object.defineProperty(process, "platform", { ...real, value: platform });
      try {
        return await judgeCommand({ cwd: root, turn_id: "1", tool_name: "Bash", tool_input: { command: "Set-Content other.js 2" } });
      } finally {
        Object.defineProperty(process, "platform", real);
      }
    };
    expect(await asCodex("win32")).toContain("- other.js is outside");
    expect(await asCodex("linux")).toBeUndefined();
  });

  it("stops deleting what was there, but not taking back a new file", async () => {
    await createTask("src/**");
    await write("new.js", "1\n");
    await write("lib/new.js", "1\n");
    expect(await run("rm new.js && rm -rf lib missing.js coverage")).toBe("");
    expect(await run("rm -f other.js")).toContain("- other.js is outside");
    expect(await run("rm src/a.js")).toBe("");
    expect(await run("rm -rf ../project")).toMatch(/- \.gitignore is outside[^]*- other\.js is outside/);
    // The ways that the messages name for taking back a change.
    expect(await run("git restore other.js")).toBe("");
    expect(await run("git diff HEAD -- other.js | git apply -R")).toBe("");
  });

  it("stops deleting an ignored .env that was there, but not one that is new", async () => {
    await write(".env", "KEY=1\n");
    await createTask("src/**");
    await write("src/.env", "KEY=2\n");
    expect(await run("rm .env")).toContain("- .env is outside");
    expect(await run("rm src/.env")).toBe("");
    expect(await run("rm missing/.env")).toBe("");
  });

  it("deletes a link, not the file it points to", async () => {
    await createTask("src/**");
    await fs.symlink(root, path.join(root, "src/link"), "junction");
    expect(await run("rm src/link")).toBe("");
  });

  it("follows copied and moved files to their new place", async () => {
    await write("lib/b.js", "1\n");
    git("add", "-A");
    git("commit", "-qm", "second");
    await createTask("src/**");
    expect(await run("cp src/a.js lib")).toContain("- lib/a.js is outside");
    expect(await run("cp src/a.js copy.js")).toContain("- copy.js is outside");
    expect(await run("mv lib/b.js src")).toContain("- lib/b.js is outside");
    // Compared after the command.
    expect(await run("cp -r src lib; cp $NAME lib")).toBe("");
    expect(await run("touch new.js")).toContain("- new.js is outside");
  });

  it("names only the first files of a long list", async () => {
    for (let i = 10; i < 22; i += 1) await write(`many/${i}.js`, "1\n");
    git("add", "-A");
    git("commit", "-qm", "many");
    await createTask("src/**");
    const reason = await run("rm -rf many");
    expect(reason).toContain("- many/19.js is outside");
    expect(reason).not.toContain("many/20.js");
    expect(reason).toContain("- and 2 more");
  });

  it("deletes freely before the first commit", async () => {
    git("update-ref", "-d", "HEAD");
    await createTask("src/**");
    expect(await run("rm other.js")).toBe("");
  });

  it("counts a project in a subfolder from its own folder", async () => {
    await write("app/b.js", "1\n");
    git("add", "-A");
    git("commit", "-qm", "app");
    const app = path.join(root, "app");
    await cli("-C", app, "task", "create", "--agent", "codex", "--scope", "App", "--files", "src/**");
    expect(await run("rm b.js", "Bash", app)).toContain("- b.js is outside the task \"App\"");
    expect(await run("rm ../other.js", "Bash", app)).toContain("- ../other.js is outside");
  });
});

describe("after a terminal command", () => {
  it("names each change outside the task once, and again when the file changes again", async () => {
    await createTask("src/**");
    await write("src/a.js", "2\n");
    expect(await after()).toBe("");
    await write("other.js", "2\n");
    const message = await after();
    expect(message).toContain("after this command. This does not fit the task:");
    expect(message).toContain("- Changed outside the task: other.js. The task allows: src/**.");
    expect(message).toContain("Leave changes alone that you did not make");
    expect(await after()).toBe("");
    await write("new.js", "1\n");
    const second = await after();
    expect(second).toContain("Changed outside the task: new.js.");
    expect(second).not.toContain("other.js");
    await write("other.js", "3\n");
    expect(await after()).toContain("Changed outside the task: other.js.");
    git("checkout", "--", "other.js");
    expect(await after()).toBe("");
    await write("other.js", "3\n");
    expect(await after()).toContain("Changed outside the task: other.js.");
    // A new session was told nothing yet.
    expect(await after({ session_id: `${folder}-2` })).toContain("other.js, new.js");
    // The end of the turn names what is left, whatever was said before.
    expect(await stop()).toContain("other.js, new.js");
  });

  it("tells it once also to an agent that names no session", async () => {
    await createTask("src/**");
    await write("other.js", "2\n");
    expect(await after({ session_id: undefined })).toContain("other.js");
    expect(await after({ session_id: undefined })).toBe("");
  });

  it("answers a failed command under its own name, and names other problems too", async () => {
    await createTask("src/**,package.json");
    await write("package.json", JSON.stringify({ dependencies: { left: "1.0.0" } }));
    await fs.rm(path.join(root, "other.js"));
    const { output } = await hook({ hook_event_name: "PostToolUseFailure", session_id: folder, tool_name: "Bash" });
    const answer = JSON.parse(output);
    expect(answer.decision).toBeUndefined();
    expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUseFailure");
    expect(answer.hookSpecificOutput.additionalContext).toContain("- Dependencies added that the task does not allow: left.");
    expect(answer.hookSpecificOutput.additionalContext).toContain("other.js");
    expect(await after()).toBe("");
  });

  it("stays silent without an active task", async () => {
    await write("other.js", "2\n");
    expect(await after()).toBe("");
  });
});

describe("before the agent ends its turn", () => {
  it("stays silent when the changes fit the task", async () => {
    await createTask("src/**");
    await write("src/a.js", "2\n");
    expect(await stop()).toBe("");
  });

  it("names what the report would not accept, once", async () => {
    await createTask("src/**,package.json");
    // As from the terminal, where no edit can be stopped.
    await write("other.js", "2\n");
    await write("package.json", JSON.stringify({ dependencies: { left: "1.0.0" } }));
    const reason = await stop();
    expect(reason).toContain("- Changed outside the task: other.js. The task allows: src/**, package.json.");
    expect(reason).toContain("- Dependencies added that the task does not allow: left.");
    expect(reason).toContain("Leave changes alone that you did not make");
    expect(reason).toContain("AgentShield did not run them now: node verify.js");
    expect(reason).not.toContain("Protected files");
    expect(await stop({ stop_hook_active: true })).toBe("");
  });

  it("names protected files and an edited task record", async () => {
    await createTask("**");
    await write("package.json", "{ }\n");
    const tasks = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    await write("AGENT_TASKS.md", tasks.replace("node verify.js", "node -e 0"));
    const reason = await stop();
    expect(reason).toContain("- Protected files changed that the task does not name: package.json.");
    expect(reason).toContain("- The task record in AGENT_TASKS.md was edited by hand: TASK-");
    expect(reason).not.toContain("Changed outside");
  });

  it("names no commands when the task has none", async () => {
    await cli("task", "create", "--agent", "codex", "--scope", "Change a", "--files", "src/**");
    await write("other.js", "2\n");
    expect(await stop()).not.toContain("These commands must also pass");
  });

  it("says when the folder only looks like a repository", async () => {
    await createTask("src/**");
    const second = path.join(folder, "second");
    await fs.mkdir(path.join(second, ".git"), { recursive: true });
    await fs.copyFile(path.join(root, "AGENT_TASKS.md"), path.join(second, "AGENT_TASKS.md"));
    const { output, exitCode } = await hook({ hook_event_name: "Stop", cwd: second });
    expect(exitCode).toBe(1);
    expect(output).toContain("The changes could not be checked: this is not a git repository");
  });

  it("says when it could not check", async () => {
    await createTask("src/**");
    const tasks = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    await write("AGENT_TASKS.md", tasks.replace(/Base Commit: \w+/, "Base Commit: 1234567"));
    const { output, exitCode } = await hook({ hook_event_name: "Stop" });
    expect(exitCode).toBe(1);
    expect(output).toContain("The changes could not be checked: Task base commit \"1234567\" was not found");
  });
});

describe("guard on and off", () => {
  const file = (agent: "claude" | "codex") => path.join(folder, agent, agent === "claude" ? "settings.json" : "hooks.json");
  const read = async (agent: "claude" | "codex") => JSON.parse(await fs.readFile(file(agent), "utf8"));
  const command = expect.stringMatching(/^node "[^"\\]+\/cli\.js" guard hook$/);

  it("adds its hooks for each agent that is there, and only once", async () => {
    await fs.mkdir(path.join(folder, "claude"));
    await fs.mkdir(path.join(folder, "codex"));
    const { output, exitCode } = await cli("guard", "on");
    expect(exitCode).toBe(0);
    expect(output).toContain(`Claude Code: added to ${file("claude")}`);
    expect(output).toContain("Codex stops nothing until you trust the three AgentShield hooks.");
    expect(output).toContain("In the desktop app: open Settings > Hooks.");
    expect(output).toContain("then run: agentshield guard");
    expect(output).toContain("The agent hears about that right after the command.");
    const hooks = [{ type: "command", command, timeout: 60 }];
    expect(await read("claude")).toEqual({ hooks: {
      PreToolUse: [{ matcher: "Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell", hooks }],
      PostToolUse: [{ matcher: "Bash|PowerShell", hooks }],
      PostToolUseFailure: [{ matcher: "Bash|PowerShell", hooks }],
      Stop: [{ hooks }]
    } });
    expect(await read("codex")).toEqual({ hooks: {
      PreToolUse: [{ matcher: "apply_patch|Bash", hooks }], PostToolUse: [{ matcher: "Bash", hooks }], Stop: [{ hooks }]
    } });
    const first = await read("claude");
    await cli("guard", "on");
    expect(await read("claude")).toEqual(first);
  });

  it("keeps the user's own settings, and takes back only its own", async () => {
    await fs.mkdir(path.join(folder, "claude"));
    const own = { type: "command", command: "node \"mine.js\"" };
    const settings = { model: "x", hooks: { Stop: [{ hooks: [own] }], PreToolUse: [{ matcher: "Bash", hooks: [own] }], Interrupt: [] }, theme: "dark" };
    await fs.writeFile(file("claude"), JSON.stringify(settings));
    await cli("guard", "on");
    const after = await read("claude");
    expect(after).toMatchObject({ model: "x", theme: "dark" });
    expect(after.hooks.Stop).toHaveLength(2);
    // Someone may put both in one group.
    after.hooks.Stop = [{ hooks: [own, after.hooks.Stop[1].hooks[0]] }];
    await fs.writeFile(file("claude"), JSON.stringify(after));
    expect((await cli("guard", "off")).output).toContain("Claude Code: removed from");
    expect(await read("claude")).toEqual(settings);
    await expect(fs.access(file("codex"))).rejects.toThrow();
  });

  it("changes only the named agent and leaves no empty entry behind", async () => {
    await fs.mkdir(path.join(folder, "claude"));
    expect((await cli("guard", "on", "--agent", "codex")).output).not.toContain("Claude Code");
    expect(Object.keys((await read("codex")).hooks)).toEqual(["PreToolUse", "PostToolUse", "Stop"]);
    await cli("guard", "off", "--agent", "codex");
    expect(await read("codex")).toEqual({});
    await expect(fs.access(file("claude"))).rejects.toThrow();
  });

  it("finds the agents in the user's home folder", async () => {
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) vi.stubEnv(name, undefined);
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, folder);
    await fs.mkdir(path.join(folder, ".claude"));
    await fs.mkdir(path.join(folder, ".codex"));
    // An empty file is a valid start.
    await fs.writeFile(path.join(folder, ".claude/settings.json"), "");
    expect((await cli("guard", "on")).exitCode).toBe(0);
    for (const name of [".claude/settings.json", ".codex/hooks.json"]) {
      expect(await fs.readFile(path.join(folder, name), "utf8")).toContain("guard hook");
    }
  });

  it("refuses an unknown agent and a folder name that a terminal would misread", () => {
    expect(readAgent("codex")).toBe("codex");
    expect(() => readAgent("cursor")).toThrow("Use claude or codex.");
    expect(hookCommand("/some folder")).toBe("node \"/some folder/cli.js\" guard hook");
    expect(() => hookCommand("/a$b")).toThrow("a terminal would misread");
  });

  it("does not touch settings it cannot read", async () => {
    await fs.mkdir(path.join(folder, "claude"));
    for (const content of ["{ // comment\n}", "[]", "{\"hooks\":{\"Stop\":{}}}"]) {
      await fs.writeFile(file("claude"), content);
      const { output, exitCode } = await cli("guard", "on");
      expect(exitCode).toBe(1);
      expect(output).toContain("could not be read as settings, so it was left as it is");
      expect(await fs.readFile(file("claude"), "utf8")).toBe(content);
    }
  });

  it("notes which agent asked about an edit, until it is switched off", async () => {
    await cli("guard", "on", "--agent", "claude");
    await cli("guard", "on", "--agent", "codex");
    const note = (agent: string) => fs.readFile(path.join(folder, agent, "agentshield-last-call.txt"), "utf8").catch(() => "none");
    await hook({ hook_event_name: "Stop", turn_id: "1" });
    expect([await note("claude"), await note("codex")]).toEqual(["none", "none"]);
    await hook({ hook_event_name: "PreToolUse", turn_id: "1" });
    expect(await note("codex")).toMatch(/^\d{4}-[\d-]+T[\d:.]+Z\nnode ".+\/cli\.js" guard hook\n$/);
    expect(await note("claude")).toBe("none");
    await hook({ hook_event_name: "PreToolUse" });
    expect(await note("claude")).toContain("guard hook");
    // The same entries keep the permission of the agent, changed ones lose it.
    await cli("guard", "on", "--agent", "codex");
    expect(await note("codex")).toContain("guard hook");
    await fs.writeFile(file("codex"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "apply_patch", hooks: (await read("codex")).hooks.Stop[0].hooks }] } }));
    await cli("guard", "on", "--agent", "codex");
    expect(await note("codex")).toBe("none");
    await hook({ hook_event_name: "PreToolUse", turn_id: "1" });
    await cli("guard", "off", "--agent", "codex");
    expect(await note("codex")).toBe("none");
  });

  it("says when there is no agent", async () => {
    const { output, exitCode } = await cli("guard", "on");
    expect(exitCode).toBe(1);
    expect(output).toContain("Neither Claude Code nor Codex was found");
  });

  it("shows whether it is on, and when the called file is gone", async () => {
    await cli("guard", "on", "--agent", "claude");
    // An entry without a command is valid too.
    const settings = (await fs.readFile(file("claude"), "utf8")).replace('"Stop": [', '"Stop": [{},');
    const show = async (script: string) => {
      await fs.writeFile(file("claude"), settings.replace(/node \\".+?\\"/g, `node \\"${script}\\"`));
      return (await cli("guard")).output;
    };
    const present = path.join(folder, "cli.js").replace(/\\/g, "/");
    await fs.writeFile(present, "");
    const unused = await show(present);
    expect(unused).toContain("Claude Code: set up, but it has not asked about an edit or a command yet");
    expect(unused).toContain("- Start Claude Code again");
    expect(unused).toContain("\nCodex: off");
    expect(unused).toContain("let it run any terminal command once, for example git status, then run this again.");
    const called = (script: string, name = "call") => fs.writeFile(path.join(folder, `claude/agentshield-last-${name}.txt`), `2026-12-24T10:00:00.000Z\nnode "${script}" guard hook\n`);
    await called(present);
    const half = await show(present);
    expect(half).toMatch(/Claude Code: on, last asked before an edit or a command at 2026-12-2\d \d\d:\d\d:00\n/);
    expect(half).toContain("- It has not reported a finished command yet");
    expect(half).toContain("- Start Claude Code again");
    await called(present, "check");
    const used = await show(present);
    expect(used).toMatch(/ - Files last compared after a command at 2026-12-2\d \d\d:\d\d:00\nCodex: off/);
    expect(used).not.toContain("- Start Claude Code again");
    // An agent asks for permission again when the command changes.
    await called("/older/cli.js");
    expect(await show(present)).toContain("has not asked about an edit or a command yet");
    expect(await show(`${present.slice(0, -"cli.js".length)}gone/cli.js`)).toContain("Claude Code: broken or from an older version, repair it with: agentshield guard on");
    // Version 0.7 did not look at the terminal.
    const older = JSON.parse(settings.replace(/node \\".+?\\"/g, `node \\"${present}\\"`));
    older.hooks.PreToolUse[0].matcher = "Edit|MultiEdit|Write|NotebookEdit";
    await fs.writeFile(file("claude"), JSON.stringify(older));
    expect((await cli("guard")).output).toContain("Claude Code: broken or from an older version");
  });
});
