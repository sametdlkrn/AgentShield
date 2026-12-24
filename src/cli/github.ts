import path from "node:path";
import fs from "../utils/files";
import pc from "picocolors";
import {
  installCommand, installedVersion, isNewer, ProjectSetup, REPORT_FILE, reportWorkflow, ruleset, RULESET_FILE, SCOPE_FILE, scopeWorkflow, withVersion
} from "../core/githubWorkflows";
import { githubUrl } from "../git/branchWork";
import { userGit } from "../git/workingTree";
import { VERSION } from "../utils/version";
import { heading } from "./output";
import { commandName } from "./start";

/** Finds out how a clean computer installs the project. Only files in the top folder are looked at. */
export async function findSetup(root: string): Promise<ProjectSetup> {
  const has = (file: string) => fs.pathExists(path.join(root, file));
  const commands: string[] = [];
  if (await has("package-lock.json") || await has("npm-shrinkwrap.json")) {
    commands.push("npm ci");
  } else if (await has("pnpm-lock.yaml")) {
    commands.push("corepack enable", "pnpm install --frozen-lockfile");
  } else if (await has("yarn.lock")) {
    const classic = (await fs.readFile(path.join(root, "yarn.lock"), "utf8")).includes("# yarn lockfile v1");
    commands.push("corepack enable", `yarn install ${classic ? "--frozen-lockfile" : "--immutable"}`);
  } else if (await has("package.json")) {
    commands.push("npm install --no-package-lock");
  }
  const lists: string[] = [];
  for (const file of ["requirements.txt", "requirements-dev.txt"]) {
    if (await has(file)) lists.push(`-r ${file}`);
  }
  if (lists.length) commands.push(`python -m pip install ${lists.join(" ")}`);
  return { commands, python: lists.length > 0 || await has("pyproject.toml") };
}

/**
 * Writes the workflows that check every pull request. The settings on GitHub stay with the user: an agent on this
 * computer could otherwise change them the same way.
 */
export async function setUpGithub(root: string): Promise<void> {
  const prefix = await userGit(root)(["rev-parse", "--show-prefix"]).catch(() => {
    throw new Error("This folder is not a git repository.");
  });
  if (prefix.trim()) {
    throw new Error("Run this in the top folder of the repository. GitHub reads workflows only from there.");
  }

  const setup = await findSetup(root);
  const now = new Date();
  const install = installCommand(VERSION, now);
  const wanted: [string, string][] = [[SCOPE_FILE, scopeWorkflow(install)], [REPORT_FILE, reportWorkflow(install, setup)]];
  const existing = await Promise.all(wanted.map(([file]) => fs.readFile(path.join(root, file), "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  })));
  const foreign = wanted.filter((_, index) => existing[index] !== undefined && !installedVersion(existing[index]!)).map(([file]) => file);
  if (foreign.length) {
    throw new Error(`Nothing was written, because this file was not made by "${commandName()} github": ${foreign.join(", ")}. Delete or rename it, then run this again.`);
  }

  heading("AgentShield GitHub");
  let changed = false;
  for (const [index, [file, content]] of wanted.entries()) {
    const before = existing[index];
    const version = before && installedVersion(before)!;
    if (version && !isNewer(VERSION, version)) {
      console.log(`${file}: unchanged, uses AgentShield ${version}`);
      continue;
    }
    await fs.outputFile(path.join(root, file), before ? withVersion(before, VERSION, now) : content, "utf8");
    console.log(`${file}: ${version ? `updated from AgentShield ${version} to ${VERSION}` : "created"}`);
    changed = true;
  }
  if (existing.some((content) => content !== undefined)) {
    // The settings on GitHub were made the first time.
    if (changed) console.log("\nCommit these files and merge them. The scope check uses them only from the default branch.");
    return;
  }

  await fs.outputFile(path.join(root, RULESET_FILE), ruleset(), "utf8");
  console.log(`${RULESET_FILE}: created`);
  console.log("");
  console.log(setup.commands.length
    ? `GitHub will install your project with: ${setup.commands.join(" && ")}`
    : pc.yellow("No list of packages was found in this folder, so GitHub will install nothing before it runs your commands."));
  console.log(`If your commands need something else, change "Install the project" in ${REPORT_FILE}. It is there twice.`);
  await printSteps(root);
}

async function printSteps(root: string): Promise<void> {
  const repository = await githubUrl(root);
  const place = (page: string, menu: string) => (repository ? `${repository}/${page}` : `Your repository on GitHub > ${menu}`);
  console.log("");
  console.log(pc.bold("Your steps, once, in this order:"));
  console.log("1. Commit the three files and get them into the default branch.");
  console.log("2. Only for a public repository: allow the scope check to start. GitHub blocks it there until you do.");
  console.log(`   ${repository ? `${repository}/settings, then` : "Your repository on GitHub > Settings >"} Actions > Policies > new policy`);
  console.log("   Enforcement: Active");
  console.log(`   Target workflow: ${SCOPE_FILE}`);
  console.log("   Allowed event: only pull_request_target");
  console.log("3. Make the checks mandatory: New ruleset > Import a ruleset, and choose the file below.");
  console.log("   For a private repository, GitHub offers this only in a paid plan.");
  console.log(`   ${path.join(root, RULESET_FILE)}`);
  console.log(`   ${place("settings/rules", "Settings > Rules > Rulesets")}`);
  console.log("");
  console.log(`After that, "${commandName()} start" shows the line to add on GitHub for each task.`);
}
