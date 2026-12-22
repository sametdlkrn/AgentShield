/** "conditional" means the test is skipped only under a condition that is not evaluated here. */
export type CaseState = "active" | "conditional" | "skipped";

export interface TestCase {
  /** Suite titles and test title, joined with " > ". */
  name: string;
  state: CaseState;
  assertions: number;
  /** Test source without comments and with single spaces, so that formatting does not count as a change. */
  body: string;
}

export interface ParsedTests {
  cases: TestCase[];
  /** True when a test or suite is marked so that only it runs, for example it.only. */
  focused: boolean;
  /** Source lines outside the test cases, without comments and imports. */
  setup: string[];
}

interface Masked {
  /** Comments and string contents blanked out. Same length as the source. */
  code: string;
  /** Only comments blanked out. Same length as the source. */
  text: string;
}

const blank = (value: string) => value.replace(/[^\n]/g, " ");

function mask(source: string, python: boolean): Masked {
  let code = "";
  let text = "";
  let i = 0;
  const take = (length: number, kind: "code" | "comment" | "string") => {
    const part = source.slice(i, i + length);
    code += kind === "code" ? part : blank(part);
    text += kind === "comment" ? blank(part) : part;
    i += length;
  };
  /** End of a quoted string that starts at `start`, just after its closing quote. */
  const stringEnd = (start: number, quote: string): number => {
    let at = start + quote.length;
    while (at < source.length) {
      if (source[at] === "\\") {
        at += 2;
      } else if (source.startsWith(quote, at)) {
        return at + quote.length;
      } else if (quote === "`" && source.startsWith("${", at)) {
        at = templateExpressionEnd(at + 2);
      } else if (source[at] === "\n" && quote.length === 1 && quote !== "`") {
        return at;
      } else {
        at += 1;
      }
    }
    return source.length;
  };
  const templateExpressionEnd = (start: number): number => {
    let depth = 1;
    let at = start;
    while (at < source.length && depth > 0) {
      const char = source[at];
      if (char === "'" || char === "\"" || char === "`") {
        at = stringEnd(at, char);
        continue;
      }
      depth += char === "{" ? 1 : char === "}" ? -1 : 0;
      at += 1;
    }
    return at;
  };

  while (i < source.length) {
    const rest = source.slice(i, i + 3);
    const lineEnd = () => {
      const end = source.indexOf("\n", i);
      return (end === -1 ? source.length : end) - i;
    };
    if (python ? rest[0] === "#" : rest.startsWith("//")) {
      take(lineEnd(), "comment");
    } else if (!python && rest.startsWith("/*")) {
      const end = source.indexOf("*/", i + 2);
      take((end === -1 ? source.length : end + 2) - i, "comment");
    } else if (python && (rest === "\"\"\"" || rest === "'''")) {
      take(stringEnd(i, rest) - i, "string");
    } else if (rest[0] === "\"" || rest[0] === "'" || (!python && rest[0] === "`")) {
      take(stringEnd(i, rest[0]) - i, "string");
    } else if (!python && rest[0] === "/" && /(^|[=(,:[!&|?{};+\-*%<>~^]|\b(return|typeof|case|in|of))\s*$/.test(code.slice(-40))) {
      const literal = /^\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/.exec(source.slice(i, i + 2000));
      take(literal ? literal[0].length : 1, literal ? "string" : "code");
    } else {
      take(1, "code");
    }
  }
  return { code, text };
}

const squeeze = (value: string) => value.replace(/\s+/g, " ").trim();

/** Position just after the bracket that closes the one at `open`. */
function closeOf(code: string, open: number): number {
  let depth = 0;
  for (let at = open; at < code.length; at += 1) {
    if ("([{".includes(code[at])) depth += 1;
    if (")]}".includes(code[at])) depth -= 1;
    if (depth === 0) return at + 1;
  }
  return code.length;
}

function countAssertions(code: string): number {
  return (code.match(/(?<![\w$])(expect|assert\w*)(\s*\.\s*[\w$]+)*\s*\(|\.should\b|\bself\.(assert\w+|fail)\s*\(|(?<![\w$.])assert\s/g) ?? []).length;
}

/** Splits what is outside `ranges` into lines, leaving out imports. */
function setupLines(source: Masked, ranges: [number, number][]): string[] {
  let outside = source.text;
  for (const [start, end] of ranges) {
    outside = outside.slice(0, start) + blank(outside.slice(start, end)) + outside.slice(end);
  }
  return outside
    .replace(/^\s*import\s[^;]*?(from\s*)?["'][^"'\n]*["'];?/gm, "")
    .replace(/^\s*(from\s+\S+\s+)?import\s.*$/gm, "")
    .split("\n").map(squeeze).filter((line) => /\w/.test(line));
}

interface Block {
  start: number;
  end: number;
  title: string;
  isSuite: boolean;
  state: CaseState;
}

const JS_CALL = /(?<![\w$.])(describe|suite|context|it|test|xit|xtest|xdescribe|xcontext|fit|fdescribe)((?:\s*\.\s*[\w$]+)*)\s*(?=[(`<])/g;
const JS_MODIFIERS = new Set(["skip", "only", "todo", "each", "for", "skipIf", "runIf", "concurrent", "sequential", "shuffle", "fails", "failing", "fixme", "describe", "serial", "parallel"]);
const TITLE = /^\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/;

const worst = (states: CaseState[]): CaseState =>
  states.includes("skipped") ? "skipped" : states.includes("conditional") ? "conditional" : "active";

function parseJavaScript(source: string): ParsedTests {
  const masked = mask(source, false);
  const { code, text } = masked;
  const blocks: Block[] = [];
  let focused = false;

  for (const match of code.matchAll(JS_CALL)) {
    const word = match[1];
    const modifiers = match[2].split(".").map((item) => item.trim()).filter(Boolean);
    if (modifiers.some((item) => !JS_MODIFIERS.has(item))) {
      continue;
    }
    let open = match.index + match[0].length;
    if (code[open] === "<") {
      const paren = code.indexOf("(", open);
      if (paren === -1) continue;
      open = paren;
    }
    // it.each(table)("title", ...) and it.skipIf(condition)("title", ...) have the title in the second call.
    if (modifiers.some((item) => ["each", "for", "skipIf", "runIf"].includes(item))) {
      open = text[open] === "`" ? code.indexOf("(", open) : closeOf(code, open);
      while (open >= 0 && /\s/.test(code[open] ?? "")) open += 1;
    }
    if (code[open] !== "(") {
      continue;
    }
    const end = closeOf(code, open);
    const args = text.slice(open + 1, end - 1);
    const literal = TITLE.exec(args);
    const firstArgument = literal ? literal[2] : args.split(",")[0];
    if (!args.includes(",") && !modifiers.includes("todo")) {
      // Not a definition: test.skip() inside a test, or an unrelated function with the same name.
      continue;
    }
    if (!literal && modifiers.some((item) => item === "skip" || item === "fixme") && !/=>|function/.test(args)) {
      continue;
    }
    focused ||= modifiers.includes("only") || word.startsWith("f");
    const skipped = word.startsWith("x") || modifiers.some((item) => ["skip", "todo", "fixme"].includes(item));
    blocks.push({
      start: match.index,
      end,
      title: squeeze(firstArgument),
      isSuite: /describe|suite|context/.test(word) || modifiers.includes("describe"),
      state: skipped ? "skipped" : modifiers.some((item) => item === "skipIf" || item === "runIf") ? "conditional" : "active"
    });
  }

  const tests = blocks.filter((block) => !block.isSuite);
  const cases = tests.map((block): TestCase => {
    const parents = blocks.filter((other) => other.isSuite && other.start < block.start && other.end >= block.end);
    const inner = code.slice(block.start, block.end);
    const inside: CaseState[] = [
      // A skip in the first statement always applies. A later or conditional one may not.
      ...(/=>\s*\{\s*(return\s*;|(\w+\.)?skip\(\s*\)|(test|it|this|ctx|context|t)\.(skip|fixme)\(\s*\))/.test(inner) ? ["skipped" as const] : []),
      ...(/(?<=[\s;{(])(test|it|this|ctx|context|t)\s*\.\s*(skip|fixme)\s*\(/.test(inner.slice(4)) ? ["conditional" as const] : [])
    ];
    return {
      name: [...parents.map((parent) => parent.title), block.title].join(" > "),
      state: worst([block.state, ...parents.map((parent) => parent.state), ...inside]),
      assertions: countAssertions(inner),
      body: squeeze(text.slice(block.start, block.end).slice(text.slice(block.start, block.end).indexOf(block.title) + block.title.length))
    };
  });
  return { cases, focused, setup: setupLines(masked, tests.map((block) => [block.start, block.end])) };
}

function parsePython(source: string): ParsedTests {
  const masked = mask(source, true);
  const code = masked.code.split("\n");
  const text = masked.text.split("\n");
  const offsets: number[] = [];
  code.reduce((offset, line, index) => { offsets[index] = offset; return offset + line.length + 1; }, 0);
  const indent = (line: string) => line.length - line.trimStart().length;
  const markState = (marks: string): CaseState =>
    /\b(skipif|skipIf|skipUnless|xfail|expectedFailure)\b/.test(marks) ? "conditional" : /\bskip\b/.test(marks) ? "skipped" : "active";
  const fileState = markState(code.filter((line) => /^pytestmark\s*=/.test(line)).join("\n"));
  const suites: { title: string; end: number; state: CaseState }[] = [];
  const cases: TestCase[] = [];
  const ranges: [number, number][] = [];

  for (let line = 0; line < code.length; line += 1) {
    const definition = /^\s*(?:async\s+)?(def|class)\s+(\w+)/.exec(code[line]);
    if (!definition) continue;
    let first = line;
    while (first > 0 && indent(code[first - 1]) === indent(code[line]) && /^\s*(@|[)\]}])/.test(code[first - 1])) first -= 1;
    let end = line + 1;
    let bodyStarted = false;
    while (end < code.length) {
      const inside = !code[end].trim() || indent(code[end]) > indent(code[line]) || (!bodyStarted && /^\s*\)/.test(code[end]));
      if (!inside) break;
      bodyStarted ||= /:\s*$/.test(code[end - 1]);
      end += 1;
    }
    const state = markState(code.slice(first, line).join("\n"));
    while (suites.length && suites[suites.length - 1].end <= line) suites.pop();
    if (definition[1] === "class") {
      suites.push({ title: definition[2], end, state });
    } else if (/^test/.test(definition[2])) {
      const inner = code.slice(line, end).join("\n");
      const calledSkip = /\b(pytest\.skip|self\.skipTest)\s*\(/.test(inner);
      cases.push({
        name: [...suites.map((suite) => suite.title), definition[2]].join(" > "),
        state: worst([fileState, state, ...suites.map((suite) => suite.state), ...(calledSkip ? ["conditional" as const] : [])]),
        assertions: countAssertions(inner),
        body: squeeze(text.slice(first, end).join("\n").replace(definition[2], ""))
      });
      ranges.push([offsets[first], offsets[end] ?? source.length]);
      line = end - 1;
    }
  }
  return { cases, focused: false, setup: setupLines(masked, ranges) };
}

/** Reads the test cases of a JavaScript, TypeScript or Python file. Undefined for other languages. */
export function parseTestCases(file: string, content: string): ParsedTests | undefined {
  const source = content.replace(/\r\n?/g, "\n");
  if (/\.[cm]?[jt]sx?$/i.test(file)) return parseJavaScript(source);
  if (/\.py$/i.test(file)) return parsePython(source);
  return undefined;
}
