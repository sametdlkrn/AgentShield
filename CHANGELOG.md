# Changelog

## Unreleased

- `agentshield` without a command is now the one place to start. It shows where your task stands, offers the steps that fit, and Enter takes the usual next one: describe a task, look for a mistake, finish, get the verdict. It explains every question with an example, offers the test commands it finds, and writes a text you can give to the agent. All commands work as before. Without a terminal it only names the next step.
- The README is much shorter and starts with that one command. Everything else is still there, in pages of its own under `docs`: every command with an example, the report, task contracts and approval codes, several branches, trust and limits.
- `report` shows it when a command passed as the task was finished and fails now, for example locally and on GitHub. It names both results with time, place, system and Node.js version, and says whether the code was the same. When the old code fails there too, the first step is to look at that place and not at the change. The verdict stays the same: only the new result counts.
- `report` needs less time to see whether a test notices each change. With Vitest and Jest, the tests that use the changed file run before all tests, so more changes can be tried within the time limit. A change still counts as unnoticed only after every command passed in full.
- A terminal that stops can no longer make your commands fail. A click into a Windows console holds back everything that writes to it, so a test runner could hang and report errors that had nothing to do with the code. `finish`, `quick` and `report` now take the output themselves and show it, and the command goes on. In a terminal, your commands therefore print like they do on GitHub, often without colors.
- On Windows, a command that ran out of time could leave a process behind that went on for minutes, for example a test that `npm` was just starting. `quick` and `report` now stop those too, and wait until they are gone.
- New command `agentshield quick` for a fast look before a commit. It checks the scope and removed or skipped tests, then runs the commands with only the test files that changed or use the changed code, and stops at the first problem or after 60 seconds (`--seconds`). The tests closest to the change run first, by file name and by the names in the changed lines, and it finds tests of other packages in the same repository. It says which such test files gave no result (it names the first 20 and counts the rest), and it never gives a verdict: `finish` and `report` stay the full check.
- On Windows, AgentShield starts git directly where it only reads. The `git` on the PATH is usually a small program that starts the real one, so each call cost two processes. This shortens `report` and the other checks. Commands that commit, push or fetch still use the `git` on the PATH.
- `finish`, `check` and `quick` count the lines of new files before they are committed. Before, a new file seemed empty until the commit, so a large one passed `finish`, and `report` then rejected the same work because of its risk.

## 0.8.1

- `report` no longer accepts a task whose only acceptance command runs a test added during the task. Before, this could happen when `--files` allowed the new test with a pattern such as `src/**`, although no test from before the task had run.
- `report` no longer gives `insufficient_evidence` for a correct task because one command runs only tests added during the task. Before, it said that the command hides failures. Such a command does not show that existing behavior was kept, so another command must run the tests from before the task.

## 0.8.0

- `finish` and `task complete` no longer close a task when no file changed since it started. Before, the commands passed on the untouched code, and the claims were recorded as verified. Now nothing is run, recorded or committed, and the exit code is `1`. `report` already gave `insufficient_evidence` here and now says what to look for.
- When a command for Vitest, Jest, Playwright or Mocha names a test file that does not exist, the runner may leave it out and pass. `finish` and `task complete` now keep the task open and name the file, and `report` gives `insufficient_evidence`.
- `guard` now looks at the terminal too. A command of Claude Code or Codex that openly writes to, moves or deletes a file outside the task is stopped before it runs. After every command, the files are compared with the task, and the agent hears at once what does not fit, instead of at the end of its turn. What a script or another program writes is still not prevented, only reported. Taking back a change stays possible.
- Run `agentshield guard on` once after the update. Until then, `agentshield guard` shows the older entries as out of date. Codex asks you to trust the hooks again.
- `agentshield guard` also shows when files were last compared after a command.

## 0.7.1

- AgentShield no longer needs `fs-extra`. It uses the file functions of Node.js, so installing it brings in four packages fewer. Commands and verdicts are the same.
- New versions are built and tested on GitHub and wait on npm until the maintainer approves them with a second factor. No npm key is stored. npm shows which commit a version was built from.
- The README explains the alerts that package scanners such as Socket show for AgentShield.

