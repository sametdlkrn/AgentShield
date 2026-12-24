import fs from "../utils/files";
import { loadConfig } from "../config/config";
import { normalizeApprovalCode } from "../core/approval";
import { checkBeforeMerge, parseApprovals, premergeExitCode, renderPremerge } from "../core/premerge";
import { createReport } from "../core/reportCollector";
import { renderReportMarkdown } from "../core/reportMarkdown";
import { checkChanges, failOnRiskExitCode } from "../core/risk";
import { printCheckResult } from "./output";

interface PullRequest {
  branch: string;
  /** Always the default branch. The pull request names its own target, so that one could be a branch with looser code. */
  target: string;
  approvals: string;
}

async function readPullRequest(): Promise<PullRequest> {
  const file = process.env.GITHUB_EVENT_PATH;
  const event = file ? await fs.readJson(file) : {};
  const branch = event.pull_request?.head?.ref;
  const target = event.repository?.default_branch;
  if (typeof branch !== "string" || typeof target !== "string") {
    throw new Error("This command runs in the workflows on GitHub, for a pull request. Run \"agentshield github\" to create them.");
  }
  const approvals = process.env.AGENTSHIELD_APPROVALS ?? "";
  // Not passed on to the acceptance commands.
  delete process.env.AGENTSHIELD_APPROVALS;
  return { branch, target: `refs/remotes/origin/${target}`, approvals };
}

function isCode(value: string): boolean {
  try {
    return Boolean(normalizeApprovalCode(value));
  } catch {
    return false;
  }
}

function approvalCodes({ branch, approvals }: PullRequest): string[] {
  const codes = parseApprovals(approvals).get(branch);
  if (codes) return codes;
  const nameless = approvals.split(/\r?\n/).some((line) => isCode(line.trim()));
  throw new Error([
    `No approval code for branch ${branch}.`,
    ...(nameless ? ["A line in the repository variable AGENTSHIELD_APPROVALS has only a code. The branch name must stand before it."] : []),
    `Put the line "${branch} <code>" in AGENTSHIELD_APPROVALS, then run this job again.`
  ].join(" "));
}

/** Shows a result in the log and on the summary page of the run. */
async function show(markdown: string): Promise<void> {
  console.log(markdown.trimEnd());
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }
}

/** Only reads the pull request. Must never run anything from it. */
async function scope(root: string, request: PullRequest): Promise<number> {
  const result = await checkChanges(root, await loadConfig(root), approvalCodes(request), { skipIgnoredFiles: true, target: request.target });
  printCheckResult(result);
  return failOnRiskExitCode(result);
}

async function report(root: string, request: PullRequest): Promise<number> {
  const config = await loadConfig(root);
  let accepted = true;
  for (const code of approvalCodes(request)) {
    const result = await createReport(root, config, undefined, code, { skipIgnoredFiles: true, target: request.target });
    await show(renderReportMarkdown(result));
    accepted &&= result.verdict === "accepted";
  }
  return accepted ? 0 : 1;
}

async function premerge(root: string, request: PullRequest): Promise<number> {
  approvalCodes(request);
  const result = await checkBeforeMerge(root, { branch: request.branch, into: request.target, approvals: request.approvals });
  await show(renderPremerge(result));
  const exitCode = premergeExitCode(result);
  if (exitCode !== 1) return exitCode;
  // Missing evidence, often from an unfinished other branch, must not fail this pull request.
  console.log("::warning::Not everything could be tested with the other open branches. See the summary of this run.");
  return 0;
}

const CHECKS = { scope, report, premerge };
export type GithubCheck = keyof typeof CHECKS;
export const GITHUB_CHECKS = Object.keys(CHECKS) as GithubCheck[];

export async function runGithubCheck(root: string, name: GithubCheck): Promise<number> {
  try {
    return await CHECKS[name](root, await readPullRequest());
  } catch (error) {
    // This form makes GitHub show the message on the page of the pull request.
    console.log(`::error::${(error as Error).message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
    return 1;
  }
}
