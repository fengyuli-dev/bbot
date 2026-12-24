import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";
import { capacityDueAt, nextCapacityClock } from "../src/progress.ts";

const retiredSql = [...readFileSync(new URL("../src/team.ts", import.meta.url), "utf8")
  .match(/export const RETIRED_SPECIALISTS_MIGRATIONS = \[([\s\S]*?)\n?\];/)[1]
  .matchAll(/`([\s\S]*?)`/g)].map((m) => m[1]);

const pt = (time) => Date.parse(`2026-12-15T${time}:00-08:00`);
const min = 60_000;

test("capacity clocks reset when busy or waiting and use the earlier threshold when the last job stops", () => {
  assert.deepEqual(
    nextCapacityClock({ running: 2, waitingOnly: false, lowParallelSince: pt("09:00"), zeroJobsSince: pt("09:00") }, pt("09:10")),
    { lowParallelSince: null, zeroJobsSince: null },
  );
  assert.deepEqual(
    nextCapacityClock({ running: 0, waitingOnly: true, lowParallelSince: pt("09:00"), zeroJobsSince: pt("09:00") }, pt("09:10")),
    { lowParallelSince: null, zeroJobsSince: null },
  );
  assert.deepEqual(
    nextCapacityClock({ running: 1, waitingOnly: false, lowParallelSince: pt("09:00"), zeroJobsSince: pt("09:00") }, pt("09:10")),
    { lowParallelSince: pt("09:00"), zeroJobsSince: null },
  );
  // 50 min at 1 job then 0 jobs hits the 60 min total threshold at 10:00.
  assert.equal(
    capacityDueAt({ id: 1, leadThreadId: "t", running: 0, waitingOnly: false, lowParallelSince: pt("09:00"), zeroJobsSince: pt("09:50"), lastNudgeAt: null }),
    pt("10:00"),
  );
  // 10 min at 1 job then 0 jobs hits the 30 min zero-job threshold at 09:40.
  assert.equal(
    capacityDueAt({ id: 1, leadThreadId: "t", running: 0, waitingOnly: false, lowParallelSince: pt("09:00"), zeroJobsSince: pt("09:10"), lastNudgeAt: null }),
    pt("09:40"),
  );
  // Waiting only or >= 2 running jobs are never due.
  assert.equal(
    capacityDueAt({ id: 1, leadThreadId: "t", running: 0, waitingOnly: true, lowParallelSince: pt("09:00"), zeroJobsSince: pt("09:00"), lastNudgeAt: null }),
    null,
  );
  assert.equal(
    capacityDueAt({ id: 1, leadThreadId: "t", running: 2, waitingOnly: false, lowParallelSince: pt("09:00"), zeroJobsSince: null, lastNudgeAt: null }),
    null,
  );
});

for (const time of ["09:00", "22:45", "01:00", "07:00", "08:45"]) {
  test(`capacity at ${time} PT uses 30m for zero jobs, 60m for one and a 2h cooldown once something changes`, () => {
    const start = pt(time);
    const row = {
      id: 1, leadThreadId: "t", running: 0, waitingOnly: false,
      lowParallelSince: start, zeroJobsSince: start, lastNudgeAt: null,
    };
    assert.equal(capacityDueAt(row), start + 30 * min);
    assert.equal(capacityDueAt({ ...row, running: 1, zeroJobsSince: null }), start + 60 * min);
    const lastNudgeAt = start + 30 * min;
    // Nothing changed since the nudge: never due again.
    assert.equal(capacityDueAt({ ...row, lastNudgeAt }), null);
    assert.equal(capacityDueAt({ ...row, lastNudgeAt, lastChangeAt: lastNudgeAt }), null);
    // A change after the nudge: due again after the 2h cooldown.
    assert.equal(capacityDueAt({ ...row, lastNudgeAt, lastChangeAt: lastNudgeAt + min }), lastNudgeAt + 120 * min);
    // The idle clock restarted after the nudge (busy or waiting in between) also counts as a change.
    assert.equal(capacityDueAt({ ...row, lastNudgeAt, lowParallelSince: lastNudgeAt + 10 * min, zeroJobsSince: lastNudgeAt + 10 * min }), lastNudgeAt + 120 * min);
  });
}

