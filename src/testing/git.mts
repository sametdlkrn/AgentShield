import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Import this in every test that starts git. It has to come before anything runs git.

const here = path.dirname(fileURLToPath(import.meta.url));
// Settings of this computer, such as signing or sample hooks, make the tests slow or change their result.
process.env.GIT_CONFIG_GLOBAL = path.join(here, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";

/**
 * On Windows, the git on the PATH is a small program that starts the real one, so each call costs two processes.
 * The tests start git thousands of times, so they use the real one directly.
 */
if (process.platform === "win32" && !process.env.AGENTSHIELD_TEST_GIT) {
  try {
    const folder = path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../bin");
    execFileSync(path.join(folder, "git.exe"), ["--version"]);
    // Git runs filters with the sh from its own folder. It comes last, because Windows has other programs with those names.
    process.env.PATH = [folder, process.env.PATH, path.resolve(folder, "../../usr/bin")].join(path.delimiter);
    process.env.AGENTSHIELD_TEST_GIT = folder;
  } catch {
    // The git on the PATH works too.
  }
}
