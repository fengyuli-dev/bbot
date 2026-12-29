import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import plugin, { setRunOverride } from "../dist/server.js";
import { createFakePluginHost } from "./fake-host.mjs";

async function watchHost(t) {
  const dir = await mkdtemp(join(tmpdir(), "watch-test-"));
  let host = createFakePluginHost({ pluginId: "bbot", sdk: {
    projects: { list: async () => [{ id: "proj_test", name: "Demo", sources: [{ path: dir, isDefault: true }] }] },
    providers: { list: async () => [] },
  } });
  t.after(async () => {
    setRunOverride(null);
    await host.harness.lifecycle.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  await plugin(host.bb);
  const rpc = (method, args) => host.harness.behavior.callRpc(method, args);
  const add = (kind, target, until) => rpc("watch_add", {
    kind, target, until, label: null, etaMinutes: 10, intervalMinutes: null, host: null, taskId: null,
  });
  return { dir, rpc, add, db: host.bb.storage.database(), cli: (...args) => host.harness.behavior.runCli(...args),
    service: () => host.harness.behavior.runService("watcher"),
    reload: async () => { host = await host.harness.lifecycle.reload(plugin); return host.bb.storage.database(); } };
}

test("a late watch request or restored watch cannot keep a closed job overdue", async t => {
  const { db, cli, rpc, service } = await watchHost(t);
  const taskId = "sample-job";
  const added = await cli(["add", "Find the sample", "--name", taskId]);
  assert.equal(added.exitCode, 0, added.stderr);
  for (const status of ["done", "cancelled"]) {
    db.prepare("UPDATE tasks SET status=? WHERE id=?").run(status, taskId);
    const result = await cli(["watch", "--command", "echo ready", "--eta", "1m", "--task", taskId]);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /is already/);
    const attach = ["--eta", "1m", "--task", taskId];
    assert.match((await cli(["watch", taskId, ...attach])).stderr, /A task cannot watch itself/);
    const agent = command => cli(["watch", "--command", command, ...attach], undefined, { automation: true });
    assert.match((await agent("printf sample")).stderr, /Use an open task/);
    assert.match((await agent("cat /tmp/status | tail -n 1")).stderr, /Not on the read-only allowlist/);
    await assert.rejects(rpc("watch_add", { kind: "command", target: "echo ready", taskId,
      until: null, label: null, etaMinutes: 1, intervalMinutes: null, host: null }), /is already/);
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watches").get().n, 0);
  for (const phase of ["pending", "watching", "finished"]) {
    db.prepare(`INSERT INTO watches(id, kind, target, label, task_id, interval_sec, phase, created_at, eta_at)
      VALUES (?, 'command', 'echo ready', 'sample', ?, 60, ?, 1, 2)`).run(phase, taskId, phase);
  }
  const run = service();
  await new Promise(setImmediate);
  run.controller.abort();
  await run.done;
  assert.deepEqual(db.prepare("SELECT phase FROM watches ORDER BY id").all().map(r => r.phase),
    ["finished", "stopped", "stopped"]);
  assert.deepEqual(db.prepare("SELECT state FROM watch_events").all(), [{ state: "stopped" }, { state: "stopped" }]);
});

test("absent local files and unmatched globs count zero and a duplicate reuses the same watch", async (t) => {
  const { dir, rpc, add } = await watchHost(t);
  const ids = [];
  for (const suffix of ["result.end", "*.end"]) {
    const target = "local:" + join(dir, suffix);
    const w = await add("files", target, "1");
    assert.equal(w.state, "0 files of 1");
    assert.equal(w.phase, "watching");
    assert.equal((await add("files", target, "1")).id, w.id);
    ids.push(w.id);
  }
  await writeFile(join(dir, "result.end"), "");
  for (const id of ids) {
    assert.equal((await rpc("watch_check", { id })).outcome, "success");
    assert.equal((await rpc("watch_check", { id })).phase, "finished");
    assert.equal((await rpc("watch_events", { id })).events.length, 1);
  }
});

test("a manual check overlapping a poll observes once, and stop wins over a late finish", async (t) => {
  const { rpc, add } = await watchHost(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let calls = 0;
  setRunOverride(async () => {
    if (++calls === 1) return { stdout: "queued", stderr: "", code: 0 };
    started.resolve();
    return finish.promise;
  });
  const { id } = await add("command", "echo queued", "ready");
  const checking = rpc("watch_check", { id });
  await started.promise;
  try {
    assert.equal((await rpc("watch_check", { id })).phase, "watching");
    assert.equal(calls, 2);
    await rpc("watch_stop", { id });
  } finally {
    finish.resolve({ stdout: "ready", stderr: "", code: 0 });
  }
  assert.equal((await checking).phase, "stopped");
  assert.deepEqual((await rpc("watch_events", { id })).events.map((event) => event.state), ["stopped"]);
});

test("a shell watch rereads its recorded grant on every check", async t => {
  const { db, rpc, cli } = await watchHost(t);
  let attempts = 0;
  setRunOverride(async () => {
    attempts++;
    return { stdout: "queued", stderr: "", code: 0 };
  });
  const args = ["watch", "--command", "printf sample", "--eta", "10m", "--json"];
  const request = () => cli(args, undefined, { automation: true });
  const response = await request();
  assert.equal(response.exitCode, 0, response.stderr);
  const { id } = JSON.parse(response.stdout);
  const pause = db.prepare("SELECT id FROM pause_reviews WHERE watch_id=?").get(id);
  db.prepare("UPDATE specialists SET desk_thread_id = 'thr_review' WHERE handle = 'critic'").run();
  const review = await cli(["pause", "review", "P-" + pause.id, "--allow"], { threadId: "thr_review" });
  assert.equal(review.exitCode, 0, review.stderr);
  const approval = db.prepare("SELECT approval_id id FROM watches WHERE id=?").get(id).id;
  await rpc("watch_check", { id });
  assert.equal(attempts, 0);
  await rpc("approval_decide", { id: approval, decision: "granted", note: null });
  await new Promise(setImmediate);
  assert.equal(attempts, 1);
  const active = () => db.prepare("UPDATE watches SET phase='watching' WHERE id=?").run(id);
  // Simulate a stale row left behind by an earlier plugin.
  for (const change of [
    "UPDATE approvals SET status='withdrawn'",
    "UPDATE approvals SET status='granted', action='different command'",
    "UPDATE approvals SET action=(SELECT action FROM pause_reviews); INSERT INTO approval_ends VALUES (1, 10, 2)",
    "UPDATE watches SET approval_id=NULL",
  ]) {
    active();
    db.exec(change);
    assert.equal((await rpc("watch_check", { id })).phase, "stopped", change);
    assert.equal(attempts, 1);
  }
  // A full display page must never hide the watch from a revoke.
  db.prepare("UPDATE watches SET phase='watching', approval_id=?, last_change_at=1 WHERE id=?").run(approval, id);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 501)
    INSERT INTO watches(id, kind, target, label, interval_sec, phase, created_at)
    SELECT 'other-'||i, 'task', 'other', 'other', 60, 'watching', i+1 FROM n`);
  const revoke = await cli(["approval", "revoke", "A-" + approval, "--note", "stop"]);
  assert.equal(revoke.exitCode, 0, revoke.stderr);
  assert.equal(db.prepare("SELECT phase FROM watches WHERE id=?").get(id).phase, "stopped");
});

test("a restored agent shell watch with a proposal and no approval ID is still gated", async t => {
  const { db, cli, rpc } = await watchHost(t);
  let attempts = 0;
  setRunOverride(async () => {
    attempts++;
    return { stdout: "ready", stderr: "", code: 0 };
  });
  const response = await cli(["watch", "--command", "printf ready", "--eta", "5m", "--json"], undefined, { automation: true });
  assert.equal(response.exitCode, 0, response.stderr);
  const { id, approvalId, phase } = JSON.parse(response.stdout);
  assert.equal(phase, "pending");
  assert.equal(approvalId, null);
  // A restore based only on the missing approval ID can confuse this
  // intermediate state with an ungated command.
  db.prepare("UPDATE watches SET phase='watching' WHERE id=?").run(id);
  assert.equal((await rpc("watch_check", { id })).phase, "stopped");
  assert.equal(attempts, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM approvals").get().n, 0);
});

test("an automation cannot grant an approval and a shell watch stays gated across reload", async t => {
  const { db, cli, rpc, reload } = await watchHost(t);
  let attempts = 0;
  setRunOverride(async () => {
    attempts++;
    return { stdout: "waiting", stderr: "", code: 0 };
  });
  const created = await cli(["watch", "--command", "printf sample", "--eta", "10m", "--json"], undefined, { automation: true });
  assert.equal(created.exitCode, 0, created.stderr);
  const { id } = JSON.parse(created.stdout);
  const pause = db.prepare("SELECT id FROM pause_reviews WHERE watch_id=?").get(id);
  db.prepare("UPDATE specialists SET desk_thread_id = 'thr_review' WHERE handle = 'critic'").run();
  assert.equal((await cli(["pause", "review", "P-" + pause.id, "--allow"], { threadId: "thr_review" })).exitCode, 0);
  const approval = db.prepare("SELECT approval_id id FROM watches WHERE id=?").get(id).id;
  let live = await reload();
  const autoGrant = await cli(["approval", "grant", "A-" + approval, "--note", "demo"], undefined, { automation: true });
  assert.notEqual(autoGrant.exitCode, 0);
  assert.equal(live.prepare("SELECT status FROM approvals WHERE id=?").get(approval).status, "pending");
  await rpc("watch_check", { id });
  assert.equal(attempts, 0);
  const userGrant = await cli(["approval", "grant", "A-" + approval, "--note", "demo"]);
  assert.equal(userGrant.exitCode, 0, userGrant.stderr);
  live = await reload();
  attempts = 0;
  await rpc("watch_check", { id });
  assert.equal(attempts, 1);
  assert.equal(live.prepare("SELECT status FROM approvals WHERE id=?").get(approval).status, "granted");
});
