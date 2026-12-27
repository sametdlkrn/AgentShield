# Every command, with an example

[Back to the README](../README.md)

Most people need only `agentshield`, which leads to the commands below. Every example is one line, so it works in PowerShell too. Replace the names and the code `7KQ2-9XWM-4T8C-P13N` with your own. `<taskId>` is a name such as `TASK-20261223174236`, which `agentshield task list` shows. `agentshield <command> --help` lists all options.

## The guide

**`agentshield`** alone shows where your task stands and guides you to the next step. It runs the same commands as below, asks before it creates, commits or pushes anything, and Enter takes the usual next step. Without a terminal, for example when an agent runs it, it asks nothing: it shows the state and names the next command.

```bash
agentshield
```

## For every task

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

Add `--out ../reports` to save the report as files. [How to read the report](report.md#how-to-read-the-report) explains the result.

## A quick look while the agent works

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

- **It never says `ACCEPTED`.** Only `report` gives a verdict. `quick` records nothing in the task, so `finish` and `report` run everything again.
- **More time:** `agentshield quick --seconds 180`
- **Exit code:** `0` when nothing wrong was found so far, `2` for a problem, `1` when nothing ran to its end.
- **Which tests it picks:** it follows the imports in JavaScript, TypeScript and Python files. It can miss a link, for example when a test starts your finished program. Changed tests run first, then those closest to the change: a test named like the changed file, or one that uses names from the changed lines. A test that was too slow for the time last time runs last. `quick` keeps those times in `.git/agentshield`. Single test files work with Vitest, Jest, Mocha, `node --test` and pytest. Any other command, and one that already names files or folders, runs as it is until its time is up.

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

## Several branches, and undoing work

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

## The single steps behind start and finish

You need these only to change a task or to work without `start` and `finish`.

| Command | What it does | Example |
| --- | --- | --- |
| `task list` | Shows all tasks, their limits and their names | `agentshield task list` |
| `task create` | Records a task without creating a branch. With `--replaces` it changes a task, for example to allow one more file | See [Task contracts](task-contracts.md#task-contracts) |
| `task complete` | Runs the commands of a task and closes it, without a commit | `agentshield task complete <taskId> --claim "1: All tests pass"` |
| `task resolve` | Settles a merge conflict in `AGENT_TASKS.md` by keeping the tasks of both branches | `agentshield task resolve` |

## Setup and project notes

| Command | What it does | Example |
| --- | --- | --- |
| `init` | Creates the settings file, a task file and a project summary. You need it only to change the defaults | `agentshield init` |
| `github` | Writes the workflows that check every pull request, and shows the settings to make on GitHub. Run it again after an update | See [GitHub checks](github-checks.md) |
| `doctor` | Shows whether git, the settings and the files are in place | `agentshield doctor` |
| `scan`, `update-context` | Both write a fresh project summary for agents to `AGENT_CONTEXT.md` | `agentshield scan` |
| `analyze --ai` | An older, simpler risk check in Python. Despite its name, it uses fixed rules and no AI model | `agentshield analyze --ai` |

## Options of start and finish

You can give every part in the command, for example `agentshield start feature/login --scope ... --files ...`. `start` asks only for what is missing and never fills in a part by itself. If the repository has the [GitHub checks](github-checks.md), it shows the complete line for `AGENTSHIELD_APPROVALS` instead of the code alone.

- `--from <branch>` for `start` and `--into <branch>` for `finish` name a branch other than the default one. The pushed version of that branch is used. A branch that was never pushed is taken from your computer.
- `start` runs the commands once on the starting code and names those that already fail. Repair such tests first, unless making them pass is the task. `start --no-try` leaves this out.
- `finish -m <message>` sets the commit message. Otherwise it is the scope.
- `finish --yes` commits and pushes without asking.
- If you answer no or the push fails, run `finish` again. The tests are not repeated while the code is the same.
