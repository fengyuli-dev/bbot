import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const text = (m) => m.input.map((b) => b.text).join("\n");

async function boot(t, extraSettings = {}) {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    settings: extraSettings,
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
  return { host, live, threads, spawned, sent, ok };
}

const MIN = 60_000;

test("jobs get an expected finish from similar finished jobs, recorded and reviewed", async (t) => {
  // Start just before midnight so the upper end must include the next day.
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 15, 23, 58, 30) });
  const { live, ok } = await boot(t);
  const now = Date.now();
  // Five finished @ops plugin changes (median 10 min) and three skill edits (median 2 min).
  const done = [];
  for (const [title, mins] of [["Fix the board lead thread", 8], ["Deliver goal messages", 10], ["Approvals toggle on the board", 12], ["Watcher queue fix", 9], ["Board concern routing", 30],
    ["Edit the team-bench skill", 1], ["File the user's rule in skills", 2], ["Skill wording fix", 3]]) {
    const created = await ok(["add", title, "--to", "ops", "--for-user", "test"], "thr_chief");
    const id = created.match(/Created (\S+)/)[1];
    live.prepare("UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id = ?").run(now - 3600_000, now - 3600_000 + mins * MIN, id);
    done.push(id);
  }

  // A new skill edit is classified with the skill edits, not the slower plugin changes.
  const created = await ok(["add", "Edit the agent-team skill for times", "--to", "ops", "--for-user", "test"], "thr_chief");
  assert.match(created, /not queued; typically 2 min once started \(about 1–5 min; from 3 similar skill or rule edit jobs by @ops\)/);
  const id = created.match(/Created (\S+)/)[1];

  // Running for 30 seconds: a range from all three.
  live.prepare("UPDATE tasks SET status = 'running', started_at = ? WHERE id = ?").run(now - 0.5 * MIN, id);
  const shown = await ok(["eta", id], "thr_chief");
  assert.match(shown, /expected done 11:59 PM–Jan 16, 12:02 AM: typically \d+ min more \(about [\d–]+ min; from 3 similar skill or rule edit jobs by @ops\)/);
  assert.match(await ok(["show", id], "thr_chief"), /Time: expected done /);
  assert.match(await ok(["status"], "thr_chief"), /expected done /);

  // Past the shortest: only the similar jobs that ran this long count, and one is too few.
  live.prepare("UPDATE tasks SET started_at = ? WHERE id = ?").run(now - 2.5 * MIN, id);
  assert.match(await ok(["eta", id], "thr_chief"), /running 3 min; only 1 of the 3 similar skill or rule edit jobs by @ops ran this long, so no reliable estimate yet/);
  // Longer than all of them: no estimate, treated as overdue.
  live.prepare("UPDATE tasks SET started_at = ? WHERE id = ?").run(now - 20 * MIN, id);
  assert.match(await ok(["eta", id], "thr_chief"), /longer than any of the 3 similar skill or rule edit jobs by @ops, so no reliable estimate: .*overdue/);

  // A plugin change draws from the plugin changes.
  const plugin = await ok(["add", "Add a board toggle", "--to", "ops", "--for-user", "test"], "thr_chief");
  assert.match(plugin, /typically 10 min once started \(about 4–24 min; from 5 similar plugin change jobs by @ops\)/);
  const sidebar = await ok(["add", "Adjust sidebar palette", "--to", "ops", "--for-user", "Adjust colors"], "thr_chief");
  assert.match(sidebar, /typically 10 min once started \(about 4–24 min; from 5 similar plugin change jobs by @ops\)/);

  // Recorded estimates are compared with actual finishes; >1.5x off is listed with who gave it.
  const recorded = live.prepare("SELECT COUNT(*) n FROM task_activity WHERE task_id = ? AND kind = 'eta'").get(id).n;
  assert.equal(recorded, 3);
  live.prepare("UPDATE tasks SET status = 'done', finished_at = ? WHERE id = ?").run(Date.now() + 30 * MIN, id);
  const review = await ok(["eta", "--review"], "thr_chief");
  assert.match(review, /1 recorded estimates for finished jobs in 7 days: 1 ranges \(median width [\d.]+x\); 2 said no reliable estimate \(not scored\); 1 off by more than 1.5x/);
  assert.match(review, /the Chief at .* said [\d–]+ min more; it took 3\d min \(\d+\.\dx longer than the high end\)/);
});