## 0.7.0

- New command `guard on`: Claude Code and Codex are stopped when they edit a file outside the active task, and hear why. When they end their turn, they are told once which changes the task does not allow. Changes made from the terminal are not stopped, and the verdict still comes from `report`. `guard` shows when each agent last asked about an edit, because the settings alone do not show that an agent uses them. `guard off` removes it.
- New command `github`: writes the workflows that check every pull request, in place of copying three workflows and a script. It also writes the rules that make the checks mandatory, for import on GitHub, and prints the remaining steps. The workflows install one exact version from npm. Run it again after an update to change that version.
- On GitHub, a line in `AGENTSHIELD_APPROVALS` without a branch name is now named as the reason when a check finds no code. This applies to workflows made by `agentshield github`.
- The README shows a short demo made from the real output of version 0.6.0.

## 0.6.0

- AgentShield starts git about a third less often: one command asks for the same facts once, and asks again after anything ran that could change them. This matters most on Windows, where starting a program is slow.
- A change that no test notices, or that no test ran, now gives `insufficient_evidence`. Before, such work could be accepted. A change that could not be tried counts as missing evidence too. New option `--allow-untested "<file>: <reason>"` accepts a file without a test, for example when code was only tidied up. The report shows it under the verdict.
- An accepted report says what was checked: the contract, your commands, and that a test notices each change.
- The report is written for people who do not know AgentShield. It starts with the verdict in one sentence, the steps to take, and short answers with Yes, No or Not known. Points that do not change the verdict stand apart, and the evidence comes last. One cause gives one step.
- `combine`, `premerge`, `undo-plan` and `check` use plainer words too. `check` no longer suggests a command that would overwrite an existing `.env`.
- JSON output adds `answers.hints`. The wording of titles, details and decisions changed, so scripts should use `id` and `status`.
- The README explains every command with an example, and how to read the report.
- `start` and `task create` record the installed packages in `node_modules` and Python environments. `report` compares them, and a change that no dependency file explains gives `insufficient_evidence`. Tasks created by an older version have no record; the report says so.
- Changed code that looks at whether a test is running, such as `"pytest" in sys.modules` or `NODE_ENV === "test"`, gives `insufficient_evidence`. New option `--allow-test-check "<file>: <reason>"`.
- A package that changed Python code imports for the first time but that no dependency file lists gives `insufficient_evidence`.
- Changed lines that no test ran are now found for Python too, from version 3.11 on.
- The report puts the old code back, one change at a time, and lists the changes that no test notices. This takes up to ten minutes more. New option `--try-minutes`. JSON output adds `answers.unnoticedChanges`.
- Commands run by AgentShield always compile Python source again, so an outdated file in `__pycache__` can no longer hide a change.
- `report --approved` no longer accepts a task when no command runs the tests the project already has, or when a behavior is linked to a command that does not look at the code. Before, broken code was accepted behind a command such as `node -e 0` or an empty build script.
- The report lists directly under the verdict what it does not cover: ignored files that were skipped, as on GitHub, changed files in `ignorePaths`, a behavior whose command was not seen to run a test, and the text of the agent's claims. JSON output adds `notCovered`.
- "Verified" and "proven" no longer read as if the text of a claim had been checked. The report and `finish` say that the linked command passed.
- A task without a record of protected files that git ignores is `insufficient_evidence`, unless you pass `--skip-ignored-files`.
- A rejected report names the changed files to look at, the files that made a change too risky, and once per failed command the behaviors and claims that rest on it.

## 0.5.0

