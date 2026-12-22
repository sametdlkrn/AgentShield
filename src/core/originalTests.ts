import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { GitRunner } from "../git/workingTree";

export interface ProjectCopy {
  /** Project folder inside the copy. */
  root: string;
  remove(): Promise<void>;
}

const PYTHON_ENVIRONMENTS = [".venv", "venv"];
/** Tools keep caches here that must not be shared with the real project. */
const PACKAGE_CACHES = /^\.(cache|vite|vitest|tmp|temp)/;

function isInside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Replaces a file or folder in the copy. Null only deletes it. */
export async function replaceInCopy(copy: Pick<ProjectCopy, "root">, file: string, write: ((target: string) => Promise<void>) | null): Promise<void> {
  const target = path.join(copy.root, file);
  // A folder on the way may be a link that leads out of the copy, so writing or deleting behind it could hit real files.
  const parents = file.split("/").slice(0, -1).map((_, index, all) => path.join(copy.root, ...all.slice(0, index + 1)));
  for (const parent of parents) {
    if ((await fs.lstat(parent).catch(() => undefined))?.isSymbolicLink()) {
      await fs.unlink(parent);
    }
  }
  await fs.remove(target);
  if (write) {
    await fs.ensureDir(path.dirname(target));
    await write(target);
  }
}

/** Gives files in the copy the content they have in the project, deletions included. Paths are relative to the project. */
async function applyCurrentFiles(root: string, copyRoot: string, files: string[]): Promise<void> {
  const present: string[] = [];
  for (const file of files) {
    // Installed packages are linked in afterwards.
    if (/(^|\/)(node_modules|\.venv|venv)\//.test(file)) continue;
    await replaceInCopy({ root: copyRoot }, file, null);
    if (await fs.lstat(path.join(root, file)).catch(() => undefined)) {
      present.push(file);
    }
  }
  for (const file of present) {
    await replaceInCopy({ root: copyRoot }, file, (target) => fs.copy(path.join(root, file), target, { dereference: false }));
  }
}

/**
 * Checks out `commit` into a new temporary folder, brings `currentFiles` to their present content,
 * and links in the installed dependencies of the project. `packageFolders` are repository folders that may hold some.
 * `git` must be the runner of withHonestGit: it runs at `topLevel` and uses an index of its own.
 */
export async function copyCommit(git: GitRunner, topLevel: string, prefix: string, commit: string, currentFiles: string[], packageFolders: string[]): Promise<ProjectCopy> {
  // Native, so that Windows short names such as RUNNER~1 do not make one folder look like two.
  const realPath = (target: string) => fs.realpath.native(target);
  const repository = await realPath(topLevel);
  const directory = await realPath(await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-tests-")));
  const links: string[] = [];
  const remove = async () => {
    // Links go first, one by one. A recursive delete must never have a way into the real dependencies.
    for (const link of links) {
      if ((await fs.lstat(link).catch(() => undefined))?.isSymbolicLink()) {
        await fs.unlink(link);
      }
    }
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const link = async (target: string, location: string) => {
    // A junction needs no administrator rights on Windows. Other systems ignore the type.
    await fs.ensureDir(path.dirname(location));
    await fs.symlink(target, location, "junction");
    links.push(location);
  };
  /** Links each package on its own. A package that is part of this repository points into the copy instead. */
  const linkPackages = async (source: string, destination: string) => {
    for (const name of await fs.readdir(source)) {
      if (PACKAGE_CACHES.test(name)) continue;
      const entry = path.join(source, name);
      const real = await realPath(entry).catch(() => undefined);
      if (!real || !(await fs.stat(real)).isDirectory()) continue;
      if (name.startsWith("@")) {
        await linkPackages(entry, path.join(destination, name));
      } else if (isInside(repository, real) && !path.relative(repository, real).split(path.sep).includes("node_modules")) {
        await link(path.join(directory, path.relative(repository, real)), path.join(destination, name));
      } else {
        await link(real, path.join(destination, name));
      }
    }
  };

  try {
    await git(["read-tree", commit]);
    await git(["checkout-index", "--all", "--force", `--prefix=${directory.split(path.sep).join("/")}/`]);
    await applyCurrentFiles(path.join(topLevel, prefix), path.join(directory, prefix), currentFiles);
    const folders = new Set([...packageFolders, prefix || ".", "."]);
    for (const folder of folders) {
      const packages = path.join(topLevel, folder, "node_modules");
      const destination = path.join(directory, folder, "node_modules");
      if (await fs.pathExists(packages) && !(await fs.pathExists(destination))) {
        await linkPackages(packages, destination);
      }
      for (const name of PYTHON_ENVIRONMENTS) {
        const environment = path.join(topLevel, folder, name);
        if (await fs.pathExists(path.join(environment, "pyvenv.cfg")) && !(await fs.pathExists(path.join(directory, folder, name)))) {
          await link(environment, path.join(directory, folder, name));
        }
      }
    }
    return { root: path.join(directory, prefix), remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
