import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

// A job's finish (and any block, failure or stall) reaches its goal lead at once, while
// routine progress lines batch until the quiet or maximum window elapses.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const text = (m) => m.input.map((b) => b.text).join("\n");

test("a goal job's finish reaches its lead at once; routine lines batch 45 s / 3 min", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `thr_${spawned.length + 1}`, status: "idle", title: payload.title });
          spawned.push({ thread, ...payload });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(message); },
        update: async () => {},
        archive: async () => {},
        stop: async () => {},
        events: { list: async () => [] },
        promptHistory: async () => [],
        queuedMessages: { list: async () => [], delete: async () => {} },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const ok = async (argv, threadId) => {
    const result = await withReview(host, argv, { threadId, projectId: "proj_test" });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const queued = (goalId) => live.prepare("SELECT text FROM chief_inbox WHERE recipient = ?").all(`goal:${goalId}`).map((r) => r.text);

  const added = await ok(["goal", "add", "Draw the latency chart", "--title", "Draw the latency chart"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];

  // A job under the goal whose notices go through the goal mailbox.
  await ok(["add", "Make the chart", "--name", "chart", "--to", "ops", "--review", "none", "--for-user", "Make the chart."]);
  live.prepare(`UPDATE tasks SET goal_id = ?, parent_id = NULL, status = 'running', thread_id = 'thr_chart' WHERE id = 'chart'`).run(goalId);
  threads.set("thr_chart", makeThreadResponse({ id: "thr_chart", status: "active" }));

  // Routine progress waits for the batch window.
  const before = sent.length;
  await ok(["report", "--progress", "Chart drafted, polishing labels"], "thr_chart");
  await settle();
  assert.equal(sent.slice(before).some((m) => m.threadId === lead), false, "a progress note batches");
  assert.equal(queued(goalId).length, 1);

  // The job finishing delivers the mailbox at once, progress note included.
  const doneAt = Date.now();
  await ok(["done", "--summary", "Chart at charts/latency.html", "--for-user", "The chart is ready."], "thr_chart");
  await settle();
  const toLead = sent.slice(before).filter((m) => m.threadId === lead);
  assert.equal(toLead.length, 1, "one digest reaches the lead");
  assert.match(text(toLead[0]), /\[goal inbox\] 2 updates[\s\S]*Chart drafted[\s\S]*chart[\s\S]*is DONE[\s\S]*charts\/latency\.html/);
  assert.ok(Date.now() - doneAt < 5_000, "delivered within seconds of the finish");
  assert.deepEqual(queued(goalId), []);
  assert.equal(sent.slice(before).some((m) => m.threadId === "thr_chief"), false, "the Chief does not get a duplicate");

  // A blocked job is urgent too.
  await ok(["add", "Second chart", "--name", "chart-two", "--to", "ops", "--review", "none", "--for-user", "Make another chart."]);
  live.prepare(`UPDATE tasks SET goal_id = ?, parent_id = NULL, status = 'running', thread_id = 'thr_chart2' WHERE id = 'chart-two'`).run(goalId);
  threads.set("thr_chart2", makeThreadResponse({ id: "thr_chart2", status: "active" }));
  const beforeBlock = sent.length;
  await ok(["block", "--reason", "Need the dashboard URL"], "thr_chart2");
  await settle();
  assert.ok(sent.slice(beforeBlock).some((m) => m.threadId === lead && /is BLOCKED: Need the dashboard URL/.test(text(m))));
  assert.deepEqual(queued(goalId), []);

  // A job parented to the goal (how a lead's jobs are filed) reaches the lead at once too:
  // its notice is not left in the batched mailbox, and queued chatter rides along.
  await ok(["add", "Third chart", "--name", "chart-three", "--to", "ops", "--review", "none", "--for-user", "Make a third chart."]);
  live.prepare(`UPDATE tasks SET goal_id = ?, parent_id = ?, status = 'running', thread_id = 'thr_chart3' WHERE id = 'chart-three'`)
    .run(goalId, live.prepare("SELECT plan_task_id FROM goals WHERE id = ?").get(goalId).plan_task_id);
  threads.set("thr_chart3", makeThreadResponse({ id: "thr_chart3", status: "active" }));
  assert.equal(live.prepare("SELECT t.thread_id FROM tasks t JOIN goals g ON g.plan_task_id = t.id WHERE g.id = ?").get(goalId).thread_id, lead);
  const beforeParent = sent.length;
  await ok(["report", "--progress", "Third chart half done"], "thr_chart3");
  await settle();
  assert.equal(sent.slice(beforeParent).some((m) => m.threadId === lead), false, "a progress note still batches");
  await ok(["done", "--summary", "Third chart at charts/third.html", "--for-user", "The third chart is ready."], "thr_chart3");
  await settle();
  const parentDigest = sent.slice(beforeParent).filter((m) => m.threadId === lead);
  assert.equal(parentDigest.length, 1);
  assert.match(text(parentDigest[0]), /\[goal inbox\][\s\S]*Third chart half done[\s\S]*chart-three[\s\S]*is DONE/);
  assert.deepEqual(queued(goalId), []);

  // The goal window holds routine progress lines 15 min quiet / 30 min max.
  const tick = async () => {
    const service = host.harness.behavior.runService("mailboxes");
    await settle();
    service.controller.abort();
    await service.done;
  };
  const beforeWindow = sent.length;
  await ok(["report", "--progress", "Still checking colors"], "thr_chart2");
  live.prepare("UPDATE chief_inbox SET at = ? WHERE recipient = ?").run(Date.now() - 14 * 60_000, `goal:${goalId}`);
  await tick();
  assert.equal(sent.slice(beforeWindow).some((m) => m.threadId === lead), false, "14 min of quiet is not enough");
  live.prepare("UPDATE chief_inbox SET at = ? WHERE recipient = ?").run(Date.now() - 16 * 60_000, `goal:${goalId}`);
  await tick();
  assert.ok(sent.slice(beforeWindow).some((m) => m.threadId === lead && /Still checking colors/.test(text(m))), "15 min of quiet delivers");
  assert.deepEqual(queued(goalId), []);
});
