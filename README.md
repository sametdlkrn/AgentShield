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

The task records the current commit. `agentshield check` then measures everything changed since that commit, including changes the agent has already committed. With several active tasks it measures from their common ancestor. `--files` is required; pass `"**"` to allow every file on purpose.

Close the task with the agent's completion claims. A leading number links a claim to that acceptance command:

```bash
agentshield task complete <taskId> --claim "1: All tests pass" --claim "Docs are updated"
```

AgentShield runs the acceptance commands from the task record and never runs claim text. Each claim is saved as `verified` (its command exited 0), `refuted` (its command failed), or `unproven` (no linked command, or the command could not run). The link shows which command backs a claim, not that the command is a good test of it. The task stays active unless every acceptance command passes. Exit codes: `0` passed, `1` could not be verified, `2` a command failed.

Acceptance commands run with your permissions, through `cmd.exe` on Windows (not PowerShell) and `/bin/sh` elsewhere. A missing command shows as `refuted` on Windows, because `cmd.exe` reports it as an ordinary failure. They are not run when the record was edited by hand after AgentShield wrote it.

Each record carries a digest of its contract. `check` reports a record that was edited by hand, and `--fail-on-risk` rejects it. To change a contract, complete the task and create a new one. The digest catches edits, not a determined agent: anyone who can run AgentShield can also write a valid record, and a deleted record leaves only the "Task scope file changed" finding.

## 📋 Decision Report

```bash
agentshield report <taskId>
agentshield report <taskId> --json
agentshield report <taskId> --out ../agentshield-reports
agentshield report <taskId> --require-accepted
```

The report covers one task: its scope, everything changed since its starting commit, its protected behaviors, its completion claims, and its acceptance commands. The verdict is one of:

- `accepted`: every check passed.
- `rejected`: at least one check failed, for example a file outside the scope or a failed command.
- `insufficient_evidence`: nothing failed, but something was never recorded or shown. The report lists each gap.

A protected behavior counts as preserved only when a claim with the same text is linked to a passing acceptance command. A protected file needs its own entry in `--files`; a wider glob does not cover it. A command result older than the latest file change does not count, so run `task complete` again after further edits.

`--out` writes `<taskId>.json` and `<taskId>.md`. Choose a folder outside the project, or the reports count as changed files. `--require-accepted` exits with `0` for accepted, `2` for rejected, and `1` for insufficient evidence.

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
