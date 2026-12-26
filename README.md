# AgentShield: check what your AI coding agent really changed

You give an AI agent a task. It says "done, all tests pass". AgentShield helps you find out whether that is true, and whether the agent stayed within the task.

[![CI](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml/badge.svg)](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agentshield-contract)](https://www.npmjs.com/package/agentshield-contract)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![Demo: an agent breaks price.js and edits the test so that it still passes. AgentShield also runs the original test, answers REJECTED and names price.js. After a fix the verdict is ACCEPTED, which means that the checks passed, not that the code is free of errors.](https://raw.githubusercontent.com/sametdlkrn/AgentShield/main/docs/demo.gif)

The agent in this demo was played by us. The output is real and shortened at `[...]`. You can [try the rejected part yourself](#try-it-in-a-few-minutes).

It works in three steps:

1. **Before the work**, you write down what the agent may change, what must keep working, and which commands must pass.
2. **The agent works** as usual. AgentShield works with any coding agent, because it looks at the files in git and not at the agent.
3. **After the work**, AgentShield compares the result with what you wrote down, runs your commands itself, and gives one verdict: `ACCEPTED`, `REJECTED` or `INSUFFICIENT EVIDENCE`, with the reasons.

**Contents:** [Install](#install) · [Try it](#try-it-in-a-few-minutes) · [Use it in your project](#use-it-in-your-project) · [Read the report](#how-to-read-the-report) · [Commands](#every-command-with-an-example) · [Can you trust it?](#can-you-trust-it) · [Problems](#if-something-goes-wrong) · [Reference](#reference)

## Install

You need [Node.js](https://nodejs.org) 18 or newer and [Git](https://git-scm.com) 2.31 or newer. Open a terminal and run:

```bash
npm install -g agentshield-contract
agentshield --version
```

The second command shows the version number when the installation worked. The package is called `agentshield-contract`, the command `agentshield`. The npm packages `agentshield` and `agentshield-cli` belong to other projects. To update, run the first command again. To remove it, run `npm uninstall -g agentshield-contract`.

## Try it in a few minutes

This example plays an agent that breaks the code and then changes the test, so that everything still looks fine. Nothing leaves your computer.

**1. Make a small project.** Create an empty folder with these two files:

`price.js`

```js
exports.total = (prices) => prices.reduce((sum, price) => sum + price, 0);
```

`price.test.js`

```js
const test = require("node:test");
const assert = require("node:assert");
const { total } = require("./price");

test("adds the prices", () => assert.equal(total([10, 5]), 15));
```

Open a terminal in that folder and save this first version:

```bash
git init -b main
git add .
git commit -m "First version"
```

**2. Start a task.** Enter this as one line:

```bash
agentshield start feature/rounding --scope "Round the total" --files "*.js" --preserve "Totals stay correct" --accept "node --test" --behavior-command "1: 1"
```

`"1: 1"` means that the first thing to preserve is tested by the first command. Write down the approval code that appears. You need it in step 4.

**3. Play the careless agent.** In `price.js`, change `sum + price` to `sum - price`. In `price.test.js`, change `15));` to `-15));`. The total is now wrong, but the test passes. Then finish the task, and answer `y` when it asks to commit:

```bash
agentshield finish --no-push --claim "1: All tests pass"
```

**4. Ask for the verdict**, with your own code in place of the example code:

```bash
agentshield report --require-accepted --approved 7KQ2-9XWM-4T8C-P13N
```

The report starts like this. The lines are copied from a real run and shortened where you see `[...]`:

```text
**Verdict: REJECTED**

Do not merge this work yet. 2 of 14 checks failed.

## What to do now

1. Something that worked before is now broken: Totals stay correct. The tests from before
   the task pass with the old code and fail with the new code ("node --test").
   Look here first: price.js. Send the work back. [...]

## Short answers

- Did the agent change only files you allowed? **Yes.** 2 files changed.
- Does what you wanted to keep still work? **No.** Totals stay correct
- Do the commands you chose pass? **Yes.** node --test
[...]
```

The agent's claim was true: all tests passed. The work was still wrong. AgentShield noticed because it also ran the original test.

## Use it in your project

You run both commands yourself, in any git repository with at least one commit.

**Before the agent starts**, run `agentshield start`. It asks you for each part of the task, creates a branch, and shows an approval code. Keep the code where the agent cannot change it, for example in a note on your phone.

**While the agent works**, AgentShield can stop Claude Code and Codex at a file outside the task, also when they openly write to it from the terminal. Switch this on once for your computer with `agentshield guard on`; see [guard](#a-quick-look-while-the-agent-works).

**Before a commit**, `agentshield quick` looks for a mistake in about a minute. It is not a verdict; see [quick](#a-quick-look-while-the-agent-works).

**When the agent says it is done**, run `agentshield finish`. It checks which files changed and runs your commands. Only when all of that passes does it ask to commit and push. Add `--no-push` to keep the work on your computer.

**For the verdict**, run `agentshield report --require-accepted --approved <code>`.

| Verdict | What to do |
| --- | --- |
| `ACCEPTED` | The contract checks passed, and a test notices every change in the code, except where you allowed it without one. Read the change and decide whether to merge it. |
| `REJECTED` | At least one check failed. The report says which one. Send the work back or undo it. |
| `INSUFFICIENT EVIDENCE` | Nothing failed, but something was not shown. The report lists what is missing. |

Good to know when you describe the task:

- Name only the files the agent needs, for example `src/login/**`. Anything else it changes stops `finish`.
- Do not name an existing test file unless it has to change. AgentShield then judges by its new version.
- Every behavior needs a command or test that covers it. Without one, the report cannot accept the task.
- New behavior needs a test too. Is the task only tidying up, where nothing should change? Then say so with `--allow-untested "src/list.ts: only tidied up"`.
- Commit or move your own unfinished changes first. `start` stops otherwise, because they would count as the agent's work.

### Options of start and finish

You can give every part in the command, as in the example above. `start` asks only for what is missing and never fills in a part by itself. If the repository has the [GitHub checks](#github-checks), it shows the complete line for `AGENTSHIELD_APPROVALS` instead of the code alone.

- `--from <branch>` for `start` and `--into <branch>` for `finish` name a branch other than the default one. The pushed version of that branch is used. A branch that was never pushed is taken from your computer.
- `start` runs the commands once on the starting code and names those that already fail. Repair such tests first, unless making them pass is the task. `start --no-try` leaves this out.
- `finish -m <message>` sets the commit message. Otherwise it is the scope.
- `finish --yes` commits and pushes without asking.
- If you answer no or the push fails, run `finish` again. The tests are not repeated while the code is the same.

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

## Every command, with an example

Most people need only `start`, `finish` and `report`. Every example is one line, so it works in PowerShell too. Replace the names and the code `7KQ2-9XWM-4T8C-P13N` with your own. `<taskId>` is a name such as `TASK-20261223174236`, which `agentshield task list` shows. `agentshield <command> --help` lists all options.

### For every task

**`start`** writes down the task before the agent begins, creates a branch, and shows your approval code. Without options it asks you for each part.

```bash
agentshield start feature/login --scope "Add a login form" --files "src/login/**" --preserve "Logout still works" --accept "npm test" --behavior-command "1: 1"
```

This means: the agent may change only `src/login`, logging out must still work, and `npm test` must pass and shows both.

**`finish`** is for when the agent says it is done. It checks which files changed, runs your commands, and asks before it commits and pushes.

```bash
agentshield finish --claim "1: All tests pass"
```

The claim is what the agent says. The `1` names your first command as the one that shows it. If the agent changed a file you did not allow, `finish` stops with `Not finished. Nothing was committed.` and names the file. It also stops when nothing changed since the task started, and when a Vitest, Jest, Playwright or Mocha command names a test file that does not exist, because a passing command would then show nothing about the work.

**`report`** gives the verdict. It runs your commands again and also uses the tests from before the task.

```bash
agentshield report --require-accepted --approved 7KQ2-9XWM-4T8C-P13N
```

Add `--out ../reports` to save the report as files. [How to read the report](#how-to-read-the-report) explains the result.

### A quick look while the agent works

**`quick`** looks for a mistake before a commit. It checks the files outside the task and removed or skipped tests, then runs your commands with only the test files that changed or use the changed code. It stops at the first problem, or after 60 seconds.

```bash
agentshield quick
```

```text
Nothing wrong found so far. This is not a verdict.
Passed:
- npm run build
- src/price.test.ts
No result, because the time was up, the check stopped earlier, or the file cannot be run on its own:
- src/checkout.test.ts
Not run: 12 test file(s) without a known link to the change. They can still fail.
```

- **It never says `ACCEPTED`.** Only `report` gives a verdict. `quick` records nothing, so `finish` and `report` run everything again.
- **More time:** `agentshield quick --seconds 180`
- **Exit code:** `0` when nothing wrong was found so far, `2` for a problem, `1` when nothing ran to its end.
- **Which tests it picks:** it follows the imports in JavaScript, TypeScript and Python files. It can miss a link, for example when a test starts your finished program. Single test files work with Vitest, Jest, Mocha, `node --test` and pytest. Any other command, and one that already names files or folders, runs as it is until its time is up.

**`check`** shows how risky the present changes are and which files are outside the task. It runs no tests and changes nothing.

```bash
agentshield check
```

```text
MEDIUM RISK (30/100)
1 changed file(s) that the task does not allow.
- File that the task does not allow: notes.txt
```

**`explain`** shows only the reasons for that risk and what you can do: `agentshield explain`

**`protected`** lists only changes in protected files, such as `.env`: `agentshield protected`

**`revert-unrelated`** takes back edits to files outside the task. It lists the files and waits until you type `yes`. Edits that are not committed are lost for good. New files stay.

```bash
agentshield revert-unrelated
```

**`guard`** stops Claude Code and Codex when they edit a file that the task does not allow. The agent is told why, and that it should ask you. `guard on` adds a few entries to your settings of each agent it finds, in `~/.claude/settings.json` and `~/.codex/hooks.json`. They work in every project, and do nothing where no task is active.

```bash
agentshield guard on
```

- **Codex** stops nothing until you trust the three AgentShield hooks. In the desktop app, open Settings > Hooks; entering `/hooks` in the chat does nothing there. In the terminal, start `codex` and enter `/hooks`. If the app shows no hooks, do it in the terminal and then start the app again. After an update that changes the entries, Codex asks again.
- **Test it once:** let the agent run any terminal command, for example `git status`, then run `agentshield guard`.
- **From the terminal**, two things happen:
  - A command that openly names a file outside the task as its target is stopped before it runs. AgentShield knows `>`, `>>`, `tee`, `sed -i`, `perl -i`, `cp`, `mv`, `rm` and `touch`, and in PowerShell `>`, `Set-Content`, `Add-Content`, `Out-File`, `Copy-Item`, `Move-Item`, `Remove-Item`, `New-Item` and their short names.
  - What a script, `npm run` or another program writes cannot be seen in the command, and neither can a name such as `$FILE` or `*.js`. So after every command, AgentShield compares the files with the task and tells the agent at once what does not fit. The change has already happened then. Each change is told once.
- While a task is active, this comparison makes every terminal command take a little longer, more so in a large project and on Windows. A command that goes on in the background is compared after the next one, or at the end of the turn.
- To widen the task you still need a new task. There is no quick permission for a single file, so that more room is always your decision.
- When the agent wants to end its turn, it is told once which changed files and added packages the task does not allow. Your commands are not run at that point.
- It works only for agents that run on your computer. A cloud session, for example one that Claude Code runs on the web, is not stopped, even when its files are copied to your folder afterwards.
- An agent can ignore the message or switch the guard off, so the verdict still comes from `report`.
- `agentshield guard` shows when each agent last asked about an edit or a command, and when files were last compared after one. Until then it says that nothing shows that it works. `agentshield guard off` removes the entries. `--agent claude` or `--agent codex` names only one of them.

### Several branches, and undoing work

**`combine`** answers: do these finished branches still work when they are merged together? It tries this in a temporary copy.

```bash
agentshield combine feature/login feature/tax --into origin/main --approved <code of the first task> --approved <code of the second task>
```

**`premerge`** asks the same for one branch and each other open branch, and finds those by itself. `approvals.txt` holds one line per branch: its name, a space, and its approval code.

```bash
agentshield premerge feature/login --into origin/main --approvals approvals.txt
```

**`undo-plan`** answers: can I take back this one task without breaking the others? It only tries it in a copy. When it works, you get the commands to run yourself.

```bash
agentshield undo-plan <taskId> --from origin/main
```

### The single steps behind start and finish

You need these only to change a task or to work without `start` and `finish`.

| Command | What it does | Example |
| --- | --- | --- |
| `task list` | Shows all tasks, their limits and their names | `agentshield task list` |
| `task create` | Records a task without creating a branch. With `--replaces` it changes a task, for example to allow one more file | See [Task contracts](#task-contracts) |
| `task complete` | Runs the commands of a task and closes it, without a commit | `agentshield task complete <taskId> --claim "1: All tests pass"` |
| `task resolve` | Settles a merge conflict in `AGENT_TASKS.md` by keeping the tasks of both branches | `agentshield task resolve` |

### Setup and project notes

| Command | What it does | Example |
| --- | --- | --- |
| `init` | Creates the settings file, a task file and a project summary. You need it only to change the defaults | `agentshield init` |
| `github` | Writes the workflows that check every pull request, and shows the settings to make on GitHub. Run it again after an update | See [GitHub checks](#github-checks) |
| `doctor` | Shows whether git, the settings and the files are in place | `agentshield doctor` |
| `scan`, `update-context` | Both write a fresh project summary for agents to `AGENT_CONTEXT.md` | `agentshield scan` |
| `analyze --ai` | An older, simpler risk check in Python. Despite its name, it uses fixed rules and no AI model | `agentshield analyze --ai` |

## Can you trust it?

**What you can check**

- The source code is public under the MIT license, and its [tests run on GitHub](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml) for every change to `main`.
- AgentShield needs no account and no AI key, and has no telemetry. It does not send your code to us or to an AI service. It uses the network only through git, with your own repository, for example when you confirm a push.
- AgentShield is developed with AgentShield. The task records are in [AGENT_TASKS.md](AGENT_TASKS.md).
- The checks are fixed rules and the commands you chose. No AI model judges the work.

**What package scanners report**

Scanners such as [Socket](https://socket.dev/npm/package/agentshield-contract) list what a package is able to do. These alerts are not known vulnerabilities. For AgentShield they are right, and this is why:

| Alert | Why AgentShield does it |
| --- | --- |
| Shell access | It runs the commands you wrote into the task, such as `npm test`, in the shell, because running them is the check. It also starts git and, for Python projects, Python. A report on work you do not trust runs that code, so read [what it cannot do](#can-you-trust-it) first. |
| Environment variable access | It reads the folders of Claude Code and Codex (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), your Node.js and git settings, and on GitHub the approval codes and the pull request. Git and your commands get your environment variables too, as when you start them yourself. |
| URL strings | The code holds one address, `github.com`. It builds the links to your repository that you see in the terminal. AgentShield does not open them. |

Neither AgentShield nor the packages it installs contain code that opens a network connection. Git does, and your own commands can.

**What it cannot do**

- It is not a lock. [`guard`](#a-quick-look-while-the-agent-works) stops direct edits and open writes from the terminal by Claude Code and Codex. It does not stop what a script or another program writes, and it does not cover other agents. The report shows afterwards what happened.
- It is only as good as your tests. The report lists [changed lines that no test ran](#changed-lines-that-no-test-ran) and [changes that no test notices](#changes-that-no-test-notices), and does not accept them without your permission, but it cannot know what a test should have asked. `ACCEPTED` does not prove that the code is free of errors.
- It does not judge what a claim says. "Verified" means that the linked command passed. "All tests pass" can be measured that way. "The payment system is secure" cannot, whatever the exit code is.
- A report on your computer and one on GitHub [do not cover the same](#local-report-and-github-report).
- Your commands run code the agent may have written, with your permissions. AgentShield is not a sandbox.
- An agent under your user account could change AgentShield itself. For a result that does not depend on your computer, use the [GitHub checks](#github-checks). [Approval codes](#approval-codes) explains the remaining gaps.
- It is a young project, and nobody outside it has audited it. Please report security problems as described in [SECURITY.md](SECURITY.md).

## If something goes wrong

| What you see | What to do |
| --- | --- |
| npm stops with `EEXIST` | Another package already provides the `agentshield` command. For AgentShield 0.2.0 or older, run `npm uninstall -g agentshield` and install again. |
| `Commit, move or remove these files first` | You have unsaved work in git. Commit it, then run `start` again. |
| `Outside the task` | The agent changed a file you did not allow. Undo that change, or [widen the task](#task-contracts) with `--replaces`. |

Anything else: [open an issue](https://github.com/sametdlkrn/AgentShield/issues).

## Reference

The rest of this page describes every feature in detail. You do not need it to get started. The commands are explained [above](#every-command-with-an-example).

### Configuration

AgentShield works without a settings file. To change the defaults, run `agentshield init` and edit `agentshield.config.json`:

```json
{
  "protectedPaths": [".env", "package.json", "src/auth/**", "src/payments/**", "firebase.rules"],
  "ignorePaths": ["node_modules/**", ".git/**", "dist/**", "build/**", ".next/**"],
  "allowedRiskLevel": "MEDIUM"
}
```

A changed file in `protectedPaths` raises the risk, and files in `ignorePaths` are not checked. [docs/risk-model.md](docs/risk-model.md) explains the risk levels.

### Task contracts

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
- `--allow-test-check "src/log.ts: no logging in tests"` lets the changed code in that file [look at whether a test is running](#code-that-looks-for-a-test). The reason is required.
- `--allow-untested "src/list.ts: only tidied up"` accepts the changed code in that file [without a test that notices it](#changes-that-no-test-notices). The reason is required, and the report shows it under the verdict. A pattern such as `"src/**: only tidied up"` works too.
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

### Changes hidden from git

Some git settings keep a change out of `git status`. AgentShield measures around them, so these changes are listed and count against the scope like any other:

- edits behind `git update-index --assume-unchanged` or `--skip-worktree`, or with the old file size and time restored,
- edits behind a content filter, `core.fsmonitor`, `git replace`, or an ignored submodule,
- new files behind `.git/info/exclude`, `core.excludesFile`, or a rule that was not in a `.gitignore` when the task started.

`check` marks a change that `git status` would not show as "Change hidden from git status". If you use such a setting yourself, for example a personal ignore file, add those paths to `ignorePaths` before you create the task. Files left out by a sparse checkout count as deleted, and files behind a content filter other than Git LFS count as changed. This needs Git 2.31 or newer.

### Protected files that git ignores

Git keeps no version of an ignored file such as `.env`, so a change to it appears in no diff. `task create` therefore takes a fingerprint of every ignored file that is an environment file (`.env`, `.env.*`) or matches `protectedPaths`. `check` and `report` compare them, and a changed, deleted or new one counts like any other change. If your own work changes `.env` during a task, add it to `--files`.

- Paths in `ignorePaths` are left out. Other ignored files are not checked; add them to `protectedPaths` before you create the task.
- The fingerprints are stored under `.git/agentshield` and never committed. The task record holds only a digest made with a random key, so it does not help anyone guess a secret.
- Those fingerprints exist only in the clone where you created the task. Elsewhere, for example in CI, the check stops with exit code `1` unless you pass `--skip-ignored-files`. The result then says that these files were not checked.
- The comparison shows that a file changed, not what changed in it, and not that it was read.

### Installed packages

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

### Approval codes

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

## Decision report

[How to read the report](#how-to-read-the-report) explains its parts. This section describes the rules behind them. In JSON the steps and answers are under `answers`; `answers.hints` holds the points that do not change the verdict.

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
| Installed packages, such as `node_modules` | [Compared](#installed-packages) with the start of the task | Installed again from the lockfile, not compared |
| AgentShield itself | An agent under your account could change it | The version is set on the default branch |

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

## Several agents at once

Two changes can each be fine and still break each other, even when git merges them without a conflict. `combine` tests them together before you merge anything:

```bash
agentshield combine feature/reset feature/sessions --into origin/main \
  --approved <code of the first task> --approved <code of the second task>
```

It merges the committed work into a temporary copy and runs the acceptance commands of all these tasks there. Your branches and project folder are not changed. When a command fails, it runs on each branch alone as well, and once more on the combined code.

| Result | Meaning |
| --- | --- |
| Problems, `CONFLICT`, exit code `2` | Git cannot merge the branches. A command passes with its own branch alone and fails twice on the combined code. One branch removes or skips a test linked to another task's behavior. |
| Not known, `INSUFFICIENT EVIDENCE`, exit code `1` | A branch has no approved task, a behavior has no linked test, a command fails on its own branch too, or there is uncommitted work. Another branch changes dependencies, which the copy may lack. |
| Worth a look | Two branches changed different places in one file, or one uses a JavaScript or TypeScript file that another changed. This does not affect the verdict. |
| `COMPATIBLE`, exit code `0` | Every command passes on the combined code. |

`COMPATIBLE` covers only what the commands test, and does not replace the report of each task. Needs Git 2.38 or newer. The limits of [temporary copies](#existing-behavior) apply here too.

### Before every merge

`premerge` finds the other open branches itself and tries yours with each of them, one pair at a time:

```bash
agentshield premerge feature/login --into origin/main --approvals approvals.txt
```

`approvals.txt` has the lines of the `AGENTSHIELD_APPROVALS` variable, `<branch> <approval code>`. The branches are looked up where the target is: with `origin/main`, the pushed ones. Merged and deleted branches are skipped, and open branches without a line are named as not checked.

For example, one agent changes what a session holds while another renews the login screen that reads it. Both pass their own tests, and git merges them. `premerge` runs both tasks' tests on the merged code and shows the failure. It sees only what a test of one of the tasks covers.

Exit code `2` means that the pair itself breaks. `1` means that something could not be shown, for example because the other branch is unfinished or cannot be merged on its own. Three branches that break only together are not found until one of them is merged. On GitHub this runs for [every pull request](docs/github-checks.md).

### After the first branch is merged

Bring the other branch up to date and check it again:

```bash
git fetch
git merge origin/main
agentshield task resolve   # only when git reports a conflict in AGENT_TASKS.md
git commit --no-edit       # only after a conflict
agentshield report --approved <code> --target origin/main
```

With `--target`, `check` and `report` leave out work that came from that branch, so the other agent's files do not count as outside the scope. `report` also uses the target's present tests as the original ones, runs the commands of tasks merged in the meantime, and reports missing evidence while the branch lacks commits of the target. A local branch or remote-tracking ref can be moved by an agent on your computer; on GitHub the target comes from GitHub itself.

## Undoing one agent's work

`undo-plan` answers whether one task can be taken back without breaking the others:

```bash
agentshield undo-plan <taskId> --from origin/main
agentshield undo-plan <taskId> --from origin/main --with feature/sessions --approved <code of the task on that branch>
```

It finds the commits that brought the task, undoes them in a temporary copy, and runs the acceptance commands of every remaining task there. With `--with`, it also merges that open branch into the result and runs the commands of its approved tasks. Your files and branches are not changed. When the undo is possible, the plan ends with the commands for you to run. They work on a new branch and record the undo as a task, so it can go through a pull request like any other change.

| Verdict | Exit code | Meaning |
| --- | --- | --- |
| `SAFE TO UNDO` | `0` | Git can undo it, and every command of the other tasks still passes. |
| `UNCERTAIN` | `1` | No break was shown, but something is open: commits that may belong to the task, code that still imports a deleted file, changed packages, a command that already failed before, or a branch without an approval code. |
| `BREAKS OTHER WORK` | `2` | A command of another task passes now and fails twice after the undo, that task loses its only linked test, or an open branch no longer merges or would bring the undone work back. |
| `CANNOT BE UNDONE ON ITS OWN` | `2` | Later work changed the same or neighboring lines, or the same merge also brought another task. |

Files that the undo and later work both changed in different places are listed under "Worth a look". They do not affect the verdict.

- **Finding the work.** A task merged with a pull request is one merge or squash commit, which is certain. For commits made directly on the branch, AgentShield lists those that may belong to the task and asks you to name them all with `--commit`.
- **Tasks that belong together**, for example after `--replaces`, are undone together with `--also <taskId>`.
- **Work that is not merged yet** needs no undo: leave its branch out. To take one task out of a branch that holds several, pass that branch as `--from`.
- **Uncommitted edits** are not covered. `revert-unrelated` discards those when they are outside the task scope, and it changes your files.

`SAFE TO UNDO` covers only what the commands test. The commands come from the task records on the `--from` branch and run with your permissions, so name a branch whose tasks you accepted. The limits of [temporary copies](#existing-behavior) apply here too. Needs Git 2.38 or newer.

## GitHub checks

GitHub can check every pull request, so that the result does not depend on your computer. In the top folder of your repository, run:

```bash
agentshield github
```

This writes the workflows and prints up to three steps with their addresses: merge the files, allow the scope check in a public repository, and import the rules that make the checks mandatory. From then on, `start` shows a line for each task that you add to a repository variable.

Every pull request then gets three checks: `check` and `report` must pass, and `premerge` warns when it breaks together with another open branch. Daily use, pull requests from forks and limits: [docs/github-checks.md](docs/github-checks.md).

## VS Code

The sidebar shows the risk level, changed files, warnings and active tasks. It is not in the marketplace yet. To install it from the source:

```bash
git clone https://github.com/sametdlkrn/AgentShield.git
cd AgentShield
npm ci
npm run vscode:install
```

## Contributing and license

Bug reports and ideas are welcome in the [issues](https://github.com/sametdlkrn/AgentShield/issues). See [CONTRIBUTING.md](CONTRIBUTING.md) to work on the code. AgentShield is under the [MIT license](LICENSE).
