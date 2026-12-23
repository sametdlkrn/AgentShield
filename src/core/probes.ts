import { parse, ParserOptions, ParserPlugin } from "@babel/parser";

/** A place in the source that did not run although one of its lines changed. */
export interface UnrunPlace {
  startLine: number;
  endLine: number;
  /** False when another part of the first line did run. */
  wholeLine: boolean;
  detail: string;
}

export interface ProbedFile {
  /** The source with calls that report which of the changed places ran. */
  code: string;
  /** Compares the reported numbers with the changed places. */
  unrun(hits: ReadonlySet<number>): UnrunPlace[];
}

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

interface Token {
  type: { label: string } | string;
  start: number;
  end: number;
  loc: { start: { line: number }; end: { line: number } };
}

/** A part of the code that runs as a whole or not at all, apart from the regions inside it. */
interface Region {
  id: number;
  start: number;
  end: number;
  parent: Region | null;
  /** Text added before and after the code. `closing` counts up from the inside out. */
  open: { at: number; text: string }[];
  close: { at: number; text: string; order: number }[];
}

/** A condition and what it leads to. When the condition changed, every outcome counts as changed. */
interface Outcome {
  start: number;
  end: number;
  region: Region;
  missed: string;
}

const isNode = (value: unknown): value is Node => typeof (value as Node | null)?.type === "string" && typeof (value as Node).start === "number";
const asNode = (value: unknown): Node | null => (isNode(value) ? value : null);
const asNodes = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : []);

/** TypeScript and Flow syntax that still exists when the program runs. Everything else of it is only for the type checker. */
const RUNTIME_TYPESCRIPT = new Set([
  "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "TSInstantiationExpression", "TSParameterProperty",
  "TSEnumDeclaration", "TSEnumBody", "TSEnumMember", "TSModuleDeclaration", "TSModuleBlock", "TSExportAssignment", "TypeCastExpression"
]);
const TYPE_ONLY = /^(TS|Type|Interface|Declare|Opaque)|TypeAnnotation$/;
const FUNCTION = /^(Function(Declaration|Expression)|ArrowFunctionExpression|ObjectMethod|Class(Private)?Method)$/;
const LOOP = /^(For|ForIn|ForOf|While|DoWhile)Statement$/;

function runsNothing(node: Node): boolean {
  return (TYPE_ONLY.test(node.type) && !RUNTIME_TYPESCRIPT.has(node.type))
    || node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration"
    || (node.type === "ExportNamedDeclaration" && !node.declaration)
    || node.declare === true || node.abstract === true;
}

function parseSource(file: string, source: string) {
  const typescript = /\.[cm]?ts$/i.test(file);
  const attempts: ParserPlugin[][] = /\.[cm]?tsx?$/i.test(file)
    ? [typescript ? ["typescript"] : ["typescript", "jsx"]]
    : [["jsx"], ["jsx", "flow"]];
  const options: ParserOptions = {
    sourceType: "unambiguous", tokens: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowSuperOutsideMethod: true
  };
  let failure: unknown;
  for (const plugins of attempts) {
    try {
      return parse(source, { ...options, plugins: [...plugins, "decorators-legacy"] });
    } catch (error) {
      failure ??= error;
    }
  }
  throw failure;
}

class Regions {
  readonly all: Region[] = [];
  readonly outcomes: Outcome[] = [];
  /** Code without any effect when the program runs. */
  readonly inert: { start: number; end: number }[] = [];
  private closing = 0;

  constructor(private readonly source: string, private readonly name: string) {}

  private add(start: number, end: number, parent: Region | null): Region {
    const region: Region = { id: this.all.length, start, end, parent, open: [], close: [] };
    this.all.push(region);
    return region;
  }

  private call(region: Region): string {
    return `${this.name}(${region.id})`;
  }

  private close(region: Region, at: number, text: string): void {
    region.close.push({ at, text, order: this.closing++ });
  }

