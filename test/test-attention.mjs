import { createRequire } from "node:module";
import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";
import { createVersionCheck, schedulePictureRefresh, shortReason, clockPT, clockSpan, finishPT, nextFinishWords, activeWaitPhrase, runningPhrase, goalDetail, jobFinish, nextExpiry, pictureTimes, scheduleExpiry, subscribePeriodicRefresh } from "../src/ui/attention-words.ts";
import { plainWait } from "../src/ui/plain.ts";

const pt = (time, day = "15") => Date.parse(`2026-12-${day}T${time}:00-08:00`);
const min = 60_000;
const ID = /\b(?:[ABCGNOPT]-\d+|o-\d+|thr_[a-z0-9_]+)\b/;

function stateLine(id, a) {
  const key = `g${id}`;
  const state = id === null ? a.chief.state : a.goals.find((x) => x.key === key)?.state;
  if (state === "failed" || state === "stalled") return "stuck";
  if (state === "needs-you") return "needs you";
  return state ?? (a.finishedGoals.some((x) => x.key === key) ? "finished" : null);
}
const chiefLine = (a) => stateLine(null, a);

test("times are California clock times, with the weekday off today", () => {
  const now = pt("14:00");
  assert.equal(clockPT(pt("18:10"), now), "6:10 PM");
  assert.equal(clockPT(pt("09:00", "16"), now), "Wed 9:00 AM");
  assert.equal(clockPT(pt("09:00", "28"), now), "Dec 28, 9:00 AM");
});

const goal = (over = {}) => ({
  key: "g1", leadTitle: "app-v2.1", state: "idle",
  running: [], nextUpdateAt: null, updateLateMs: 0,
  hold: null, askCount: 0, ...over,
});
const job = (over = {}) => ({ taskId: "soak-1", text: "Soak the candidate", startedAt: pt("13:00"), expectedAt: null, overdue: false, waitingOn: null, ...over });
const picture = (goals, over = {}) => ({
  now: pt("14:00"), chief: { state: "idle", running: [] },
  goals, finishedGoals: [], asks: [], stuck: [], runningCount: goals.reduce((n, g) => n + g.running.length, 0), ...over,
});

test("pause details preserve dates and the user's words with one attribution", () => {
  const quote = "Pause the demo until the next build.";
  for (const [hold, expected] of [
    ["user, Jan 19: " + quote, "Paused by you on Jan 19: " + quote],
    ["User, 2026-12-19: " + quote, "Paused by you on 2026-12-19: " + quote],
    ["user, January 19, 2026: " + quote, "Paused by you on January 19, 2026: " + quote],
    // Trailing source: the date moves forward, an approximate time is dropped, an exact one kept.
    [quote + " (user, Jan 17, 3:0x PM)", "Paused by you on Jan 17: " + quote],
    [quote + " (user, Jan 17, ~3 PM)", "Paused by you on Jan 17: " + quote],
    [quote + " (user, Jan 17)", "Paused by you on Jan 17: " + quote],
    [quote + " (user, Jan 17, 3:02 PM)", "Paused by you on Jan 17 at 3:02 PM: " + quote],
    [quote + " (user, Jan 17, 3:02 PM PT)", "Paused by you on Jan 17 at 3:02 PM: " + quote],
    ["hold (user said so) for now", "Paused by you: hold (user said so) for now"],
    ["user, wait 10: check again", "Paused by you: user, wait 10: check again"],
    ["user, please wait: check later", "Paused by you: user, please wait: check later"],
    [quote, "Paused by you: " + quote],
  ]) {
    const held = goal({ hold });
    assert.equal(goalDetail(held, picture([held]), pt("14:00")).split("\n").at(-1), expected);
    assert.equal(held.hold, hold);
  }
});

test("goal details and jobFinish words", () => {
  const now = pt("14:00");
  const running = goal({ state: "running", running: [job({ expectedAt: pt("18:10") })] });
  assert.equal(goalDetail(running, picture([running]), now), "Soak the candidate — ~6:10 PM");
  const unknown = goal({ state: "running", running: [job(), job({ taskId: "b" })] });
  assert.equal(goalDetail(unknown, picture([unknown]), now), "  • Soak the candidate\n  • Soak the candidate");
  const late = goal({ state: "stalled", updateLateMs: 8 * 60 * min });
  assert.match(goalDetail(late, picture([late]), now), /Update 8 h late/);
  const held = goal({ state: "idle", hold: "pause until the next build" });
  assert.match(goalDetail(held, picture([]), now), /Paused by you: pause until the next build/);
  assert.equal(jobFinish(job(), now), "", "no estimate: nothing");
  assert.equal(jobFinish(job({ overdue: true }), now), "stalled");
  const stalled = goal({ state: "stalled", running: [job({ overdue: true })] });
  const stalledPic = picture([stalled], { stuck: [{ key: "g1-soak-1", kind: "past-usual", text: "app-v2.1: Soak has run 5 h, longer than any similar job, with no recent activity", taskId: "soak-1", goalKey: "g1" }] });
  assert.match(goalDetail(stalled, stalledPic, now), /longer than any similar job/);
  const failedGoal = goal({ state: "failed" });
  const failedPic = picture([failedGoal], { stuck: [{ key: "g1-err-soak-1", kind: "errored", text: "app-v2.1: Soak stopped with an error", taskId: "soak-1", goalKey: "g1" }] });
  assert.match(goalDetail(failedGoal, failedPic, now), /stopped with an error/);
  assert.equal(jobFinish(job({ expectedAt: pt("15:00") }), now), "~3:00 PM");
});

test("waiting phrases and details describe lead wait, blockers and past estimates", () => {
  const now = pt("17:40", "22");
  const outage = goal({ state: "waiting", leadWaitReason: "Platform outage" });
  assert.match(goalDetail(outage, picture([outage], { now }), now), /Paused by the lead: Platform outage/);
  const long = "The vendor sandbox rejects new test accounts for both demo regions; no restore date yet from the vendor.";
  const vendor = goal({ state: "waiting", leadWaitReason: long });
  assert.ok(goalDetail(vendor, picture([vendor], { now }), now).includes(long));
  assert.equal(shortReason("a".repeat(80), 20), `${"a".repeat(19)}…`, "one long word is cut, never empty");
  const blocked = job({ taskId: "launch", title: "Launch on public App", waitingOn: "a temporary blocker", blocker: "Needs a cluster choice" });
  const launch = goal({ state: "waiting", running: [blocked] });
  assert.match(goalDetail(launch, picture([launch], { now }), now), /Launch on public App — blocked: Needs a cluster choice/);
  assert.equal(jobFinish(blocked, now), "blocked: Needs a cluster choice");
  const site = job({ taskId: "redeploy", title: "Redeploy staging", waitingOn: "rack9" });
  const both = goal({ state: "waiting", running: [blocked, site] });
  assert.match(goalDetail(both, picture([both], { now }), now), /• Launch on public App — blocked: Needs a cluster choice\n {2}• Redeploy staging — waiting on rack9/);
  const twinA = job({ taskId: "launch-a", title: "Launch test", waitingOn: "a temporary blocker", blocker: "Cluster offline" });
  const twinB = job({ taskId: "launch-b", title: "Launch test", waitingOn: "a temporary blocker", blocker: "Pending review" });
  assert.equal(activeWaitPhrase([twinA, twinB]), "2 jobs waiting");
  assert.equal(activeWaitPhrase([job({ taskId: "x", waitingOn: "rack9" }), job({ taskId: "y", waitingOn: "rack9" })]), "waiting on rack9");
  const waitJob = job({ taskId: "staging-deploy-job", expectedAt: null, waitingOn: "rack9" });
  assert.equal(jobFinish(waitJob, pt("22:27", "19")), "waiting on rack9");
  assert.equal(jobFinish(job({ expectedAt: pt("22:00", "19") }), pt("22:27", "19")), "");
  const mixed = goal({ state: "running", running: [job({ expectedAt: pt("22:40", "19") }), waitJob] });
  const mixedDetail = goalDetail(mixed, picture([mixed], { now: pt("22:27", "19") }), pt("22:27", "19"));
  assert.doesNotMatch(mixedDetail, /tasks running|Running:/);
  assert.match(mixedDetail, /waiting on rack9/);
});

