import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";
import { chiefRow, chiefStripIssues, shortReason, clockPT, clockSpan, fallbackThreadRow, finishPT, nextFinishWords, runningPhrase, finishedGoalRow, goalDetail, goalRow, jobFinish, jobsTooltip, leadSecondaryRunning, nextExpiry, pictureTimes, rowFor, scheduleExpiry, shortSpan, sidebarClockPT, subscribePeriodicRefresh, viewNow } from "../src/ui/attention-words.ts";
import { plainWait } from "../src/ui/plain.ts";

const pt = (time, day = "15") => Date.parse(`2026-12-${day}T${time}:00-08:00`);
const min = 60_000;
const ID = /\b(?:[ABCGNOPT]-\d+|o-\d+|thr_[a-z0-9_]+)\b/;

test("times are California clock times, with the weekday off today", () => {
  const now = pt("14:00");
  assert.equal(clockPT(pt("18:10"), now), "6:10 PM");
  assert.equal(clockPT(pt("09:00", "16"), now), "Wed 9:00 AM");
  assert.equal(clockPT(pt("09:00", "28"), now), "Dec 28, 9:00 AM");
  assert.equal(sidebarClockPT(pt("18:10"), now), "6:10 PM");
  assert.equal(sidebarClockPT(pt("09:00", "16"), now), "Wed 9:00a");
  assert.equal(sidebarClockPT(pt("09:00", "28"), now), "Dec 28");
  assert.equal(shortSpan(40 * min), "40m");
  assert.equal(shortSpan(5 * 60 * min), "5h");
  assert.equal(shortSpan(3 * 24 * 60 * min), "3d");
});

const goal = (over = {}) => ({
  key: "g1", title: "Qualify the new weights", leadTitle: "app-v2.1", leadThreadId: "thr_lead", state: "idle",
  running: [], nextResultAt: null, doneAt: null, lastUpdateAt: pt("09:00"), nextUpdateAt: null, updateLateMs: 0,
  hold: null, askCount: 0, stuckCount: 0, ...over,
});
const job = (over = {}) => ({ taskId: "soak-1", text: "Soak the candidate", member: "bench", startedAt: pt("13:00"), expectedAt: null, pastMedian: false, overdue: false, waitingOn: null, ...over });
const picture = (goals, over = {}) => ({
  now: pt("14:00"), chief: { threadId: "thr_chief", state: "idle", askCount: 0, running: [] },
  goals, finishedGoals: [], asks: [], stuck: [], runningCount: goals.reduce((n, g) => n + g.running.length, 0), nextResultAt: null, ...over,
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
    assert.equal(goalRow(held, picture([held])).detail.split("\n").at(-1), expected);
    assert.equal(held.hold, hold);
  }
});

test("goal details: exact 7 standardized states, no job count on row (kept in tooltip), glyph only when it means something", () => {
  const running = goal({ state: "running", running: [job({ expectedAt: pt("18:10") })], doneAt: pt("18:10"), nextResultAt: pt("18:10") });
  let a = picture([running]);
  assert.deepEqual([goalRow(running, a).line, goalRow(running, a).glyph?.tone], ["running · ~6:10 PM", "running"]);
  assert.equal(goalRow(running, a).detail, "Soak the candidate", "one task: the row already shows its ~6:10 PM");
  const unknown = goal({ state: "running", running: [job(), job({ taskId: "b" })] });
  const unknownRow = goalRow(unknown, picture([unknown]));
  assert.equal(unknownRow.line, "running", "no job count on the row");
  assert.equal(unknownRow.detail, "  • Soak the candidate\n  • Soak the candidate", "the bullets carry the count; no header alone");
  const you = goal({ state: "needs-you", askCount: 2 });
  assert.equal(goalRow(you, picture([you])).line, "needs you · 2");
  const late = goal({ state: "stalled", updateLateMs: 8 * 60 * min });
  const lateRow = goalRow(late, picture([late]));
  assert.deepEqual([lateRow.line, lateRow.glyph?.tone], ["stalled", "error"]);
  assert.match(lateRow.detail, /Update 8 h late/, "tooltip explains why stalled");
  const idleGoal = goal({ lastUpdateAt: pt("09:00") });
  assert.deepEqual([goalRow(idleGoal, picture([idleGoal])).line, goalRow(idleGoal, picture([idleGoal])).glyph], ["idle", null]);
  const heldRow = goalRow(goal({ state: "idle", hold: "pause until the next build" }), picture([]));
  assert.deepEqual([heldRow.line, heldRow.glyph], ["idle", null], "held goal with no activity shows idle");
  assert.match(heldRow.detail, /Paused by you: pause until the next build/, "tooltip keeps user pause quote");
  const doneGoal = { key: "g16", title: "search-v1", leadTitle: "search-v1", leadThreadId: "thr_done", finishedAt: pt("12:00"), note: "Met" };
  const donePic = picture([idleGoal], { finishedGoals: [doneGoal] });
  assert.deepEqual([rowFor("thr_done", donePic).line, rowFor("thr_done", donePic).glyph], ["finished", null]);
  assert.equal(finishedGoalRow(doneGoal, pt("14:00")).detail, "Finished at 12:00 PM");
  assert.equal(rowFor("thr_other", donePic), null, "non-team threads stay blank");
  assert.equal(chiefRow(picture([])).line, "idle", "nothing running outside goals: Chief row says idle");
  assert.equal(jobFinish(job({ pastMedian: true }), pt("14:00")), "", "no estimate: nothing");
  assert.equal(jobFinish(job({ overdue: true, pastMedian: true }), pt("14:00")), "stalled");
  const longActive = goal({ state: "running", running: [job({ pastMedian: true })] });
  const longRow = goalRow(longActive, picture([longActive]));
  assert.deepEqual([longRow.line, longRow.tone, longRow.glyph?.tone], ["running", "running", "running"]);
  assert.doesNotMatch(longRow.detail, /slower|longer than usual|no estimate/);
  const nextDay = goal({ state: "running", running: [job({ expectedAt: pt("09:00", "16") }), job({ taskId: "b", expectedAt: pt("09:00", "16") })], doneAt: pt("09:00", "16"), nextResultAt: pt("09:00", "16") });
  assert.equal(goalRow(nextDay, picture([nextDay])).line, "running · ~Wed 9:00a");
  const stalled = goal({ state: "stalled", stuckCount: 1, running: [job({ overdue: true, pastMedian: true })] });
  const stalledPic = picture([stalled], { stuck: [{ key: "g1-soak-1", kind: "past-usual", text: "app-v2.1: Soak has run 5 h, longer than any similar job, with no recent activity", threadId: null, taskId: "soak-1", goalKey: "g1" }] });
  assert.deepEqual(
    [goalRow(stalled, stalledPic).line, goalRow(stalled, stalledPic).glyph?.tone],
    ["stalled", "error"],
  );
  assert.match(goalRow(stalled, stalledPic).detail, /longer than any similar job/);
  const failedGoal = goal({ state: "failed", stuckCount: 1 });
  const failedPic = picture([failedGoal], { stuck: [{ key: "g1-err-soak-1", kind: "errored", text: "app-v2.1: Soak stopped with an error", threadId: "thr_w", taskId: "soak-1", goalKey: "g1" }] });
  assert.deepEqual([goalRow(failedGoal, failedPic).line, goalRow(failedGoal, failedPic).glyph?.icon], ["failed", "CircleX"]);
  assert.match(goalRow(failedGoal, failedPic).detail, /stopped with an error/);
  assert.equal(jobFinish(job({ expectedAt: pt("15:00"), pastMedian: true }), pt("14:00")), "~3:00 PM", "no 'later than usual' padding");
  for (const g of [running, unknown, longActive, nextDay]) assert.doesNotMatch(goalRow(g, picture([g])).line, /slower|estimate|\bjob\b/);
});

