# Contributing

AgentShield should stay fast, deterministic, and easy to run locally.

## Who decides

Everyone can report bugs, suggest changes and open pull requests. The maintainer, [@sametdlkrn](https://github.com/sametdlkrn), decides what AgentShield does and is the only one who merges.

| Change | Before you write code |
| --- | --- |
| Typo, unclear text, a missing test | Nothing. Open a pull request. |
| Bug fix that keeps the documented behavior | Nothing, but an issue with the steps to reproduce it helps. |
| New, changed or removed feature: a command, an option, a verdict rule, the risk score, the report format, a default setting, a dependency | Open a feature request and wait until the maintainer agrees there. |

A pull request that changes a feature without that agreement is closed, however good the code is. AgentShield is under the MIT license, so you are free to make the change in your own copy.

## From a fork

1. Fork the repository and make the change on a branch of your fork.
2. Run `npm ci`, `npm run build` and `npm test`.
3. Open a pull request against `main`. Name the issue if there is one.

Leave `AGENT_TASKS.md` alone and do not run `shield start`. The maintainer records the task.

**AgentShield scope** always fails on a pull request from a fork, and **AgentShield report** can fail too. That is expected and says nothing about your change. The maintainer reviews it, brings your commits into a branch of this repository and runs the checks there. Your commits keep your name.

## Development

```bash
npm ci
npm run build
npm test
npm run check
```

## Tasks

This part is for branches of this repository. `main` accepts only pull requests with an approved task. Start and finish one with the AgentShield version on `main`, so a change is not judged by itself:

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

## Releases

Only the maintainer releases. After the pull request with the new version is merged, create a GitHub release with the tag `v<version>` on `main`. [publish.yml](.github/workflows/publish.yml) tests and packs it and stages it on npm. The version is public once it is approved under **Staged Packages** on npmjs.com.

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
