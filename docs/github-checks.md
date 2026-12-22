# Checking every pull request on GitHub

Two workflows check each pull request with the AgentShield version on the default branch, not the one in the pull request:

| Check | What it does | Can the pull request change it? |
| --- | --- | --- |
| AgentShield scope | Runs `check --approved`. Only reads the pull request. | No. GitHub takes the workflow from the default branch. |
| AgentShield report | Runs `report --approved`, and with it the acceptance commands. | Yes. It runs code from the pull request. Rely on it only when the scope check passes too. |

## One-time setup

1. Merge the workflows into the default branch. The scope check starts with the next pull request.
2. Allow the scope check to start. GitHub blocks its trigger, `pull_request_target`, in public repositories unless a policy allows it. Open **Settings > Actions > Policies** and create a policy: enforcement **Active**, target workflow `.github/workflows/agentshield-scope.yml`, restrict events to `pull_request_target`.
3. Make the checks mandatory. After both have run once, open **Settings > Rules > Rulesets** and create a branch ruleset for the default branch: **Active**, require a pull request, require the status checks `AgentShield scope` and `AgentShield report`, block force pushes. Without this step a failed check is only a warning.

## For each task

1. Create the branch, then create the task yourself with `agentshield task create`, and keep the approval code.
2. Open **Settings > Secrets and variables > Actions > Variables**. In the repository variable `AGENTSHIELD_APPROVALS`, add one line with the branch name and the code. Do this before you open the pull request:

   ```text
   feature/login 7KQ2-9XWM-4T8C-P13N
   ```

   A branch with several tasks gets one line for each. Remove the lines after the merge.
3. When the work is done, run `agentshield task complete` with the claims, and commit `AGENT_TASKS.md` with the change.

If you decide to allow something the contract did not, create a new task with `agentshield task create --replaces <approval code>` and the wider options, run `task complete` for it, and commit `AGENT_TASKS.md`. Then put the new code in the variable in place of the old one and run the checks again.

A branch without a line fails both checks, and so does a pull request from a fork.

## What this does not cover

- **Your GitHub account.** Whoever can use it can change the variable, the policy and the rules. An agent on your computer may be able to use the sign-in that git or `gh` stored there. Give the agent its own account without admin rights, or an environment without your sign-in.
- **The report check.** Code in the pull request runs in the same job, so it can affect the verdict. A passing scope check shows that no file outside the approved list changed, including the workflows. It does not show that the allowed code is honest.
- **A broad scope.** With `--files "**"` or `.github/**`, the workflows are inside the scope. The scope check still uses the version on the default branch, but a merged change applies to the next pull request.
- **Ignored files.** `.env` and similar files are not in the repository, so they are checked only on the computer where the task was created.
- **Existing tests.** Removed, skipped and original tests are judged by the report check only. The scope check never runs code from the pull request.

## In another repository

Copy the two workflows and `.github/scripts/approval-codes.sh`. In each step that gets AgentShield, set `repository: sametdlkrn/AgentShield` and a full commit SHA as `ref`, and get the script from your own default branch.
