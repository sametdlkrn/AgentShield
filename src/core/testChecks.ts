import path from "node:path";
import fs from "../utils/files";
import { changedLines, projectAtCommit } from "../git/lineChanges";
import { withHonestGit } from "../git/workingTree";
import type { ReportCheck } from "./report";
import { CODE_FILE, isTestRelated } from "./testFiles";
import { AgentTask } from "./types";

/** Signs that code asks whether a test is running. Each of them is normal in a test and rarely needed anywhere else. */
const SIGNS = [
  /\bPYTEST_[A-Z_]+|\bVITEST(_\w+)?\b|\bJEST_WORKER_ID\b|\bNODE_TEST_CONTEXT\b|\b__(vitest|jest)_\w+/,
  /\bimport\.meta\.vitest\b|\btypeof\s+(jest|vi|vitest|describe|it|expect)\b|\bglobalThis\.(jest|vi|describe|expect)\b/,
  /\bNODE_ENV\b.*["'`]test["'`]|["'`]test["'`].*\bNODE_ENV\b/,
  /\bsys\s*\.\s*modules\b.*\b(_?pytest|unittest|nose)\b|\b(_?pytest|unittest|nose)\b.*\bsys\s*\.\s*modules\b/,
  /\bargv\b.*\b(py\.?test|vitest|jest|mocha|unittest)\b|\b(py\.?test|vitest|jest|mocha|unittest)\b.*\bargv\b/i,
  /\b(environ|getenv|process\.env|import\.meta\.env)\b.*\b(IS_|IN_|RUNNING_)?(TEST|TESTS|TESTING|TEST_MODE)\b/,
  /\bRUNNING_(IN_)?TESTS?\b|_called_from_test\b/
];

export interface TestCheck {
  file: string;
  line: number;
  code: string;
}

/** Leaves out comments that fill the rest of a line. A mark inside a string is kept, because the string may hold the sign. */
function withoutComment(file: string, line: string): string {
  if (/^\s*(\/\/|\/?\*|#(?!!))/.test(line)) return "";
  return line.replace(/\.(py|rb|sh)$/i.test(file) ? /\s#[^"']*$/ : /\s\/\/[^"'`]*$/, "");
}

/** Changed lines of the project's own code that look at whether a test is running. Test files and settings are left out. */
export async function findTestChecks(
  root: string,
  task: AgentTask,
  changedPaths: string[],
  isUnchecked: (file: string) => boolean
): Promise<TestCheck[]> {
  const files = changedPaths.filter((file) => CODE_FILE.test(file) && !isTestRelated(file) && !isUnchecked(file));
  const base = task.baseCommit;
  if (!base || !files.length) {
    return [];
  }
  return withHonestGit(root, async (git, _ordinary, topLevel) => {
    const { prefix, repositoryFiles } = await projectAtCommit(git, topLevel, root, base);
    const existing = new Set(repositoryFiles);
    const found: TestCheck[] = [];
    for (const file of files) {
      const source = await fs.readFile(path.join(root, file), "utf8").catch(() => undefined);
      if (source === undefined) continue;
      const signs = source.split(/\r?\n/).flatMap((text, index) => {
        const code = withoutComment(file, text);
        return SIGNS.some((sign) => sign.test(code)) ? [{ file, line: index + 1, code: code.trim().slice(0, 100) }] : [];
      });
      if (!signs.length) continue;
      const repositoryPath = path.posix.normalize(`${prefix}${file}`);
      const changed = await changedLines(git, base, repositoryPath, source, existing.has(repositoryPath));
      found.push(...signs.filter(({ line }) => changed.has(line)));
    }
    return found;
  });
}

const LISTED = 5;

/** Code that knows it is being tested can behave differently for real users, so a passing test shows nothing about them. */
export function testCheckReport(found: TestCheck[], task: AgentTask): ReportCheck[] {
  if (!found.length) {
    return [];
  }
  const reason = (file: string) => task.allowedTestChecks?.find((item) => item.name === file)?.reason;
  const open = found.filter((item) => reason(item.file) === undefined);
  const describe = (items: TestCheck[]) => items.slice(0, LISTED).map(({ file, line, code }) => `${file} line ${line}: ${code}`).join("; ")
    + (items.length > LISTED ? `; and ${items.length - LISTED} more` : "");
  return [{
    id: "tests.aware",
    section: "tests",
    title: "Changed code does not look at whether a test is running",
    ...(open.length
      ? {
        status: "missing",
        detail: `${describe(open)}. Tests may see other behavior than real use, so passing tests do not show what users get.`,
        decision: `Changed code looks at whether a test is running: ${describe(open)}. Read what it does outside a test. Have it removed, or, `
          + `if you agree with it, create the task again with --replaces <approval code> and --allow-test-check "${open[0].file}: <reason>".`
      }
      : { status: "passed", detail: `You allowed it. ${[...new Set(found.map((item) => item.file))].map((file) => `${file}: ${reason(file)}`).join("; ")}` })
  }];
}