  private children(node: Node, parent: Region | null, skip: unknown[] = []): void {
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "extra" || /[cC]omments$/.test(key) || key === "tokens" || key === "errors") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child) && !skip.includes(child)) this.visit(child, parent);
      }
    }
  }

  private statements(nodes: Node[], parent: Region | null): void {
    for (const node of nodes) {
      const declared = /^Export(Named|Default)Declaration$/.test(node.type) ? asNode(node.declaration) ?? node : node;
      // A function exists before its line is reached, so only its calls count.
      if (runsNothing(node) || runsNothing(declared) || /^(FunctionDeclaration|EmptyStatement|BlockStatement)$/.test(declared.type)) {
        this.visit(node, parent);
        continue;
      }
      const start = Math.min(node.start, ...[...asNodes(node.decorators), ...asNodes(declared.decorators)].map((item) => item.start));
      const region = this.add(start, node.end, parent);
      region.open.push({ at: start, text: `${this.call(region)};` });
      this.visit(node, region);
    }
  }

  /** A value that is only computed in some cases. */
  private value(node: Node, parent: Region | null, start = node.start, end = node.end): Region {
    const region = this.add(start, end, parent);
    region.open.push({ at: node.start, text: `(${this.call(region)},` });
    this.visit(node, region);
    this.close(region, node.end, ")");
    return region;
  }

  /** The body of an if, else or loop. */
  private body(node: Node, parent: Region | null): Region {
    const region = this.add(node.start, node.end, parent);
    if (node.type === "BlockStatement") {
      region.open.push({ at: node.start + 1, text: `${this.call(region)};` });
      this.visit(node, region);
    } else {
      region.open.push({ at: node.start, text: `{${this.call(region)};` });
      this.visit(node, region);
      this.close(region, node.end, "}");
    }
    return region;
  }

  private functionLike(node: Node, parent: Region | null, derived: boolean): void {
    const body = asNode(node.body);
    if (!body) {
      this.inert.push(node);
      return;
    }
    const region = this.add(node.start, node.end, parent);
    if (body.type !== "BlockStatement") {
      region.open.push({ at: body.start, text: `(${this.call(region)},` });
    } else {
      // Directives such as "use server" must stay first, and super() must run before anything else.
      const superCall = derived && node.kind === "constructor"
        ? asNodes(body.body).find((item) => asNode(asNode(item.expression)?.callee)?.type === "Super")
        : undefined;
      const first = superCall ?? asNodes(body.directives).at(-1);
      region.open.push({ at: first?.end ?? body.start + 1, text: `${first ? ";" : ""}${this.call(region)};` });
    }
    this.children(node, region);
    if (body.type !== "BlockStatement") this.close(region, body.end, ")");
  }

  private outcome(condition: Node, region: Region, missed: string): void {
    this.outcomes.push({ start: condition.start, end: condition.end, region, missed });
  }

  visit(node: Node, parent: Region | null, derived = false): void {
    if (runsNothing(node)) {
      this.inert.push(node);
      return;
    }
    const text = (part: Node) => `"${shorten(this.source.slice(part.start, part.end))}"`;
    if (/^(Program|BlockStatement|StaticBlock|TSModuleBlock)$/.test(node.type)) {
      this.statements(asNodes(node.body), parent);
    } else if (FUNCTION.test(node.type)) {
      this.functionLike(node, parent, derived);
    } else if (/^Class(Declaration|Expression)$/.test(node.type)) {
      const body = asNode(node.body);
      this.children(node, parent, [body]);
      for (const member of asNodes(body?.body)) this.visit(member, parent, Boolean(node.superClass));
    } else if (/^Class(Private|Accessor)?Property$/.test(node.type)) {
      const value = asNode(node.value);
      this.children(node, parent, [value]);
      if (!value) this.inert.push(node);
      else if (FUNCTION.test(value.type)) this.visit(value, parent);
      else this.value(value, parent, node.start, node.end);
    } else if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
      const isStatement = node.type === "IfStatement";
      const [test, yes, no] = [asNode(node.test)!, asNode(node.consequent)!, asNode(node.alternate)];
      this.visit(test, parent);
      this.outcome(test, isStatement ? this.body(yes, parent) : this.value(yes, parent), `${text(test)} was never true`);
      const never = `${text(test)} was never false`;
      if (no) {
        this.outcome(test, isStatement ? this.body(no, parent) : this.value(no, parent), never);
      } else {
        const region = this.add(node.end, node.end, parent);
        this.close(region, yes.end, ` else {${this.call(region)};}`);
        this.outcome(test, region, never);
      }
    } else if (node.type === "LogicalExpression" || (node.type === "AssignmentExpression" && /^(&&|\|\||\?\?)=$/.test(String(node.operator)))) {
      const [left, right] = [asNode(node.left)!, asNode(node.right)!];
      this.visit(left, parent);
      this.outcome(left, this.value(right, parent), `${text(right)} was never reached`);
    } else if (node.type === "AssignmentPattern") {
      const right = asNode(node.right)!;
      this.children(node, parent, [right]);
      this.value(right, parent);
    } else if (LOOP.test(node.type)) {
      const body = asNode(node.body)!;
      this.children(node, parent, [body]);
      const region = this.body(body, parent);
      const condition = asNode(node.test) ?? asNode(node.right);
      if (condition) this.outcome(condition, region, `the loop over ${text(condition)} was never entered`);
    } else if (node.type === "SwitchCase") {
      const region = this.add(node.start, node.end, parent);
      const [test, consequent] = [asNode(node.test), asNodes(node.consequent)];
      const colon = consequent[0]?.start ?? node.end;
      region.open.push({ at: colon, text: `${this.call(region)};` });
      if (test) this.visit(test, region);
      this.statements(consequent, region);
    } else if (node.type === "CatchClause") {
      const region = this.add(node.start, node.end, parent);
      region.open.push({ at: asNode(node.body)!.start + 1, text: `${this.call(region)};` });
      this.children(node, region);
    } else {
      this.children(node, parent);
    }
  }
}