test("plain wait labels: the watch label in plain words, without raw watcher state", () => {
  assert.equal(plainWait("staging-return-poll · staging=ABSENT | demo_gpu={'k8s-cluster-01': ['MAINTENANCE']} | bot=0"), "staging");
  assert.equal(plainWait("acme/service!42 · running"), "acme/service!42");
  assert.equal(plainWait("Slurm 123456 on cluster-a · RUNNING (+1)"), "Slurm 123456 on cluster-a and 1 more");
  assert.equal(plainWait("an answer from @research"), "an answer from @research");
  assert.equal(plainWait("staging-deploy-watch"), "staging deploy");
  assert.equal(plainWait(null), null);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bb-attention-"));
  const threads = new Map();
  const events = [];
  const sent = [];
  let now = pt("14:00");
  t.mock.method(Date, "now", () => now);
  const host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async ({ title }) => {
          const thread = makeThreadResponse({ id: `thr_${threads.size}`, status: "idle", title });
          threads.set(thread.id, thread);
          return thread;
        },
        update: async () => {},
        send: async (req) => { sent.push(req); },
        archive: async () => {},
        stop: async () => {},
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: {
          list: async ({ threadId, types, order, limit, beforeSeq, afterSeq }) => {
            let list = events.filter((e) => e.threadId === threadId && (!types || types.includes(e.type)));
            if (beforeSeq !== undefined) list = list.filter((e) => e.seq < Number(beforeSeq));
            if (afterSeq !== undefined) list = list.filter((e) => e.seq > Number(afterSeq));
            list = [...list].sort((a, b) => (order === "desc" ? b.seq - a.seq : a.seq - b.seq));
            if (limit !== undefined) list = list.slice(0, Number(limit));
            return list;
          },
        },
        promptHistory: async () => [],
        interactions: { list: async () => [] },
        queuedMessages: { list: async () => [] },
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);
  const db = () => host.bb.storage.database();
  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId: "proj_test" });
  const ok = async (args, threadId) => {
    const r = await run(args, threadId);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  let seq = 5000;
  const task = (o) => {
    seq++;
    const id = o.id ?? `job-${seq}`;
    db().prepare(`INSERT INTO tasks (id, seq, kind, title, brief, status, priority, review_mode, position, created_at, updated_at,
        goal_id, assignee, started_at, finished_at, user_intro)
      VALUES (?, ?, 'task', ?, '', ?, 'normal', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, seq, o.title, o.status, o.review ?? "agent", seq, o.at ?? now, o.at ?? now, o.goal ?? null, o.assignee ?? null,
        o.started ?? null, o.finished ?? null, o.intro ?? null);
    if (o.status === "running" && o.agent !== null) agent(id, o.agent);
    return id;
  };
  /** Give a job its agent's conversation, or change its status. A running job really runs only while this is active. */
  const agent = (id, status = "active", role = "thread_id") => {
    const thread = `${role === "thread_id" ? "agent" : "reviewer"}-${id}`;
    threads.set(thread, makeThreadResponse({ id: thread, status }));
    db().prepare(`UPDATE tasks SET ${role} = ? WHERE id = ?`).run(thread, id);
    return thread;
  };
  const reviewer = (id, status = "active") => agent(id, status, "reviewer_thread_id");
  const addGoal = async (name) => {
    const out = await ok(["goal", "add", `${name} goal text`, "--title", name]);
    return { id: Number(out.match(/O-(\d+)/)[1]), lead: out.match(/@thread:(\S+)/)[1] };
  };
  const attention = () => host.harness.behavior.callRpc("attention", null);
  const tick = async () => {
    const service = host.harness.behavior.runService("pause-reviews");
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done?.catch?.(() => {});
  };
  return { host, db, task, agent, reviewer, addGoal, attention, events, threads, ok, sent, tick, set: (ms) => { now = ms; }, get now() { return now; } };
}

test("attention: finish times only from similar jobs, each question once with where to answer, stuck signals", async (t) => {
  const f = await fixture(t);
  const app = await f.addGoal("app-staging");
  const svc = await f.addGoal("svc-internal");
  // Three similar finished soaks of 60 minutes give a computed finish; a lone kind gives none.
  for (const d of [1, 2, 3]) f.task({ title: `Soak run ${d}`, status: "done", assignee: "bench", started: pt("08:00", "1" + d), finished: pt("09:00", "1" + d) });
  const soak = f.task({ title: "Soak the candidate", intro: `Soak the candidate for an hour (${fixtureId("T", 3)})`, status: "running", assignee: "bench", goal: app.id, started: pt("13:30") });
  f.task({ title: "Draft the launch note", status: "running", assignee: "nobody", goal: svc.id, started: pt("13:00") });
  // The svc lead's last update was at 9 AM: with a running job, its update is late.
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("09:00"), pt("09:00"), svc.id);
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:50"), pt("13:50"), app.id);
  // A pending approval already put to the user in the app lead's conversation.
  const aid = Number(f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('lead', ?, NULL, 'Deploy to prod', 'scope', 'pending', ?)`).run(app.lead, pt("13:40")).lastInsertRowid);
  f.db().prepare(`INSERT INTO approval_questions (approval_id, thread_id, action, question, registered_at, registered_after_seq, shown_seq, shown_at)
    VALUES (?, ?, 'Deploy to prod', 'May we deploy the candidate to production now?', ?, 1, 10, ?)`).run(aid, app.lead, pt("13:40"), pt("13:41"));
  // A reviewed question shown in the Chief's conversation.
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'chief', ?, 'Should ${fixtureId("O", 9)} wait for the new chart (${fixtureId("A", 4)})?', 'why', ?, 'allow', ?)`).run(app.lead, soak, pt("13:00"), pt("13:05"));

  let a = await f.attention();
  const g = (goal) => a.goals.find((x) => x.key === `g${goal.id}`);
  assert.deepEqual([g(app).running[0].expectedAt, g(app).running[0].waitingOn], [null, "a decision"], "a question about the soak is open: no time");
  assert.equal(g(app).running[0].text, "Soak the candidate for an hour");
  assert.equal(g(svc).running[0].expectedAt, null, "fewer than 3 similar jobs: no estimate");
  assert.equal(g(app).state, "needs-you");
  assert.equal(g(svc).state, "stalled");
  assert.equal(g(svc).updateLateMs, pt("14:00") - pt("11:00"));
  assert.equal(g(app).nextUpdateAt, null, "questions wait on the user in the lead's conversation: no update is due");
  assert.deepEqual(a.asks.map((x) => [x.kind, x.place]), [["decision", "app-staging"], ["approval", "app-staging"]]);
  assert.deepEqual(a.asks.map(q => q.taskId), [soak, null]);
  assert.equal(a.asks[1].text, "May we deploy the candidate to production now?");
  for (const s of [...a.asks.map((x) => x.text), ...a.stuck.map((x) => x.text), ...a.goals.flatMap((x) => x.running.map((j) => j.text))])
    assert.doesNotMatch(s, ID, `no internal ids: ${s}`);
  assert.equal(stateLine(svc.id, a), "stuck");
  assert.equal(stateLine(app.id, a), "needs you");

  // The user answers and the lead records it: the shown question no longer waits.
  await f.ok(["pause", "answered", "--quote", "yes, wait for the new chart"], app.lead);
  f.set(pt("14:02"));
  a = await f.attention();
  assert.deepEqual(a.asks.map((x) => x.kind), ["approval"]);
  assert.equal(g(app).running[0].expectedAt, pt("14:30"), "answered: the median of the three similar soaks returns");

  // Longer than any similar soak, but its agent is actively working: busy, not stuck.
  f.set(pt("15:40"));
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_soak', user_intro = 'Soak the candidate for an hour.' WHERE id = ?").run(soak);
  f.threads.set("thr_soak", makeThreadResponse({ id: "thr_soak", status: "active" }));
  a = await f.attention();
  assert.equal(g(app).running[0].expectedAt, null);
  assert.equal(g(app).running[0].overdue, false);
  assert.deepEqual(a.stuck.map((x) => x.kind), ["update-late"], "active long job is not stuck");
  // Idle with recent activity (< 1h): still not stuck.
  f.threads.set("thr_soak", { ...makeThreadResponse({ id: "thr_soak", status: "idle" }), updatedAt: pt("15:10") });
  f.set(pt("15:41"));
  a = await f.attention();
  assert.deepEqual([g(app).running, a.idleTaskIds], [[], [soak]], "nothing works on it: idle, not stuck");
  assert.deepEqual(a.stuck.map((x) => x.kind), ["update-late"]);
  // Idle with no activity for over an hour: now it is stuck (and trailing period is trimmed before 'has run'). An errored lead shows too.
  f.threads.set("thr_soak", { ...makeThreadResponse({ id: "thr_soak", status: "idle" }), updatedAt: pt("14:00") });
  f.set(pt("15:42"));
  f.threads.set(svc.lead, { ...f.threads.get(svc.lead), status: "error" });
  f.db().prepare("UPDATE goals SET last_update_at = ? WHERE id = ?").run(pt("15:30"), svc.id);
  a = await f.attention();
  assert.equal(g(app).running[0].overdue, true);
  const pastUsual = a.stuck.find((s) => s.kind === "past-usual" && s.taskId === soak);
  assert.ok(pastUsual && /Soak the candidate for an hour has run/.test(pastUsual.text), "trailing punctuation trimmed before 'has run'");
  assert.ok(!/\. has run/.test(pastUsual.text));
  assert.equal(g(svc).state, "failed");
  assert.equal(stateLine(svc.id, a), "stuck");
  assert.ok(a.stuck.some((s) => s.kind === "errored" && s.goalKey === `g${svc.id}`));
});

test("review-fix and on-time watched jobs past median are never marked overdue or stuck", async (t) => {
  const f = await fixture(t);
  const ui = await f.addGoal("plugin-update");
  const app = await f.addGoal("app-staging");
  // Three similar 10-min plugin jobs establish a 10-min median.
  for (const d of [1, 2, 3])
    f.task({ title: `Plugin fix ${d}`, status: "done", assignee: "ops", started: pt("08:00", "1" + d), finished: pt("08:10", "1" + d) });
  // A review-fix job running 2 hours (past median), even if its worker thread has been idle > 1h:
  // eta.ts returns expectedAt=null without checking longer samples, so it must NEVER claim "longer than any similar job" or stuck.
  const reviewFix = f.task({
    title: "Plugin update",
    status: "running",
    assignee: "ops",
    goal: ui.id,
    started: pt("12:00"),
    at: pt("12:00"),
  });
  f.db().prepare("UPDATE tasks SET review_rounds = 2, thread_id = 'thr_rev' WHERE id = ?").run(reviewFix);
  f.threads.set("thr_rev", { ...makeThreadResponse({ id: "thr_rev", status: "idle" }), updatedAt: pt("12:05") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:50"), pt("13:50"), ui.id);

  // A job waiting on an active, on-time watcher: running even six hours after it started.
  const watched = f.task({
    title: "Plugin watch poll",
    status: "running",
    assignee: "ops",
    goal: app.id,
    started: pt("08:00"),
    at: pt("08:00"),
  });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_watch' WHERE id = ?").run(watched);
  f.threads.set("thr_watch", { ...makeThreadResponse({ id: "thr_watch", status: "idle" }), updatedAt: pt("08:05") });
  f.db().prepare(`INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
    VALUES ('w-1', ?, 'command', 'poll', 'rack9-return-poll', 900, 'watching', 'rack9=ABSENT', ?, ?)`)
    .run(watched, pt("14:30"), pt("08:00"));
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:50"), pt("13:50"), app.id);

  let a = await f.attention();
  assert.deepEqual([stateLine(ui.id, a), a.stuck, a.idleTaskIds], ["idle", [], [reviewFix]], "its agent is at rest: idle, never stuck");
  f.threads.set("thr_rev", { ...makeThreadResponse({ id: "thr_rev", status: "active" }), updatedAt: pt("12:05") });
  f.set(f.now + 3000);
  a = await f.attention();
  const gUi = a.goals.find((x) => x.key === `g${ui.id}`);
  const gApp = a.goals.find((x) => x.key === `g${app.id}`);
  assert.equal(gUi.running[0].expectedAt, null);
  assert.equal(gUi.running[0].overdue, false);
  assert.equal(gUi.state, "running");
  assert.equal(stateLine(ui.id, a), "running", "no estimate: standardized running, never 'slower' or a job count");
  assert.equal(gApp.running[0].overdue, false);
  assert.equal(gApp.running[0].expectedAt, null, "a job waiting on its watcher gets no finish time, even from the watcher's own guess");
  assert.equal(gApp.running[0].waitingOn, null, "a planned watch stays running, even after six hours");
  assert.equal(gApp.state, "running");
  assert.equal(stateLine(app.id, a), "running");
  assert.deepEqual(a.stuck, [], "neither review-fix nor watched job is stuck");
  assert.equal(chiefLine(a), "idle", "both jobs belong to goals: Chief row is idle");
});

test("unresolved worker thread failures show as Stuck across lead and Chief until retried or resolved", async (t) => {
  const f = await fixture(t);
  const app = await f.addGoal("app-staging");
  const worker = makeThreadResponse({ id: "thr_worker_fail", status: "active", title: "Soak the candidate" });
  f.threads.set(worker.id, worker);
  const jobId = f.task({ title: "Soak the candidate", status: "running", assignee: "bench", goal: app.id, started: pt("13:30") });
  f.db().prepare("UPDATE tasks SET thread_id = ?, level = 'standard' WHERE id = ?").run(worker.id, jobId);
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:50"), pt("13:50"), app.id);

  // Worker fails: board records 'The worker thread failed: ...' and moves task to needs_you.
  f.threads.set(worker.id, { ...worker, status: "error" });
  await f.host.harness.behavior.emitThreadEvent("thread.failed", { thread: f.threads.get(worker.id), error: "provider crashed" });
  f.set(pt("14:01"));

  let a = await f.attention();
  let g = a.goals.find((x) => x.key === `g${app.id}`);
  assert.equal(g.state, "failed", "lead row shows failed after worker failure");
  assert.equal(stateLine(app.id, a), "stuck");
  assert.equal(chiefLine(a), "idle", "the goal's failure shows on its own row");
  assert.ok(a.stuck.some((s) => s.kind === "errored" && s.taskId === jobId && s.goalKey === g.key && /stopped with an error/.test(s.text)));

  // Recovery via retry (resuming the worker clears needs_you/attention and error state).
  f.threads.set(worker.id, { ...worker, status: "active" });
  await f.ok(["start", jobId], app.lead);
  f.set(pt("14:02"));
  a = await f.attention();
  g = a.goals.find((x) => x.key === `g${app.id}`);
  assert.equal(g.state, "running");
  assert.deepEqual(a.stuck, [], "Stuck clears after retry");
  assert.equal(stateLine(app.id, a), "running");
  assert.equal(chiefLine(a), "idle");

  // Second failure cleared by resolution (cancelling/closing the job).
  f.threads.set(worker.id, { ...worker, status: "error" });
  await f.host.harness.behavior.emitThreadEvent("thread.failed", { thread: f.threads.get(worker.id), error: "second crash" });
  f.set(pt("14:03"));
  a = await f.attention();
  assert.equal(a.stuck.length, 1);
  await f.ok(["move", jobId, "cancelled"], app.lead);
  f.set(pt("14:04"));
  a = await f.attention();
  g = a.goals.find((x) => x.key === `g${app.id}`);
  assert.equal(g.state, "idle");
  assert.deepEqual(a.stuck, [], "Stuck clears after resolution");
  assert.equal(stateLine(app.id, a), "idle");
  assert.equal(chiefLine(a), "idle");
});

test("finish time and pastMedian require >= 3 truly similar jobs (never member-only or kind-only fallbacks)", async (t) => {
  const f = await fixture(t);
  const g1 = await f.addGoal("member-fallback");
  const g2 = await f.addGoal("kind-fallback");
  // Member-only pool: 3 finished 10-min @ops plugin changes, 0 @ops deployments.
  for (const d of [1, 2, 3])
    f.task({ title: `Plugin fix ${d}`, status: "done", assignee: "ops", started: pt("08:00", "1" + d), finished: pt("08:10", "1" + d) });
  // Kind-only pool: 3 finished 10-min @bench benchmarks, 0 @rollout benchmarks.
  for (const d of [1, 2, 3])
    f.task({ title: `Soak run ${d}`, status: "done", assignee: "bench", started: pt("09:00", "1" + d), finished: pt("09:10", "1" + d) });

  // Running @ops deployment (member fallback) and @rollout benchmark (kind fallback), started 1 min ago.
  const dep = f.task({ title: "Deploy staging candidate", status: "running", assignee: "ops", goal: g1.id, started: pt("13:59") });
  const soak = f.task({ title: "Soak the rollout candidate", status: "running", assignee: "rollout", goal: g2.id, started: pt("13:59") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id IN (?, ?)").run(pt("13:55"), pt("13:55"), g1.id, g2.id);

  let a = await f.attention();
  let jDep = a.goals.find((x) => x.key === `g${g1.id}`).running.find((j) => j.taskId === dep);
  let jSoak = a.goals.find((x) => x.key === `g${g2.id}`).running.find((j) => j.taskId === soak);
  assert.equal(jDep.expectedAt, null, "member-only fallback must not give a finish time");
  assert.equal(jSoak.expectedAt, null, "kind-only fallback must not give a finish time");
  assert.equal(stateLine(g1.id, a), "running");
  assert.equal(stateLine(g2.id, a), "running");
  assert.equal(chiefLine(a), "idle", "goal jobs are not the Chief's");

  // Advance past the 10-min fallback median (and past 1h idle): still no pastMedian, no overdue, no stuck.
  f.set(pt("15:30"));
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id IN (?, ?)").run(pt("15:25"), pt("15:25"), g1.id, g2.id);
  a = await f.attention();
  jDep = a.goals.find((x) => x.key === `g${g1.id}`).running.find((j) => j.taskId === dep);
  jSoak = a.goals.find((x) => x.key === `g${g2.id}`).running.find((j) => j.taskId === soak);
  assert.equal(jDep.expectedAt, null);
  assert.equal(jDep.overdue, false);
  assert.equal(jSoak.expectedAt, null);
  assert.equal(jSoak.overdue, false);
  assert.deepEqual(a.stuck, []);
});

test("unanswered questions do not expire after 7 days; cleared only when answered or closed", async (t) => {
  const f = await fixture(t);
  const app = await f.addGoal("app-staging");
  const jobId = f.task({ title: "Wait on cluster decision", status: "running", assignee: "rollout", goal: app.id, started: pt("13:00") });
  const shownAt = pt("13:05");
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', ?, 'Should we switch clusters for staging?', 'why', ?, 'allow', ?)`)
    .run(app.lead, jobId, pt("13:00"), shownAt);

  // Day 6: still waiting.
  f.set(shownAt + 6 * 24 * 3600_000);
  let a = await f.attention();
  assert.equal(a.asks.length, 1, "present at day 6");
  assert.equal(a.goals[0].state, "needs-you");

  // Day 8 (past the old 7-day cutoff) and Day 30: still waiting.
  f.set(shownAt + 8 * 24 * 3600_000);
  a = await f.attention();
  assert.equal(a.asks.length, 1, "still present at day 8 with no reply");
  assert.equal(a.goals[0].state, "needs-you");

  f.set(shownAt + 30 * 24 * 3600_000);
  a = await f.attention();
  assert.equal(a.asks.length, 1, "still present at day 30 with no reply");

  // Closing the task clears it.
  f.db().prepare("UPDATE tasks SET status = 'done', finished_at = ? WHERE id = ?").run(f.now, jobId);
  f.set(f.now + 60_000);
  a = await f.attention();
  assert.equal(a.asks.length, 0, "cleared once its task is closed");
});

test("periodic and focus refresh updates deadlines and quiet spans without board events", async (t) => {
  const f = await fixture(t);
  const activeGoal = await f.addGoal("active-goal");
  const quietGoal = await f.addGoal("quiet-goal");
  f.task({ title: "Long benchmark", status: "running", assignee: "nobody", goal: activeGoal.id, started: pt("13:00") });
  // Update interval for running goals is 2h; last update at 12:01 -> due at 14:01.
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("12:01"), pt("12:01"), activeGoal.id);
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("09:00"), pt("09:00"), quietGoal.id);

  let intervalFn = null;
  let focusFn = null;
  let visFn = null;
  let hidden = false;
  const snapshots = [];
  const refetch = () => { snapshots.push(f.attention()); };
  const stop = subscribePeriodicRefresh(refetch, { pollMs: 60_000, refetchOnFocus: true }, {
    setInterval: (fn) => { intervalFn = fn; return 1; },
    clearInterval: () => { intervalFn = null; },
    addWindowListener: (_type, fn) => { focusFn = fn; },
    removeWindowListener: () => { focusFn = null; },
    addDocumentListener: (_type, fn) => { visFn = fn; },
    removeDocumentListener: () => { visFn = null; },
    isDocumentHidden: () => hidden,
  });

  // Initial fetch at 14:00 (1 min before deadline): on time; the quiet goal shows idle.
  refetch();
  let a = await snapshots.at(-1);
  assert.equal(a.goals.find((x) => x.key === `g${activeGoal.id}`).state, "running");
  assert.equal(stateLine(quietGoal.id, a), "idle");

  // Time advances to 14:02 (past deadline) with ZERO board events; periodic timer fires.
  f.set(pt("14:02"));
  assert.ok(intervalFn, "periodic timer registered");
  intervalFn();
  a = await snapshots.at(-1);
  const gActive = a.goals.find((x) => x.key === `g${activeGoal.id}`);
  assert.equal(gActive.state, "stalled", "deadline crossing picked up by periodic refresh");
  assert.equal(gActive.updateLateMs, 1 * min);
  assert.equal(stateLine(activeGoal.id, a), "stuck");

  // Time advances 2h to 16:02; window focus refetches; the row stays stuck, idle goal stays idle.
  f.set(pt("16:02"));
  focusFn();
  a = await snapshots.at(-1);
  assert.equal(stateLine(activeGoal.id, a), "stuck");
  assert.equal(stateLine(quietGoal.id, a), "idle");

  // Visibilitychange while hidden does not refetch; becoming visible does.
  const countBefore = snapshots.length;
  hidden = true;
  visFn();
  assert.equal(snapshots.length, countBefore);
  hidden = false;
  visFn();
  assert.equal(snapshots.length, countBefore + 1);
  await snapshots.at(-1);
  stop();
  assert.equal(intervalFn, null);
});

