import { createHash } from "node:crypto";
import path from "node:path";
import fs from "fs-extra";
import { findGitDirectory, userGit } from "../git/workingTree";
import { isLockfile, isPackageJson, OTHER_MANIFESTS } from "./dependencies";
import { matchesAnyPath } from "./pathMatcher";
import type { ReportCheck } from "./report";
import { AgentTask, ChangedFile } from "./types";

/** Recorded when nothing was installed as the task started. */
const EMPTY = "none";
const LISTED = 10;

/** Digest and version of one installed package, or of a single file such as a start script. */
type Package = [digest: string, version: string];
type Packages = Map<string, Package>;

/** Caches and install notes that tools rewrite on their own. They stand directly in a node_modules folder. */
const NOT_PACKAGES = /^(\.(cache|vite|vitest|tmp|temp).*|\.package-lock\.json|\.yarn-integrity|\.yarn-state\.yml|\.modules\.yaml|\.pnpm-workspace-state.*)$/;
const PYTHON_LOCKFILES = /(^|\/)(pipfile|poetry|uv|pdm)\.lock$/i;

const digestOf = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

/** Every folder with installed packages, relative to `root`: node_modules and Python environments that git does not track. */
async function packageFolders(root: string): Promise<string[]> {
  const git = userGit(root);
  const topLevel = (await git(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
  const list = async (...options: string[]) =>
    (await userGit(topLevel)(["ls-files", "--others", ...options, "--directory", "-z"])).split("\0").filter((entry) => entry.endsWith("/"));
  // The second list opens folders that hold tracked files next to ignored ones.
  const folders = new Set([...await list(), ...await list("--ignored", "--exclude-standard")].map((entry) => path.join(topLevel, entry)));
  const realRoot = await fs.realpath.native(root);
  const realTop = await fs.realpath.native(topLevel);
  const found = new Set<string>();
  const add = async (folder: string) => {
    const isPackages = path.basename(folder) === "node_modules"
      ? (await fs.stat(folder).catch(() => undefined))?.isDirectory()
      : await fs.pathExists(path.join(folder, "pyvenv.cfg"));
    if (isPackages) {
      found.add(path.relative(realRoot, path.join(realTop, path.relative(topLevel, folder))).split(path.sep).join("/"));
    }
    return isPackages;
  };
  for (const folder of folders) {
    if (!(await add(folder))) {
      for (const name of ["node_modules", ".venv", "venv"]) await add(path.join(folder, name));
    }
  }
  return [...found].sort();
}

/** The package a file belongs to. Files outside any package, such as start scripts, stand for themselves. */
function packageOf(file: string): string {
  const parts = file.split("/");
  const holder = Math.max(parts.lastIndexOf("node_modules"), parts.lastIndexOf("site-packages"));
  if (holder === -1 || parts[holder + 1] === ".bin") {
    return file;
  }
  return parts.slice(0, holder + (parts[holder + 1]?.startsWith("@") ? 3 : 2)).join("/");
}

async function listFiles(root: string, folder: string, files: string[]): Promise<void> {
  const inNodeModules = path.posix.basename(folder) === "node_modules";
  for (const entry of await fs.readdir(path.join(root, folder), { withFileTypes: true })) {
    if (entry.name === "__pycache__" || (inNodeModules && NOT_PACKAGES.test(entry.name))) continue;
    const file = `${folder}/${entry.name}`;
    // A link counts by where it points. Following it could lead out of the project, or in circles.
    if (entry.isDirectory()) await listFiles(root, file, files);
    else files.push(file);
  }
}

async function readPackages(root: string): Promise<Packages> {
  const files: string[] = [];
  for (const folder of await packageFolders(root)) {
    await listFiles(root, folder, files);
  }
  files.sort();
  const digests = new Array<string>(files.length);
  const versions = new Map<string, string>();
  let next = 0;
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      const target = path.join(root, file);
      if ((await fs.lstat(target)).isSymbolicLink()) {
        digests[index] = `link ${await fs.readlink(target)}`;
        continue;
      }
      const content = await fs.readFile(target).catch(() => undefined);
      digests[index] = content ? digestOf(content) : "unreadable";
      if (content && file === `${packageOf(file)}/package.json`) {
        try {
          versions.set(packageOf(file), String(JSON.parse(content.toString("utf8")).version ?? ""));
        } catch {
          // Without a version the package counts by its content alone.
        }
      }
    }
  }));
  const contents = new Map<string, string[]>();
  files.forEach((file, index) => {
    const name = packageOf(file);
    const lines = contents.get(name) ?? [];
    lines.push(`${file}\0${digests[index]}`);
    contents.set(name, lines);
  });
  return new Map([...contents].map(([name, lines]): [string, Package] => [name, [digestOf(lines.join("\n")), versions.get(name) ?? ""]]));
}

