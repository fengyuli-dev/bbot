import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const text = (m) => m.input.map((b) => b.text).join("\n");

async function boot(t) {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [] }] },
      providers: { list: async () => [{ id: "codex" }, { id: "claude" }, { id: "acp-devin" }] },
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
        timeline: async () => ({ items: [] }),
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
  const now = Date.now();
  for (const handle of ["research", "writer", "rollout"]) {
    const deskId = `thr_desk_${handle}`;
    threads.set(deskId, makeThreadResponse({ id: deskId, status: "idle" }));
    db.prepare(`INSERT OR REPLACE INTO specialists (handle, name, mission, desk_thread_id, enabled, max_parallel, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 2, ?, ?)`).run(handle, handle, `${handle} desk`, deskId, now, now);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  return { host, live, threads, spawned, sent, cli, ok };
}

test("holistic fixes: dependency gate, duplicate notice, writer ask, rule filed, goal add, brief gate, harness list, eta", async (t) => {
  const { live, threads, sent, cli, ok } = await boot(t);

  // 1. Dependency gate: add --start with unfinished dependency stays ready; direct start refuses.
  await ok(["add", "First job", "--name", "dep-first", "--to", "research", "--for-user", "First step."], "thr_chief");
  const depOut = await ok(
    ["add", "Second job", "--name", "dep-second", "--to", "research", "--depends", "dep-first", "--for-user", "Second step.", "--start"],
    "thr_chief",
  );
  assert.match(depOut, /waiting on dep-first/i);
  assert.equal(live.prepare("SELECT status FROM tasks WHERE id = 'dep-second'").get().status, "ready");
  const directStart = await cli(["start", "dep-second"], "thr_chief");
  assert.notEqual(directStart.exitCode, 0);
  assert.match(directStart.stderr, /waits for dep-first/i);

  // 2. Duplicate-work visibility: creating another active job for same assignee lists active nearby jobs.
  const dupOut = await ok(["add", "Another research job", "--name", "dup-check", "--to", "research", "--for-user", "Check overlap."], "thr_chief");
  assert.match(dupOut, /Active nearby jobs:.*dep-second/);

  // 3. goal add rejects --level hard (always user-facing).
  const badGoal = await cli(["goal", "add", "Test goal", "--title", "Test goal", "--level", "hard"], "thr_chief");
  assert.notEqual(badGoal.exitCode, 0);
  assert.match(badGoal.stderr, /user-facing/i);

  // 4. ask @writer does NOT park worker in waiting_for, whereas ask @rollout does.
  threads.set("thr_w1", makeThreadResponse({ id: "thr_w1", status: "active" }));
  live.prepare("UPDATE tasks SET status = 'running', thread_id = 'thr_w1', started_at = ? WHERE id = 'dep-first'").run(Date.now());
  await ok(["ask", "@writer", "Result ready for report."], "thr_w1");
  assert.equal(live.prepare("SELECT waiting_for FROM tasks WHERE id = 'dep-first'").get().waiting_for, null);
  await ok(["ask", "@rollout", "Which cluster?"], "thr_w1");
  assert.equal(live.prepare("SELECT waiting_for FROM tasks WHERE id = 'dep-first'").get().waiting_for, "@rollout");

  // 5. rule filed is bookkeeping-only (no broadcast storm).
  await ok(["rule", "add", "Keep replies short."], "thr_chief");
  const sentBefore = sent.length;
  const filedOut = await ok(["rule", "filed", fixtureId("B", 1), "AGENTS.md"], "thr_chief");
  assert.match(filedOut, new RegExp(String.raw`${fixtureId("B", 1)} filed in AGENTS\.md`));
  assert.equal(sent.length, sentBefore, "rule filed must not broadcast to live threads");

  // 6. brief --task refuses unfinished or in-review job, succeeds when Done and reviewed.
  const badBrief = await cli(["brief", "--task", "dep-first"], "thr_chief");
  assert.notEqual(badBrief.exitCode, 0);
  assert.match(badBrief.stderr, /wait until it is Done and reviewed/i);
  live.prepare("UPDATE tasks SET status = 'done', review_mode = 'none', finished_at = ? WHERE id = 'dep-first'").run(Date.now());
  await ok(["brief", "--task", "dep-first"], "thr_chief");

  // 7. harness list derives tier tags from live assignments instead of stale notes.
  const hOut = await ok(["harness", "list"], "thr_chief");
  assert.match(hOut, /\[(user-facing|hard|standard|light|unused)/);
  assert.doesNotMatch(hOut, /not assigned to any level/);

  // 8. eta classifies @research workflow review as research, not plugin change.
  const revOut = await ok(
    ["add", "Audit review: queue and retries", "--name", "wf-eta-test", "--to", "research", "--for-user", "Review queue handling."],
    "thr_chief",
  );
  assert.doesNotMatch(revOut, /plugin change/);
  await settle();
});
