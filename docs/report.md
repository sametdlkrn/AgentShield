# The decision report

[Back to the README](../README.md)

## How to read the report

The report starts with what you need and ends with the proof. You can stop reading as soon as you know enough.

| Part | What it tells you |
| --- | --- |
| **Verdict** | Whether the work passed, and in one sentence what that means for you. |
| **What to do now** | The steps for you, in order. |
| **Short answers** | Yes, No or Not known, for questions such as "Did the agent change only files you allowed?" Yes is always the good answer. |
| **Worth a look** | Points that do not change the verdict, such as a test that was edited. |
| **What this verdict does not tell you** | Things AgentShield did not or cannot check. After `ACCEPTED` this comes first. |
| **Details** | Every command, changed file and check behind the answers. |

"Not known" does not mean that something is wrong. It means that nothing shows that it is right, for example because no test covers it.

## The rules behind the verdict

In JSON the steps and answers are under `answers`; `answers.hints` holds the points that do not change the verdict.

The part "What this verdict does not tell you" lists skipped or unchecked files, code you allowed without a test, deleted code, a behavior that rests only on your choice of command, and the text of the agent's claims. In JSON this list is `notCovered`. It does not change the verdict.

```bash
agentshield report <taskId>
agentshield report <taskId> --json
agentshield report <taskId> --out ../agentshield-reports
agentshield report <taskId> --require-accepted --approved <code>
```

The report covers one task: its scope, everything changed since its starting commit, the tests that existed then, its protected behaviors, its completion claims, and its acceptance commands. The verdict is one of:

- `accepted`: every check passed, and the approval code matches the task.
- `rejected`: at least one check failed, for example a file outside the scope or a failed command.
- `insufficient_evidence`: nothing failed, but something was never recorded or shown. The report lists each gap.

