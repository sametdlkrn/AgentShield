import { resolveRef } from "../git/gitClient";
import { withHonestGit } from "../git/workingTree";
import { Combination, combineBranches, CombinationVerdict, NamedRef } from "./combination";
import { inline } from "./report";
import { TrialCheck } from "./trial";

export interface PremergePair {
  branch: string;
  verdict: CombinationVerdict;
  /** Breaks that need both branches. */
  conflicts: TrialCheck[];
  /** What could not be shown, including problems that one of the branches has by itself. */
  open: TrialCheck[];
  passed: number;
  suspicions: string[];
}

export interface Premerge {
  schemaVersion: 1;
  generatedAt: string;
  verdict: CombinationVerdict;
  branch: string;
  into: string;
  pairs: PremergePair[];
  /** Open branches without an approval code. They were not tried. */
  unchecked: string[];
  notes: string[];
}

export interface PremergeOptions {
  branch: string;
  into: string;
  /** "<branch> <approval code>" lines. */
  approvals: string;
}

/** Reads the lines the way .github/scripts/approval-codes.sh does. */
export function parseApprovals(text: string): Map<string, string[]> {
  const codes = new Map<string, string[]>();
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const [branch, code] = line.trim().split(/\s+/);
    if (code) codes.set(branch, [...new Set([...codes.get(branch) ?? [], code])]);
  }
  return codes;
}

/** Tries a branch with every other open branch that has an approved task, one pair at a time. */
export async function checkBeforeMerge(root: string, { branch, into, approvals }: PremergeOptions): Promise<Premerge> {
  const codes = parseApprovals(approvals);
  if (!codes.has(branch)) {
    throw new Error(`No approval code for branch ${branch}. Add a line "${branch} <code>".`);
  }
  const { own, others, unchecked, notes } = await findOpenBranches(root, branch, into, codes);
  const pairs: PremergePair[] = [];
  for (const other of others) {
    process.stderr.write(`AgentShield: Trying ${branch} together with ${other.name}.\n`);
    pairs.push(await combineBranches(root, { branches: [own, other], into, approvals: [...codes.get(branch)!, ...codes.get(other.name)!] })
      .then((result) => judgePair(other.name, result), (error): PremergePair => ({
        branch: other.name,
        verdict: "insufficient_evidence",
        conflicts: [],
        open: [{ title: "The two could be tried together", status: "missing", detail: error instanceof Error ? error.message : String(error) }],
        passed: 0,
        suspicions: []
      })));
  }
  const has = (verdict: CombinationVerdict) => pairs.some((pair) => pair.verdict === verdict);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    verdict: has("conflict") ? "conflict" : has("insufficient_evidence") ? "insufficient_evidence" : "compatible",
    branch,
    into,
    pairs,
    unchecked,
    notes
  };
}

async function findOpenBranches(root: string, branch: string, into: string, codes: Map<string, string[]>) {
  return withHonestGit(root, async (git) => {
    const target = await resolveRef(git, into);
    const fullName = (await git(["rev-parse", "--symbolic-full-name", into])).trim();
    // Branches are compared where the target is: all pushed ones, or all local ones.
    const folder = /^refs\/remotes\/[^/]+\//.exec(fullName)?.[0] ?? "refs/heads/";
    const list = async (...filter: string[]) => (await git(["for-each-ref", "--format=%(refname)", ...filter, folder])).split("\n")
      .filter((ref) => ref && ref !== fullName && ref !== `${folder}HEAD`).map((ref) => ref.slice(folder.length));
    const existing = await list();
    const open = await list(`--no-merged=${target}`);
    if (!open.includes(branch)) {
      throw new Error(existing.includes(branch)
        ? `${branch} has no commit that ${into} lacks, so there is nothing to check.`
        : `Branch ${branch} was not found in ${folder.replace(/^refs\/(remotes\/)?/, "").slice(0, -1)}.`);
    }
    const named = (name: string): NamedRef => ({ name, ref: `${folder}${name}` });
    const others = [...codes.keys()].filter((name) => name !== branch);
    const missing = others.filter((name) => !existing.includes(name) && `${folder}${name}` !== fullName);
    return {
      own: named(branch),
      others: others.filter((name) => open.includes(name)).map(named),
      unchecked: open.filter((name) => !codes.has(name)),
      notes: missing.length ? [`Approval lines without a branch: ${missing.join(", ")}. They can be removed, unless the branch was not pushed yet.`] : []
    };
  });
}

function judgePair(branch: string, result: Combination): PremergePair {
  const conflicts = result.checks.filter((check) => check.status === "failed" && check.cause === undefined);
  const open = result.checks.filter((check) => check.status === "missing" || (check.status === "failed" && check.cause !== undefined));
  return {
    branch,
    verdict: conflicts.length ? "conflict" : open.length ? "insufficient_evidence" : "compatible",
    conflicts,
    open,
    passed: result.checks.filter((check) => check.status === "passed").length,
    suspicions: result.suspicions
  };
}

/** 0: nothing broke, 1: evidence is missing, 2: two branches break each other. */
export function premergeExitCode({ verdict }: Pick<Premerge, "verdict">): 0 | 1 | 2 {
  return verdict === "conflict" ? 2 : verdict === "compatible" ? 0 : 1;
}

const LABELS: Record<CombinationVerdict, string> = {
  compatible: "COMPATIBLE",
  conflict: "CONFLICT",
  insufficient_evidence: "INSUFFICIENT EVIDENCE"
};

export function renderPremerge(result: Premerge): string {
  const { branch, into, pairs, unchecked, notes } = result;
  const names = (verdict: CombinationVerdict) => pairs.filter((pair) => pair.verdict === verdict).map((pair) => inline(pair.branch)).join(", ");
  const advice = {
    conflict: `${inline(branch)} and ${names("conflict")} break each other. Decide which one is merged first, then bring the other up to date with it and have the failures below fixed there.`,
    insufficient_evidence: `No conflict was found, but not everything could be tested with ${names("insufficient_evidence")}. The points under "Not known" say what is missing.`,
    compatible: "The branches work together, as far as the commands of these tasks test it. Each branch still needs its own report."
  };
  const list = (title: string, items: string[]) => (items.length ? ["", `**${title}**`, "", ...items.map((item) => `- ${item}`)] : []);
  const checks = (items: TrialCheck[]) => items.map((check) => `${inline(check.title)}: ${inline(check.detail)}`);
  return `${[
    `# Before merging ${inline(branch)} into ${inline(into.replace(/^refs\/(remotes|heads)\//, ""))}`,
    "",
    ...(pairs.length
      ? [`**Verdict: ${LABELS[result.verdict]}**`, "", advice[result.verdict]]
      : ["No other open branch has an approval line, so there was nothing to try this one with."]),
    ...pairs.flatMap((pair) => [
      "",
      `## With ${inline(pair.branch)}: ${LABELS[pair.verdict]}`,
      ...list("Problems: the two break each other", checks(pair.conflicts)),
      ...list("Not known", checks(pair.open)),
      ...list("Worth a look (does not change the verdict)", pair.suspicions.map(inline)),
      ...(pair.passed ? ["", `${pair.passed} check(s) passed on the merged code.`] : [])
    ]),
    ...(unchecked.length ? ["", "## Not checked", "", `Open branches without an approval line: ${unchecked.map(inline).join(", ")}.`] : []),
    ...(notes.length ? ["", "## Good to know", "", ...notes.map((note) => `- ${inline(note)}`)] : [])
  ].join("\n")}\n`;
}
