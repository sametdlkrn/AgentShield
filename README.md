# 🛡️ AgentShield

## 🚨 Your AI writes code. We make sure it doesn’t destroy your project.

AI coding tools are fast, but they can silently break working code, modify critical files, or introduce hidden risks.

AgentShield detects and explains dangerous AI changes before they reach production.

[![CI](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml/badge.svg)](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-green.svg)](package.json)

## 🚨 This actually happened

AgentShield detected a critical AI change in a real project:

- AI modified `package.json` without context

```text
🚨 CRITICAL RISK (100/100)
```

This could:

- break builds
- introduce vulnerabilities

🛡️ Stopped before it reached production.

## 📸 Real Output

![AgentShield CLI Output](./docs/output.png)

Real terminal output from AgentShield detecting a dangerous AI change.

![VS Code Sidebar](./docs/vscode.png)

Live risk visibility while AI is coding.

## 🔥 What AgentShield does

- Detects dangerous AI changes
- Protects critical files (`.env`, auth, payments)
- Flags dependency risks
- Explains why changes are dangerous
- Suggests next actions

## 👨‍💻 Who is this for?

- Developers using AI tools (Cursor, Copilot, Codex)
- Indie hackers building fast
- Startup teams relying on AI
- Anyone who doesn’t want silent breakages

## ⚡ Why this matters

AI tools are powerful.

But they:

- change things silently
- break working code
- introduce hidden risks

AgentShield adds a safety layer between AI and your codebase.

## ⚡ Quick Start

```bash
npm install
npm link

agentshield init
agentshield scan
agentshield check
```

## 🧪 Example

```bash
echo SECRET=123 > .env
git add .
git commit -m "init"

echo SECRET=HACKED > .env

agentshield check
```

## 🎯 Positioning

Cursor writes code.

Copilot suggests code.

AgentShield protects your project from AI mistakes.

## ⚙️ Configuration

```json
{
  "protectedPaths": [
    ".env",
    "package.json",
    "src/auth/**",
    "src/payments/**",
    "firebase.rules"
  ],
  "ignorePaths": [
    "node_modules/**",
    ".git/**",
    "dist/**",
    "build/**",
    ".next/**"
  ],
  "allowedRiskLevel": "MEDIUM"
}
```

## 🧰 CLI Commands

```bash
agentshield init
agentshield scan
agentshield update-context
agentshield check
agentshield analyze --ai
agentshield check --json
agentshield check --fail-on-risk
agentshield explain
agentshield report <taskId>
agentshield revert-unrelated
agentshield doctor
```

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
- `--behavior-command "1: 2"` links the first behavior to the second `--accept` command. The behavior then counts as preserved when that command passes, without a claim from the agent.
- `--replaces <approval code>` changes a contract you approved earlier, for example to allow one more file. Repeat the other options. The new task keeps the old starting point, so everything done since then is still measured. Use only the new code afterwards.

The task records the current commit. `agentshield check` then measures everything changed since that commit, including changes the agent has already committed. With several active tasks it measures from their common ancestor. `--files` is required; pass `"**"` to allow every file on purpose.

Create the task yourself, not through the agent. `task create` prints an approval code; see [Approval codes](#approval-codes).

Close the task with the agent's completion claims. A leading number links a claim to that acceptance command:

```bash
agentshield task complete <taskId> --claim "1: All tests pass" --claim "Docs are updated"
```

If the agent went beyond the contract, it can say why: `--reason "src/api.ts: the form calls it"` for a file, `--reason "zod: validates the form"` for a dependency. The report shows this as the agent's word. It never turns a failed check into a passed one.

AgentShield runs the acceptance commands from the task record and never runs claim text. Each claim is saved as `verified` (its command exited 0), `refuted` (its command failed), or `unproven` (no linked command, or the command could not run). The link shows which command backs a claim, not that the command is a good test of it. The task stays active unless every acceptance command passes. Exit codes: `0` passed, `1` could not be verified, `2` a command failed.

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
- AgentShield detects these changes. It does not prevent them.

## 📋 Decision Report

The report opens with the answers to five questions: what you need to decide, which conditions are met, which files went beyond the contract and why, which of the agent's claims are proven, and which tests ran on the delivered code. The evidence follows below. In JSON the answers are under `answers`.

```bash
agentshield report <taskId>
agentshield report <taskId> --json
agentshield report <taskId> --out ../agentshield-reports
agentshield report <taskId> --require-accepted --approved <code>
```

The report covers one task: its scope, everything changed since its starting commit, its protected behaviors, its completion claims, and its acceptance commands. The verdict is one of:

- `accepted`: every check passed, and the approval code matches the task.
- `rejected`: at least one check failed, for example a file outside the scope or a failed command.
- `insufficient_evidence`: nothing failed, but something was never recorded or shown. The report lists each gap.

A protected behavior counts as preserved when the command you linked to it with `--behavior-command` passes. Without that link, a claim with the same text must be linked to a passing acceptance command. A protected file needs its own entry in `--files`; a wider glob does not cover it. With `--approved`, the report runs the acceptance commands itself. Without it, the recorded results are shown.

A result counts only for the exact code it ran on. Each run is stored with a digest of the project's files, and the report compares it with the files as they are now. The digest is the same before and after a commit and in another clone. It leaves out files that git ignores, `ignorePaths`, `AGENT_TASKS.md` and `AGENT_CONTEXT.md`. A command that changes project files while it runs gives no usable result. Results recorded by an older version have no digest, so run `task complete` again.

An added dependency is rejected when nobody gave a reason. With only the agent's reason the verdict is `insufficient_evidence`, because the decision is yours. It passes when the contract allows it with `--allow-dependency`. AgentShield compares the entries of `package.json`, including overrides and a known name that now points to another source. For other manifests it recognises, such as `requirements.txt` or `Cargo.toml`, it reports every change under the file's path. It does not inspect lockfiles, so review a change to one yourself.

`--out` writes `<taskId>.json` and `<taskId>.md`. Choose a folder outside the project, or the reports count as changed files. `--require-accepted` exits with `0` for accepted, `2` for rejected, and `1` for insufficient evidence. A code that matches no record exits with `2` and prints no report.

## ✅ GitHub Checks

Two workflows run `check` and `report` on every pull request, with the AgentShield version on the default branch. The approval codes come from a repository variable. Setup, daily use and limits: [docs/github-checks.md](docs/github-checks.md).

## 🧠 Advanced AI Analysis (Pro)

AgentShield now includes an optional Python-powered analysis engine.

It provides:

- deeper semantic understanding
- better risk detection
- smarter explanations

Usage:

```bash
agentshield analyze --ai
```

If Python is not installed, AgentShield falls back to standard mode.

## 🚀 Free vs Advanced

Free:

- basic risk detection
- file protection
- CLI checks

Advanced (AI Mode):

- deeper analysis
- smarter explanations
- future ML-based detection

## 💻 VS Code

Build and install the local extension:

```bash
npm run vscode:install
```

Open VS Code and select the AgentShield shield icon to see risk score, changed files, warnings, and active AI task scope.

## ⭐ Early users

If you use AI for coding:

Star the repo and try it.

Feedback is welcome.

## License

MIT
