import { execFile } from "node:child_process";
import path from "node:path";
import fs from "../utils/files";
import { forgetGitState } from "../git/memory";
import type { UnrunPlace } from "./probes";
import { PYTHON_LISTENER, PYTHON_READER } from "./pythonScripts";

export interface PythonFile {
  file: string;
  /** Numbers of the changed lines. */
  lines: number[];
}

/** The Python that ran the tests, so that the same version reads the code and the installed packages. */
export interface PythonTests {
  executable: string;
}

/** Asks Python to read files. `job` is described in PYTHON_READER. */
export async function readWithPython<T>(executable: string, scratch: string, job: object): Promise<T> {
  const reader = path.join(scratch, "reader.py");
  const jobFile = path.join(scratch, "reader.json");
  await fs.writeFile(reader, PYTHON_READER);
  await fs.writeFile(jobFile, JSON.stringify(job));
  return new Promise<T>((resolve, reject) => {
    // -I keeps files of the project from standing in for Python's own modules.
    execFile(executable, ["-I", "-X", "utf8", reader, jobFile], { cwd: scratch, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        reject(new Error(error.message.trim().split("\n").at(-1)));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as T);
      } catch (problem) {
        reject(problem);
      }
    });
  }).finally(forgetGitState);
}

type Entry = ["test", string, number[]] | ["old", number[]] | ["blocked"] | ["ran" | "went", number, number[], string?];

/** Notes which places of the changed Python files the commands run in a copy of the project. */
export class PythonLines {
  private readonly record: string;

  constructor(private readonly scratch: string, private readonly copyRoot: string, private readonly files: PythonFile[]) {
    this.record = path.join(scratch, "python-ran.txt");
  }

  /** Settings for the commands, on top of `env`. */
  async prepare(testFiles: string[], env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    const folder = path.join(this.scratch, "python");
    const inCopy = (file: string) => path.join(this.copyRoot, file);
    await fs.outputFile(path.join(folder, "sitecustomize.py"), PYTHON_LISTENER);
    await fs.writeFile(path.join(folder, "job.json"), JSON.stringify({
      record: this.record,
      files: Object.fromEntries(this.files.map(({ file }, index) => [inCopy(file), index])),
      tests: testFiles.map(inCopy)
    }));
    await fs.writeFile(this.record, "");
    return { ...env, PYTHONPATH: [folder, env.PYTHONPATH].filter(Boolean).join(path.delimiter) };
  }

  /** Call this while the copy still exists. A string is the reason why nothing could be measured. */
  async read(): Promise<{ tests?: PythonTests; result: string | { file: string; places: UnrunPlace[]; error?: string }[] }> {
    const entries = (await fs.readFile(this.record, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry);
    const test = entries.find((entry) => entry[0] === "test");
    const executable = test?.[1] as string | undefined;
    if (!executable) {
      return {
        result: entries.some((entry) => entry[0] === "old")
          ? "Python 3.11 or newer is needed to measure it"
          : "AgentShield could not see any Python test run"
      };
    }
    const tests = { executable };
    if (entries.some((entry) => entry[0] === "blocked")) {
      return { tests, result: "Another tool, such as a coverage tool, was watching the code. Python 3.12 or newer allows both" };
    }
    const found = await readWithPython<{ places?: UnrunPlace[]; error?: string }[]>(executable, this.scratch, {
      kind: "unrun",
      record: this.record,
      files: this.files.map(({ file, lines }, number) => ({ number, lines, path: path.join(this.copyRoot, file) }))
    }).catch((error: Error) => error);
    if (found instanceof Error) {
      return { tests, result: `Python could not say what ran: ${found.message}` };
    }
    return { tests, result: this.files.map(({ file }, index) => ({ file, places: found[index].places ?? [], ...(found[index].error ? { error: found[index].error } : {}) })) };
  }
}
