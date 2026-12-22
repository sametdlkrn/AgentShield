// For work on AgentShield itself: runs the version on the default branch, so a change cannot judge itself.
// Usage: node scripts/shield start ... / node scripts/shield finish ...
// Other projects do not need this. They run the agentshield command directly.
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const modules = path.join(root, "node_modules");
const built = path.join(modules, "agentshield-main");
const source = path.join(modules, ".agentshield-main-source");
const versionFile = path.join(built, "COMMIT");

function git(args, env = {}) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env }, stdio: ["inherit", "pipe", "inherit"] }).trim();
}

const remove = (folder) => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function build(commit) {
  console.error("Building AgentShield from origin/main...");
  remove(source);
  remove(built);
  fs.mkdirSync(source, { recursive: true });
  // An index of its own keeps the user's staged files as they are.
  const index = { GIT_INDEX_FILE: path.join(source, "index") };
  git(["read-tree", commit], index);
  git(["checkout-index", "--all", `--prefix=${path.relative(root, source).replace(/\\/g, "/")}/`], index);
  const result = spawnSync(process.execPath, [path.join(modules, "typescript", "bin", "tsc"), "-p", source, "--outDir", built], { stdio: "inherit" });
  remove(source);
  if (result.status !== 0) {
    remove(built);
    throw new Error("AgentShield could not be built. Run npm ci, then try again.");
  }
  fs.writeFileSync(versionFile, commit);
}

try {
  if (!fs.existsSync(path.join(modules, "typescript"))) {
    throw new Error("Run npm ci first.");
  }
  git(["fetch", "--quiet", "origin", "main"]);
  const commit = git(["rev-parse", "origin/main"]);
  if (!fs.existsSync(versionFile) || fs.readFileSync(versionFile, "utf8") !== commit) {
    build(commit);
  }
  const result = spawnSync(process.execPath, [path.join(built, "cli.js"), "-C", root, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, AGENTSHIELD_COMMAND: "node scripts/shield" }
  });
  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
