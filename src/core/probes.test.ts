import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { probeFile } from "./probes";

const every = (source: string) => new Set(source.split("\n").map((_, index) => index + 1));

/** Runs the changed source and returns its result with the places that did not run. */
function run(source: string, lines: number[] | Set<number> = every(source), context: Record<string, unknown> = {}) {
  const probed = probeFile("file.js", source, new Set(lines), "ran", "hits.add(n)");
  const hits = new Set<number>();
  const result = runInNewContext(probed?.code ?? source, { ...context, hits });
  return {
    result,
    unrun: (probed?.unrun(hits) ?? []).map((place) => `${place.startLine}-${place.endLine}${place.wholeLine ? "" : " part"}: ${place.detail}`)
  };
}

describe("probeFile", () => {
  it("lists a function that is never called, without its unchanged lines", () => {
    const source = "function used() {\n  return 1;\n}\nfunction idle() {\n  const a = 1;\n\n  return a;\n}\nresult = used();";
    expect(run(source, every(source), { result: 0 }).unrun).toEqual(["4-7: function idle() {"]);
    expect(run(source, [7], { result: 0 }).unrun).toEqual(["7-7: return a;"]);
    expect(run(source, [2], { result: 0 }).unrun).toEqual([]);
  });

  it("asks for both outcomes of a changed condition, also when only the condition changed", () => {
    const source = (value: number) => `const f = (x) => {\n  if (x > 5)\n    return "high";\n  return "low";\n};\nf(${value});`;
    expect(run(source(9), [2]).unrun).toEqual(["2-2 part: \"x > 5\" was never false"]);
    expect(run(source(1), [2]).unrun).toEqual(["2-2 part: \"x > 5\" was never true"]);
    expect(run(source(1), [4]).unrun).toEqual([]);
    const both = "const f = (x) => { if (x > 5) return 1; return 0; };\nf(1);\nf(9);";
    expect(run(both).unrun).toEqual([]);
  });

  it("finds the part of a line that did not run", () => {
    expect(run("const f = (x) => x ? 0 : 7;\nf(0);").unrun).toEqual(["1-1 part: 0"]);
    expect(run("const f = (x, y = 3) => x && y;\nf(0, 1);").unrun).toEqual(["1-1 part: 3", "1-1 part: y"]);
    expect(run("for (const x of []) { x.y(); }").unrun).toEqual(["1-1 part: x.y();"]);
  });

  it("looks inside classes and joins neighbouring lines", () => {
    const source = "class A {\n  b = 1;\n  c = () => 2;\n  d() {\n    const e = 3;\n    return e;\n  }\n}\nresult = new A().b;\nif (result > 1) {\n  result = 4;\n\n  result = 5;\n}";
    expect(run(source, every(source), { result: 0 }).unrun).toEqual([
      "3-3 part: () => 2", "4-6: d() {", "11-13: result = 4;"
    ]);
    expect(run(source, [5, 6], { result: 0 }).unrun).toEqual(["5-6: const e = 3;"]);
  });

  it("keeps the behavior of nested and unusual code", () => {
    const source = `"use strict"
const out = []
class Base { constructor(a) { this.a = a } }
class Child extends Base { b = this.a + 1; constructor(a) { super(a); out.push(this.b) } }
new Child(1)
if (out[0]) if (out[5]) out.push("no"); else out.push("inner")
else out.push("outer")
label: for (let i = 0; i < 3; i++) { for (;;) { if (i === 1) break label; continue label } }
switch (out.length) { case 1: case 2: out.push("two"); break; default: out.push("other") }
try { null.x } catch { out.push("caught") }
const strict = function () { "use strict"; return this === undefined }
out.push(strict(), (() => ({ a: 1 }))().a)
const { d = 4 } = {}
let e; e ??= d
do out.push(e); while (false)
out.join()`;
    expect(run(source, []).result).toBe("2,inner,two,caught,true,1,4");
    expect(run(source).result).toBe("2,inner,two,caught,true,1,4");
  });

  it("ignores types, imports, comments and brackets", () => {
    const source = "import { a } from \"./a\";\n// note\ninterface A { b: string }\ntype B = A | null;\ndeclare const c: B;\nexport function f(x: string): void;\nexport type { A };\n";
    expect(probeFile("a.ts", source, every(source), "ran", "")).toBeUndefined();
    expect(probeFile("a.ts", "const a = {\n};\n", new Set([2]), "ran", "")).toBeUndefined();
  });

  it("reads JSX, TypeScript and Flow, and keeps the first line of a script first", () => {
    const jsx = probeFile("a.tsx", "export const A = ({ on }: { on: boolean }) => <p>{on && <b>x</b>}</p>;", new Set([1]), "ran", "")!;
    expect(jsx.code).toContain("on && (ran(");
    expect(probeFile("a.js", "// @flow\nconst a = (b: ?string): number => 1;", new Set([2]), "ran", "")).toBeDefined();
    expect(probeFile("a.js", "#!/usr/bin/env node\nstart();", new Set([2]), "ran", "")!.code.startsWith("#!/usr/bin/env node\n/*")).toBe(true);
    expect(() => probeFile("a.ts", "const = ;", new Set([1]), "ran", "")).toThrow();
  });
});