test("benchmark comparisons and explicit investigations draw from separate histories", async (t) => {
  const { live, ok } = await boot(t);
  const start = Date.now() - 24 * 3600_000;
  const add = async (title) => {
    const created = await ok(["add", title, "--to", "bench", "--for-user", "Compare configurations"], "thr_chief");
    return created.match(/Created (\S+)/)[1];
  };
  for (const [title, mins] of [
    ["Chart results", 90], ["Search configurations", 120], ["Check an image", 60],
    ["Investigate a failed job", 5], ["Why did the job stop?", 10], ["Diagnose a timeout", 15],
  ]) {
    const id = await add(title);
    live.prepare("UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id = ?")
      .run(start, start + mins * MIN, id);
  }
  const comparison = await ok(["eta", await add("Compare two configurations")], "thr_chief");
  assert.match(comparison, /typically 1 h 30 min once started \(about 37 min–3 h 40 min; from 3 similar benchmark jobs by @bench\)/);
  const investigation = await ok(["eta", await add("Investigate earlier failures")], "thr_chief");
  assert.match(investigation, /typically 10 min once started \(about [\d–]+ min; from 3 similar research jobs by @bench\)/);
  const endpointCheck = await ok(["eta", await add("Check Service v2 staging endpoint and its test page work now")], "thr_chief");
  assert.match(endpointCheck, /typically 10 min once started \(about [\d–]+ min; from 3 similar research jobs by @bench\)/);
});