function shorten(code: string): string {
  const line = code.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/** Brackets and separators say nothing about whether a line ran. */
const PUNCTUATION = /^([{}()[\];,]|\?\.|=>|<\/?|\/?>|else|try|finally)$/;

/**
 * Adds a call to each changed place of a JavaScript or TypeScript file, without changing what the code does.
 * `report` is the body of the function those calls run; it gets the number of the place as `n`.
 * Throws when the file cannot be parsed. Undefined when no changed line holds code that runs.
 */
export function probeFile(file: string, source: string, changedLines: ReadonlySet<number>, name: string, report: string): ProbedFile | undefined {
  const parsed = parseSource(file, source);
  const regions = new Regions(source, name);
  regions.visit(parsed.program as unknown as Node, null);

  const changed = ((parsed.tokens ?? []) as Token[]).filter((token) => {
    if (typeof token.type === "string" || token.start === token.end || PUNCTUATION.test(source.slice(token.start, token.end))) return false;
    // Template and JSX text can span lines.
    for (let line = token.loc.start.line; line <= token.loc.end.line; line += 1) {
      if (changedLines.has(line)) return source.slice(token.start, token.end).trim() !== "";
    }
    return false;
  });
  const inside = (token: Token, range: { start: number; end: number }) => token.start >= range.start && token.end <= range.end;
  const places = changed.filter((token) => !regions.inert.some((range) => inside(token, range))).flatMap((token) => {
    const region = regions.all.reduce<Region | undefined>((best, item) =>
      inside(token, item) && (!best || item.start > best.start || (item.start === best.start && item.end <= best.end)) ? item : best, undefined);
    return region ? [{ token, region }] : [];
  });
  const outcomes = regions.outcomes.filter((outcome) => places.some(({ token }) => inside(token, outcome)));
  const needed = new Set([...places.map(({ region }) => region), ...outcomes.map(({ region }) => region)]);
  if (!needed.size) {
    return undefined;
  }

  return {
    code: insertCalls(source, [...needed].sort((a, b) => a.id - b.id), name, report),
    unrun: (hits) => findUnrun(source, places, outcomes, needed, hits)
  };
}

function insertCalls(source: string, regions: Region[], name: string, report: string): string {
  // At one position everything that ends there comes before everything that starts there.
  const insertions = [
    ...regions.flatMap((region) => region.close).sort((a, b) => a.order - b.order),
    ...regions.flatMap((region) => region.open)
  ].map((item, index) => ({ ...item, index })).sort((a, b) => a.at - b.at || a.index - b.index);
  let code = "";
  let position = 0;
  for (const { at, text } of insertions) {
    code += source.slice(position, at) + text;
    position = at;
  }
  code += source.slice(position);

  // The calls are not part of the project, so its type checker and linter should not judge them.
  const notes = "/* eslint-disable */ // @ts-nocheck\n";
  const firstLine = /^\uFEFF?(#!.*\r?\n)?/.exec(code)![0];
  return `${firstLine}${notes}${code.slice(firstLine.length)}\n;function ${name}(n){${report}}\n`;
}

function findUnrun(
  source: string,
  places: { token: Token; region: Region }[],
  outcomes: Outcome[],
  needed: ReadonlySet<Region>,
  hits: ReadonlySet<number>
): UnrunPlace[] {
  const missed = (region: Region) => needed.has(region) && !hits.has(region.id);
  /** The largest place around this one that did not run, so that its parts are not listed one by one. */
  const outermost = (region: Region): Region => {
    let result = region;
    for (let item = region.parent; item; item = item.parent) {
      if (missed(item)) result = item;
    }
    return result;
  };
  const ranOnLine = new Set(places.filter(({ region }) => !missed(region)).map(({ token }) => token.loc.start.line));
  const unrun = new Map<Region, Token[]>();
  for (const { token, region } of places.filter((place) => missed(place.region))) {
    const key = outermost(region);
    unrun.set(key, [...(unrun.get(key) ?? []), token]);
  }

  const found = [...unrun].map(([region, tokens]): UnrunPlace & { at: number } => {
    const startLine = tokens[0].loc.start.line;
    const lineStart = source.lastIndexOf("\n", tokens[0].start) + 1;
    const from = region.start >= lineStart ? region.start : tokens[0].start;
    const lineEnd = source.indexOf("\n", tokens[0].start);
    const end = Math.min(region.end, lineEnd === -1 ? source.length : lineEnd);
    return {
      at: tokens[0].start,
      startLine,
      endLine: tokens[tokens.length - 1].loc.end.line,
      wholeLine: !ranOnLine.has(startLine),
      detail: shorten(source.slice(from, end))
    };
  });
  for (const { start, region, missed: detail } of outcomes) {
    // Nothing new when the condition itself did not run, or when its outcome is listed above.
    if (!missed(region) || unrun.has(outermost(region)) || (region.parent && missed(outermost(region.parent)))) continue;
    const line = source.slice(0, start).split("\n").length;
    found.push({ at: start, startLine: line, endLine: line, wholeLine: false, detail });
  }

  const lines = new Set(places.map(({ token }) => token.loc.start.line));
  const merged: UnrunPlace[] = [];
  for (const { at: _, ...place } of found.sort((a, b) => a.at - b.at)) {
    const last = merged.at(-1);
    const codeBetween = last && [...lines].some((line) => line > last.endLine && line < place.startLine);
    if (last && last.wholeLine && place.wholeLine && !codeBetween && place.startLine - last.endLine <= 3) {
      last.endLine = Math.max(last.endLine, place.endLine);
    } else {
      merged.push(place);
    }
  }
  return merged;
}
