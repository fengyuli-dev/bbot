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

async function boot(t, { workspaceRoot } = {}) {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: workspaceRoot ? [{ path: workspaceRoot, isDefault: true }] : [] }] },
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
  const tickService = async (name) => {
    const service = host.harness.behavior.runService(name);
    await settle();
    service.controller.abort();
    await service.done;
  };
  return { host, live, threads, spawned, sent, ok, tickService };
}

test("Row 1: non-urgent skill/rule broadcasts defer to next natural wake, never duplicate per thread, and urgent rules wake at once", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "fewer-wakeups-row1-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const skillsRoot = join(tmp, ".bbot", "roles");
  const writeSkill = (rel, body) => {
    const p = join(skillsRoot, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  writeSkill("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n");
  writeSkill("agent-team/references/bb.md", [
    "### Chief: front", "Chief front.",
    "### Operating model changed", "Operating model changed: {path}",
    "### Role changed", "Role changed: {path}",
    "### Team update", "Apply this from now on.",
    "### Skill changed", "Skill {skill} changed in {repo}.",
  ].join("\n\n"));
  writeSkill("team-chief-of-staff/SKILL.md", "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n  team-name: Chief\n  team-mission: Chief.\n---\n\n# Chief\n");
  writeSkill("team-ops/SKILL.md", "---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Ops.\n---\n\n# Ops\n");

  const { live, threads, sent, ok } = await boot(t, { workspaceRoot: tmp });
  threads.set("thr_ops_desk", makeThreadResponse({ id: "thr_ops_desk", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_ops_desk' WHERE handle = 'ops'").run();

  // Baseline skill hash sync.
  await ok(["team", "sync"], undefined);
  const omPath = join(skillsRoot, "agent-team/SKILL.md");

  // 1) Non-urgent skill change, routine broadcast, and routine rule add produce ZERO immediate wakes.
  const before = sent.length;
  writeFileSync(omPath, readFileSync(omPath, "utf8") + "\n<!-- edit 1 -->\n");
  await ok(["team", "sync"], undefined);
  await ok(["broadcast", "Keep progress notes brief."], "thr_chief");
  await ok(["rule", "add", "Always report times in California time."], "thr_chief");
  assert.equal(sent.slice(before).length, 0, "non-urgent skill/rule broadcasts must not wake live threads");

  // 2) Next natural wake on ops desk carries all three updates in one [team updates] block.
  await ok(["ask", "@ops", "Please check disk space"], "thr_chief");
  const opsMsgs = sent.slice(before).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(opsMsgs.length, 1);
  assert.match(text(opsMsgs[0]), /Please check disk space/);
  assert.match(text(opsMsgs[0]), /\[team updates\][\s\S]*Operating model changed[\s\S]*Keep progress notes brief\.[\s\S]*Always report times in California time\./);

  // 3) Repeating the same broadcast text within 24 h is blocked; repeating >24 h later delivers again.
  //    And editing the SAME skill a second time (new content hash, e.g. a day later) MUST still reach a long-lived desk!
  const beforeDup = sent.length;
  await ok(["broadcast", "Keep progress notes brief."], "thr_chief");
  await ok(["broadcast", "Please do not stop logging metrics"], "thr_chief"); // lowercase "stop"/"do not" must NOT urgent-wake
  assert.equal(sent.slice(beforeDup).length, 0, "lowercase stop/do-not broadcast stays deferred");
  await ok(["ask", "@ops", "Second natural wake"], "thr_chief");
  const opsSecond = sent.slice(beforeDup).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(opsSecond.length, 1);
  assert.doesNotMatch(text(opsSecond[0]), /Keep progress notes brief/, "same broadcast text is not delivered twice within 24 h");
  assert.match(text(opsSecond[0]), /Please do not stop logging metrics/);

  // Simulate a day passing (25 h) and a second legitimate edit to agent-team/SKILL.md -> MUST reach long-lived desk.
  const dayAgo = Date.now() - 25 * 3600_000;
  live.prepare("UPDATE thread_updates SET delivered_at = ? WHERE thread_id = 'thr_ops_desk' AND delivered_at IS NOT NULL").run(dayAgo);
  const beforeDay2 = sent.length;
  writeFileSync(omPath, readFileSync(omPath, "utf8") + "\n<!-- edit 2 next day -->\n");
  await ok(["team", "sync"], undefined);
  await ok(["broadcast", "Keep progress notes brief."], "thr_chief");
  assert.equal(sent.slice(beforeDay2).length, 0, "day-2 skill edit and broadcast still defer to next natural wake");
  await ok(["ask", "@ops", "Day 2 natural wake"], "thr_chief");
  const opsDay2 = sent.slice(beforeDay2).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(opsDay2.length, 1);
  assert.match(text(opsDay2[0]), /Operating model changed/, "second legitimate skill edit reaches long-lived desk");
  assert.match(text(opsDay2[0]), /Keep progress notes brief/, "broadcast repeated after >24 h is delivered");

  // Two edits to the same skill while still pending collapse into one line on the next wake.
  const beforeCollapse = sent.length;
  writeFileSync(omPath, readFileSync(omPath, "utf8") + "\n<!-- edit 3a -->\n");
  await ok(["team", "sync"], undefined);
  writeFileSync(omPath, readFileSync(omPath, "utf8") + "\n<!-- edit 3b -->\n");
  await ok(["team", "sync"], undefined);
  await ok(["ask", "@ops", "Collapsed wake"], "thr_chief");
  const opsCollapsed = sent.slice(beforeCollapse).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(opsCollapsed.length, 1);
  assert.equal((text(opsCollapsed[0]).match(/Operating model changed/g) ?? []).length, 1, "consecutive pending skill edits collapse into one line");

  // Legacy re-keyed rows (like pre-fix rows migrated with dedup_key = 'legacy:<id>') do not block the next skill edit.
  live.prepare("UPDATE thread_updates SET dedup_key = 'legacy:' || id, delivered_at = ? WHERE thread_id = 'thr_ops_desk'").run(Date.now());
  const beforeLegacy = sent.length;
  writeFileSync(omPath, readFileSync(omPath, "utf8") + "\n<!-- edit 4 after legacy migration -->\n");
  await ok(["team", "sync"], undefined);
  await ok(["ask", "@ops", "Post-legacy wake"], "thr_chief");
  const opsPostLegacy = sent.slice(beforeLegacy).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(opsPostLegacy.length, 1);
  assert.match(text(opsPostLegacy[0]), /Operating model changed/, "legacy re-keyed rows do not block subsequent skill edits");

  // 4) Urgent rule (auto-detected uppercase STOP or explicit --urgent) wakes live threads at once, still deduped within 24 h.
  const beforeUrgent = sent.length;
  await ok(["rule", "add", "STOP: freeze all staging deploys until further notice."], "thr_chief");
  const urgentOps = sent.slice(beforeUrgent).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(urgentOps.length, 1, "STOP rule wakes live threads immediately");
  assert.match(text(urgentOps[0]), /STOP: freeze all staging deploys/);

  // Re-broadcasting the exact same urgent text within 24 h does not wake the same thread a second time.
  const beforeUrgentDup = sent.length;
  await ok(["broadcast", "--urgent", "Urgent ping"], "thr_chief");
  await ok(["broadcast", "--urgent", "Urgent ping"], "thr_chief");
  const urgentPingMsgs = sent.slice(beforeUrgentDup).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(urgentPingMsgs.length, 1, "identical urgent broadcast is not delivered twice within 24 h");
});

test("Row 2: goal inbox sends urgent lines at once and holds routine lines 15 min quiet / 30 min max", async (t) => {
  const { live, threads, sent, ok, tickService } = await boot(t);
  const added = await ok(["goal", "add", "Batch goal inbox", "--title", "Batch goal inbox"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];
  const recipient = `goal:${goalId}`;

  await ok(["add", "Worker job", "--name", "worker-job", "--to", "ops", "--review", "none", "--for-user", "Run check."], lead);
  live.prepare(`UPDATE tasks SET goal_id = ?, status = 'running', thread_id = 'thr_worker' WHERE id = 'worker-job'`).run(goalId);
  threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", status: "active" }));

  // Routine progress notes (including negated "0 failed" and URL with '?') stay held.
  const before = sent.length;
  const outRoutine = await ok(["report", "--progress", "Sweep 2/4 running, 0 failed so far (https://example.com/run?id=42)"], "thr_worker");
  assert.match(outRoutine, /within 30 minutes/);
  await settle();
  assert.equal(sent.slice(before).filter((m) => m.threadId === lead).length, 0, "routine report with '0 failed' and URL query stays held");

  // 14 min quiet does not flush; 15 min quiet flushes.
  live.prepare("UPDATE chief_inbox SET at = ? WHERE recipient = ?").run(Date.now() - 14 * 60_000, recipient);
  await tickService("mailboxes");
  assert.equal(sent.slice(before).filter((m) => m.threadId === lead).length, 0, "14 min quiet still holds");
  live.prepare("UPDATE chief_inbox SET at = ? WHERE recipient = ?").run(Date.now() - 15 * 60_000 - 1000, recipient);
  await tickService("mailboxes");
  assert.equal(sent.slice(before).filter((m) => m.threadId === lead).length, 1, "15 min quiet flushes digest");

  // Max hold (30 min): oldest line is 31 min old while newest arrived 2 min ago -> flushes at 30 min max.
  const beforeMax = sent.length;
  await ok(["report", "--progress", "Step 1 complete"], "thr_worker");
  await ok(["report", "--progress", "Step 2 complete"], "thr_worker");
  const rows = live.prepare("SELECT id FROM chief_inbox WHERE recipient = ? ORDER BY id").all(recipient);
  assert.equal(rows.length, 2);
  live.prepare("UPDATE chief_inbox SET at = ? WHERE id = ?").run(Date.now() - 31 * 60_000, rows[0].id);
  live.prepare("UPDATE chief_inbox SET at = ? WHERE id = ?").run(Date.now() - 2 * 60_000, rows[1].id);
  await tickService("mailboxes");
  const maxMsgs = sent.slice(beforeMax).filter((m) => m.threadId === lead);
  assert.equal(maxMsgs.length, 1, "30 min max hold flushes continuous progress stream");
  assert.match(text(maxMsgs[0]), /Step 1 complete[\s\S]*Step 2 complete/);

  // Urgent progress lines (question or failure) flush AT ONCE and carry held routine lines along.
  const beforeUrgent = sent.length;
  await ok(["report", "--progress", "Step 3 running"], "thr_worker");
  assert.equal(sent.slice(beforeUrgent).filter((m) => m.threadId === lead).length, 0);
  await ok(["report", "--progress", "Build failed with OOM — should I lower batch size?"], "thr_worker");
  await settle();
  const urgentMsgs = sent.slice(beforeUrgent).filter((m) => m.threadId === lead);
  assert.equal(urgentMsgs.length, 1, "urgent question/failure flushes goal inbox at once");
  assert.match(text(urgentMsgs[0]), /Step 3 running[\s\S]*Build failed with OOM/);
});

test("Row 4: one overdue watch notice per state (card flagged thereafter) and intermediate states are opt-in", async (t) => {
  const { live, threads, sent, ok, tickService } = await boot(t);
  const added = await ok(["goal", "add", "Quiet watches", "--title", "Quiet watches"], "thr_chief");
  const lead = added.match(/@thread:(\S+)/)[1];

  await ok(["add", "Job A", "--name", "job-a", "--to", "bench", "--review", "none", "--for-user", "Wait on B.", "--start"], lead);
  await ok(["add", "Job B", "--name", "job-b", "--to", "bench", "--review", "agent", "--for-user", "Run B.", "--start"], lead);
  const workerA = live.prepare("SELECT thread_id FROM tasks WHERE id = 'job-a'").get().thread_id;
  const workerB = live.prepare("SELECT thread_id FROM tasks WHERE id = 'job-b'").get().thread_id;

  // 1) Default watch (no --all-states): intermediate state change (running -> review) records event
  //    and updates watch state, but does NOT wake workerA; terminal completion (done) DOES wake workerA.
  const wDefault = JSON.parse(await ok(["watch", "job-b", "--eta", "20m", "--json"], workerA));
  assert.equal(wDefault.notifyIntermediate, false);
  const beforeReview = sent.length;
  await ok(["done", "--summary", "Ready for review", "--for-user", "Ready."], workerB);
  await settle();
  assert.equal(live.prepare("SELECT state, phase FROM watches WHERE id = ?").get(wDefault.id).state, "review");
  assert.equal(
    sent.slice(beforeReview).filter((m) => m.threadId === workerA && text(m).startsWith(`[watch ${wDefault.id} ·`)).length,
    0,
    "default watch does not wake on intermediate review transition",
  );

  // Terminal transition (review -> done) ALWAYS wakes immediately.
  const reviewerB = live.prepare("SELECT reviewer_thread_id FROM tasks WHERE id = 'job-b'").get().reviewer_thread_id;
  const beforeDone = sent.length;
  await ok(["review", "job-b", "--approve", "--notes", "Looks good"], reviewerB);
  await settle();
  const doneWakes = sent.slice(beforeDone).filter((m) => m.threadId === workerA && text(m).startsWith(`[watch ${wDefault.id} ·`));
  assert.equal(doneWakes.length, 1, "default watch wakes immediately on terminal completion");
  assert.match(text(doneWakes[0]), /FINISHED \(success\)/);

  // 2) Overdue notice: fires ONCE per state, then card stays flagged (overdueWatches === 1) with zero repeat wakes.
  const now = Date.now();
  live.prepare(`INSERT INTO watches (id, kind, target, label, task_id, thread_id, interval_sec, eta_at,
    phase, state, next_check_at, created_at) VALUES ('w_late', 'slurm', '999', 'Slurm 999', 'job-a', ?, 300, ?, 'watching', 'RUNNING', ?, ?)`)
    .run(workerA, now - 10 * 60_000, now + 300_000, now - 40 * 60_000);

  const beforeOverdue1 = sent.length;
  await tickService("watcher");
  const overdue1 = sent.slice(beforeOverdue1).filter((m) => m.threadId === workerA && text(m).includes("OVERDUE"));
  assert.equal(overdue1.length, 1, "first overdue notice fires once for state RUNNING");

  // Simulate 2 hours passing with the same state RUNNING -> ZERO repeat overdue wakes, card still flagged overdue.
  live.prepare("UPDATE watches SET overdue_notified_at = ? WHERE id = 'w_late'").run(now - 2 * 3600_000);
  const beforeOverdue2 = sent.length;
  await tickService("watcher");
  const overdue2 = sent.slice(beforeOverdue2).filter((m) => m.threadId === workerA && text(m).includes("OVERDUE"));
  assert.equal(overdue2.length, 0, "no repeat overdue wake while state is still RUNNING");

  const shown = JSON.parse(await ok(["show", "job-a", "--json"], workerA));
  assert.equal(shown.task.overdueWatches, 1, "task card exposes overdueWatches = 1 while overdue");

  // If state changes to a new non-terminal state (still overdue), ONE overdue notice fires for the new state.
  live.prepare("UPDATE watches SET state = 'COMPLETING' WHERE id = 'w_late'").run();
  const beforeOverdue3 = sent.length;
  await tickService("watcher");
  const overdue3 = sent.slice(beforeOverdue3).filter((m) => m.threadId === workerA && text(m).includes("OVERDUE"));
  assert.equal(overdue3.length, 1, "new state COMPLETING gets one overdue notice");
  const beforeOverdue4 = sent.length;
  await tickService("watcher");
  assert.equal(sent.slice(beforeOverdue4).filter((m) => m.threadId === workerA && text(m).includes("OVERDUE")).length, 0, "COMPLETING does not repeat either");
});