- `start` tries the acceptance commands once on the starting code, in a temporary copy, and names those that already fail. `--no-try` leaves this out. The report also says when a command failed before the task too, and no longer blames the agent first. The verdict stays `rejected`, because a failing command cannot show that the work is finished.
- `report --approved` makes every original test file fail on purpose and checks that the test commands notice it. A command that still passes counts as missing evidence. Before, code or settings that hide failures could be accepted when a behavior was linked only with `--behavior-command`.
- The report points at a new `conftest.py` or `__mocks__` file. A new `conftest.py`, `pytest.ini` or pytest plugin that git ignores is outside the task scope. If such a file already existed when an older version started the task, create the task again.
- `finish` works after `git mv` and `git rm`. Before, it stopped with "pathspec did not match any files".

## 0.4.0

- The report lists changed JavaScript and TypeScript lines that no acceptance command ran, down to the part of a line and the outcome of a condition. This does not affect the verdict. `report --approved` runs the acceptance commands once more for it, in a temporary copy. JSON output adds `answers.untestedLines`.
- New dependency: `@babel/parser`, to read the changed files.
- `start --from` and `finish --into` accept a branch that is only on your computer. Before, they stopped with "was not found on origin". `finish` says before the push that the commits of that branch are published too.

## 0.3.1

- The README is a step-by-step guide with an example that anyone can repeat. The images that were not real screenshots are gone from it, and so is the description of `analyze --ai` as AI analysis: it uses fixed rules.

## 0.3.0

- AgentShield is on npm: `npm install -g agentshield-contract`. The command is still `agentshield`. If you installed 0.2.0 or older, run `npm uninstall -g agentshield` first.
- The VS Code extension has the new package name too. If you installed an older build, remove it, or both stay installed.
- A dependency that the task allows with `--allow-dependency` no longer adds risk. Before, `package.json` and a lockfile together were always above the default limit. This holds only when `package.json` has no other change and the package comes from the registry. The report asks you to look at the lockfile.

## 0.2.0

