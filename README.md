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

**Contents:** [Install](#install) · [Use it](#use-it-in-your-project) · [Try it safely](#try-it-in-a-few-minutes) · [Commands](#the-commands-behind-it) · [Can you trust it?](#can-you-trust-it) · [Problems](#if-something-goes-wrong) · [Read more](#read-more)

## Install

You need [Node.js](https://nodejs.org) 18 or newer and [Git](https://git-scm.com) 2.31 or newer. Open a terminal and run:

```bash
npm install -g agentshield-contract
agentshield --version
```

The second command shows the version number when the installation worked. The package is called `agentshield-contract`, the command `agentshield`. The npm packages `agentshield` and `agentshield-cli` belong to other projects. To update, run the first command again. To remove it, run `npm uninstall -g agentshield-contract`.

## Use it in your project

Go to your project in a terminal and enter one command:

```bash
agentshield
```

It shows where your task stands and offers the steps that fit. Press Enter for the usual next one. You need the same command each time:

| When | What `agentshield` does |
| --- | --- |
| **Before the agent starts** | Asks five short questions, each with an example: what the agent should do, which files it may change, which commands must pass, what must keep working, and the name of the new branch. Then it shows an **approval code** and a text you can give to your agent. |
| **While the agent works** | Shows which files changed, and warns when one is outside the task. |
| **Before a commit** | Looks for a mistake in about a minute. This is a quick look, not a verdict. |
| **When the agent says it is done** | Runs all your commands. Only when they pass and no other file changed does it ask to commit and push. |
| **Before you merge** | Asks for your approval code, runs the full check and gives the verdict. This can take many minutes, because your tests run several times. |

After an agent has changed two files, it looks like this:

```text
Branch: task/add-a-discount
Task: Add a discount
Changed: src/price.js, test/discount.test.js

  1. Look for a mistake, in about a minute (no verdict)
  2. The agent says it is done: run every command, then commit
  3. Show the text for the agent
  4. Set up more protection: stop agents while they work, check pull requests on GitHub
  5. Show every command
Number, Enter for 1, or q to stop:
```

**Keep the approval code where the agent cannot change it**, for example in a note on your phone. It is not shown again. It shows later that nobody changed the task in the meantime.

### Good to know when you describe a task

- **Files:** name only what the agent needs, for example `src/login/**`. Any other change stops the task at the end.
- **Existing tests:** do not name an existing test file unless it has to change. AgentShield then judges by its new version.
- **New behavior needs a test.** Name the place where the new test file goes. Without a test, the verdict cannot be `ACCEPTED`.
- **Only tidying up**, where nothing should change? Say so when you start: `agentshield start --allow-untested "src/list.ts: only tidied up"`.
- **Your own unfinished changes:** commit or move them first, because they would count as the agent's work.

### The three verdicts

| Verdict | What it means | What to do |
| --- | --- | --- |
| `ACCEPTED` | Every check passed, and a test notices every change in the code, except where you allowed it without one. | Read the change and decide whether to merge it. |
| `REJECTED` | At least one check failed. | The report names the file and the reason. Send the work back or undo it. |
| `INSUFFICIENT EVIDENCE` | Nothing failed, but something was not shown, for example because no test covers it. | The report lists what is missing. Often one more test is enough. |

The report starts with what to do now and with short answers: Yes, No or Not known. Yes is always the good answer. The proof follows below. [More about the report](docs/report.md)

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

**2. Start a task.** `agentshield` alone would ask you for each part. Here everything is given at once, so enter this as one line:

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

## The commands behind it

You can use every step directly, for example in a script. [Every command, with an example](docs/commands.md)

| Command | What it does |
| --- | --- |
| `agentshield start` | Records the task, creates a branch and shows the approval code |
| `agentshield quick` | Looks for a mistake with only the tests that belong to the change. Never a verdict |
| `agentshield finish` | Checks the files, runs all commands, then asks before it commits and pushes |
| `agentshield report --require-accepted --approved <code>` | Gives the verdict |
| `agentshield check` | Shows the risk of the present changes and the files outside the task. Runs no tests |
| `agentshield guard on` | Stops Claude Code and Codex when they edit a file outside the task. [What it can and cannot stop](docs/commands.md#a-quick-look-while-the-agent-works) |
| `agentshield github` | Sets up the same checks for every pull request. [GitHub checks](docs/github-checks.md) |
| `agentshield combine`, `premerge`, `undo-plan` | Try whether several branches work together, or whether one task can be undone. [Several branches](docs/several-branches.md) |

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
| `This folder is not a git repository` | Go to the folder of your project. If it does not use git yet, enter the commands that AgentShield shows. |
| `Commit, move or remove these files first` | You have unsaved work in git. Commit it, then run `agentshield` again. |
| `The task does not allow` or `Outside the task` | The agent changed a file you did not allow. Undo that change, or [widen the task](docs/task-contracts.md#task-contracts) with `--replaces`. |
| The approval code is lost | It cannot be shown again. The report still lists what was recorded, but cannot say `ACCEPTED`. |
| The report takes too long | [How to make it faster](docs/report.md#changes-that-no-test-notices), for example by stopping at the first failing test. |

Anything else: [open an issue](https://github.com/sametdlkrn/AgentShield/issues).

## Read more

- [Every command, with an example](docs/commands.md)
- [The decision report](docs/report.md): the rules behind each verdict
- [Task contracts, settings and approval codes](docs/task-contracts.md): every option of a task, and changes that git hides
- [Several branches, and undoing work](docs/several-branches.md)
- [Checking every pull request on GitHub](docs/github-checks.md)
- [Risk levels](docs/risk-model.md)
- [Trust and limits](docs/trust.md)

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
