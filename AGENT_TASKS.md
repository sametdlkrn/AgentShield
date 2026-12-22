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

<!-- AGENTSHIELD_TASKS_END -->
