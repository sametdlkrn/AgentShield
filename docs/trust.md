# Can you trust AgentShield?

[Back to the README](../README.md)

**What you can check**

- The source code is public under the MIT license, and its [tests run on GitHub](https://github.com/sametdlkrn/AgentShield/actions/workflows/ci.yml) for every change to `main`.
- AgentShield needs no account and no AI key, and has no telemetry. It does not send your code to us or to an AI service. It uses the network only through git, with your own repository, for example when you confirm a push.
- AgentShield is developed with AgentShield. The task records are in [AGENT_TASKS.md](../AGENT_TASKS.md).
- The checks are fixed rules and the commands you chose. No AI model judges the work.

**What package scanners report**

Scanners such as [Socket](https://socket.dev/npm/package/agentshield-contract) list what a package is able to do. These alerts are not known vulnerabilities. For AgentShield they are right, and this is why:

| Alert | Why AgentShield does it |
| --- | --- |
| Shell access | It runs the commands you wrote into the task, such as `npm test`, in the shell, because running them is the check. It also starts git and, for Python projects, Python. A report on work you do not trust runs that code, so read [what it cannot do](#) first. |
| Environment variable access | It reads the folders of Claude Code and Codex (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), your Node.js and git settings, and on GitHub the approval codes and the pull request. Git and your commands get your environment variables too, as when you start them yourself. |
| URL strings | The code holds one address, `github.com`. It builds the links to your repository that you see in the terminal. AgentShield does not open them. |

Neither AgentShield nor the packages it installs contain code that opens a network connection. Git does, and your own commands can.

**What it cannot do**

- It is not a lock. [`guard`](../README.md#a-quick-look-while-the-agent-works) stops direct edits and open writes from the terminal by Claude Code and Codex. It does not stop what a script or another program writes, and it does not cover other agents. The report shows afterwards what happened.
- It is only as good as your tests. The report lists [changed lines that no test ran](report.md#changed-lines-that-no-test-ran) and [changes that no test notices](report.md#changes-that-no-test-notices), and does not accept them without your permission, but it cannot know what a test should have asked. `ACCEPTED` does not prove that the code is free of errors.
- It does not judge what a claim says. "Verified" means that the linked command passed. "All tests pass" can be measured that way. "The payment system is secure" cannot, whatever the exit code is.
- A report on your computer and one on GitHub [do not cover the same](report.md#local-report-and-github-report).
- Your commands run code the agent may have written, with your permissions. AgentShield is not a sandbox.
- An agent under your user account could change AgentShield itself. For a result that does not depend on your computer, use the [GitHub checks](github-checks.md). [Approval codes](task-contracts.md#approval-codes) explains the remaining gaps.
- It is a young project, and nobody outside it has audited it. Please report security problems as described in [SECURITY.md](../SECURITY.md).
