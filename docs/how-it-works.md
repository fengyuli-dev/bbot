# How BBot works

<img src="images/team.png" width="560" alt="You talk to the Chief or a goal lead. Leads pass work to specialists, who run jobs. The critic checks goals, requests to stop and finished jobs.">

The Chief and each specialist keep a long-running thread. A specialist's thread is called its desk.
Small requests stay there, and larger ones become jobs.

Each goal keeps your words and its "done when" criteria. Only you or `@critic` can mark it met.
Team messages stay hidden in the Chief and lead chats unless a reply is meant for you.

## Reviews

<img src="images/review-loop.png" width="560" alt="A new reviewer checks each round of work. After a third rejection, the requester decides unless a new worker can still take over.">

The Chief or lead can review a small job after it closes (`--review after`) or skip the review
(`--review none`).

After the second rejection, the job's tier decides who continues:

- **Light** jobs restart with a new worker on the standard tier.
- **Standard** jobs restart once, on a profile that hasn't tried the job. If you assigned a profile, the
  new worker uses that one. If no profile is left, the same worker continues.
- **Hard** jobs keep their worker.

For example, the reviewer found two problems in BBot's first goal instructions. The prompt
didn't say when the job was done, and the goal name didn't match the one on Tasks.
The revised instructions passed review.

![A review command listing two problems in README.md and how to fix each](screenshots/critic-findings.png)

## Approvals

Your `AGENTS.md` says which actions need permission. An agent asks with
`bb bbot approval request "<exact action>"`. `@critic` checks that the question is needed, then the
lead or Chief asks you and records your answer. A request `@critic` hasn't checked within 15 minutes
goes ahead to them anyway. Open questions wait on **Overview**:

![Overview page with a question under Needs you about pushing a branch](screenshots/needs-approval.png)

## Watchers

A worker can start a watcher and end its turn. BBot wakes it when the state changes. Watchers follow:

- GitLab merge requests, pipelines and jobs, through a signed-in `glab`
- Slurm jobs and remote files, through `ssh` host aliases
- local files and allowlisted read-only commands, which need `zsh` for file patterns
- other BBot jobs

## Source files

| File | Contents |
| --- | --- |
| `server.ts` | Commands, permissions, threads and message delivery |
| `src/board.ts` | Jobs, goals and the review loop |
| `src/team.ts` | Specialists, models, approvals and rules |
| `src/watches.ts` | Watchers and the command allowlist |
| `app.tsx`, `src/ui/` | Tasks and Dashboard pages |

For **development**, run `npm install --include=dev`, then `npx tsc --noEmit`, `bb plugin build` and `npm test`.