async function fixture(t, startTime = "09:00") {
  const root = await mkdtemp(join(tmpdir(), "bb-capacity-"));
  const refs = join(root, ".bbot/roles/agent-team/references");
  await mkdir(refs, { recursive: true });
  await writeFile(
    join(refs, "bb.md"),
    [
      "### Running below capacity",
      "",
      '{goal}: Capacity test — you have {running} {jobs} running (cause of low concurrency is unmeasured; checking whether independent work could run in parallel). List what could run in parallel now (independent measurements, preparation, reviews, research) and start it, reply why the work is truly serial, or run `bb bbot goal hold {goal} --reason "<user\'s words>"` if the user put the goal on hold.',
      "",
      "### Approval requested",
      "",
      "Approval A-{id} requested.",
      "",
      "### Approval granted",
      "",
      "Approved.",
      "",
      "### Approval denied",
      "",
      "Denied.",
      "",
      "### Approval revoked",
      "",
      "Revoked.",
      "",
      "### Team message label",
      "",
      "Team update for this goal",
      "",
    ].join("\n"),
  );
  const sent = [], threads = new Map();
  let now = pt(startTime);
  t.mock.method(Date, "now", () => now);
  let fail = false;
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        spawn: async ({ title }) => {
          const thread = makeThreadResponse({ id: `thr_${threads.size}`, status: "idle", title });
          threads.set(thread.id, thread);
          return thread;
        },
        update: async () => {},
        send: async (message) => {
          if (fail) throw new Error("send failed");
          sent.push(message);
        },
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] },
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
  threads.set("thr_relay", makeThreadResponse({ id: "thr_relay", status: "idle" }));
  db().prepare("INSERT INTO strings (key, value) VALUES ('relayThreadId', 'thr_relay')").run();
  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId: "proj_test" });
  const ok = async (args, threadId) => {
    const result = await run(args, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const addGoal = async (name) => {
    const result = await ok(["goal", "add", name, "--title", name]);
    return result.match(/@thread:(\S+)/)[1];
  };
  let seq = 100;
  const insertJob = (id, goalId, status, extra = {}) => {
    seq++;
    db().prepare(`INSERT INTO tasks
      (id, seq, kind, title, brief, status, priority, review_mode, position, created_at, updated_at, goal_id, attention)
      VALUES (?, ?, 'task', ?, '', ?, 'normal', ?, ?, ?, ?, ?, ?)`)
      .run(id, seq, id, status, extra.reviewMode ?? "agent", seq, now, now, goalId, extra.attention ?? null);
  };
  const lead = await addGoal("parallel-goal");
  const dispatch = (threadId, initiator, senderThreadId, text) =>
    host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({
      thread: { id: threadId }, initiator, senderThreadId, input: { blocks: [{ type: "text", text, mentions: [] }] },
    }));
  return {
    db, addGoal, insertJob, lead, run, ok, sent, dispatch,
    setNow: (ts) => { now = typeof ts === "string" ? pt(ts) : ts; },
    nudges: () => sent.filter((m) => m.input.some((b) => b.text.includes("List what could run in parallel now"))),
    state: (patch, id = lead) => threads.set(id, { ...threads.get(id), ...patch }),
    fail: (value) => { fail = value; },
    reload: async () => { host = await host.harness.lifecycle.reload(plugin); },
    tick: async (time) => {
      if (time !== undefined) now = typeof time === "string" ? pt(time) : time;
      const service = host.harness.behavior.runService("goal-capacity");
      await new Promise((resolve) => setImmediate(resolve));
      service.controller.abort();
      await service.done;
    },
  };
}

