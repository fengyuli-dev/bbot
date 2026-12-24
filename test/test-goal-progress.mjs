import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";
import { progressDue } from "../src/progress.ts";

const pt = (time) => Date.parse(`2026-12-15T${time}:00-08:00`);
const hour = 3_600_000;

test("California deadlines slow down at 11 PM, resume at 9 AM, and use elapsed hours across DST", () => {
  assert.equal(progressDue(pt("20:59"), 120), pt("22:59"));
  assert.equal(progressDue(pt("21:00"), 120), pt("21:00") + 4 * hour);
  assert.equal(progressDue(pt("01:00"), 60), pt("05:00"));
  assert.equal(progressDue(pt("06:30"), 120), pt("09:00"));
  assert.equal(progressDue(pt("07:30"), 120), pt("09:30"));
  assert.equal(progressDue(pt("09:00"), 90), pt("10:30"));
  assert.equal(progressDue(Date.parse("2026-03-08T00:30-08:00"), 120), Date.parse("2026-03-08T05:30-07:00"));
  assert.equal(progressDue(Date.parse("2026-11-01T00:30-07:00"), 120), Date.parse("2026-11-01T03:30-08:00"));
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bb-progress-"));
  const refs = join(root, ".bbot/roles/agent-team/references");
  await mkdir(refs, { recursive: true });
  await writeFile(join(refs, "bb.md"), "### Progress due\n\nProgress is due for {goals}. Run bb bbot brief.\n");
  const sent = [], threads = new Map(), rows = [], prompts = [];
  let now = pt("09:00");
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
        timeline: async ({ beforeAnchorId }) => {
          // Split the latest turn across pages.
          if (rows.length > 1 && !beforeAnchorId) return {
            rows: rows.slice(-1), timelinePage: { olderCursor: { anchorId: "older", anchorSeq: 1 } },
          };
          return { rows: beforeAnchorId ? rows.slice(0, -1) : rows, timelinePage: { olderCursor: null } };
        },
        events: { list: async () => [] },
        promptHistory: async () => prompts,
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
  let seq = 1000;
  const job = (goalId, status = "running") => {
    seq++;
    db().prepare(`INSERT INTO tasks
      (id, seq, kind, title, brief, status, priority, review_mode, position, created_at, updated_at, goal_id)
      VALUES (?, ?, 'task', ?, '', ?, 'normal', 'agent', ?, ?, ?, ?)`)
      .run(`job-${seq}`, seq, `job-${seq}`, status, seq, now, now, goalId);
    return `job-${seq}`;
  };
  // Each goal starts with one running job: progress is only due while work runs.
  const add = async (name, running = true) => {
    const result = await ok(["goal", "add", name, "--title", name]);
    if (running) job(Number(result.match(/O-(\d+)/)[1]));
    return result.match(/@thread:(\S+)/)[1];
  };
  const lead = await add("Check progress");
  return {
    db, add, job, lead, run, ok, rows, prompts,
    reminders: () => sent.filter((m) => m.input.some((b) => b.text.includes("Progress is due"))),
    state: (patch) => threads.set(lead, { ...threads.get(lead), ...patch }),
    fail: (value) => { fail = value; },
    reload: async () => { host = await host.harness.lifecycle.reload(plugin); },
    status: async () => JSON.parse(await ok(["status", "--json"])).goals,
    idle: () => host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead), lastAssistantText: "reply" }),
    tick: async (time) => {
      now = pt(time);
      const service = host.harness.behavior.runService("goal-progress");
      await new Promise((resolve) => setImmediate(resolve));
      service.controller.abort();
      await service.done;
    },
  };
}

