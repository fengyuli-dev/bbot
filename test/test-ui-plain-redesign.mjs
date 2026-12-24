import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  activityLabel,
  actorLabel,
  currentRun,
  previewText,
  earlierTasksLabel,
  earlierTasksTooltip,
  foldActivity,
  shortDayPT,
  shortTaskName,
  taskReferences,
  dependencySummary,
  feedText,
  plainWithGoals,
  roleLabel,
  withoutIds,
} from "../src/ui/plain.ts";
import { activeNextFinish, activeWaitPhrase, partitionActiveTasks } from "../src/ui/attention-words.ts";

test("plainWithGoals and withoutIds remove every internal ID including thread ids and lowercase goal ids", () => {
  const goals = [
    { id: 19, title: "app-v2.1", leadTitle: "app-v2.1", text: "Launch Service v2" },
    { id: 20, title: "theme-refresh", leadTitle: "theme-refresh", text: "Redesign BB UI" },
  ];
  assert.equal(plainWithGoals(`→ ${fixtureId("O", 20)}'s lead: update theme`, goals), "→ theme-refresh's lead: update theme");
  assert.equal(plainWithGoals(`${fixtureId("C", 261)} resolved: checked ${fixtureId("O", 19)}`, goals), "resolved: checked app-v2.1");
  assert.equal(withoutIds(`Worker thread thr_abc123_xy for ${fixtureId("o", 20)}'s job (${fixtureId("A", 7)}, ${fixtureId("C", 12)})`), "Worker thread the thread for the goal's job");
  assert.equal(feedText("concern", `${fixtureId("C", 261)} resolved: verified ${fixtureId("O", 20)}`), "Concern resolved: verified");
});

test("dependencySummary resolves task titles and never falls back to raw task ids", () => {
  const allTasks = [
    { id: "palette-task", title: "Palette update" },
    { id: "header-status-task", title: "Header status line" },
    { id: "board-layout-task", title: "Board layout update" },
  ];
  assert.equal(dependencySummary(["palette-task"], allTasks), "Waiting on Palette update");
  assert.equal(
    dependencySummary(["palette-task", "header-status-task"], allTasks),
    "Waiting on Palette update and Header status line",
  );
  assert.equal(
    dependencySummary(["palette-task", "header-status-task", "board-layout-task"], allTasks),
    "Waiting on Palette update and 2 more",
  );
  assert.equal(dependencySummary(["unknown-slug-1", "unknown-slug-2"], allTasks), "Waiting on 2 earlier tasks");
  assert.equal(dependencySummary(["unknown-slug-1"], undefined, "After"), "After 1 earlier task");
});

test("roleLabel maps internal coordinator/worker/goal labels to plain words", () => {
  const goals = [{ id: 19, title: "app-v2.1", leadTitle: "app-v2.1" }];
  assert.equal(roleLabel("coordinator"), "Goal lead");
  assert.equal(roleLabel(`coordinator of ${fixtureId("o", 19)}`, goals), "app-v2.1 lead");
  assert.equal(roleLabel(`coordinator of ${fixtureId("o", 99)}`, goals), "Goal lead");
  assert.equal(roleLabel("chief"), "Chief");
  assert.equal(roleLabel("worker"), "Task agent");
  assert.equal(roleLabel("reviewer"), "Reviewer");
  assert.equal(roleLabel("@ops"), "@ops");
});

