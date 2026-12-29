import { bootTeam } from "./team-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const text = (m) => m.input.map((b) => b.text).join("\n");

test("finish notices reach whoever asked for the job at once", async (t) => {
  const { threads, sent, live, ok } = await bootTeam(t, plugin);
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

  // 2. An old job with no recorded requester defaults to the Chief, not the assignee's desk.
  await ok(["add", "Old job", "--name", "old-job", "--to", "rollout", "--review", "none", "--for-user", "Old job."], "thr_chief");
  live.prepare("UPDATE tasks SET requester = NULL WHERE id = 'old-job'").run();
  run("old-job", "thr_old");
  const beforeOld = sent.length;
  await ok(["done", "--summary", "Old job finished", "--for-user", "Old job done."], "thr_old");
  await settle();
  assert.ok(sent.slice(beforeOld).some((m) => m.threadId === "thr_chief" && /old-job[\s\S]*is DONE[\s\S]*Old job finished/.test(text(m))));
  assert.deepEqual(inbox("rollout"), []);

  // 3. A desk's own job reports to that desk, urgently, not to the Chief.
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

});
