# Changelog

## Unreleased

- A changed file outside the active task scope is now at least `MEDIUM` and fails `check --fail-on-risk`.
- `check --fail-on-risk` exits with code `1` when git fails or the folder is not a git repository. JSON output adds `verified`, `passed`, and `gitError`; `risk` and `score` are `null` for an unchecked result.
- `check` and `explain` no longer claim to have prevented an issue. The closing line now states the actual result.
- `revert-unrelated` restores tracked files, staged edits included, when new files are also in the list, and names each file it leaves alone.
- The VS Code sidebar shows `NOT CHECKED` instead of `LOW` when there is no verified result.

## 0.1.0

- Added local CLI with `init`, `scan`, `update-context`, `check`, `explain`, `revert-unrelated`, and task commands.
- Added deterministic risk scoring for protected paths, sensitive areas, dependency/config changes, deletions, broad edits, and unrelated changes.
- Added `AGENT_CONTEXT.md`, `AGENT_TASKS.md`, and `agentshield.config.json` generation.
- Added minimal VS Code sidebar.
- Added unit tests for config loading, risk scoring, protected path matching, unrelated change detection, and task overlap detection.