test("redesigned UI files keep single-place questions, two tabs, no raw IDs, and BB theme tokens", () => {
  const root = new URL("..", import.meta.url);
  const app = readFileSync(new URL("app.tsx", root), "utf8");
  const teamView = readFileSync(new URL("src/ui/team-view.tsx", root), "utf8");
  const mapView = readFileSync(new URL("src/ui/map-view.tsx", root), "utf8");
  const taskDialog = readFileSync(new URL("src/ui/task-dialog.tsx", root), "utf8");
  const harness = readFileSync(new URL("src/ui/design-view.tsx", root), "utf8");
  const common = readFileSync(new URL("src/ui/common.tsx", root), "utf8");

  // Single-place questions and merged Overview tab
  assert.doesNotMatch(app, /ForYouLine|No questions waiting for you|question\{askCount/);
  assert.match(app, /\{ id: "tasks", label: "Tasks" \}/);
  assert.match(app, /\{ id: "overview", label: "Overview" \}/);
  assert.doesNotMatch(app, /\{ id: "activity"/);
  assert.doesNotMatch(teamView, /Waiting on you/);
  assert.match(harness, /<BoardHeader title="How does work move\?"/);

  // No raw internal IDs rendered in UI
  assert.doesNotMatch(app, /Goal O-\$\{o\.id\}|>\{t\.id\}<\/span>/);
  assert.doesNotMatch(mapView, /\(\$\{task\.id\}\)/);
  assert.doesNotMatch(taskDialog, />\{task\.id\}<|>\{c\.id\}<|part of \{task\.parentId\}|<DialogTitle>\{taskId\}<\/DialogTitle>/);
  assert.doesNotMatch(harness, />\{(?:example|e|c)\.(?:taskId|threadId)\}</);
  assert.doesNotMatch(teamView, />\{c\.taskId\}<\/button>/);
  assert.doesNotMatch(common, /task\.blockedBy\.join/);

  // Theme tokens used instead of hardcoded Tailwind color palettes across redesigned files
  for (const [name, src] of [
    ["common.tsx", common],
    ["team-view.tsx", teamView],
    ["map-view.tsx", mapView],
    ["task-dialog.tsx", taskDialog],
    ["design-view.tsx", harness],
  ]) {
    assert.doesNotMatch(src, /\b(?:amber|emerald|red|blue|zinc)-\d{2,3}\b/, `${name} should use BB theme tokens`);
  }
});

test("mixed case and typographic dashes in internal references are hidden", () => {
  assert.equal(withoutIds(`${fixtureId("P", 18)}: Plan (c–11) for ${fixtureId("o", 12)}`), "Plan for the goal");
});

test("resolve named job references without changing paths or product names", () => {
  const resolve = taskReferences([{id: "test-update", title: "Test the update"}]);
  assert.equal(resolve("After test-update. See /work/test-update and V4.1."), "After Test the update. See /work/test-update and V4.1.");
});

test("Tasks surfaces stay dense, keep UI sans on non-code text, cap map card width, and use unified card family", () => {
  const root = new URL("..", import.meta.url);
  const app = readFileSync(new URL("app.tsx", root), "utf8");
  const taskCard = readFileSync(new URL("src/ui/task-card.tsx", root), "utf8");
  const mapView = readFileSync(new URL("src/ui/map-view.tsx", root), "utf8");
  const teamView = readFileSync(new URL("src/ui/team-view.tsx", root), "utf8");
  const taskDialog = readFileSync(new URL("src/ui/task-dialog.tsx", root), "utf8");
  const attention = readFileSync(new URL("src/ui/attention.tsx", root), "utf8");
  const common = readFileSync(new URL("src/ui/common.tsx", root), "utf8");

  // UI sans only (no monospace Tailwind class on labels, handles, counts, or times)
  for (const [name, src] of [
    ["app.tsx", app],
    ["task-card.tsx", taskCard],
    ["map-view.tsx", mapView],
    ["team-view.tsx", teamView],
    ["task-dialog.tsx", taskDialog],
    ["attention.tsx", attention],
    ["common.tsx", common],
  ]) {
    assert.doesNotMatch(src, /\bfont-mono\b/, `${name} should use UI sans (mono only for code)`);
  }

  // Flat cards: fixed card width cap, unified card family (no 28px collapsed done strips), neutral slate hover (not blue)
  assert.match(readFileSync(new URL("src/ui/map-layout.ts", root), "utf8"), /export const MAX_W = 3\d\d;/);
  assert.doesNotMatch(mapView, /const DONE_H = 28;/);
  assert.match(taskCard, /data-task-card=\{tone\}/);
  assert.match(taskCard, /`Waiting on \$\{waitLabel\}`/);
  assert.match(taskCard, /hover:border-\[var\(--ca-slate\)\]/);

  // Utility bar legend, Finished earlier strip, Quiet goals grid, and no empty placeholder boxes
  assert.match(app, /aria-label="Map line legend"/);
  assert.match(app, /data-finished-earlier=""/);
  assert.match(app, /data-quiet-goals=""/);
  assert.doesNotMatch(app, /bg-surface-recessed\/50 px-4 py-5 text-center/);
});

test("earlier-task buttons always show the real hidden count across Map, Columns, and Other work", () => {
  assert.equal(earlierTasksLabel(49), "Show 12 of 49 earlier");
  assert.equal(earlierTasksLabel(93), "Show 12 of 93 earlier");
  assert.equal(earlierTasksTooltip(49, 10), "Show 10 of 49 earlier tasks");
  assert.equal(earlierTasksTooltip(8, 10), "Show 8 earlier");
  assert.equal(earlierTasksTooltip(53), "Show 53 earlier");

  const root = new URL("..", import.meta.url);
  const app = readFileSync(new URL("app.tsx", root), "utf8");
  assert.doesNotMatch(app, /Math\.min\(\d+,\s*(?:done|tasks)\.length\s*-\s*limit\)/, "never show paging step as the hidden count");
  assert.match(app, /Show all \$\{stripTasks\.length\} ›/);
  assert.match(app, /earlierTasksLabel\(done\.length - limit\)/);
  assert.match(app, /earlierTasksLabel\(remaining\)/);
  assert.equal(earlierTasksLabel(9), "Show 9 earlier");
});

test("Overview authors distinguish the poster from the task assignee", () => {
  for (const [actor, label] of [
    ["system", "bbot"], ["dispatcher", "bbot"], ["chief:thread", "Chief"],
    [`coordinator of ${fixtureId("o", 20)}`, "Goal lead"], ["reviewer:thread", "Reviewer"],
    ["worker:thread", "@ops"], ["@critic", "@critic"], ["user", "You"],
  ]) assert.equal(actorLabel(actor, "ops"), label);
  const view = readFileSync(new URL("../src/ui/team-view.tsx", import.meta.url), "utf8");
  assert.match(view, /new Set\(allFeed.map\(\(item\) => item.author\)\)/);
  assert.match(view, /allFeed.filter\(\(item\) => item.author === selected\)/);
  assert.match(view, /value=\{author\}/);
  assert.match(view, /\{item.author\}/);
});

test("foldActivity collapses consecutive status/review bursts and repeated watcher updates", () => {
  const base = 1_770_000_000_000;
  const items = [
    { at: base, actor: "@ops", kind: "done", text: "Finished", taskId: "t1" },
    { at: base - 15_000, actor: "@critic", kind: "review", text: "Approved", taskId: "t1" },
    { at: base - 45_000, actor: "@ops", kind: "status", text: "Running → Review", taskId: "t1" },
    { at: base - 10 * 60_000, actor: "watcher", kind: "status", text: "poll 2", taskId: "t2" },
    { at: base - 25 * 60_000, actor: "watcher", kind: "status", text: "poll 1", taskId: "t2" },
  ];
  const folded = foldActivity(items);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].repeatCount, 3);
  assert.equal(folded[1].repeatCount, 2);
  assert.equal(shortTaskName("Design audit and three redesign concepts", 22), "Design audit and…");
  assert.equal(shortDayPT(base, base), "today");
});

