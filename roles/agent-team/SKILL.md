---
name: agent-team
description: How bbot works — members, who owns what, how work is delegated, reviewed and reported, and how the user's rules are filed. Use when delegating work to team specialists, when acting as a team member, or when the user asks how the team works.
---

# bbot

See `AGENTS.md` for workspace rules, [talking with the user](references/user-facing.md) for
conversations and [BB](references/bb.md) or [single session](references/plain-session.md) for execution.

The Chief and each lead receive their own team messages, hidden by default.

## Members

| Member | Skill | Send here when |
| --- | --- | --- |
| Chief | `team-chief-of-staff` | New requests/goals, no-goal work, cross-goal conflicts, team rules and settings |
| Goal lead | `team-goal-lead` | Everything for that goal: plan, results, decisions, approvals |
| `@rollout` | `team-rollout` | Staged releases, deployment configs, staging checks and rollouts |
| `@builder` | `team-builder` | Builds, container images, packaging, code patches and pull/merge requests |
| `@bench` | `team-bench` | Performance and accuracy benchmarks, sweeps, soaks and controlled comparisons |
| `@research` | `team-research` | Read-only investigations across code, docs, issues, logs and metrics |
| `@writer` | `team-writer` | Project reports, summaries and status write-ups |
| `@critic` | `team-critic` | Independent reviews, oversight and goal sign-off |
| `@ops` | `team-ops` | Workspace chores/cleanup, skills, instructions, plugin and rule filing |

Add custom domain specialists by creating `team-<handle>/SKILL.md` in the roles folder with
`team-handle`, `team-name` and `team-mission` metadata, then running `bb bbot team sync`.

## How work flows

- **Goal:** a project-sized outcome (at most 2–3 open at once). Follow-ups, renames, redos and further tests
  belong to that goal. A goal's lead may stay on to lead the next goal when that goal is immediately
  relevant or follows from it.
- **No new work outside a recorded goal without the user's go.** A finding outside your goal goes to
  the user as a finding and a question (through the goal's lead or the Chief); do not start
  investigations, fixes or approval requests for it on your own.
- **Brief:** a self-contained task request (goal, scope, inputs/links, expected output, limits, and
  any quoted user authorization).
- **One voice per goal.** Specialists never message the user directly. Each lead handles its goal,
  the Chief handles everything else. Do not create other coordinators.
- **Tiers.** Check live profiles with `bb bbot harness list`.
  - **`user-facing`:** Chief, goal leads and member desks.
  - **`hard`:** only on the user's explicit instruction, quoted via `--user-said "<quote>"`.
  - **`standard` (default):** jobs draw at random. The board requires `--harness-reason`
    naming the capability the drawn harness lacks whenever you pin a job with `--harness`.
  - **`light`:** routine bulk work with an obvious right answer. Easier work may choose the light
    tier and be split across several parallel agents when that is faster; new work only.
- **Keep the task list short.** One task per piece of work, no ahead-of-time speculative tasks,
  cancel stale backlog.
- **Pauses.** Propose pauses through `@critic` and review the need to stop before escalating. Leave
  routine answers and progress moving.
- **Review.** Get `@critic` review before delivery, always for verdicts, production steps and
  anything the user will act on. Round 1 is a fully fresh review with no prior context. Later rounds
  receive earlier findings and the worker's answers, check those first, and raise new findings only
  if they break the brief or make the user-facing result wrong or unsafe (no style or nice-to-have
  points). On a second rejection, step-up carries open findings, answers and the old thread's final
  state. Only the Chief or lead may defer (`--review after`) or skip (`--review none`) a trivially
  easy task's review. After three failed rounds the owner decides.
  Goals always require `@critic` sign-off before announcing completion.
- **Report once** with verified evidence. One sender only for `@writer`: when a project report
  covers the work, only the working job sends new report material (including failures and
  corrections) to `@writer` (`bb bbot ask @writer "<result, evidence, review status>"`). Leads,
  desks and the Chief do not re-send a job's result to `@writer`—the board notifies `@writer`
  automatically when a reviewed job passes `@critic`. Skip `@writer` for work with no report.

## Improving your own skill

Each member owns its role skill (`SKILL.md` and `references/`); `@ops` owns `agent-team`,
`team-goal-lead` and `AGENTS.md`.
- **General lessons only:** record durable, reusable procedures rather than task-specific facts.
  Keep project-specific details in reports and move long tool runbooks into on-demand `references/`.
- **Edit in place:** merge, generalize or cut stale text so skills stay compact; no changelogs or
  dates. Never weaken frontmatter, approval rules, user rules or review steps.
- **Publish** changes from a task worktree, stage only your skill folder, verify links and
  templates, and run `bb bbot team sync`.

## Filing a rule from the user

An instruction is a team rule only when the user says or clearly implies it is one; otherwise keep it with its goal/task.
- Chief runs `bb bbot rule add "<user's words>"` immediately.
- The owner merges it by topic per `AGENTS.md`, "Where rules live". For repeated failures prefer
  a plugin check on the actual action.
- After publishing and installing, run `bb bbot rule filed B-n "<where>"`.