test("a waiting goal or Chief says what it waits for: the lead's reason, one blocker, or several on hover", () => {
  const now = pt("17:40", "22");
  // The lead's own goal wait: the reason in short form, the full text on hover.
  const outage = goal({ state: "waiting", leadWaitReason: "Platform outage" });
  const outageRow = goalRow(outage, picture([outage], { now }));
  assert.equal(outageRow.line, "waiting · Platform outage");
  assert.match(outageRow.detail, /Paused by the lead: Platform outage/);
  const long = "The vendor sandbox rejects new test accounts for both demo regions; no restore date yet from the vendor.";
  const vendor = goal({ state: "waiting", leadWaitReason: long, leadThreadId: "thr_vendor" });
  const vendorPic = picture([vendor], { now });
  assert.equal(goalRow(vendor, vendorPic).line, "waiting · The vendor sandbox rejects new test accounts for both demo…");
  assert.ok(goalRow(vendor, vendorPic).detail.includes(long), "the full reason stays on hover");
  assert.equal(shortReason("a".repeat(80), 20), `${"a".repeat(19)}…`, "one long word is cut, never empty");
  assert.equal(goalRow(goal({ state: "waiting", leadWaitReason: "waiting on the sandbox account" }), picture([], { now })).line, "waiting on the sandbox account");
  // The sidebar keeps its one short status word; the reason stays on hover.
  assert.deepEqual(rowFor("thr_vendor", vendorPic), { tone: "waiting", line: "waiting", glyph: null, pause: `Paused by the lead: ${long}` });
  // A user hold is not the lead's wait: no reason on the status line.
  const held = goal({ state: "idle", leadWaitReason: "Platform outage", hold: "standby until the next build" });
  assert.equal(goalRow(held, picture([held], { now })).line, "idle");
  // One blocked job: the goal waits on that job; why it is blocked is on hover.
  const blocked = job({ taskId: "launch", title: "Launch on public App", waitingOn: "a temporary blocker", blocker: "Needs a cluster choice" });
  const launch = goal({ state: "waiting", running: [blocked], leadThreadId: "thr_launch" });
  const launchPic = picture([launch], { now });
  const launchRow = goalRow(launch, launchPic);
  assert.equal(launchRow.line, "waiting on Launch on public App");
  assert.match(launchRow.detail, /Launch on public App — blocked: Needs a cluster choice/);
  assert.deepEqual(rowFor("thr_launch", launchPic), { tone: "waiting", line: "waiting", glyph: null });
  assert.equal(jobFinish(blocked, now), "blocked: Needs a cluster choice");
  // Several waits: a count on the line, each job and what it waits on in the hover list.
  const site = job({ taskId: "redeploy", title: "Redeploy staging", waitingOn: "rack9" });
  const both = goal({ state: "waiting", running: [blocked, site], leadThreadId: "thr_both" });
  const bothPic = picture([both], { now });
  assert.equal(goalRow(both, bothPic).line, "2 jobs waiting");
  assert.match(goalRow(both, bothPic).detail, /• Launch on public App — blocked: Needs a cluster choice\n {2}• Redeploy staging — waiting on rack9/);
  // Two distinct blocked jobs with the same title are two waits, not one.
  const twinA = job({ taskId: "launch-a", title: "Launch test", waitingOn: "a temporary blocker", blocker: "Cluster offline" });
  const twinB = job({ taskId: "launch-b", title: "Launch test", waitingOn: "a temporary blocker", blocker: "Pending review" });
  const twins = goal({ state: "waiting", running: [twinA, twinB] });
  const twinsRow = goalRow(twins, picture([twins], { now }));
  assert.equal(twinsRow.line, "2 jobs waiting");
  assert.match(twinsRow.detail, /• Launch test — blocked: Cluster offline\n {2}• Launch test — blocked: Pending review/);
  assert.equal(runningPhrase([twinA, twinB], now), "2 jobs waiting", "the Chief's other-work chip counts them too");
  assert.match(jobsTooltip([twinA, twinB], now), /Cluster offline[\s\S]*Pending review/);
  // Jobs waiting on the same named thing still read as one wait.
  assert.equal(runningPhrase([job({ taskId: "x", waitingOn: "rack9" }), job({ taskId: "y", waitingOn: "rack9" })], now), "waiting on rack9");
  // The lead's reason wins over its jobs' waits; the jobs stay on hover.
  const both2 = goal({ state: "waiting", running: [blocked, site], leadWaitReason: "Platform outage" });
  const both2Row = goalRow(both2, picture([both2], { now }));
  assert.equal(both2Row.line, "waiting · Platform outage");
  assert.match(both2Row.detail, /Redeploy staging — waiting on rack9/);
  // Running, idle, needs-you and stalled words are unchanged.
  assert.equal(goalRow(goal({ state: "running", running: [job({ expectedAt: pt("18:10", "22") })] }), picture([], { now })).line, "running · ~6:10 PM");
  assert.equal(goalRow(goal({ state: "idle", leadWaitReason: "Platform outage", hold: "standby" }), picture([], { now })).line, "idle");
  assert.equal(goalRow(goal({ state: "needs-you", askCount: 1, leadWaitReason: "Platform outage" }), picture([], { now })).line, "needs you");
  assert.equal(goalRow(goal({ state: "stalled", running: [blocked] }), picture([], { now })).line, "stalled");
});

test("words: past times, waiting jobs and Chief counts", () => {
  const now = pt("22:27", "19");
  // 1. A goal whose only job waits on another team's cluster: "waiting on rack9", no finish time.
  const waitJob = job({ taskId: "staging-deploy-job", expectedAt: null, pastMedian: true, waitingOn: "rack9" });
  const waitGoal = goal({ state: "waiting", running: [waitJob] });
  const waitRow = goalRow(waitGoal, picture([waitGoal], { now }));
  assert.equal(waitRow.line, "waiting on rack9");
  assert.equal(waitRow.glyph, null, "no running spinner on a waiting goal");
  assert.equal(jobFinish(waitJob, now), "waiting on rack9");
  assert.doesNotMatch(waitRow.detail, /~\d/, "no time anywhere for a waiting job");
  // Two waiting jobs with different targets: "2 jobs waiting".
  const waitApproval = job({ taskId: "b", waitingOn: "an approval" });
  const multiWait = goal({ state: "waiting", running: [waitJob, waitApproval] });
  assert.equal(goalRow(multiWait, picture([multiWait], { now })).line, "2 jobs waiting");
  // 3. Running jobs with no estimate: "running", never "slower" or a count.
  const ui = goal({ state: "running", running: [job({ pastMedian: true }), job({ taskId: "b", expectedAt: pt("22:40", "19") })] });
  assert.equal(goalRow(ui, picture([ui], { now })).line, "running");
  // Past estimate: a time already gone is never shown, on the row or for the job.
  const past = job({ expectedAt: pt("22:00", "19") });
  assert.equal(jobFinish(past, now), "");
  const pastGoal = goal({ state: "running", running: [past], doneAt: pt("22:00", "19"), nextResultAt: pt("22:00", "19") });
  assert.equal(goalRow(pastGoal, picture([pastGoal], { now })).line, "running");
  // A goal with a working job and a waiting job: priority order picks running with the active finish; tooltip keeps both.
  const mixed = goal({ state: "running", running: [job({ expectedAt: pt("22:40", "19") }), waitJob] });
  const mixedRow = goalRow(mixed, picture([mixed], { now }));
  assert.equal(mixedRow.line, "running · ~10:40 PM");
  assert.doesNotMatch(mixedRow.detail, /tasks running|Running:/, "no header when the list stands alone");
  assert.match(mixedRow.detail, /waiting on rack9/);
  // 4. The Chief counts only jobs not tied to a goal, whatever the goals run.
  const own = job({ taskId: "profile-reset-job", expectedAt: pt("22:40", "19") });
  const a = picture([ui, waitGoal], { now, chief: { threadId: "thr_chief", state: "running", askCount: 0, running: [own] }, runningCount: 4, nextResultAt: pt("22:35", "19") });
  assert.equal(chiefRow(a).line, "running");
  const waitingOnly = picture([], { now, chief: { threadId: "thr_chief", state: "waiting", askCount: 0, running: [waitJob] } });
  assert.deepEqual([chiefRow(waitingOnly).line, chiefRow(waitingOnly).tone], ["waiting", "waiting"]);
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
    return id;
  };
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
  return { host, db, task, addGoal, attention, events, threads, ok, sent, tick, set: (ms) => { now = ms; }, get now() { return now; } };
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
  const g = (lead) => a.goals.find((x) => x.leadThreadId === lead);
  assert.deepEqual([g(app.lead).running[0].expectedAt, g(app.lead).running[0].waitingOn], [null, "a decision"], "a question about the soak is open: no time");
  assert.equal(g(app.lead).running[0].text, "Soak the candidate for an hour");
  assert.equal(g(svc.lead).running[0].expectedAt, null, "fewer than 3 similar jobs: no estimate");
  assert.equal(g(app.lead).state, "needs-you");
  assert.equal(g(svc.lead).state, "stalled");
  assert.equal(g(svc.lead).updateLateMs, pt("14:00") - pt("11:00"));
  assert.equal(g(app.lead).nextUpdateAt, null, "questions wait on the user in the lead's conversation: no update is due");
  assert.deepEqual(a.asks.map((x) => [x.kind, x.place]), [["decision", "app-staging"], ["approval", "app-staging"]]);
  assert.deepEqual(a.asks.map(q => q.taskId), [soak, null]);
  assert.equal(a.asks[1].text, "May we deploy the candidate to production now?");
  for (const s of [...a.asks.map((x) => x.text), ...a.stuck.map((x) => x.text), ...a.goals.flatMap((x) => x.running.map((j) => j.text))])
    assert.doesNotMatch(s, ID, `no internal ids: ${s}`);
  assert.equal(rowFor(svc.lead, a).line, "stuck");
  assert.equal(rowFor(app.lead, a).line, "needs you");
  assert.equal(a.nextResultAt, null);

  // The user answers and the lead records it: the shown question no longer waits.
  await f.ok(["pause", "answered", "--quote", "yes, wait for the new chart"], app.lead);
  f.set(pt("14:02"));
  a = await f.attention();
  assert.deepEqual(a.asks.map((x) => x.kind), ["approval"]);
  assert.equal(g(app.lead).running[0].expectedAt, pt("14:30"), "answered: the median of the three similar soaks returns");
  assert.equal(a.nextResultAt, pt("14:30"));

  // Longer than any similar soak, but its agent is actively working: busy, not stuck.
  f.set(pt("15:40"));
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_soak', user_intro = 'Soak the candidate for an hour.' WHERE id = ?").run(soak);
  f.threads.set("thr_soak", makeThreadResponse({ id: "thr_soak", status: "active" }));
  a = await f.attention();
  assert.equal(g(app.lead).running[0].pastMedian, true);
  assert.equal(g(app.lead).running[0].expectedAt, null);
  assert.equal(g(app.lead).running[0].overdue, false);
  assert.deepEqual(a.stuck.map((x) => x.kind), ["update-late"], "active long job is not stuck");
  // Idle with recent activity (< 1h): still not stuck.
  f.threads.set("thr_soak", { ...makeThreadResponse({ id: "thr_soak", status: "idle" }), updatedAt: pt("15:10") });
  f.set(pt("15:41"));
  a = await f.attention();
  assert.equal(g(app.lead).running[0].overdue, false);
  assert.deepEqual(a.stuck.map((x) => x.kind), ["update-late"]);
  // Idle with no activity for over an hour: now it is stuck (and trailing period is trimmed before 'has run'). An errored lead shows too.
  f.threads.set("thr_soak", { ...makeThreadResponse({ id: "thr_soak", status: "idle" }), updatedAt: pt("14:00") });
  f.set(pt("15:42"));
  f.threads.set(svc.lead, { ...f.threads.get(svc.lead), status: "error" });
  f.db().prepare("UPDATE goals SET last_update_at = ? WHERE id = ?").run(pt("15:30"), svc.id);
  a = await f.attention();
  assert.equal(g(app.lead).running[0].overdue, true);
  const pastUsual = a.stuck.find((s) => s.kind === "past-usual" && s.taskId === soak);
  assert.ok(pastUsual && /Soak the candidate for an hour has run/.test(pastUsual.text), "trailing punctuation trimmed before 'has run'");
  assert.ok(!/\. has run/.test(pastUsual.text));
  assert.equal(g(svc.lead).state, "failed");
  assert.equal(rowFor(svc.lead, a).line, "stuck");
  assert.ok(a.stuck.some((s) => s.kind === "errored" && s.threadId === svc.lead));
});