test("partitionActiveTasks & activeWaitPhrase keep running, review, failed, and multi-wait counts consistent with attention", () => {
  const now = 1_770_000_000_000;
  const tasks = [
    { id: "app-staging", kind: "task", status: "running", goalId: 19 },
    { id: "theme-review", kind: "task", status: "review", goalId: 20 },
    { id: "errored-job", kind: "task", status: "running", goalId: 20 },
    { id: "queued-launch", kind: "task", status: "backlog", goalId: 19 },
  ];
  const attention = {
    now,
    chief: { threadId: "thr_c", state: "idle", askCount: 0, running: [] },
    goals: [
      {
        key: "g19",
        title: "app-v2.1",
        leadTitle: "app-v2.1",
        leadThreadId: "thr_19",
        state: "waiting",
        running: [
          {
            taskId: "app-staging",
            title: "Redeploy app staging",
            text: "Redeploy app staging",
            member: "rollout",
            startedAt: now - 3600_000,
            expectedAt: null,
            pastMedian: true,
            overdue: false,
            waitingOn: "rack9",
          },
        ],
        nextResultAt: null,
        doneAt: null,
        lastUpdateAt: null,
        nextUpdateAt: null,
        updateLateMs: 0,
        hold: null,
        askCount: 0,
        stuckCount: 0,
      },
      {
        key: "g20",
        title: "theme-refresh",
        leadTitle: "theme-refresh",
        leadThreadId: "thr_20",
        state: "failed",
        running: [],
        nextResultAt: null,
        doneAt: null,
        lastUpdateAt: null,
        nextUpdateAt: null,
        updateLateMs: 0,
        hold: null,
        askCount: 0,
        stuckCount: 1,
      },
    ],
    asks: [],
    stuck: [
      {
        key: "g20-err-errored-job",
        kind: "errored",
        text: "theme-refresh: Errored job stopped with an error",
        threadId: "thr_err",
        taskId: "errored-job",
        goalKey: "g20",
      },
    ],
    runningCount: 0,
    waitingCount: 1,
    nextResultAt: null,
    recentDone: [],
    doneLast24hCount: 0,
  };

  // Fleet-wide: 1 waiting (matches attention.waitingCount), 1 checking (separate), 1 failed excluded from running -> blocked
  const fleet = partitionActiveTasks(tasks, attention, "all", now);
  assert.equal(fleet.running.length, 0);
  assert.deepEqual(fleet.waiting.map((t) => t.id), ["app-staging"]);
  assert.deepEqual(fleet.checking.map((t) => t.id), ["theme-review"]);
  assert.deepEqual(fleet.blocked.map((t) => t.id), ["errored-job"]);
  assert.equal(fleet.waitPhrase, "waiting on rack9");

  // Redesign goal: 0 running, 1 checking (never "1 running" above a Checking card), 1 blocked
  const redesign = partitionActiveTasks(tasks.filter((t) => t.goalId === 20), attention, 20, now);
  assert.equal(redesign.running.length, 0);
  assert.equal(redesign.checking.length, 1);
  assert.equal(redesign.blocked.length, 1);
  assert.equal(redesign.waitPhrase, null);

  // Multiple waiting jobs: same target vs distinct targets
  const waitPrd = { taskId: "a", text: "a", member: "rollout", startedAt: now, expectedAt: null, pastMedian: false, overdue: false, waitingOn: "rack9" };
  const waitPrd2 = { ...waitPrd, taskId: "b" };
  const waitApproval = { ...waitPrd, taskId: "c", waitingOn: "an approval" };
  const activeWithEta = { ...waitPrd, taskId: "d", waitingOn: null, expectedAt: now + 600_000 };
  const activeExpired = { ...waitPrd, taskId: "e", waitingOn: null, expectedAt: now - 1000 };

  assert.equal(activeWaitPhrase([waitPrd, waitPrd2]), "waiting on rack9");
  assert.equal(activeWaitPhrase([waitPrd, waitApproval]), "2 jobs waiting");
  assert.equal(activeWaitPhrase([waitPrd, activeWithEta]), null);
  assert.equal(activeNextFinish([waitPrd, activeWithEta, activeExpired], now), now + 600_000);
  assert.equal(activeNextFinish([activeExpired], now), null);
});

