# Configuration

The commands below use `--as-user` so BBot knows they come from you.

## Models

Any one of Claude Code, Codex or OpenCode is enough. On first use, BBot tries a short turn
with each available provider and assigns work to those that reply, using their default models.

With all three, Claude Code runs the Chief, goal leads, desks and hard jobs. Standard jobs
draw at random from Claude Code and Codex. Light jobs use OpenCode. Reviews use the job's tier.

BBot retries skipped providers at startup, and `bb bbot --as-user harness list` shows why
it skipped each one and how to retry now.

To change a profile, use
`bb bbot --as-user harness set <target> <provider> <model> <reasoning>`.

Use `chief`, `leads`, `desks`, `light`, `standard` or `hard` as the target. To add a model
to the standard pool, use `standard --add`. BBot keeps your choices across restarts.

## Settings

| To change | Do this |
| --- | --- |
| Approval and workspace rules | Edit `AGENTS.md` in the project folder |
| A rule for every agent, right now | Tell the Chief |
| Specialist instructions | [Use your own role skills](../roles/README.md) |
| Hidden team messages | `bb plugin config bbot set teamMessages show` |
| OpenCode sign-in errors | Set `BB_TEAM_OPENCODE_LOG` on the BB server to OpenCode's log file |

## Known limits

- BBot identifies callers by thread, and BB treats every click in the interface as you. Don't rely on
  its permission checks to stop a hostile agent.
- Agent messages use the BB server's timezone. The interface uses your browser's.
- Goal updates due between 11 PM and 9 AM server time can wait up to four hours or until 9 AM,
  whichever comes first.
