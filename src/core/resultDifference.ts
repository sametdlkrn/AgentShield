import os from "node:os";
import { evidenceStatus } from "./claims";
import { readableTime } from "./report";
import { ClaimStatus, CommandEvidence } from "./types";

/** A result from the task record that differs from the one this report got. */
export interface EarlierResult {
  exitCode: number | null;
  ranAt: string;
  /** Null when the record does not say it. */
  place: string | null;
  /** Null when one of the results is not tied to a version of the code. */
  sameCode: boolean | null;
}

/** Where commands run now. It holds no name of a computer or user, because the task record is often public. */
export function currentPlace(env: NodeJS.ProcessEnv = process.env): string {
  // Some agents set CI on the user's own computer, so CI alone does not show where this is.
  const where = env.GITHUB_ACTIONS === "true" ? "on GitHub" : env.CI && env.CI !== "false" ? "with CI set" : "locally";
  const system = os.type().replace("Windows_NT", "Windows").replace("Darwin", "macOS");
  return `${where} (${system}, Node.js ${process.versions.node})`;
}

/** Reads a place from the task record. Anything else than `currentPlace` writes is dropped, so it cannot carry a message. */
export function parsePlace(value: string | null): string | undefined {
  return value && /^(on GitHub|with CI set|locally) \([A-Za-z0-9]{1,20}, Node\.js \d{1,4}\.\d{1,4}\.\d{1,4}\)$/.test(value) ? value : undefined;
}

/**
 * Finds a recorded result that the new run contradicts. A failure that was repaired since then is no contradiction,
 * so a run that passes now is compared only when the code is the same.
 */
export function findEarlierResult(recorded: CommandEvidence | undefined, now: CommandEvidence | undefined, place?: string): EarlierResult | undefined {
  if (!recorded || !now || Number.isNaN(Date.parse(recorded.ranAt))) return undefined;
  const [before, after] = [evidenceStatus(recorded), evidenceStatus(now)];
  const sameCode = recorded.contentDigest && now.contentDigest ? recorded.contentDigest === now.contentDigest : null;
  const contradicts = before === "verified" ? after !== "verified" : before === "refuted" && after === "verified" && sameCode === true;
  return contradicts ? { exitCode: recorded.exitCode, ranAt: recorded.ranAt, place: place ?? null, sameCode } : undefined;
}

const words: Record<ClaimStatus, (exitCode: number | null) => string> = {
  verified: () => "passed",
  refuted: (exitCode) => `failed (exit code ${exitCode})`,
  unproven: (exitCode) => (exitCode === null ? "did not finish" : `could not run (exit code ${exitCode})`)
};

/** "passed at 2026-01-31 09:05 UTC locally (Windows, Node.js 22.1.0)" */
function outcome(run: Pick<CommandEvidence, "exitCode" | "ranAt">, place: string | null): string {
  const status = evidenceStatus({ command: "", ...run });
  return `${words[status](run.exitCode)} at ${readableTime(run.ranAt)}${place ? ` ${place}` : ""}`;
}

function possibleReason(earlier: EarlierResult, place: string): string {
  if (earlier.sameCode === null) {
    return "AgentShield cannot tell whether the code was the same both times.";
  }
  if (!earlier.sameCode) {
    return "The code is not the same as then, so look first at what changed in between, also through a merge.";
  }
  const everywhere = "a test that does not always give the same result, or a file that git ignores, such as .env";
  return `The code is the same, so something else differs. ${earlier.place === place
    ? `Both runs were in the same kind of place. Look for ${everywhere}.`
    : `Compare the two places. Common reasons are another version of a program or package, upper and lower case in file names, ${everywhere}.`}`;
}

/** Tells the user about both results. It never changes the verdict, because an agent can write the record. */
export function describeDifference(now: CommandEvidence, earlier: EarlierResult, place: string): string {
  return `"${now.command}" gave two different results. Recorded in the task: ${outcome(earlier, earlier.place)}. `
    + `In this report: ${outcome(now, place)}. ${possibleReason(earlier, place)} `
    + "Only the result in this report counts. The recorded one could have been written by the agent.";
}
