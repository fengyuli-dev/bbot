import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const text = (m) => m.input.map((b) => b.text).join("\n");

test("finish notices reach whoever asked for the job at once", async (t) => {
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
  const inbox = (recipient) => live.prepare("SELECT text FROM chief_inbox WHERE recipient = ?").all(recipient).map((r) => r.text);
  const requester = (id) => live.prepare("SELECT requester FROM tasks WHERE id = ?").get(id).requester;
  const run = (id, thread) => {
    live.prepare(`UPDATE tasks SET status = 'running', review_mode = 'none', thread_id = ? WHERE id = ?`).run(thread, id);
    threads.set(thread, makeThreadResponse({ id: thread, status: "active" }));
  };

  // 1. The Chief starts a one-off job with no goal and must hear immediately when it finishes.
  await ok(["add", "Check the resize escalation", "--name", "resize", "--to", "rollout", "--review", "none", "--for-user", "Check the resize."], "thr_chief");
  assert.equal(requester("resize"), "chief");
  run("resize", "thr_resize");
  const longSummary = `Root cause found. ${"Evidence line with a path and a number. ".repeat(80)}END-OF-SUMMARY`;
  assert.ok(longSummary.length > 3000);
  const before = sent.length;
  const doneAt = Date.now();
  await ok(["done", "--summary", longSummary, "--for-user", "The resize was escalated correctly."], "thr_resize");
  await settle();
  const toChief = sent.slice(before).filter((m) => m.threadId === "thr_chief");
  assert.equal(toChief.length, 1, "the Chief hears at once, without waiting for a batch window");
  assert.ok(Date.now() - doneAt < 5_000, "delivered within seconds of the finish");
  assert.match(text(toChief[0]), /\[chief inbox\][\s\S]*resize @rollout[\s\S]*is DONE[\s\S]*Root cause found/);
  assert.match(text(toChief[0]), /END-OF-SUMMARY/, "the full summary, not clipped");
  assert.deepEqual(inbox("chief"), []);
  assert.deepEqual(inbox("rollout"), [], "the assignee's desk gets no copy");
  const rolloutDesk = live.prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'rollout'").get()?.desk_thread_id;
  if (rolloutDesk) assert.equal(sent.slice(before).some((m) => m.threadId === rolloutDesk), false);

  // 2. A Chief job that blocks reaches the Chief at once too.
  await ok(["add", "Look at the logs", "--name", "logs", "--to", "rollout", "--review", "none", "--for-user", "Look at logs."], "thr_chief");
  run("logs", "thr_logs");
  const beforeBlock = sent.length;
  await ok(["block", "--reason", "Need the cluster name"], "thr_logs");
  await settle();
  assert.ok(sent.slice(beforeBlock).some((m) => m.threadId === "thr_chief" && /logs[\s\S]*is BLOCKED: Need the cluster name/.test(text(m))));

  // 3. An old job with no recorded requester defaults to the Chief, not the assignee's desk.
  await ok(["add", "Old job", "--name", "old-job", "--to", "rollout", "--review", "none", "--for-user", "Old job."], "thr_chief");
  live.prepare("UPDATE tasks SET requester = NULL WHERE id = 'old-job'").run();
  run("old-job", "thr_old");
  const beforeOld = sent.length;
  await ok(["done", "--summary", "Old job finished", "--for-user", "Old job done."], "thr_old");
  await settle();
  assert.ok(sent.slice(beforeOld).some((m) => m.threadId === "thr_chief" && /old-job[\s\S]*is DONE[\s\S]*Old job finished/.test(text(m))));
  assert.deepEqual(inbox("rollout"), []);

  // 4. A desk's own job reports to that desk, urgently, not to the Chief.
  let opsDesk = live.prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'ops'").get()?.desk_thread_id;
  if (!opsDesk) {
    opsDesk = "thr_opsdesk";
    live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'ops'").run(opsDesk);
  }
  threads.set(opsDesk, makeThreadResponse({ id: opsDesk, status: "idle" }));
  await ok(["add", "Prune worktrees", "--name", "prune", "--for-user", "Prune worktrees."], opsDesk);
  assert.equal(requester("prune"), "@ops");
  run("prune", "thr_prune");
  const beforeDesk = sent.length;
  await ok(["done", "--summary", "Pruned 4 worktrees", "--for-user", "Pruned."], "thr_prune");
  await settle();
  assert.ok(sent.slice(beforeDesk).some((m) => m.threadId === opsDesk && /\[desk inbox\][\s\S]*prune[\s\S]*is DONE[\s\S]*Pruned 4 worktrees/.test(text(m))),
    "the desk that asked hears at once");
  assert.equal(sent.slice(beforeDesk).some((m) => m.threadId === "thr_chief"), false, "the Chief gets no duplicate");
  assert.deepEqual(inbox("ops"), []);

  // 5. A job created by another job's agent reports to that agent while it is still open.
  await ok(["add", "Parent work", "--name", "asker", "--to", "rollout", "--review", "none", "--for-user", "Asker."], "thr_chief");
  run("asker", "thr_asker");
  await ok(["add", "Side check", "--name", "side", "--to", "bench", "--for-user", "Side check."], "thr_asker");
  assert.equal(requester("side"), "task:asker");
  run("side", "thr_side");
  const beforeSide = sent.length;
  await ok(["done", "--summary", "Side check passed", "--for-user", "Passed."], "thr_side");
  await settle();
  assert.ok(sent.slice(beforeSide).some((m) => m.threadId === "thr_asker" && /side[\s\S]*is DONE[\s\S]*Side check passed/.test(text(m))));
  assert.equal(sent.slice(beforeSide).some((m) => m.threadId === "thr_chief"), false);
});