- The package for `npm install -g` is attached to the GitHub release and holds the compiled program. `npm install -g github:...` does not work with npm 10 and 11.
- `finish --no-push` shows the report command with an example code, so that only the code has to be replaced.
- `report --approved` no longer calls the agent's claim wrong when a command failed while the project's packages are not installed. The verdict is then `insufficient_evidence`, and the report asks you to install them.
- The report lists a decision once when several checks need it.
- Added `start [branch]`: creates a branch from the newest default branch, records the task, and shows the complete approval line for GitHub. It asks for missing parts of the contract.
- Added `finish`: checks the scope, runs the acceptance commands, then commits and pushes after you confirm, and shows the address for the pull request.
- `task create` also shows the complete approval line when the repository has the GitHub checks.
- Added `scripts/shield.js`, which runs the AgentShield version on `main` for work on AgentShield itself.
- Added `premerge <branch> --into <ref> --approvals <file>` and the GitHub check `AgentShield premerge`: each pull request is tried together with every other open branch that has an approved task, before either is merged. A problem that another branch has by itself does not fail the check.
- `combine` no longer reports a certain conflict when the other branch changes dependencies, because the temporary copy may only lack a package.
- Added `undo-plan <taskId> --from <ref>`: tries in a temporary copy whether one task can be undone, runs the acceptance commands of the remaining tasks and of open branches (`--with`), and prints the commands for the undo. It says when the work cannot be separated and changes nothing itself.
- Added `combine <branches...> --into <ref>`: merges branches in a temporary copy, runs the acceptance commands of their approved tasks on the result, and separates conflicts that were shown from places that only look related.
- `check` and `report` accept `--target <ref>`. Work the branch took in from the target no longer counts as part of its change. `report` then also requires that the branch is up to date and that tasks merged in the meantime still pass.
- Added `task resolve`, which settles a merge conflict in `AGENT_TASKS.md` without mixing task records.
- The GitHub workflows use `--target` with the default branch.
- `report --approved` runs the tests from the start of the task on the present code, in a temporary copy, and rejects a change that breaks them. It also rejects removed and skipped tests, and lists loosened ones as suspicions.
- Breaking: a protected behavior counts as preserved only with a linked test (`--behavior-test` or `--behavior-command`). A passing claim is no longer enough.
- The decision report opens with five answers: what to decide, which conditions are met, which files went beyond the contract and why, which claims are proven, and which tests ran on the delivered code. JSON output adds `answers`.
- Acceptance results are tied to a digest of the project's files instead of file times. Breaking: results recorded earlier no longer count in a report without `--approved`; run `task complete` again.
- An added dependency fails `check --fail-on-risk` and is never `accepted` unless the task allows it with `--allow-dependency "<name>: <reason>"`.
- `task complete --reason "<file or dependency>: <reason>"` records why the agent went beyond the contract. It is shown as unverified.
- `task create --replaces <code>` changes an approved contract and keeps its starting point.
- `task create --behavior-test` and `--behavior-command` link a protected behavior to test files and to an acceptance command.
- Added `report <taskId>`: a JSON or Markdown decision report for one task, with the verdict `accepted`, `rejected`, or `insufficient_evidence`.
- A changed file outside the active task scope is now at least `MEDIUM` and fails `check --fail-on-risk`.
- `check --fail-on-risk` exits with code `1` when git fails or the folder is not a git repository. JSON output adds `verified`, `passed`, and `gitError`; `risk` and `score` are `null` for an unchecked result.
- `check` and `explain` no longer claim to have prevented an issue. The closing line now states the actual result.
- `revert-unrelated` restores tracked files, staged edits included, when new files are also in the list, and names each file it leaves alone.
- The VS Code sidebar shows `NOT CHECKED` instead of `LOW` when there is no verified result.
- Tasks now record a base commit, protected behaviors (`--preserve`), and acceptance commands (`--accept`).
- `check` measures changes from the active task's base commit, so committed changes are included.
- Breaking: `task create` requires `--files`. It no longer allows every file by default.
- Task records written by 0.1.0 are still read. They have no base commit, so only uncommitted changes are measured.
- Task records carry a digest. `check --fail-on-risk` fails when a record was edited by hand after AgentShield wrote it.
- Paths are now relative to the project folder when it sits below the git root, so protected path rules match there. Changes elsewhere in the repository appear as `../path`.
- Updated `simple-git` to 4.x and `zod` to 4.x to fix known vulnerabilities. A repository found only through the `GIT_DIR` environment variable is now reported as not a git repository.
- Added GitHub workflows that check every pull request against the approval codes in the `AGENTSHIELD_APPROVALS` repository variable. See `docs/github-checks.md`.
- `report` no longer needs a task id when `--approved` is given.
- `task create` fingerprints environment files and `protectedPaths` files that git ignores. `check` and `report` fail when one changed outside the task scope. In another clone, pass `--skip-ignored-files`.
- `check` and `report` now see changes that git settings hide, such as `--assume-unchanged`, `--skip-worktree`, content filters, `git replace`, and ignore rules that were not committed when the task started. `check --json` marks those missing from `git status` with `hiddenFromGit`. Needs Git 2.31 or newer.
- `revert-unrelated` also restores files that are flagged in the git index.
- `task create` prints an approval code. `check --approved <code>` fails when the task record or the project rules are no longer the ones you approved, and ignores tasks without a code.
- `report --approved <code>` runs the acceptance commands again. Breaking: without the code the verdict is never `accepted`.
- `task complete` runs the task's acceptance commands and records them with the agent's `--claim` values as `verified`, `refuted`, or `unproven`. The task stays active when a command does not pass, and an unknown task id now exits with code `1`.

## 0.1.0

- Added local CLI with `init`, `scan`, `update-context`, `check`, `explain`, `revert-unrelated`, and task commands.
- Added deterministic risk scoring for protected paths, sensitive areas, dependency/config changes, deletions, broad edits, and unrelated changes.
- Added `AGENT_CONTEXT.md`, `AGENT_TASKS.md`, and `agentshield.config.json` generation.
- Added minimal VS Code sidebar.
- Added unit tests for config loading, risk scoring, protected path matching, unrelated change detection, and task overlap detection.
