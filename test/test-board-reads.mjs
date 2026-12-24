import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("bulk board reads agree with task detail, including archived children, watches and dependencies", async (t) => {
  const host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [] }] },
      providers: { list: async () => [] },
    },
  });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO tasks (id, seq, kind, title, brief, summary, status, priority, review_mode,
    position, created_at, updated_at, parent_id) VALUES (?, ?, 'task', 'Task', 'Full brief', 'Result', ?, 'normal', 'agent', ?, ?, ?, ?)`);
  for (let i = 0; i < 14; i++) {
    insert.run("job-" + i, i + 1, i === 1 ? "done" : i === 2 ? "cancelled" : "ready", i, now,
      i === 1 ? 1 : now, i ? "job-0" : null);
  }
  db.exec(`INSERT INTO task_deps VALUES ('job-3','job-4'), ('job-3','job-1');
    INSERT INTO watches (id,kind,target,label,task_id,interval_sec,phase,state,created_at) VALUES
      ('w1','mr','mr','Second','job-3',60,'watching','running',2),
      ('w2','mr','mr','First','job-3',60,'pending',NULL,1)`);
  const rpc = (name, input) => host.harness.callRpc(name, input);
  const full = await rpc("board", { includeArchived: false });
  const compact = await rpc("board", { includeArchived: false, compact: true });
  assert.deepEqual(compact.tasks, full.tasks.map(task => ({ ...task, brief: "", summary: null })));
  assert.equal(full.tasks.length, 13);
  for (const id of ["job-0", "job-3", "job-5"]) {
    const { task } = await rpc("task_get", { id });
    assert.deepEqual(full.tasks.find(t => t.id === id), task);
    assert.equal(task.brief, "Full brief");
    if (id === "job-0") assert.deepEqual([task.childCount, task.childDone], [12, 1]);
    if (id === "job-3") {
      assert.deepEqual(task.dependsOn, ["job-1", "job-4"]);
      assert.deepEqual(task.blockedBy, ["job-4"]);
      assert.equal(task.waitingOn, "First · in review (+1)");
    }
  }
  assert.equal((await rpc("dashboard", null)).counts.ready, 12);
});