test("nudges after 30 min with zero jobs, enforces 2h cooldown across reload, respects busy lead and failed sends", async (t) => {
  const f = await fixture(t, "09:00");
  await f.tick("09:29");
  assert.equal(f.nudges().length, 0);

  // Busy lead and queued messages defer without recording a nudge.
  f.state({ status: "active" });
  await f.tick("09:30");
  f.state({ status: "idle", queuedMessageCount: 1 });
  await f.tick("09:31");
  f.state({ queuedMessageCount: 0 });
  assert.equal(f.nudges().length, 0);

  // Failed delivery retries on next tick.
  f.fail(true);
  await f.tick("09:32");
  assert.equal(f.db().prepare("SELECT last_parallel_nudge_at FROM goals WHERE id = 1").get().last_parallel_nudge_at, null);
  f.fail(false);

  await f.tick("09:33");
  assert.equal(f.nudges().length, 1);
  const msg = f.nudges()[0];
  assert.equal(msg.threadId, f.lead);
  assert.equal(msg.senderThreadId, "thr_relay");
  assert.equal(msg.input[0].text, "Team update for this goal");
  assert.equal(msg.input[1].visibility, "agent-only");
  assert.match(msg.input[1].text, new RegExp(String.raw`${fixtureId("O", 1)}: Capacity test — you have 0 jobs running \(cause of low concurrency is unmeasured; checking whether independent work could run in parallel\)\. List what could run in parallel now \(independent measurements, preparation, reviews, research\) and start it, reply why the work is truly serial, or run \`bb bbot goal hold ${fixtureId("O", 1)} --reason "<user's words>"\` if the user put the goal on hold\.`));

  // Nothing changed: no repeat, even across reload.
  await f.reload();
  await f.tick("11:33");
  await f.tick("18:00");
  assert.equal(f.nudges().length, 1);
});

test("a nudge repeats only after something changes on the goal, and never sooner than 2h", async (t) => {
  const f = await fixture(t, "09:00");
  await f.tick("09:30");
  assert.equal(f.nudges().length, 1);
  // The lead answers that nothing can start; that answer is not a change.
  f.dispatch(f.lead, "agent", "thr_relay", "Nothing can start until the user picks the file.");
  await f.tick("13:00");
  assert.equal(f.nudges().length, 1);
  assert.equal(f.db().prepare("SELECT last_user_post_at FROM goals WHERE id = 1").get().last_user_post_at, null);

  // A user post in the lead thread is a change: due immediately once 2h passed since the nudge.
  f.setNow("13:05");
  assert.equal((await f.dispatch(f.lead, "user", null, "Use the December file.")).action, "proceed");
  await f.tick("13:05");
  assert.equal(f.nudges().length, 2);

  // A job status change soon after a nudge waits for the 2h cooldown.
  f.insertJob("prep", 1, "ready");
  f.setNow("13:20");
  await f.ok(["move", "prep", "cancelled"]);
  await f.tick("15:04");
  assert.equal(f.nudges().length, 2);
  await f.tick("15:05");
  assert.equal(f.nudges().length, 3);
  await f.tick("22:00");
  assert.equal(f.nudges().length, 3);
});

