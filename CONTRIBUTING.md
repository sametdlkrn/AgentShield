# Contributing

AgentShield should stay fast, deterministic, and easy to run locally.

## Development

```bash
npm ci
npm run build
npm test
npm run check
```

## Tasks

`main` accepts only pull requests with an approved task. Start and finish one with the AgentShield version on `main`, so a change is not judged by itself:

```bash
node scripts/shield start feature/my-change
node scripts/shield finish
```

The script builds that version when `main` has changed. Run `npm ci` once before.

The tests start many programs, so running all of them takes a while, above all on Windows. A report runs the commands of a task once for each change it takes back, and one failing test is enough to show that a change is noticed. So let the test command stop at the first failure:

```bash
--accept "npm run build" --accept "npm test -- --bail 1"
```

A test that starts git imports `src/testing/git.mts`, which gives every computer the same git settings.

## Guidelines

- Keep changes scoped and modular.
- Prefer deterministic checks over AI-dependent behavior.
- Add tests for risk scoring, path matching, task logic, and config behavior.
- Do not add a cloud dependency to the local MVP path.
- Keep CLI output clean and actionable.

## Pull Requests

Good pull requests include:

- a clear summary,
- tests for behavior changes,
- updated docs when commands or config change,
- screenshots for VS Code UI changes when practical.
