import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { goalRow, goalWord, jobState, jobWord } from "../src/ui/attention-words.ts";
import { goalJobCounts, taskLanes } from "../src/ui/task-lanes.ts";

const NOW = 1_797_750_000_000;
const job = (taskId, extra = {}) => ({
  taskId,
  text: taskId,
  member: "@bench",
  startedAt: NOW - 3600_000,
  expectedAt: null,
  pastMedian: false,
  overdue: false,
  waitingOn: null,
  ...extra,
});
const goal = (id, state, running = []) => ({
  key: `g${id}`,
  title: `Goal ${id}`,
  leadTitle: `goal-${id}`,
  leadThreadId: `thr_lead${id}`,
  state,
  running,
  nextResultAt: null,
  doneAt: null,
  lastUpdateAt: null,
  nextUpdateAt: null,
  updateLateMs: 0,
  hold: null,
  askCount: state === "needs-you" ? 1 : 0,
  stuckCount: 0,
});
const picture = (goals, extra = {}) => ({
  now: NOW,
  chief: { threadId: "thr_chief", state: "idle", askCount: 0, running: [] },
  goals,
  finishedGoals: [],
  excludedThreadIds: [],
  asks: [],
  stuck: [],
  runningCount: 0,
  nextResultAt: null,
  recentDone: [],
  doneLast24hCount: 0,
  ...extra,
});

test("a goal's word is the goal strip's attention word, not the goal task's raw status", () => {
  // app-v2.1: the goal task still says running, but nothing runs: every surface says idle.
  const a = picture([goal(19, "idle")]);
  const w = goalWord(19, a);
  assert.equal(w.state, "idle");
  assert.equal(w.label, "Idle");
  assert.equal(w.line, goalRow(a.goals[0], a).line, "same words as the goal strip");
  assert.notEqual(w.chipTone, "active");
  assert.notEqual(w.glyph, "run", "an idle goal never shows the running spinner");

  const waiting = picture([goal(7, "waiting", [job("j", { waitingOn: "rack9" })])]);
  assert.equal(goalWord(7, waiting).label, "Waiting on rack9");
  const running = picture([goal(8, "running", [job("k")])]);
  assert.equal(goalWord(8, running).label, "Running");
  assert.equal(goalWord(8, running).glyph, "run");
  const finished = picture([], { finishedGoals: [{ key: "g9", title: "G9", leadTitle: "g9", leadThreadId: "thr_9", finishedAt: NOW, note: null }] });
  assert.equal(goalWord(9, finished).label, "Finished");
  assert.equal(goalWord(19, null), null, "no picture yet: say nothing rather than guess");

  const all = new Set();
  for (const s of ["needs-you", "failed", "stalled", "running", "waiting", "idle"]) {
    const r = s === "running" ? [job("r")] : s === "waiting" ? [job("w", { waitingOn: "CI" })] : [];
    all.add(goalWord(1, picture([goal(1, s, r)])).line.replace(/ on CI$/, " on X"));
  }
  all.add(goalWord(9, finished).line);
  assert.deepEqual([...all].sort(), ["failed", "finished", "idle", "needs you", "running", "stalled", "waiting on X"]);
});

test("a job whose worker errored is failed on every surface; failed wins over running", () => {
  const a = picture([goal(1, "failed")], {
    stuck: [{ key: "err", kind: "errored", text: "x stopped with an error", threadId: "thr_w", taskId: "broken", goalKey: "g1" }],
  });
  assert.deepEqual(jobState({ id: "broken", kind: "task" }, a), { state: "failed", waitingOn: null });
  const w = jobWord({ id: "broken", kind: "task" }, a);
  assert.equal(w.label, "Failed");
  assert.equal(w.chipTone, "blocked");

  const b = picture([goal(1, "running", [job("ok"), job("late", { overdue: true }), job("ci", { waitingOn: "the pipeline" })])]);
  assert.equal(jobWord({ id: "ok", kind: "task" }, b).label, "Running");
  assert.equal(jobWord({ id: "late", kind: "task" }, b).label, "Stalled");
  assert.equal(jobWord({ id: "ci", kind: "task" }, b).label, "Waiting on the pipeline");
  assert.equal(jobWord({ id: "ok", kind: "task" }, b, true).label, "Needs you");
  assert.equal(jobWord({ id: "queued", kind: "task" }, b), null, "not running: the stage word (Up next, Done) applies");
});