test("review bounces and held-job resumes do not record bogus start estimates or extrapolate hours", async (t) => {
  const { live, ok } = await boot(t);
  const start = Date.now() - 48 * 3600_000;
  for (const [title, mins] of [
    ["Run soak 1", 60], ["Run soak 2", 120], ["Run soak 3", 180], ["Run soak 4", 3600],
  ]) {
    const id = (await ok(["add", title, "--to", "bench", "--for-user", "Benchmark"], "thr_chief")).match(/Created (\S+)/)[1];
    live.prepare("UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id = ?")
      .run(start, start + mins * MIN, id);
  }
  const id = (await ok(["add", "Run long accuracy gate", "--to", "bench", "--for-user", "Run accuracy gate", "--start"], "thr_chief")).match(/Created (\S+)/)[1];
  const workerThread = live.prepare("SELECT thread_id FROM tasks WHERE id = ?").get(id).thread_id;
  // Hour-scale ranges keep each end's units.
  assert.match(await ok(["eta", id], "thr_chief"), /typically 2 h 30 min more \(about 1 h 1 min–6 h 7 min; from 4 similar benchmark jobs by @bench\)/);
  // Initial start records 1 system estimate.
  assert.equal(live.prepare("SELECT COUNT(*) n FROM task_activity WHERE task_id = ? AND kind = 'eta' AND actor = 'system'").get(id).n, 1);
  // Needs you -> Running (reply after block) must NOT record another system estimate.
  await ok(["block", "--reason", "Need input"], workerThread);
  await ok(["reply", id, "Use option A"], "thr_chief");
  assert.equal(live.prepare("SELECT COUNT(*) n FROM task_activity WHERE task_id = ? AND kind = 'eta' AND actor = 'system'").get(id).n, 1);
  // Review -> Running (review changes requested) must NOT record another system estimate.
  await ok(["done", "--for-user", "Accuracy gate done.", "--summary", "All passed"], workerThread);
  const revThread = live.prepare("SELECT reviewer_thread_id FROM tasks WHERE id = ?").get(id).reviewer_thread_id;
  await ok(["review", "--changes", "1. Fix typo"], revThread);
  assert.equal(live.prepare("SELECT COUNT(*) n FROM task_activity WHERE task_id = ? AND kind = 'eta' AND actor = 'system'").get(id).n, 1);

  // Simulate a job that ran 30 hours, entered Review, then bounced back to Running for review round 1.
  live.prepare("UPDATE tasks SET status = 'review', started_at = ?, review_rounds = 0 WHERE id = ?")
    .run(Date.now() - 30 * 60 * MIN, id);
  const inReview = await ok(["eta", id], "thr_chief");
  assert.match(inReview, /in @critic review/i);
  assert.doesNotMatch(inReview, /expected done/);

  live.prepare("UPDATE tasks SET status = 'running', review_rounds = 1 WHERE id = ?").run(id);
  const fixingReview = await ok(["eta", id], "thr_chief");
  assert.match(fixingReview, /addressing @critic review round 1/i);
  assert.doesNotMatch(fixingReview, /expected done/);

  // Relaunch and inventory titles classify as deploy and research, not image build.
  for (const [assignee, title, mins] of [
    ["rollout", "Deploy staging 1", 20], ["rollout", "Deploy staging 2", 25], ["rollout", "Deploy staging 3", 30],
    ["ops", "Find old artifacts", 5], ["ops", "Audit old tags", 6], ["ops", "Trace tag owners", 7],
  ]) {
    const sid = (await ok(["add", title, "--to", assignee, "--for-user", "sample"], "thr_chief")).match(/Created (\S+)/)[1];
    live.prepare("UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id = ?")
      .run(start, start + mins * MIN, sid);
  }
  const relaunch = await ok(["eta", (await ok(["add", "Relaunch staging to restore image input", "--to", "rollout", "--for-user", "Restore image input"], "thr_chief")).match(/Created (\S+)/)[1]], "thr_chief");
  assert.match(relaunch, /similar deploy jobs by @rollout/);
  const inventory = await ok(["eta", (await ok(["add", "Inventory Service v2 test artifacts", "--to", "ops", "--for-user", "List old image tags"], "thr_chief")).match(/Created (\S+)/)[1]], "thr_chief");
  assert.match(inventory, /similar research jobs by @ops/);
});

test("design options are their own kind; a member one short of 3 uses the same kind across the team", async (t) => {
  const { live, ok } = await boot(t);
  const start = Date.now() - 24 * 3600_000;
  const add = async (title, to, intro) => (await ok(["add", title, "--to", to, "--for-user", intro], "thr_chief")).match(/Created (\S+)/)[1];
  const finish = (id, mins) => live.prepare("UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id = ?").run(start, start + mins * MIN, id);
  // Slow @rollout history (image builds) that must not set the time for a quick design option.
  for (const mins of [40, 45, 50, 60]) finish(await add(`Build serving image ${mins}`, "rollout", "Build the image"), mins);
  for (const mins of [5, 6, 7]) finish(await add(`Board toggle fix ${mins}`, "ops", "Fix a toggle"), mins);
  // Three design concepts across members, worded differently from the new ones.
  for (const [to, mins] of [["rollout", 13], ["rollout", 8], ["ops", 23]])
    finish(await add(`Tasks page design concept ${mins}`, to, "One of three design directions for the plugin views, as realistic mockups for you to pick from."), mins);

  // Two of its own: the team's design concepts, not @rollout's slow overall median.
  const option = await add("Layout concept A", "rollout", "A design option for you to pick: selected rows shown by a plain gray fill.");
  assert.match(await ok(["eta", option], "thr_chief"), /typically 13 min once started \(about 5–32 min; from 3 similar design concept jobs across the team\)/);
  // One of its own: the member's own median.
  const opsOption = await add("Layout concept B", "ops", "A design option for you to pick: selected rows shown as a raised tile.");
  assert.match(await ok(["eta", opsOption], "thr_chief"), /typically 7 min once started \(about [\d–]+ min; from 4 @ops jobs; too few similar design concept jobs to compare\)/);
  // Nothing similar anywhere: the member's own jobs.
  const other = await add("Copy weights over", "rollout", "Weights in place.");
  assert.match(await ok(["eta", other], "thr_chief"), /typically \d+ min once started \(about [^;]+; from 6 @rollout jobs\)$/);
});

