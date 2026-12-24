import promises from "node:fs/promises";
import path from "node:path";

/** Opening more files than the system allows fails with EMFILE, and callers would take such a file for a missing one. */
const MAX_OPEN = 64;
let open = 0;
const waiting: (() => void)[] = [];

const readFile = (async (...args: Parameters<typeof promises.readFile>) => {
  if (open >= MAX_OPEN) {
    // The file that is done hands its place over, so `open` stays the same.
    await new Promise<void>((resolve) => { waiting.push(resolve); });
  } else {
    open += 1;
  }
  try {
    return await promises.readFile(...args);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else open -= 1;
  }
}) as typeof promises.readFile;

async function ensureDir(folder: string): Promise<void> {
  await promises.mkdir(folder, { recursive: true });
}

/** Writes a file and creates the folders it needs. */
async function outputFile(file: string, content: string | Buffer, encoding?: BufferEncoding): Promise<void> {
  await ensureDir(path.dirname(file));
  await promises.writeFile(file, content, encoding);
}

/** Deletes a file or folder. Nothing there is fine. Windows can hold a handle for a moment, so it tries again. */
const remove = (target: string): Promise<void> => promises.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const pathExists = (target: string): Promise<boolean> => promises.access(target).then(() => true, () => false);

/** `any`, like JSON.parse: the caller knows what the file should hold. */
async function readJson(file: string): Promise<any> {
  const content = await readFile(file, "utf8");
  try {
    return JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new SyntaxError(`${file}: ${(error as Error).message}`);
  }
}

const writeJson = (file: string, value: unknown): Promise<void> => promises.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");

/** Copies a file, folder or link. A link stays a link. Not fs.cp, which is experimental in Node.js 18 and 20. */
async function copy(from: string, to: string): Promise<void> {
  const stat = await promises.lstat(from);
  if (stat.isSymbolicLink()) {
    await promises.symlink(await promises.readlink(from), to);
  } else if (stat.isDirectory()) {
    await ensureDir(to);
    for (const name of await promises.readdir(from)) {
      await copy(path.join(from, name), path.join(to, name));
    }
  } else {
    await promises.copyFile(from, to);
  }
}

/** The file functions of Node.js, and the few it lacks. */
export default { ...promises, readFile, ensureDir, outputFile, remove, pathExists, readJson, writeJson, copy };
