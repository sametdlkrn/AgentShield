# Task contracts, settings and approval codes

[Back to the README](../README.md)

What a task can say, what AgentShield measures against it, and how an approval code protects it.

## Task contracts

```bash
agentshield task create --agent codex --scope "Login form" \
  --files "src/ui/**,src/forms/**" \
  --preserve "Existing sessions stay valid" \
  --accept "npm test"
```

Optional parts of the contract:

- `--allow-dependency "zod: validates the form"` lets the agent add that dependency. The reason is required. Any other added dependency fails `check`.
- `--behavior-test "1: src/auth/**/*.test.ts"` records which tests cover the first `--preserve` behavior.
- `--behavior-command "1: 2"` links the first behavior to the second `--accept` command. The behavior then counts as preserved when that command passes with the original tests, without a claim from the agent.
- `--allow-test-check "src/log.ts: no logging in tests"` lets the changed code in that file [look at whether a test is running](../README.md#code-that-looks-for-a-test). The reason is required.
- `--allow-untested "src/list.ts: only tidied up"` accepts the changed code in that file [without a test that notices it](../README.md#changes-that-no-test-notices). The reason is required, and the report shows it under the verdict. A pattern such as `"src/**: only tidied up"` works too.
- `--replaces <approval code>` changes a contract you approved earlier, for example to allow one more file. Repeat the other options. The new task keeps the old starting point, so everything done since then is still measured. Use only the new code afterwards.

The task records the current commit. `agentshield check` then measures everything changed since that commit, including changes the agent has already committed. With several active tasks it measures from their common ancestor. `--files` is required; pass `"**"` to allow every file on purpose.

Create the task yourself, not through the agent. `task create` prints an approval code; see [Approval codes](#approval-codes).

Close the task with the agent's completion claims. A leading number links a claim to that acceptance command:

```bash
agentshield task complete <taskId> --claim "1: All tests pass" --claim "Docs are updated"
```

If the agent went beyond the contract, it can say why: `--reason "src/api.ts: the form calls it"` for a file, `--reason "zod: validates the form"` for a dependency. The report shows this as the agent's word. It never turns a failed check into a passed one.

AgentShield runs the acceptance commands from the task record and never runs claim text. Each claim is saved as `verified` (its command exited 0; the text of the claim is not checked), `refuted` (its command failed), or `unproven` (no linked command, or the command could not run). The link shows which command backs a claim, not that the command is a good test of it. The task stays active unless every acceptance command passes. Exit codes: `0` passed, `1` could not be verified, `2` a command failed.

Acceptance commands run with your permissions, through `cmd.exe` on Windows (not PowerShell) and `/bin/sh` elsewhere. A missing command shows as `refuted` on Windows, because `cmd.exe` reports it as an ordinary failure. They are not run when the record was edited by hand after AgentShield wrote it.

Each record carries a digest of its contract. `check` reports a record that was edited by hand, and `--fail-on-risk` rejects it. To change a contract, create a new task with `--replaces`. The digest catches edits, not a determined agent: anyone who can run AgentShield can also write a valid record, delete one, or add another. Approval codes close that gap.

## Approval codes

`task create` prints a code such as `7KQ2-9XWM-4T8C-P13N`. Keep it where the agent cannot change it, for example in a note on your phone, and run the check yourself:

```bash
agentshield check --fail-on-risk --approved <code>
agentshield report <taskId> --require-accepted --approved <code>
```

The code is a digest of the task contract and the rules in `agentshield.config.json`. It is not a secret; the agent gains nothing by reading it. It is not shown again, so create a new task if you lose it or if you change those rules.

With the code, these no longer pass:

- deleting, editing or replacing the task record,
- adding a wider task, or closing the task to end its limits,
- loosening `agentshield.config.json`,
- writing a passing result into the record: `report` runs the acceptance commands again.

Without the code, `check` still works but can be bypassed in these ways, and `report` never says `accepted`.

What the code does not cover:

- An agent under your user account can change AgentShield itself, or the output you read. For a result that does not depend on that machine, run the same command in CI or on another computer, with an AgentShield copy the agent did not touch. Add `--skip-ignored-files` there if the project had protected ignored files.
- Of the files that `.gitignore` already covered when the task started, only the protected ones are checked. See [Protected files that git ignores](#protected-files-that-git-ignores).
- Acceptance commands run code the agent may have written. Keep the tests that matter outside `--files`.
- AgentShield detects these changes. It does not prevent them. `guard` stops some of them, but not all.

## Configuration

AgentShield works without a settings file. To change the defaults, run `agentshield init` and edit `agentshield.config.json`:

```json
{
  "protectedPaths": [".env", "package.json", "src/auth/**", "src/payments/**", "firebase.rules"],
  "ignorePaths": ["node_modules/**", ".git/**", "dist/**", "build/**", ".next/**"],
  "allowedRiskLevel": "MEDIUM"
}
```

A changed file in `protectedPaths` raises the risk, and files in `ignorePaths` are not checked. [docs/risk-model.md](risk-model.md) explains the risk levels.

## Changes hidden from git

Some git settings keep a change out of `git status`. AgentShield measures around them, so these changes are listed and count against the scope like any other:

- edits behind `git update-index --assume-unchanged` or `--skip-worktree`, or with the old file size and time restored,
- edits behind a content filter, `core.fsmonitor`, `git replace`, or an ignored submodule,
- new files behind `.git/info/exclude`, `core.excludesFile`, or a rule that was not in a `.gitignore` when the task started.

`check` marks a change that `git status` would not show as "Change hidden from git status". If you use such a setting yourself, for example a personal ignore file, add those paths to `ignorePaths` before you create the task. Files left out by a sparse checkout count as deleted, and files behind a content filter other than Git LFS count as changed. This needs Git 2.31 or newer.

## Protected files that git ignores

Git keeps no version of an ignored file such as `.env`, so a change to it appears in no diff. `task create` therefore takes a fingerprint of every ignored file that is an environment file (`.env`, `.env.*`) or matches `protectedPaths`. `check` and `report` compare them, and a changed, deleted or new one counts like any other change. If your own work changes `.env` during a task, add it to `--files`.

- Paths in `ignorePaths` are left out. Other ignored files are not checked; add them to `protectedPaths` before you create the task.
- The fingerprints are stored under `.git/agentshield` and never committed. The task record holds only a digest made with a random key, so it does not help anyone guess a secret.
- Those fingerprints exist only in the clone where you created the task. Elsewhere, for example in CI, the check stops with exit code `1` unless you pass `--skip-ignored-files`. The result then says that these files were not checked.
- The comparison shows that a file changed, not what changed in it, and not that it was read.

## Installed packages

Git ignores `node_modules` and `.venv`, but your commands run with what is in them. A compiler or test tool changed there can report success for wrong code. `start` and `task create` therefore record what each installed package contains, and `report` compares it.

| What the report finds | Result |
| --- | --- |
| The packages are the same | Passed |
| A package changed, came or went, and no dependency file changed with it | `INSUFFICIENT EVIDENCE`. Install the packages again, for example with `npm ci`, and run the report again. |
| New packages or versions, together with a changed `package.json`, lockfile or `requirements.txt` | Does not count. The report names them under the verdict, because nobody looked inside them. |

If you expect a change, for example because a command generates code there, name the folder in `--files`: `"node_modules/.prisma/**"`. A pattern such as `**` does not allow it.

- The record is stored under `.git/agentshield`. With `--skip-ignored-files`, as on GitHub, nothing is compared, because the packages are installed fresh there.
- Every `node_modules` folder and Python environment inside the repository is read. Caches such as `node_modules/.cache` and compiled Python files are left out. Packages that Python finds outside the project are not compared.
- Python always compiles the source again when AgentShield runs a command, so an older compiled file in `__pycache__` cannot stand in for it.
