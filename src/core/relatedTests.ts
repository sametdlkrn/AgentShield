import path from "node:path";
import { findAffectedTests } from "./affectedTests";
import { NarrowCommand, narrowCommand, onlyRunsVitestOrJest } from "./testCommands";
import { isTestFile } from "./testFiles";

/** More files than this no longer give a quick answer. */
const MOST_FILES = 10;
/** The related tests may take this part of the time that the whole command takes. */
const SHARE = 1 / 3;
/** Starting a test runner takes seconds of its own, so a quick command gains nothing from a run before it. */
const WORTH_IT = 10_000;

export interface RelatedRun {
  command: string;
  /** How many test files it names. */
  files: number;
  /** Milliseconds after which the whole command is the better choice. */
  limit: number;
  /** Whether it was seen to pass on the present code. */
  passes: boolean;
}

/**
 * Finds the tests that are likely to notice a change in one file, to run them before all tests. They can only show that
 * a change is noticed. When they pass, or give no clear answer, the whole command still has to run.
 */
export class RelatedTests {
  private readonly narrowed = new Map<string, NarrowCommand>();
  private readonly tests = new Map<string, Promise<string[]>>();
  private readonly runs = new Map<string, RelatedRun | undefined>();
  private readonly most = new Map<string, number>();

  private constructor(private readonly root: string, private readonly changedPaths: string[], private readonly base: string, private readonly times: Map<string, number>) {}

  /** `base` is the commit from before the change, and `times` says how many milliseconds each command takes. */
  static async create(root: string, changedPaths: string[], base: string, times: Map<string, number>): Promise<RelatedTests> {
    const related = new RelatedTests(root, changedPaths, base, times);
    for (const [command, time] of times) {
      // The other runners also run a named file that the user's command leaves out, and that file proves nothing.
      const narrow = time >= WORTH_IT && await onlyRunsVitestOrJest(root, command) ? await narrowCommand(root, command) : undefined;
      if (narrow) related.narrowed.set(command, narrow);
    }
    return related;
  }

  /** True when some command can be tried with fewer tests first. */
  get inUse(): boolean {
    return this.narrowed.size > 0;
  }

  /** The related tests of `file`, for a command that runs more than those. */
  async runFor(command: string, file: string): Promise<RelatedRun | undefined> {
    const narrow = this.narrowed.get(command);
    if (!narrow) return undefined;
    const key = this.key(command, file);
    if (!this.runs.has(key)) {
      const files = (await this.testsFor(file)).filter((test) => narrow.takes(test)).slice(0, this.most.get(key) ?? MOST_FILES);
      this.runs.set(key, files.length ? { command: narrow.forFiles(files), files: files.length, limit: this.times.get(command)! * SHARE, passes: false } : undefined);
    }
    return this.runs.get(key);
  }

  /** The next change in `file` gets fewer tests, because these took too long. After a single test there is none. */
  shorten(command: string, file: string, run: RelatedRun): void {
    const key = this.key(command, file);
    if (run.files === 1) {
      this.runs.set(key, undefined);
      return;
    }
    this.most.set(key, Math.ceil(run.files / 4));
    this.runs.delete(key);
  }

  /** From now on, changes in `file` go straight to the whole command. */
  leaveOut(command: string, file: string): void {
    this.runs.set(this.key(command, file), undefined);
  }

  private key(command: string, file: string): string {
    return JSON.stringify([command, path.posix.normalize(file)]);
  }

  private testsFor(file: string): Promise<string[]> {
    let tests = this.tests.get(file);
    if (!tests) {
      const changed = new Set(this.changedPaths.filter(isTestFile));
      // Tests written for this task come first: they are the most likely to notice.
      tests = findAffectedTests(this.root, [file], this.base)
        .then((found) => [...found.tests.filter((test) => changed.has(test)), ...found.tests.filter((test) => !changed.has(test))])
        .catch(() => []);
      this.tests.set(file, tests);
    }
    return tests;
  }
}