A protected behavior counts as preserved only when its own test shows it; see [Existing behavior](#existing-behavior). A protected file needs its own entry in `--files`; a wider glob does not cover it. With `--approved`, the report runs the acceptance commands itself. Without it, the recorded results are shown.

A result counts only for the exact code it ran on. Each run is stored with a digest of the project's files, and the report compares it with the files as they are now. The digest is the same before and after a commit and in another clone. It leaves out files that git ignores, `ignorePaths`, `AGENT_TASKS.md` and `AGENT_CONTEXT.md`. A command that changes project files while it runs gives no usable result. With `--approved`, neither does a command that fails while the packages listed in `package.json` are not installed. Results recorded by an older version have no digest, so run `task complete` again.

An added dependency is rejected when nobody gave a reason. With only the agent's reason the verdict is `insufficient_evidence`, because the decision is yours. It passes when the contract allows it with `--allow-dependency`. AgentShield compares the entries of `package.json`, including overrides and a known name that now points to another source. For other manifests it recognises, such as `requirements.txt` or `Cargo.toml`, it reports every change under the file's path. An allowed dependency from the registry adds no risk when `package.json` has no other change. AgentShield does not inspect lockfiles, so review a change to one yourself.

A Python package can also be used without being listed anywhere, because it happens to be installed. The program then stops at the import in a clean installation. When changed Python code imports a package for the first time and neither a dependency file nor a listed package brings it, the verdict is `insufficient_evidence`. Read are `requirements*.txt`, `pyproject.toml`, `Pipfile`, `setup.py`, `setup.cfg`, conda's `environment.yml` and Dockerfiles. An import inside `try ... except ImportError` does not count. A package listed only for development counts as listed. This needs Python 3.10 or newer.

`--out` writes `<taskId>.json` and `<taskId>.md`. Choose a folder outside the project, or the reports count as changed files. `--require-accepted` exits with `0` for accepted, `2` for rejected, and `1` for insufficient evidence. A code that matches no record exits with `2` and prints no report.

### Local report and GitHub report

`ACCEPTED` in one place does not stand for the other. Use both.

| | On your computer | On GitHub, or in another clone |
| --- | --- | --- |
| Protected files that git ignores, such as `.env` | Compared with the start of the task | Not checked, because of `--skip-ignored-files`. The report says so under the verdict. |
| Installed packages, such as `node_modules` | [Compared](task-contracts.md#installed-packages) with the start of the task | Installed again from the lockfile, not compared |
| AgentShield itself | An agent under your account could change it | The version is set on the default branch |

When a command passed as the task was finished and does not pass in this report, "Worth a look" shows both results, with time, place, system and Node.js version:

```text
"npm test" gave two different results. Recorded in the task: passed at 2026-01-31 09:05 UTC locally (Windows, Node.js 24.1.0).
In this report: failed (exit code 1) at 2026-01-31 09:20 UTC on GitHub (Linux, Node.js 22.24.0). The code is the same, so something else differs. [...]
```

It also says when the code was not the same both times, for example after a merge. A command that failed before and passes now on the same code is shown too, because such a test is not reliable. Only the new result counts: an agent can write the recorded one, so it never changes the verdict. This needs `--approved`, because otherwise nothing is run again. In JSON it is `answers.commandRuns[].earlier`. The place is stored in `AGENT_TASKS.md`, without the name of your computer or user.

### Existing behavior

An agent can break a feature and edit its test so that everything still passes. With `--approved`, `report` therefore also uses the tests as they were when the task started:

1. It checks out the starting commit into a temporary folder, adds the present code, and keeps the original tests, helpers, snapshots and test settings. Your project folder is not changed. Installed packages are linked, not copied.
2. It runs the acceptance commands there. If one fails, it runs them on the original code too, and repeats the failed run. Only tests that pass on the original code and fail twice on the present code count as broken behavior.
3. For a behavior linked with `--behavior-test`, it breaks each linked test file on purpose in the copy. A command that still passes does not run that file, so it proves nothing.
4. It makes every original test file fail at once in the copy. A test command, such as `pytest` or `npm test`, that still passes hides failures, so its result counts as missing evidence. The exception is a command that runs only tests added during the task: it counts, once it fails with those tests broken too, but it does not show that existing behavior was kept. Another command that still passes, such as a build, runs no tests. The report says so, and it does not accept the task when no command at all runs the tests your project already has.
5. For a behavior linked with `--behavior-command` to a command that was not seen to run a test, it breaks all code in a fresh copy. A command that still passes does not look at the code, so it proves nothing.

When no existing test, helper or test setting changed, the normal run already covers the original tests and step 1 and 2 are skipped.

| Result | Meaning |
| --- | --- |
| Certain, fails the report | An original test fails on the present code. A test was removed, skipped, or pushed aside by `it.only`. |
| Worth a look | A test has fewer assertions or was edited, shared setup changed, or a helper, snapshot or test setting changed. There is a new `conftest.py` or `__mocks__` file. This does not affect the verdict. |
| Not known | The behavior has no linked test, the test was already skipped, no command runs it, the linked command does not look at the code, a test command passes although its tests fail, or the original tests cannot run in the copy. |

```bash
agentshield task create --agent codex --scope "Password reset" --files "src/auth/**" \
  --preserve "Login works" --behavior-test "1: src/auth/login.test.ts" --accept "npm test"
```

With only `--behavior-command`, AgentShield relies on your word that the command tests this behavior. When it did not see a test run, the report says so under the verdict. `--behavior-test` also shows that the command runs the named test. If an existing test has to change, name that file itself in `--files`. A glob such as `src/**` does not allow it. For work already done, use `--replaces`.

Limits:

- A behavior is only as well protected as its original test. What that test does not check is not noticed.
- Removed and skipped tests are read one by one in JavaScript, TypeScript and Python. For other languages only deleted and edited test files are reported. Test files are recognized by common names such as `*.test.ts`, `test_*.py` and `*_test.go`; tests inside source files, as in Rust, are not recognized.
- Tests that need `.env`, the `.git` folder, a submodule or another file that git ignores may not run in the copy. They count as missing evidence, not as passed.
- Moving code that an original test imports makes that test fail.
- Tests that were already failing cannot show anything. `start` tries the commands on the starting code and names those that fail, so that you can repair them first.
- The acceptance commands run up to four times in all, plus one to four short runs with failing tests or broken code, plus once or twice for each linked test file, and once more for the untested lines below. Then come up to ten minutes for the [changes that no test notices](#changes-that-no-test-notices).

### Code that looks for a test

Code can behave correctly only while a test runs, for example behind `if "pytest" in sys.modules` or `process.env.NODE_ENV === "test"`. Passing tests then say nothing about real use. When changed code outside the test files looks for such a sign, the report names the line and the verdict is `insufficient_evidence`. If you agree with it, allow it with `--allow-test-check`.

AgentShield knows the usual signs of pytest, unittest, Vitest, Jest and Node's test runner, and variables such as `TESTING`. A hidden way, or a check such as `typeof window`, is not recognized. The part that no test reached is then still in the next list.

### Changed lines that no test ran

A test can pass because it never reaches the changed code. With `--approved`, `report` runs the acceptance commands once more in a temporary copy. In that copy every changed place in a JavaScript, TypeScript or Python file reports that it was reached. The report then lists the rest:

| File | Line | Did not run |
| --- | --- | --- |
| src/price.js | 2 (part) | return 0; |
| src/upload.tsx | 40-46 | function warn() { |

"Part" means that another part of the line did run. When a condition changed, both of its outcomes must have been reached. While a line is listed, the verdict is `insufficient_evidence`. Ask for a test, or allow the file with `--allow-untested`.

Limits:

- A line that ran can still be wrong. If a test runs it but does not check its result, it is not listed.
- Only code that runs in Node.js or Python is seen. Code that your tests run in a real browser is listed although it ran.
- Python needs version 3.11 or newer. On 3.11 it cannot be measured while a coverage tool runs. A command that sets `PYTHONPATH` itself, or `tox`, can keep AgentShield from seeing the tests. The report says so.
- Test files are left out. Changed code in other languages is named as not measured. The next step tries it instead.
- When the commands do not work in the copy, the report says that it could not measure, instead of listing lines.

### Changes that no test notices

A test can run a line without checking its result. With `--approved`, `report` therefore puts the old code back in a temporary copy, one change at a time, and runs the acceptance commands. When they all still pass, no test can tell the old behavior from the new one:

| File | Line | Before | Now |
| --- | --- | --- | --- |
| src/risk.ts | 40 | if (score > 60) return "HIGH"; | if (score > 80) return "HIGH"; |

Passing tests say nothing about such a change, so the verdict is `insufficient_evidence`. There are two ways to settle it:

- Ask for a test that fails with the old code.
- Allow the file, because the change was only meant to tidy up or because you checked it yourself. Only you can do that, in the task: `agentshield task create --replaces <approval code> ... --allow-untested "src/risk.ts: <reason>"`. The report names the file and your reason under the verdict. The agent cannot do this for you, because the task then has another approval code.

This works for every programming language.

- It stops after ten minutes. A change that was not tried counts as missing evidence, never as passed. The report says how many minutes to allow with `--try-minutes`. When a Vitest or Jest command takes ten seconds or more, the tests that use the changed file run first. If one of them fails, the change was noticed and the other tests are not needed. If they pass, the whole command still runs. With other slow tests, name the quickest command first in `--accept`, because one failing command is enough. Let the test command stop at its first failure too, for example `--accept "npx vitest run --bail 1"`, `"npx jest --bail"` or `"pytest -x"`.
- Changes up to two lines apart are put back together. A new file is taken away as a whole, when its lines could not be measured.
- Deleted code is not tried, and neither are files that are not program code, such as styles and settings. The report names them under the verdict.
- A change that is not listed was noticed by some test. That does not show that it is right. For a mistake that no test asks about, in code that a test does notice, you still have to read the change.

### Does the same work always get the same verdict?

Yes, when the code, the task and the options are the same, with two exceptions:

- **Time.** A slow computer can try fewer changes in ten minutes. The verdict can then be `insufficient_evidence` where a faster one accepts. It is never the other way round: nothing is accepted because the time was up.
- **Tests that do not always give the same result.** AgentShield repeats a failed original test, but it cannot make an unreliable test reliable.

The report on GitHub uses the same rules, but [does not cover the same files](#local-report-and-github-report). `check` and `finish` give no verdict. `check` shows risk and scope, `finish` shows whether your commands pass. Only `report` decides.
