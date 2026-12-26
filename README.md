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

You run AgentShield yourself, in any git repository with at least one commit. **You can remember just one command:** `agentshield`. It shows where your task stands and guides you to the next step. Behind it are these commands, which you can also use directly:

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

Most people need only `agentshield`, which leads to `start`, `finish` and `report`. Every example is one line, so it works in PowerShell too. Replace the names and the code `7KQ2-9XWM-4T8C-P13N` with your own. `<taskId>` is a name such as `TASK-20261223174236`, which `agentshield task list` shows. `agentshield <command> --help` lists all options.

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
| `task create` | Records a task without creating a branch. With `--replaces` it changes a task, for example to allow one more file | See [Task contracts](docs/task-contracts.md#task-contracts) |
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

**What speaks for it**

- The source code is public under the MIT license, and its [tests run on GitHub](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml) for every change to `main`.
- It needs no account and no AI key, and has no telemetry. It does not send your code to us or to an AI service. It uses the network only through git, with your own repository.
- The checks are fixed rules and the commands you chose. No AI model judges the work.

**What it cannot do**

- **It is only as good as your tests.** It cannot know what a test should have asked. `ACCEPTED` does not prove that the code is free of errors.
- **It does not judge what a claim says.** "Verified" means that the linked command passed, not that the sentence is true.
- **It is not a lock and not a sandbox.** Your commands run code the agent may have written, with your permissions. `guard` stops direct edits, but not what a script writes.
- **An agent under your user account could change AgentShield itself.** For a result that does not depend on your computer, use the [GitHub checks](docs/github-checks.md).
- **It is a young project**, and nobody outside it has audited it.

[All limits, and why package scanners show alerts](docs/trust.md). Please report security problems as described in [SECURITY.md](SECURITY.md).

## If something goes wrong

| What you see | What to do |
| --- | --- |
| npm stops with `EEXIST` | Another package already provides the `agentshield` command. For AgentShield 0.2.0 or older, run `npm uninstall -g agentshield` and install again. |
| `Commit, move or remove these files first` | You have unsaved work in git. Commit it, then run `start` again. |
| `Outside the task` | The agent changed a file you did not allow. Undo that change, or [widen the task](docs/task-contracts.md#task-contracts) with `--replaces`. |

Anything else: [open an issue](https://github.com/sametdlkrn/AgentShield/issues).

## Reference

The rest of this page describes every feature in detail. You do not need it to get started. The commands are explained [above](#every-command-with-an-example).

Every option of a task, approval codes, the settings file, and what AgentShield measures, such as changes that git hides: [docs/task-contracts.md](docs/task-contracts.md).

## Decision report

The rules behind each verdict: [docs/report.md](docs/report.md).

## Several branches, and undoing work in detail

[docs/several-branches.md](docs/several-branches.md)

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
