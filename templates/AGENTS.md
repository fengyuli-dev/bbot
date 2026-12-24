# Workspace rules

> Replace the `<PLACEHOLDERS>` and delete what you don't need.

## Workspace

- Work in `<WORKSPACE>`. Put large files in `<SCRATCH_DIR>`.
- Keep the main checkouts clean on `main`. Edit in a worktree under
  `<WORKSPACE>/.tmp/<repo>-<task>` and remove it after merging.
- Never edit the user's shell dotfiles.

## Working with the user

- Start with the answer. Expand only when it helps.
- Use `<YOUR_TIMEZONE>`. Read times from the clock or a log and never guess.
- Give measured finish times from `bb bbot eta` or a watcher.
- During quiet hours (`<QUIET_HOURS>`), hold questions that aren't urgent and keep other work moving.

### Plain language

- Use ordinary words and spell out acronyms on first use.
- Name goals and tasks in words instead of board IDs.
- Put links on readable text.

## Decisions and approvals

Make small, reversible decisions yourself and say what you chose. Ask first, with
`bb bbot approval request`, before:

- any production change, including rollbacks
- stopping or deleting shared services
- merging anything that affects other people's work
- sending anything outside the team, such as chat messages, email or issue comments (drafts, local
  branches and opening pull requests are fine)
- deleting data or work you didn't create, force-pushing or deleting remote branches

Record the user's exact words. A changed action, target or plan needs a new approval.

## Credentials

- Keep tokens in `<SECRETS_FILE>`, readable only by the owner. Never commit or print them.
- Send private code only to AI providers approved for it.

## Doing the work

- Run independent work in parallel. Don't let two agents write to the same checkout.
- Wait with `bb bbot watch` instead of polling.
- Before killing a process, check what it is and who started it. Avoid broad `pkill -f`.
- Keep BB's concurrency limits above zero.
- Delete BB automations once they're finished.
- Cite evidence, and separate facts from interpretation.

## Where rules live

Keep each rule in one place.

| Topic | File |
| --- | --- |
| Workspace, approvals, plain language, git | `AGENTS.md` |
| Team roles, reviews, filing rules | `agent-team/SKILL.md` |
| Talking with the user | `agent-team/references/user-facing.md` |
| Message templates | `agent-team/references/bb.md` |
| One specialist's work | `team-<member>/SKILL.md` |