test("only visible replies reset a lead's clock, including backfill and a briefed team reply", async (t) => {
  const f = await fixture(t);
  const prompt = (n, time, team) => ({
    id: `p${n}`, turnId: `t${n}`, createdAt: pt(time), kind: "conversation", role: "user",
    initiator: team ? "agent" : "user", text: team ? "Team update for this goal" : "How is it going?",
  });
  const reply = (n, time) => ({
    id: `a${n}`, turnId: `t${n}`, createdAt: pt(time), kind: "conversation", role: "assistant", text: "reply",
  });
  f.rows.push(prompt(1, "09:10", false), reply(1, "09:11"), prompt(2, "10:00", true), reply(2, "10:01"));
  await f.tick("11:10");
  assert.equal(f.reminders().length, 0);
  assert.equal((await f.status())[0].lastUpdateAt, pt("09:11"));
  assert.match(await f.ok(["status"]), /last update .*9:11 AM PST · next due .*11:11 AM PST/);
  await f.tick("11:11");
  assert.equal(f.reminders().length, 1);
  const m = f.reminders()[0];
  assert.equal(m.threadId, f.lead);
  assert.equal(m.senderThreadId, "thr_relay");
  assert.equal(m.input[0].text, "Team update for this goal");
  assert.equal(m.input[1].visibility, "agent-only");
  assert.match(m.input[1].text, new RegExp(String.raw`${fixtureId("O", 1)}.*bb bbot brief`));
  assert.equal((await f.status())[0].lastUpdateAt, pt("09:11"));
  f.rows.push(prompt(3, "11:12", true));
  await f.ok(["brief"], f.lead);
  await f.idle();
  assert.equal((await f.status())[0].lastUpdateAt, pt("09:11"), "a marker is not a message");
  f.rows.push(reply(3, "11:14"));
  await f.idle();
  assert.equal((await f.status())[0].nextDueAt, pt("13:14"));
  f.rows.push(prompt(4, "12:00", true), reply(4, "12:01"));
  await f.idle();
  await f.tick("13:13");
  assert.equal(f.reminders().length, 1);
  await f.tick("13:14");
  assert.equal(f.reminders().length, 2);
});

test("per-goal settings, busy leads, failed delivery, reload, and one reminder per interval", async (t) => {
  const f = await fixture(t);
  const set = (value) => ["goal", "cadence", fixtureId("O", 1), value];
  for (const bad of ["0h", "1m", "-1h", "5h", "12hours"]) assert.notEqual((await f.run(set(bad), f.lead)).exitCode, 0);
  assert.notEqual((await f.run(set("1h"), "thr_other")).exitCode, 0);
  assert.match(await f.ok(set("90m"), f.lead), /10:30 AM/);
  f.state({ status: "active" });
  await f.tick("10:30");
  f.state({ status: "idle", queuedMessageCount: 1 });
  await f.tick("10:31");
  f.state({ queuedMessageCount: 0 });
  f.fail(true);
  await f.tick("10:32");
  assert.equal((await f.status())[0].lastNudgeAt, null);
  f.fail(false);
  await f.tick("10:33");
  assert.equal(f.reminders().length, 1);
  await f.reload();
  await f.tick("12:02");
  assert.equal((await f.status())[0].cadenceMinutes, 90);
  assert.equal(f.reminders().length, 1);
  await f.tick("12:03");
  assert.equal(f.reminders().length, 2);
  await f.ok(["goal", "met", fixtureId("O", 1), "--evidence", "All done"]);
  await f.tick("15:00");
  assert.equal(f.reminders().length, 2);
  assert.deepEqual(await f.status(), []);
  await f.ok(["goal", "reopen", fixtureId("O", 1), "--note", "Please continue"]);
  await f.tick("16:29");
  assert.equal(f.reminders().length, 2);
  await f.tick("16:30");
  assert.equal(f.reminders().length, 3);
  await f.ok(["goal", "drop", fixtureId("O", 1), "--note", "user: stop"]);
  await f.tick("19:00");
  assert.equal(f.reminders().length, 3);
});

test("one lead gets one combined reminder for all its due open goals", async (t) => {
  const f = await fixture(t);
  const other = await f.add("Follow up");
  assert.notEqual((await f.run(["goal", "cadence", fixtureId("O", 1), "1h"], other)).exitCode, 0);
  f.db().prepare("UPDATE tasks SET thread_id = ? WHERE id = (SELECT plan_task_id FROM goals WHERE id = 2)").run(f.lead);
  await f.tick("11:00");
  assert.equal(f.reminders().length, 1);
  assert.match(f.reminders()[0].input[1].text, new RegExp(String.raw`${fixtureId("O", 2)}, ${fixtureId("O", 1)}`));
  await f.tick("11:01");
  assert.equal(f.reminders().length, 1);
});

