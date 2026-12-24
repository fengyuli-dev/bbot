# bbot in a single session

Outside BB, the main agent acts as Chief and lead for every goal. Follow `team-chief-of-staff`,
`team-goal-lead` and [talking with the user](user-facing.md). Replace BB commands as follows.

| Action | How |
| --- | --- |
| Delegate or ask | Brief a subagent with the owning skill (`team-<member>`) and question or task. Follow `AGENTS.md` for parallel work |
| Done / Block | The subagent's final report: outcome with evidence, or exactly what it needs |
| Review | Round 1: a fresh subagent briefed with `team-critic`, the work, the brief and the user's goal (no prior context). Later rounds: include earlier findings and answers per team review policy |
| Critique | For long or multi-step work, also keep a subagent briefed with `team-critic` and the user's goals running alongside: show it the plan and each result, answer its concerns, and finish only with its sign-off |
| Report | The main agent tells the user what is done and what needs a decision |
| Request approval | The main agent asks the user. Subagents never take approval-gated actions or push |
| Watch | A background command or monitor with an expected finish time, per the `AGENTS.md` waiting rule |
| Improve a skill | The main agent folds a durable lesson into that member's `team-<member>` skill as "Improving your own skill" in the agent-team skill describes; subagents report lessons instead of editing |

Brief `team-writer` as each result arrives. The writer edits in the main agent's worktree
with exclusive access, or a separate worktree for parallel edits. The main
agent reviews, commits and pushes.
