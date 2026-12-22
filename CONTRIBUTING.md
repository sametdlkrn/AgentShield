# Contributing

AgentShield should stay fast, deterministic, and easy to run locally.

## Development

```bash
npm install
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
