import os from "node:os";
import path from "node:path";
import fs from "../utils/files";
import { projectAtCommit } from "../git/lineChanges";
import { withHonestGit } from "../git/workingTree";
import { PythonTests, readWithPython } from "./pythonLines";
import type { ReportCheck } from "./report";
import { isTestRelated } from "./testFiles";
import { AgentTask } from "./types";

/** Files that tell what a clean installation gets. Install steps in a Dockerfile or a conda file count too. */
const MANIFESTS = /(^|\/)([^/]*requirements[^/]*\.(txt|in)|requirements\/[^/]+\.(txt|in)|pyproject\.toml|pipfile|setup\.(py|cfg)|environment[^/]*\.ya?ml|pixi\.toml|dockerfile[^/]*|[^/]+\.dockerfile)$/i;

interface UndeclaredImport {
  module: string;
  /** Installed packages that provide it. Empty when none does. */
  packages: string[];
  file: string;
  line: number;
}

export interface ImportComparison {
  check?: ReportCheck;
  notCovered: string[];
}

/** Names that can be imported from the project itself: files and folders that are not inside a package. */
function ownModules(files: string[]): string[] {
  const packages = new Set(files.filter((file) => /(^|\/)__init__\.py$/.test(file)).map((file) => path.posix.dirname(file)));
  const names = new Set<string>();
  for (const file of files.filter((item) => item.endsWith(".py"))) {
    const parts = file.split("/");
    parts.forEach((part, index) => {
      if (!packages.has(parts.slice(0, index).join("/"))) names.add(part.replace(/\.py$/, ""));
    });
  }
  return [...names];
}

/** The project's own Python, when no test run showed which one is used. */
async function findPython(root: string): Promise<string | undefined> {
  for (const folder of [".venv", "venv"]) {
    for (const file of ["bin/python", "Scripts/python.exe"]) {
      const target = path.join(root, folder, file);
      if (await fs.pathExists(target)) return target;
    }
  }
  return undefined;
}

/**
 * Packages the changed code imports for the first time, although no dependency file lists them. They work here because
 * they happen to be installed. In a clean installation the program would stop at the import.
 */
export async function compareImports(root: string, task: AgentTask, changedPaths: string[], tests: PythonTests | undefined): Promise<ImportComparison> {
  const files = changedPaths.filter((file) => /\.py$/i.test(file) && !isTestRelated(file));
  const base = task.baseCommit;
  if (!base || !files.length) {
    return { notCovered: [] };
  }
  const unknown = (reason: string): ImportComparison =>
    ({ notCovered: [`Whether a clean installation has every package that the changed Python code imports. ${reason}`] });
  const executable = tests?.executable ?? await findPython(root);
  if (!executable) {
    return unknown("AgentShield did not see which Python runs this project.");
  }

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-imports-"));
  try {
    const { found, manifests } = await withHonestGit(root, async (git, _ordinary, topLevel) => {
      const { prefix, repositoryFiles } = await projectAtCommit(git, topLevel, root, base);
      const present: string[] = [];
      for (const file of new Set([...repositoryFiles.map((item) => path.posix.relative(prefix, item)), ...changedPaths])) {
        if ((/\.py$/i.test(file) || MANIFESTS.test(file)) && await fs.pathExists(path.join(root, file))) present.push(file);
      }
      // Exits with 1 when nothing matches.
      const lines = await git(["grep", "-I", "-E", "^[[:space:]]*(import|from)[[:space:]]", base, "--", "*.py"]).catch(() => "");
      const before = lines.split("\n").flatMap((line) => {
        const [, file, names] = /^[0-9a-f]+:(.+?\.py):\s*(?:import|from)\s+(.*)$/.exec(line) ?? [];
        return file && !isTestRelated(file) ? names.replace(/\s+import\s.*/, "").split(",").map((name) => name.trim().split(/[.\s]/)[0]) : [];
      });
      const manifestFiles = present.filter((file) => MANIFESTS.test(file));
      const contents = await Promise.all(manifestFiles.map((file) => fs.readFile(path.join(root, file), "utf8")));
      return {
        manifests: manifestFiles,
        found: await readWithPython<UndeclaredImport[]>(executable, scratch, {
          kind: "imports",
          known: [...before, ...ownModules(present)],
          // A comment installs nothing.
          manifests: contents.join("\n").replace(/(^|\s)#.*$/gm, ""),
          files: files.filter((file) => present.includes(file)).map((file) => ({ file, path: path.join(root, file) }))
        })
      };
    });
    if (!found.length) {
      return { notCovered: [] };
    }

    const allowed = (item: UndeclaredImport) => !manifests.length
      && task.allowedDependencies?.some(({ name }) => [item.module, ...item.packages].some((other) => other.toLowerCase() === name.toLowerCase()));
    const open = found.filter((item) => !allowed(item));
    const nameOf = (item: UndeclaredImport) => item.packages[0] ?? item.module;
    const describe = (items: UndeclaredImport[]) => items.map((item) =>
      `${item.file} line ${item.line} imports ${item.module}${item.packages.length && item.packages[0] !== item.module ? ` (package ${item.packages.join(" or ")})` : ""}`).join("; ");
    const names = [...new Set(open.map(nameOf))].join(", ");
    return {
      notCovered: [],
      check: {
        id: "dependencies.python",
        section: "dependencies",
        title: "Packages that the changed Python code newly imports are listed in the project",
        ...(open.length
          ? {
            status: "missing",
            detail: `${describe(open)}. ${manifests.length ? `None of these files lists it: ${manifests.join(", ")}` : "The project has no file that lists its packages"}.`,
            decision: `The changed code needs ${names}, which works here only because it is installed. In a clean installation the program stops at the import. ${describe(open)}. `
              + (manifests.length
                ? `Have it removed, or have ${names} added to ${manifests.find((file) => !/dev|test/i.test(file)) ?? manifests[0]}.`
                : `Have it removed, or create the task again with --replaces <approval code> and --allow-dependency "${nameOf(open[0])}: <reason>".`)
          }
          : { status: "passed", detail: `You allowed it. ${describe(found)}.` })
      }
    };
  } catch (error) {
    return unknown(`They could not be compared: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
