import fs from "node:fs/promises";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import files from "./files";

let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "agentshield-files-")); });
afterEach(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** Packages that a file of the published program loads. */
async function usedPackages(folder: string): Promise<[file: string, name: string][]> {
  const found: [string, string][] = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      found.push(...await usedPackages(target));
    } else if (/(?<!\.test)\.ts$/.test(entry.name)) {
      const source = await fs.readFile(target, "utf8");
      for (const [, name] of source.matchAll(/^(?:import|export)\s(?:[^"';]*\sfrom\s)?"([^".][^"]*)"/gm)) {
        found.push([entry.name, name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/")]);
      }
    }
  }
  return found;
}

// A package that only a development tool brings along works here, but is missing after npm install -g.
it("loads only packages that package.json lists for users", async () => {
  const { dependencies } = JSON.parse(await fs.readFile(path.resolve(__dirname, "../../package.json"), "utf8"));
  const used = await usedPackages(path.resolve(__dirname, ".."));
  // VS Code itself provides the last one.
  const known = new Set([...Object.keys(dependencies), ...builtinModules, "vscode"]);
  expect(used.filter(([, name]) => !name.startsWith("node:") && !known.has(name))).toEqual([]);
  expect(Object.keys(dependencies).filter((name) => !used.some((item) => item[1] === name))).toEqual([]);
});

describe("files", () => {
  it("creates the folders of a new file, and deletes them again", async () => {
    await files.outputFile(at("a/b/c.txt"), "text", "utf8");
    expect(await fs.readFile(at("a/b/c.txt"), "utf8")).toBe("text");
    expect(await files.pathExists(at("a/b"))).toBe(true);
    await files.remove(at("a"));
    await files.remove(at("a"));
    expect(await files.pathExists(at("a"))).toBe(false);
  });

  it("reads JSON with a byte order mark, and names a file that is not JSON", async () => {
    await fs.writeFile(at("good.json"), "\uFEFF{\"a\":1}");
    await fs.writeFile(at("bad.json"), "{");
    expect(await files.readJson(at("good.json"))).toEqual({ a: 1 });
    await expect(files.readJson(at("bad.json"))).rejects.toThrow("bad.json: ");
    await files.writeJson(at("new.json"), { a: 1 });
    expect(await fs.readFile(at("new.json"), "utf8")).toBe("{\n  \"a\": 1\n}\n");
  });

  it("copies folders, and links as links", async () => {
    await files.outputFile(at("from/deep/file.txt"), "text");
    await fs.symlink(at("from/deep"), at("from/link"), "junction");
    await files.copy(at("from"), at("to"));
    expect(await fs.readFile(at("to/deep/file.txt"), "utf8")).toBe("text");
    expect((await fs.lstat(at("to/link"))).isSymbolicLink()).toBe(true);
  });

  it("reads more files at once than may be open, also after a failed read", async () => {
    await fs.writeFile(at("file.txt"), "text");
    const results = await Promise.all(Array.from({ length: 500 }, (_, index) =>
      files.readFile(at(index % 2 ? "file.txt" : "missing.txt"), "utf8").catch(() => null)));
    expect(results.filter((item) => item === "text")).toHaveLength(250);
    expect(await files.readFile(at("file.txt"), "utf8")).toBe("text");
  });
});
