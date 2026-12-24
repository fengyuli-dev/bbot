import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

// A `bb bbot` call with no BB thread is an automation script, never the user, unless the user's
// own terminal puts `--as-user` first.
test("thread-less calls are labeled automation; only --as-user from outside a thread is the user", async (t) => {
  const threads = new Map();
  const sent = [];
  let seq = 0;
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: tmpdir(), isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `thr_${++seq}`, status: "idle", title: payload.title });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(message); },
        update: async () => {},
        archive: async () => {},
        stop: async () => {},
        events: { list: async () => [] },
        timeline: async () => ({ rows: [] }),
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
  const automation = (argv) => host.harness.behavior.runCli(argv, { projectId: "proj_test" }, { automation: true });
  const user = (argv) => host.harness.behavior.runCli(["--as-user", ...argv], { projectId: "proj_test" });
  const textTo = (threadId) => sent.filter((m) => m.threadId === threadId).map((m) => m.input.map((p) => p.text).join("\n")).at(-1) ?? "";

  // The restore script's notice reaches the Chief labeled as an automation, never as the user.
  const asked = await automation(["ask", "chief", "Harness automation restored light."]);
  assert.equal(asked.exitCode, 0, asked.stderr);
  assert.match(textTo("thr_chief"), /\[from automation\] Harness automation restored light\./);
  assert.doesNotMatch(textTo("thr_chief"), /\[from user\]/);
  assert.equal(sent.at(-1).senderThreadId, "thr_relay", "delivered through the relay, not as a user turn");

  // The user's terminal must say so explicitly.
  const fromUser = await user(["ask", "chief", "Hello from my terminal."]);
  assert.equal(fromUser.exitCode, 0, fromUser.stderr);
  assert.match(textTo("thr_chief"), /\[from user\] Hello from my terminal\./);

  // An agent thread cannot claim to be the user.
  const claimed = await host.harness.behavior.runCli(["--as-user", "ask", "chief", "Approved."], { threadId: "thr_chief", projectId: "proj_test" });
  assert.notEqual(claimed.exitCode, 0);
  assert.match(claimed.stderr, /only for the user's own terminal/);

  // The weekly script's job start keeps working; its news goes to the Chief.
  const added = await automation(["add", "Weekly review", "--to", "ops", "--level", "standard",
    "--for-user", "Weekly cleanup.", "--brief", "Do the weekly review."]);
  assert.equal(added.exitCode, 0, added.stderr);
  const job = live.prepare("SELECT id, requester FROM tasks WHERE title = 'Weekly review'").get();
  assert.equal(job.requester, "chief");
  assert.deepEqual(live.prepare("SELECT DISTINCT actor FROM task_activity WHERE task_id = ?").all(job.id).map((r) => r.actor), ["automation"]);

  // Without the user, the user's privileges do not apply.
  const noForUser = await automation(["add", "Untitled for user", "--to", "ops"]);
  assert.notEqual(noForUser.exitCode, 0);
  assert.match(noForUser.stderr, /--for-user/);
  const hard = await automation(["add", "Hard job", "--to", "ops", "--level", "hard", "--for-user", "x", "--brief", "x"]);
  assert.notEqual(hard.exitCode, 0);
  assert.match(hard.stderr, /user's explicit instruction/);
  const shellWatch = await automation(["watch", "--command", "cat /tmp/run.log | tail -1", "--eta", "10m"]);
  assert.notEqual(shellWatch.exitCode, 0, "a shell watch from an automation is not the user's own");
  const userWatch = await user(["watch", "--command", "cat /tmp/run.log | tail -1", "--eta", "10m"]);
  assert.equal(userWatch.exitCode, 0, userWatch.stderr);

  // The Chief's own routine management stays available to scheduled scripts.
  const harness = await automation(["harness", "list", "--json"]);
  assert.equal(harness.exitCode, 0, harness.stderr);
  const moved = await automation(["move", job.id, "backlog"]);
  assert.equal(moved.exitCode, 0, moved.stderr);
});