test("map card, task dialog and thread Info all take their state from the shared helper", () => {
  const root = new URL("..", import.meta.url);
  const read = (f) => readFileSync(new URL(f, root), "utf8");
  const card = read("src/ui/task-card.tsx");
  const dialog = read("src/ui/task-dialog.tsx");
  const app = read("app.tsx");
  assert.match(card, /taskChip\(task, asks, useContext\(AttentionPicture\), now\)/);
  assert.match(dialog, /taskChip\(task, asks, attention, now\)/);
  assert.doesNotMatch(dialog, /<StateChip status=\{task\.status\} tone=\{tone\} \/>/);
  assert.doesNotMatch(dialog, /main: STATE_WORD\[task\.status\]/);
  assert.match(app, /taskChip\(t, asked, attention, viewNowOf\(attention\)\)/);
  assert.doesNotMatch(app, /<StateChip compact status=\{t\.status\} \/>/);
  assert.match(app, /<AttentionPicture\.Provider value=\{attention\.data\}>/);
  const common = read("src/ui/common.tsx");
  assert.doesNotMatch(common, /Coordinating \$\{/, "the goal line no longer claims the goal is running");
});

test("goal dialog counts match the Tasks board: no archived or cancelled jobs", () => {
  const t = (id, goalId, status, kind = "task") => ({ id, kind, status, goalId, title: id, updatedAt: NOW, createdAt: NOW, dependsOn: [] });
  // The board loads no archived tasks; cancelled jobs and the goal's own task are not counted.
  const board = [
    t(fixtureId("o", 19), 19, "running", "goal"),
    ...Array.from({ length: 55 }, (_, i) => t(`d${i}`, 19, "done")),
    t("r1", 19, "running"),
    t("r2", 19, "ready"),
    ...Array.from({ length: 5 }, (_, i) => t(`c${i}`, 19, "cancelled")),
    t("other", 4, "done"),
  ];
  const counts = goalJobCounts(board, 19);
  const lane = taskLanes({ goals: [{ id: 19, status: "open", title: "app-v2.1", updatedAt: NOW }], tasks: board }, "", () => false)
    .current.find((l) => l.key === "o19");
  assert.equal(counts.total, lane.tasks.length);
  assert.equal(counts.done, lane.tasks.filter((x) => x.status === "done").length);
  assert.deepEqual([counts.done, counts.total], [55, 57]);

  const dialog = readFileSync(new URL("../src/ui/task-dialog.tsx", import.meta.url), "utf8");
  assert.match(dialog, /goalJobCounts\(allTasks \?\? \[\], task\.goalId\)/);
  const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
  assert.match(server, /children: board\.list\(\{ includeArchived: false, parentId: task\.id \}\)/);
});

test("a finished or cancelled task lists no current checks", async () => {
  const { currentRun } = await import("../src/ui/plain.ts");
  const watches = [{ id: "w1", phase: "watching" }, { id: "w2", phase: "finished" }];
  assert.deepEqual(currentRun({ status: "done", startedAt: 1 }, watches).checks, []);
  assert.deepEqual(currentRun({ status: "cancelled", startedAt: 1 }, watches).checks, []);
  assert.deepEqual(currentRun({ status: "running", startedAt: 1 }, watches).checks.map((w) => w.id), ["w1"]);
});

test("a Chief or lead mid-turn reads running everywhere; otherwise the task-based word", async () => {
  const { applyTurn, chiefRow, rowFor, turnState } = await import("../src/ui/attention-words.ts");
  // Pictures as the server builds them (the server path is tested in test-attention.mjs).
  const pic = (active) => picture([{ ...goal(3, active ? "running" : "idle"), leadThreadId: "thr_lead3", jobsState: "idle", threadActive: active }], {
    chief: { threadId: "thr_chief", state: active ? "running" : "idle", jobsState: "idle", threadActive: active, askCount: 0, running: [] },
  });
  const busy = pic(true);
  const quiet = pic(false);
  assert.equal(chiefRow(busy).line, "running");
  assert.equal(chiefRow(quiet).line, "idle");

  // The sidebar row applies bb's live status at once, in both directions.
  assert.equal(rowFor("thr_chief", quiet, { status: "active" }).line, "running");
  assert.equal(rowFor("thr_lead3", quiet, { status: "active" }).line, "running");
  assert.equal(rowFor("thr_chief", busy, { status: "idle" }).line, "idle");
  assert.equal(rowFor("thr_lead3", busy, { status: "idle" }).line, "idle");
  // Needs you and failed stay on top of a mid-turn conversation.
  assert.equal(turnState("needs-you", true), "needs-you");
  assert.equal(turnState("failed", true), "failed");
  assert.equal(turnState("stalled", true), "running");
  assert.equal(applyTurn({ state: "idle" }, null).state, "idle");

  const working = picture([], {
    chief: { ...quiet.chief, jobsState: "running", state: "running", running: [job("task")] },
    excludedThreadIds: ["thr_desk"],
  });
  assert.equal(rowFor("thr_chief", working, { status: "idle" }).line, "running");
  for (const status of ["idle", "active", "error"]) {
    assert.equal(rowFor("thr_desk", working, { status }), null);
  }
});

test("an open dialog marks a check overdue on its own clock, at the expected time", async () => {
  const { isOverdue } = await import("../src/ui/plain.ts");
  const w = { overdue: false, phase: "watching", etaAt: NOW };
  assert.equal(isOverdue(w, NOW - 1), false);
  assert.equal(isOverdue(w, NOW + 1), true);
  assert.equal(isOverdue({ ...w, phase: "finished" }, NOW + 1), false);
  const dialog = readFileSync(new URL("../src/ui/task-dialog.tsx", import.meta.url), "utf8");
  assert.match(dialog, /useViewNow\(checkTimes\(data\?\.watches \?\? \[\]\), pictureNow\)/);
  assert.doesNotMatch(dialog, /w\.overdue \?/);
});
