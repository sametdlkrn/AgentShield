# AgentShield Tasks

Tasks define what each AI coding agent is allowed to touch.

## Tasks

<!-- AGENTSHIELD_TASKS_START -->
### TASK-20261222122530
- Agent: samet
- Status: completed
- Scope: GitHub check trial
- Summary: 
- Base Commit: 3ee4834b8536c608185950f57c4e6a25ace9c34f
- Contract Digest: sha256:b683153e6d6d5196fde22d4c9c8726026b049015d9abd8580eca474feb070924
- Ignored Files Digest: none
- Protected Behaviors:
  - TypeScript build passes
- Acceptance Commands:
  - npm run build
- Claims:
  - [verified] 1: TypeScript build passes
- Evidence:
  - 1: exit 0 at 2026-12-22T12:29:50.083Z: npm run build
- Allowed Files:
  - docs/roadmap.md

### TASK-20261222132829
- Agent: claude
- Status: completed
- Scope: Contract and evidence report
- Summary: 
- Base Commit: 1f86fc200357ba0c2688cd0f4f3a9c42750a7496
- Contract Digest: sha256:479e23ba8d3e1a6d0c96d1b6a4ac2ebc521494cfd4b1cc1e84e6938a0307d3f2
- Ignored Files Digest: none
- Protected Behaviors:
  - Existing tests pass
- Acceptance Commands:
  - npm run build
  - npm test
- Claims:
  - [verified] 2: Existing tests pass
- Evidence:
  - 1: exit 0 at 2026-12-22T13:29:12.990Z: npm run build
  - 2: exit 0 at 2026-12-22T13:32:07.503Z: npm test
- Allowed Files:
  - src/**
  - README.md
  - CHANGELOG.md
  - docs/github-checks.md

### TASK-20261222133627
- Agent: claude
- Status: completed
- Scope: Existing behavior check
- Summary: 
- Base Commit: 78dd39c8fa287292031e315dd631a22ea8a60a32
- Contract Digest: sha256:f1168ae6323425159d3253678de59b7276ff82121d7022c2e5ac0dbb1b47902a
- Ignored Files Digest: none
- Behavior Tests:
  - 1 [command 2]: 
- Protected Behaviors:
  - Existing tests pass
- Acceptance Commands:
  - npm run build
  - npm test
- Claims:
  - [verified] 2: Existing tests pass
- Evidence:
  - 1: exit 0 at 2026-12-22T13:51:49.929Z on sha256:bc16db7a4bbf06f8185bde197852cfccaa251da7e45622987b313a7743c7d5d0: npm run build
  - 2: exit 0 at 2026-12-22T13:54:23.397Z on sha256:bc16db7a4bbf06f8185bde197852cfccaa251da7e45622987b313a7743c7d5d0: npm test
- Allowed Files:
  - CHANGELOG.md
  - README.md
  - docs/github-checks.md
  - src/cli/approval.test.ts
  - src/cli/evidence.test.ts
  - src/cli/ignoredFiles.test.ts
  - src/cli/regression.test.ts
  - src/cli/report.test.ts
  - src/core/claims.ts
  - src/core/originalTests.ts
  - src/core/regression.test.ts
  - src/core/regression.ts
  - src/core/report.ts
  - src/core/reportCollector.ts
  - src/core/testCases.test.ts
  - src/core/testCases.ts
  - src/core/testChanges.ts
  - src/core/testFiles.ts

### TASK-20261222135950
- Agent: claude
- Status: completed
- Scope: Combined effect of several agents
- Summary: 
- Base Commit: d4b67d65fde7e259cb341d3be443622e2789adaf
- Contract Digest: sha256:71d698ec20e90a4f56bcb4abbdaa8328623de6f4226e2494b491c9b4ff632256
- Ignored Files Digest: none
- Behavior Tests:
  - 1 [command 2]: 
- Protected Behaviors:
  - Existing tests pass
- Acceptance Commands:
  - npm run build
  - npm test
- Claims:
  - [verified] 2: Existing tests pass
- Evidence:
  - 1: exit 0 at 2026-12-22T14:00:23.739Z on sha256:8aa6a8eb16069e9e3dc15a494ebf19c6f7a463000f392deb0daaefe9ac6296ce: npm run build
  - 2: exit 0 at 2026-12-22T14:04:55.048Z on sha256:8aa6a8eb16069e9e3dc15a494ebf19c6f7a463000f392deb0daaefe9ac6296ce: npm test
- Allowed Files:
  - .github/workflows/agentshield-report.yml
  - .github/workflows/agentshield-scope.yml
  - CHANGELOG.md
  - README.md
  - docs/github-checks.md
  - src/cli/combine.test.ts
  - src/cli/index.ts
  - src/config/config.ts
  - src/core/combination.ts
  - src/core/landedWork.ts
  - src/core/regression.test.ts
  - src/core/report.ts
  - src/core/reportCollector.ts
  - src/core/risk.ts
  - src/core/sharedWork.ts
  - src/core/taskMerge.test.ts
  - src/core/taskMerge.ts
  - src/core/tasks.ts
  - src/git/gitClient.ts
  - src/git/merge.ts
  - src/git/workingTree.ts

### TASK-20261222144217
- Agent: claude
- Status: completed
- Scope: Undo plan for one task
- Summary: 
- Base Commit: a5094da6e34111b791da03b3c98e48268948aa62
- Contract Digest: sha256:85b48be93459c2f5c151d359822cc2e0432273a62404482151fb357c8bfbc761
- Ignored Files Digest: none
- Behavior Tests:
  - 1 [command 2]: 
- Protected Behaviors:
  - Existing tests pass
- Acceptance Commands:
  - npm run build
  - npm test
- Claims:
  - [verified] 2: Existing tests pass
- Evidence:
  - 1: exit 0 at 2026-12-22T14:43:30.115Z on sha256:68e4bcc81ac3a0d6be52627a8ddde92e5e3cef97e7c04e4bcd7583d39c3969be: npm run build
  - 2: exit 0 at 2026-12-22T14:48:28.622Z on sha256:68e4bcc81ac3a0d6be52627a8ddde92e5e3cef97e7c04e4bcd7583d39c3969be: npm test
- Allowed Files:
  - CHANGELOG.md
  - README.md
  - src/cli/index.ts
  - src/cli/undo.test.ts
  - src/cli/undoBranches.test.ts
  - src/core/combination.ts
  - src/core/dependencies.ts
  - src/core/sharedWork.ts
  - src/core/trial.ts
  - src/core/undoPlan.ts
  - src/core/undoReport.test.ts
  - src/core/undoReport.ts
  - src/core/undoSteps.ts
  - src/git/history.ts
  - src/git/merge.ts

<!-- AGENTSHIELD_TASKS_END -->
