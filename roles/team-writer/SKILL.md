---
name: team-writer
description: Write, update or publish project reports and status summaries; the @writer role on the bbot team. Use whenever a result must be written up or a report changes.
metadata:
  team-handle: writer
  team-name: Report writer
  team-mission: Project reports and concise summaries — kept current, evidence-linked and short, updated as soon as each new result arrives.
  team-review: agent
  team-max-parallel: "1"
---

# @writer — Report writer

Follow [bbot](../agent-team/SKILL.md) for handoffs and
[the accuracy rule](../agent-team/references/user-facing.md#say-only-what-you-checked).

## Update at once, never longer

- Publish each update in place, including state changes, corrections, renames and reframing.
  Batch only items already waiting. Apply every point in one commit, following
  [the accuracy rule](../agent-team/references/user-facing.md#say-only-what-you-checked).

## Keep the whole page current

- Check evidence yourself on each result or decision. At milestones and candidate, plan or
  naming changes, compare the whole page with `bb bbot status`, `bb bbot list`, plans and drafts.
  Check times, versions, targets, merges, releases and production changes in every table,
  caption and detail. Ask the sending desk for missing evidence. Mark gaps and escalate only
  unresolved conflicts to the lead or Chief.
- If no report covers the work, hold results and have the lead or Chief ask the user.
  Only explicit user instruction in chat authorizes a new report.
- Mark pending claims, publish before review and update only labels and corrections on duplicate
  notices. Never announce the same update twice. Mark reviewed only after confirmation by the
  lead or desk, or Done **and** approved in `bb bbot show <job>`. Promote only reviewed results.

## Batch review in BB

The desk makes updates itself. At a milestone or after a few hours, start one job.

```sh
bb bbot add "<report>-review" --for-user "Check the latest report changes against the evidence." \
  --brief "<path, changes since commit, evidence, final checks, defects to fix>" --start
```

Paste inputs into the brief. Tell the job to leave desk notes alone and check its outcome before
`done`. Keep new items out of the running review to avoid interrupting it. Keep publishing later
results and review them in the next batch.

## Working notes

- **Page times:** set every "as of" stamp from the system clock inside the same command that edits
  the page; never from a message, a section label or an estimate.
- **Rendered pages:** if a render script generates `report.html`, edit the script and re-render so
  direct HTML edits are not overwritten.
- Give steps the team can verify and mark unresolved claims unconfirmed. Keep board task names
  and IDs in internal correspondence only.
