import { existsSync } from "node:fs";
import path from "node:path";

export interface GitProgram {
  command: string;
  env: NodeJS.ProcessEnv;
}

/** Folders with the real git in Git for Windows: 64-bit, ARM and 32-bit. */
const REAL_FOLDERS = ["mingw64", "clangarm64", "mingw32"];

/**
 * On Windows the git on the PATH is usually a small program that only starts the real one, so each call costs two
 * processes. This finds the real one next to it. Anything unexpected keeps the git that the PATH gives.
 */
export function findGit(env: NodeJS.ProcessEnv, platform: string = process.platform, exists: (file: string) => boolean = existsSync): GitProgram {
  const usual = { command: "git", env };
  if (platform !== "win32") {
    return usual;
  }
  // A copy of process.env no longer ignores the case of names, and Windows calls this one "Path".
  const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const search = (name && env[name]) || "";
  const folder = search.split(";").map((entry) => entry.replace(/^"|"$/g, ""))
    .find((entry) => path.win32.isAbsolute(entry) && exists(path.win32.join(entry, "git.exe")));
  if (!name || !folder || !/^(cmd|bin)$/i.test(path.win32.basename(folder))) {
    return usual;
  }
  const installation = path.win32.dirname(folder);
  const real = REAL_FOLDERS.map((item) => path.win32.join(installation, item, "bin")).find((item) => exists(path.win32.join(item, "git.exe")));
  if (!real) {
    return usual;
  }
  // The small program also lets git find its own tools, such as the sh that runs filters. That one comes last, because
  // Windows has other programs with those names.
  return {
    command: path.win32.join(real, "git.exe"),
    env: { ...env, [name]: [real, search, path.win32.join(installation, "usr", "bin")].join(";") }
  };
}