test("live thread error takes precedence over running and past-usual before thread.failed (goal and other jobs)", async (t) => {
  const f = await fixture(t);
  const app = await f.addGoal("app-staging");
  // Three 1-hour similar soaks -> 5h elapsed would otherwise trigger overdue/past-usual.
  for (const d of [1, 2, 3])
    f.task({ title: `Soak run ${d}`, status: "done", assignee: "bench", started: pt("08:00", "1" + d), finished: pt("09:00", "1" + d) });
  // Goal job still marked 'running' on the board, 5h elapsed, idle > 1h, live thread status = 'error' BEFORE thread.failed fires.
  const goalJob = f.task({ title: "Soak the candidate", status: "running", assignee: "bench", goal: app.id, started: pt("09:00"), at: pt("09:00") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_err_goal' WHERE id = ?").run(goalJob);
  f.threads.set("thr_err_goal", { ...makeThreadResponse({ id: "thr_err_goal", status: "error" }), updatedAt: pt("09:05") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:55"), pt("13:55"), app.id);

  let a = await f.attention();
  const g = a.goals.find((x) => x.key === `g${app.id}`);
  assert.equal(g.running.length, 0, "errored goal job must not also count as running");
  assert.equal(a.runningCount, 0);
  assert.equal(g.state, "failed");
  assert.deepEqual(a.stuck.map((s) => [s.kind, s.taskId]), [["errored", goalJob]], "single errored stuck entry, never also past-usual");
  assert.equal(stateLine(app.id, a), "stuck");
  assert.equal(chiefLine(a), "idle", "a goal's failed job shows on the goal's row, not the Chief's");

  // Same precedence for an ungrouped ('other') job belonging to Chief.
  f.db().prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(goalJob);
  const otherJob = f.task({ title: "Soak standalone", status: "running", assignee: "bench", goal: null, started: pt("09:00"), at: pt("09:00") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_err_other' WHERE id = ?").run(otherJob);
  f.threads.set("thr_err_other", { ...makeThreadResponse({ id: "thr_err_other", status: "error" }), updatedAt: pt("09:05") });
  f.set(pt("14:01"));
  a = await f.attention();
  assert.equal(a.chief.running.length, 0, "errored other job must not also count as running");
  assert.equal(a.runningCount, 0);
  assert.equal(a.chief.state, "failed");
  assert.deepEqual(a.stuck.map((s) => [s.kind, s.taskId]), [["errored", otherJob]], "single errored stuck entry for other job");
  assert.equal(chiefLine(a), "stuck");
});

test("a user post about something else leaves a decision open; only a recorded answer closes it, and it stays closed", async (t) => {
  const f = await fixture(t);
  f.set(pt("08:00", "19"));
  const app = await f.addGoal("app-v2.1");
  const jobId = f.task({ title: "Redeploy staging on the new template", status: "running", assignee: "rollout", goal: app.id, started: pt("13:00", "18") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("08:12", "19"), pt("08:12", "19"), app.id);
  const pauseId = Number(f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', NULL, 'Should I deploy staging to region-b now, or keep waiting for region-a?', 'why', ?, 'allow', ?)`)
    .run(app.lead, pt("08:05", "19"), pt("08:12", "19")).lastInsertRowid);
  // The user asks about something else at 8:50 PM (posted through the lead's conversation).
  f.events.push({ threadId: app.lead, type: "client/turn/requested", seq: 10, createdAt: pt("20:50", "19"), data: { initiator: "user", senderThreadId: null } });
  f.set(pt("20:50", "19"));
  await f.host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({
    thread: { id: app.lead }, initiator: "user", senderThreadId: null,
    input: { blocks: [{ type: "text", text: "Did the nightly smoke suite finish passing yet?", mentions: [] }] },
  }));
  f.set(pt("22:45", "19"));
  let a = await f.attention();
  assert.equal(f.db().prepare("SELECT answered_at FROM pause_reviews WHERE id = ?").get(pauseId).answered_at, null, "an unrelated post answers nothing");
  assert.equal(a.goals[0].state, "needs-you");
  assert.equal(stateLine(app.id, a), "needs you");
  assert.deepEqual(a.asks.map((x) => [x.kind, x.place]), [["decision", "app-v2.1"]]);

  // Only the Chief, a lead or the user may record an answer, and it needs the user's words.
  const worker = await f.host.harness.behavior.runCli(["pause", "answered", `P-${pauseId}`, "--quote", "keep waiting"], { threadId: "thr_someone", projectId: "proj_test" });
  assert.notEqual(worker.exitCode, 0);
  // The lead records the answer: the question closes and stays closed.
  assert.match(await f.ok(["pause", "answered", "--quote", "keep waiting for region-a"], app.lead), new RegExp(`P-${pauseId} recorded as answered`));
  f.set(pt("22:46", "19"));
  a = await f.attention();
  assert.deepEqual(a.asks, []);
  assert.ok(f.db().prepare("SELECT answered_at FROM pause_reviews WHERE id = ?").get(pauseId).answered_at > 0);
  const again = await f.host.harness.behavior.runCli(["pause", "answered", "--quote", "x"], { threadId: app.lead, projectId: "proj_test" });
  assert.notEqual(again.exitCode, 0, "nothing open left to answer");
  f.set(pt("23:46", "19"));
  a = await f.attention();
  assert.deepEqual(a.asks, [], "a recorded answer persists across refreshes");
  void jobId;
});

test("archived thread with an open task never produces needs-you across repeated refreshes", async (t) => {
  const f = await fixture(t);
  const app = await f.addGoal("app-staging");
  const jobId = f.task({ title: "Open job on archived lead", status: "running", assignee: "rollout", goal: app.id, started: pt("13:00") });
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', ?, 'Question in archived thread?', 'why', ?, 'allow', ?)`)
    .run(app.lead, jobId, pt("13:00"), pt("13:05"));
  f.threads.set(app.lead, { ...f.threads.get(app.lead), archivedAt: pt("13:50") });

  const base = pt("14:00");
  for (const sec of [0, 3, 15, 32, 36, 70]) {
    f.set(base + sec * 1000);
    const a = await f.attention();
    assert.equal(a.asks.length, 0, `archived thread must yield 0 asks at +${sec}s`);
    assert.notEqual(a.goals[0].state, "needs-you", `archived lead must not show needs-you at +${sec}s`);
  }
});

test("a goal waiting on the user's answer is 'needs you', never 'update late' or stuck", async (t) => {
  // A goal whose lead last updated at 8:12 AM, with an unanswered question to the user (about a job
  // that keeps running) shown then. progress.ts still counts the goal
  // as owing updates, because the question is on the goal, not the job.
  const f = await fixture(t);
  f.set(pt("21:00"));
  const app = await f.addGoal("app-staging");
  f.task({ title: "Redeploy staging on the clean chart", status: "running", assignee: "rollout", goal: app.id, started: pt("08:00", "14") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("08:12"), pt("08:12"), app.id);
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', NULL, 'Should I deploy staging on the other cluster now, or keep waiting?', 'why', ?, 'allow', ?)`)
    .run(app.lead, pt("08:05"), pt("08:12"));

  let a = await f.attention();
  let g = a.goals[0];
  assert.equal(g.state, "needs-you");
  assert.equal(g.updateLateMs, 0);
  assert.equal(g.nextUpdateAt, null);
  assert.deepEqual(a.stuck, [], "nothing stuck: the team waits on the user");
  assert.equal(stateLine(app.id, a), "needs you");
  assert.equal(chiefLine(a), "idle", "the goal's job is not the Chief's");

  // Once the user answers (recorded by the lead), the lead owes an update again and a late one shows as stalled.
  await f.ok(["pause", "answered", "--quote", "keep waiting"], app.lead);
  f.set(pt("21:05"));
  a = await f.attention();
  g = a.goals[0];
  assert.equal(g.state, "stalled");
  assert.ok(a.stuck.some((s) => s.kind === "update-late"));
});

test("needs you only from live board items; stale approval text, idle goals and past estimates are accurate", async (t) => {
  const f = await fixture(t);
  f.set(pt("22:27", "19"));
  const search = await f.addGoal("search-app");
  const other = await f.addGoal("svc-v2.1");
  // search-app: an old "waiting for the user's approval" line in its activity, no pending approval,
  // no open question, nothing running. Open goal with nothing running shows idle.
  f.db().prepare(`INSERT INTO task_activity (task_id, actor, kind, text, at) VALUES (?, 'system', 'waiting', 'Agent idle, waiting for the user''s approval', ?)`)
    .run(`o-${search.id}`, pt("13:57", "14"));
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("07:00", "18"), pt("07:00", "18"), search.id);
  let a = await f.attention();
  let g = a.goals.find((x) => x.key === `g${search.id}`);
  assert.equal(g.state, "idle");
  assert.equal(stateLine(search.id, a), "idle", "neither 'needs you' nor 'quiet 39h'");
  assert.deepEqual(a.asks, []);

  // An internal block: the board hands it to the lead (waiting_for = the lead), not to the user.
  const blocked = f.task({ title: "Launch on public App", status: "needs_you", assignee: "rollout", goal: other.id, started: pt("20:00", "19") });
  f.db().prepare("UPDATE tasks SET attention = 'Needs a cluster choice', waiting_for = ? WHERE id = ?").run(`O-${other.id}'s lead`, blocked);
  f.set(pt("22:28", "19"));
  a = await f.attention();
  g = a.goals.find((x) => x.key === `g${other.id}`);
  assert.notEqual(g.state, "needs-you", "a block held by the lead is not the user's");
  assert.equal(g.state, "waiting");
  assert.equal(g.running[0].waitingOn, "a temporary blocker");
  assert.equal(g.running[0].blocker, "Needs a cluster choice");
  assert.equal(stateLine(other.id, a), "waiting");
  assert.deepEqual(a.asks, [], "no request without a live user question");
  // Stopped and unconverged-review jobs are internal too.
  f.db().prepare("UPDATE tasks SET attention = 'Agent stopped by request', waiting_for = NULL WHERE id = ?").run(blocked);
  f.set(pt("22:28", "19") + 30_000);
  a = await f.attention();
  assert.deepEqual(a.asks, []);
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', ?, 'Which cluster should the launch use, rack12 or rack9?', 'why', ?, 'allow', ?)`)
    .run(other.lead, blocked, pt("22:20", "19"), pt("22:21", "19"));
  f.set(pt("22:29", "19"));
  a = await f.attention();
  g = a.goals.find((x) => x.key === `g${other.id}`);
  assert.equal(g.state, "needs-you");
  assert.equal(stateLine(other.id, a), "needs you");
  assert.deepEqual(a.asks.map((x) => [x.kind, x.place, x.taskId]), [["decision", "svc-v2.1", blocked]]);
  f.db().prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(blocked);
  f.set(pt("22:29", "19") + 40_000);
  a = await f.attention();
  assert.deepEqual(a.asks, [], "closed job: its question no longer waits");

  // Past estimate: three similar 10-min jobs, one running for 9 min, then the clock passes its median.
  for (const d of [1, 2, 3])
    f.task({ title: `Plugin fix ${d}`, status: "done", assignee: "ops", started: pt("08:00", "1" + d), finished: pt("08:10", "1" + d) });
  f.task({ title: "Plugin fix now", status: "running", assignee: "ops", goal: search.id, started: pt("22:21", "19") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("22:25", "19"), pt("22:25", "19"), search.id);
  f.set(pt("22:30", "19"));
  a = await f.attention();
  g = a.goals.find((x) => x.key === `g${search.id}`);
  assert.equal(g.running[0].expectedAt, pt("22:31", "19"));
  assert.equal(stateLine(search.id, a), "running");
  f.set(pt("22:45", "19"));
  a = await f.attention();
  g = a.goals.find((x) => x.key === `g${search.id}`);
  assert.equal(g.running[0].expectedAt, null, "past its estimate: no time");
  assert.equal(stateLine(search.id, a), "running");

});

test("past its estimate with a longer similar job left: no rolled-forward time", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00"));
  const ui = await f.addGoal("plugin-update");
  // Unequal samples: median 10 min, one 40-min job remains longer than the current run.
  for (const [d, m] of [[1, "08:10"], [2, "08:10"], [3, "08:10"], [4, "08:40"]])
    f.task({ title: `Plugin fix ${d}`, status: "done", assignee: "ops", started: pt("08:00", "1" + d), finished: pt(m, "1" + d) });
  const job = f.task({ title: "Plugin fix live", status: "running", assignee: "ops", goal: ui.id, started: pt("13:45") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:58"), pt("13:58"), ui.id);
  const a = await f.attention();
  const j = a.goals[0].running.find((x) => x.taskId === job);
  assert.equal(j.expectedAt, null, "eta.ts would roll forward to the 40-min job; indicators must not");
  assert.equal(stateLine(ui.id, a), "running");
});

test("a job held by an approval or a pause has no finish time, shown or not; the time returns when the wait clears", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00"));
  const app = await f.addGoal("app-staging");
  for (const d of [1, 2, 3])
    f.task({ title: `Soak run ${d}`, status: "done", assignee: "bench", started: pt("08:00", "1" + d), finished: pt("09:00", "1" + d) });
  const soak = f.task({ title: "Soak test", status: "running", assignee: "bench", goal: app.id, started: pt("13:30") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:55"), pt("13:55"), app.id);
  let a = await f.attention();
  assert.equal(a.goals[0].running[0].expectedAt, pt("14:30"), "baseline: an estimate");

  // Approval still in review (not yet shown to the user): no time.
  const aid = Number(f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('bench', 'thr_soak', ?, 'Start the test', 'scope', 'pending', ?)`).run(soak, pt("14:00")).lastInsertRowid);
  f.set(pt("14:01"));
  a = await f.attention();
  let j = a.goals[0].running[0];
  assert.deepEqual([j.expectedAt, j.waitingOn], [null, null]);
  assert.equal(stateLine(app.id, a), "running");
  // Shown to the user: needs you, still no time anywhere.
  f.db().prepare(`INSERT INTO approval_questions (approval_id, thread_id, action, question, registered_at, registered_after_seq, shown_seq, shown_at)
    VALUES (?, ?, 'Start the test', 'May we start the test?', ?, 1, 10, ?)`).run(aid, app.lead, pt("14:01"), pt("14:01"));
  f.set(pt("14:02"));
  a = await f.attention();
  j = a.goals[0].running[0];
  assert.equal(a.goals[0].state, "needs-you");
  assert.equal(j.expectedAt, null);
  assert.doesNotMatch(jobFinish(j, a.now), /~/);
  assert.deepEqual([a.runningCount, a.waitingCount], [0, 0]);
  // The user has answered. Verifying and recording approval is team work.
  f.db().prepare("UPDATE approval_questions SET answered_seq=11 WHERE approval_id=?").run(aid);
  f.set(pt("14:02") + 20_000);
  a = await f.attention();
  assert.deepEqual([stateLine(app.id, a), a.runningCount, a.waitingCount, a.asks.length], ["running", 1, 0, 0]);
  assert.equal(a.goals[0].running[0].expectedAt, null);
  // Approved: the wait clears and the computed time returns.
  f.db().prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(aid);
  f.set(pt("14:03"));
  a = await f.attention();
  assert.deepEqual([a.goals[0].running[0].expectedAt, a.goals[0].running[0].waitingOn], [pt("14:30"), null]);

  // A pause in review on the job: no time either, and never "gone quiet".
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at)
    VALUES ('decision', 'thr_soak', 'bench', ?, 'Should I keep soaking?', 'why', ?)`).run(soak, pt("14:03"));
  f.set(pt("14:04"));
  a = await f.attention();
  assert.deepEqual([a.goals[0].running[0].expectedAt, a.goals[0].running[0].waitingOn, a.goals[0].running[0].overdue], [null, null, false]);
});

test("shown times expire on the viewer's clock without a refetch or board event", () => {
  const now = pt("14:00");
  const at = now + 90_000; // 2:01:30 PM
  const j = job({ expectedAt: at });
  const g = goal({ state: "running", running: [j] });
  const a = picture([g], { now, chief: { state: "running", running: [job({ taskId: "x", expectedAt: at })] } });
  assert.equal(runningPhrase(g.running, now), "running · ~2:01 PM");
  // At 2:01 PM, same picture (no refetch): "~2:01 PM" is no longer ahead and is gone everywhere.
  const later = now + 60_000;
  assert.equal(runningPhrase(g.running, later), "running");
  assert.equal(chiefLine(a), "running");
  assert.equal(stateLine(1, a), "running");
  assert.equal(jobFinish(j, later), "");
  assert.doesNotMatch(goalDetail(g, a, later), /~2:01/);
  // The timer fires right after the soonest time passes, re-arms for the next, and stops cleanly.
  let clock = now;
  const timers = [];
  const fired = [];
  const stop = scheduleExpiry(pictureTimes(a).concat([now + 120_000]), (n) => fired.push(n), {
    now: () => clock,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });
  assert.ok(timers[0].ms > 60_000 && timers[0].ms <= 60_100, `first wake when the shown minute starts (${timers[0].ms} ms)`);
  clock = now + timers[0].ms;
  timers[0].fn();
  assert.deepEqual(fired, [clock]);
  assert.equal(runningPhrase(g.running, fired[0]), "running");
  assert.ok(timers[1] && timers[1].ms > 50_000, "re-armed for the next time");
  stop();
  assert.equal(nextExpiry([now - 1, null, now + 5], now), now + 5);
  assert.equal(nextExpiry([now - 1], now), null);
});

test("10 minutes after the user writes with no answer recorded, the lead (not the user) is reminded once per post", async (t) => {
  const f = await fixture(t);
  f.set(pt("08:00", "19"));
  const app = await f.addGoal("app-v2.1");
  const pauseId = Number(f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', NULL, 'Deploy staging to region-b now, or keep waiting for region-a?', 'why', ?, 'allow', ?)`)
    .run(app.lead, pt("08:05", "19"), pt("08:12", "19")).lastInsertRowid);
  const post = (text) => f.host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({
    thread: { id: app.lead }, initiator: "user", senderThreadId: null, input: { blocks: [{ type: "text", text, mentions: [] }] },
  }));
  const reminders = () => f.sent.filter((m) => m.input.some((b) => /no answer is recorded/.test(b.text ?? "")));
  // No user post yet: no reminder, however long the question waits.
  f.set(pt("20:00", "19"));
  await f.tick();
  assert.equal(reminders().length, 0);
  // The user writes about something else at 8:50 PM.
  f.set(pt("20:50", "19"));
  await post("Did the staging migration finish without warnings?");
  f.set(pt("20:59", "19"));
  await f.tick();
  assert.equal(reminders().length, 0, "not before 10 minutes");
  f.set(pt("21:00", "19") + 1000);
  await f.tick();
  assert.equal(reminders().length, 1);
  const r = reminders()[0];
  assert.equal(r.threadId, app.lead, "sent to the lead's conversation");
  assert.ok(r.input.some((b) => b.text.includes(`bb bbot pause answered P-${pauseId}`)));
  assert.ok(r.input.some((b) => b.visibility === "agent-only" && /for you, not the user/.test(b.text)), "agent-only: the user does not see it");
  let a = await f.attention();
  assert.equal(stateLine(app.id, a), "needs you", "the reminder never clears 'needs you'");
  // Once per post: no repeat without a new post.
  f.set(pt("21:30", "19"));
  await f.tick();
  assert.equal(reminders().length, 1);
  // A new post re-arms it; recording the answer stops it.
  await post("Are the latency numbers from the canary run ready?");
  f.set(pt("21:41", "19"));
  await f.tick();
  assert.equal(reminders().length, 2);
  await post("keep waiting for region-a");
  await f.ok(["pause", "answered", `P-${pauseId}`, "--quote", "keep waiting for region-a"], app.lead);
  f.set(pt("22:00", "19"));
  await f.tick();
  assert.equal(reminders().length, 2, "answered: no more reminders");
  a = await f.attention();
  assert.deepEqual(a.asks, [], "only the recorded answer clears it");
});

test("a user hold preserves the pause and shows the lead, jobs and failures as they change", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("held-build");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Wait for the demo build"]);
  const check = async (line) => {
    const a = await f.attention();
    const goal = a.goals.find((x) => x.key === `g${g.id}`);
    assert.equal(goal.nextUpdateAt, null);
    assert.equal(goal.updateLateMs, 0);
    assert.equal(goal.hold, "Wait for the demo build");
    assert.match(goalDetail(goal, a, a.now), /Paused by you: Wait for the demo build/);
    assert.equal(stateLine(g.id, a), line);
  };
  await check("idle");
  const turn = async (status) => {
    const thread = { ...f.threads.get(g.lead), status, updatedAt: f.now };
    f.threads.set(g.lead, thread);
    await f.host.harness.behavior.emitThreadEvent(`thread.${status}`, { thread, lastAssistantText: null });
  };
  await turn("active");
  await check("running");
  await turn("idle");
  f.set(f.now + 3000);
  await check("idle");
  const job = f.task({ title: "Build the demo", goal: g.id, status: "running", started: f.now });
  f.set(f.now + 3000);
  await check("running");
  f.db().prepare("UPDATE tasks SET thread_id='thr_failed' WHERE id=?").run(job);
  f.threads.set("thr_failed", makeThreadResponse({ id: "thr_failed", status: "error" }));
  f.set(f.now + 3000);
  await check("stuck");
  f.db().prepare("UPDATE tasks SET status='done' WHERE id=?").run(job);
  f.set(f.now + 3000);
  await check("idle");
});

test("a lead's wait is distinct from a user hold and never masks activity", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("waiting-build");
  const other = await f.addGoal("other");
  const id = `O-${g.id}`;
  const reason = "Waiting for a test machine";
  const wait = ["goal", "wait", id];
  const set = [...wait, "--reason", reason];
  for (const [args, caller] of [[set, other.lead], [wait, g.lead], [[...set, "--clear"], g.lead], [[...wait, "--reason", " "], g.lead]]) {
    const r = await f.host.harness.behavior.runCli(args, { threadId: caller, projectId: "proj_test" });
    assert.notEqual(r.exitCode, 0);
  }
  await f.ok(set, g.lead);
  for (const args of [["goal", "list"], ["status"], ["show", `o-${g.id}`]]) {
    assert.match(await f.ok(args), /Lead wait: Waiting for a test machine/);
  }
  const read = async (expected) => {
    const a = await f.attention();
    const goal = a.goals.find((x) => x.key === `g${g.id}`);
    assert.equal(stateLine(g.id, a), expected);
    assert.equal(goal.state, expected);
    assert.equal(stateLine(other.id, a), "idle");
    return { a, goal };
  };
  const { a, goal } = await read("waiting");
  assert.equal(goal.hold, null);
  assert.equal(goalDetail(goal, a, a.now), "Paused by the lead: " + reason);
  const job = f.task({ title: "Check capacity", goal: g.id, status: "running", started: f.now });
  f.set(f.now + 3000);
  assert.ok((await read("running")).goal.nextUpdateAt, "a lead wait does not silence progress reminders");
  f.db().prepare("UPDATE tasks SET status='done' WHERE id=?").run(job);
  await f.ok(["goal", "hold", id, "--reason", "Stand by"]);
  assert.equal((await read("idle")).goal.hold, "Stand by");
  await f.ok(["goal", "hold", id, "--clear"]);
  await read("waiting");
  await f.ok([...wait, "--clear"], g.lead);
  const cleared = await read("idle");
  assert.equal(cleared.goal.leadWaitReason, null);
  await f.ok(set, g.lead);
  await f.ok(["goal", "drop", id, "--note", "Withdrawn"]);
  const closed = await f.host.harness.behavior.runCli(set, { threadId: g.lead, projectId: "proj_test" });
  assert.notEqual(closed.exitCode, 0);
  await f.ok(["goal", "reopen", id, "--note", "Resume"]);
  await read("idle");
});

test("goal detail priority, finished met goals, and dropped goals", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00", "19"));
  const met = await f.addGoal("search-v1");
  const dropped = await f.addGoal("old-dropped");
  const busy = await f.addGoal("plugin-update");

  f.db().prepare("UPDATE goals SET status = 'met', note = 'All criteria met', updated_at = ? WHERE id = ?").run(pt("11:00", "19"), met.id);
  f.db().prepare("UPDATE goals SET status = 'dropped', note = 'Dropped by user', updated_at = ? WHERE id = ?").run(pt("10:00", "19"), dropped.id);

  // Priority check: failed beats stalled (both an errored job and a late update on the same goal -> "failed").
  const failedJob = f.task({ title: "Broken check", status: "running", assignee: "ops", goal: busy.id, started: pt("09:00", "19") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_broken' WHERE id = ?").run(failedJob);
  f.threads.set("thr_broken", { ...makeThreadResponse({ id: "thr_broken", status: "error" }), updatedAt: pt("09:05", "19") });
  f.task({ title: "Active check", status: "running", assignee: "ops", goal: busy.id, started: pt("13:50", "19") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("09:00", "19"), pt("09:00", "19"), busy.id);

  let a = await f.attention();
  assert.equal(a.goals.some((x) => x.key === `g${met.id}`), false, "met goals stay out of open goals list");
  assert.equal(stateLine(met.id, a), "finished");
  assert.equal(stateLine(dropped.id, a), null, "dropped goals are not claimed as finished");
  assert.equal(chiefLine(a), "idle");

  // Failed beats stalled (even with update 3h late).
  const gBusy = a.goals.find((x) => x.key === `g${busy.id}`);
  assert.equal(gBusy.updateLateMs > 0, true);
  assert.equal(gBusy.state, "failed", "failed (priority 2) beats stalled (priority 3)");

  // Needs you (priority 1) beats failed (priority 2).
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', NULL, 'Proceed with redesign?', 'why', ?, 'allow', ?)`)
    .run(busy.lead, pt("13:55", "19"), pt("13:56", "19"));
  f.set(pt("14:01", "19"));
  a = await f.attention();
  assert.equal(a.goals.find((x) => x.key === `g${busy.id}`).state, "needs-you");

  // Reopening a met goal moves it from finished back to open (idle).
  f.db().prepare("UPDATE goals SET status = 'open', updated_at = ? WHERE id = ?").run(pt("14:02", "19"), met.id);
  f.set(pt("14:02", "19"));
  a = await f.attention();
  assert.equal(a.finishedGoals.some((x) => x.key === `g${met.id}`), false);
  assert.equal(stateLine(met.id, a), "idle");
});

test("attention: a Chief or lead conversation that is mid-turn reads running; needs you and failed stay on top", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("turn-goal");
  let a = await f.attention();
  const goal = () => a.goals.find((x) => x.key === `g${g.id}`);
  assert.equal(goal().state, "idle");
  assert.equal(goal().threadActive, false);
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active" });
  await f.host.harness.behavior.emitThreadEvent("thread.active", { thread: f.threads.get(g.lead) });
  a = await f.attention();
  assert.equal(goal().state, "running");
  assert.equal(goal().jobsState, "idle");
  assert.equal(goal().threadActive, true);
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "idle" });
  await f.host.harness.behavior.emitThreadEvent("thread.idle", { thread: f.threads.get(g.lead), lastAssistantText: null });
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(goal().state, "idle");
});

test("goalDetail omits repeated headers and updates times at display time", () => {
  const now = pt("18:22");
  const g = goal({
    key: "g21", leadTitle: "pipeline-speedup", state: "running",
    running: [
      job({ taskId: "flow", title: "Refresh route cache", expectedAt: pt("18:22") + 50_000 }),
      job({ taskId: "stops", title: "Audit retry backoff rules", expectedAt: pt("18:24") }),
      job({ taskId: "late", title: "Earlier estimate", expectedAt: pt("18:10") }),
    ],
    nextUpdateAt: pt("20:12"),
  });
  const a = picture([g], { now });
  const detail = goalDetail(g, a, now);
  assert.equal(detail, [
    "  • Refresh route cache",
    "  • Audit retry backoff rules — ~6:24 PM",
    "  • Earlier estimate",
    "Next update by 8:12 PM",
  ].join("\n"));
  for (const repeated of [/pipeline-speedup/, /tasks? running/i, /^running:?$/im, /^idle$/m, /Last update/]) assert.doesNotMatch(detail, repeated);
  const one = goal({ state: "running", running: [job({ title: "Compact badges", expectedAt: pt("18:32") })], nextUpdateAt: pt("19:23") });
  assert.equal(goalDetail(one, picture([one], { now }), now), "  • Compact badges — ~6:32 PM\nNext update by 7:23 PM");
  const both = goal({ state: "needs-you", askCount: 1, running: [job()] });
  const bothPic = picture([both], { now, asks: [{ key: "a2", kind: "approval", taskId: null, text: "Deploy to prod?", goalKey: "g1", place: "app-v2.1", threadId: "thr_lead", since: now }] });
  assert.equal(goalDetail(both, bothPic, now), "Needs you:\n  • Deploy to prod?\nRunning:\n  • Soak the candidate");
  assert.doesNotMatch(goalDetail({ ...g, nextUpdateAt: null }, a, now), /Running:/);
  const quiet = goal();
  assert.equal(goalDetail(quiet, picture([quiet], { now }), now), "");
  const stuck = goal({ state: "failed", leadTitle: "app-v2.1" });
  const stuckPic = picture([stuck], {
    now,
    asks: [{ key: "a1", kind: "approval", taskId: null, text: "Deploy to prod?", goalKey: "g1", place: "app-v2.1", threadId: "thr_lead", since: now }],
    stuck: [{ key: "g1-error", kind: "errored", text: "app-v2.1: its conversation stopped with an error", taskId: null, goalKey: "g1" }],
  });
  assert.equal(goalDetail(stuck, stuckPic, now), "  • Deploy to prod?\nThe lead's conversation stopped with an error");
});

test("a finish time shows only while its minute is still ahead of the clock at display time", () => {
  const fetchedAt = pt("18:10");
  const shownAt = pt("18:22") + 30_000;
  const soon = job({ taskId: "a", title: "Same minute", expectedAt: pt("18:22") + 50_000 });
  const passed = job({ taskId: "b", title: "Passed", expectedAt: pt("18:20") });
  const ahead2 = job({ taskId: "c", title: "Two minutes out", expectedAt: pt("18:24") });
  const g = goal({ state: "running", running: [soon, passed, ahead2] });
  const a = picture([g], { now: fetchedAt });
  assert.match(goalDetail(g, a, fetchedAt), /Same minute — ~6:22 PM/, "at fetch time, 6:22 PM was ahead");
  const detail = goalDetail(g, a, shownAt);
  assert.doesNotMatch(detail, /~6:22|~6:20/, "no time already reached at display time");
  assert.match(detail, /Two minutes out — ~6:24 PM/);
  assert.equal(jobFinish(soon, pt("18:22")), "", "~6:22 PM is never shown at 6:22 PM");
  assert.equal(jobFinish(soon, pt("18:21") + 59_000), "~6:22 PM");
  assert.ok(pictureTimes(a).includes(pt("18:22")));
  assert.equal(nextExpiry(pictureTimes(a), shownAt), pt("18:24"));
});

test("finish times show the measured range: one clock suffix when shared, the high end once the low end passed", () => {
  const now = pt("14:00");
  assert.equal(finishPT(job({ expectedAt: pt("16:35"), lowAt: pt("16:10"), highAt: pt("17:40") }), now), "4:10–5:40 PM");
  assert.equal(finishPT(job({ expectedAt: pt("12:30", "16"), lowAt: pt("11:40", "16"), highAt: pt("13:10", "16") }), now), "Wed 11:40 AM–Wed 1:10 PM");
  assert.equal(finishPT(job({ expectedAt: pt("16:35"), lowAt: pt("13:50"), highAt: pt("17:40") }), now), "by ~5:40 PM");
  assert.equal(finishPT(job({ expectedAt: pt("16:35") }), now), "~4:35 PM", "no range: the single time as before");
  assert.equal(clockSpan("9:00a", "11:30a"), "9:00–11:30a");
  assert.equal(clockSpan("4:10 PM", "4:10 PM"), "~4:10 PM");
  const jobs = [job({ expectedAt: pt("16:35"), lowAt: pt("16:10"), highAt: pt("17:40") }), job({ taskId: "b", expectedAt: pt("15:00"), lowAt: pt("14:40"), highAt: pt("18:00") })];
  assert.equal(jobFinish(jobs[0], now), "4:10–5:40 PM");
  assert.equal(runningPhrase(jobs, now), "running · 4:10–6:00 PM", "all done: the latest low and high ends");
  assert.equal(nextFinishWords(jobs, pt("15:00"), now), "2:40–6:00 PM");
});

test("attention follows queue, dependency, running, review, user review, completion and sign-off", async (t) => {
  const f = await fixture(t);
  const goal = await f.addGoal("state-test");
  const db = f.db();
  const dep = f.task({ title: "Check the build", status: "running", assignee: "ops" });
  const id = f.task({ title: "Measure speed", status: "ready", goal: goal.id, assignee: "bench" });
  db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(id, dep);
  const snapshot = async (expected) => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(stateLine(goal.id, a), expected);
    return a;
  };
  let a = await snapshot("running");
  assert.deepEqual([a.runningCount, a.waitingCount], [2, 0]);
  assert.equal(chiefLine(a), "running");
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(dep);
  await snapshot("running");
  const set = (status, mode = "agent", attention = null, reviewer = null) =>
    db.prepare("UPDATE tasks SET status=?, review_mode=?, attention=?, reviewer_thread_id=? WHERE id=?")
      .run(status, mode, attention, reviewer, id);
  set("running");
  f.agent(id);
  await snapshot("running");
  set("review", "agent", "Waiting for a reviewer slot");
  await snapshot("running");
  for (const thread of ["thr_reviewer", "thr_after"]) f.threads.set(thread, makeThreadResponse({ id: thread, status: "active" }));
  set("review", "agent", null, "thr_reviewer");
  a = await snapshot("running");
  assert.deepEqual([a.runningCount, a.waitingCount], [1, 0], "The board counts the critic review once");
  assert.equal(a.goals[0].state, "running");
  set("review", "human");
  await snapshot("needs you");
  set("done", "after", null, "thr_after");
  await snapshot("running");
  set("done");
  await snapshot("idle");
  db.prepare("UPDATE goals SET status='met' WHERE id=?").run(goal.id);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(stateLine(goal.id, a), "finished");
});

test("attention gives problems priority over active turns and queued work", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("priority-test");
  const job = f.task({ title: "Prepare files", status: "ready", assignee: "ops", goal: g.id });
  const check = f.task({ title: "Check the result", status: "review", assignee: "ops", goal: g.id });
  const read = async () => { f.set(f.now + 3000); return f.attention(); };
  let a = await read();
  assert.equal(stateLine(g.id, a), "running", "review beats the queue");
  f.db().prepare("UPDATE tasks SET status='needs_you', attention='The worker thread failed: stopped' WHERE id=?").run(job);
  a = await read();
  assert.equal(stateLine(g.id, a), "stuck");
  f.db().prepare("UPDATE tasks SET review_mode='human' WHERE id=?").run(check);
  a = await read();
  assert.equal(stateLine(g.id, a), "needs you");
});

test("the Chief covers only ungrouped jobs", async (t) => {
  const f = await fixture(t);
  const job = f.task({ title: "Run tests", status: "ready", assignee: "ops" });
  assert.equal(chiefLine(await f.attention()), "running");
  f.db().prepare("UPDATE tasks SET status='review' WHERE id=?").run(job);
  f.reviewer(job);
  f.set(f.now + 3000);
  assert.equal(chiefLine(await f.attention()), "running");
});

test("a task watcher counts as running even when the goal is paused", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("watch-test");
  const db = f.db();
  for (let i = 1; i <= 3; i++) {
    const finished = f.now - i * 60 * min;
    f.task({ title: "Deploy the image", status: "done", assignee: "rollout", finished, started: finished - 30 * min });
  }
  const other = f.task({ title: "Deploy the image", status: "running", assignee: "rollout", started: f.now });
  const job = f.task({ title: "Try the image", status: "running", assignee: "ops", goal: g.id });
  db.prepare(`INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
    VALUES ('w-test', ?, 'task', ?, ?, 900, 'watching', 'running', ?, ?)`)
    .run(job, other, `task ${other}`, f.now + min, f.now);
  let a = await f.attention();
  assert.equal(stateLine(g.id, a), "running");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Pause until Monday"]);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(stateLine(g.id, a), "running");
  f.task({ title: "Other work", status: "running", assignee: "ops" });
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(stateLine(g.id, a), "running");
  assert.deepEqual([a.runningCount, a.waitingCount], [3, 0]);
  db.prepare("UPDATE tasks SET status='review' WHERE id=?").run(other);
  f.reviewer(other);
  db.prepare("UPDATE watches SET eta_at=? WHERE id='w-test'").run(f.now + 30 * min);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(stateLine(g.id, a), "running", "only the routine review is left");
  assert.deepEqual([a.runningCount, a.waitingCount], [3, 0]);
});

test("attention distinguishes failed starts and silent stops from deliberate stops even on held goals", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("failures");
  const db = f.db();
  const job = f.task({ title: "Check the image", status: "needs_you", assignee: "ops", goal: g.id });
  const check = async (reason, stops, expected) => {
    db.prepare("UPDATE tasks SET attention=?,silent_stops=? WHERE id=?").run(reason, stops, job);
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(stateLine(g.id, a), expected, reason);
    assert.equal(a.stuck.filter((s) => s.taskId === job).length, expected === "stuck" ? 1 : 0, reason);
    assert.equal(a.goals[0].state === "idle", expected === "idle", reason);
    assert.equal(chiefLine(a), "idle");
  };
  await check("Agent stopped by request", 3, "idle");
  await check("Reviewer stopped without `bb bbot review`. Last reply: checking", 0, "stuck");
  await check("Reviewer stopped without `bb team review`.", 0, "stuck");
  await check("Agent stopped without a board report.", 3, "stuck");
  await check("Could not start its reviewer: error", 0, "stuck");
  await check("Could not start its agent: error", 0, "stuck");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Wait until Monday"]);
  await check("Could not start its agent: error", 0, "stuck");
  await check("The reviewer thread failed: network error", 0, "stuck");
  await check("Its reviewer thread was deleted before a verdict.", 0, "stuck");
  await check("Its agent thread was deleted. Start it again or close the task.", 0, "stuck");
});

test("attention shows stuck when worker or reviewer threads are archived, deleted, or fail during review", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("missing-threads");
  const db = f.db();
  for (const name of ["ops", "critic"]) db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  const job = f.task({ title: "Verify image", status: "running", assignee: "ops", goal: g.id });

  const expectRows = async (lead, chief = "idle", note = "") => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(stateLine(g.id, a), lead, `lead ${note}`);
    assert.equal(chiefLine(a), chief, `chief ${note}`);
  };

  for (const event of ["thread.archived", "thread.deleted"]) {
    const workerId = `thr_worker_${event}`;
    const worker = makeThreadResponse({ id: workerId, status: "active" });
    f.threads.set(workerId, worker);
    db.prepare("UPDATE tasks SET status='running', attention=NULL, thread_id=?, reviewer_thread_id=NULL WHERE id=?").run(workerId, job);
    await expectRows("running", "idle", `before ${event} worker`);
    const { errors: wErr } = await f.host.harness.behavior.emitThreadEvent(event, { thread: worker });
    assert.deepEqual(wErr, []);
    await expectRows("stuck", "idle", `after ${event} worker`);

    const reviewerId = `thr_reviewer_${event}`;
    const reviewer = makeThreadResponse({ id: reviewerId, status: "active" });
    f.threads.set(reviewerId, reviewer);
    db.prepare("UPDATE tasks SET status='review', attention=NULL, thread_id=?, reviewer_thread_id=? WHERE id=?").run(workerId, reviewerId, job);
    await expectRows("running", "idle", `before ${event} reviewer`);
    const { errors: rErr } = await f.host.harness.behavior.emitThreadEvent(event, { thread: reviewer });
    assert.deepEqual(rErr, []);
    await expectRows("stuck", "idle", `after ${event} reviewer`);
  }

  // thread.failed during review marks the lead stuck.
  const revFail = makeThreadResponse({ id: "thr_rev_fail", status: "active" });
  f.threads.set(revFail.id, revFail);
  db.prepare("UPDATE tasks SET status='review', attention=NULL, reviewer_thread_id=? WHERE id=?").run(revFail.id, job);
  await expectRows("running", "idle", "before thread.failed reviewer");
  const { errors: fErr } = await f.host.harness.behavior.emitThreadEvent("thread.failed", { thread: revFail, error: "provider crashed" });
  assert.deepEqual(fErr, []);
  await expectRows("stuck", "idle", "after thread.failed reviewer");

  // Intentional stop stays idle on the lead.
  db.prepare("UPDATE tasks SET status='review', attention=NULL, reviewer_thread_id=? WHERE id=?").run(revFail.id, job);
  await f.ok(["stop", job]);
  await expectRows("idle", "idle", "after explicit stop");

  // Review after Done keeps the job Done and returns rows to idle if its reviewer disappears or fails.
  for (const event of ["thread.archived", "thread.deleted", "thread.failed"]) {
    const afterRev = makeThreadResponse({ id: `thr_after_${event}`, status: "active" });
    f.threads.set(afterRev.id, afterRev);
    db.prepare("UPDATE tasks SET status='done', review_mode='after', attention=NULL, reviewer_thread_id=? WHERE id=?").run(afterRev.id, job);
    await expectRows("running", "idle", `before after-done ${event}`);
    const payload = event === "thread.failed" ? { thread: afterRev, error: "boom" } : { thread: afterRev };
    const { errors } = await f.host.harness.behavior.emitThreadEvent(event, payload);
    assert.deepEqual(errors, []);
    await expectRows("idle", "idle", `after after-done ${event}`);
  }

  // Ungrouped job: the Chief reflects the missing reviewer.
  const other = f.task({ title: "Standalone check", status: "review", assignee: "ops" });
  const otherRev = makeThreadResponse({ id: "thr_other_rev", status: "active" });
  f.threads.set(otherRev.id, otherRev);
  db.prepare("UPDATE tasks SET reviewer_thread_id=? WHERE id=?").run(otherRev.id, other);
  const { errors: oErr } = await f.host.harness.behavior.emitThreadEvent("thread.deleted", { thread: otherRev });
  assert.deepEqual(oErr, []);
  await expectRows("idle", "stuck", "ungrouped deleted reviewer");
});

