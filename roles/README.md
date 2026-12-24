# Role skills

These are example roles. Copy this folder to `.bbot/roles` in your project, then extend or
replace the examples and run `bb bbot --as-user team sync`. Your folder replaces the entire
set of examples. Keep `agent-team/` in it.

To use a different folder or override a site setting, set `BB_TEAM_SKILLS_DIR` on the BB server.

- `agent-team/` holds the rules everyone shares and the message templates (`references/bb.md`,
  `references/user-facing.md`, `references/plain-session.md`).
- `team-chief-of-staff/`, `team-goal-lead/` and `team-critic/` run the team.
- `team-rollout/`, `team-builder/`, `team-bench/`, `team-research/`, `team-writer/` and `team-ops/`
  are the starter specialist desks.

## Add a specialist

Copy `team-research/` to `team-<handle>/`, change `team-handle`, `team-name` and `team-mission` in
its `SKILL.md`, and sync again. Deleting a specialist's folder retires its desk.