for (const [kind, open, close] of [
  ["approval",
    (f, at) => f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
      VALUES ('lead', ?, '${fixtureId("o", 1)}', 'Deploy', '', 'withdrawn', ?)`).run(f.lead, at),
    (f, at) => f.db().prepare("UPDATE approvals SET decided_at = ?").run(at)],
  ["pause",
    (f, at) => f.db().prepare(`INSERT INTO pause_reviews (kind, thread_id, requester, task_id, action, reason, created_at)
      VALUES ('question', ?, 'lead', '${fixtureId("o", 1)}', 'Ask the user', 'needs a file', ?)`).run(f.lead, at),
    (f, at) => f.db().prepare("UPDATE pause_reviews SET verdict = 'allow', decided_at = ?").run(at)],
  ["user question",
    (f, at) => f.db().prepare(`INSERT INTO concerns (about, task_id, text, for_user, status, created_at)
      VALUES ('file', '${fixtureId("o", 1)}', 'Which file?', 1, 'resolved', ?)`).run(at),
    (f, at) => f.db().prepare("UPDATE concerns SET resolved_at = ?").run(at)],
]) {
  test(`an ${kind} opening or closing after a nudge lets the next one fire`, async (t) => {
    const f = await fixture(t, "09:00");
    await f.tick("09:30");
    open(f, pt("09:00"));
    await f.tick("12:00");
    assert.equal(f.nudges().length, 1, `an ${kind} from before the nudge is not a change`);
    open(f, pt("12:00"));
    await f.tick("12:01");
    assert.equal(f.nudges().length, 2, `opening an ${kind}`);
    await f.tick("16:00");
    assert.equal(f.nudges().length, 2);
    close(f, pt("16:00"));
    await f.tick("16:01");
    assert.equal(f.nudges().length, 3, `closing an ${kind}`);
  });
}

test("nudges after 60 min with one job, never with two jobs, and restarts clock when dropping from two to one", async (t) => {
  const f = await fixture(t, "09:00");
  f.insertJob("job-a", 1, "running");
  await f.tick("09:30");
  assert.equal(f.nudges().length, 0, "1 running job waits 60m, not 30m");
  await f.tick("09:59");
  assert.equal(f.nudges().length, 0);
  await f.tick("10:00");
  assert.equal(f.nudges().length, 1);
  assert.match(f.nudges()[0].input[1].text, new RegExp(String.raw`${fixtureId("O", 1)}: Capacity test — you have 1 job running `));

  // Starting a 2nd job clears both clocks.
  f.insertJob("job-b", 1, "running");
  await f.tick("12:30");
  assert.equal(f.nudges().length, 1);
  const row = f.db().prepare("SELECT low_parallel_since, zero_jobs_since FROM goals WHERE id = 1").get();
  assert.deepEqual({ ...row }, { low_parallel_since: null, zero_jobs_since: null });

  // Dropping from 2 -> 1 at 13:00 starts a fresh 60m timer.
  f.db().prepare("UPDATE tasks SET status = 'done' WHERE id = 'job-b'").run();
  await f.tick("13:00");
  assert.equal(f.nudges().length, 1);
  await f.tick("13:59");
  assert.equal(f.nudges().length, 1);
  await f.tick("14:00");
  assert.equal(f.nudges().length, 2);
});

test("skips goals waiting only on an approval, user review, critic sign-off, or closed goals", async (t) => {
  const f = await fixture(t, "09:00");

  // Pending approval on the goal suppresses zero-job nudges and clears the timer.
  f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('coordinator of ${fixtureId("o", 1)}', ?, '${fixtureId("o", 1)}', 'Deploy prod', 'details', 'pending', ?)`).run(f.lead, pt("09:05"));
  await f.tick("09:35");
  await f.tick("11:00");
  assert.equal(f.nudges().length, 0);

  // Once the approval is decided, the goal gets a fresh 30m window.
  f.db().prepare("UPDATE approvals SET status = 'granted', decided_at = ? WHERE id = 1").run(pt("11:00"));
  await f.tick("11:01");
  assert.equal(f.nudges().length, 0);
  await f.tick("11:30");
  assert.equal(f.nudges().length, 0);
  await f.tick("11:31");
  assert.equal(f.nudges().length, 1);

  // 1 running job that itself has a pending approval is suppressed.
  f.insertJob("gated-job", 1, "running");
  f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('worker of gated-job', 'thr_w', 'gated-job', 'Merge prod', 'details', 'pending', ?)`).run(pt("11:35"));
  await f.tick("14:00");
  assert.equal(f.nudges().length, 1);

  // 0 running jobs with a task awaiting human review is suppressed.
  f.db().prepare("UPDATE approvals SET status = 'granted' WHERE id = 2").run();
  f.db().prepare("UPDATE tasks SET status = 'review', review_mode = 'human' WHERE id = 'gated-job'").run();
  await f.tick("15:00");
  assert.equal(f.nudges().length, 1);

  // Goal submitted for critic sign-off is suppressed.
  f.db().prepare("UPDATE tasks SET status = 'done' WHERE id = 'gated-job'").run();
  f.db().prepare(`UPDATE tasks SET status = 'review', attention = 'Waiting for the critic''s sign-off' WHERE id = '${fixtureId("o", 1)}'`).run();
  await f.tick("16:00");
  assert.equal(f.nudges().length, 1);

  // Closed goal never nudges; reopening restarts tracking cleanly.
  f.db().prepare(`UPDATE tasks SET status = 'running', attention = NULL WHERE id = '${fixtureId("o", 1)}'`).run();
  await f.ok(["goal", "met", fixtureId("O", 1), "--evidence", "Done"]);
  await f.tick("18:00");
  assert.equal(f.nudges().length, 1);
  f.setNow("18:00");
  await f.ok(["goal", "reopen", fixtureId("O", 1), "--note", "More work"]);
  await f.tick("18:29");
  assert.equal(f.nudges().length, 1);
  await f.tick("18:30");
  assert.equal(f.nudges().length, 2);
});

for (const running of [0, 1]) {
  test(`pending approval still nudges for independent research (running jobs: ${running})`, async (t) => {
    const f = await fixture(t, "09:05");
    if (running) f.insertJob("deploy", 1, "running");
    f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
      VALUES ('requester', ?, ?, 'Deploy', '', 'pending', ?)`)
      .run(running ? "thr_worker" : f.lead, running ? "deploy" : fixtureId("o", 1), pt("09:05"));
    f.insertJob("research", 1, "ready");
    await f.tick("09:05");
    await f.tick(running ? "10:04" : "09:34");
    assert.equal(f.nudges().length, 0);
    await f.tick(running ? "10:05" : "09:35");
    assert.equal(f.nudges().length, 1);
  });
}

