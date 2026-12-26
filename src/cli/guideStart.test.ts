import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asked, createProject, git, guide, removeProject, root, write } from "../testing/guide.mts";

vi.mock("node:readline/promises", async () => (await import("../testing/guide.mts")).reader);
// These tests start many processes, which can be very slow on Windows. The limit only ends a test that hangs.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

beforeEach(createProject);
afterEach(removeProject);

describe("a new task in the guide", () => {
  it("leads through a new task and gives a text for the agent", async () => {
    const { output, exitCode } = await guide("1", "Add a discount, 10% für alle", "src, test/new.test.js", "n", "src,test/new.test.js", "y", "", "7", "2", "", "", "9", "", "", "y");
    expect(exitCode).toBe(0);
    expect(output).toContain("This project has: src/, test/, package.json");
    // A folder alone would allow only a file of that name.
    expect(output).toContain("src/**: 1 file(s) today");
    expect(output).toContain("test/new.test.js: no file today");
    expect(output).toContain("There is no number 7.");
    expect(output).toContain("- What the existing tests check (tested by npm test)");
    expect(output).toContain("- 2: npm run build");
    expect(output).toContain("Every command passes on the starting code.");
    expect(output).toContain("Change only these files: src/**, test/new.test.js");
    expect(output).toContain("run this again: agentshield");
    expect(output).not.toContain("agentshield finish");
    expect(output.match(/Must pass:/g)).toHaveLength(1);
    expect(git("branch", "--show-current")).toBe("task/add-a-discount-10-fur-alle");
    expect((await guide("1")).output).toContain("Change only these files");
  });

  it("creates nothing without a yes, and nothing while other work is open", async () => {
    const { output } = await guide("1", "Work", "src/**", "node --test", "", "Adding works", "Rounding works", "", "my/branch", "n", "q");
    expect(output).toContain("- Rounding works (tested by node --test)");
    expect(output).toContain("Nothing was created.");
    expect(git("branch", "--show-current")).toBe("main");
    expect(git("status", "--porcelain")).toBe("");
    await write("src/price.js", "\n");
    expect((await guide("1")).output).toContain("- src/price.js");
  });

  it("finds commands of other languages and needs at least one", async () => {
    await fs.rm(path.join(root, "package.json"));
    await write("go.mod", "module x\n");
    git("add", "-A");
    git("commit", "-qm", "go");
    for (let index = 0; index < 12; index += 1) await write(`f${index}.txt`, "x\n");
    git("add", "-A");
    git("commit", "-qm", "files");
    expect((await guide("1", "???", "src/**", "", "", "", "", "n", "q")).output).toMatch(/This project has: src\/, test\/, f0.txt.*, and 3 more[^]*- 1: go test/);
    expect(asked.some((text) => text.includes("task/work"))).toBe(true);
    expect((await guide("1", `Tidy up ${"and up ".repeat(9)}`, "src/**", "", "1", "", "", "", "n", "q")).output).toMatch(/New branch: task\/tidy-up[a-z-]{20,34}\n/);
    git("rm", "-q", "go.mod");
    git("commit", "-qm", "none");
    const { output } = await guide("1", "Work", "src/**", "", "node check.js", "", "", "", "n", "q");
    expect(output).toContain("nothing can show that the work is right");
    expect(output).toContain("- 1: node check.js");
  });
});
