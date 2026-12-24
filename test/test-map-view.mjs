import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("map CLI shows only agent tasks and links, and retires milestone/decision boxes", async (t) => {
  const threads = new Map();
  let seq = 0;
  const host = createFakePluginHost({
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
          const thread = makeThreadResponse({ id: `thr_${++seq}`, status: "idle", title: payload.title });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async () => {},
        update: async () => {},
        archive: async () => {},
        events: { list: async () => [] },
        promptHistory: async () => [],
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  const now = Date.now();
  db.prepare("INSERT INTO goals (id, title, text, criteria, status, created_at, updated_at) VALUES (1, 'Ship feature', 'Ship feature', '', 'open', ?, ?)").run(now, now);
  db.prepare(`INSERT INTO tasks (id, seq, kind, title, goal_id, status, priority, review_mode, position, created_at, updated_at) VALUES ('${fixtureId("o", 1)}', 1, 'goal', 'Ship feature', 1, 'running', 'medium', 'agent', 1, ?, ?)`).run(now, now);
  db.prepare("INSERT INTO tasks (id, seq, kind, title, goal_id, status, priority, review_mode, position, created_at, updated_at) VALUES ('build-it', 2, 'task', 'Build it', 1, 'running', 'medium', 'agent', 2, ?, ?)").run(now, now);
  db.prepare("INSERT INTO tasks (id, seq, kind, title, goal_id, status, priority, review_mode, position, created_at, updated_at) VALUES ('test-it', 3, 'task', 'Test it', 1, 'ready', 'medium', 'agent', 3, ?, ?)").run(now, now);
  db.prepare("INSERT INTO map_nodes (id, goal_id, kind, label, status, created_at, updated_at) VALUES (1, 1, 'milestone', 'Legacy milestone', 'open', ?, ?)").run(now, now);
  db.prepare("INSERT INTO task_links (a, rel, b, created_at) VALUES ('build-it', 'feeds', 'test-it', ?)").run(now);
  db.prepare(`INSERT INTO task_links (a, rel, b, created_at) VALUES ('test-it', 'feeds', '${fixtureId("N", 1)}', ?)`).run(now);

  const cli = (argv) => host.harness.behavior.runCli(argv, { projectId: "proj_test" });

  const addRes = await cli(["map", "add", fixtureId("O", 1), "Release"]);
  assert.notEqual(addRes.exitCode, 0);
  assert.match(addRes.stderr, /retired/i);

  const doneRes = await cli(["map", "done", fixtureId("N", 1)]);
  assert.notEqual(doneRes.exitCode, 0);
  assert.match(doneRes.stderr, /retired/i);

  const linkNodeRes = await cli(["link", "build-it", "feeds", fixtureId("N", 1)]);
  assert.notEqual(linkNodeRes.exitCode, 0);
  assert.match(linkNodeRes.stderr, /retired/i);

  const linkGoalRes = await cli(["link", fixtureId("o", 1), "feeds", "test-it"]);
  assert.notEqual(linkGoalRes.exitCode, 0);
  assert.match(linkGoalRes.stderr, /not an agent task/i);

  const out = await cli(["map", fixtureId("O", 1)]);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /build-it/);
  assert.match(out.stdout, /test-it/);
  assert.match(out.stdout, /build-it feeds test-it/);
  assert.doesNotMatch(out.stdout, /\bo-1\b/);
  assert.doesNotMatch(out.stdout, new RegExp(String.raw`${fixtureId("N", 1)}`));
  assert.doesNotMatch(out.stdout, /Legacy milestone/);
});
