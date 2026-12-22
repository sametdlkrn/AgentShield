import path from "node:path";

export interface FileChange {
  branch: string;
  path: string;
  /** Content on the combined code. Null for a deleted file. */
  content: string | null;
}

export const SCRIPT = /\.[cm]?[jt]sx?$/i;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}(?:\/[^"']*)?)["']/g;
const LISTED = 10;

export const withoutExtension = (file: string) => file.replace(SCRIPT, "");

/** Relative imports of a JavaScript or TypeScript file, as project paths without an extension. */
export function importedFiles({ path: file, content }: Pick<FileChange, "path" | "content">): Set<string> {
  const targets = content !== null && SCRIPT.test(file) ? [...content.matchAll(IMPORT)].map((match) => match[1]) : [];
  return new Set(targets.map((target) => withoutExtension(path.posix.join(path.posix.dirname(file), target)).replace(/\/$/, "")));
}

/**
 * Places where one branch builds on files that another one changed. A hint where to look, not a sign that something broke.
 * With `only`, places that do not involve that branch are left out.
 */
export function findSharedWork(changes: FileChange[], only?: string): string[] {
  const involved = (...names: string[]) => only === undefined || names.includes(only);
  const found = new Set<string>();
  const byPath = new Map<string, FileChange[]>();
  for (const change of changes) {
    byPath.set(change.path, [...byPath.get(change.path) ?? [], change]);
  }
  for (const [file, same] of byPath) {
    if (same.length > 1 && involved(...same.map((item) => item.branch))) found.add(`${file} was changed by ${same.map((item) => item.branch).join(" and ")}, in different places.`);
  }
  for (const user of changes) {
    const imports = importedFiles(user);
    for (const used of imports.size ? changes : []) {
      const name = withoutExtension(used.path);
      if (used.branch !== user.branch && involved(used.branch, user.branch) && used.path !== user.path && SCRIPT.test(used.path) && (imports.has(name) || imports.has(name.replace(/\/index$/, "")))) {
        found.add(`${user.path} (${user.branch}) uses ${used.path}, which ${used.branch} ${used.content === null ? "deleted" : "changed"}.`);
      }
    }
  }
  const all = [...found];
  return all.length > LISTED ? [...all.slice(0, LISTED), `${all.length - LISTED} more place(s) where the branches meet.`] : all;
}
