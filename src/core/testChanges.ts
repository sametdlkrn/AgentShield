import { ParsedTests, parseTestCases, TestCase } from "./testCases";
import { isPackageManifest, isTestConfig, isTestFile, isTestRelated, restoreTestSettings } from "./testFiles";

/**
 * "certain" is a fact read from the two versions, such as a test that is gone.
 * "suspected" is a change that may or may not weaken a test; a person has to look at it.
 */
export type Certainty = "certain" | "suspected";

export interface TestFinding {
  file: string;
  certainty: Certainty;
  message: string;
}

export interface TestFileVersions {
  path: string;
  /** Content when the task started. Null for a new file. */
  before: string | null;
  /** Content now. Null for a deleted file. */
  after: string | null;
}

/** Loaded without any test importing it. */
const AUTOMATIC_HELPER = /(^|\/)(conftest\.py$|__mocks__\/)/;

/** Takes the matching item out of the list, so that each one is used once. */
function takeFirst<T>(items: T[], matches: (item: T) => boolean): T | undefined {
  const index = items.findIndex(matches);
  return index === -1 ? undefined : items.splice(index, 1)[0];
}

function compareCase(before: TestCase, after: TestCase): Omit<TestFinding, "file"> | undefined {
  const title = `"${before.name}"`;
  if (before.state !== "skipped" && after.state === "skipped") {
    return { certainty: "certain", message: `Test ${title} is now skipped.` };
  }
  if (before.state === "active" && after.state === "conditional") {
    return { certainty: "suspected", message: `Test ${title} can now be skipped under a condition.` };
  }
  if (after.assertions < before.assertions) {
    return { certainty: "suspected", message: `Test ${title} has fewer assertions (${before.assertions} before, ${after.assertions} now).` };
  }
  if (after.body !== before.body) {
    return { certainty: "suspected", message: `Test ${title} was edited.` };
  }
  return undefined;
}

/** Added or removed setup lines that can change what the existing tests see. */
function setupChanged(before: string[], after: string[]): boolean {
  const left = [...after];
  const lost = before.some((line) => takeFirst(left, (item) => item === line) === undefined);
  return lost || left.some((line) => /mock|stub|spy|patch|fake|skip/i.test(line));
}

function compareTestFile(path: string, before: ParsedTests, after: ParsedTests, added: TestCase[]): TestFinding[] {
  const findings: Omit<TestFinding, "file">[] = [];
  const remaining = [...after.cases];
  const unmatched: TestCase[] = [];
  for (const test of before.cases) {
    const same = takeFirst(remaining, (item) => item.name === test.name);
    if (!same) {
      unmatched.push(test);
      continue;
    }
    const finding = compareCase(test, same);
    if (finding) findings.push(finding);
  }
  for (const test of unmatched) {
    // The same test under another title, in another suite, or in another file.
    const leaf = test.name.split(" > ").pop();
    const moved = takeFirst(remaining, (item) => item.body === test.body)
      ?? takeFirst(added, (item) => item.body === test.body || item.name === test.name)
      ?? takeFirst(remaining, (item) => item.name.split(" > ").pop() === leaf);
    const finding = moved ? compareCase(test, moved) : { certainty: "certain" as const, message: `Test "${test.name}" was removed.` };
    if (finding && test.state !== "skipped") findings.push(finding);
  }
  if (after.focused && !before.focused) {
    findings.push({ certainty: "certain", message: "A test is marked to run alone (for example it.only), so the others in this file do not run." });
  }
  if (setupChanged(before.setup, after.setup)) {
    findings.push({ certainty: "suspected", message: "Code shared by the tests in this file was edited." });
  }
  return findings.map((finding) => ({ file: path, ...finding }));
}

/** Compares test files, their helpers and the test settings with the versions from the start of the task. */
export function findTestChanges(files: TestFileVersions[]): TestFinding[] {
  const parse = (path: string, content: string | null) => {
    const parsed = content === null ? undefined : parseTestCases(path, content);
    return parsed?.cases.length ? parsed : undefined;
  };
  const added = files
    .filter((file) => file.before === null && isTestFile(file.path))
    .flatMap((file) => parse(file.path, file.after)?.cases ?? []);

  return files.flatMap(({ path, before, after }): TestFinding[] => {
    if (before === null) {
      return isTestConfig(path)
        ? [{ file: path, certainty: "suspected", message: "New test runner settings." }]
        : AUTOMATIC_HELPER.test(path)
          ? [{ file: path, certainty: "suspected", message: "New file that the test runner loads by itself. It can change what the existing tests see." }]
          : [];
    }
    if (before.replace(/\r\n/g, "\n") === after?.replace(/\r\n/g, "\n")) {
      return [];
    }
    if (isPackageManifest(path)) {
      const changed = after === null ? [] : restoreTestSettings(before, after).changed;
      return changed.length
        ? [{ file: path, certainty: "suspected", message: `Test settings were edited: ${changed.join(", ")}.` }]
        : [];
    }
    if (!isTestRelated(path)) {
      return [];
    }
    if (!isTestFile(path)) {
      const what = isTestConfig(path) ? "Test runner settings" : "A test helper, fixture or snapshot";
      return [{ file: path, certainty: "suspected", message: `${what} ${isTestConfig(path) ? "were" : "was"} ${after === null ? "deleted" : "edited"}.` }];
    }
    const old = parse(path, before);
    if (after === null) {
      return old
        ? compareTestFile(path, old, { cases: [], focused: false, setup: old.setup }, added)
        : [{ file: path, certainty: "certain", message: "Test file was deleted." }];
    }
    const now = parseTestCases(path, after);
    return old && now
      ? compareTestFile(path, old, now, added)
      : [{ file: path, certainty: "suspected", message: "Test file was edited. AgentShield cannot read its tests one by one." }];
  });
}
