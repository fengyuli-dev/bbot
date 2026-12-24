---
name: agent-team-commands
description: Commands for bbot (`bb bbot`) — ask, report, delegate jobs, finish or block a job, review, request approval, watch CI and jobs. Use in any bb thread that belongs to the bbot team, or when the user asks about the team's dashboard, jobs, approvals, harnesses or recurring work in bb.
---

# bbot in bb: `bb bbot`

How the team works is the `agent-team` skill; each role is its `team-<role>` skill; approval rules
are in `AGENTS.md`, and the user's other rules are filed by topic in `AGENTS.md`, `agent-team` and
the role skills. This is the bb command reference. `bb bbot` knows
which thread is calling, so most commands need no ids.

| Action | Command |
| --- | --- |
| Live picture | `bb bbot status`; `bb bbot team`; `bb bbot list [--to <member>] [--status needs_you,review]`; `bb bbot show api-load-test` |
| Ask a member | `bb bbot ask @writer "<message>"` (or `ask chief` for the Chief, `ask O-n` for a goal's lead — including a met goal's lead — or `ask <task>` for a running job); use the reply address in the message. The message is positional text only (no `--message-file`, unlike `bb thread tell`): pass a long one as one quoted argument |
| Goals | `bb bbot goal list` shows goals and their lead links. `bb bbot goal lead O-n` returns a lead's thread. The lead, Chief or user sets the daytime interval with `bb bbot goal cadence O-n 2h` (1–4 hours, e.g. `90m`), and records or clears a user hold with `bb bbot goal hold O-n --reason "<user's words>"` / `--clear` (pauses parallel-work checks and progress reminders). A lead who cannot proceed uses `bb bbot goal wait O-n --reason "…"` and clears it with `--clear` when work can resume. This shows waiting and keeps reminders enabled. `bb bbot status` shows the last update, next due time and any user hold. `bb bbot goal add … --lead-from O-n` reuses a closed related goal's live lead. `bb bbot goal reopen O-n --note "<user's words>"` reopens a closed goal for follow-up work (Chief, the goal's lead, or the user; notifies @critic and requires fresh sign-off). Link a job with `bb bbot add … --goal O-n` or `bb bbot edit <job> --goal O-n`. |
| Report | `bb bbot report --progress "<work underway and next step>"` goes to whoever asked for the job (its goal's lead for a goal's job), directly to a requesting job or in the next mailbox digest (goal leads batch routine progress lines 15–30 min while urgent lines—done, blocked, questions, failures, review verdicts, approvals, user words—deliver at once); `--now` flushes the digest. A job's result goes with `done`. Start corrections with “Correction:”; `--relayed` flags an earlier answer already shown to the user |
| Correct an answer | `bb bbot correct --message <seq or latest> --old "exact wrong text" --new "right text" [--why "reason"]` in its Chief or lead thread. See Corrections in the user-facing guide. |
| Ask from a job | `bb bbot ask <address> "<question>"` (the address is in the job's first message), then end your turn: the job waits for the answer (`bb bbot reply <job>`, which whoever it asked may run) and is not counted as stalled |
| Start a job | `bb bbot add "<title>" --name <short-name> --brief "<brief>" --start` (or `--ready --depends <task>`). Name each task in 2-4 words that say what it is, e.g. `api-load-test`. From a desk it is your own job; only the Chief and goal leads assign with `--to`, never to @writer (send it results with `ask`) |
| Text for the user | `add --for-user` (what and why, one sentence, at most 20 words); `done --for-user` (what came of it, at most 30 words); correct either with `bb bbot edit <task> --for-user` / `--outcome-for-user` |
| Map | `bb bbot link <a> needs\|feeds\|replaces\|related <b>` (`--remove` to undo); `bb bbot map O-n` prints a goal's agent tasks and links (no milestone or decision boxes) |
| Steer or answer a job | `bb bbot reply <task> "..."`, `bb bbot stop <task>`, `bb bbot move <task> cancelled`, `bb bbot rename <task> <name>`; after a plan change, `bb bbot edit <task> --brief "..."` and then `reply`. Any team thread may send information directly to any job with `reply` or `note` (only its manager or awaited answerer resumes a held job or changes it); `reply` is refused while @critic reviews the job |
| Finish a job | `bb bbot done --for-user "<plain outcome>" --summary "<outcome; evidence paths, links, numbers>"` |
| Block a job | `bb bbot block --reason "<what is needed and why>"` |
| Review | `bb bbot review --approve --notes "..."` or `--changes "<numbered defects>"` (critic review threads; @critic's desk also signs off goals this way) |
| Job tier | `bb bbot add ... --level light\|standard\|hard` (`standard` by default, randomly assigned from the standard pool; old names `easy`, `normal`, `deep` still work; `--level hard` requires `--user-said "<quote>"` from agents; standard pins on `add` and `edit` require `--harness <profile\|provider> --harness-reason "<missing capability>"`, clear with `--harness ""`). `bb bbot levels` shows each tier's harness, results, and member job durations |
| Job review | `bb bbot add\|edit ... --review before\|after\|none`: before (the default) means @critic reviews before Done; after means Done at once while @critic reviews alongside and sends findings to the job's owner; none means Done on report. Only the Chief or a goal lead (for its own goal's jobs) sets after or none |
| Answer the critic | `bb bbot ask @critic "C-n: <fixed how, or why not, with evidence>"` |
| Approval | `bb bbot approval request "<exact action>" --details "<why, change, undo>"` |
| Pause | `bb bbot pause propose "<question>" --reason "<why>"` (Chief or lead), `bb bbot pause show P-n`, `bb bbot pause review --help` (@critic) |
| Watch | `bb bbot watch <gitlab-url or group/proj!iid> --eta 40m`; `bb bbot watch <slurm-id> --host cluster --eta 3h`; `bb bbot watch <task-id> --eta 30m` (another board job); `bb bbot watch --files "cluster:/work/results/*.json" --until 4 --eta 90m`. Wakes on finish, first overdue notice per state (the card stays flagged overdue thereafter without hourly repeats), or repeated check errors; pass `--all-states` to also wake on intermediate state changes. `--command` runs a small local read-only allowlist (`echo`, `grep`, `head`, `tail`, `cat`, `wc`, `ls`, `stat`, `test`, `git status/rev-parse/describe/log`) directly without a shell or approval; any other command requires user approval. `bb bbot eta <watch> 45m` corrects a watcher's estimate |
| Time | `bb bbot eta [job]`: the job's expected finish range from similar finished jobs, or "no reliable estimate" (records the estimate); quote only this to the user, as a range. `bb bbot eta --review [--days 7]`: estimates off by more than 1.5x |
| Improve your skill | Edit your own `team-<member>` skill as "Improving your own skill" in the agent-team skill describes; `bb bbot remember --clear` empties old memory lines once folded in |

**@critic:**

- `bb bbot goal add "<the user's words>" --title "<short label>" --criteria "<what done means>" [--lead-from O-n]`, `goal met O-n --evidence "..."`, `goal reopen O-n --note "<user's words>"` (Chief, goal's lead, or user), `goal drop O-n --note "user: ..."`, `goal list`
- `bb bbot concern raise <task|@member|chief> "<claim, evidence, gap, good resolution>" [--serious] [--for-user]`, `concern resolve C-n --note "..."`, `concern escalate C-n`, `concern list`

**The Chief and goal leads** follow Delivery in the user-facing guide. Use `bb bbot brief` to show a reply on a team turn, `--task <job>` to relay a Done result, or `--preview` for status only. Use `bb bbot ask chief` for the Chief and `bb bbot ask O-n` for a goal's lead. A goal's lead may `bb bbot move <task> done` for its own job only after review stopped converging (it waits in Needs you).

**The Chief or a goal lead, in the user's conversation:**

- In the responsible user conversation, `bb bbot approval ask A-n` generates the question
  from the exact action. Use `--question "<exact text you will show>"` to include the effect,
  real-world time and how to undo it where relevant. Use the same delivery procedure for the registered question.
  Tasks shows it once BB verifies that it was sent.
- Read the latest direct answer. Record the decision with
  `bb bbot approval grant|deny|revoke A-n --reply <message sequence> --note "user: <exact reply>"`.
  Find the sequence with `bb thread log --self --json`. For a custom question or a clear reply
  the recorder cannot match, ask @critic to verify the exact question, action and reply with
  `bb bbot approval verify-reply A-n --reply <message sequence> --decision granted|denied|withdrawn`.
  Then record the same original words. Clarify actual ambiguity or changed conditions.
- When the user approves a plan while changing it themselves, file the
  changed plan as a new request for the same job and record the user's reply for it without asking
  again: @critic runs `bb bbot approval verify-reply A-n --from A-previous --reply <seq> --decision granted`
  (it confirms the new request is the user's own change to that deploy, not a different action or
  target), then `bb bbot approval grant A-n --from A-previous --reply <seq> --note "user: <exact reply>"`.
  The reply must follow a question shown for the earlier request; a later "no" or "stop" blocks it,
  and the earlier request, if still open, closes as superseded. Keep
  request numbers internal. `bb bbot approval evidence A-n` shows the source messages.
- When the user approves without being asked, file the request and record that message, never asking again: @critic runs
  `bb bbot approval verify-reply A-n --standing --for 4h --reply <seq> --decision granted`
  (it confirms the user's words cover this exact action), then
  `bb bbot approval grant A-n --standing --for 4h --reply <seq> --note "user: <exact message>"`.
  `--for` is the time the user named, the longer end of a range (4h for "3-4 hours"), and sets
  when the grant ends; leave it out when the user gave no time (the message then covers only that
  request, filed within 12 hours). A later
  request inside the window and the user's scope cites it, again verified by @critic:
  `verify-reply A-n --from-standing A-original --decision granted`, then
  `grant A-n --from-standing A-original --note "user: <exact message>"`. It ends at its time, or when
  the user says no or stop: record that with `revoke A-n`, which also ends every request
  granted under it. Only the user's own accepted message counts, never text an agent sent.
- When the user's approving words are in your conversation (the Chief's or a goal lead's) but the
  request belongs to another goal's job, record it from your own conversation as a standing grant:
  @critic runs `bb bbot approval verify-reply A-n --standing --reply <seq> --decision granted --thread <your thread>`,
  then you run `bb bbot approval grant A-n --standing --reply <seq> --note "user: <exact message>"`.
  The user's later stop there is recorded the same way (`verify-reply ... --decision withdrawn --thread <your thread>`,
  then `revoke`). `withdraw-request` refuses a reason that says the user approved.
- Record a clear withdrawal against the original grant in the same conversation. Use the
  withdrawal's message sequence and exact words. The existing question stays attached to its audit.

**The Chief (or the user) only:**

- `bb bbot approval withdraw-request A-n --reason "<why duplicate or superseded>"` closes an
  undecided request and records the administrative reason.
- `bb bbot rule add "<rule>" [--urgent]` holds a rule from the user as B-n until it is filed where it belongs and attaches it to each live thread's next natural wake (use `--urgent` or `STOP` to wake live threads immediately; duplicates are never sent twice to the same thread); whoever files it runs
  `bb bbot rule filed B-n "<where>"` (any desk may); `bb bbot broadcast "<change>" [--urgent]`. Anyone can list rules with
  `bb bbot rules`.
- `bb bbot team hire|fire`. Recurring work runs as bb Automations whose script runs `bb bbot add … --goal O-n --start` (the `automations` skill; scripts live in `your workspace automation folder`).
- **Dashboard → How it works** shows which harnesses each tier uses, and how often each stops without reporting. `bb bbot harness list` shows member overrides. Ask the Chief for changes.
- `bb bbot harness list` is the single source of truth for the four tiers (`user-facing`, `hard`, `standard` random pool, `light`); `bb bbot harness set <user-facing|chief|leads|desks|hard|light|@member> <provider> <model> <reasoning>` changes a tier in one step, and `bb bbot harness set standard --add|--remove <provider> <model> <reasoning>` (or `--pool a,b,c`) edits the standard pool. Critic reviews use the reviewed job's tier.
- Harness health: a profile in the standard pool or the light tier gets a tiny real turn (reply with a codeword) only when its setup changes: the profile is created or edited, joins the pool, or its provider CLI or BB version changes (compared at plugin load and every minute; nothing runs in steady state). A job that fails at turn start with a setup-type error (not found, auth, budget, unknown model) gets one check of its profile. Two failures in a row (two checks, or the job failure and its check) mark it as not working: standard and light draws skip it, it is checked again on the next setup change or every 3 h, and the Chief gets one line when it stops working and one when it recovers. Jobs never wait for a check; if every drawn profile is marked not working the job launches anyway and the Chief gets one line. `bb bbot harness list` shows each profile's health; `bb bbot harness check [profile]` runs a check now.
- `bb bbot relaunch <task> [--level light|standard|hard] [--user-said "..."]` moves a task to a fresh agent on its tier's harness, with the old thread as context.
- `bb bbot team sync` re-reads the team skills now (the plugin also re-reads them every two minutes).
