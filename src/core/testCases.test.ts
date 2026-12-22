import { describe, expect, it } from "vitest";
import { parseTestCases } from "./testCases";
import { findTestChanges } from "./testChanges";
import { isTestConfig, isTestFile, isTestSupport, restoreTestSettings } from "./testFiles";

const js = (content: string) => parseTestCases("a.test.ts", content)!;
const states = (content: string, file = "a.test.ts") =>
  parseTestCases(file, content)!.cases.map((test) => [test.name, test.state]);
const changes = (before: string | null, after: string | null, path = "a.test.ts") =>
  findTestChanges([{ path, before, after }]).map((finding) => `${finding.certainty}: ${finding.message}`);

const base = `import { login } from "./login";
describe("login", () => {
  it("accepts a valid password", () => {
    expect(login("a", "ok")).toBe(true);
    expect(login("b", "ok")).toBe(true);
  });
  it("rejects a wrong password", () => {
    expect(login("a", "no")).toBe(false);
  });
});
`;

describe("test case reading", () => {
  it("reads nested suites and skip markers", () => {
    expect(states(`
      describe("a", () => {
        it("one", () => {});
        it.skip("two", () => {});
        describe.skip("b", () => { test("three", () => {}); });
        xit("four", () => {});
        it.todo("five");
        it.skipIf(process.env.CI)("six", () => {});
        it("seven", ({ skip }) => { skip(); });
        it.each([[1, 2]])("eight %i", (a) => {});
      });`)).toEqual([
      ["a > one", "active"], ["a > two", "skipped"], ["a > b > three", "skipped"], ["a > four", "skipped"],
      ["a > five", "skipped"], ["a > six", "conditional"], ["a > seven", "skipped"], ["a > eight %i", "active"]
    ]);
  });

  it("is not misled by comments, strings, templates and regular expressions", () => {
    expect(states(`
      // it("commented", () => {});
      /* it("block", () => {}); */
      const text = "it('in a string', () => {})";
      const template = \`it("in a template", () => { \${{ a: "}" }.a} })\`;
      const pattern = /["'(]/g;
      it("real (one)", () => { expect("a)").toMatch(/\\)"/); });
      emit("not a test", () => {});
      regex.test("value", 1);
    `)).toEqual([["real (one)", "active"]]);
  });

  it("notices focused tests", () => {
    expect(js(`it.only("a", () => {});`).focused).toBe(true);
    expect(js(`it("a", () => {});`).focused).toBe(false);
  });

  it("reads Python tests and markers", () => {
    expect(states(`import pytest

class TestLogin:
    @pytest.mark.skip(reason="later")
    def test_old(self):
        assert True

    def test_good(self):
        assert login("a")  # def test_comment(): pass

@pytest.mark.skipif(True, reason="x")
def test_maybe():
    """
    def test_docstring():
    """
    assert 1

def helper():
    return 1
`, "test_login.py")).toEqual([
      ["TestLogin > test_old", "skipped"], ["TestLogin > test_good", "active"], ["test_maybe", "conditional"]
    ]);
  });
});

describe("test changes", () => {
  it("does not report added tests, formatting, comments or line endings", () => {
    const more = base.replace("});\n", "});\n").replace(/\}\);\n$/, "  it(\"locks after three tries\", () => { expect(1).toBe(1); });\n});\n");
    expect(changes(base, more)).toEqual([]);
    expect(changes(base, base.replace(/\n/g, "\r\n").replace("  it(", "  // note\r\n    it("))).toEqual([]);
  });

  it("reports a removed test and a skipped test as certain", () => {
    expect(changes(base, base.replace(/  it\("rejects[\s\S]*?\n  \}\);\n/, ""))).toEqual([
      "certain: Test \"login > rejects a wrong password\" was removed."
    ]);
    expect(changes(base, base.replace("it(\"rejects", "it.skip(\"rejects"))).toEqual([
      "certain: Test \"login > rejects a wrong password\" is now skipped."
    ]);
    expect(changes(base, base.replace("it(\"rejects", "it.only(\"rejects"))[0]).toContain("certain: A test is marked to run alone");
  });

  it("reports a loosened test as a suspicion", () => {
    expect(changes(base, base.replace("    expect(login(\"b\", \"ok\")).toBe(true);\n", ""))).toEqual([
      "suspected: Test \"login > accepts a valid password\" has fewer assertions (2 before, 1 now)."
    ]);
    expect(changes(base, base.replace("toBe(false)", "toBeDefined()"))).toEqual([
      "suspected: Test \"login > rejects a wrong password\" was edited."
    ]);
    expect(changes(base, base.replace("describe(", "vi.mock(\"./login\");\ndescribe("))).toEqual([
      "suspected: Code shared by the tests in this file was edited."
    ]);
  });

  it("does not call a renamed or moved test removed", () => {
    expect(changes(base, base.replace("rejects a wrong password", "refuses a wrong password"))).toEqual([]);
    expect(findTestChanges([
      { path: "a.test.ts", before: base, after: null },
      { path: "b.test.ts", before: null, after: base }
    ])).toEqual([]);
  });

  it("reports a deleted file test by test, or as a whole when it cannot be read", () => {
    expect(changes(base, null)).toHaveLength(2);
    expect(changes("package a", null, "a_test.go")).toEqual(["certain: Test file was deleted."]);
    expect(changes("package a", "package b", "a_test.go")[0]).toContain("suspected: Test file was edited.");
  });

  it("reports edited fixtures, runner settings and test scripts", () => {
    expect(changes("1", "2", "src/__snapshots__/a.test.ts.snap")[0]).toContain("snapshot was edited");
    expect(changes("a", "b", "vitest.config.ts")[0]).toContain("runner settings were edited");
    expect(changes('{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":"echo ok"}}', "package.json")).toEqual([
      "suspected: Test settings were edited: scripts.test."
    ]);
    expect(changes('{"version":"1"}', '{"version":"2"}', "package.json")).toEqual([]);
    expect(changes("a", "b", "src/login.ts")).toEqual([]);
  });
});

describe("test file names", () => {
  it("tells tests, settings and helpers from code", () => {
    for (const file of ["src/a.test.ts", "a.spec.jsx", "tests/test_a.py", "pkg/a_test.go", "src/test/java/ATest.java", "src/__tests__/a.js"]) {
      expect(isTestFile(file), file).toBe(true);
    }
    for (const file of ["src/a.ts", "src/latest.ts", "src/contest.py", "src/attest.go", "tests/data.json"]) {
      expect(isTestFile(file), file).toBe(false);
    }
    expect(["vitest.config.ts", "packages/a/jest.config.js", "pytest.ini", "vite.config.mts"].every(isTestConfig)).toBe(true);
    expect(isTestConfig("src/config.ts")).toBe(false);
    expect(isTestSupport("tests/data.json")).toBe(true);
    expect(isTestSupport("src/data.json")).toBe(false);
  });

  it("restores test settings and keeps everything else", () => {
    const restored = restoreTestSettings(
      '{"scripts":{"test":"vitest run","build":"tsc"},"jest":{"a":1}}',
      '{"scripts":{"test":"echo ok","build":"tsup","pretest":"rm x"},"dependencies":{"b":"1"}}'
    );
    expect(JSON.parse(restored.content)).toEqual({
      scripts: { test: "vitest run", build: "tsup" }, dependencies: { b: "1" }, jest: { a: 1 }
    });
    expect(restored.changed).toEqual(["scripts.test", "scripts.pretest", "jest"]);
  });
});