test("dialog and overview use the same plain activity labels without log details", () => {
  for (const [kind, text, label] of [
    ["status", "Ready → Running: Agent started (@ops)", "Started"],
    ["status", "Running → Review: Reported done", "Sent for review"],
    ["status", "Review → Running: Sent review findings to the worker", "Sent back for fixes"],
    ["status", "Review → Done: Review approved", "Finished"],
    ["status", "Running → Backlog", "Moved to planned tasks"],
    ["status", `Running → Waiting on ${fixtureId("O", 20)}'s lead: Blocked`, "Waiting for the team"],
    ["status", "Running → Needs you: worker thread failed", "Failed"],
    ["review", `Changes requested (round 2): ${fixtureId("C", 8)}`, "Requested fixes"],
    ["review", `Approved: ${fixtureId("C", 8)}`, "Approved"],
    ["edit", "Edited brief", "Updated instructions"],
    ["edit", "Edited title, brief", "Updated title and instructions"],
    ["edit", "Edited userIntro, userOutcome", "Updated description and result"],
    ["edit", "Edited unknownField", "Updated task"],
    ["harness", "worker on codex-default · tier standard", null],
    ["thread", "Worker thread thr_x", null],
    ["note", "Estimate: internal", null],
  ]) assert.equal(activityLabel(kind, text), label);
  for (const file of ["task-dialog", "team-view"]) {
    const ui = readFileSync(new URL(`../src/ui/${file}.tsx`, import.meta.url), "utf8");
    assert.match(ui, /activityLabel\(/);
    assert.doesNotMatch(ui, /repeats folded|REVIEW_WORD|no rounds yet|Edited brief|Full history|Agent brief|nothing is sent|repeatCount/);
  }
});

test("planned tasks hide prior runs, and stopped checks never appear as current waits", () => {
  const watches = ["stopped", "finished", "watching", "pending"].map(phase => ({ phase }));
  for (const status of ["backlog", "ready"]) {
    assert.deepEqual(currentRun({ status, startedAt: 123 }, watches), { startedAt: null, checks: [] });
  }
  assert.deepEqual(currentRun({ status: "running", startedAt: 123 }, watches), { startedAt: 123, checks: watches.slice(2) });
  const dialog = readFileSync(new URL("../src/ui/task-dialog.tsx", import.meta.url), "utf8");
  assert.match(dialog, /currentRun\(task, watches\)/);
  assert.match(dialog, /clockPT\(w\.nextCheckAt, now\)/);
  assert.doesNotMatch(dialog, /task\.startedAt|w\.etaAt|watches\.map|so far|pendingHarness/);
});

test("compact results show the link name without raw Markdown or internal references", () => {
  assert.equal(previewText(`${fixtureId("O", 19)}: View [the report](/tmp/workspace/report.md) and [changes](https://example.org/mr).`), "View the report and changes.");
});

test("times use the same clock without repeated zone names or estimate labels", () => {
  const root = new URL("..", import.meta.url);
  const overview = [new URL("../PLUGIN_OVERVIEW.md", import.meta.url), new URL("../../PLUGIN_OVERVIEW.md", import.meta.url)].find((u) => existsSync(u));
  assert.ok(overview, "Could not locate PLUGIN_OVERVIEW.md");
  assert.doesNotMatch(readFileSync(overview, "utf8"), /\b(?:P[SD]?T|California|Pacific|Expected)\b|so far/, "PLUGIN_OVERVIEW.md");
  for (const path of ["app.tsx", "src/ui/attention.tsx", "src/ui/attention-words.ts",
    "src/ui/team-view.tsx", "src/ui/task-card.tsx", "src/ui/task-dialog.tsx", "src/ui/common.tsx", "src/ui/design-view.tsx", "src/design.ts"]) {
    assert.doesNotMatch(readFileSync(new URL(path, root), "utf8"), /\b(?:P[SD]?T|California|Pacific|Expected)\b|so far/, path);
  }
  for (const zone of ["PT", "PST", "PDT", "Pacific", "California time"]) {
    assert.equal(previewText(`Finished at 12:18 AM ${zone}.`), "Finished at 12:18 AM.");
  }
  assert.equal(previewText("PT results from California and Pacific tests"), "PT results from California and Pacific tests");
});

test("goal buttons keep old instructions and examples out of tooltips", () => {
  const app = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /title=\{[^\n]*\b[go]\.(?:text|criteria)\b/);
});

test("Overview lists checks separately and only time-limited results say 24h", () => {
  const source = name => readFileSync(new URL(`../src/ui/${name}.tsx`, import.meta.url), "utf8");
  const overview = source("team-view");
  assert.match(overview, /<span>Running<\/span>[\s\S]*?\{running.length\}\s*<\/div>\s*<\/div>\s*<div[^>]*>[\s\S]*?<span>Being checked<\/span>[\s\S]*?\{checking.length\}/);
  assert.doesNotMatch(overview, /in review/i);
  assert.equal(overview.match(/Finished · 24h/g)?.length, 2);
  assert.match(source("attention"), /Finished · 24h/);
  assert.doesNotMatch(source("attention"), /As of |in 24h/);
  const dialog = source("task-dialog");
  assert.match(dialog, /updatedTime !== startTime && updatedTime !== finishTime/);
});

test("the legend follows drawn map paths, and cross-goal details stay in the tooltip", () => {
  const source = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const app = source("../app.tsx");
  assert.match(app, /group-has-\[\[data-map-line\]\]\/board:flex/);
  assert.match(source("../src/ui/map-view.tsx"), /data-map-line=\{e.rel === "replaces" \? "feeds" : e.rel\}/);
  assert.doesNotMatch(app, />Finished earlier</);
  const card = source("../src/ui/task-card.tsx");
  assert.doesNotMatch(card, /↗/);
  assert.match(card, /\.\.\.\(outside \?\? \[\]\)/);
});

test("stalled and waiting tasks show one full status per surface while preserving target, next check and tooltip", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const common = source("../src/ui/common.tsx");
  const card = source("../src/ui/task-card.tsx");
  const dialog = source("../src/ui/task-dialog.tsx");
  const app = source("../app.tsx");

  assert.match(common, /export const STALLED_TOOLTIP = "Taking longer than usual with no recent activity";/);
  assert.match(common, /title=\{title \?\? \(word === "Stalled" \? STALLED_TOOLTIP : undefined\)\}/);

  // Task card: single full status word ("Stalled" or "Waiting on <target>"), no second "stalled" or cue row
  assert.doesNotMatch(card, /startsWith\("Waiting on "\)\s*\?\s*"Waiting"/);
  assert.doesNotMatch(card, />\s*stalled\s*<\/span>/);
  assert.doesNotMatch(card, /Waiting on \{waitLabel\}/);
  assert.match(card, /const waitWord = waitLabel \? `Waiting on \$\{waitLabel\}` : null;/);
  assert.match(card, /title=\{isStalled \? STALLED_TOOLTIP : undefined\}/, "the pill shows the waiting words; no tooltip repeats them");

  // Task dialog: header chip carries the full status and tooltip; metadata row omits duplicate Status/Waiting on; Checks keeps next check
  assert.doesNotMatch(dialog, /label:\s*"Status",\s*value:\s*"stalled"/);
  assert.doesNotMatch(dialog, /label:\s*"Waiting on"/);
  assert.match(dialog, /<StateChip status=\{task\.status\} tone=\{chip\.tone\} label=\{chip\.label\} glyph=\{chip\.glyph\} title=\{chip\.title\} \/>/);
  assert.match(dialog, /next check \{clockPT\(w\.nextCheckAt, now\)\}/);

  // Thread Info: chip carries full status and tooltip; TaskActivityLine no longer repeats t.waitingOn
  assert.match(app, /<StateChip compact status=\{t\.status\} tone=\{chip\.tone\} label=\{chip\.label\} glyph=\{chip\.glyph\} title=\{chip\.title\} \/>/);
  assert.doesNotMatch(app, /t\.kind === "goal" \|\| t\.waitingOn/);
});

test("quiet status dot meets >= 3:1 non-text contrast on light surfaces", () => {
  const words = readFileSync(new URL("../src/ui/attention-words.ts", import.meta.url), "utf8");
  const match = words.match(/quiet: "color-mix\(in srgb, var\(--foreground\) (\d+)%, transparent\)"/);
  assert.ok(match, "expected Dot quiet tone color-mix percentage");
  const pct = Number(match[1]);
  assert.ok(pct >= 52 && pct <= 60, `expected quiet dot mix in 52-60%, got ${pct}%`);
});