test("review-fix and on-time watched jobs past median are never marked overdue or stuck", async (t) => {
  const f = await fixture(t);
  const ui = await f.addGoal("theme-refresh");
  const app = await f.addGoal("app-staging");
  // Three similar 10-min plugin jobs establish a 10-min median.
  for (const d of [1, 2, 3])
    f.task({ title: `Plugin fix ${d}`, status: "done", assignee: "ops", started: pt("08:00", "1" + d), finished: pt("08:10", "1" + d) });
  // A review-fix job running 2 hours (past median), even if its worker thread has been idle > 1h:
  // eta.ts returns expectedAt=null without checking longer samples, so it must NEVER claim "longer than any similar job" or stuck.
  const reviewFix = f.task({
    title: "Team status line",
    intro: "Sidebar status line on chief and lead rows.",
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

  const a = await f.attention();
  const gUi = a.goals.find((x) => x.leadThreadId === ui.lead);
  const gApp = a.goals.find((x) => x.leadThreadId === app.lead);
  assert.equal(gUi.running[0].pastMedian, true);
  assert.equal(gUi.running[0].expectedAt, null);
  assert.equal(gUi.running[0].overdue, false);
  assert.equal(gUi.state, "running");
  assert.equal(rowFor(ui.lead, a).line, "running", "no estimate: standardized running, never 'slower' or a job count");
  assert.equal(rowFor(ui.lead, a).glyph?.tone, "running");
  assert.equal(gApp.running[0].overdue, false);
  assert.equal(gApp.running[0].expectedAt, null, "a job waiting on its watcher gets no finish time, even from the watcher's own guess");
  assert.equal(gApp.running[0].waitingOn, null, "a planned watch stays running, even after six hours");
  assert.equal(gApp.state, "running");
  assert.equal(rowFor(app.lead, a).line, "running");
  assert.equal(gApp.doneAt, null);
  assert.equal(a.nextResultAt, null);
  assert.deepEqual(a.stuck, [], "neither review-fix nor watched job is stuck");
  assert.equal(chiefRow(a).line, "idle", "both jobs belong to goals: Chief row is idle");
});

test("unresolved worker thread failures show as Stuck across lead, Chief and Now card until retried or resolved", async (t) => {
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
  let g = a.goals.find((x) => x.leadThreadId === app.lead);
  assert.equal(g.state, "failed", "lead row shows failed after worker failure");
  assert.equal(g.stuckCount, 1);
  assert.equal(rowFor(app.lead, a).line, "stuck");
  assert.equal(rowFor(app.lead, a).glyph?.icon, "AlertTriangle");
  assert.equal(chiefRow(a).line, "idle", "the goal's failure shows on its own row");
  assert.ok(a.stuck.some((s) => s.kind === "errored" && s.taskId === jobId && s.goalKey === g.key && /stopped with an error/.test(s.text)));

  // Recovery via retry (resuming the worker clears needs_you/attention and error state).
  f.threads.set(worker.id, { ...worker, status: "active" });
  await f.ok(["start", jobId], app.lead);
  f.set(pt("14:02"));
  a = await f.attention();
  g = a.goals.find((x) => x.leadThreadId === app.lead);
  assert.equal(g.state, "running");
  assert.equal(g.stuckCount, 0);
  assert.deepEqual(a.stuck, [], "Stuck clears after retry");
  assert.equal(rowFor(app.lead, a).line, "running");
  assert.equal(chiefRow(a).line, "idle");

  // Second failure cleared by resolution (cancelling/closing the job).
  f.threads.set(worker.id, { ...worker, status: "error" });
  await f.host.harness.behavior.emitThreadEvent("thread.failed", { thread: f.threads.get(worker.id), error: "second crash" });
  f.set(pt("14:03"));
  a = await f.attention();
  assert.equal(a.stuck.length, 1);
  await f.ok(["move", jobId, "cancelled"], app.lead);
  f.set(pt("14:04"));
  a = await f.attention();
  g = a.goals.find((x) => x.leadThreadId === app.lead);
  assert.equal(g.state, "idle");
  assert.deepEqual(a.stuck, [], "Stuck clears after resolution");
  assert.equal(rowFor(app.lead, a).line, "idle");
  assert.equal(chiefRow(a).line, "idle");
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
  let jDep = a.goals.find((x) => x.leadThreadId === g1.lead).running.find((j) => j.taskId === dep);
  let jSoak = a.goals.find((x) => x.leadThreadId === g2.lead).running.find((j) => j.taskId === soak);
  assert.equal(jDep.expectedAt, null, "member-only fallback must not give a finish time");
  assert.equal(jDep.pastMedian, false);
  assert.equal(jSoak.expectedAt, null, "kind-only fallback must not give a finish time");
  assert.equal(jSoak.pastMedian, false);
  assert.equal(rowFor(g1.lead, a).line, "running");
  assert.equal(rowFor(g2.lead, a).line, "running");
  assert.equal(chiefRow(a).line, "idle", "goal jobs are not the Chief's");

  // Advance past the 10-min fallback median (and past 1h idle): still no pastMedian, no overdue, no stuck.
  f.set(pt("15:30"));
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id IN (?, ?)").run(pt("15:25"), pt("15:25"), g1.id, g2.id);
  a = await f.attention();
  jDep = a.goals.find((x) => x.leadThreadId === g1.lead).running.find((j) => j.taskId === dep);
  jSoak = a.goals.find((x) => x.leadThreadId === g2.lead).running.find((j) => j.taskId === soak);
  assert.equal(jDep.expectedAt, null);
  assert.equal(jDep.pastMedian, false, "member-only fallback must not set pastMedian");
  assert.equal(jDep.overdue, false);
  assert.equal(jSoak.expectedAt, null);
  assert.equal(jSoak.pastMedian, false, "kind-only fallback must not set pastMedian");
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
  assert.equal(a.goals.find((x) => x.leadThreadId === activeGoal.lead).state, "running");
  assert.equal(rowFor(quietGoal.lead, a).line, "idle");

  // Time advances to 14:02 (past deadline) with ZERO board events; periodic timer fires.
  f.set(pt("14:02"));
  assert.ok(intervalFn, "periodic timer registered");
  intervalFn();
  a = await snapshots.at(-1);
  const gActive = a.goals.find((x) => x.leadThreadId === activeGoal.lead);
  assert.equal(gActive.state, "stalled", "deadline crossing picked up by periodic refresh");
  assert.equal(gActive.updateLateMs, 1 * min);
  assert.equal(rowFor(activeGoal.lead, a).line, "stuck");

  // Time advances 2h to 16:02; window focus refetches; the row stays stuck, idle goal stays idle.
  f.set(pt("16:02"));
  focusFn();
  a = await snapshots.at(-1);
  assert.equal(rowFor(activeGoal.lead, a).line, "stuck");
  assert.equal(rowFor(quietGoal.lead, a).line, "idle");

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
  const g = a.goals.find((x) => x.leadThreadId === app.lead);
  assert.equal(g.running.length, 0, "errored goal job must not also count as running");
  assert.equal(a.runningCount, 0);
  assert.equal(g.state, "failed");
  assert.equal(g.stuckCount, 1);
  assert.deepEqual(a.stuck.map((s) => [s.kind, s.taskId]), [["errored", goalJob]], "single errored stuck entry, never also past-usual");
  assert.equal(rowFor(app.lead, a).line, "stuck");
  assert.equal(chiefRow(a).line, "idle", "a goal's failed job shows on the goal's row, not the Chief's");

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
  assert.equal(chiefRow(a).line, "stuck");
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
  assert.equal(rowFor(app.lead, a).line, "needs you");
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
  assert.equal(rowFor(app.lead, a).line, "needs you");
  assert.equal(chiefRow(a).line, "idle", "the goal's job is not the Chief's");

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
  let g = a.goals.find((x) => x.leadThreadId === search.lead);
  assert.equal(g.state, "idle");
  assert.equal(rowFor(search.lead, a).line, "idle", "neither 'needs you' nor 'quiet 39h'");
  assert.deepEqual(a.asks, []);

  // An internal block: the board hands it to the lead (waiting_for = the lead), not to the user.
  const blocked = f.task({ title: "Launch on public App", status: "needs_you", assignee: "rollout", goal: other.id, started: pt("20:00", "19") });
  f.db().prepare("UPDATE tasks SET attention = 'Needs a cluster choice', waiting_for = ? WHERE id = ?").run(`O-${other.id}'s lead`, blocked);
  f.set(pt("22:28", "19"));
  a = await f.attention();
  g = a.goals.find((x) => x.leadThreadId === other.lead);
  assert.notEqual(g.state, "needs-you", "a block held by the lead is not the user's");
  assert.equal(g.state, "waiting");
  assert.equal(g.running[0].waitingOn, "a temporary blocker");
  assert.equal(g.running[0].blocker, "Needs a cluster choice");
  assert.equal(rowFor(other.lead, a).line, "waiting");
  assert.equal(goalRow(g, a).line, "waiting on Launch on public App");
  assert.deepEqual(a.asks, [], "no 'needs you' and no Now-card ask without a live user question");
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
  g = a.goals.find((x) => x.leadThreadId === other.lead);
  assert.equal(g.state, "needs-you");
  assert.equal(rowFor(other.lead, a).line, "needs you");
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
  g = a.goals.find((x) => x.leadThreadId === search.lead);
  assert.equal(g.running[0].expectedAt, pt("22:31", "19"));
  assert.equal(rowFor(search.lead, a).line, "running");
  f.set(pt("22:45", "19"));
  a = await f.attention();
  g = a.goals.find((x) => x.leadThreadId === search.lead);
  assert.equal(g.running[0].expectedAt, null, "past its estimate: no time");
  assert.equal(g.doneAt, null);
  assert.equal(rowFor(search.lead, a).line, "running");

});

test("past its estimate with a longer similar job left: no rolled-forward time", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00"));
  const ui = await f.addGoal("theme-refresh");
  // Unequal samples: median 10 min, one 40-min job remains longer than the current run.
  for (const [d, m] of [[1, "08:10"], [2, "08:10"], [3, "08:10"], [4, "08:40"]])
    f.task({ title: `Plugin fix ${d}`, status: "done", assignee: "ops", started: pt("08:00", "1" + d), finished: pt(m, "1" + d) });
  const job = f.task({ title: "Plugin fix live", status: "running", assignee: "ops", goal: ui.id, started: pt("13:45") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("13:58"), pt("13:58"), ui.id);
  const a = await f.attention();
  const j = a.goals[0].running.find((x) => x.taskId === job);
  assert.equal(j.pastMedian, true);
  assert.equal(j.expectedAt, null, "eta.ts would roll forward to the 40-min job; indicators must not");
  assert.equal(a.nextResultAt, null);
  assert.equal(rowFor(ui.lead, a).line, "running");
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
  assert.equal(a.nextResultAt, null);
  assert.equal(rowFor(app.lead, a).line, "running");
  // Shown to the user: needs you, still no time anywhere.
  f.db().prepare(`INSERT INTO approval_questions (approval_id, thread_id, action, question, registered_at, registered_after_seq, shown_seq, shown_at)
    VALUES (?, ?, 'Start the test', 'May we start the test?', ?, 1, 10, ?)`).run(aid, app.lead, pt("14:01"), pt("14:01"));
  f.set(pt("14:02"));
  a = await f.attention();
  j = a.goals[0].running[0];
  assert.equal(a.goals[0].state, "needs-you");
  assert.deepEqual([j.expectedAt, a.nextResultAt, a.goals[0].doneAt], [null, null, null]);
  assert.doesNotMatch(jobFinish(j, a.now), /~/);
  assert.deepEqual([a.runningCount, a.waitingCount], [0, 0]);
  // The user has answered. Verifying and recording approval is team work.
  f.db().prepare("UPDATE approval_questions SET answered_seq=11 WHERE approval_id=?").run(aid);
  f.set(pt("14:02") + 20_000);
  a = await f.attention();
  assert.deepEqual([rowFor(app.lead, a).line, a.runningCount, a.waitingCount, a.asks.length], ["running", 1, 0, 0]);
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
  const g = goal({ state: "running", running: [j], doneAt: at, nextResultAt: at });
  const a = picture([g], { now, nextResultAt: at, chief: { threadId: "thr_chief", state: "running", askCount: 0, running: [job({ taskId: "x", expectedAt: at })] } });
  assert.equal(goalRow(g, a).line, "running · ~2:01 PM");
  // At 2:01 PM, same picture (no refetch): "~2:01 PM" is no longer ahead and is gone everywhere.
  const later = now + 60_000;
  assert.equal(goalRow(g, a, later).line, "running");
  assert.equal(chiefRow(a).line, "running");
  assert.equal(rowFor("thr_lead", a).line, "running");
  assert.equal(jobFinish(j, later), "");
  assert.doesNotMatch(goalRow(g, a, later).detail, /~2:01/);
  assert.equal(viewNow(a, now - 5000), now, "the viewer's clock is never behind the picture");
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
  assert.equal(goalRow(g, a, fired[0]).line, "running");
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
  assert.equal(rowFor(app.lead, a).line, "needs you", "the reminder never clears 'needs you'");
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

test("attention includes recent 24 h completions for Home Now without internal IDs", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00", "19"));
  const ui = await f.addGoal("theme-refresh");
  f.task({ title: "Older task", status: "done", assignee: "ops", goal: ui.id, started: pt("12:00", "18"), finished: pt("12:30", "18") });
  f.task({ title: `${fixtureId("O", 20)} Fix sidebar`, status: "done", assignee: "ops", goal: ui.id, started: pt("13:40", "19"), finished: pt("13:50", "19") });
  f.task({ title: "Update theme tokens", status: "done", assignee: "builder", goal: ui.id, started: pt("13:52", "19"), finished: pt("13:58", "19") });
  const a = await f.attention();
  assert.equal(a.doneLast24hCount, 2);
  assert.deepEqual(
    a.recentDone.map((d) => [d.title, d.member]),
    [
      ["Update theme tokens", "builder"],
      ["Fix sidebar", "ops"],
    ],
  );
});

test("a user hold preserves the pause and shows the lead, jobs and failures as they change", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("held-build");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Wait for the demo build"]);
  const check = async (line, live) => {
    const a = await f.attention();
    const goal = a.goals.find((x) => x.leadThreadId === g.lead);
    assert.equal(goal.nextUpdateAt, null);
    assert.equal(goal.updateLateMs, 0);
    assert.equal(goal.hold, "Wait for the demo build");
    assert.match(goalRow(goal, a).detail, /Paused by you: Wait for the demo build/);
    const row = rowFor(g.lead, a, live);
    assert.equal(row.line, line);
    assert.equal(row.pause, "Paused by you: Wait for the demo build");
    assert.equal(row.glyph?.label, { running: "Running", stuck: "Stuck" }[line]);
  };
  await check("idle");
  await check("running", { status: "starting" });
  await check("running", { status: "idle", runtimeStatus: "active" });
  const turn = async (status) => {
    const thread = { ...f.threads.get(g.lead), status, updatedAt: f.now };
    f.threads.set(g.lead, thread);
    await f.host.harness.behavior.emitThreadEvent(`thread.${status}`, { thread, lastAssistantText: null });
  };
  await turn("active");
  await check("running");
  await check("running", { status: "idle", updatedAt: f.now - 1 });
  await check("idle", { status: "idle", updatedAt: f.now + 1 });
  await turn("idle");
  await check("idle");
  const job = f.task({ title: "Build the demo", goal: g.id, status: "running", started: f.now });
  f.set(f.now + 3000);
  await check("running", { status: "idle" });
  f.db().prepare("UPDATE tasks SET thread_id='thr_failed' WHERE id=?").run(job);
  f.threads.set("thr_failed", makeThreadResponse({ id: "thr_failed", status: "error" }));
  f.set(f.now + 3000);
  await check("stuck", { status: "active" });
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
    const goal = a.goals.find((x) => x.leadThreadId === g.lead);
    assert.equal(rowFor(g.lead, a, { status: "idle" }).line, expected);
    assert.equal(goal.state, expected);
    // The top bar says what the lead waits for, once ("waiting for a test machine").
    assert.equal(goalRow(goal, a).line, expected === "waiting" ? "waiting for a test machine" : expected);
    assert.equal(rowFor(other.lead, a).line, "idle");
    return { a, goal };
  };
  const { a, goal } = await read("waiting");
  assert.equal(goal.hold, null);
  assert.equal(goalRow(goal, a).detail, "Paused by the lead: " + reason);
  assert.equal(rowFor(g.lead, a).pause, "Paused by the lead: " + reason);
  assert.equal(rowFor(g.lead, a, { status: "active" }).line, "running");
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
  assert.equal(rowFor(g.lead, cleared.a).pause, undefined);
  await f.ok(set, g.lead);
  await f.ok(["goal", "drop", id, "--note", "Withdrawn"]);
  const closed = await f.host.harness.behavior.runCli(set, { threadId: g.lead, projectId: "proj_test" });
  assert.notEqual(closed.exitCode, 0);
  await f.ok(["goal", "reopen", id, "--note", "Resume"]);
  await read("idle");
});

test("goal detail priority and sidebar states, finished met goals, and blank non-team/dropped rows", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00", "19"));
  const met = await f.addGoal("search-v1");
  const dropped = await f.addGoal("old-dropped");
  const busy = await f.addGoal("theme-refresh");

  // Met goal -> "finished"; dropped goal -> blank (null).
  f.db().prepare("UPDATE goals SET status = 'met', note = 'All criteria met', updated_at = ? WHERE id = ?").run(pt("11:00", "19"), met.id);
  f.db().prepare("UPDATE goals SET status = 'dropped', note = 'Dropped by user', updated_at = ? WHERE id = ?").run(pt("10:00", "19"), dropped.id);

  // Priority check: failed beats stalled (both an errored job and a late update on the same goal -> "failed").
  const failedJob = f.task({ title: "Broken check", status: "running", assignee: "ops", goal: busy.id, started: pt("09:00", "19") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_broken' WHERE id = ?").run(failedJob);
  f.threads.set("thr_broken", { ...makeThreadResponse({ id: "thr_broken", status: "error" }), updatedAt: pt("09:05", "19") });
  f.task({ title: "Active check", status: "running", assignee: "ops", goal: busy.id, started: pt("13:50", "19") });
  f.db().prepare("UPDATE goals SET last_update_at = ?, progress_since = ? WHERE id = ?").run(pt("09:00", "19"), pt("09:00", "19"), busy.id);

  let a = await f.attention();
  assert.equal(a.goals.some((x) => x.leadThreadId === met.lead), false, "met goals stay out of open goals list");
  assert.equal(rowFor(met.lead, a).line, "finished");

  assert.equal(rowFor(dropped.lead, a), null, "dropped goals are not claimed as finished");
  assert.equal(rowFor(dropped.lead, a, { status: "idle", hasPendingInteraction: false }).line, "idle", "dropped goals fall back to bb thread state");
  assert.equal(rowFor("thr_general_assistant", a, { status: "idle", hasPendingInteraction: false }).line, "idle", "non-team threads use bb thread state");
  assert.equal(chiefRow(a).line, "idle");

  // Failed beats stalled (even with update 3h late).
  const gBusy = a.goals.find((x) => x.leadThreadId === busy.lead);
  assert.equal(gBusy.updateLateMs > 0, true);
  assert.equal(gBusy.state, "failed", "failed (priority 2) beats stalled (priority 3)");
  assert.equal(rowFor(busy.lead, a).line, "stuck");

  // Needs you (priority 1) beats failed (priority 2).
  f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at, verdict, shown_at)
    VALUES ('decision', ?, 'lead', NULL, 'Proceed with redesign?', 'why', ?, 'allow', ?)`)
    .run(busy.lead, pt("13:55", "19"), pt("13:56", "19"));
  f.set(pt("14:01", "19"));
  a = await f.attention();
  assert.equal(a.goals.find((x) => x.leadThreadId === busy.lead).state, "needs-you");
  assert.equal(rowFor(busy.lead, a).line, "needs you");

  // Reopening a met goal moves it from finished back to open (idle).
  f.db().prepare("UPDATE goals SET status = 'open', updated_at = ? WHERE id = ?").run(pt("14:02", "19"), met.id);
  f.set(pt("14:02", "19"));
  a = await f.attention();
  assert.equal(a.finishedGoals.some((x) => x.leadThreadId === met.lead), false);
  assert.equal(rowFor(met.lead, a).line, "idle");
});

test("top-level non-team threads use bb fields, desks, jobs and child rows stay blank", async (t) => {
  const f = await fixture(t);
  f.set(pt("14:00", "19"));
  const g = await f.addGoal("theme-refresh");

  const desks = { ops: "thr_desk_ops", rollout: "thr_desk_rollout", bench: "thr_desk_bench", critic: "thr_desk_critic" };
  for (const [handle, tid] of Object.entries(desks)) {
    f.db().prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run(tid, handle);
    f.threads.set(tid, { ...makeThreadResponse({ id: tid, status: "idle" }), updatedAt: pt("13:00", "19") });
  }

  const runJob = f.task({ title: "Standardize row labels", status: "running", assignee: "ops", goal: g.id, started: pt("13:50", "19") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_job_run', reviewer_thread_id = 'thr_rev_1' WHERE id = ?").run(runJob);
  f.threads.set("thr_job_run", { ...makeThreadResponse({ id: "thr_job_run", status: "active" }), updatedAt: pt("13:59", "19") });

  const doneJob = f.task({ title: "Prior fix", status: "done", assignee: "ops", goal: g.id, started: pt("10:00", "19"), finished: pt("10:20", "19") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_job_done' WHERE id = ?").run(doneJob);

  const a = await f.attention();

  assert.equal(rowFor(g.lead, a).line, "running");
  for (const tid of [...Object.values(desks), "thr_job_run", "thr_rev_1", "thr_job_done"]) {
    for (const thread of [{ status: "idle" }, { status: "active" }, { status: "error" },
      { queuedWork: "waiting" }, { hasPendingInteraction: true }]) {
      assert.equal(rowFor(tid, a, thread), null, tid);
    }
  }
  // Job, reviewer, and any other sub-threads stay blank.
  assert.equal(rowFor("thr_job_run", a, { parentThreadId: desks.ops, status: "active", runtimeStatus: "active", hasPendingInteraction: false }), null);
  assert.equal(rowFor("thr_job_run", a, { parentThreadId: null, status: "active", runtimeStatus: "active", hasPendingInteraction: false }), null);
  assert.equal(rowFor("thr_rev_1", a, { parentThreadId: desks.critic, status: "active", runtimeStatus: "active", hasPendingInteraction: false }), null);
  assert.equal(rowFor("thr_job_done", a, { parentThreadId: null, status: "idle", runtimeStatus: "idle", hasPendingInteraction: false }), null);
  assert.equal(rowFor("thr_other_sub", a, { parentThreadId: "thr_general", status: "active", runtimeStatus: "active", hasPendingInteraction: false }), null);

  // Top-level non-team threads (e.g. general assistant) use bb thread fields:
  // hasPendingInteraction -> needs you, error -> stuck, active -> running, otherwise idle.
  assert.equal(rowFor("thr_general", a, { parentThreadId: null, status: "idle", runtimeStatus: "idle", hasPendingInteraction: false }).line, "idle");
  assert.equal(rowFor("thr_general", a, { parentThreadId: null, status: "active", runtimeStatus: "active", hasPendingInteraction: false }).line, "running");
  assert.equal(rowFor("thr_general", a, { parentThreadId: null, status: "error", runtimeStatus: "error", hasPendingInteraction: false }).line, "stuck");
  assert.equal(rowFor("thr_general", a, { parentThreadId: null, status: "active", runtimeStatus: "active", hasPendingInteraction: true }).line, "needs you");
  assert.equal(fallbackThreadRow({ status: "idle", hasPendingInteraction: true }).line, "needs you");
});

test("LeadStrip omits secondary running pill when all jobs are overdue, and ChiefStrip separates Chief errors from Other work", async (t) => {
  const overdueJob = job({ taskId: "soak-overdue", overdue: true, pastMedian: true });
  const healthyJob = job({ taskId: "soak-live", overdue: false, expectedAt: pt("15:00") });

  // All running jobs overdue on a stalled goal -> no secondary running pill (never "stalled · running").
  const allOverdue = goal({ state: "stalled", stuckCount: 1, running: [overdueJob] });
  assert.deepEqual(leadSecondaryRunning(allOverdue), []);

  // Mixed: one overdue job + one healthy job -> secondary pill shows only the healthy job.
  const mixed = goal({ state: "stalled", stuckCount: 1, running: [overdueJob, healthyJob] });
  assert.deepEqual(leadSecondaryRunning(mixed).map((j) => j.taskId), ["soak-live"]);

  // Primary state already running or waiting -> no secondary running pill.
  assert.deepEqual(leadSecondaryRunning(goal({ state: "running", running: [healthyJob] })), []);
  assert.deepEqual(leadSecondaryRunning(goal({ state: "waiting", running: [job({ waitingOn: "rack9" })] })), []);

  // ChiefStrip separates Chief's own conversation error (taskId: null) from Other work (taskId !== null).
  const chiefOnlyErr = picture([], {
    chief: { threadId: "thr_chief", state: "failed", askCount: 0, running: [] },
    stuck: [{ key: "chief-error", kind: "errored", text: "The Chief's conversation stopped with an error", threadId: "thr_chief", taskId: null, goalKey: null }],
  });
  let issues = chiefStripIssues(chiefOnlyErr);
  assert.equal(issues.chiefErrors.length, 1, "Chief conversation error belongs to Chief chip");
  assert.equal(issues.chiefErrors[0].taskId, null);
  assert.equal(issues.otherStuck.length, 0, "Chief conversation error must not label Other work as failed");

  // Mixed: Chief conversation error + ungrouped errored job + goal-scoped stuck item.
  const mixedStuck = picture([], {
    chief: { threadId: "thr_chief", state: "failed", askCount: 0, running: [] },
    stuck: [
      { key: "chief-error", kind: "errored", text: "The Chief's conversation stopped with an error", threadId: "thr_chief", taskId: null, goalKey: null },
      { key: "other-err-job1", kind: "errored", text: "Standalone check stopped with an error", threadId: "thr_other_err", taskId: "job1", goalKey: null },
      { key: "g1-err-job2", kind: "errored", text: "app-staging: Soak stopped with an error", threadId: "thr_g1_err", taskId: "job2", goalKey: "g1" },
    ],
  });
  issues = chiefStripIssues(mixedStuck);
  assert.deepEqual(issues.chiefErrors.map((s) => s.key), ["chief-error"]);
  assert.deepEqual(issues.otherStuck.map((s) => s.taskId), ["job1"]);

  // End-to-end via fixture: an errored ungrouped job goes to otherStuck, never chiefErrors.
  const f = await fixture(t);
  const otherJob = f.task({ title: "Standalone check", status: "running", assignee: "ops", goal: null, started: pt("13:00") });
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_other_err' WHERE id = ?").run(otherJob);
  f.threads.set("thr_other_err", makeThreadResponse({ id: "thr_other_err", status: "error" }));
  const a = await f.attention();
  issues = chiefStripIssues(a);
  assert.equal(issues.chiefErrors.length, 0);
  assert.deepEqual(issues.otherStuck.map((s) => s.taskId), [otherJob]);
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
  assert.equal(goalRow(goal(), a).line, "running");
  f.threads.set(g.lead, { ...f.threads.get(g.lead), status: "idle" });
  await f.host.harness.behavior.emitThreadEvent("thread.idle", { thread: f.threads.get(g.lead), lastAssistantText: null });
  a = await f.attention();
  assert.equal(goal().state, "idle");
  assert.equal(goalRow(goal(), a).line, "idle");
});

test("tooltips add only what the row does not show", () => {
  // Multi-job goal row: the row shows the name and "running · ~…", while the tooltip lists jobs.
  const now = pt("18:22");
  const g = goal({
    key: "g21", title: "pipeline-speedup", leadTitle: "pipeline-speedup", state: "running",
    running: [
      job({ taskId: "flow", title: "Refresh route cache", expectedAt: pt("18:22") + 50_000 }),
      job({ taskId: "stops", title: "Audit retry backoff rules", expectedAt: pt("18:24") }),
      job({ taskId: "late", title: "Earlier estimate", expectedAt: pt("18:10") }),
    ],
    nextUpdateAt: pt("20:12"),
  });
  const a = picture([g], { now });
  const detail = goalRow(g, a, now).detail;
  assert.equal(detail, [
    "  • Refresh route cache",
    "  • Audit retry backoff rules — ~6:24 PM",
    "  • Earlier estimate",
    "Next update by 8:12 PM",
  ].join("\n"));
  for (const repeated of [/pipeline-speedup/, /tasks? running/i, /^running:?$/im, /^idle$/m, /Last update/]) assert.doesNotMatch(detail, repeated);
  // One task ("running · ~6:32 PM"): its title only, no header, no repeated time.
  const one = goal({ state: "running", running: [job({ title: "Compact sidebar badges", expectedAt: pt("18:32") })], nextUpdateAt: pt("19:23") });
  const oneRow = goalRow(one, picture([one], { now }), now);
  assert.equal(oneRow.line, "running · ~6:32 PM");
  assert.equal(oneRow.detail, "  • Compact sidebar badges\nNext update by 7:23 PM");
  // A lone waiting job: the row says "waiting on rack9", so the tooltip does not.
  const waits = goal({ state: "waiting", running: [job({ waitingOn: "rack9" })] });
  assert.equal(goalRow(waits, picture([waits], { now }), now).detail, "Soak the candidate");
  // Headers only tell two lists apart: questions and running tasks together.
  const both = goal({ state: "needs-you", askCount: 1, running: [job()] });
  const bothPic = picture([both], { now, asks: [{ key: "a2", kind: "approval", taskId: null, text: "Deploy to prod?", goalKey: "g1", place: "app-v2.1", threadId: "thr_lead", since: now }] });
  assert.equal(goalRow(both, bothPic, now).detail, "Needs you:\n  • Deploy to prod?\nRunning:\n  • Soak the candidate");
  assert.equal(jobsTooltip([job({ expectedAt: pt("18:40") })], now), "Soak the candidate", "the pill shows ~6:40 PM already");
  // Alone, the list needs no header; with nothing to add there is no tooltip at all.
  assert.doesNotMatch(goalRow({ ...g, nextUpdateAt: null }, a, now).detail, /Running:/);
  const quiet = goal({ lastUpdateAt: pt("09:00") });
  assert.equal(goalRow(quiet, picture([quiet], { now })).detail, "");
  // Questions keep their words; stuck notes drop the goal name the row already shows.
  const stuck = goal({ state: "failed", leadTitle: "app-v2.1" });
  const stuckPic = picture([stuck], {
    now,
    asks: [{ key: "a1", kind: "approval", taskId: null, text: "Deploy to prod?", goalKey: "g1", place: "app-v2.1", threadId: "thr_lead", since: now }],
    stuck: [{ key: "g1-error", kind: "errored", text: "app-v2.1: its conversation stopped with an error", threadId: "thr_lead", taskId: null, goalKey: "g1" }],
  });
  assert.equal(goalRow(stuck, stuckPic, now).detail, "  • Deploy to prod?\nThe lead's conversation stopped with an error");
  // A surface that shows "next update by" itself leaves it out.
  assert.doesNotMatch(goalDetail(g, a, now, { nextUpdateShown: true }), /Next update/);
});

test("a finish time shows only while its minute is still ahead of the clock at display time", () => {
  // Picture fetched at 6:10 PM; the tooltip opens at 6:22:30 PM.
  const fetchedAt = pt("18:10");
  const shownAt = pt("18:22") + 30_000;
  const soon = job({ taskId: "a", title: "Same minute", expectedAt: pt("18:22") + 50_000 });
  const passed = job({ taskId: "b", title: "Passed", expectedAt: pt("18:20") });
  const ahead2 = job({ taskId: "c", title: "Two minutes out", expectedAt: pt("18:24") });
  const g = goal({ state: "running", running: [soon, passed, ahead2] });
  const a = picture([g], { now: fetchedAt });
  assert.match(goalRow(g, a).detail, /Same minute — ~6:22 PM/, "at fetch time, 6:22 PM was ahead");
  const detail = goalRow(g, a, shownAt).detail;
  assert.doesNotMatch(detail, /~6:22|~6:20/, "no time already reached at display time");
  assert.match(detail, /Two minutes out — ~6:24 PM/);
  assert.equal(jobFinish(soon, pt("18:22")), "", "~6:22 PM is never shown at 6:22 PM");
  assert.equal(jobFinish(soon, pt("18:21") + 59_000), "~6:22 PM");
  // The viewer's timer wakes when the shown minute starts, so the text changes without a refetch.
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

test("sidebar follows queue, dependency, running, review, user review, completion and sign-off", async (t) => {
  const f = await fixture(t);
  const goal = await f.addGoal("sidebar-test");
  const db = f.db();
  for (const name of ["bench", "critic"]) db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  const dep = f.task({ title: "Check the build", status: "running", assignee: "ops" });
  const id = f.task({ title: "Measure speed", status: "ready", goal: goal.id, assignee: "bench" });
  db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(id, dep);
  const snapshot = async (expected) => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(rowFor(goal.lead, a, { status: "idle" }).line, expected);
    for (const tid of ["bench", "critic"]) assert.equal(rowFor(tid, a, { status: "active" }), null);
    return a;
  };
  let a = await snapshot("running");
  assert.equal(rowFor(goal.lead, a, { status: "starting" }).line, "running");
  assert.deepEqual([a.runningCount, a.waitingCount], [2, 0]);
  assert.equal(chiefRow(a).line, "running");
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(dep);
  await snapshot("running");
  const set = (status, mode = "agent", attention = null, reviewer = null) =>
    db.prepare("UPDATE tasks SET status=?, review_mode=?, attention=?, reviewer_thread_id=? WHERE id=?")
      .run(status, mode, attention, reviewer, id);
  set("running");
  await snapshot("running");
  set("review", "agent", "Waiting for a reviewer slot");
  await snapshot("running");
  set("review", "agent", null, "thr_reviewer");
  a = await snapshot("running");
  assert.deepEqual([a.runningCount, a.waitingCount], [1, 0], "Now counts the critic review once");
  assert.equal(a.goals[0].state, "running");
  set("review", "human");
  a = await snapshot("needs you");
  assert.equal(rowFor(goal.lead, a, { status: "error" }).line, "needs you");
  set("done", "after", null, "thr_after");
  await snapshot("running");
  set("done");
  await snapshot("idle");
  db.prepare("UPDATE goals SET status='met' WHERE id=?").run(goal.id);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(rowFor(goal.lead, a).line, "finished");
  assert.equal(rowFor("bench", a, { status: "idle" }), null);
});

test("sidebar gives problems priority over active turns and queued work, even when the thread is active", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("priority-test");
  f.db().prepare("UPDATE specialists SET desk_thread_id='ops' WHERE handle='ops'").run();
  const job = f.task({ title: "Prepare files", status: "ready", assignee: "ops", goal: g.id });
  const check = f.task({ title: "Check the result", status: "review", assignee: "ops", goal: g.id });
  const read = async () => { f.set(f.now + 3000); return f.attention(); };
  let a = await read();
  assert.equal(rowFor(g.lead, a).line, "running", "review beats the queue");
  f.db().prepare("UPDATE tasks SET status='needs_you', attention='The worker thread failed: stopped' WHERE id=?").run(job);
  a = await read();
  assert.equal(rowFor(g.lead, a, { status: "active" }).line, "stuck");
  assert.equal(rowFor("ops", a, { status: "active" }), null);
  f.db().prepare("UPDATE tasks SET review_mode='human' WHERE id=?").run(check);
  a = await read();
  assert.equal(rowFor(g.lead, a).line, "needs you");
});

test("the Chief covers only ungrouped jobs and fallback rows use live waits and errors", async (t) => {
  const f = await fixture(t);
  const job = f.task({ title: "Run tests", status: "ready", assignee: "ops" });
  assert.equal(chiefRow(await f.attention()).line, "running");
  f.db().prepare("UPDATE tasks SET status='review' WHERE id=?").run(job);
  f.set(f.now + 3000);
  assert.equal(chiefRow(await f.attention()).line, "running");
  assert.equal(fallbackThreadRow({ queuedWork: "waiting" }).line, "running");
  assert.equal(fallbackThreadRow({ queuedWork: "failed" }).line, "stuck");
});

test("a task watcher counts as running even when the goal is paused", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("watch-test");
  const db = f.db();
  db.prepare("UPDATE specialists SET desk_thread_id='ops' WHERE handle='ops'").run();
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
  assert.equal(rowFor(g.lead, a).line, "running");
  await f.ok(["goal", "hold", `O-${g.id}`, "--reason", "Pause until Monday"]);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(rowFor(g.lead, a).line, "running");
  f.task({ title: "Other work", status: "running", assignee: "ops" });
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(rowFor("ops", a, { status: "idle" }), null);
  assert.equal(rowFor(g.lead, a).line, "running");
  assert.deepEqual([a.runningCount, a.waitingCount], [3, 0]);
  db.prepare("UPDATE tasks SET status='review' WHERE id=?").run(other);
  db.prepare("UPDATE watches SET eta_at=? WHERE id='w-test'").run(f.now + 30 * min);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.equal(rowFor(g.lead, a).line, "running", "only the routine review is left");
  assert.deepEqual([a.runningCount, a.waitingCount], [3, 0]);
});

test("sidebar shows exactly six short labels and no hover details on unpaused rows", () => {
  const running = job({ title: "A very long job title", expectedAt: pt("18:10") });
  const lead = goal({ running: [running] });
  const a = picture([lead], {
    chief: { threadId: "chief", running: [running] },
    sidebar: { desks: [{ threadId: "desk", taskIds: [running.taskId] }], extra: [] },
    finishedGoals: [{ leadThreadId: "closed", finishedAt: pt("13:00") }],
  });
  const seen = new Set();
  const check = (id, expected, thread = { status: "idle" }) => {
    const row = rowFor(id, a, thread);
    assert.equal(row.line, expected);
    assert.ok(row.line.split(/\s+/).length <= 2);
    assert.equal("detail" in row, false);
    assert.equal(row.pause, undefined);
    seen.add(row.line);
  };
  for (const id of ["chief", lead.leadThreadId]) {
    check(id, "running");
    check(id, "stuck", { status: "error" });
    check(id, "needs you", { hasPendingInteraction: true });
  }
  running.waitingOn = "a long check with a name";
  for (const id of ["chief", lead.leadThreadId]) check(id, "waiting");
  a.asks = Array(2).fill({ goalKey: lead.key, taskId: running.taskId });
  check(lead.leadThreadId, "needs you");
  assert.equal(rowFor("desk", a, { hasPendingInteraction: true }), null);
  check("other", "idle");
  check("other", "running", { queuedWork: "waiting", updatedAt: Date.now() - 5 * min });
  check("closed", "finished");
  assert.equal(seen.size, 6);
});

test("sidebar follows pending worker and reviewer interactions until the last answer", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("questions");
  const db = f.db();
  for (const name of ["ops", "critic"]) db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  const job = f.task({ title: "Check the image", status: "running", assignee: "ops", goal: g.id });
  const pending = new Map();
  f.host.harness.sdk.stub("threads.interactions.list", async ({ threadId }) => pending.get(threadId) ?? []);
  for (const [status, mode] of [["running", "agent"], ["review", "agent"], ["done", "after"]]) {
    const reviewing = status !== "running";
    const id = "thr_" + status;
    const thread = makeThreadResponse({ id, status: "active" });
    f.threads.set(id, thread);
    db.prepare("UPDATE tasks SET status=?,review_mode=?,thread_id=?,reviewer_thread_id=? WHERE id=?")
      .run(status, mode, "thr_running", reviewing ? id : null, job);
    const check = async (expected) => {
      const a = await f.attention();
      assert.equal(rowFor(g.lead, a).line, expected, status);
      for (const tid of ["ops", "critic", id]) assert.equal(rowFor(tid, a, { hasPendingInteraction: true }), null);
      assert.equal(chiefRow(a).line, "idle");
      assert.equal(a.asks.length, 0, "job prompts stay out of other surfaces");
    };
    f.set(f.now + 3000);
    await check("running");
    const interaction = { id: "permission", title: "Allow this check?" };
    pending.set(id, [interaction, { id: "question" }]);
    const { errors } = await f.host.harness.behavior.emitThreadEvent("interaction.pending", { thread, interaction });
    assert.deepEqual(errors, []);
    await check("needs you");
    pending.get(id).shift();
    f.set(f.now + 3000);
    await check("needs you");
    pending.delete(id);
    f.set(f.now + 3000);
    await check("running");
  }
});

test("sidebar keeps a committed prompt on lookup failure and recovers on the next refresh", async (t) => {
  const f = await fixture(t);
  const job = f.task({ title: "Other work", status: "running", assignee: "ops" });
  const thread = makeThreadResponse({ id: "thr_worker", status: "active" });
  f.threads.set(thread.id, thread);
  f.db().prepare("UPDATE tasks SET thread_id=? WHERE id=?").run(thread.id, job);
  f.db().prepare("UPDATE specialists SET desk_thread_id='ops' WHERE handle='ops'").run();
  f.host.harness.sdk.stub("threads.interactions.list", () => { throw new Error("Unavailable"); });
  const { errors } = await f.host.harness.behavior.emitThreadEvent("interaction.pending", {
    thread, interaction: { title: "Allow this check?" },
  });
  assert.deepEqual(errors, []);
  const a = await f.attention();
  assert.equal(chiefRow(a).line, "needs you");
  assert.equal(rowFor("ops", a, { status: "idle" }), null);
  f.host.harness.sdk.stub("threads.interactions.list", async () => []);
  f.set(f.now + 3000);
  assert.equal(chiefRow(await f.attention()).line, "running");
});

test("sidebar distinguishes failed starts and silent stops from deliberate stops even on held goals", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("failures");
  const db = f.db();
  for (const name of ["ops", "critic"]) db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  const job = f.task({ title: "Check the image", status: "needs_you", assignee: "ops", goal: g.id });
  const check = async (reason, stops, expected) => {
    db.prepare("UPDATE tasks SET attention=?,silent_stops=? WHERE id=?").run(reason, stops, job);
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(rowFor(g.lead, a).line, expected, reason);
    assert.equal(a.stuck.filter((s) => s.taskId === job).length, expected === "stuck" ? 1 : 0, reason);
    assert.equal(a.goals[0].state === "idle", expected === "idle", reason);
    assert.equal(rowFor("critic", a, { status: "idle" }), null);
    assert.equal(chiefRow(a).line, "idle");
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

test("sidebar shows stuck when worker or reviewer threads are archived, deleted, or fail during review", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("missing-threads");
  const db = f.db();
  for (const name of ["ops", "critic"]) db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  const job = f.task({ title: "Verify image", status: "running", assignee: "ops", goal: g.id });

  const expectRows = async (lead, chief = "idle", note = "") => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(rowFor(g.lead, a).line, lead, `lead ${note}`);
    assert.equal(rowFor("ops", a, { status: "idle" }), null, `ops ${note}`);
    assert.equal(rowFor("critic", a, { status: "idle" }), null, `critic ${note}`);
    assert.equal(chiefRow(a).line, chief, `chief ${note}`);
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

test("restart reconciliation of missing worker and reviewer threads marks sidebar stuck", async (t) => {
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
  assert.equal(rowFor(g1.lead, a).line, "stuck");
  assert.equal(rowFor(g2.lead, a).line, "stuck");
  assert.equal(rowFor("ops", a, { status: "idle" }), null);
  assert.equal(rowFor("critic", a, { status: "idle" }), null);
});

test("sidebar keeps backlog dependencies running, and shows stuck for unheld needs_you except explicit stops", async (t) => {
  const f = await fixture(t);
  const g = await f.addGoal("final-scope");
  const db = f.db();
  for (const name of ["ops", "critic"]) {
    f.threads.set(name, makeThreadResponse({ id: name, status: "idle" }));
    db.prepare("UPDATE specialists SET desk_thread_id=? WHERE handle=?").run(name, name);
  }
  const expectRows = async (lead, note = "") => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(a.asks.length, 0, `no user ask: ${note}`);
    assert.equal(rowFor(g.lead, a).line, lead, `lead ${note}`);
    assert.equal(rowFor("ops", a, { status: "idle" }), null, `ops ${note}`);
    assert.equal(rowFor("critic", a, { status: "idle" }), null, `critic ${note}`);
    assert.equal(chiefRow(a).line, "idle", `chief ${note}`);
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
    return { a, goal: a.goals[0], row: rowFor(g.lead, a).line };
  };
  assert.equal((await goal()).row, "idle");

  await f.ok(["goal", "wait", `O-${g.id}`, "--reason", "Platform outage"], g.lead);
  const waited = await goal();
  assert.equal(waited.row, "waiting");
  assert.equal(goalRow(waited.goal, waited.a).line, "waiting · Platform outage", "the top bar says what the lead waits for");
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
    return { a, goal: a.goals[0], row: rowFor(g.lead, a).line };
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
  let a = await f.attention();
  assert.deepEqual([a.asks.length, a.goals[0].running.length, a.waitingCount], [0, 0, 0]);
  assert.equal(rowFor(g.lead, a).line, "running");
  assert.equal(goalRow(a.goals[0], a).line, "running");
  assert.equal(a.goals[0].state, "running", "Now shows a lead step without inventing a job");
  const job = f.task({ title: "Prepare the demo", status: "needs_you", goal: g.id });
  db.prepare("UPDATE pause_reviews SET task_id=?").run(job);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.deepEqual([rowFor(g.lead, a).line, a.runningCount, a.asks.length], ["running", 1, 0]);
  db.prepare("UPDATE pause_reviews SET verdict='allow', shown_at=?").run(f.now);
  f.set(f.now + 3000);
  a = await f.attention();
  assert.deepEqual([rowFor(g.lead, a).line, a.runningCount, a.asks.length], ["needs you", 0, 1]);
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
    assert.equal(rowFor(g.lead, a).line, "running");
    assert.equal(a.goals[0].running[0].waitingOn, null);
    assert.deepEqual([a.runningCount, a.waitingCount], [2, 0]);
  });
}

test("a long on-time job watch runs, a missed ETA is stuck, and extending or clearing it recovers", async (t) => {
  const f = await fixture(t);
  const job = f.task({ title: "Try the new image", status: "running", started: f.now });
  const db = f.db();
  db.prepare(`INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at)
    VALUES ('w-test', ?, 'command', 'poll', 'image build', 60, 'watching', 'running', ?, ?)`)
    .run(job, f.now + 2 * min, f.now);
  const check = async (row, state) => {
    f.set(f.now + 3000);
    const a = await f.attention();
    assert.equal(chiefRow(a).line, row);
    assert.equal(a.chief.state, state);
    assert.deepEqual([a.runningCount, a.waitingCount], row === "running" ? [1, 0] : [0, 0]);
    assert.equal(a.stuck.some((s) => s.taskId === job && s.kind === "past-usual"), row === "stuck");
  };
  await check("running", "running");
  db.prepare("UPDATE watches SET eta_at=? WHERE id='w-test'").run(f.now + 60 * min);
  f.set(f.now + 30 * min);
  await check("running", "running");
  f.set(f.now + 3 * 60 * min);
  await check("stuck", "stalled");
  db.prepare("UPDATE watches SET eta_at=? WHERE id='w-test'").run(f.now + 30 * min);
  await check("running", "running");
  db.prepare("UPDATE watches SET phase='finished'").run();
  db.prepare("UPDATE tasks SET waiting_for='the Chief', waiting_since=? WHERE id=?").run(f.now, job);
  f.set(f.now + 30 * min);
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
    assert.equal(rowFor(g.lead, a).line, row);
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
  assert.deepEqual([rowFor(g.lead, a).line, a.runningCount, a.waitingCount], ["running", 1, 0]);
  f.task({ title: "Check the chart", status: "review", goal: g.id });
  f.set(f.now + 30 * min);
  a = await f.attention();
  assert.deepEqual([rowFor(g.lead, a).line, a.runningCount, a.waitingCount], ["running", 2, 0]);
});