test("restart reconciliation of missing worker and reviewer threads marks attention stuck", async (t) => {
  const prevDelay = process.env.BB_TEAM_RECONCILE_DELAY_MS;
  process.env.BB_TEAM_RECONCILE_DELAY_MS = "1";
  t.after(() => {
    if (prevDelay === undefined) delete process.env.BB_TEAM_RECONCILE_DELAY_MS;
    else process.env.BB_TEAM_RECONCILE_DELAY_MS = prevDelay;
  });
  const f = await fixture(t);
  const g1 = await f.addGoal("reconcile-worker");
  const g2 = await f.addGoal("reconcile-reviewer");
  const db = f.db();
  for (const name of ["ops", "critic"]) {
    f.threads.set(name, makeThreadResponse({ id: name, status: "idle" }));
    db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  }
  const j1 = f.task({ title: "Run build", status: "running", assignee: "ops", goal: g1.id });
  const j2 = f.task({ title: "Check build", status: "review", assignee: "ops", goal: g2.id });
  f.threads.set("thr_archived_reviewer", makeThreadResponse({ id: "thr_archived_reviewer", status: "idle", archivedAt: f.now }));
  db.prepare("UPDATE tasks SET thread_id='thr_missing_worker' WHERE id=?").run(j1);
  db.prepare("UPDATE tasks SET thread_id='thr_done_worker', reviewer_thread_id='thr_archived_reviewer' WHERE id=?").run(j2);
  // threads.get throws 404 for the missing worker and returns archivedAt for the reviewer, so reconcile calls onThreadGone(..., "archived").
  const svc = f.host.harness.behavior.runService("dispatcher");
  await new Promise((resolve) => setTimeout(resolve, 60));
  svc.controller.abort();
  await svc.done?.catch?.(() => {});
  assert.match(db.prepare("SELECT attention FROM tasks WHERE id=?").get(j1).attention, /^Its agent thread was archived\./);
  assert.match(db.prepare("SELECT attention FROM tasks WHERE id=?").get(j2).attention, /^Its reviewer thread was archived before a verdict\./);
  f.set(f.now + 3000);
  const a = await f.attention();
  assert.equal(stateLine(g1.id, a), "stuck");
  assert.equal(stateLine(g2.id, a), "stuck");
});

