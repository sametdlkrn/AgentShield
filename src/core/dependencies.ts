import path from "node:path";
import fs from "fs-extra";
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
