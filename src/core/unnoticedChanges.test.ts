import { describe, expect, it } from "vitest";
import { runWithin } from "./claims";
import { trialsFor } from "./unnoticedChanges";

const text = (...lines: string[]) => lines.map((line) => `${line}\n`).join("");

describe("trialsFor", () => {
  it("takes back a deletion, an addition and an edit at the right place", () => {
    const before = text("a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k");
    // "b" removed, "x" added after "f", "j" edited, as `git diff -U0` reports it.
    const after = text("a", "c", "d", "e", "f", "x", "g", "h", "i", "J", "k");
    const trials = trialsFor("a.js", before, after, [
      { oldStart: 2, oldCount: 1, newStart: 1, newCount: 0 },
      { oldStart: 6, oldCount: 0, newStart: 6, newCount: 1 },
      { oldStart: 10, oldCount: 1, newStart: 10, newCount: 1 }
    ]);
    expect(trials.map((trial) => trial.content)).toEqual([
      text("a", "b", "c", "d", "e", "f", "x", "g", "h", "i", "J", "k"),
      text("a", "c", "d", "e", "f", "g", "h", "i", "J", "k"),
      text("a", "c", "d", "e", "f", "x", "g", "h", "i", "j", "k")
    ]);
    expect(trials[0]).toMatchObject({ startLine: 1, endLine: 1, before: "b", after: "" });
  });

  it("takes back edits that lie close together as one", () => {
    const before = text("a", "b", "c", "d", "e");
    expect(trialsFor("a.js", before, text("a", "c", "x", "d", "E"), [
      { oldStart: 2, oldCount: 1, newStart: 1, newCount: 0 },
      { oldStart: 3, oldCount: 0, newStart: 3, newCount: 1 },
      { oldStart: 5, oldCount: 1, newStart: 5, newCount: 1 }
    ]).map((trial) => trial.content)).toEqual([before]);
    // Two deletions leave no line of their own.
    expect(trialsFor("a.js", before, text("a", "c", "e"), [
      { oldStart: 2, oldCount: 1, newStart: 1, newCount: 0 },
      { oldStart: 4, oldCount: 1, newStart: 2, newCount: 0 }
    ]).map((trial) => trial.content)).toEqual([before]);
  });

  it("leaves out comments and spacing, and shows only what differs in a long line", () => {
    expect(trialsFor("a.js", text("// old", "  a(1)"), text("// new", "a(1)"), [{ oldStart: 1, oldCount: 2, newStart: 1, newCount: 2 }])).toEqual([]);
    const words = Array.from({ length: 30 }, (_, index) => `word${index},`).join(" ");
    expect(trialsFor("a.js", text(`${words} last`), text(`${words} other`), [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }])[0])
      .toMatchObject({ before: "... last", after: "... other" });
  });
});

describe("runWithin", () => {
  it("stops a command that does not end, together with what it started", async () => {
    const started = Date.now();
    expect(await runWithin(process.cwd(), "node -e \"setTimeout(() => {}, 60000)\"", process.env, 1500)).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);
});
