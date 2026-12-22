import { describe, expect, it } from "vitest";
import { mergeTaskFiles } from "./taskMerge";
import { findSharedWork } from "./sharedWork";

const file = (...records: string[]) =>
  `# Tasks\n\n<!-- AGENTSHIELD_TASKS_START -->\n${records.join("\n")}\n<!-- AGENTSHIELD_TASKS_END -->\n`;
const record = (id: string, status = "active") => `### ${id}\n- Agent: a\n- Status: ${status}\n- Allowed Files:\n  - src/${id}.js\n`;

describe("mergeTaskFiles", () => {
  it("keeps the records of both branches whole", () => {
    const merged = mergeTaskFiles(file(record("T1")), file(record("T1"), record("T2")), file(record("T1"), record("T3")));
    expect(merged).toBe(file(record("T1"), record("T2"), record("T3")));
  });

  it("takes the version of the branch that changed a record", () => {
    const base = file(record("T1"));
    const closed = file(record("T1", "completed"));
    expect(mergeTaskFiles(base, base, closed)).toBe(closed);
    expect(mergeTaskFiles(base, closed, base)).toBe(closed);
  });

  it("reads Windows line endings", () => {
    const merged = mergeTaskFiles(null, file(record("T1")).replace(/\n/g, "\r\n"), file(record("T2")));
    expect(merged).toBe(file(record("T1"), record("T2")));
  });

  it("refuses two versions of one record", () => {
    expect(() => mergeTaskFiles(null, file(record("T1")), file(record("T1", "completed")))).toThrow("T1");
  });
});

describe("findSharedWork", () => {
  it("names shared files and imports of a file another branch changed", () => {
    const found = findSharedWork([
      { branch: "a", path: "src/price.ts", content: "export const price = 1;" },
      { branch: "a", path: "src/shared.ts", content: "" },
      { branch: "b", path: "src/cart/index.ts", content: "import { price } from \"../price\";" },
      { branch: "b", path: "src/other.ts", content: "import x from \"price\";" },
      { branch: "b", path: "src/shared.ts", content: "" }
    ]);
    expect(found).toEqual([
      "src/shared.ts was changed by a and b, in different places.",
      "src/cart/index.ts (b) uses src/price.ts, which a changed."
    ]);
  });
});
