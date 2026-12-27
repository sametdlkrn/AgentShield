import path from "node:path";
import fs from "../utils/files";
import { gitLayout } from "../git/workingTree";

/** Tests that take less than this never stand in the way of others. */
const SLOW = 5_000;

/**
 * Remembers which tests needed long, in git's own folder, where it is no part of the project. It decides only what
 * runs first: a wrong or missing entry costs time, and no result ever comes from here.
 */
export class SlowTests {
  private constructor(private readonly file: string, private readonly times: Map<string, number>) {}

  static async read(root: string): Promise<SlowTests> {
    const { gitDirectory, prefix } = await gitLayout(root);
    const file = path.join(gitDirectory, "agentshield", prefix, "slow-tests.json");
    const saved: unknown = await fs.readJson(file).catch(() => undefined);
    const entries = saved && typeof saved === "object" ? Object.entries(saved).filter(([, time]) => typeof time === "number") : [];
    return new SlowTests(file, new Map(entries));
  }

  /** The same tests, with those last that are known to need more than `available` milliseconds. */
  last(tests: string[], available: number): string[] {
    const isSlow = (test: string) => (this.times.get(test) ?? 0) >= available;
    return [...tests.filter((test) => !isSlow(test)), ...tests.filter(isSlow)];
  }

  /** `took` is how long these tests ran together. A group that was stopped does not show which of them is slow. */
  async note(tests: string[], took: number, stopped: boolean): Promise<void> {
    if (stopped && tests.length > 1) return;
    const before = JSON.stringify([...this.times]);
    for (const test of tests) {
      if (stopped) this.times.set(test, Math.max(took, this.times.get(test) ?? 0));
      else if (tests.length === 1 && took >= SLOW) this.times.set(test, took);
      else if ((this.times.get(test) ?? 0) > took) this.times.delete(test);
    }
    if (JSON.stringify([...this.times]) !== before) {
      await fs.outputFile(this.file, `${JSON.stringify(Object.fromEntries(this.times), null, 2)}\n`).catch(() => undefined);
    }
  }
}
