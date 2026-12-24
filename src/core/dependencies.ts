import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import fs from "../utils/files";
import { readFilesAtCommit } from "../git/gitClient";
import { AgentTask, ChangedFile } from "./types";

export interface AddedDependency {
  /** Package name, "override <name>", or the manifest path when AgentShield cannot read that format. */
  name: string;
  manifest: string;
  detail: string;
}

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const OVERRIDES = ["overrides", "resolutions"];
export const OTHER_MANIFESTS =
  /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|pipfile|setup\.(py|cfg)|cargo\.toml|go\.mod|gemfile|composer\.json|pom\.xml|build\.gradle(\.kts)?|libs\.versions\.toml|pubspec\.yaml|[^/]+\.(cs|fs|vb)proj|directory\.packages\.props|deno\.jsonc?|pnpm-workspace\.yaml)$/i;

export const isPackageJson = (file: string) => /(^|\/)package\.json$/i.test(file);

/** A range such as ^1.2.0 comes from the registry. "npm:other@1", a URL, a path or "user/repo" can be any package. */
const isOtherSource = (spec: string) => /[:/]/.test(spec);

type Entries = Map<string, string>;

function readEntries(content: string): Entries {
  const manifest = JSON.parse(content.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  const section = (name: string) => Object.entries((manifest[name] ?? {}) as Record<string, unknown>);
  return new Map([
    ...SECTIONS.flatMap((name) => section(name).map(([key, spec]): [string, string] => [key, String(spec)])),
    ...OVERRIDES.flatMap((name) => section(name).map(([key, spec]): [string, string] => [`override ${key}`, JSON.stringify(spec)]))
  ]);
}

function compare(manifest: string, before: Entries, after: Entries): AddedDependency[] {
  return [...after].flatMap(([name, spec]) => {
    const old = before.get(name);
    if (old === undefined) {
      return [{ name, manifest, detail: `${name} ${spec} added in ${manifest}` }];
    }
    return old !== spec && (isOtherSource(spec) || name.startsWith("override "))
      ? [{ name, manifest, detail: `${name} changed from ${old} to ${spec} in ${manifest}` }]
      : [];
  });
}

/** The scripts of a package.json, one per line. Empty when it cannot be read. */
export function packageScripts(content: string): string {
  try {
    return Object.values(JSON.parse(content.replace(/^\uFEFF/, "")).scripts ?? {}).join("\n");
  } catch {
    return "";
  }
}

/** Compares two versions of a package.json. `changed` holds entries that `after` adds or gives another version. */
export function comparePackages(before: string | null, after: string | null): { removed: string[]; changed: string[] } {
  const [old, now] = [before, after].map((content) => (content === null ? new Map<string, string>() : readEntries(content)));
  return {
    removed: [...old.keys()].filter((name) => !now.has(name)),
    changed: [...now].filter(([name, spec]) => old.get(name) !== spec).map(([name]) => name)
  };
}

/**
 * Dependencies added since `baseCommit`. Only package.json is compared entry by entry; a change to another
 * known manifest is returned as a whole, because it may add one.
 */
export async function findAddedDependencies(root: string, baseCommit: string | null, files: ChangedFile[]): Promise<AddedDependency[]> {
  const others = files.filter((file) => !file.isDeleted && OTHER_MANIFESTS.test(file.path)).map((file): AddedDependency => ({
    name: file.path, manifest: file.path, detail: `${file.path} changed, and AgentShield cannot tell whether it adds a dependency`
  }));
  const manifests = files.filter((file) => isPackageJson(file.path));
  if (!manifests.length) {
    return others;
  }

  const before = await readFilesAtCommit(root, baseCommit, manifests.map((file) => file.path));
  const entriesBefore = (file: string): Entries => {
    const content = before.get(file);
    // An unreadable old file counts as empty, so that nothing in the new one goes unnoticed.
    try {
      return content === undefined ? new Map() : readEntries(content);
    } catch {
      return new Map();
    }
  };
  // A moved package.json is a deletion plus an addition. Its entries are not new.
  const moved = manifests.filter((file) => file.isDeleted).flatMap((file) => [...entriesBefore(file.path)]);

  const added = await Promise.all(manifests.filter((file) => !file.isDeleted).map(async (file) => {
    try {
      const after = readEntries(await fs.readFile(path.join(root, file.path), "utf8"));
      return compare(file.path, new Map([...moved, ...entriesBefore(file.path)]), after);
    } catch {
      return [{ name: file.path, manifest: file.path, detail: `${file.path} could not be read` }];
    }
  }));
  return [...added.flat(), ...others];
}

export function allowedReason(task: AgentTask, dependency: AddedDependency): string | undefined {
  return task.allowedDependencies?.find((item) => item.name === dependency.name)?.reason;
}

export const isLockfile = (file: string) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i.test(file);

/** True when `after` only adds packages from the registry that the user allowed by name. Any other difference counts. */
function onlyAddsAllowed(before: string, after: string, allowed: (name: string) => boolean): boolean {
  const [old, now] = [before, after].map((content) => JSON.parse(content.replace(/^\uFEFF/, "")) as Record<string, unknown>);
  const rest = (manifest: Record<string, unknown>) => Object.fromEntries(Object.entries(manifest).filter(([key]) => !SECTIONS.includes(key)));
  if (!isDeepStrictEqual(rest(old), rest(now))) {
    return false;
  }
  const known = readEntries(before);
  let additions = 0;
  for (const name of SECTIONS) {
    const [was, is] = [old, now].map((manifest) => (manifest[name] ?? {}) as Record<string, unknown>);
    if (Object.keys(was).some((key) => was[key] !== is[key])) {
      return false;
    }
    for (const key of Object.keys(is).filter((item) => !(item in was))) {
      if (known.has(key) || typeof is[key] !== "string" || isOtherSource(is[key]) || !allowed(key)) {
        return false;
      }
      additions += 1;
    }
  }
  return additions > 0;
}

/**
 * Changed package.json files that hold nothing but dependencies the tasks allow, and the lockfiles beside or above
 * them. The user already decided on these, so they add no risk. One other change in any package.json ends that for all.
 */
export async function filesOfAllowedDependencies(
  root: string,
  baseCommit: string | null,
  files: ChangedFile[],
  tasks: AgentTask[]
): Promise<Set<string>> {
  const manifests = files.filter((file) => isPackageJson(file.path));
  const names = new Set(tasks.flatMap((task) => task.allowedDependencies?.map((item) => item.name) ?? []));
  if (!manifests.length || !names.size || manifests.some((file) => file.isDeleted || file.hiddenFromGit)) {
    return new Set();
  }
  const before = await readFilesAtCommit(root, baseCommit, manifests.map((file) => file.path));
  for (const { path: file } of manifests) {
    const content = before.get(file);
    try {
      if (content === undefined || !onlyAddsAllowed(content, await fs.readFile(path.join(root, file), "utf8"), (name) => names.has(name))) {
        return new Set();
      }
    } catch {
      return new Set();
    }
  }
  const covers = (lockfile: string) => {
    const folder = path.posix.dirname(lockfile);
    return manifests.some((file) => folder === "." || file.path.startsWith(`${folder}/`));
  };
  const lockfiles = files.filter((file) => isLockfile(file.path) && !file.isDeleted && !file.hiddenFromGit && covers(file.path));
  return new Set([...manifests, ...lockfiles].map((file) => file.path));
}
