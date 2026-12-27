import path from "node:path";
import fs from "../utils/files";
import { userGit } from "../git/workingTree";
import { closeness } from "./testOrder";
import { CODE_FILE, isPackageManifest, isTestFile, isTestRelated } from "./testFiles";

export interface AffectedTests {
  /** Test files that changed or use changed code. The ones most likely to notice a mistake come first. */
  tests: string[];
  /** Changed program files that no test is known to use. */
  unused: string[];
  /** Test files with no known link to the change. */
  others: number;
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const PYTHON = /\.py$/i;
const SCRIPT_IMPORT = /\b(?:from|import|require|mock)\s*\(?\s*["'`]([^"'`\n]+)["'`]/g;
const PYTHON_FROM = /^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]*)/gm;
const PYTHON_IMPORT = /^[ \t]*import[ \t]+([^\n#]+)/gm;

const withoutExtension = (file: string) => file.replace(/(\.d)?\.[^./]+$/, "");

/** Finds project files by the end of their path, so that "@/lib/price" and "shop.price" work without reading any settings. */
class ProjectFiles {
  private readonly names: Set<string>;
  private readonly endings = new Map<string, string[]>();

  /** `packages` gives the folder of each package in the project. */
  constructor(files: string[], private readonly packages: ReadonlyMap<string, string>) {
    this.names = new Set(files);
    for (const file of files.filter((item) => SCRIPT.test(item) || PYTHON.test(item))) {
      const stem = withoutExtension(file);
      for (const name of new Set([stem, stem.replace(/\/(index|__init__)$/, "")])) {
        const parts = name.split("/");
        for (let start = 0; start < parts.length; start += 1) {
          const ending = parts.slice(start).join("/");
          this.endings.set(ending, [...(this.endings.get(ending) ?? []), file]);
        }
      }
    }
  }

  /** A path from the top of the project, with or without its extension. "a.js" may stand for "a.ts". */
  at(target: string): string[] {
    if (this.names.has(target)) return [target];
    const exact = (name: string) => (this.endings.get(name) ?? []).filter((file) => {
      const stem = withoutExtension(file);
      return stem === name || stem === `${name}/index` || stem === `${name}/__init__`;
    });
    const found = exact(target);
    return found.length ? found : exact(withoutExtension(target));
  }

  /** A package of this project that is imported by its own name, such as "@shop/core/price" in a project with many packages. */
  inPackage(name: string): string[] {
    const parts = name.split("/");
    const length = name.startsWith("@") ? 2 : 1;
    const folder = this.packages.get(parts.slice(0, length).join("/"));
    if (folder === undefined) return [];
    const rest = parts.slice(length).join("/");
    for (const inner of ["", "src", "lib"]) {
      const found = this.at(path.posix.join(folder, inner, rest));
      if (found.length) return found;
    }
    return [];
  }

  endingWith(name: string): string[] {
    return this.endings.get(name) ?? this.endings.get(withoutExtension(name)) ?? [];
  }
}

function scriptImports(file: string, source: string, project: ProjectFiles): string[] {
  return [...source.matchAll(SCRIPT_IMPORT)].flatMap(([, name]) => name.startsWith(".")
    ? project.at(path.posix.join(path.posix.dirname(file), name))
    : [...project.inPackage(name), ...project.endingWith(name.replace(/^[@~#][^/]*\//, ""))]);
}

async function packageFolders(root: string, files: string[]): Promise<Map<string, string>> {
  const named = await Promise.all(files.filter(isPackageManifest).map(async (file) => {
    const name: unknown = (await fs.readJson(path.join(root, file)).catch(() => undefined))?.name;
    return typeof name === "string" ? [[name, path.posix.dirname(file)] as const] : [];
  }));
  return new Map(named.flat());
}

function pythonImports(file: string, source: string, project: ProjectFiles): string[] {
  const found: string[] = [];
  const names = (list: string) => list.replace(/[()]/g, "").split(",").map((item) => item.trim().split(/\s+/)[0]).filter(Boolean);
  for (const [, dots, module, imported] of source.matchAll(PYTHON_FROM)) {
    const folder = dots ? path.posix.join(path.posix.dirname(file), ...Array<string>(dots.length - 1).fill("..")) : "";
    const base = path.posix.join(folder, module.replace(/\./g, "/"));
    const look = (name: string) => (dots ? project.at(name) : project.endingWith(name));
    // What is imported may be a file of its own.
    found.push(...look(base), ...names(imported).flatMap((name) => look(path.posix.join(base, name))));
  }
  for (const [, list] of source.matchAll(PYTHON_IMPORT)) {
    found.push(...names(list).flatMap((name) => project.endingWith(name.replace(/\./g, "/"))));
  }
  return found;
}

/** Everything that can be reached from `start`, without `start` itself unless something leads back to it. */
function reach(start: string, links: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const seen = new Set<string>();
  const open = [start];
  while (open.length) {
    for (const next of links.get(open.pop()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        open.push(next);
      }
    }
  }
  return seen;
}

/**
 * Follows the imports in JavaScript, TypeScript and Python files from the changed files to the tests. It reads the
 * text only, so it can miss a link, such as a test that starts the finished program. It is a guess about where to look
 * first, and never a reason to leave the other tests out for good. `base` is the commit from before the change.
 */
export async function findAffectedTests(root: string, changedPaths: string[], base: string | null = null): Promise<AffectedTests> {
  const listed = (await userGit(root)(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
  const present = new Set((await Promise.all([...new Set([...listed, ...changedPaths])]
    .map(async (file) => ((await fs.lstat(path.join(root, file)).catch(() => undefined))?.isFile() ? [file] : [])))).flat());
  const files = [...present].sort();
  const project = new ProjectFiles(files, await packageFolders(root, files));
  const testSources = new Map<string, string>();
  const imports = new Map<string, Set<string>>();
  const users = new Map<string, Set<string>>();
  await Promise.all(files.filter((file) => SCRIPT.test(file) || PYTHON.test(file)).map(async (file) => {
    const source = await fs.readFile(path.join(root, file), "utf8");
    if (isTestFile(file)) testSources.set(file, source);
    const found = SCRIPT.test(file) ? scriptImports(file, source, project) : pythonImports(file, source, project);
    // pytest loads these by itself, for every test below their folder.
    const loaded = PYTHON.test(file) && isTestFile(file)
      ? files.filter((item) => path.posix.basename(item) === "conftest.py" && (path.posix.dirname(item) === "." || file.startsWith(`${path.posix.dirname(item)}/`)))
      : [];
    imports.set(file, new Set([...found, ...loaded].filter((item) => item !== file)));
  }));
  for (const [file, targets] of imports) {
    for (const target of targets) users.set(target, (users.get(target) ?? new Set()).add(file));
  }

  const changed = changedPaths.filter((file) => present.has(file));
  const affected = new Set(changed.filter(isTestFile));
  const unused: string[] = [];
  const changedCode = changed.filter((file) => !isTestFile(file));
  for (const file of changedCode) {
    const tests = [...reach(file, users)].filter(isTestFile);
    tests.forEach((test) => affected.add(test));
    if (!tests.length && CODE_FILE.test(file) && !isTestRelated(file)) unused.push(file);
  }
  const close = await closeness(root, changedCode, base, new Map([...affected].map((test) => [test, testSources.get(test) ?? ""])));
  // Among equally close ones, a test that uses few files usually needs less time than one that loads the whole project.
  const order = new Map([...affected].map((test) => [test, [changed.includes(test) ? 0 : 1, -close.get(test)!, reach(test, imports).size]]));
  const compare = (a: string, b: string) => order.get(a)!.map((value, index) => value - order.get(b)![index]).find(Boolean) ?? a.localeCompare(b);
  return {
    tests: [...affected].sort(compare),
    unused: unused.sort(),
    others: files.filter((file) => isTestFile(file) && !affected.has(file)).length
  };
}
