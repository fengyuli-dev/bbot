import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { goalWord } from "../src/ui/attention-words.ts";
import { goalJobCounts, taskLanes } from "../src/ui/task-lanes.ts";

const NOW = 1_797_750_000_000;
const job = (taskId, extra = {}) => ({
  taskId,
  text: taskId,
  startedAt: NOW - 3600_000,
  expectedAt: null,
  overdue: false,
  waitingOn: null,
  ...extra,
});
const goal = (id, state, running = []) => ({
  key: `g${id}`,
  leadTitle: `goal-${id}`,
  state,
  running,
  nextUpdateAt: null,
  updateLateMs: 0,
  hold: null,
  askCount: state === "needs-you" ? 1 : 0,
});
const picture = (goals, extra = {}) => ({
  now: NOW,
  chief: { state: "idle", running: [] },
  goals,
  finishedGoals: [],
  asks: [],
  stuck: [],
  runningCount: 0,
  ...extra,
});

test("a goal's word is the shared attention word, not the goal task's raw status", () => {
  // app-v2.1: the goal task still says running, but nothing runs: every surface says idle.
  const a = picture([goal(19, "idle")]);
  const w = goalWord(19, a);
  assert.equal(w.state, "idle");
  assert.equal(w.label, "Idle");
  assert.notEqual(w.chipTone, "active");
  assert.notEqual(w.glyph, "run", "an idle goal never shows the running spinner");

  const waiting = picture([goal(7, "waiting", [job("j", { waitingOn: "rack9" })])]);
  assert.equal(goalWord(7, waiting).label, "Waiting on rack9");
  const running = picture([goal(8, "running", [job("k")])]);
  assert.equal(goalWord(8, running).label, "Running");
  assert.equal(goalWord(8, running).glyph, "run");
  const finished = picture([], { finishedGoals: [{ key: "g9" }] });
  assert.equal(goalWord(9, finished).label, "Finished");
  assert.equal(goalWord(19, null), null, "no picture yet: say nothing rather than guess");

  const all = new Set();
  for (const s of ["needs-you", "failed", "stalled", "running", "waiting", "idle"]) {
    const r = s === "running" ? [job("r")] : s === "waiting" ? [job("w", { waitingOn: "CI" })] : [];
    all.add(goalWord(1, picture([goal(1, s, r)])).label);
  }
  all.add(goalWord(9, finished).label);
  assert.deepEqual([...all].sort(), ["Failed", "Finished", "Idle", "Needs you", "Running", "Stalled", "Waiting on CI"]);
});

test("map card and task dialog take their state from the shared helper", () => {
  const root = new URL("..", import.meta.url);
  const read = (f) => readFileSync(new URL(f, root), "utf8");
  const card = read("src/ui/task-card.tsx");
  const dialog = read("src/ui/task-dialog.tsx");
  const app = read("app.tsx");
  assert.match(card, /taskChip\(task, asks, attention, now\)/);
  assert.match(dialog, /taskChip\(task, asks, attention, now\)/);
  assert.doesNotMatch(dialog, /<StateChip status=\{task\.status\} tone=\{tone\} \/>/);
  assert.doesNotMatch(dialog, /main: STATE_WORD\[task\.status\]/);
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
  const { turnState } = await import("../src/ui/attention-words.ts");
  assert.equal(turnState("idle", true), "running");
  assert.equal(turnState("idle", false), "idle");
  assert.equal(turnState("waiting", true), "running");
  assert.equal(turnState("stalled", true), "running");
  // Needs you and failed stay on top of a mid-turn conversation.
  assert.equal(turnState("needs-you", true), "needs-you");
  assert.equal(turnState("failed", true), "failed");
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