test("attention keeps backlog dependencies running, and shows stuck for unheld needs_you except explicit stops", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("final-scope");
  const db = f.db();
  const expectRows = async (lead, note = "") => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(a.asks.length, 0, `no user ask: ${note}`);
    assert.equal(stateLine(g.id, a), lead, `lead ${note}`);
    assert.equal(chiefLine(a), "idle", `chief ${note}`);
  };

  // (1) Inactive backlog links stay idle; an active prerequisite makes its dependents planned work.
  const dep = f.task({ title: "Build prerequisite", status: "backlog", assignee: "builder", goal: g.id });
  const job = f.task({ title: "Deploy after build", status: "backlog", assignee: "ops", goal: g.id });
  await expectRows("idle", "backlog without dependencies");
  db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(job, dep);
  await expectRows("idle", "two inactive backlog items");
  f.set(f.now + 30 * min);
  await expectRows("idle", "inactive backlog items remain idle after thirty minutes");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Pause until Monday"]);
  await expectRows("idle", "inactive backlog items do not override a user hold");
  await f.ok(["goal", "hold", `O-${g.id}`, "--clear"]);
  await expectRows("idle", "clearing a hold preserves inactive backlog idle");
  db.prepare("UPDATE tasks SET status='running', started_at=? WHERE id=?").run(f.now, dep);
  f.agent(dep);
  await expectRows("running", "an active prerequisite makes its dependent planned work");
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(dep);
  await expectRows("idle", "backlog once dependency is done");

  // (2) Cancelled dependency via dispatcher -> needs_you without heldBy -> stuck on the lead.
  db.prepare("UPDATE tasks SET status='ready' WHERE id IN (?, ?)").run(dep, job);
  await f.ok(["move", dep, "cancelled"]);
  for (let i = 0; i < 20 && db.prepare("SELECT status FROM tasks WHERE id=?").get(job).status !== "needs_you"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const row = db.prepare("SELECT status, attention, waiting_for FROM tasks WHERE id=?").get(job);
  assert.equal(row.status, "needs_you");
  assert.equal(row.waiting_for, null);
  assert.match(row.attention, /^It depends on .+, which was cancelled\./);
  await expectRows("stuck", "cancelled dependency");

  // General rule: any unheld needs_you is stuck except explicit stop.
  db.prepare("UPDATE tasks SET attention='Custom board escalation without heldBy', waiting_for=NULL WHERE id=?").run(job);
  await expectRows("stuck", "generic unheld needs_you");
  db.prepare("UPDATE tasks SET attention='Agent stopped by request', waiting_for=NULL WHERE id=?").run(job);
  await expectRows("idle", "explicit stop stays idle");
  db.prepare("UPDATE tasks SET attention='Custom board escalation without heldBy', waiting_for=NULL WHERE id=?").run(job);
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Pause until Monday"]);
  await expectRows("stuck", "held goal still shows a blocked job");
});

test("inactive dependents do not hide goal waits or blocked prerequisites, and independent work stays running", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("blocked-dependency");
  const db = f.db();
  const dep = f.task({ title: "Use an external service", status: "backlog", assignee: "builder", goal: g.id });
  const dependent = f.task({ title: "Deploy after the service works", status: "backlog", assignee: "ops", goal: g.id });
  db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(dependent, dep);
  const goal = async () => {
    f.set(f.now + 3000);
    const a = await f.attention();
    return { a, goal: a.goals[0], row: stateLine(g.id, a) };
  };
  assert.equal((await goal()).row, "idle");

  await f.ok(["goal", "wait", `O-${g.id}`, "--reason", "Platform outage"], g.lead);
  const waited = await goal();
  assert.equal(waited.row, "waiting");
  assert.equal(waited.goal.leadWaitReason, "Platform outage");
  const independent = f.task({ title: "Prepare the documentation", status: "running", assignee: "ops", goal: g.id, started: f.now });
  assert.equal((await goal()).row, "running", "independent active work wins over a lead wait");
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(independent);
  assert.equal((await goal()).row, "waiting");
  await f.ok(["goal", "wait", `O-${g.id}`, "--clear"], g.lead);

  db.prepare("UPDATE tasks SET status='needs_you', waiting_for='the Chief', attention='Blocked by a platform outage' WHERE id=?").run(dep);
  let current = await goal();
  assert.equal(current.row, "waiting");
  assert.deepEqual(current.goal.running.map((j) => j.taskId), [dep], "the inactive dependent does not hide the block");
  assert.equal(current.goal.running[0].waitingOn, "a temporary blocker");

  const other = f.task({ title: "Check an independent chart", status: "running", assignee: "ops", goal: g.id, started: f.now });
  assert.equal((await goal()).row, "running", "independent active work wins over a blocked prerequisite");
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(other);
  assert.equal((await goal()).row, "waiting");

  db.prepare("UPDATE tasks SET status='running', waiting_for=NULL, started_at=? WHERE id=?").run(f.now, dep);
  f.agent(dep);
  current = await goal();
  assert.equal(current.row, "running");
  assert.deepEqual(new Set(current.goal.running.map((j) => j.taskId)), new Set([dep, dependent]), "recovery makes the dependent planned again");
});

test("queued Ready dependents and chains behind a blocked prerequisite stay waiting until recovery or independent work", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("queued-blocked-chain");
  const db = f.db();
  assert.equal(db.prepare("UPDATE specialists SET max_parallel=1 WHERE handle='bench'").run().changes, 1);
  const dep = f.task({ title: "Use an external service", status: "backlog", assignee: "builder", goal: g.id });
  db.prepare("UPDATE tasks SET status='needs_you', waiting_for='the Chief', attention='Blocked by a platform outage' WHERE id=?").run(dep);
  const goal = async () => {
    f.set(f.now + 3000);
    const a = await f.attention();
    return { a, goal: a.goals[0], row: stateLine(g.id, a) };
  };
  assert.equal((await goal()).row, "waiting");

  await f.ok(["add", "Deploy after the service works", "--goal", `O-${g.id}`, "--to", "ops", "--for-user", "Deploy after service recovery", "--brief", "Deploy once service is up", "--depends", dep, "--start"], g.lead);
  const firstDep = db.prepare("SELECT id, status, thread_id FROM tasks WHERE title='Deploy after the service works'").get();
  assert.equal(firstDep.status, "ready");
  assert.equal(firstDep.thread_id, null);

  let current = await goal();
  assert.equal(current.row, "waiting", "a Ready dependent behind a blocked prerequisite stays waiting");
  assert.deepEqual(current.goal.running.map((j) => j.taskId), [dep]);
  assert.deepEqual([current.a.runningCount, current.a.waitingCount], [0, 1]);

  await f.ok(["add", "Verify the deployment", "--goal", `O-${g.id}`, "--to", "bench", "--for-user", "Verify deployment", "--brief", "Verify after deploy", "--depends", firstDep.id, "--start"], g.lead);
  const secondDep = db.prepare("SELECT id, status, thread_id FROM tasks WHERE title='Verify the deployment'").get();
  assert.equal(secondDep.status, "ready");
  assert.equal(secondDep.thread_id, null);
  const backlogLeaf = f.task({ title: "Publish summary after verify", status: "backlog", assignee: "writer", goal: g.id });
  db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(backlogLeaf, secondDep.id);

  current = await goal();
  assert.equal(current.row, "waiting", "a chain of Ready and backlog dependents behind a blocked prerequisite stays waiting");
  assert.deepEqual(current.goal.running.map((j) => j.taskId), [dep]);

  await f.ok(["goal", "wait", `O-${g.id}`, "--reason", "Platform outage"], g.lead);
  assert.equal((await goal()).row, "waiting", "goal wait stays waiting with Ready dependent chains");

  // Independent ordinary slot-queued Ready job (no unresolved dependencies) runs.
  const occupying = f.task({ title: "Other goal benchmark", status: "running", assignee: "bench", started: f.now });
  const slotQueued = f.task({ title: "Independent benchmark", status: "ready", assignee: "bench", goal: g.id });
  current = await goal();
  assert.equal(current.row, "running", "an ordinary slot-queued Ready job still runs");
  assert.ok(current.goal.running.some((j) => j.taskId === slotQueued && j.waitingOn === null));
  db.prepare("UPDATE tasks SET status='done' WHERE id IN (?, ?)").run(slotQueued, occupying);
  assert.equal((await goal()).row, "waiting", "finishing independent work returns the blocked chain to waiting");

  // Independent running job also wins over the blocked chain, then returns to waiting when done.
  const independent = f.task({ title: "Prepare rollback notes", status: "running", assignee: "ops", goal: g.id, started: f.now });
  assert.equal((await goal()).row, "running", "independent running work wins over a blocked chain");
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(independent);
  assert.equal((await goal()).row, "waiting");

  // Recovery of the prerequisite makes the whole chain planned and running again.
  db.prepare("UPDATE tasks SET status='running', waiting_for=NULL, started_at=? WHERE id=?").run(f.now, dep);
  f.agent(dep);
  current = await goal();
  assert.equal(current.row, "running", "prerequisite recovery turns the chain running");
  assert.deepEqual(
    new Set(current.goal.running.map((j) => j.taskId)),
    new Set([dep, firstDep.id, secondDep.id, backlogLeaf]),
  );

  // Ready dependent behind an inactive backlog prerequisite also does not override a user hold or goal wait.
  await f.ok(["goal", "wait", `O-${g.id}`, "--clear"], g.lead);
  db.prepare("UPDATE tasks SET status='backlog', started_at=NULL WHERE id=?").run(dep);
  assert.equal((await goal()).row, "idle", "Ready chain behind inactive backlog stays idle");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Pause until Monday"]);
  assert.equal((await goal()).row, "idle", "Ready chain behind inactive backlog does not override a user hold");
  await f.ok(["goal", "hold", `O-${g.id}`, "--clear"]);

  // Finishing the prerequisite unblocks the first Ready job, making the remaining chain running.
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(dep);
  current = await goal();
  assert.equal(current.row, "running", "completing the prerequisite unblocks the Ready chain");
  assert.deepEqual(
    new Set(current.goal.running.map((j) => j.taskId)),
    new Set([firstDep.id, secondDep.id, backlogLeaf]),
  );
});