test("the first visible answer counts when its idle event automatically reopens a met goal", async (t) => {
  const f = await fixture(t);
  await f.ok(["goal", "met", fixtureId("O", 1), "--evidence", "All done"]);
  await f.tick("13:00");
  f.db().prepare(`INSERT OR IGNORE INTO specialists (handle, name, mission, enabled, created_at, updated_at)
    VALUES ('critic', 'Critic', 'Review', 1, 1, 1)`).run();
  f.prompts.push({ createdAt: pt("12:58"), input: [{ type: "text", text: "One more check" }] });
  f.rows.push(
    { id: "p", kind: "conversation", role: "user", initiator: "user", text: "One more check", createdAt: pt("12:58") },
    { id: "a", kind: "conversation", role: "assistant", text: "Checking", createdAt: pt("12:59") },
  );
  await f.idle();
  const [goal] = await f.status();
  assert.equal(goal.lastUpdateAt, pt("12:59"));
  assert.equal(goal.nextDueAt, pt("14:59"));
});

test("no progress reminder while a goal has no running job or is on user hold", async (t) => {
  const f = await fixture(t);
  f.db().prepare("UPDATE tasks SET status = 'blocked' WHERE goal_id = 1 AND kind = 'task'").run();
  await f.tick("12:00");
  assert.equal(f.reminders().length, 0, "blocked or standby goals get no reminder");
  assert.match(await f.ok(["status"]), /no update due: no running job except ones waiting on the user, or on user hold/);
  const id = f.job(1);
  await f.tick("12:01");
  assert.equal(f.reminders().length, 1, "running work makes the overdue update due");
  await f.ok(["goal", "hold", fixtureId("O", 1), "--reason", "user: wait for me"], f.lead);
  await f.tick("16:00");
  assert.equal(f.reminders().length, 1, "a user hold pauses reminders");
  await f.ok(["goal", "hold", fixtureId("O", 1), "--clear"], f.lead);
  f.db().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
  await f.tick("18:00");
  assert.equal(f.reminders().length, 1, "finished jobs leave nothing to report on a schedule");
});

test("no progress reminder while every running job waits on the user", async (t) => {
  const f = await fixture(t);
  const id = "job-1001";
  f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('worker', 'thr_w', ?, 'Merge prod', 'details', 'pending', ?)`).run(id, pt("09:05"));
  f.db().prepare(`INSERT INTO pause_reviews (kind, requester, task_id, action, reason, created_at)
    VALUES ('question', 'worker', ?, 'Ask', 'why', ?)`).run(id, pt("09:05"));
  f.db().prepare(`INSERT INTO concerns (about, task_id, text, for_user, created_at)
    VALUES (?, ?, 'User must decide', 1, ?)`).run(id, id, pt("09:05"));
  await f.tick("12:00");
  assert.equal(f.reminders().length, 0, "pending approval, pause and concern for the user");
  assert.match(await f.ok(["status"]), /no update due: no running job except ones waiting on the user/);
  f.db().prepare("UPDATE approvals SET status = 'granted'").run();
  await f.tick("12:01");
  assert.equal(f.reminders().length, 0, "a pause in review still waits");
  f.db().prepare("UPDATE pause_reviews SET verdict = 'allow'").run();
  await f.tick("12:02");
  assert.equal(f.reminders().length, 0, "an open concern for the user still waits");
  f.db().prepare("UPDATE concerns SET status = 'resolved'").run();
  await f.tick("12:03");
  assert.equal(f.reminders().length, 1);
  // One job waiting on the user does not hide another that is working.
  f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('worker', 'thr_w', ?, 'Merge prod', 'details', 'pending', ?)`).run(id, pt("12:04"));
  f.job(1);
  await f.tick("14:03");
  assert.equal(f.reminders().length, 2);
});
