import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");

const LEAD = "LEAD ROLE MARKER";
const GUIDE = "USER FACING MARKER";
const CHIEF = "CHIEF ROLE MARKER";
const RULES = "RULES MARKER";

async function writeSkills(dir, { lead = true } = {}) {
  const at = (rel, text) => mkdir(join(dir, rel, ".."), { recursive: true }).then(() => writeFile(join(dir, rel), text));
  await at("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n\n## How work flows\n\nWork flows.\n");
  await at("agent-team/references/bb.md", [
    "### Goal lead", "", "Lead template for {goalId}.", "",
    "### Chief: front", "", "Chief front.", "",
    "### Rules", "", RULES, "",
    "### Not converging", "", "It is not converging and will not be raised again.", "",
  ].join("\n"));
  await at("agent-team/references/user-facing.md", `# Talking with the user\n\n${GUIDE}\n`);
  await at("team-chief-of-staff/SKILL.md", `---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n---\n\n${CHIEF}\n`);
  if (lead) await at("team-goal-lead/SKILL.md", `---\nname: team-goal-lead\n---\n\n${LEAD}\n`);
}

const sentText = (m) => m.input.map((b) => b.text).join("\n");
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test("post-watcher silent stops park the job with its lead until someone acts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-team-lead-"));
  const skills = join(root, ".bbot", "roles");
  await writeSkills(skills);
  const threads = new Map();
  const sent = [];
  let onSend;
  let n = 0;
  let host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `thr_${++n}`, status: "idle", title: payload.title });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (payload) => {
          sent.push(payload);
          await onSend?.(payload);
        },
        update: async () => {},
        stop: async () => {},
        archive: async () => {},
        events: { list: async () => [] },
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const r = await cli(argv, threadId);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const rpc = (method, input) => host.harness.behavior.callRpc(method, input);
  const id = "candidate-run";
  const detail = (taskId = id) => rpc("task_get", { id: taskId });
  const row = (taskId = id) => host.bb.storage.database().prepare("SELECT status, thread_id, silent_stops FROM tasks WHERE id = ?").get(taskId);
  const running = async () => (await rpc("board", { includeArchived: false })).running;
  const stopAlerts = (taskId) => host.bb.storage.database().prepare(`SELECT recipient, text FROM chief_inbox WHERE task_id = ?
    AND (text LIKE '%stopped without%' OR text LIKE '%moved up from%') ORDER BY id`).all(taskId);

  live.prepare(`INSERT INTO goals (id, title, text, criteria, created_at, updated_at)
    VALUES (9, 'Qualify the candidate', 'Qualify the candidate', 'Pass the gate', 1, 1)`).run();
  await ok(["goal", "lead", fixtureId("O", 9)]);
  await ok(["ask", fixtureId("O", 9), "Open the lead"], "thr_chief");
  const lead = live.prepare("SELECT t.thread_id FROM goals g JOIN tasks t ON t.id = g.plan_task_id WHERE g.id = 9").get().thread_id;
  live.prepare("UPDATE specialists SET max_parallel = 1 WHERE handle = 'bench'").run();
  await ok(["add", "Candidate run", "--name", id, "--to", "bench", "--level", "standard",
    "--for-user", "Run the candidate.", "--start"], lead);
  const originalWorker = row().thread_id;
  assert.ok(originalWorker, "the job started");

  const turn = async (phase, taskId = id) => {
    const threadId = row(taskId).thread_id;
    const active = phase === "active";
    const thread = { ...threads.get(threadId), status: active ? "active" : "idle" };
    threads.set(threadId, thread);
    const { errors } = await host.harness.behavior.emitThreadEvent(`thread.${phase}`, {
      thread, ...(active ? {} : { lastAssistantText: "Waiting for a message." }),
    });
    assert.deepEqual(errors, []);
  };
  const cycle = async (taskId = id) => { await turn("active", taskId); await turn("idle", taskId); };
  const notices = () => host.harness.inspection.realtimeSignals.filter((s) => s.channel === "notice");
  const userQuestions = async () => {
    const { approvals, userReviews, concerns } = await rpc("dashboard", null);
    return { approvals: approvals.length, reviews: userReviews, concerns: concerns.filter((c) => c.forUser).length };
  };

  // A real files watcher runs only against the fixture's temporary directory.
  const watcher = JSON.parse(await ok(["watch", "--files", `local:${root}/result.end`, "--until", "1",
    "--eta", "10m", "--label", "Candidate result", "--json"], originalWorker));
  await turn("idle");
  assert.equal(row().silent_stops, 0, "the watcher still owns the wait");
  assert.match((await detail()).activity[0].text, /waiting on Candidate result/i);
  await writeFile(join(root, "result.end"), "");
  const finished = await rpc("watch_check", { id: watcher.id });
  assert.equal(finished.outcome, "success");
  assert.equal((await detail()).task.activeWatches, 0);
  assert.ok(sent.some((m) => m.threadId === originalWorker && sentText(m).startsWith(`[watch ${watcher.id} ·`)), "the watcher woke the worker");
  assert.ok(notices().some((s) => s.payload.title === "Candidate result"), "the ordinary watcher notice fired");
  const beforeNotices = notices();
  const beforeQuestions = await userQuestions();

  await cycle();
  assert.equal(row().silent_stops, 1);
  await cycle();
  const worker = row().thread_id;
  assert.notEqual(worker, originalWorker, "the second silent stop re-draws a different standard profile");
  assert.equal(row().silent_stops, 0);
  assert.equal((await detail()).task.level, "standard");

  await ok(["add", "Next bench job", "--name", "next-bench", "--to", "bench", "--ready",
    "--for-user", "Run the next job."], lead);
  const nextJob = async () => (await rpc("task_get", { id: "next-bench" })).task.status;
  assert.equal(await nextJob(), "ready", "the running job occupies the bench slot");
  await cycle();
  await cycle();
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 2);
  await cycle();
  assert.equal(row().status, "needs_you", "the third stop frees the bench slot");
  const parked = await detail();
  const parkedStatus = await ok(["status"]);
  const parkedShow = await ok(["show", id]);

  const wakes = [];
  for (let i = 0; i < 3; i++) {
    await turn("active");
    wakes.push(row().status);
    await turn("idle");
  }
  assert.deepEqual(await userQuestions(), beforeQuestions);
  assert.deepEqual(notices(), beforeNotices, "silent stops never add a user notice");
  const after = await detail();
  assert.deepEqual(after.activity.map((a) => a.text), parked.activity.map((a) => a.text),
    "three more wake/idle cycles must add nothing to the board Activity");
  assert.deepEqual(wakes, ["needs_you", "needs_you", "needs_you"]);
  assert.equal(row().silent_stops, 3);
  assert.equal(await nextJob(), "running", "the dispatcher reused the freed slot");
  assert.match(parkedStatus, /Waiting for follow-up \(1\):\n- candidate-run/);
  assert.doesNotMatch(parkedStatus, /Jobs needing attention/);
  assert.match(parkedShow, /Job · Waiting for follow-up/);
  assert.match(await ok(["list", "--status", "needs_you"]), /^candidate-run\s+Waiting for follow-up/m);
  assert.match(await ok(["map", fixtureId("O", 9)]), /candidate-run \[Waiting for follow-up\]/);
  assert.match(parkedShow, /Running → Waiting for follow-up/);
  assert.doesNotMatch(parkedShow, /Needs you/);
  assert.equal(after.activity.filter((a) => a.text.includes("→ Waiting for follow-up")).length, 1);

  // A stalled job is urgent: the step-ups and the cap deliver the lead's mailbox at once,
  // carrying the routine stop notes with them, and nothing is left waiting for a batch window.
  await settle();
  assert.deepEqual(stopAlerts(id), [], "no stop alert waits in the goal mailbox");
  const delivered = sent.filter((m) => /(?:stopped without|moved up from|re-drew a different)/.test(sentText(m)));
  assert.ok(delivered.length >= 1);
  assert.ok(delivered.every((m) => m.threadId === lead), "stop alerts go only to the goal lead");
  const alertText = delivered.map(sentText).join("\n");
  assert.equal(alertText.match(/(?:stopped without|moved up from|re-drew a different)/g).length, 5, "four notices before the cap and one at the cap");
  assert.equal(alertText.match(/will not be raised again/g).length, 1);
  await ok(["report", "--goal", fixtureId("O", 9), "--urgent", "Checking the candidate."], "thr_chief");
  assert.equal(await running(), 1, "the queued job now holds the only slot");
  await turn("active");
  await ok(["report", "--progress", "--urgent", "Still waiting for the lead to restore access."], worker);
  assert.equal(row().status, "needs_you", "an informational report keeps the recovery with the lead");
  assert.equal(await running(), 1, "an informational report cannot reclaim the reused slot");
  await turn("idle");
  assert.equal(await nextJob(), "running");
  assert.deepEqual((await detail()).activity, after.activity);
  assert.equal((await detail()).task.attention, after.task.attention);
  assert.ok(sent.some((m) => m.threadId === lead && sentText(m).includes("Still waiting for the lead")));
  assert.ok(sent.filter((m) => m.threadId === lead && m.senderThreadId !== null).every((m) => m.input.slice(1).every((b) => b.visibility === "agent-only")),
    "team traffic reaches the lead hidden from the user");
  assert.ok(!sent.some((m) => m.threadId === "thr_chief"), "nothing about the goal reaches the Chief");

  // Exercise a persisted row that had already flapped several times on the previous build.
  live.prepare("UPDATE tasks SET silent_stops = 6, attention = ? WHERE id = ?")
    .run("Agent stopped without a board report. Last reply: Waiting for a message.", id);
  host = await host.harness.lifecycle.reload(plugin);
  const legacy = await detail();
  const afterReloadNotices = notices();
  await cycle();
  assert.equal(row().silent_stops, 6);
  assert.equal((await detail()).task.updatedAt, legacy.task.updatedAt);
  assert.deepEqual((await detail()).activity, legacy.activity);

  // A record saved mid-wake by the previous build still settles on the next idle.
  const reloadedDb = host.bb.storage.database();
  const saveLegacyWake = () => reloadedDb.prepare(
    "UPDATE tasks SET status = 'running', attention = NULL, silent_stops = 6 WHERE id = ?",
  ).run(id);
  saveLegacyWake();
  await turn("idle");
  assert.equal(row().status, "needs_you");
  assert.equal(row().silent_stops, 3);
  assert.ok(!reloadedDb.prepare("SELECT 1 FROM chief_inbox WHERE task_id = ? AND text LIKE '%stopped without%'").get(id),
    "a legacy stop above the cap adds no alert");

  await ok(["reply", id, "Transport is repaired. Continue."], lead);
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 0);
  assert.equal((await detail()).task.attention, null);

  saveLegacyWake();
  await turn("active");
  await ok(["reply", id, "Transport is repaired. Resume the turn."], lead);
  assert.equal(row().silent_stops, 0, "the lead can recover a legacy job before its first idle");
  await turn("idle");
  assert.equal(row().status, "running", "the first idle cannot restore the old hold");
  assert.equal(row().silent_stops, 1, "the recovered worker gets a fresh count");

  saveLegacyWake();
  onSend = async ({ threadId }) => {
    assert.equal(threadId, worker);
    await turn("idle");
    assert.equal(row().status, "needs_you", "the stale wake can settle during delivery");
  };
  try {
    await ok(["reply", id, "Resume after the previous turn ends."], lead);
  } finally {
    onSend = undefined;
  }
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 0, "the reply still recovers the stale wake");
  assert.deepEqual(await userQuestions(), beforeQuestions);
  assert.deepEqual(notices(), afterReloadNotices);

  saveLegacyWake();
  await ok(["start", id], lead);
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 0, "an explicit start also resets a stale wake");

  // The third stop can land while an lead reply is delivered; the delivered reply still recovers the worker.
  await cycle();
  await cycle();
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 2);
  onSend = async ({ threadId }) => {
    assert.equal(threadId, worker);
    await turn("idle");
    assert.equal(row().status, "needs_you", "the third stop parks the job during delivery");
  };
  try {
    await ok(["reply", id, "Continue the candidate run."], lead);
  } finally {
    onSend = undefined;
  }
  assert.equal(row().status, "running", "the delivered reply recovers the same worker");
  assert.equal(row().thread_id, worker);
  assert.equal(row().silent_stops, 0);
  assert.equal((await detail()).task.attention, null);
  await turn("active");
  assert.equal(row().status, "running", "the next wake finds the job running");

  // An explicit blocker written during delivery is kept.
  await cycle();
  await cycle();
  // Only the reply's delivery to the worker: the block's own notice now reaches the lead at once.
  onSend = async ({ threadId }) => {
    if (threadId !== worker) return;
    onSend = undefined;
    await ok(["block", "--reason", "The owner must restore access first."], worker);
  };
  try {
    await ok(["reply", id, "Try the run again."], lead);
  } finally {
    onSend = undefined;
  }
  assert.equal(row().status, "needs_you", "the reply cannot erase a blocker written during delivery");
  assert.equal((await detail()).task.attention, "The owner must restore access first.");
  await ok(["reply", id, "Access is back. Continue."], lead);
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 0);
  for (let i = 0; i < 3; i++) await cycle();
  await ok(["block", "--reason", "Waiting for the owner to restore access."], worker);
  const blocked = await detail();
  await turn("active");
  await ok(["report", "--progress", "Access is still unavailable."], worker);
  await turn("idle");
  assert.equal(row().status, "needs_you", "an incidental wake cannot clear an explicit block");
  assert.deepEqual((await detail()).activity, blocked.activity);
  assert.equal((await detail()).task.attention, "Waiting for the owner to restore access.");
  assert.match(await ok(["show", id]), /Job · Waiting on O-\d+'s lead/, "a block waits on the lead, not the user");
  assert.match(await ok(["status"]), /Jobs needing attention \(1\):\n- candidate-run/);
  assert.equal(notices().length, 2, "each explicit block still publishes its notice after reload");
  // A failed incidental wake is recorded for the lead but keeps the explicit hold and its reason.
  const failedAt = notices().length;
  await turn("active");
  {
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...threads.get(worker), status: "error" }, error: "transport closed",
    });
    assert.deepEqual(errors, []);
  }
  assert.equal(row().status, "needs_you");
  assert.equal((await detail()).task.attention, "Waiting for the owner to restore access.");
  assert.match(await ok(["show", id]), /Needs: Waiting for the owner to restore access\./);
  const failureNotes = (await detail()).activity.filter((a) => a.text.includes("transport closed"));
  assert.equal(failureNotes.length, 1, "the failure is recorded once in Activity");
  assert.match(failureNotes[0].text, /failed while on hold/);
  assert.equal(notices().length, failedAt, "a failed wake on a held job adds no user notice");
  // A failure is urgent: the lead's mailbox is delivered at once, to the lead only.
  await settle();
  assert.deepEqual(host.bb.storage.database().prepare(
    "SELECT recipient FROM chief_inbox WHERE task_id = ? AND text LIKE '%transport closed%'",
  ).all(id), [], "the failure does not wait for a batch window");
  const failureSends = sent.filter((m) => sentText(m).includes("transport closed"));
  assert.deepEqual(failureSends.map((m) => m.threadId), [lead], "the lead digest delivers the failure only to the lead");
  assert.match(sentText(failureSends[0]), /\[goal inbox\]/);
  threads.set(worker, { ...threads.get(worker), status: "idle" });
  await ok(["reply", id, "The owner restored access. Continue."], lead);
  assert.equal(row().status, "running");
  assert.equal((await detail()).task.attention, null, "an explicit lead reply clears the blocker");

  // The previous build could stop a flapped Running row and keep its old count.
  saveLegacyWake();
  await ok(["stop", id], lead);
  assert.equal(row().status, "needs_you");
  assert.equal(row().silent_stops, 6, "the stale count is kept until resume");
  assert.equal((await detail()).task.attention, "Agent stopped by request");
  await cycle();
  assert.equal(row().status, "needs_you", "an incidental wake cannot resume a stopped job");
  assert.equal((await detail()).task.attention, "Agent stopped by request");
  assert.match(await ok(["show", id]), /Job · Needs you[\s\S]*Needs: Agent stopped by request/);
  await ok(["reply", id, "Resume the candidate run."], lead);
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 0, "an explicit resume clears the stale count");
  await cycle();
  assert.equal(row().status, "running", "the first idle after resume counts as one");
  assert.equal(row().silent_stops, 1);

  // A provider retry after a thread failure resumes the job, and its next idle still counts.
  await turn("active");
  {
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...threads.get(worker), status: "error" }, error: "provider overloaded (529)",
    });
    assert.deepEqual(errors, []);
  }
  assert.equal(row().status, "needs_you");
  assert.equal((await detail()).task.attention, "The worker thread failed: provider overloaded (529)");
  await ok(["note", "Provider overload observed. Waiting for automatic retry.", "--task", id], lead);
  await ok(["note", "Blocked", "--task", id], lead);
  assert.equal((await detail()).activity[0].kind, "note", "the public Activity still shows a note");
  host = await host.harness.lifecycle.reload(plugin);
  await turn("active");
  assert.equal(row().status, "running", "an informational note does not stop automatic retry");
  assert.equal((await detail()).task.attention, null);
  await turn("idle");
  assert.equal(row().status, "running");
  assert.equal(row().silent_stops, 2, "the idle after the retry counts as a silent stop");

  // A blocker whose free-text reason starts like a thread failure is still an explicit hold.
  const lookalike = "The worker thread failed: the owner must rotate the key.";
  await turn("active");
  await ok(["block", "--reason", lookalike], worker);
  await turn("idle");
  await turn("active");
  assert.equal(row().status, "needs_you", "a wake cannot resume an explicit block that looks like a failure");
  assert.equal((await detail()).task.attention, lookalike);
  await turn("idle");
  await ok(["reply", id, "The key is rotated. Continue."], lead);
  assert.equal(row().status, "running");

  // The same holds when the explicit block replaces a real failure hold.
  await turn("active");
  {
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...threads.get(worker), status: "error" }, error: "provider overloaded (529)",
    });
    assert.deepEqual(errors, []);
  }
  assert.equal((await detail()).task.attention, "The worker thread failed: provider overloaded (529)");
  await ok(["block", "--reason", lookalike], worker);
  const lastKind = host.bb.storage.database().prepare("SELECT kind FROM task_activity WHERE task_id = ? ORDER BY id DESC LIMIT 1");
  assert.equal(lastKind.get(id).kind, "block", "a same-status block records its own Activity kind");
  assert.equal((await detail()).task.attention, lookalike);
  await turn("active");
  assert.equal(row().status, "needs_you", "a wake cannot resume a block written over a failure hold");
  assert.equal((await detail()).task.attention, lookalike);
  await turn("idle");
  await ok(["reply", id, "The key is rotated. Continue."], lead);
  assert.equal(row().status, "running");

  // An older build restored on this database may write an old-style block after the upgrade.
  {
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...threads.get(worker), status: "error" }, error: "provider overloaded (529)",
    });
    assert.deepEqual(errors, []);
    const oldDb = host.bb.storage.database();
    oldDb.prepare("UPDATE tasks SET attention = ? WHERE id = ?").run(lookalike, id);
    oldDb.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, ?, 'note', 'Blocked')")
      .run(id, Date.now(), "worker:" + worker);
    host = await host.harness.lifecycle.reload(plugin);
    await turn("active");
    assert.equal(row().status, "needs_you", "the upgrade preserves an old same-status block");
    assert.equal((await detail()).task.attention, lookalike);
    await ok(["reply", id, "The key is rotated. Continue."], lead);
    assert.equal(row().status, "running");
  }

  const standalone = "standalone-check";
  // The Chief takes work with no goal itself (it has no lead).
  const chiefOffice = "thr_chief";
  await ok(["add", "Check local tooling", "--name", standalone, "--to", "ops", "--level", "normal",
    "--review", "none", "--for-user", "Check the local tools.", "--start"], chiefOffice);
  for (let i = 0; i < 5; i++) await cycle(standalone);
  const standaloneWorker = row(standalone).thread_id;
  assert.equal((await detail(standalone)).task.level, "standard");
  assert.equal(row(standalone).status, "needs_you");
  await settle();
  assert.deepEqual(stopAlerts(standalone), [], "the Chief got the stall at once");
  const standaloneAlerts = sent.filter((m) => sentText(m).includes(`${standalone} @ops "`) && /stopped without a report 3 times/.test(sentText(m)));
  assert.deepEqual(standaloneAlerts.map((m) => m.threadId), [chiefOffice]);
  assert.equal(standaloneAlerts[0].input[0].text, "Team update for the Chief");
  const beforeStandaloneReport = sent.length;
  await ok(["report", "--progress", "--urgent", "Waiting for the local tools to be restored."], standaloneWorker);
  const standaloneDeliveries = sent.slice(beforeStandaloneReport);
  assert.deepEqual(standaloneDeliveries.map((m) => m.threadId), [chiefOffice]);
  assert.equal(standaloneDeliveries[0].input[0].text, "Team update for the Chief");
  assert.match(standaloneDeliveries[0].input.map((b) => b.text).join("\n"), /Waiting for the local tools to be restored/);
  assert.equal(row(standalone).status, "needs_you");

  await ok(["start", standalone], chiefOffice);
  assert.equal(row(standalone).status, "running");
  assert.equal(row(standalone).silent_stops, 0);
  for (let i = 0; i < 3; i++) await cycle(standalone);
  assert.equal(row(standalone).status, "needs_you");
  await ok(["done", "--summary", "Verified the local check.", "--for-user", "The local tools passed."], standaloneWorker);
  assert.equal(row(standalone).status, "done", "a parked worker can still report completion");
  assert.equal(row(standalone).silent_stops, 0);

  // A provider retry also resumes a failed job whose approval is still pending.
  const approvalJob = "approval-check";
  await ok(["add", "Check an approval wait", "--name", approvalJob, "--to", "ops", "--level", "normal",
    "--review", "none", "--for-user", "Check the approval wait.", "--start"], chiefOffice);
  const approvalWorker = row(approvalJob).thread_id;
  await ok(["approval", "request", "Restart the test service", "--details", "Fixture only."], approvalWorker);
  const pendingApprovals = () => host.bb.storage.database()
    .prepare("SELECT count(*) AS n FROM approvals WHERE status = 'pending' AND task_id = ?").get(approvalJob).n;
  assert.equal(pendingApprovals(), 1);
  await cycle(approvalJob);
  const approvalWaits = async () => (await detail(approvalJob)).activity
    .filter((a) => a.text.includes("waiting for the user's approval")).length;
  assert.equal(await approvalWaits(), 1);
  await turn("active", approvalJob);
  {
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...threads.get(approvalWorker), status: "error" }, error: "provider overloaded (529)",
    });
    assert.deepEqual(errors, []);
  }
  assert.equal(row(approvalJob).status, "needs_you");
  await turn("active", approvalJob);
  assert.equal(row(approvalJob).status, "running", "the retry resumes the job while its approval waits");
  assert.equal((await detail(approvalJob)).task.attention, null);
  await turn("idle", approvalJob);
  assert.equal(row(approvalJob).status, "running");
  assert.equal(row(approvalJob).silent_stops, 0, "an approval wait is not a silent stop");
  assert.equal(await approvalWaits(), 2, "the idle after the retry logs the approval wait");
  assert.equal(pendingApprovals(), 1, "the approval stays pending");

  // Regression (a missed deadline): silent stops nudge the worker directly so it can
  // submit `bb bbot done` even if the lead is wedged, and a provider permission prompt on a goal
  // lead raises a notice and alerts the Chief (and @critic when enabled).
  const nudges = sent.filter((m) => m.threadId === originalWorker && /ended your turn without a board action/.test(sentText(m)));
  assert.ok(nudges.length >= 1, "silent stop 1 of 3 nudges the worker thread directly");

  const beforeLeadNotices = notices().length;
  const beforeChiefSends = sent.filter((m) => m.threadId === "thr_chief").length;
  const { errors: pendingErrors } = await host.harness.behavior.emitThreadEvent("interaction.pending", {
    thread: { id: lead },
    interaction: { payload: { subject: { command: "timeout 40 ssh cluster squeue" } } },
  });
  assert.deepEqual(pendingErrors, []);
  await settle();
  assert.ok(notices().length > beforeLeadNotices, "a lead permission prompt raises a user notice");
  assert.ok(
    sent.slice(beforeChiefSends).some((m) => m.threadId === "thr_chief" && new RegExp(String.raw`${fixtureId("O", 9)} lead is blocked on a provider permission prompt`).test(sentText(m))),
    "a lead permission prompt alerts the Chief",
  );
});
