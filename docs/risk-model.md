# Risk Model

AgentShield scores the current git diff from `0` to `100` with weighted local signals:

- `.env`: `+70`
- `package.json`: `+50`
- lockfiles: `+20`
- a `package.json` that only adds dependencies the task allows, and its lockfile: `+0`. Any other change in a `package.json`, such as a script or another version, or a package from outside the registry, brings the usual points back.
- auth/payments paths: `+80`
- config files: `+60`
- large refactor/delete: `+30`
- file outside active task scope: `+20` each, and the total is never below `30` (`MEDIUM`)

The score is capped at `100` and maps to:

- `LOW`: routine or no risky changes.
- `MEDIUM`: scope drift or moderate risk.
- `HIGH`: sensitive areas, dependency changes, broad edits, or large deletions.
- `CRITICAL`: rare, high-confidence combinations of dangerous AI changes.

## Signals

- Protected path changed.
- Auth, payment, security, session, token, permission, or ACL path changed.
- Package or lockfile changed.
- Environment, deployment, or config file changed.
- File deletion or large deletion.
- Large unexplained refactor candidate.
- Changed file outside active task scope.
- Broad change set across many files.

## Policy

`allowedRiskLevel` controls what is acceptable locally and in CI:

```bash
agentshield check --fail-on-risk
```

Exit codes:

- `0`: changes were checked and are within policy.
- `1`: changes could not be checked, for example because git failed or the folder is not a git repository.
- `2`: policy violated. The risk exceeds `allowedRiskLevel`, a changed file is outside the active task scope, a task record was edited by hand, or an `--approved` code matches no task record. Scope, record and approval violations fail at every `allowedRiskLevel`.

`AGENT_TASKS.md` and `AGENT_CONTEXT.md` are written by AgentShield itself, so they do not count as out of scope. A change to `AGENT_TASKS.md` is still reported while a task is active, because it can widen the allowed files.

In `check --json`, `verified` is `false` and `risk` and `score` are `null` when changes could not be checked. `passed` is `true` only for a checked result within policy.