test("estimates use the latest 30 matching completions and separate review requirements", async (t) => {
  const { live, ok } = await boot(t);
  const add = async (name) => (await ok(["add", name, "--to", "ops", "--for-user", "Skill edit"], "thr_chief")).match(/Created (\S+)/)[1];
  const now = Date.now();
  const finish = live.prepare("UPDATE tasks SET status='done', review_mode=?, started_at=?, finished_at=? WHERE id=?");
  // Insert newest first. Two older, slow jobs would shift the median to 10 min.
  for (let i = 0; i < 32; i++) {
    const end = now - (i + 1) * MIN;
    finish.run("agent", end - (i < 15 ? 8 : 10) * MIN, end, await add("Edit skill " + i));
  }
  for (let i = 0; i < 3; i++) finish.run("none", now - 2 * MIN, now, await add("Quick skill " + i));
  const id = await add("Edit skill again");
  assert.match(await ok(["eta", id], "thr_chief"), /typically 9 min once started \(about 4–22 min; from 30 similar skill/);
  live.prepare("UPDATE tasks SET review_mode='none' WHERE id=?").run(id);
  assert.match(await ok(["eta", id], "thr_chief"), /typically 2 min once started \(about 1–5 min; from 3 similar skill/);
});

test("an active wait can extend a finish before the median, never shorten it", async (t) => {
  const { live, ok } = await boot(t);
  const now = Date.now();
  const add = async (name) => (await ok(["add", name, "--to", "bench", "--for-user", "Benchmark"], "thr_chief")).match(/Created (\S+)/)[1];
  for (let i = 0; i < 3; i++) {
    live.prepare("UPDATE tasks SET status='done', started_at=?, finished_at=? WHERE id=?")
      .run(now - 20 * MIN, now, await add("Benchmark " + i));
  }
  const id = await add("Benchmark after scheduled wait");
  live.prepare("UPDATE tasks SET status='running', started_at=? WHERE id=?").run(now, id);
  const insert = live.prepare("INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at) VALUES (?, ?, 'slurm', '42', 'experiment', 60, ?, 'RUNNING', ?, ?)");
  insert.run("early", id, "watching", now + 5 * MIN, now);
  insert.run("closed", id, "stopped", now + 150 * MIN, now);
  assert.match(await ok(["eta", id], "thr_chief"), /from 3 similar benchmark/);
  insert.run("late", id, "watching", now + 90 * MIN, now);
  assert.match(await ok(["eta", id], "thr_chief"), /job's own watcher/);
});

test("reopening a completed task does not log another initial estimate", async (t) => {
  const { live, ok } = await boot(t);
  const id = (await ok(["add", "Verify board", "--to", "ops", "--review", "none", "--for-user", "Verify board", "--start"], "thr_chief")).match(/Created (\S+)/)[1];
  const count = () => live.prepare("SELECT COUNT(*) n FROM task_activity WHERE task_id=? AND kind='eta' AND actor='system'").get(id).n;
  assert.equal(count(), 1);
  const worker = live.prepare("SELECT thread_id FROM tasks WHERE id=?").get(id).thread_id;
  await ok(["done", "--for-user", "Verified.", "--summary", "Verified board."], worker);
  await ok(["move", id, "ready"], "thr_chief");
  await ok(["move", id, "running"], "thr_chief");
  assert.equal(count(), 1);
});

test("the weekly review skips wait times and still flags a real finish miss", async (t) => {
  const { live, ok } = await boot(t);
  const now = Date.now();
  const add = async (name) => (await ok(["add", name, "--to", "bench", "--for-user", "Benchmark"], "thr_chief")).match(/Created (\S+)/)[1];
  for (let i = 0; i < 3; i++)
    live.prepare("UPDATE tasks SET status='done', started_at=?, finished_at=? WHERE id=?").run(now - 20 * MIN, now, await add("Benchmark " + i));
  const waiting = await add("Benchmark after scheduled wait");
  const slow = await add("Benchmark that overruns");
  live.prepare("UPDATE tasks SET status='running', started_at=? WHERE id IN (?, ?)").run(now, waiting, slow);
  live.prepare("INSERT INTO watches (id, task_id, kind, target, label, interval_sec, phase, state, eta_at, created_at) VALUES ('w', ?, 'slurm', '42', 'experiment', 60, 'watching', 'RUNNING', ?, ?)")
    .run(waiting, now + 90 * MIN, now);
  assert.match(await ok(["eta", waiting], "thr_chief"), /waiting until/);
  assert.match(await ok(["eta", slow], "thr_chief"), /expected done/);
  assert.match(live.prepare("SELECT text FROM task_activity WHERE task_id=? AND kind='eta' AND actor LIKE 'chief%'").get(waiting).text, /\[wait-until \d+ given \d+\]/);
  live.prepare("UPDATE tasks SET status='done', finished_at=? WHERE id IN (?, ?)").run(now + 180 * MIN, waiting, slow);
  const review = await ok(["eta", "--review"], "thr_chief");
  assert.match(review, /1 recorded estimates for finished jobs in 7 days: 1 ranges \(median width 6\.0x\) \(1 wait times not scored\); 1 off by more than 1.5x/);
  assert.match(review, /Benchmark that overruns/);
  assert.doesNotMatch(review, /scheduled wait/);
});

test("connection setup and article writing use the matching work histories", async (t) => {
  const { ok } = await boot(t);
  for (const [title, intro, assignee, kind] of [
    ["Connect the sample benchmark tool", "Wire up the sample tool so the team can run build and benchmark checks.", "ops", "skill or rule edit"],
    ["Write the gardening article draft", "Draft the spring planting guide from the seed research notes.", "ops", "report"],
    ["Revise the gardening blog with examples", "Update the wording of the watering guide and add two herb examples.", "ops", "report"],
  ]) {
    const created = await ok(["add", title, "--to", assignee, "--for-user", intro], "thr_chief");
    const id = created.match(/Created (\S+)/)[1];
    const estimate = JSON.parse(await ok(["eta", id, "--json"], "thr_chief"));
    assert.equal(estimate.kind, kind, title);
  }
});

test("the weekly review scores a range by its ends and counts no reliable estimate apart", async (t) => {
  const { live, ok } = await boot(t);
  const now = Date.now();
  const add = async (name) => (await ok(["add", name, "--to", "bench", "--for-user", "Benchmark"], "thr_chief")).match(/Created (\S+)/)[1];
  const log = live.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, 'system', 'eta', ?)");
  const done = live.prepare("UPDATE tasks SET status='done', started_at=?, finished_at=? WHERE id=?");
  // Said 20-60 min: a finish anywhere in 13.3-90 min is within 1.5x of the range.
  for (const [name, took] of [["inside low", 14], ["inside high", 89], ["too early", 13], ["too late", 91]]) {
    const id = await add(name);
    done.run(now, now + took * MIN, id);
    log.run(id, now, `Estimate: x [eta-range ${now + 20 * MIN} ${now + 60 * MIN} given ${now}]`);
  }
  const none = await add("no history");
  done.run(now, now + 5 * MIN, none);
  log.run(none, now, `Estimate: no reliable estimate yet [eta-at none given ${now}]`);
  const r = JSON.parse(await ok(["eta", "--review", "--json"], "thr_chief"));
  assert.deepEqual([r.checked, r.ranges, r.singles, r.none, r.flagged, r.medianWidth], [4, 4, 0, 1, 2, 3]);
  assert.match(r.lines.join("\n"), /too early.*1\.5x shorter than the low end/);
  assert.match(r.lines.join("\n"), /too late.*1\.5x longer than the high end/);
});
