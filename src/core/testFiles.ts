import path from "node:path";

const CODE = "(?:[cm]?[jt]sx?)";
const TEST_FILE_PATTERNS = [
  new RegExp(`[.\\-_](?:test|tests|spec|e2e|cy)\\.${CODE}$`, "i"),
  new RegExp(`(^|/)__tests__/.*\\.${CODE}$`),
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go|rb|exs|dart|cc|cpp)$/,
  /_spec\.rb$/,
  /(Test|Tests|Spec|IT)\.(java|kt|kts|scala|groovy|cs|fs|vb|php|swift)$/,
  /\.(bats|feature)$/
];
const TEST_FOLDER = /(^|\/)(tests?|__tests__|__mocks__|__snapshots__|__fixtures__|specs?|e2e|cypress|testdata|fixtures)\//i;
const SUPPORT_FILE = /(^|\/)conftest\.py$|\.snap$/;
const CONFIG_FILE = new RegExp(
  `(^|/)((vitest|vite|jest|karma|playwright|cypress|ava|web-test-runner)([.\\-_][\\w-]+)*\\.(${CODE.slice(3, -1)}|json)` +
  "|vitest\\.workspace\\.\\w+|\\.mocharc(\\.\\w+)?|pytest\\.ini|tox\\.ini|noxfile\\.py|\\.rspec|phpunit(\\.\\w+)*\\.xml)$"
);

/** A file with program code, in any common language. */
export const CODE_FILE = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|rb|java|kts?|scala|groovy|cs|fs|vb|php|swift|dart|exs?|lua|pl|c|cc|cpp|h|hpp|sh|ps1)$/i;

/** A file that holds test cases, judged by the naming conventions of common test runners. */
export function isTestFile(file: string): boolean {
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(file));
}

/** Settings that decide which tests run. */
export function isTestConfig(file: string): boolean {
  return CONFIG_FILE.test(file);
}

/** Helpers, fixtures and snapshots that tests depend on. */
export function isTestSupport(file: string): boolean {
  return !isTestFile(file) && !isTestConfig(file) && (SUPPORT_FILE.test(file) || TEST_FOLDER.test(file));
}

export function isTestRelated(file: string): boolean {
  return isTestFile(file) || isTestConfig(file) || isTestSupport(file);
}

export function isPackageManifest(file: string): boolean {
  return path.posix.basename(file) === "package.json";
}

const TEST_SCRIPT = /(^|[:_-])(pre|post)?(test|tests|spec|e2e|unit|integration|check|verify|coverage)($|[:_-])/i;
const RUNNER_KEYS = ["jest", "vitest", "mocha", "ava", "nyc", "c8"];

type Manifest = Record<string, unknown> & { scripts?: Record<string, string> };

function parseManifest(content: string): Manifest | undefined {
  try {
    const value = JSON.parse(content.replace(/^\uFEFF/, ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The current manifest with the test scripts and test runner settings it had before, so that the original tests are
 * started the original way while new dependencies stay available. `changed` names what had to be put back.
 */
export function restoreTestSettings(original: string, current: string): { content: string; changed: string[] } {
  const before = parseManifest(original);
  const now = parseManifest(current);
  if (!before || !now) {
    return { content: current, changed: [] };
  }
  const changed: string[] = [];
  const scripts = { ...now.scripts };
  for (const [name, script] of Object.entries(before.scripts ?? {})) {
    if (TEST_SCRIPT.test(name) && scripts[name] !== script) {
      scripts[name] = script;
      changed.push(`scripts.${name}`);
    }
  }
  // An added pretest or posttest runs with the original test script.
  for (const name of Object.keys(scripts)) {
    const target = name.replace(/^(pre|post)/, "");
    if (target !== name && TEST_SCRIPT.test(name) && before.scripts?.[target] && !(name in before.scripts)) {
      delete scripts[name];
      changed.push(`scripts.${name}`);
    }
  }
  const restored: Manifest = { ...now, scripts };
  for (const key of RUNNER_KEYS) {
    if (JSON.stringify(before[key]) !== JSON.stringify(now[key])) {
      changed.push(key);
      if (key in before) {
        restored[key] = before[key];
      } else {
        delete restored[key];
      }
    }
  }
  return changed.length ? { content: `${JSON.stringify(restored, null, 2)}\n`, changed } : { content: current, changed };
}