test("a lead's only open item is a Needs-you proposal under pause review, then a visible question", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("pause-proposal");
  const db = f.db();
  db.prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, action, reason, created_at)
    VALUES ('decision', ?, 'lead', 'Should the demo proceed?', 'why', ?)`).run(g.lead, f.now);
  db.prepare("UPDATE specialists SET desk_thread_id='critic' WHERE handle='critic'").run();
  f.threads.set("critic", makeThreadResponse({ id: "critic", status: "active" }));
  let a = await f.attention();
  assert.deepEqual([a.asks.length, a.goals[0].running.length, a.waitingCount], [0, 0, 0]);
  assert.equal(stateLine(g.id, a), "running");
  assert.equal(a.goals[0].state, "running", "The board shows a lead step without inventing a job");
  const job = f.task({ title: "Prepare the demo", status: "needs_you", goal: g.id });
  db.prepare("UPDATE pause_reviews SET task_id=?").run(job);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.deepEqual([stateLine(g.id, a), a.runningCount, a.asks.length], ["running", 1, 0]);
  db.prepare("UPDATE pause_reviews SET verdict='allow', shown_at=?").run(f.now);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.deepEqual([stateLine(g.id, a), a.runningCount, a.asks.length], ["needs you", 0, 1]);
});

for (const minutes of [2, 30]) {
  test(`member queue stays running behind a measured ${minutes}-minute job`, async (t) => {
    const f = await fixture(t);
    const g = await f.addGoal("queued-build");
    const db = f.db();
    assert.equal(db.prepare("UPDATE specialists SET max_parallel=1 WHERE handle='bench'").run().changes, 1);
    for (let i = 1; i <= 3; i++) {
      const finished = f.now - i * 60 * min;
      f.task({ title: "Measure speed", assignee: "bench", status: "done", finished, started: finished - minutes * min });
    }
    f.task({ title: "Measure speed", status: "running", assignee: "bench", started: f.now });
    f.task({ title: "Try the new image", status: "ready", assignee: "bench", goal: g.id });
    const a = await f.attention();
    assert.equal(stateLine(g.id, a), "running");
    assert.equal(a.goals[0].running[0].waitingOn, null);
    assert.deepEqual([a.runningCount, a.waitingCount], [2, 0]);
  });
}

test("a long on-time job watch runs, a missed ETA is stuck only when >= 15m late and quiet, and extending or clearing it recovers", async (t) => {
  const f = await fixture(t);
  const job = f.task({ title: "Try the new image", status: "running", started: f.now, agent: "idle" });
  f.threads.set(`agent-${job}`, { ...f.threads.get(`agent-${job}`), updatedAt: f.now });
  const db = f.db();
  db.prepare(`INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
    VALUES ('w-test', ?, 'command', 'poll', 'image build', 60, 'watching', 'running', ?, ?)`)
    .run(job, f.now + 2 * min, f.now);
  const check = async (row, state) => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(chiefLine(a), row);
    assert.equal(a.chief.state, state);
    assert.deepEqual([a.runningCount, a.waitingCount], row === "running" ? [1, 0] : [0, 0]);
    assert.equal(a.stuck.some((s) => s.taskId === job && s.kind === "past-usual"), row === "stuck");
  };
  await check("running", "running");
  db.prepare("UPDATE watches SET eta_at=? WHERE id='w-test'").run(f.now + 60 * min);
  f.set(f.now + 30 * min);
  await check("running", "running");
  // Only 10 min past ETA: not stuck yet.
  f.set(f.now + 40 * min);
  await check("running", "running");
  // 20 min past ETA, agent mid-turn: still running, not stuck.
  f.agent(job, "active");
  f.set(f.now + 10 * min);
  await check("running", "running");
  // Agent idle and quiet >= 15 min, watch >= 15 min past ETA: stuck with plain-word reason.
  f.threads.set(`agent-${job}`, { ...makeThreadResponse({ id: `agent-${job}`, status: "idle" }), updatedAt: f.now - 20 * min });
  f.set(f.now + 3 * 60 * min);
  await check("stuck", "stalled");
  const stuckText = (await f.attention()).stuck.find((s) => s.taskId === job)?.text ?? "";
  assert.match(stuckText, /watch for image build is .+ past its estimate with no activity for/);
  db.prepare("UPDATE watches SET eta_at=? WHERE id='w-test'").run(f.now + 30 * min);
  await check("running", "running");
  db.prepare("UPDATE watches SET phase='finished'").run();
  db.prepare("UPDATE tasks SET waiting_for='the Chief', waiting_since=? WHERE id=?").run(f.now, job);
  f.agent(job, "active");
  f.set(f.now + 5 * min);
  await check("running", "running");
});

test("a direct lead watch runs on time, becomes stuck past its ETA, and recovers", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("wait-direct");
  const db = f.db();
  db.prepare(`INSERT INTO watches (id, task_id, thread_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
    VALUES ('w-direct', ?, ?, 'command', 'poll', 'test run', 60, 'watching', 'running', ?, ?)`)
    .run(`o-${g.id}`, g.lead, f.now + 30 * min, f.now);
  const check = async (row, state) => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(stateLine(g.id, a), row);
    assert.equal(a.goals[0].state, state);
    assert.deepEqual([a.runningCount, a.waitingCount], [0, 0]);
    assert.equal(a.stuck.some((s) => s.key === `g${g.id}-watch-overdue`), row === "stuck");
  };
  await check("running", "running");
  db.prepare("UPDATE watches SET task_id=NULL, eta_at=?").run(f.now + min);
  await check("running", "running");
  f.set(f.now + 3 * 60 * min);
  await check("stuck", "stalled");
  db.prepare("UPDATE watches SET eta_at=?").run(f.now + 30 * min);
  await check("running", "running");
  db.prepare("UPDATE watches SET phase='finished'").run();
  await check("idle", "idle");
});

test("an approval step and an independent planned watch both count as running", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("mixed-wait");
  const job = f.task({ title: "Measure speed", status: "running", goal: g.id, started: f.now });
  const db = f.db();
  db.prepare(`INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
    VALUES ('w-long', ?, 'command', 'poll', 'cluster', 60, 'watching', 'running', ?, ?)`)
    .run(job, f.now + 30 * min, f.now);
  db.prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('bench', 'thr_measure', ?, 'Start the test', 'scope', 'pending', ?)`).run(job, f.now);
  let a = await f.attention();
  assert.deepEqual([stateLine(g.id, a), a.runningCount, a.waitingCount], ["running", 1, 0]);
  f.reviewer(f.task({ title: "Check the chart", status: "review", goal: g.id }));
  f.set(f.now + 30 * min);
  a = await f.attention();
  assert.deepEqual([stateLine(g.id, a), a.runningCount, a.waitingCount], ["running", 2, 0]);
});

/** A goal with one job whose agent is at rest, and the critic's desk. */
async function restingJob(t) {
  const f = await fixture(t);
  const g = await f.addGoal("asks-the-critic");
  const job = f.task({ title: "Change the setting", status: "running", goal: g.id, agent: "idle", started: f.now });
  f.db().prepare("UPDATE specialists SET desk_thread_id='critic' WHERE handle='critic'").run();
  const critic = (status) => f.threads.set("critic", makeThreadResponse({ id: "critic", status }));
  critic("idle");
  const line = async () => {
    f.set(f.now + 10_000);
    return stateLine(g.id, await f.attention());
  };
  return { f, g, job, critic, line };
}

async function recentCriticDelivery(f) {
  const at = f.now;
  f.set(at - 1000);
  f.db().prepare("INSERT INTO chief_inbox (at, text, recipient, urgent) VALUES (?, 'earlier', 'critic', 1)").run(f.now);
  const service = f.host.harness.behavior.runService("mailboxes");
  await new Promise((resolve) => setTimeout(resolve, 50));
  service.controller.abort();
  await service.done;
  assert.equal(f.db().prepare("SELECT COUNT(*) n FROM chief_inbox WHERE text = 'earlier'").get().n, 0);
  f.set(at);
}

test("a sign-off in the critic's two-minute delivery gap is idle until it can send", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("finished-demo");
  const db = f.db();
  db.prepare("UPDATE specialists SET desk_thread_id='critic' WHERE handle='critic'").run();
  f.threads.set("critic", makeThreadResponse({ id: "critic", status: "idle" }));
  f.set(f.now + 5000);
  await recentCriticDelivery(f);
  const start = f.now;
  const line = async () => stateLine(g.id, await f.attention());
  assert.equal(await line(), "idle");
  await f.ok(["done", "--summary", "All checks passed", "--for-user", "The demo works."], g.lead);
  assert.ok(db.prepare("SELECT 1 FROM chief_inbox WHERE recipient='critic' AND urgent AND text LIKE 'SIGN-OFF NEEDED%'").get());
  f.set(start + 100_000);
  assert.equal(await line(), "idle", "the critic cannot receive the request yet");
  f.set(start + 118_999);
  assert.equal(await line(), "idle");
  f.set(start + 119_000);
  assert.equal(await line(), "running", "the urgent message can now send");
});

test("a rate-limited approval counts an active critic and an eligible send", async (t) => {
  const { f, job, critic, line } = await restingJob(t);
  await recentCriticDelivery(f);
  f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('bench', ?, ?, 'Change the setting', 'scope', 'pending', ?)`).run(`agent-${job}`, job, f.now);
  f.db().prepare("INSERT INTO chief_inbox (at, task_id, text, recipient, urgent) VALUES (?, ?, 'APPROVAL requested', 'critic', 1)").run(f.now, job);
  assert.equal(await line(), "idle");
  critic("active");
  assert.equal(await line(), "running");
  critic("idle");
  assert.equal(await line(), "idle");
  f.host.harness.sdk.stub("threads.queuedMessages.list", async () => [{ state: "queued", waitingOn: null }]);
  f.threads.set("critic", { ...f.threads.get("critic"), queuedMessageCount: 1 });
  assert.equal(await line(), "running", "a native queue can still drain during the gap");
  critic("idle");
  f.set(f.now + 80_000);
  assert.equal(await line(), "running", "the gap ended");
});

test("an approval request keeps its row running while the critic checks it, not while it only waits", async (t) => {
  const { f, g, job, critic, line } = await restingJob(t);
  const id = Number(f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('bench', ?, ?, 'Change the setting', 'scope', 'pending', ?)`).run(`agent-${job}`, job, f.now).lastInsertRowid);
  assert.equal(await line(), "idle", "nobody is at work on it");
  critic("active");
  assert.equal(await line(), "running", "the critic is checking it");
  // At rest, stopped, failed or gone: the row never stays running for a request nobody is checking.
  for (const status of ["idle", "error"]) {
    critic(status);
    assert.equal(await line(), "idle", `critic ${status}`);
  }
  f.threads.delete("critic");
  assert.equal(await line(), "idle", "the critic's conversation is gone");
  critic("idle");
  f.db().prepare("INSERT INTO chief_inbox (at, task_id, text, recipient, urgent) VALUES (?, ?, 'APPROVAL requested', 'critic', 1)").run(f.now, job);
  assert.equal(await line(), "running", "the request is queued for the critic");
  f.db().prepare("DELETE FROM chief_inbox").run();
  assert.equal(await line(), "idle");
  // Once the user has the question, the critic's other work is not work on it.
  f.db().prepare(`INSERT INTO approval_questions (approval_id, thread_id, action, question, registered_at, registered_after_seq, shown_seq, shown_at)
    VALUES (?, ?, 'Change the setting', 'May we change it?', ?, 1, 10, ?)`).run(id, g.lead, f.now, f.now);
  critic("active");
  assert.equal(await line(), "needs you");
  assert.equal((await f.attention()).runningCount, 0);
  f.db().prepare("UPDATE approval_questions SET answered_seq=11 WHERE approval_id=?").run(id);
  assert.equal(await line(), "running", "the critic checks the user's answer");
  f.db().prepare("UPDATE specialists SET enabled=0 WHERE handle='critic'").run();
  assert.equal(await line(), "idle", "without a critic only the lead decides");
});

test("a job that asks the critic for a review keeps its row running while the critic answers", async (t) => {
  const { f, job, critic, line } = await restingJob(t);
  assert.equal(await line(), "idle");
  await f.ok(["ask", "@critic", "Please review the timer change. Can I publish it?"], `agent-${job}`);
  critic("active");
  assert.equal(await line(), "running");
  critic("idle");
  assert.equal(await line(), "idle");
});

/** End a conversation's turn, as bb reports it. */
async function endTurn(f, id, event = "thread.idle", status = "idle") {
  const thread = { ...f.threads.get(id), status, updatedAt: f.now };
  f.threads.set(id, thread);
  await f.host.harness.behavior.emitThreadEvent(event, event === "thread.failed" ? { thread, error: "The model stopped" } : { thread, lastAssistantText: null });
}

test("a turn that ends turns its row idle within two seconds by itself, and a failed turn at once", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("quick-idle");
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active" });
  await f.host.harness.behavior.emitThreadEvent("thread.active", { thread: f.threads.get(g.lead) });
  const line = async () => stateLine(g.id, await f.attention());
  f.set(f.now + 5000);
  assert.equal(await line(), "running");
  await endTurn(f, g.lead);
  assert.equal(await line(), "running", "the short grace between turns");
  const signals = () => f.host.harness.inspection.realtimeSignals.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const before = signals(), from = performance.now();
  f.set(f.now + 1500);
  while (signals() === before && performance.now() - from < 3000) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(signals() > before && performance.now() - from < 2000, "open pages are told when the grace ends, without a poll");
  assert.equal(await line(), "idle");

  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active" });
  await f.host.harness.behavior.emitThreadEvent("thread.active", { thread: f.threads.get(g.lead) });
  assert.equal(await line(), "running");
  await endTurn(f, g.lead, "thread.failed", "error");
  assert.equal(await line(), "stuck", "no grace after a failure");
});

test("an agent's turn that ends without a report leaves its job idle, and a reviewer's too", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("agent-rest");
  const job = f.task({ title: "Build the demo", status: "running", assignee: "ops", goal: g.id, started: f.now });
  const line = async () => { f.set(f.now + 3000); return stateLine(g.id, await f.attention()); };
  assert.equal(await line(), "running");
  f.db().prepare("UPDATE tasks SET waiting_for=?, waiting_since=? WHERE id=?").run(`O-${g.id}'s lead`, f.now, job);
  await endTurn(f, `agent-${job}`);
  assert.equal(await line(), "idle", "it asked a question and the lead is at rest");
  f.db().prepare("INSERT INTO chief_inbox (task_id, text, at, recipient, urgent) VALUES (?, 'Which image?', ?, ?, 1)").run(job, f.now, `goal:${g.id}`);
  assert.equal(await line(), "running", "an urgent message is about to wake the lead");
  f.db().prepare("DELETE FROM chief_inbox").run();
  assert.equal(await line(), "idle");
  f.db().prepare("UPDATE tasks SET status='review', waiting_for=NULL WHERE id=?").run(job);
  f.reviewer(job);
  assert.equal(await line(), "running");
  f.reviewer(job, "idle");
  assert.equal(await line(), "idle");
});

test("an overtaken request reuses the fresh picture without a third build", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("two-pages");
  const first = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let reads = 0;
  f.host.harness.sdk.stub("threads.get", async ({ threadId }) => {
    const thread = f.threads.get(threadId);
    if (threadId === g.lead && ++reads === 1) {
      first.resolve();
      await resume.promise;
    }
    return thread;
  });
  const slow = f.attention();
  await first.promise;
  f.set(f.now + 5000);
  await failingReads(f).turn(g.lead, "active");
  const fresh = await f.attention();
  resume.resolve();
  assert.equal(stateLine(g.id, fresh), "running");
  assert.deepEqual(await slow, fresh);
  assert.equal(reads, 2);
});

