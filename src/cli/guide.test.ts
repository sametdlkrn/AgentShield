import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRemote, asked, cli, createProject, git, guide, removeProject, root, testOf, write } from "../testing/guide.mts";

vi.mock("node:readline/promises", async () => (await import("../testing/guide.mts")).reader);
const guard = vi.hoisted(() => ({ switchGuard: vi.fn(async () => undefined), showGuard: vi.fn(async () => undefined) }));
vi.mock("./guard", async (original) => ({ ...await original<typeof import("./guard")>(), ...guard }));
// A busy computer may need more than the usual minute.
vi.mock("../core/quickCheck", async (original) => ({ ...await original<typeof import("../core/quickCheck")>(), DEFAULT_SECONDS: 600 }));

// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const start = (...extra: string[]) => cli("start", "feature/a", "--no-try", "--scope", "Add a discount", "--files", "src/**,test/new.test.js", "--preserve", "still works",
  "--accept", "node --test", "--behavior-command", "1: 1", ...extra);
const codeIn = (output: string) => /Approval code: (\S+)/.exec(output)![1];

beforeEach(async () => {
  guard.switchGuard.mockClear();
  guard.showGuard.mockClear();
  await createProject();
});
afterEach(removeProject);

describe("agentshield without a command", () => {
  it("says what is missing before there is anything to compare with", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true });
    const none = await guide();
    expect(none.exitCode).toBe(1);
    expect(none.output).toMatch(/not a git repository[^]*git init -b main/);
    git("init", "-q");
    const empty = await guide();
    expect(empty.exitCode).toBe(1);
    expect(empty.output).toContain("no commit yet");
    expect(empty.output).not.toContain("git init");
  });

  it("asks nothing without a terminal, names the next step and writes nothing", async () => {
    const { output, exitCode } = await cli();
    expect(exitCode).toBe(0);
    expect(output).toContain("Next step: agentshield start");
    expect(git("status", "--porcelain")).toBe("");
    await start();
    expect((await cli()).output).not.toContain("Next step");
    await write("src/price.js", "exports.total = (a, b) => b + a;\n");
    expect((await cli()).output).toContain("Next step: agentshield quick");
  });

  it("explains itself in the help", async () => {
    expect((await guide("3")).output).toContain("Usage: agentshield");
    expect((await guide("3")).output.replace(/\s+/g, " ")).toContain("guides you to the next step");
  });

  it("still refuses a mistyped command", async () => {
    vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(cli("strat")).rejects.toThrow("exit");
    vi.mocked(process.exit).mockRestore();
  });

  it("goes from a quick look to the commit and the verdict", async () => {
    const code = codeIn((await start()).output);
    await write("src/price.js", "exports.total = (a, b, off = 0) => (a + b) * (1 - off);\n");
    await write("test/new.test.js", testOf("require('../src/price').total(1, 2, 0.5), 1.5"));
    // The quick look first, then Enter stands for finish, and after the commit for the verdict.
    const { output, exitCode } = await guide("", "", "", "y", "", "wrong", `feature/a ${code}`, "n");
    expect(output).toContain("Nothing wrong found so far");
    expect(output).toContain("VERIFIED All tests pass [node --test]");
    expect(output).toContain("\"wrong\" is not an approval code");
    expect(output).toContain("**Verdict: ACCEPTED**");
    expect(output).not.toContain("# Details");
    expect(exitCode).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
    const without = await guide("1", "", "y");
    expect(without.output).toContain("cannot be ACCEPTED");
    expect(without.output).toContain("**Verdict: INSUFFICIENT EVIDENCE**");
    expect(without.output).toContain("# Details");
    expect(without.exitCode).toBe(1);
    const other = await guide("1", "0000-0000-0000-0000");
    expect(other.output).toContain("No task record matches");
    expect(other.exitCode).toBe(1);
    git("checkout", "-q", "--detach");
    expect((await guide("q")).output).toContain("Branch: none\nTask: Add a discount\nIt is finished");
    // After the merge the task is done, also for the next one.
    git("checkout", "-q", "main");
    git("merge", "-q", "feature/a");
    expect((await guide("q")).output).toContain("No task is open here.");
  });

  it("asks which command shows a claim and where the work goes", async () => {
    addRemote();
    await start("--accept", "node -e 1");
    await write("src/price.js", "exports.total = (a, b) => b + a;\n");
    const kept = await guide("2", "It adds", "1", "2: It runs", "", "2", "y", "q");
    expect(kept.output).toContain("VERIFIED It adds [node --test]");
    expect(kept.output).toContain("VERIFIED It runs [node -e 1]");
    expect(kept.output).toContain("Committed. The work stays");
    expect(git("ls-remote", "origin", "refs/heads/feature/a")).toBe("");
    // The commit was kept here on purpose, so this is not named as open work. A later edit is.
    expect(kept.output).not.toContain("not committed or pushed yet");
    await write("src/price.js", "exports.total = (a, b) => b - -a;\n");
    expect((await guide("q")).output).toContain("not committed or pushed yet");
    expect(asked.at(-1)).toContain("Enter for 2");
    const pushed = await guide("", "1", "1: It adds", "", "y", "q");
    expect(pushed.output).toContain("Pushed feature/a.");
    expect(git("ls-remote", "origin", "refs/heads/feature/a")).not.toBe("");
    git("commit", "-qm", "later", "--allow-empty");
    expect((await guide("q")).output).toContain("not committed or pushed yet");
  });

  it("stops at a problem instead of leading on", async () => {
    await start();
    await write("src/price.js", "exports.total = () => 0;\n");
    const looked = await guide("1", "x", "9", "q");
    expect(looked.output).toContain("Problem found.");
    expect(looked.output).toContain("Enter a number from 1 to 5.");
    expect(asked.at(-1)).toContain("Enter for 1");
    expect(looked.exitCode).toBe(2);
    expect((await guide("2", "")).exitCode).toBe(2);
  });

  it("says why the changes cannot be measured", async () => {
    await start();
    const record = await fs.readFile(path.join(root, "AGENT_TASKS.md"), "utf8");
    await write("AGENT_TASKS.md", record.replaceAll(git("rev-parse", "HEAD"), "1".repeat(40)));
    const { output, exitCode } = await guide();
    expect(output).toMatch(/could not be checked: .*1{7}/);
    expect(exitCode).toBe(1);
  });

  it("lets the user stop at each question of finish", async () => {
    addRemote();
    await start("--accept", "node -e 1");
    await write("src/price.js", "exports.total = (a, b) => b + a;\n");
    expect((await guide("2", "It adds", "q", "", "q")).exitCode).toBe(1);
    expect(git("log", "-1", "--format=%s")).toBe("first");
    git("checkout", "-q", "--detach");
    expect((await guide("q")).output).toContain("recorded on no branch");
  });

  it("does not speak of tests when no command runs them", async () => {
    await cli("start", "feature/b", "--no-try", "--scope", "Work", "--files", "src/**", "--preserve", "still works", "--accept", "node -e 1");
    await write("src/price.js", "exports.total = (a, b) => b + a;\n");
    expect((await guide("2", "", "y", "q")).output).toContain("VERIFIED The work is done [node -e 1]");
  });

  it("names files outside the task and does not offer to finish", async () => {
    await start();
    await write("notes.txt", "x\n");
    for (let index = 0; index < 11; index += 1) await write(`src/n${index}.js`, "\n");
    const { output } = await guide("1", "");
    expect(output).toContain("The task does not allow: notes.txt");
    expect(output).toContain(", and 2 more");
    expect(output).toContain("task create --replaces");
    expect(output).not.toContain("The agent says it is done");
  });

  it("asks which of several open tasks is meant, and explains one that was recorded on the default branch", async () => {
    const create = (scope: string) => cli("task", "create", "--agent", "a", "--scope", scope, "--files", "src/**", "--accept", "node --test");
    await create("First");
    await new Promise((done) => setTimeout(done, 1100));
    await create("Second");
    await write("src/price.js", "exports.total = (a, b) => b + a;\n");
    const { output } = await guide("1", "3", "2", "q");
    expect(output).toContain("Task: First");
    expect(output).not.toContain("Task: Second");
    expect(output).toContain("agentshield task complete TASK-");
    expect(output).not.toContain("The agent says it is done");
    expect(guard.showGuard).toHaveBeenCalledOnce();
    expect((await guide("q")).output).not.toContain("Task:");
  });

  it("sets up the guard and the GitHub checks only after a yes", async () => {
    await guide("2", "1", "n", "2", "3", "n", "2", "", "q");
    expect(guard.switchGuard).not.toHaveBeenCalled();
    expect(git("status", "--porcelain")).toBe("");
    await guide("2", "1", "y", "2", "3", "y", "q");
    expect(guard.switchGuard).toHaveBeenCalledWith("on");
    expect(git("status", "--porcelain")).toContain(".github");
    // The last choice shows every command.
    expect((await guide("3")).output.replace(/\s+/g, " ")).toContain("guides you to the next step");
  });

  it("says how to go on when it cannot tell the default branch", async () => {
    git("branch", "-m", "develop");
    const { output, exitCode } = await guide();
    expect(exitCode).toBe(1);
    expect(output).toContain("agentshield start --from <branch>");
  });
});
