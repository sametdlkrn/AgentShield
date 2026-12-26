# Several branches, and undoing work

[Back to the README](../README.md)

## Several agents at once

Two changes can each be fine and still break each other, even when git merges them without a conflict. `combine` tests them together before you merge anything:

```bash
agentshield combine feature/reset feature/sessions --into origin/main \
  --approved <code of the first task> --approved <code of the second task>
```

It merges the committed work into a temporary copy and runs the acceptance commands of all these tasks there. Your branches and project folder are not changed. When a command fails, it runs on each branch alone as well, and once more on the combined code.

| Result | Meaning |
| --- | --- |
| Problems, `CONFLICT`, exit code `2` | Git cannot merge the branches. A command passes with its own branch alone and fails twice on the combined code. One branch removes or skips a test linked to another task's behavior. |
| Not known, `INSUFFICIENT EVIDENCE`, exit code `1` | A branch has no approved task, a behavior has no linked test, a command fails on its own branch too, or there is uncommitted work. Another branch changes dependencies, which the copy may lack. |
| Worth a look | Two branches changed different places in one file, or one uses a JavaScript or TypeScript file that another changed. This does not affect the verdict. |
| `COMPATIBLE`, exit code `0` | Every command passes on the combined code. |

`COMPATIBLE` covers only what the commands test, and does not replace the report of each task. Needs Git 2.38 or newer. The limits of [temporary copies](report.md#existing-behavior) apply here too.

### Before every merge

`premerge` finds the other open branches itself and tries yours with each of them, one pair at a time:

```bash
agentshield premerge feature/login --into origin/main --approvals approvals.txt
```

`approvals.txt` has the lines of the `AGENTSHIELD_APPROVALS` variable, `<branch> <approval code>`. The branches are looked up where the target is: with `origin/main`, the pushed ones. Merged and deleted branches are skipped, and open branches without a line are named as not checked.

For example, one agent changes what a session holds while another renews the login screen that reads it. Both pass their own tests, and git merges them. `premerge` runs both tasks' tests on the merged code and shows the failure. It sees only what a test of one of the tasks covers.

Exit code `2` means that the pair itself breaks. `1` means that something could not be shown, for example because the other branch is unfinished or cannot be merged on its own. Three branches that break only together are not found until one of them is merged. On GitHub this runs for [every pull request](github-checks.md).

### After the first branch is merged

Bring the other branch up to date and check it again:

```bash
git fetch
git merge origin/main
agentshield task resolve   # only when git reports a conflict in AGENT_TASKS.md
git commit --no-edit       # only after a conflict
agentshield report --approved <code> --target origin/main
```

With `--target`, `check` and `report` leave out work that came from that branch, so the other agent's files do not count as outside the scope. `report` also uses the target's present tests as the original ones, runs the commands of tasks merged in the meantime, and reports missing evidence while the branch lacks commits of the target. A local branch or remote-tracking ref can be moved by an agent on your computer; on GitHub the target comes from GitHub itself.

## Undoing one agent's work

`undo-plan` answers whether one task can be taken back without breaking the others:

```bash
agentshield undo-plan <taskId> --from origin/main
agentshield undo-plan <taskId> --from origin/main --with feature/sessions --approved <code of the task on that branch>
```

It finds the commits that brought the task, undoes them in a temporary copy, and runs the acceptance commands of every remaining task there. With `--with`, it also merges that open branch into the result and runs the commands of its approved tasks. Your files and branches are not changed. When the undo is possible, the plan ends with the commands for you to run. They work on a new branch and record the undo as a task, so it can go through a pull request like any other change.

| Verdict | Exit code | Meaning |
| --- | --- | --- |
| `SAFE TO UNDO` | `0` | Git can undo it, and every command of the other tasks still passes. |
| `UNCERTAIN` | `1` | No break was shown, but something is open: commits that may belong to the task, code that still imports a deleted file, changed packages, a command that already failed before, or a branch without an approval code. |
| `BREAKS OTHER WORK` | `2` | A command of another task passes now and fails twice after the undo, that task loses its only linked test, or an open branch no longer merges or would bring the undone work back. |
| `CANNOT BE UNDONE ON ITS OWN` | `2` | Later work changed the same or neighboring lines, or the same merge also brought another task. |

Files that the undo and later work both changed in different places are listed under "Worth a look". They do not affect the verdict.

- **Finding the work.** A task merged with a pull request is one merge or squash commit, which is certain. For commits made directly on the branch, AgentShield lists those that may belong to the task and asks you to name them all with `--commit`.
- **Tasks that belong together**, for example after `--replaces`, are undone together with `--also <taskId>`.
- **Work that is not merged yet** needs no undo: leave its branch out. To take one task out of a branch that holds several, pass that branch as `--from`.
- **Uncommitted edits** are not covered. `revert-unrelated` discards those when they are outside the task scope, and it changes your files.

`SAFE TO UNDO` covers only what the commands test. The commands come from the task records on the `--from` branch and run with your permissions, so name a branch whose tasks you accepted. The limits of [temporary copies](report.md#existing-behavior) apply here too. Needs Git 2.38 or newer.
