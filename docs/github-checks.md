# Checking every pull request on GitHub

Three checks run on each pull request. A pull request cannot choose the AgentShield version that the scope check uses:

| Check | What it does | Can the pull request change it? |
| --- | --- | --- |
| AgentShield scope | Runs `check --approved --target`. Only reads the pull request. | No. GitHub takes the workflow from the default branch. |
| AgentShield report | Runs `report --approved --target`, and with it the acceptance commands. | Yes. It runs code from the pull request. Rely on it only when the scope check passes too. |
| AgentShield premerge | Runs `premerge`: tries the pull request together with each other open branch that has a line in `AGENTSHIELD_APPROVALS`. | Yes, like the report check. |

## One-time setup

You need AgentShield 0.7.0 or newer. In the top folder of your repository, run:

```bash
agentshield github
```

It writes two workflows and a file with rules, finds out how your project is installed, and prints the steps below with the addresses for your repository. It changes nothing on GitHub: a command that could would also work for an agent on your computer.

1. Commit the three files and get them into the default branch. The scope check starts with the next pull request.
2. Only for a public repository: allow the scope check to start. GitHub blocks its trigger, `pull_request_target`, there unless a policy allows it. Open **Settings > Actions > Policies** and create a policy: enforcement **Active**, target workflow `.github/workflows/agentshield-scope.yml`, restrict events to `pull_request_target`.
3. Make the checks mandatory. Open **Settings > Rules > Rulesets**, choose **New ruleset > Import a ruleset**, pick `.github/agentshield-ruleset.json`, and create it. Without this step a failed check is only a warning. For a private repository, GitHub offers rulesets only in a paid plan.

After step 3, the default branch accepts only pull requests that pass `AgentShield scope` and `AgentShield report` on top of its newest state. It cannot be deleted or force-pushed. No review is required, so you can still work alone. You can delete the rules file after the import.

### What GitHub installs

The report runs your commands on an empty computer. `agentshield github` looks in the top folder for a lockfile of npm, pnpm or Yarn, a `package.json`, `requirements.txt` and `requirements-dev.txt`, and shows what it chose. If your commands need something else, such as a subfolder, another Node.js version or a database, change the step **Install the project** in `.github/workflows/agentshield-report.yml`. It is there twice, for the report and for premerge. Never add such a step to the scope workflow.

### Updating AgentShield there

The workflows install one exact version of AgentShield from npm, and no package it needs that was published after you ran the command. After you updated AgentShield on your computer, run `agentshield github` again. It changes only that version and keeps your own edits. Bring the change in like any other task, one that allows `.github/workflows/agentshield-*.yml`.

### If you copied the workflows from this repository before

Delete your copies of the three workflows and `.github/scripts/approval-codes.sh`, then run `agentshield github`. It does not overwrite files it did not write. The names of the checks stay the same, so an existing policy and ruleset still fit.

This repository itself keeps workflows that build AgentShield from its default branch, because it cannot wait for its own release.

### Why premerge is not mandatory

Do not make `AgentShield premerge` mandatory. When two pull requests break each other, it fails on both, and a mandatory check would block both. Leave it as a visible warning: decide which one goes first and merge it. The other one must then be brought up to date, and there the mandatory report check runs the merged task's commands again.

## What the premerge check tells you

- **Red:** this pull request and another open branch break each other. The summary of the run names the branch and the command.
- **Green with a warning:** nothing broke, but something could not be shown. Often the other branch is not finished.
- **Green:** the tests of both tasks pass on the merged code, for every other open branch with a line. The summary names open branches without a line, which were not tried.

It runs when a pull request is opened or gets new commits, and tests the other branches as they are then. A result on an older pull request is not renewed when a newer one appears, so look at the newest run of either one. Each other branch takes about as long as its task's commands plus those of this one.

## For each task

1. Run `agentshield start <branch>` yourself. It creates the branch and the task, and shows the line for the next step.
2. Open **Settings > Secrets and variables > Actions > Variables**. In the repository variable `AGENTSHIELD_APPROVALS`, add that whole line, with the branch name and the code. Do this before you open the pull request:

   ```text
   feature/login 7KQ2-9XWM-4T8C-P13N
   ```

   A branch with several tasks gets one line for each. Keep the lines of other open branches: the premerge check knows them only from here. Remove a line after its branch is merged.
3. When the work is done, run `agentshield finish` with the claims. After you confirm, it commits the change with `AGENT_TASKS.md`, pushes it, and shows where to open the pull request.

The single steps also work: `agentshield task create` on a branch you made, then `agentshield task complete`, and your own commit and push.

If you decide to allow something the contract did not, create a new task with `agentshield task create --replaces <approval code>` and the wider options, run `task complete` for it, and commit `AGENT_TASKS.md`. Then put the new code in the variable in place of the old one and run the checks again.

## When another pull request was merged first

GitHub then asks you to update the branch. Git reports a conflict in `AGENT_TASKS.md` whenever both branches added a task, so do it on your computer:

```bash
git fetch
git merge origin/main
agentshield task resolve
git commit --no-edit
git push
```

The approval code stays the same. Both checks run again on the combined code. They measure only what this branch adds to the default branch, and the report also runs the commands of the tasks that were merged in the meantime. The premerge check tests open branches together before the first one is merged. To do it on your computer, use `agentshield premerge` or `agentshield combine`.

A branch without a line fails all three checks.

## A pull request from a fork

It cannot pass the scope check, which refuses to fetch code from a fork. With that check mandatory, it cannot be merged directly. Do not relax the check for it. Bring the change into a branch of your own instead:

1. Read the whole change on GitHub first, above all `package.json`, the lockfile, `.github/` and `scripts/`. The next steps run this code on your computer.
2. Start a task that allows only the files the change needs, and add the approval line to `AGENTSHIELD_APPROVALS` as usual:

   ```bash
   agentshield start contrib/42
   ```

3. Merge the pull request into that branch, here number 42, and finish the task:

   ```bash
   git fetch origin pull/42/head
   git merge --no-ff --no-edit FETCH_HEAD
   agentshield finish
   ```

   A file outside the task stops `finish`, also when it came with the merge.
4. Open the pull request from `contrib/42` and merge it with a merge commit, not with squash or rebase. The contributor's commits then keep their author, and GitHub marks the original pull request as merged.

## What this does not cover

- **Your GitHub account.** Whoever can use it can change the variable, the policy and the rules. An agent on your computer may be able to use the sign-in that git or `gh` stored there. Give the agent its own account without admin rights, or an environment without your sign-in.
- **The report check.** Code in the pull request runs in the same job, so it can affect the verdict. A passing scope check shows that no file outside the approved list changed, including the workflows. It does not show that the allowed code is honest.
- **A broad scope.** With `--files "**"` or `.github/**`, the workflows are inside the scope. The scope check still uses the version on the default branch, but a merged change applies to the next pull request.
- **Ignored files.** `.env` and similar files are not in the repository, so they are checked only on the computer where the task was created. A green report on GitHub says nothing about them, and its summary names this under the verdict. Run the report on that computer too when these files matter. [The report page compares the two](report.md#local-report-and-github-report).
- **Existing tests.** Removed, skipped and original tests are judged by the report check only. The scope check never runs code from the pull request.