/** Under .git, so it is never committed. Named by its digest, so tasks cannot overwrite each other's record. */
async function recordPath(root: string, digest: string): Promise<string> {
  const gitDirectory = await findGitDirectory(root);
  if (!gitDirectory) throw new Error("The project is not a readable git repository.");
  return path.join(gitDirectory, "agentshield", `packages-${digest.replace(/[^0-9a-f]/gi, "")}.json`);
}

/** Remembers the installed packages as they are now, and returns the digest for the task record. Undefined outside git. */
export async function recordPackages(root: string): Promise<string | undefined> {
  if (!(await findGitDirectory(root))) {
    return undefined;
  }
  const packages = await readPackages(root);
  if (!packages.size) {
    return EMPTY;
  }
  const content = JSON.stringify([...packages]);
  const digest = `sha256:${digestOf(content)}`;
  await fs.outputFile(await recordPath(root, digest), content, "utf8");
  return digest;
}

export interface PackageComparison {
  check?: ReportCheck;
  /** Shown under the verdict. */
  notCovered: string[];
}

const listed = (names: string[]): string =>
  `${names.slice(0, LISTED).join(", ")}${names.length > LISTED ? ` and ${names.length - LISTED} more` : ""}`;

/**
 * Packages that changed although nothing in the project asked for it. A test tool or compiler changed this way can
 * report success for wrong code. A package that a changed dependency file brought is named, but does not count.
 */
export async function comparePackages(root: string, task: AgentTask, files: ChangedFile[], skipped: boolean): Promise<PackageComparison> {
  const uncovered = (reason: string): PackageComparison => ({ notCovered: [`Installed packages, such as node_modules or .venv. ${reason}`] });
  const digest = task.packagesDigest;
  if (skipped) {
    return digest && digest !== EMPTY
      ? uncovered("This report was told to skip what git ignores. It relies on the packages being installed fresh, as in CI.")
      : { notCovered: [] };
  }
  if (!digest) {
    return uncovered("The task was created without a record of them, so a change there would not be noticed.");
  }
  const after = await readPackages(root);
  if (digest === EMPTY) {
    return after.size ? uncovered("They were installed after the task started, so there is nothing to compare them with.") : { notCovered: [] };
  }
  if (!after.size) {
    return uncovered("None are installed any more, so there is nothing to compare.");
  }

  const title = "Installed packages are the ones from the start of the task";
  const check = (status: "passed" | "missing", detail: string, decision?: string): ReportCheck =>
    ({ id: "dependencies.installed", section: "dependencies", title, status, detail, ...(decision ? { decision } : {}) });
  const content = await fs.readFile(await recordPath(root, digest), "utf8").catch(() => undefined);
  if (content === undefined || `sha256:${digestOf(content)}` !== digest) {
    return {
      notCovered: [],
      check: check("missing", "The record of the installed packages is missing or was changed. It exists only in the clone where the task was created.",
        "The record of the installed packages is missing or was changed, so nothing shows that they are untouched. In another clone, with freshly installed packages, add --skip-ignored-files.")
    };
  }
  const before: Packages = new Map(JSON.parse(content) as [string, Package][]);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name)?.[0] !== after.get(name)?.[0]).sort();

  const asked = files.some(({ path: file }) => isPackageJson(file) || isLockfile(file) || OTHER_MANIFESTS.test(file) || PYTHON_LOCKFILES.test(file));
  const cameOrWent = (name: string) => before.has(name) !== after.has(name);
  // A Python package does not carry its version in its own folder. The folder beside it with the version changes its name.
  const updatedEnvironments = new Set(changed.filter((name) => /\.dist-info$/.test(name) && cameOrWent(name)).map((name) => path.posix.dirname(name)));
  const isExplained = (name: string) => asked
    && (cameOrWent(name) || before.get(name)![1] !== after.get(name)![1] || updatedEnvironments.has(path.posix.dirname(name)));
  // Only an entry that names the package folder counts. "**" was not written with installed packages in mind.
  const patterns = task.allowedFiles.filter((pattern) => /(^|\/)(node_modules|\.?venv|site-packages)\//.test(pattern));
  const isAllowed = (name: string) => matchesAnyPath(name, patterns) || matchesAnyPath(`${name}/package.json`, patterns);

  const open = changed.filter((name) => !isAllowed(name) && !isExplained(name));
  const explained = changed.filter((name) => !isAllowed(name) && isExplained(name));
  const allowed = changed.filter(isAllowed);
  return {
    notCovered: explained.length ? [`What is inside the packages that came with the changed dependency files: ${listed(explained)}.`] : [],
    check: open.length
      ? check("missing", `Changed since the task started: ${listed(open)}. No dependency file explains it.`,
        `Installed packages changed during the task: ${listed(open)}. The commands ran with them, so a passing result may not be real. `
        + "Install the packages again, for example with npm ci or in a new .venv, then run this report again. "
        + "If you expect the change, create the task again with --replaces <approval code> and name the folder in --files, for example \"node_modules/.prisma/**\".")
      : check("passed", `${after.size} package(s) and start scripts compared.`
        + (allowed.length ? ` You allowed changes in: ${listed(allowed)}.` : ""))
  };
}
