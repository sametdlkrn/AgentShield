import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFile(path.join(root, file), "utf8");
const pages = async () => ["README.md", ...(await fs.readdir(path.join(root, "docs"))).filter((file) => file.endsWith(".md")).map((file) => `docs/${file}`)];
const withoutCode = (text: string) => text.replace(/^```[^]*?^```/gm, "");

/** The names GitHub gives to headings, so that a link can lead to them. */
function anchors(text: string): Set<string> {
  const headings = withoutCode(text).match(/^#+ .*$/gm) ?? [];
  return new Set(headings.map((line) => line.replace(/^#+ /, "").trim().toLowerCase().replace(/[^\p{L}\p{N}\-_ ]/gu, "").replace(/ /g, "-")));
}

it("has no link in the README or the docs that leads nowhere", async () => {
  const broken: string[] = [];
  for (const page of await pages()) {
    for (const [, link] of withoutCode(await read(page)).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      const [file, anchor] = link.split("#");
      const target = file ? path.posix.join(path.posix.dirname(page), file) : page;
      const text = await read(target).catch(() => undefined);
      if (text === undefined || (anchor && !anchors(text).has(anchor))) broken.push(`${page}: ${link}`);
    }
  }
  expect(broken).toEqual([]);
});

it("explains every command, and can be reached from the README", async () => {
  const source = await read("src/cli/index.ts");
  const commands = [...source.matchAll(/\bprogram\s*\.command\("([\w-]+)"\)/g)].map(([, name]) => name);
  expect(commands.length).toBeGreaterThan(15);
  const text = await read("docs/commands.md");
  expect(commands.filter((name) => !text.includes(`\`${name}`))).toEqual([]);
  const readme = await read("README.md");
  // How AgentShield is built and planned is for contributors.
  const forUsers = (await pages()).filter((page) => page.startsWith("docs/") && !/architecture|roadmap/.test(page));
  expect(forUsers.filter((page) => !readme.includes(`](${page}`))).toEqual([]);
});