test("a ready job dependent on a gated deploy cannot run until its dependency is done", async (t) => {
  const f = await fixture(t);
  f.insertJob("deploy", 1, "running");
  f.db().prepare(`INSERT INTO approvals (requester, task_id, action, details, status, created_at)
    VALUES ('worker', 'deploy', 'Deploy', '', 'pending', ?)`).run(pt("09:00"));
  f.insertJob("verify", 1, "ready");
  f.db().exec("INSERT INTO task_deps (task_id, depends_on) VALUES ('verify', 'deploy')");
  await f.tick("09:05");
  await f.tick("10:15");
  assert.equal(f.nudges().length, 0);
  assert.equal(f.db().prepare("SELECT low_parallel_since FROM goals WHERE id = 1").get().low_parallel_since, null);
});

test("a user review only pauses the timer until independent work is available", async (t) => {
  const f = await fixture(t);
  f.insertJob("decision", 1, "review", { reviewMode: "human" });
  f.insertJob("prep", 1, "ready");
  f.db().exec("INSERT INTO task_deps (task_id, depends_on) VALUES ('prep', 'decision')");
  await f.tick("09:00");
  await f.tick("10:00");
  assert.equal(f.nudges().length, 0);
  f.insertJob("research", 1, "done");
  f.db().exec("UPDATE task_deps SET depends_on = 'research' WHERE task_id = 'prep'");
  await f.tick("10:00");
  await f.tick("10:29");
  assert.equal(f.nudges().length, 0);
  await f.tick("10:30");
  assert.equal(f.nudges().length, 1);
});

test("a user question blocks its own job but leaves independent backlog work available", async (t) => {
  const f = await fixture(t);
  f.insertJob("deploy", 1, "running");
  f.db().prepare(`INSERT INTO concerns (about, task_id, text, for_user, created_at)
    VALUES ('deployment', 'deploy', 'Which target?', 1, ?)`).run(pt("09:00"));
  await f.tick("09:00");
  await f.tick("10:00");
  assert.equal(f.nudges().length, 0);
  f.insertJob("prep", 1, "backlog");
  await f.tick("10:00");
  await f.tick("10:59");
  assert.equal(f.nudges().length, 0);
  await f.tick("11:00");
  assert.equal(f.nudges().length, 1);
});