test("job history is reused while the database is unchanged and re-read after a write or window expiry", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("shared-estimates");
  const finishedAt = f.now - 10 * 60_000;
  for (let i = 0; i < 3; i++) {
    f.task({ title: `Build past ${i}`, status: "done", assignee: "ops", goal: g.id, started: finishedAt - 5 * 60_000, finished: finishedAt });
  }
  for (const title of ["Build the demo", "Build the example", "Build the docs"]) {
    f.task({ title, status: "running", assignee: "ops", goal: g.id });
  }
  const db = f.db();
  const prepare = db.prepare.bind(db);
  let history = 0;
  t.mock.method(db, "prepare", (sql) => {
    if (sql.includes("finished_at - started_at")) history++;
    return prepare(sql);
  });
  await f.attention();
  assert.equal(history, 1);
  f.set(f.now + 2100);
  await f.attention();
  assert.equal(history, 1);
  // A database write invalidates the cached history immediately.
  f.task({ title: "Build fresh", status: "done", assignee: "ops", goal: g.id, started: f.now - 60_000, finished: f.now });
  f.set(f.now + 2100);
  await f.attention();
  assert.equal(history, 2);
  // Crossing the 60-day history cutoff invalidates without any write.
  f.set(finishedAt + 60 * 24 * 3600_000 + 1);
  await f.attention();
  assert.equal(history, 3);
});

test("shared Board.list, Team and Watch snapshots reuse across RPCs and invalidate on writes and time cutoffs", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("cache-check");
  const doneAt = f.now - 1000;
  const oldTask = f.task({ title: "Finished work", status: "done", assignee: "ops", goal: g.id, finished: doneAt });
  const running = f.task({ title: "Live work", status: "running", assignee: "ops", goal: g.id });
  const watchEta = f.now + 60_000;
  f.db().prepare(
    `INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
     VALUES ('w-cache', ?, 'command', 'echo ok', 'demo wait', 60, 'watching', 'waiting', ?, ?)`,
  ).run(running, watchEta, f.now - 10_000);

  const db = f.db();
  const prepare = db.prepare.bind(db);
  let taskScans = 0;
  let specScans = 0;
  t.mock.method(db, "prepare", (sql) => {
    if (sql.includes("SELECT * FROM tasks WHERE (status NOT IN ('done','cancelled')")) taskScans++;
    if (sql.includes("SELECT * FROM specialists ORDER BY handle")) specScans++;
    return prepare(sql);
  });

  await f.attention();
  assert.equal(taskScans, 1);
  assert.equal(specScans, 1);
  // board and dashboard reuse the same cached snapshots without re-scanning tasks or specialists.
  const b1 = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  await f.host.harness.behavior.callRpc("dashboard", null);
  assert.equal(taskScans, 1);
  assert.equal(specScans, 1);
  assert.equal(b1.tasks.find((x) => x.id === running).activeWatches, 1);
  assert.ok(b1.tasks.some((x) => x.id === oldTask));

  // Direct SQL write invalidates Board and Team caches immediately.
  db.prepare("UPDATE tasks SET title = 'Renamed live work' WHERE id = ?").run(running);
  const b2 = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  assert.equal(taskScans, 2);
  assert.equal(b2.tasks.find((x) => x.id === running).title, "Renamed live work");

  // Crossing the 14-day archive cutoff drops finished work without any write.
  f.set(doneAt + 14 * 24 * 3600_000);
  const b4 = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  assert.equal(taskScans, 3);
  assert.ok(!b4.tasks.some((x) => x.id === oldTask));

  // Moving the clock backward invalidates the snapshot even when nextExpiryAt is Infinity.
  f.set(doneAt + 1000);
  const b5 = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  assert.equal(taskScans, 4);
  assert.ok(b5.tasks.some((x) => x.id === oldTask));
});

test("snapshots never reuse uncommitted transaction state after rollback", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("rollback-check");
  const job = f.task({ title: "Running job", status: "running", assignee: "ops", goal: g.id });
  const db = f.db();

  const beforeBoard = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  const beforeTeam = await f.host.harness.behavior.callRpc("team_list", null);
  const beforeWatches = await f.host.harness.behavior.callRpc("watches_list", { includeFinished: false });
  assert.equal(beforeBoard.tasks.find((x) => x.id === job).status, "running");
  assert.equal(beforeTeam.specialists.find((s) => s.handle === "ops").running, 1);
  assert.equal(beforeWatches.watches.length, 0);

  db.exec("BEGIN");
  try {
    db.prepare("UPDATE tasks SET status = 'needs_you' WHERE id = ?").run(job);
    db.prepare(
      `INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
       VALUES ('w-tx', ?, 'command', 'echo ok', 'tx wait', 60, 'watching', 'waiting', ?, ?)`,
    ).run(job, f.now + 60_000, f.now);
    assert.equal(db.inTransaction, true);
    const txBoard = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
    const txTeam = await f.host.harness.behavior.callRpc("team_list", null);
    const txWatches = await f.host.harness.behavior.callRpc("watches_list", { includeFinished: false });
    assert.equal(txBoard.tasks.find((x) => x.id === job).status, "needs_you");
    assert.equal(txTeam.specialists.find((s) => s.handle === "ops").running, 0);
    assert.equal(txWatches.watches.length, 1);
  } finally {
    db.exec("ROLLBACK");
  }
  assert.equal(db.inTransaction, false);

  // After rollback, committed state must be served immediately without another write.
  const afterBoard = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  const afterTeam = await f.host.harness.behavior.callRpc("team_list", null);
  const afterWatches = await f.host.harness.behavior.callRpc("watches_list", { includeFinished: false });
  assert.equal(afterBoard.tasks.find((x) => x.id === job).status, "running");
  assert.equal(afterTeam.specialists.find((s) => s.handle === "ops").running, 1);
  assert.equal(afterWatches.watches.length, 0);
});

test("large-board (>=8 rows), task_get, filtered list, finished-watch 24h drop, and external connection writes invalidate snapshots", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("large-board-cache");
  const parent = f.task({ title: "Parent job", status: "running", assignee: "ops", goal: g.id });
  const childForList = f.task({ title: "Child watched for board list", status: "running", assignee: "ops", goal: g.id });
  const childForGet = f.task({ title: "Child watched for task_get", status: "running", assignee: "ops", goal: g.id });
  const childForFilter = f.task({ title: "Child watched for filtered list", status: "running", assignee: "ops", goal: g.id });
  f.db().prepare("UPDATE tasks SET parent_id = ? WHERE id IN (?, ?, ?)").run(parent, childForList, childForGet, childForFilter);
  for (let i = 0; i < 6; i++) f.task({ title: `Extra job ${i}`, status: "ready", assignee: "ops", goal: g.id });

  const eta1 = f.now + 60_000;
  const eta2 = f.now + 120_000;
  const eta3 = f.now + 180_000;
  const finWatchAt = f.now - 10_000;
  f.db().prepare(
    `INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
     VALUES ('w-big-1', ?, 'command', 'echo ok', 'wait 1', 60, 'watching', 'waiting', ?, ?)`,
  ).run(childForList, eta1, f.now - 10_000);
  f.db().prepare(
    `INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
     VALUES ('w-big-2', ?, 'command', 'echo ok', 'wait 2', 60, 'watching', 'waiting', ?, ?)`,
  ).run(childForGet, eta2, f.now - 10_000);
  f.db().prepare(
    `INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
     VALUES ('w-big-3', ?, 'command', 'echo ok', 'wait 3', 60, 'watching', 'waiting', ?, ?)`,
  ).run(childForFilter, eta3, f.now - 10_000);
  f.db().prepare(
    `INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, last_change_at, created_at)
     VALUES ('w-fin-24h', ?, 'command', 'echo ok', 'finished wait', 60, 'finished', 'done', ?, ?)`,
  ).run(parent, finWatchAt, f.now - 20_000);

  const board = await f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  assert.ok(board.tasks.length >= 8);
  assert.equal(board.tasks.find((x) => x.id === childForList).waitingOn, "wait 1 · waiting");
  f.set(eta2 + 1);
  const detail = await f.host.harness.behavior.callRpc("task_get", { id: childForGet });
  assert.equal(detail.watches[0].overdue, true);
  const filtered = await f.host.harness.behavior.callRpc("task_get", { id: parent });
  assert.equal(filtered.children.find((x) => x.id === childForFilter).waitingOn, "wait 3 · waiting");

  // Watches.list({ includeFinished: false }) drops finished watches at the 24-hour boundary without writes.
  const w0 = await f.host.harness.behavior.callRpc("watches_list", { includeFinished: false });
  assert.ok(w0.watches.some((w) => w.id === "w-fin-24h"));
  f.set(finWatchAt + 24 * 3600_000);
  const w1 = await f.host.harness.behavior.callRpc("watches_list", { includeFinished: false });
  assert.ok(!w1.watches.some((w) => w.id === "w-fin-24h"));

  // dbGeneration pragma_data_version detects writes from a separate SQLite connection.
  const require = createRequire(import.meta.url);
  const Database = require("better-sqlite3");
  const root = await mkdtemp(join(tmpdir(), "bb-ext-conn-"));
  const dbPath = join(root, "shared.db");
  const db1 = new Database(dbPath);
  const host2 = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_ext", name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }),
        spawn: async ({ title }) => makeThreadResponse({ id: "thr_ext", status: "idle", title }),
        update: async () => {}, send: async () => {}, archive: async () => {}, stop: async () => {},
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] }, promptHistory: async () => [],
        interactions: { list: async () => [] }, queuedMessages: { list: async () => [] },
      },
    },
  });
  host2.bb.storage.database = () => db1;
  t.after(async () => {
    await host2.harness.lifecycle.dispose();
    db1.close();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host2.bb);
  db1.prepare(
    `INSERT INTO tasks (id, seq, kind, title, brief, status, priority, review_mode, position, created_at, updated_at)
     VALUES ('ext-job', 1, 'task', 'Before external write', '', 'ready', 'normal', 'agent', 1, ?, ?)`,
  ).run(f.now, f.now);
  const ext0 = await host2.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  assert.equal(ext0.tasks.find((x) => x.id === "ext-job").title, "Before external write");
  const db2 = new Database(dbPath);
  try {
    db2.prepare("UPDATE tasks SET title = 'After external write' WHERE id = 'ext-job'").run();
  } finally {
    db2.close();
  }
  const ext1 = await host2.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  assert.equal(ext1.tasks.find((x) => x.id === "ext-job").title, "After external write");
});

test("a picture overtaken by a change while it is built is built again", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("overtaken");
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active" });
  f.set(f.now + 5000);
  const get = f.threads.get.bind(f.threads);
  let failing = true;
  // The lead's turn fails just after the picture read it as active.
  f.threads.get = (id) => {
    const thread = get(id);
    if (id === g.lead && failing) {
      failing = false;
      queueMicrotask(() => void endTurn(f, g.lead, "thread.failed", "error"));
    }
    return thread;
  };
  assert.equal(stateLine(g.id, await f.attention()), "stuck");
});

