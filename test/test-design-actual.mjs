import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { test } from "node:test";
import { buildDesign, stageTimes } from "../dist/server.js";

const INTERNAL_ID_RE = /\b(?:[ABCGNOPRTW]-\d+|thr_[a-z0-9_]+)\b/i;
const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 21, 9, 0, 0);
const DAY = 24 * 60 * MIN;

function board() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, kind TEXT, title TEXT, status TEXT, assignee TEXT, requester TEXT, created_at INTEGER, finished_at INTEGER);
    CREATE TABLE task_activity (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, at INTEGER, actor TEXT, kind TEXT, text TEXT);
    CREATE TABLE feed (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, kind TEXT, text TEXT, task_id TEXT, handle TEXT);
    CREATE TABLE role_harness (role TEXT PRIMARY KEY, harness TEXT);
    CREATE TABLE strings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE pause_reviews (id INTEGER PRIMARY KEY, kind TEXT, thread_id TEXT, task_id TEXT, action TEXT, verdict TEXT, created_at INTEGER, decided_at INTEGER, shown_at INTEGER, answered_at INTEGER, explanation TEXT);
    CREATE TABLE approvals (id INTEGER PRIMARY KEY, task_id TEXT, requester_thread_id TEXT, action TEXT, status TEXT, created_at INTEGER, decided_at INTEGER);
    CREATE TABLE approval_questions (id INTEGER PRIMARY KEY, approval_id INTEGER, thread_id TEXT, shown_at INTEGER, answered_seq INTEGER);
    CREATE TABLE goals (id INTEGER PRIMARY KEY, plan_task_id TEXT, status TEXT, title TEXT, created_at INTEGER);
    CREATE TABLE specialists (handle TEXT PRIMARY KEY, desk_thread_id TEXT);
  `);
  db.prepare("INSERT INTO role_harness VALUES ('user-facing', 'claude-opus-high')").run();
  db.prepare("INSERT INTO strings VALUES ('level:standard:pool', ?)").run(JSON.stringify(["claude-opus-high", "codex-high"]));
  db.prepare("INSERT INTO strings VALUES ('level:light', 'opencode-light')").run();
  db.prepare("INSERT INTO strings VALUES ('level:hard', 'fable-high')").run();
  db.prepare("INSERT INTO strings VALUES ('chiefThreadId', 'thr_chief')").run();
  db.prepare("INSERT INTO specialists VALUES ('writer', 'thr_writer')").run();
  db.prepare(`INSERT INTO goals VALUES (21, '${fixtureId("o", 21)}', 'open', 'workflow-metrics', ?)`).run(NOW - 3 * DAY);
  return db;
}

const act = (db, task, at, actor, kind, text) =>
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, ?, ?, ?)").run(task, at, actor, kind, text);

function input(db, extra = {}) {
  const tasks = db.prepare("SELECT * FROM tasks").all();
  const empty = { events: [], finishedJobs: 0, agentMessages: 0, relayMessages: 0, autoChurnEvents: 0 };
  return {
    now: NOW,
    windowStart: NOW - 7 * DAY,
    prevWindowStart: NOW - 14 * DAY,
    windowLabel: "7 days",
    tasks,
    cur: { ...empty, finishedJobs: tasks.length },
    prev: empty,
    openGoals: 2,
    harnessLabel: (n) => ({ "claude-opus-high": "Claude Code · Opus", "codex-high": "Codex · GPT", "opencode-light": "OpenCode · Light", "fable-high": "Claude Code · Fable" })[n] ?? n,
    ...extra,
  };
}

test("stage times follow the board's status history and split idle waits by who the job waits on", () => {
  const t0 = NOW - DAY;
  const rows = [
    { at: t0 + 5 * MIN, kind: "status", actor: "dispatcher", text: "Ready → Running: Agent started (@builder)" },
    { at: t0 + 15 * MIN, kind: "waiting", actor: "system", text: "Agent idle, waiting on pipeline · running" },
    { at: t0 + 16 * MIN, kind: "eta", actor: "system", text: "Estimate" },
    { at: t0 + 30 * MIN, kind: "waiting", actor: "system", text: "Agent idle, waiting for the user's approval" },
    { at: t0 + 45 * MIN, kind: "watch", actor: "watcher", text: "FINISHED (success)" },
    { at: t0 + 50 * MIN, kind: "waiting", actor: "system", text: "Agent stopped without a board report (1 of 3)" },
    { at: t0 + 52 * MIN, kind: "reply", actor: "system", text: "Nudge" },
    { at: t0 + 55 * MIN, kind: "waiting", actor: "system", text: "Agent idle, waiting on an answer from @rollout" },
    { at: t0 + 58 * MIN, kind: "reply", actor: "@rollout:thr_r", text: "Answer" },
    { at: t0 + 60 * MIN, kind: "status", actor: "worker:thr_x", text: "Running → Review: Reported done" },
    { at: t0 + 70 * MIN, kind: "status", actor: "reviewer:thr_r", text: "Review → Running: Sent review findings to the worker" },
    { at: t0 + 80 * MIN, kind: "status", actor: "worker:thr_x", text: "Running → Needs you: Blocked" },
    { at: t0 + 100 * MIN, kind: "status", actor: "chief", text: "Needs you → Running: The user answered" },
    { at: t0 + 110 * MIN, kind: "status", actor: "worker:thr_x", text: "Running → Review: Reported done" },
    { at: t0 + 120 * MIN, kind: "status", actor: "reviewer:thr_r", text: "Review → Done: Review approved" },
  ];
  const times = stageTimes({ created_at: t0, finished_at: t0 + 120 * MIN }, rows);
  assert.deepEqual(
    Object.fromEntries(Object.entries(times).map(([k, v]) => [k, v / MIN])),
    { queued: 5, working: 10 + 5 + 3 + 2 + 10 + 10, watch: 15, you: 15, review: 20, team: 3, blocked: 20, stopped: 2 },
  );
});

test("design vs actual: verdicts, owner handoffs, stops charged to the run that had them, waits shown to the user", () => {
  const db = board();
  const job = (id, title, assignee, requester, start, end) => {
    db.prepare("INSERT INTO tasks VALUES (?, 'task', ?, 'done', ?, ?, ?, ?)").run(id, title, assignee, requester, start, end);
    act(db, id, start, "coordinator:thr_lead", "created", "Created");
    act(db, id, start + MIN, "dispatcher", "status", "Ready → Running: Agent started");
  };
  const t = NOW - 2 * DAY;
  // Passes the first review; its review run fails once.
  job("first-pass", `Build the image ${fixtureId("O", 21)} asked for`, "builder", "goal:21", t, t + 60 * MIN);
  act(db, "first-pass", t + 2 * MIN, "system", "harness", "worker on claude-opus-high (claude-opus-5-5) · tier standard");
  act(db, "first-pass", t + 50 * MIN, "worker:thr_a", "status", "Running → Review: Reported done");
  act(db, "first-pass", t + 50 * MIN, "system", "harness", "reviewer on opencode-light (light-model)");
  act(db, "first-pass", t + 51 * MIN, "system", "status", "Review → Needs you: reviewer thread failed");
  act(db, "first-pass", t + 55 * MIN, "reviewer:thr_b", "review", "Approved: checked");
  act(db, "first-pass", t + 60 * MIN, "reviewer:thr_b", "status", "Review → Done: Review approved");
  // Five rounds; two silent stops on Codex (the second logged only by the step-up, after the new
  // worker's line); the owner was asked after round two.
  job("rework", "Measure the new config", "bench", "chief", t, t + 6 * 60 * MIN);
  act(db, "rework", t + 2 * MIN, "system", "harness", "worker on codex-high (gpt) · tier standard");
  act(db, "rework", t + 20 * MIN, "system", "waiting", "Agent stopped without a board report (1 of 3)");
  act(db, "rework", t + 30 * MIN, "system", "harness", "worker on claude-opus-high (claude-opus-5-5) · tier standard");
  act(db, "rework", t + 30 * MIN, "system", "level", "Stepped up standard → standard (re-drew claude-opus-high): it stopped twice without reporting.");
  for (let i = 1; i <= 2; i++) act(db, "rework", t + 60 * i * MIN, "reviewer:thr_c", "review", `Changes requested (round ${i}): fix it`);
  act(db, "rework", t + 125 * MIN, "system", "status", "Review → Needs you: Review did not converge");
  act(db, "rework", t + 240 * MIN, "reviewer:thr_c", "review", "Changes requested (round 4): still wrong");
  act(db, "rework", t + 300 * MIN, "reviewer:thr_c", "review", "Approved: Round 5");
  // Four rounds with no owner handoff.
  job("no-handoff", "Tune the cache", "ops", "@ops", t, t + 5 * 60 * MIN);
  for (let i = 1; i <= 3; i++) act(db, "no-handoff", t + 60 * i * MIN, "reviewer:thr_d", "review", `Changes requested (round ${i}): fix it`);
  act(db, "no-handoff", t + 290 * MIN, "reviewer:thr_d", "review", "Approved: Round 4");
  // The same unchanged watch state woke a job twice.
  for (const at of [t + 10 * MIN, t + 40 * MIN]) act(db, "no-handoff", at, "watcher", "watch", `OVERDUE by 0 min: build is still "running" (expected by Dec 20, ${at === t + 10 * MIN ? "1" : "2"}:00 AM PST).`);
  // Reports: the job sent @writer material; a lead also asked @writer.
  db.prepare("INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'worker of rework', 'ask', 'material', 'rework', 'writer')").run(t + 300 * MIN);
  db.prepare(`INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'coordinator of ${fixtureId("o", 21)}', 'ask', 'new report', NULL, 'writer')`).run(t + 10 * MIN);
  // Waits shown to the user: a question answered in 3 h, a longer one with no job (anonymous),
  // an approval question closed without a reply, and a cancelled pause that was never checked.
  db.prepare("INSERT INTO pause_reviews (kind, thread_id, task_id, action, verdict, created_at, decided_at, shown_at, answered_at) VALUES ('decision', 'thr_lead', 'rework', 'Which config?', 'allow', ?, ?, ?, ?)").run(t, t + MIN, t + MIN, t + 181 * MIN);
  db.prepare("INSERT INTO pause_reviews (kind, thread_id, task_id, action, verdict, created_at, decided_at, shown_at, answered_at) VALUES ('decision', 'thr_lead', NULL, 'May we report the secret thing?', 'allow', ?, ?, ?, ?)").run(t, t + MIN, t + MIN, t + 600 * MIN);
  db.prepare("INSERT INTO pause_reviews (kind, thread_id, task_id, action, verdict, created_at, decided_at) VALUES ('question', 'thr_x', 'first-pass', 'May I?', 'return', ?, ?)").run(t, t + 30_000);
  db.prepare("INSERT INTO pause_reviews (kind, thread_id, task_id, action, verdict, created_at, decided_at) VALUES ('approval', 'thr_x', 'first-pass', 'Gone', 'cancelled', ?, ?)").run(t, t + 10_000);
  db.prepare("INSERT INTO approvals (id, task_id, requester_thread_id, action, status, created_at, decided_at) VALUES (1, 'rework', 'thr_lead', 'Deploy', 'granted', ?, ?)").run(t, t + 20 * MIN);
  db.prepare("INSERT INTO approvals (id, task_id, requester_thread_id, action, status, created_at, decided_at) VALUES (2, 'rework', 'thr_lead', 'Deploy again', 'withdrawn', ?, ?)").run(t, t + 90 * MIN);
  db.prepare("INSERT INTO approval_questions (approval_id, thread_id, shown_at, answered_seq) VALUES (2, 'thr_lead', ?, NULL)").run(t + 5 * MIN);

  db.prepare("UPDATE pause_reviews SET explanation = 'Allowed' || char(10) || 'User answered: private reply' WHERE answered_at IS NOT NULL").run();

  const events = [
    { at: t + 3 * MIN, from: "leads", to: "desks", fromEntity: "goal:21", isRelay: true, isAutoChurn: false, actorLabel: "Efficiency lead", targetLabel: "@writer", taskId: null, taskTitle: null },
    { at: t + 4 * MIN, from: "workers", to: "leads", fromEntity: "task:rework", isRelay: false, isAutoChurn: false, actorLabel: "Job", targetLabel: "Lead", taskId: "rework", taskTitle: "Measure the new config" },
    { at: t + 5 * MIN, from: "desks", to: "user", fromEntity: "@bench", isRelay: false, isAutoChurn: false, actorLabel: "@bench", targetLabel: "You", taskId: "rework", taskTitle: "Measure the new config" },
    { at: t + 6 * MIN, from: "user", to: "leads", fromEntity: "user", isRelay: false, isAutoChurn: false, actorLabel: "You", targetLabel: "Lead", taskId: null, taskTitle: null },
    { at: t + 7 * MIN, from: "leads", to: "user", fromEntity: "goal:21", isRelay: false, isAutoChurn: false, actorLabel: "Lead", targetLabel: "You", taskId: null, taskTitle: null },
  ];
  const d = buildDesign(db, input(db, { cur: { events, finishedJobs: 3, agentMessages: 5, relayMessages: 1, autoChurnEvents: 2 } }));

  // Reviews: actual verdicts, not rounds.
  assert.equal(d.reviews.reviewedJobs, 3);
  assert.equal(d.reviews.sentBack, 2);
  assert.deepEqual(d.reviews.rounds, { passed: 1, sentBackOnce: 0, two: 0, three: 0, more: 2 });
  assert.match(d.reviews.takeaway, /^1 of 3 jobs passed in one round \(33\.3%\)/);
  assert.equal(d.reviews.members.find((m) => m.member === "@bench").example.taskId, "rework");
  const check = Object.fromEntries(d.checks.map((c) => [c.id, c]));
  assert.match(check["three-rounds"].actual, /^1 of 2 went past 2 rounds without the owner deciding/);
  assert.equal(check["three-rounds"].example.taskId, "no-handoff", "the job whose owner was asked is not flagged");

  // Silent stops: both on Codex, though the step-up logged the Claude replacement first; the
  // reviewer failure is charged to the reviewer's harness.
  const codex = d.stops.harnesses.find((h) => h.label === "Codex · GPT");
  assert.deepEqual({ runs: codex.runs, stops: codex.stops, failures: codex.failures }, { runs: 1, stops: 2, failures: 0 });
  const light = d.stops.harnesses.find((h) => h.label === "OpenCode · Light");
  assert.deepEqual({ runs: light.runs, reviews: light.reviews, failures: light.failures }, { runs: 0, reviews: 1, failures: 1 });
  assert.equal(d.stops.stops, 2);
  assert.equal(d.stops.tiers[0].tier, "User-facing model");
  assert.match(d.stops.tiers[0].who, /never write to you/);

  // Waits on the user: shown questions only, sorted by how long they waited.
  assert.equal(d.decisions.pauses, 3, "the cancelled pause was never checked");
  assert.equal(d.decisions.pausesReturned, 1);
  assert.equal(d.decisions.questionsToYou, 3);
  assert.equal(d.decisions.answered, 2);
  assert.equal(d.decisions.closedUnanswered, 1);
  assert.equal(d.decisions.approvalsRequested, 2);
  assert.equal(d.decisions.approvalsSettledByTeam, 1);
  assert.equal(d.decisions.approvalsWithdrawn, 1);
  assert.equal(d.decisions.medianAnswerMs, (180 * MIN + 599 * MIN) / 2);
  assert.deepEqual([d.decisions.longest.taskId, d.decisions.longest.threadId], [null, "thr_lead"], "longest wait first, linked to its chat");
  assert.match(d.decisions.longest.label, /^A question in a lead's or the Chief's chat$/);
  assert.doesNotMatch(JSON.stringify(d), /secret thing/);

  // Request to result.
  assert.equal(d.handoffs.goalsOpened, 1);
  assert.deepEqual(d.handoffs.jobsCreated, [{ who: "Goal leads", count: 3 }]);
  assert.deepEqual(d.handoffs.resultsTo.map((r) => r.who).sort(), ["Chief", "Goal leads", "Member desks"]);
  assert.deepEqual(d.handoffs.writer, { jobsSent: 1, noticesAfterReview: 1, otherSenders: 1 });
  assert.deepEqual(d.handoffs.updatesToYou, { chief: 0, leads: 1 });
  assert.deepEqual(d.handoffs.requests, { chief: 0, leads: 1 });

  // Repeated wake-ups are measured; volume is only described.
  assert.match(check["repeat-wakes"].actual, /^1 of 2 watch wake-ups repeated an unchanged state/);
  assert.equal(check["repeat-wakes"].example.taskId, "no-handoff");
  assert.equal(check.notices.status, "info");

  assert.equal(check.voice.status, "bad", "a specialist writing to the user breaks the design");
  assert.equal(check.voice.example.taskId, "rework");
  assert.equal(check.forwarded.status, "bad");
  for (const c of d.checks) if (c.status === "warn" || c.status === "bad") assert.ok(c.example && (c.example.taskId || c.example.threadId || c.id === "forwarded"), `${c.id} links an example`);

  const stage = Object.fromEntries(d.time.stages.map((s) => [s.key, s]));
  assert.equal(stage.stopped.jobs, 2, "a silent stop and a failed review run");
  assert.ok(Math.abs(d.time.stages.reduce((n, s) => n + s.sharePct, 0) - 100) < 1);

  const words = JSON.stringify({ s: d.summary, h: d.handoffs.takeaway, t: [d.routes.takeaway, d.time.takeaway, d.reviews.takeaway, d.stops.takeaway, d.decisions.takeaway], c: d.checks.map((c) => [c.rule, c.actual, c.example?.label]) });
  assert.doesNotMatch(words, INTERNAL_ID_RE);
  assert.doesNotMatch(d.summary.timeSink, /^Biggest time sink/, "the row label already says it");
});

test("a forwarded message without a job links to its sender's thread", () => {
  const db = board();
  db.prepare(`INSERT INTO tasks VALUES ('${fixtureId("o", 21)}', 'goal', 'bbot efficiency', 'running', NULL, NULL, ?, NULL)`).run(NOW - DAY);
  const mk = (fromEntity, from) => ({ at: NOW - MIN, from, to: "desks", fromEntity, isRelay: true, isAutoChurn: false, actorLabel: "x", targetLabel: "@writer", taskId: null, taskTitle: null });
  for (const [entity, role, want] of [["goal:21", "leads", { taskId: fixtureId("o", 21), threadId: null }], ["chief", "chief", { taskId: null, threadId: "thr_chief" }], ["@writer", "desks", { taskId: null, threadId: "thr_writer" }]]) {
    const d = buildDesign(db, input(db, { cur: { events: [mk(entity, role)], finishedJobs: 0, agentMessages: 1, relayMessages: 1, autoChurnEvents: 0 } }));
    const ex = d.checks.find((c) => c.id === "forwarded").example;
    assert.deepEqual({ taskId: ex.taskId, threadId: ex.threadId }, want, entity);
  }
});


test("a later post closing a question does not count as an answer or a longest wait", () => {
  const db = board();
  const add = db.prepare("INSERT INTO pause_reviews (thread_id, shown_at, answered_at, explanation) VALUES (?, ?, ?, ?)");
  for (const thread of ["thr_a", "thr_b"]) add.run(thread, NOW - DAY, NOW - MIN, null);
  add.run("thr_c", NOW - 5 * MIN, NOW - MIN, "User answered: private reply");
  db.prepare("INSERT INTO approvals (id, status, created_at, decided_at) VALUES (1, 'denied', ?, ?)").run(NOW - DAY, NOW - MIN);
  db.prepare("INSERT INTO approval_questions (approval_id, thread_id, shown_at, answered_seq) VALUES (1, 'thr_d', ?, 10)").run(NOW - 3 * MIN);
  const d = buildDesign(db, input(db));
  assert.equal(d.decisions.closedByPost, 2);
  assert.equal(d.decisions.closedUnanswered, 0);
  assert.equal(d.decisions.answered, 2);
  assert.equal(d.decisions.medianAnswerMs, 3 * MIN);
  assert.equal(d.decisions.longest.threadId, "thr_c");
  assert.match(d.checks.find(c => c.id === "you").actual, /2 recorded answers .*3 min.*2 closed by a later message/);
  assert.doesNotMatch(JSON.stringify(d), /private reply/);
});

test("a single negative verdict has its own segment and links to the job", () => {
  const db = board();
  db.prepare("INSERT INTO tasks VALUES ('sent-back', 'task', 'Fix', 'done', 'builder', 'chief', ?, ?)").run(NOW - DAY, NOW - MIN);
  act(db, "sent-back", NOW - 2 * MIN, "reviewer:thr_x", "review", "Changes requested: incorrect");
  const d = buildDesign(db, input(db));
  assert.deepEqual(d.reviews.rounds, { passed: 0, sentBackOnce: 1, two: 0, three: 0, more: 0 });
  assert.equal(d.reviews.firstPassPct, 0);
  assert.equal(d.reviews.members[0].example.taskId, "sent-back");
  assert.equal(d.checks.find(c => c.id === "first-pass").example.taskId, "sent-back");
});

test("job runs alone set silent stop rates and ranking, even with many reviews and reviewer errors", () => {
  const db = board();
  const t = NOW - DAY;
  for (let i = 0; i < 10; i++) {
    act(db, "a", t + i, "system", "harness", "worker on codex-high");
    act(db, "b", t + i, "system", "harness", "worker on claude-opus-high");
  }
  for (let i = 0; i < 100; i++) act(db, "a", t + i, "system", "harness", "reviewer on codex-high");
  for (const id of ["a", "a", "b"]) act(db, id, t + MIN, "system", "waiting", "Agent stopped without reporting");
  act(db, "a", t + 2 * MIN, "system", "status", "Review → Needs you: reviewer thread failed");
  act(db, "c", t + MIN, "system", "harness", "reviewer on opencode-light");
  act(db, "c", t + 2 * MIN, "system", "status", "Review → Needs you: reviewer thread failed");
  const d = buildDesign(db, input(db));
  assert.deepEqual(d.stops.harnesses.map(h => [h.per10, h.status]), [[2, "bad"], [1, "bad"], [null, "warn"]]);
  assert.match(d.stops.takeaway, /Codex · GPT had the highest rate at 2 per 10 job runs/);
  assert.match(d.checks.find(c => c.id === "stops").actual, /1.5 per 10 job runs/);
});

test("reopening a finished job starts a fresh review cycle for the two-round rule", () => {
  const db = board();
  const t = NOW - DAY;
  db.prepare("INSERT INTO tasks VALUES ('reopened-job', 'task', 'Draft article', 'done', 'writer', 'chief', ?, ?)").run(t, t + 180 * MIN);
  // Cycle 1: 2 rounds, approved on round 2 -> Done.
  act(db, "reopened-job", t + 20 * MIN, "reviewer:thr_r1", "review", "Changes requested (round 1): fix layout");
  act(db, "reopened-job", t + 40 * MIN, "reviewer:thr_r2", "review", "Approved: all fixed");
  act(db, "reopened-job", t + 41 * MIN, "reviewer:thr_r2", "status", "Review → Done: Review approved");
  // Reopened for a follow-up edit: 2 rounds, approved on round 2 -> Done.
  act(db, "reopened-job", t + 90 * MIN, "coordinator:thr_lead", "status", "Done → Ready: Reopened for follow-up");
  act(db, "reopened-job", t + 120 * MIN, "reviewer:thr_r4", "review", "Changes requested (round 1): tweak caption");
  act(db, "reopened-job", t + 150 * MIN, "reviewer:thr_r5", "review", "Approved: looks good");
  act(db, "reopened-job", t + 151 * MIN, "reviewer:thr_r5", "status", "Review → Done: Review approved");
  const d = buildDesign(db, input(db));
  const check = Object.fromEntries(d.checks.map((c) => [c.id, c]));
  assert.equal(check["three-rounds"].status, "ok", "separate review cycles across a reopen do not trip the two-round rule");
  assert.equal(d.reviews.rounds.two, 1, "max rounds across cycles is 2, not 4");
  assert.equal(d.reviews.rounds.three, 0);
  assert.equal(d.reviews.rounds.more, 0);
});

test("review-after-done rounds without owner handoff stay in the same cycle and trip the two-round rule", () => {
  const db = board();
  const t = NOW - DAY;
  db.prepare("INSERT INTO tasks VALUES ('after-done-job', 'task', 'Check renderer', 'done', 'bench', 'chief', ?, ?)").run(t, t + 180 * MIN);
  // Review-after-done sequence: Running → Done, failed review after Done, Done → Ready (x3), then approved.
  act(db, "after-done-job", t + 10 * MIN, "worker:thr_w", "status", "Running → Done: Reported done");
  act(db, "after-done-job", t + 20 * MIN, "reviewer:thr_r1", "review", "Review after Done found problems (round 1): missing check");
  act(db, "after-done-job", t + 21 * MIN, "reviewer:thr_r1", "status", "Done → Ready: Sent review findings to the worker");
  act(db, "after-done-job", t + 50 * MIN, "worker:thr_w", "status", "Running → Done: Reported done");
  act(db, "after-done-job", t + 60 * MIN, "reviewer:thr_r2", "review", "Review after Done found problems (round 2): still broken");
  act(db, "after-done-job", t + 61 * MIN, "reviewer:thr_r2", "status", "Done → Ready: Sent review findings to the worker");
  act(db, "after-done-job", t + 90 * MIN, "worker:thr_w", "status", "Running → Done: Reported done");
  act(db, "after-done-job", t + 100 * MIN, "reviewer:thr_r3", "review", "Review after Done found problems (round 3): wrong link");
  act(db, "after-done-job", t + 101 * MIN, "reviewer:thr_r3", "status", "Done → Ready: Sent review findings to the worker");
  act(db, "after-done-job", t + 130 * MIN, "worker:thr_w", "status", "Running → Done: Reported done");
  act(db, "after-done-job", t + 140 * MIN, "reviewer:thr_r4", "review", "Review after Done approved: verified");
  const d = buildDesign(db, input(db));
  const check = Object.fromEntries(d.checks.map((c) => [c.id, c]));
  assert.equal(check["three-rounds"].status, "bad", "4 after-done rounds without owner handoff must still trip the two-round rule");
  assert.equal(d.reviews.rounds.more, 1, "counts all 4 rounds in one cycle");
});

test("older jobs that stepped up after two rejections stay green and are not worded as owner decisions", () => {
  const db = board();
  const t = NOW - DAY;
  db.prepare("INSERT INTO tasks VALUES ('prior-stepup', 'task', 'Older job', 'done', 'ops', 'chief', ?, ?)").run(t, t + 180 * MIN);
  act(db, "prior-stepup", t + 20 * MIN, "reviewer:thr_r1", "review", "Changes requested (round 1): fix it");
  act(db, "prior-stepup", t + 40 * MIN, "reviewer:thr_r2", "review", "Changes requested (round 2): still broken");
  act(db, "prior-stepup", t + 40 * MIN + 300, "system", "level", "Stepped up standard → standard (re-drew codex-high): its review requested changes 2 times.");
  act(db, "prior-stepup", t + 90 * MIN, "reviewer:thr_r3", "review", "Approved: fixed");
  const d = buildDesign(db, input(db));
  const c = d.checks.find((x) => x.id === "three-rounds");
  assert.equal(c.status, "ok");
  assert.doesNotMatch(c.actual, /owner decided|without the owner deciding/i);
  assert.match(c.actual, /1 earlier stepped up/);
});

test("an automation without a job links the chat where its prompt arrived", () => {
  const db = board();
  db.prepare("INSERT INTO specialists VALUES ('critic', 'thr_current')").run();
  const ev = { at: NOW - MIN, from: "automations", fromEntity: "automations", to: "critic", toEntity: "@critic",
    isRelay: false, isAutoChurn: false, actorLabel: "Automation", targetLabel: "@critic", taskId: null, taskTitle: null };
  for (const promptThreadId of ["thr_original", undefined]) {
    const d = buildDesign(db, input(db, { cur: { events: [{...ev, promptThreadId}], finishedJobs: 0, agentMessages: 1, relayMessages: 0, autoChurnEvents: 0 } }));
    const item = d.routes.items.find(r => r.from === "automations" && r.to === "critic");
    assert.equal(item.status, "bad");
    assert.equal(item.example.threadId, promptThreadId ?? "thr_current");
  }
});

test("both flow views load on demand without polling or reacting to every board event", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["design-view", "flow-view"]) {
    const view = await readFile(new URL(`../src/ui/${file}.tsx`, import.meta.url), "utf8");
    assert.match(view, /rpc\.call\("flow_map", \{ windowHours \}\), \[windowHours, names\], \{\s*cacheKey: `flow_map:\$\{windowHours\}`,\s*realtime: false,/);
    assert.doesNotMatch(view, /pollMs|setInterval/);
  }
});