test("reopening restarts the idle clocks but keeps the goal's two-hour cooldown", async (t) => {
  const f = await fixture(t);
  await f.tick("09:30");
  assert.equal(f.nudges().length, 1);
  f.setNow("09:31");
  await f.ok(["goal", "met", fixtureId("O", 1), "--evidence", "Done"]);
  f.setNow("09:32");
  await f.ok(["goal", "reopen", fixtureId("O", 1), "--note", "More work"]);
  const row = f.db().prepare("SELECT low_parallel_since, zero_jobs_since FROM goals WHERE id = 1").get();
  assert.deepEqual({ ...row }, { low_parallel_since: pt("09:32"), zero_jobs_since: pt("09:32") });
  await f.tick("10:02");
  await f.tick("11:29");
  assert.equal(f.nudges().length, 1);
  await f.tick("11:30");
  assert.equal(f.nudges().length, 2);
});

test("recorded user hold suppresses nudges, surfaces in goal list/status/show, enforces permissions, and resets timer on clear", async (t) => {
  const f = await fixture(t, "09:00");

  // Unrelated thread (neither user, Chief, nor this goal's lead) is rejected.
  f.insertJob("worker-job", 1, "running");
  f.insertJob("research", 1, "ready");
  f.db().prepare("UPDATE tasks SET thread_id = 'thr_worker' WHERE id = 'worker-job'").run();
  const denied = await f.run(["goal", "hold", fixtureId("O", 1), "--reason", "user: hold"], "thr_worker");
  assert.notEqual(denied.exitCode, 0);
  assert.match(denied.stderr, /Only this goal's lead, the Chief or the user/);

  // Validation rejects missing or conflicting flags.
  assert.notEqual((await f.run(["goal", "hold", fixtureId("O", 1)], f.lead)).exitCode, 0);
  assert.notEqual((await f.run(["goal", "hold", fixtureId("O", 1), "--reason", "hold", "--clear"], f.lead)).exitCode, 0);

  // Lead records a user hold at 09:20: clears capacity clocks immediately and suppresses 1-job and 0-job nudges.
  f.setNow("09:20");
  const heldOut = await f.ok(["goal", "hold", fixtureId("O", 1), "--reason", "user: Hold until the next sprint"], f.lead);
  assert.match(heldOut, new RegExp(String.raw`${fixtureId("O", 1)} on user hold: user: Hold until the next sprint`));
  const heldRow = f.db().prepare("SELECT user_hold_reason, user_hold_at, low_parallel_since, zero_jobs_since FROM goals WHERE id = 1").get();
  assert.deepEqual({ ...heldRow }, {
    user_hold_reason: "user: Hold until the next sprint",
    user_hold_at: pt("09:20"),
    low_parallel_since: null,
    zero_jobs_since: null,
  });

  // Hold surfaces in goal list, status, and show o-n.
  const listOut = await f.ok(["goal", "list"]);
  assert.match(listOut, new RegExp(String.raw`${fixtureId("O", 1)} \[open, user hold\]`));
  assert.match(listOut, /User hold: user: Hold until the next sprint/);
  const statusOut = await f.ok(["status"]);
  assert.match(statusOut, /User hold: user: Hold until the next sprint/);
  const showOut = await f.ok(["show", fixtureId("o", 1)]);
  assert.match(showOut, /User hold: user: Hold until the next sprint/);

  // Held goal is never nudged at 1 job or 0 jobs, even across reload.
  await f.tick("11:00");
  f.db().prepare("UPDATE tasks SET status = 'done' WHERE id = 'worker-job'").run();
  await f.reload();
  await f.tick("12:00");
  assert.equal(f.nudges().length, 0);

  // Clearing the hold at 12:00 starts a fresh 30m zero-job timer (not an immediate nudge).
  f.setNow("12:00");
  const clearOut = await f.ok(["goal", "hold", fixtureId("O", 1), "--clear"], f.lead);
  assert.match(clearOut, new RegExp(String.raw`${fixtureId("O", 1)} user hold cleared`));
  const clearedRow = f.db().prepare("SELECT user_hold_reason, user_hold_at, low_parallel_since, zero_jobs_since FROM goals WHERE id = 1").get();
  assert.deepEqual({ ...clearedRow }, {
    user_hold_reason: null,
    user_hold_at: null,
    low_parallel_since: pt("12:00"),
    zero_jobs_since: pt("12:00"),
  });
  assert.doesNotMatch(await f.ok(["goal", "list"]), /user hold/i);
  await f.tick("12:29");
  assert.equal(f.nudges().length, 0);
  await f.tick("12:30");
  assert.equal(f.nudges().length, 1);

  // Closing a held goal clears the hold and forbids holding while closed.
  f.setNow("12:35");
  await f.ok(["goal", "hold", fixtureId("O", 1), "--reason", "user: pause"], f.lead);
  await f.ok(["goal", "met", fixtureId("O", 1), "--evidence", "Done"]);
  const closedHold = await f.run(["goal", "hold", fixtureId("O", 1), "--reason", "user: pause"]);
  assert.notEqual(closedHold.exitCode, 0);
  f.setNow("13:00");
  await f.ok(["goal", "reopen", fixtureId("O", 1), "--note", "Resume"]);
  const reopenedRow = f.db().prepare("SELECT user_hold_reason, user_hold_at FROM goals WHERE id = 1").get();
  assert.deepEqual({ ...reopenedRow }, { user_hold_reason: null, user_hold_at: null });
});

test("overnight nudges fire at 30 minutes with no jobs and repeat after two hours once something changed", async (t) => {
  const f = await fixture(t, "01:00");
  await f.tick("01:29");
  assert.equal(f.nudges().length, 0);
  await f.tick("01:30");
  assert.equal(f.nudges().length, 1);
  f.setNow("02:00");
  f.dispatch(f.lead, "user", null, "Go ahead with the next step.");
  await f.tick("03:29");
  assert.equal(f.nudges().length, 1);
  await f.tick("03:30");
  assert.equal(f.nudges().length, 2);
});

test("one job running across 11 PM still triggers a nudge at 60 minutes", async (t) => {
  const f = await fixture(t, "22:30");
  f.insertJob("job-a", 1, "running");
  await f.tick("23:29");
  assert.equal(f.nudges().length, 0);
  await f.tick("23:30");
  assert.equal(f.nudges().length, 1);
});

test("retired disabled @fleet and @reviewer definitions are removed when nothing active references them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-retired-"));
  const host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: { list: async () => [] },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const pre = host.bb.storage.database();
  pre.exec(`
    CREATE TABLE IF NOT EXISTS specialists (
      handle TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mission TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      provider_id TEXT,
      model TEXT,
      review_mode TEXT NOT NULL DEFAULT 'agent',
      max_parallel INTEGER NOT NULL DEFAULT 2,
      memory TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO specialists VALUES
      ('fleet', 'Fleet watcher', 'old', '', NULL, NULL, 'agent', 2, '', 0, 1, 1),
      ('reviewer', 'Reviewer', 'old', '', NULL, NULL, 'none', 3, '', 0, 1, 1),
      ('research', 'Researcher', 'live', '', NULL, NULL, 'agent', 3, '', 1, 1, 1);
  `);
  await plugin(host.bb);
  const remaining = host.bb.storage.database().prepare("SELECT handle FROM specialists ORDER BY handle").all().map((r) => r.handle);
  assert.deepEqual(remaining, ["research"]);

  // Active task reference preserves a disabled specialist.
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE specialists (handle TEXT PRIMARY KEY, name TEXT, mission TEXT, enabled INTEGER, desk_thread_id TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, assignee TEXT, status TEXT);
    CREATE TABLE routines (id INTEGER PRIMARY KEY, handle TEXT, enabled INTEGER);
    INSERT INTO specialists VALUES
      ('fleet', 'Fleet watcher', 'old', 0, NULL),
      ('reviewer', 'Reviewer', 'old', 0, NULL),
      ('research', 'Researcher', 'live', 1, 'thr_r');
    INSERT INTO tasks VALUES ('old-audit', 'reviewer', 'cancelled'), ('live-job', 'fleet', 'running');
  `);
  for (const sql of retiredSql) db.exec(sql);
  const kept = db.prepare("SELECT handle FROM specialists ORDER BY handle").all().map((r) => r.handle);
  assert.deepEqual(kept, ["fleet", "research"]);
  db.close();
});