test("a watch for files on this machine ends as soon as they exist, and a pipeline is checked every 15 seconds", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("file-watch");
  const root = await mkdtemp(join(tmpdir(), "bb-local-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const job = f.task({ title: "Build the demo", status: "running", agent: "idle", assignee: "ops", goal: g.id, started: f.now });
  f.db().prepare(`INSERT INTO watches (id, task_id, kind, target, label, until_re, interval_sec, phase, state, eta_at, next_check_at, created_at)
    VALUES ('w-files', ?, 'files', ?, 'build output', '1', 300, 'watching', '0 files', ?, ?, ?)`)
    .run(job, `local:${join(root, "*.done")}`, f.now + 60 * min, f.now + 5 * min, f.now);
  const phase = () => f.db().prepare("SELECT phase FROM watches WHERE id='w-files'").get().phase;
  const look = async () => {
    const service = f.host.harness.behavior.runService("local-file-watcher");
    for (let i = 0; i < 150 && phase() === "watching"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    service.controller.abort();
    await service.done?.catch?.(() => {});
  };
  await look();
  assert.equal(phase(), "watching", "nothing there yet");
  assert.equal(stateLine(g.id, await f.attention()), "running", "an outside step under a watch");
  await writeFile(join(root, "build.done"), "");
  await look();
  assert.equal(phase(), "finished", "five minutes before its regular check");
  await f.ok(["watch", "https://gitlab.example/group/demo/-/pipelines/7", "--eta", "30m"], g.lead);
  assert.equal(f.db().prepare("SELECT interval_sec AS s FROM watches WHERE kind='pipeline'").get().s, 15);
});

test("the quick look at files never blocks the server, piles up, leaves local folders or skips the wait after an error", async (t) => {
  const f = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "bb-quick-look-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const add = (id, target) => f.db().prepare(`INSERT INTO watches (id, kind, target, label, until_re, interval_sec, phase, state, next_check_at, created_at)
    VALUES (?, 'files', ?, ?, '1', 300, 'watching', '0 files', ?, ?)`).run(id, `local:${target}`, id, f.now + 5 * min, f.now);
  const looked = [];
  let release;
  t.mock.method(fs, "glob", (path) => (async function* () {
    looked.push(path);
    await new Promise((resolve) => { release = resolve; }); // storage that does not answer
  })());
  t.mock.method(fs, "stat", async (path) => { looked.push(path); throw new Error("missing"); });
  const slow = join(root, "*.done");
  add("w-slow", slow);
  add("w-deep", join(root, "**", "done"));
  add("w-other-disk", "/net/storage/run/*.done");
  add("w-outside", join(root, "..", "..", "net", "done"));
  add("w-plain", join(root, "one.done"));
  add("w-failed", join(root, "failed.done"));
  f.db().prepare("UPDATE watches SET error_count=1 WHERE id='w-failed'").run();
  const service = f.host.harness.behavior.runService("local-file-watcher");
  let longest = 0, last = performance.now();
  for (const end = last + 2600; performance.now() < end;) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }
  service.controller.abort();
  release();
  await service.done?.catch?.(() => {});
  assert.ok(longest < 250, `the server kept answering (longest pause ${Math.round(longest)} ms)`);
  assert.equal(looked.filter((p) => p === slow).length, 1, "one look at a time, even when it never answers");
  assert.ok(looked.filter((p) => p === join(root, "one.done")).length >= 2, "a slow watch does not hold up the others");
  assert.deepEqual([...new Set(looked)].sort(), [slow, join(root, "one.done")].sort(), "no ** pattern, other disk or failed check");
});

test("a quick look asks for one early check; if that check fails, the usual wait applies", async (t) => {
  const f = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "bb-quick-once-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const odd = join(root, "a;;b.done"); // the regular check's shell cannot parse this name
  await writeFile(odd, "");
  f.db().prepare(`INSERT INTO watches (id, kind, target, label, until_re, interval_sec, phase, state, next_check_at, created_at)
    VALUES ('w-once', 'files', ?, 'once', '1', 300, 'watching', '0 files', ?, ?)`).run(`local:${odd}`, f.now + 5 * min, f.now);
  const service = f.host.harness.behavior.runService("local-file-watcher");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  service.controller.abort();
  await service.done?.catch?.(() => {});
  const w = f.db().prepare("SELECT phase, error_count AS errors, next_check_at AS next FROM watches WHERE id='w-once'").get();
  assert.deepEqual([w.phase, w.errors, w.next], ["watching", 1, f.now + 5 * min]);
});

/** Reads of some conversations fail while `down` holds their ids. */
function failingReads(f) {
  const get = f.threads.get.bind(f.threads);
  const down = new Set();
  f.threads.get = (id) => { if (down.has(id)) throw Object.assign(new Error("busy"), { status: 503 }); return get(id); };
  const turn = async (id, status, event = status) => {
    const thread = { ...get(id), status, updatedAt: f.now };
    f.threads.set(id, thread);
    await f.host.harness.behavior.emitThreadEvent(`thread.${event}`, { thread, ...(event === "idle" ? { lastAssistantText: null } : {}), ...(event === "failed" ? { error: "stopped" } : {}) });
  };
  const line = async (id, ms = 2100) => { f.set(f.now + ms); return stateLine(id, await f.attention()); };
  return { down, turn, line };
}

test("a conversation that cannot be read for minutes follows its turn events and touches no other row", async (t) => {
  const f = await fixture(t);
  const [mine, other] = [await f.addGoal("unreadable"), await f.addGoal("readable")];
  const job = f.task({ title: "Build the demo", status: "running", assignee: "ops", goal: mine.id });
  const { down, turn, line } = failingReads(f);
  f.set(f.now + 5000);
  assert.equal(await line(mine.id), "running");
  down.add(`agent-${job}`);
  assert.equal(await line(mine.id), "running", "the last good read holds");
  assert.notEqual(await f.host.harness.behavior.callRpc("attention_version", null), (await f.attention()).version, "open pages read again within two seconds");
  await turn(`agent-${job}`, "idle");
  assert.equal(await line(mine.id), "idle", "its turn ended");
  for (let i = 0; i < 5; i++) {
    await turn(other.lead, "active");
    assert.deepEqual([await line(other.id, min), await line(mine.id), await line(null)], ["running", "idle", "idle"]);
    await turn(other.lead, "idle");
    assert.deepEqual([await line(other.id), await line(mine.id)], ["idle", "idle"]);
  }
  f.db().prepare(`INSERT INTO pause_reviews (kind, requester, thread_id, action, reason, created_at, verdict, decided_at, shown_at) VALUES ('decision', 'chief', ?, 'Which image?', 'r', 1, 'allow', 1, 1)`).run(other.lead);
  assert.deepEqual([await line(other.id), await line(mine.id)], ["needs you", "idle"]);
  await turn(`agent-${job}`, "active");
  assert.equal(await line(mine.id), "running", "a new turn started");
  await turn(`agent-${job}`, "error", "failed");
  assert.equal(await line(mine.id), "stuck");
  down.clear();
  assert.equal(await line(mine.id), "stuck");
  assert.equal(await f.host.harness.behavior.callRpc("attention_version", null), (await f.attention()).version, "back to normal");
});

test("a question to the user stays when its conversation cannot be read", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("ask-error");
  const { down, line } = failingReads(f);
  f.db().prepare(`INSERT INTO pause_reviews (kind, requester, thread_id, action, reason, created_at, verdict, decided_at, shown_at) VALUES ('decision', 'chief', ?, 'Which image?', 'r', 1, 'allow', 1, 1)`).run(g.lead);
  down.add(g.lead);
  assert.equal(await line(g.id), "needs you", "never read yet");
  down.clear();
  assert.equal(await line(g.id), "needs you");
  down.add(g.lead);
  assert.equal(await line(g.id, 31_000), "needs you", "a failed read does not close it");
  f.db().prepare("UPDATE pause_reviews SET answered_at = 2").run();
  assert.equal(await line(g.id), "idle", "answered");
});

test("a late or repeated report of a turn's end starts no new grace, also right after a reload", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("twice");
  const { line, turn } = failingReads(f);
  const again = () => f.host.harness.behavior.emitThreadEvent("thread.idle", { thread: f.threads.get(g.lead), lastAssistantText: null });
  f.set(f.now + 5000);
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "idle", updatedAt: f.now - 60_000 });
  await again();
  assert.equal(await line(g.id, 0), "idle", "the first report heard, long after the turn ended");
  await turn(g.lead, "active");
  await turn(g.lead, "idle");
  assert.equal(await line(g.id, 100), "running", "the grace");
  assert.equal(await line(g.id, 1500), "idle");
  await again();
  assert.equal(await line(g.id, 0), "idle");
  const old = f.threads.get(g.lead);
  f.set(f.now + 5000);
  await turn(g.lead, "active");
  await f.host.harness.behavior.emitThreadEvent("thread.idle", { thread: old, lastAssistantText: null });
  assert.equal(await line(g.id, 0), "running", "an older report does not end a newer turn");
});

test("an older failure cannot erase a newer normal end's grace", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("stale-failure");
  const { line, turn } = failingReads(f);
  f.set(f.now + 5000);
  await turn(g.lead, "active");
  await turn(g.lead, "idle");
  const idle = { ...f.threads.get(g.lead) };
  assert.equal(await line(g.id, 100), "running", "newer normal end has grace");
  await f.host.harness.behavior.emitThreadEvent("thread.failed", {
    thread: { ...idle, status: "error", updatedAt: idle.updatedAt - 1000 },
    error: "older failure",
  });
  assert.equal(await line(g.id, 0), "running");
  assert.equal(await line(g.id, 1400), "idle");
});

for (const [name, event, status] of [
  ["idle", "thread.idle", "idle"],
  ["failed", "thread.failed", "error"],
  ["archived", "thread.archived", "idle"],
  ["deleted", "thread.deleted", "idle"],
  ["pending", "interaction.pending", "active"],
]) {
  test(`a newer read does not suppress the worker’s ${name} event`, async (t) => {
    const f = await fixture(t);
    const g = await f.addGoal("probe");
    const job = f.task({ title: "Build the demo", status: "running", assignee: "ops", goal: g.id });
    const w = f.threads.get(`agent-${job}`);
    f.set(f.now + 5000);
    const snap = { ...w, status, updatedAt: f.now };
    // A read receipt advances updatedAt before the handler receives the event.
    f.threads.set(w.id, { ...snap, updatedAt: f.now + 5 });
    f.set(f.now + 10);
    await f.attention();
    await f.host.harness.behavior.emitThreadEvent(event, { thread: snap, interaction: { title: "Allow this check?" }, error: "boom", lastAssistantText: "All finished, see the result." });
    const row = f.db().prepare("SELECT status, silent_stops FROM tasks WHERE id = ?").get(job);
    if (name === "idle") {
      assert.equal(row.silent_stops, 1);
      assert.equal(stateLine(g.id, await f.attention()), "running", "the real end still has grace");
    } else if (name === "pending") {
      assert.ok(f.db().prepare("SELECT 1 FROM task_activity WHERE task_id = ? AND kind = 'question'").get(job));
    } else {
      assert.equal(row.status, "needs_you");
    }
  });
}

test("a deleted worker stops counting as an active answerer even after a newer read receipt", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("waiting-for-answer");
  const worker = f.task({ title: "Check the demo", status: "running", assignee: "ops" });
  const job = f.task({ title: "Write the guide", status: "running", assignee: "writer", goal: g.id, agent: "idle" });
  f.db().prepare("UPDATE tasks SET waiting_for=?, waiting_since=? WHERE id=?").run(`job ${worker}`, f.now, job);
  const { down, line } = failingReads(f);
  const thread = f.threads.get(`agent-${worker}`);
  assert.equal(await line(g.id, 5000), "running");
  down.add(thread.id);
  await f.host.harness.behavior.emitThreadEvent("thread.deleted", {
    thread: { ...thread, updatedAt: thread.updatedAt - 5, deletedAt: f.now },
  });
  assert.equal(await line(g.id), "idle");
});

test("a newer read does not suppress the lead’s question", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("probe-lead");
  const l = f.threads.get(g.lead);
  f.set(f.now + 5000);
  const snap = { ...l, status: "active", updatedAt: f.now };
  f.threads.set(l.id, { ...snap, updatedAt: f.now + 5 });
  f.set(f.now + 10);
  await f.attention();
  const n = () => f.db().prepare("select count(*) c from feed where text like '%blocked on a provider%'").get()?.c;
  assert.equal(n(), 0);
  await f.host.harness.behavior.emitThreadEvent("interaction.pending", { thread: snap, interaction: { title: "Allow this check?" } });
  assert.equal(n(), 1);
});

test("a Ready job reads running for at most a minute unless the dispatcher is still starting others", async (t) => {
  const f = await fixture(t);
  const [slow, next] = [await f.addGoal("slow-start"), await f.addGoal("next-start")];
  const line = async (g) => stateLine(g.id, await f.attention());
  f.set(f.now + 5000);
  f.task({ title: "Second", status: "ready", assignee: "ops", goal: next.id });
  assert.equal(await line(next), "running");
  f.set(f.now + 60_000);
  assert.equal(await line(next), "idle", "no dispatcher started it");
  let release;
  const spawn = new Promise((resolve) => { release = resolve; });
  let first = true;
  f.host.harness.sdk.stub("threads.spawn", async ({ title }) => {
    if (first) { first = false; await spawn; }
    const thread = makeThreadResponse({ id: `thr_new_${title.replace(/\W+/g, "-")}`, status: "idle", title });
    f.threads.set(thread.id, thread);
    return thread;
  });
  f.db().prepare("UPDATE tasks SET position = 1e9 WHERE title = 'Second'").run();
  await f.ok(["add", "First", "--to", "ops", "--goal", `O-${slow.id}`, "--for-user", "Start slowly", "--brief", "x", "--ready"], slow.lead);
  for (let i = 0; first && i < 200; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(first, false, "the first start is under way");
  f.set(f.now + 90_000);
  assert.equal(await line(next), "running", "it is next in the same pass");
  release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  f.set(f.now + 5000);
  assert.equal(await line(next), "idle", "started, and its agent is at rest");
});

test("the picture's version changes with every change and names the picture served", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("versioned");
  const version = () => f.host.harness.behavior.callRpc("attention_version", null);
  const a = await f.attention();
  assert.equal(a.version, await version());
  assert.equal(await version(), await version(), "asking changes nothing");
  await endTurn(f, g.lead);
  assert.notEqual(await version(), a.version);
  assert.equal((await f.attention()).version, await version());
});

test("a cached picture is never served past the moment its grace ends", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("cache-end");
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active" });
  f.set(f.now + 5000);
  await endTurn(f, g.lead);
  const line = async () => stateLine(g.id, await f.attention());
  assert.equal(await line(), "running");
  f.set(f.now + 1499);
  assert.equal((await f.attention()).refreshInMs, 1, "a cached response does not restart the grace");
  assert.equal(await line(), "running");
  f.set(f.now + 1); // the rebuild timer has not fired: it runs on the real clock
  assert.equal(await line(), "idle");
});

/** bb's thread list answers from the same threads as single reads; nothing is sent to the plugin. */
function listedThreads(f, work = new Map()) {
  let calls = 0;
  f.host.harness.sdk.stub("threads.list", async ({ threadIds = [] }) => {
    calls++;
    return threadIds.map((id) => f.threads.get(id)).filter(Boolean).map((x) => ({ ...x, queuedWork: work.get(x.id) ?? "none" }));
  });
  return { work, calls: () => calls };
}

/** One open page: its two-second check against the plugin, with no signal, event or full poll. */
function quietPage(f) {
  let clock = 0, shown;
  const check = createVersionCheck(() => clock, () => false);
  const load = async () => { shown = await f.attention(); };
  return {
    load,
    row: (id) => stateLine(id, shown),
    tick: async () => {
      f.set(f.now + 2000); clock += 2000;
      let pending;
      await check(() => f.host.harness.behavior.callRpc("attention_version", null), () => shown?.version, () => { pending = load(); });
      await pending;
      return Boolean(pending);
    },
  };
}

test("lost grace signal after the first refresh does not leave a quiet page running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  listedThreads(f);
  const g = await f.addGoal("quiet-page");
  f.set(f.now + 5000);
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active", updatedAt: f.now });
  let shown = await f.attention();
  const start = f.now;
  const check = createVersionCheck(() => f.now - start, () => false);
  const states = () => [stateLine(g.id, shown), shown.goals[0].state];
  await endTurn(f, g.lead);
  f.set(start + 180);
  shown = await f.attention();
  assert.deepEqual(states(), ["running", "running"]);
  assert.equal(shown.refreshInMs, 1320);
  const reads = [];
  const subscribe = () => schedulePictureRefresh(shown, () => reads.push(f.attention()));
  const cleanups = [subscribe(), subscribe(), subscribe()];
  f.set(start + 1400);
  t.mock.timers.tick(1220);
  await check(() => f.host.harness.behavior.callRpc("attention_version", null), () => shown.version, () => assert.fail("version still current"));
  assert.equal(reads.length, 0);
  // No more signals. One page timer refreshes all three readers before the next version check at +3400.
  f.set(start + 1950);
  t.mock.timers.tick(550);
  assert.equal(reads.length, 1);
  shown = await reads[0];
  cleanups.forEach((stop) => stop());
  f.set(start + 2100);
  assert.deepEqual(states(), ["idle", "idle"], "lead and goal");
});

test("a replacement picture cancels the shared recheck and steady work never schedules one", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = picture([], { refreshInMs: 300 });
  const calls = [];
  const stop = [1, 2, 3].map((id) => schedulePictureRefresh(old, () => calls.push(id)));
  stop.forEach((off) => off());
  schedulePictureRefresh(picture([goal({ state: "running" })]), () => calls.push(4));
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, []);
  const next = picture([], { refreshInMs: 100 });
  const leave = schedulePictureRefresh(next, () => calls.push(5));
  const finish = schedulePictureRefresh(next, () => calls.push(6));
  leave();
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, [6], "one remaining reader refreshes once");
  finish();
});

test("an open page follows a manual lead rename and falls back when the thread disappears", async (t) => {
  const f = await fixture(t);
  listedThreads(f);
  const g = await f.addGoal("original");
  const page = quietPage(f);
  const board = () => f.host.harness.behavior.callRpc("board", { includeArchived: false, compact: true });
  await page.load();
  f.threads.get(g.lead).title = "Manual name";
  assert.equal(await page.tick(), true);
  assert.equal((await f.attention()).goals[0].leadTitle, "Manual name");
  const shown = await board();
  assert.equal(shown.goals[0].title, "Manual name");
  assert.equal(shown.tasks.find(t => t.id === shown.goals[0].planTaskId).title, "Manual name");
  assert.equal(await page.tick(), false);
  f.threads.delete(g.lead);
  assert.equal((await board()).goals[0].title, "original");
});

test("a turn end or start bb never reported to the plugin shows at the next two-second check", async (t) => {
  for (const role of ["worker", "reviewer", "lead"]) {
    const f = await fixture(t);
    const { calls } = listedThreads(f);
    const g = await f.addGoal(`missed-${role}`);
    let id = g.lead;
    if (role !== "lead") {
      const job = f.task({ title: "Build the demo", status: role === "worker" ? "running" : "review", assignee: "ops", goal: g.id });
      id = `thr_${role}`;
      f.db().prepare(`UPDATE tasks SET ${role === "worker" ? "thread_id" : "reviewer_thread_id"} = ? WHERE id = ?`).run(id, job);
    }
    const put = (status) => f.threads.set(id, { ...(f.threads.get(id) ?? makeThreadResponse({ id })), status, updatedAt: f.now });
    put("active");
    const page = quietPage(f);
    f.set(f.now + 5000);
    await page.load();
    assert.equal(page.row(g.id), "running", role);
    assert.equal(await page.tick(), false, "nothing changed: the page keeps its picture");
    put("idle"); // the host event is lost
    assert.equal(await page.tick(), true, `${role}: found without an event or a signal`);
    assert.equal(page.row(g.id), "idle", role);
    assert.equal(await page.tick(), false, "found once");
    put("active");
    await page.tick();
    assert.equal(page.row(g.id), "running", `${role}: a missed start too`);
    const before = calls();
    f.set(f.now + 2000);
    await Promise.all(Array.from({ length: 8 }, () => f.host.harness.behavior.callRpc("attention_version", null)));
    assert.equal(calls(), before + 1, "open pages share one read");
  }
});

test("a turn end the plugin heard of shows at the next check when the page's signal is lost", async (t) => {
  const f = await fixture(t);
  f.host.harness.sdk.stub("threads.list", async () => { throw new Error("busy"); }); // the event alone must do
  const g = await f.addGoal("lost-signal");
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active", updatedAt: f.now });
  const page = quietPage(f);
  f.set(f.now + 5000);
  await page.load();
  assert.equal(page.row(g.id), "running");
  await endTurn(f, g.lead);
  assert.equal(await page.tick(), true);
  assert.equal(page.row(g.id), "idle");
});

test("a check that sees a turn end before its event arrives keeps the same grace, with no flicker", async (t) => {
  const f = await fixture(t);
  listedThreads(f);
  const g = await f.addGoal("early-look");
  const version = () => f.host.harness.behavior.callRpc("attention_version", null);
  const line = async () => stateLine(g.id, await f.attention());
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "active", updatedAt: f.now });
  f.set(f.now + 5000);
  assert.equal(await line(), "running");
  const ended = { ...f.threads.get(g.lead), status: "idle", updatedAt: f.now };
  f.threads.set(g.lead, ended);
  await version();
  assert.equal(await line(), "running", "within the grace");
  f.set(f.now + 1000);
  await f.host.harness.behavior.emitThreadEvent("thread.idle", { thread: ended, lastAssistantText: null });
  assert.equal(await line(), "running");
  f.set(f.now + 500);
  assert.equal(await line(), "idle");
});

test("only a queued message bb will send by itself keeps an idle Chief or lead running", async (t) => {
  const f = await fixture(t);
  const { work } = listedThreads(f);
  const g = await f.addGoal("queued-row");
  const { threadId: chief } = await f.host.harness.behavior.callRpc("chief_open", null);
  const page = quietPage(f);
  await page.load();
  const queues = new Map();
  f.host.harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }) => queues.get(threadId) ?? []);
  for (const id of [chief, g.lead]) {
    for (const [name, message, expected] of [
      ["scheduled", { state: "scheduled", waitingOn: { kind: "time" } }, "idle"],
      ["superseded", { state: "waiting", waitingOn: { kind: "superseded" } }, "idle"],
      ["draining", { state: "queued", waitingOn: null }, "running"],
    ]) {
      queues.set(id, [message]);
      work.set(id, "waiting"); // bb's own flag is the same for all three
      f.threads.set(id, { ...f.threads.get(id), status: "idle", queuedMessageCount: 1 });
      await page.tick();
      assert.equal(page.row(id === chief ? null : g.id), expected, `${name} ${id}`);
      queues.set(id, []);
      work.set(id, "none");
      f.threads.set(id, { ...f.threads.get(id), queuedMessageCount: 0 });
      await page.tick();
      assert.equal(page.row(id === chief ? null : g.id), "idle", `${name} gone ${id}`);
    }
  }
});
