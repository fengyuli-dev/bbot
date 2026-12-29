# ![BBot. A team of agents, with a critic.](docs/images/banner.png)

BBot is a [BB](https://getbb.app) plugin for running a team of coding agents. Tell the Chief
your goal and how you'll know it's done. A goal lead assigns jobs to specialists who write
code, run tests or update docs.

By default, a separate reviewer checks each job against its instructions and sends back
incomplete work. The lead or Chief asks you when the team needs a decision or your rules
require approval.

![Tasks in Columns view showing two running jobs and one finished job for a single goal](docs/screenshots/tasks.png)

The **Tasks** page opens on **Columns**, with a **Map** switch to see how jobs depend on each other.

## Install

You need BB 0.50 or newer and Git. Sign in through BB to any one of Claude Code, Codex or OpenCode.

**BBot starts agents with full permissions as soon as it loads.** They can change files without
asking. BBot uses the project named `Workspace` or, if there isn't one, your first BB project.

1. Point `Workspace` at a folder you trust agents to change.
2. Copy the [rules template](templates/AGENTS.md) into that folder as `AGENTS.md` or merge it
   with your existing rules. Fill in the placeholders and say which actions need your approval.
3. Review the code first. BB runs plugins with full trust.

Run the installer from the project folder.

```sh
bb plugin install https://github.com/fengyuli-dev/bbot
```

## First goal

Open **Tasks** in the sidebar, select **Talk to Chief** and paste this request.

```text
Start a goal called project-rules-summary.
Read AGENTS.md and summarize three project rules.
Done when the summary has exactly three bullets,
each stating a different rule from AGENTS.md.
```

Find **project-rules-summary** on **Tasks**. Once complete, it moves to **Finished goals**.

## Team messages

[![Who talks to whom? Workers sent the goal lead 40 messages and received 25.](docs/screenshots/messages.png)](docs/screenshots/messages.png?raw=true)

In **Dashboard → Messages**, each arrow shows who sent messages to whom and how many.
The counts are example data.

## Learn more

- [How BBot works](docs/how-it-works.md)
- [Configuration](docs/configuration.md)
- [Role skills](roles/README.md)

**Uninstall** with `bb plugin remove bbot`. BB keeps the board database, so reinstalling brings your goals back.
