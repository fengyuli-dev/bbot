Tell the Chief what you want and how you'll know it works. Each goal gets its own lead, who splits the work into jobs for specialist agents and brings the results back to you.

- **Tasks** opens on **Columns** for each goal's running, waiting and finished jobs, with a **Map** switch to see how jobs depend on each other.
- **Overview** lists the questions that need you, with running jobs and recent results.
- **Dashboard** counts how work moves from your request to a finished job.
- **Reviews** come from a separate agent by default. It can send a job back with numbered findings.
- **Watchers** let an agent wait for a GitLab pipeline, a Slurm job, a file or another job through `bb bbot`, and wake when it changes.

## Before you install

BBot starts agents with full permissions as soon as it loads. They work in the project named `Workspace`, or in your first project if there's no match. Copy the [rules template](https://github.com/fengyuli-dev/bbot/blob/main/templates/AGENTS.md) into that folder first and say which actions need your approval.

## Requirements

- BB 0.50 or newer, and Git.
- Sign in through BB to any one of Claude Code, Codex or OpenCode.
- Agents run on your own provider accounts, and each review is another agent run.
- GitLab watchers need `glab`. Slurm watchers need `ssh` access to the cluster.
