import { fixtureId } from "./fixture-id.mjs";
import { bootTeam } from "./team-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeThreadResponse } from "./fake-host.mjs";

process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
process.env.BB_TEAM_RECONCILE_DELAY_MS = "30";
const { default: plugin, evaluateMr } = await import("../dist/server.js");

const sentText = (m) => m.input.map((b) => b.text).join("\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeSkills(dir) {
  const at = (rel, text) => mkdir(join(dir, rel, ".."), { recursive: true }).then(() => writeFile(join(dir, rel), text));
  await at("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n\n## How work flows\n\nWork flows.\n");
  await at("agent-team/references/bb.md", [
    "### Goal lead", "", "Lead template for {goalId}.", "",
    "### Chief: front", "", "Chief front.", "",
    "### Rules", "", "RULES MARKER", "",
    "### Operating model changed", "", "Operating model changed: {path}", "",
    "### Instructions changed", "", "Instructions changed: {path}", "",
    "### Role changed", "", "Role changed: {path}", "",
    "### Team update", "", "Read the changed skill before acting.", "",
    "### Skill changed", "", "Skill {skill} changed in {repo}.", "",
    "### Not converging", "", "It is not converging and will not be raised again.", "",
  ].join("\n"));
  await at("agent-team/references/user-facing.md", "# Talking with the user\n\nUSER FACING MARKER\n");
  await at("team-chief-of-staff/SKILL.md", "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n---\n\nCHIEF ROLE MARKER\n");
  await at("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\nLEAD ROLE MARKER\n");
  await at("team-bench/SKILL.md", "---\nname: team-bench\nmetadata:\n  team-handle: bench\n---\n\nBENCH ROLE MARKER\n");
}

async function setupHarness(t, { eventsByThread = new Map(), queuedByThread = new Map() } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bb-team-stop-fixes-"));
  const skills = join(root, ".bbot", "roles");
  await writeSkills(skills);
  t.after(() => rm(root, { recursive: true, force: true }));
  let n = 0;
  const b = await bootTeam(t, plugin, {
    root,
    agentSkillIds: ["agent-team-commands"],
    threadSdk: ({ threads }) => ({
      spawn: async (payload) => {
        const thread = makeThreadResponse({ id: `thr_${++n}`, status: "idle", title: payload.title, providerId: payload.providerId ?? "claude-code" });
        threads.set(thread.id, thread);
        return thread;
      },
      events: {
        list: async ({ threadId, types }) => {
          const list = eventsByThread.get(threadId) ?? [];
          return types ? list.filter((e) => types.includes(e.type)) : list;
        },
      },
      queuedMessages: {
        list: async ({ threadId }) => [...(queuedByThread.get(threadId) ?? [])],
        delete: async ({ threadId, queuedMessageId }) => {
          const list = queuedByThread.get(threadId);
          if (list) queuedByThread.set(threadId, list.filter((q) => q.id !== queuedMessageId));
        },
      },
    }),
  });
  const { threads, sent, cli, ok, rpc } = b;
  const live = () => b.live;
  live().prepare(`INSERT INTO goals (id, title, text, criteria, created_at, updated_at)
    VALUES (9, 'Qualify the candidate', 'Qualify the candidate', 'Pass the gate', 1, 1)`).run();
  await ok(["goal", "lead", fixtureId("O", 9)]);
  await ok(["ask", fixtureId("O", 9), "Open the lead"], "thr_chief");
  const lead = live().prepare("SELECT t.thread_id FROM goals g JOIN tasks t ON t.id = g.plan_task_id WHERE g.id = 9").get().thread_id;

  return {
    root, skills, threads, sent,
    get host() { return b.host; },
    async reload() { await b.reload(); return b.host; },
    live, lead, cli, ok, rpc,
    row: (taskId) => live().prepare("SELECT status, thread_id, reviewer_thread_id, silent_stops, waiting_for, attention FROM tasks WHERE id = ?").get(taskId),
    async emitIdle(threadId, lastAssistantText = "Standing by.") {
      const thread = { ...threads.get(threadId), status: "idle" };
      threads.set(threadId, thread);
      const { errors } = await b.host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText });
      assert.deepEqual(errors, []);
    },
    async emitActive(threadId) {
      const thread = { ...threads.get(threadId), status: "active" };
      threads.set(threadId, thread);
      const { errors } = await b.host.harness.behavior.emitThreadEvent("thread.active", { thread });
      assert.deepEqual(errors, []);
    },
  };
}

// (a) Manual-stop vs non-manual interruption (host-daemon-restarted)
test("(a) manual-stop stays quiet while non-manual interruptions (host-daemon-restarted) wake without counting a silent stop", async (t) => {
  const eventsByThread = new Map();
  const h = await setupHarness(t, { eventsByThread });
  h.live().prepare("UPDATE specialists SET max_parallel = 4 WHERE handle = 'bench'").run();

  await h.ok(["add", "Cache evict check", "--name", "cache-evict-check", "--to", "bench", "--level", "standard",
    "--for-user", "Check cache eviction.", "--start"], h.lead);
  const worker = h.row("cache-evict-check").thread_id;

  // Replay manual-stop interruption events (desc order, matching BB SDK events.list order="desc").
  eventsByThread.set(worker, [
    { type: "turn/completed", data: { status: "interrupted" } },
    { type: "system/thread/interrupted", data: { reason: "manual-stop" } },
    { type: "turn/started", data: {} },
  ]);
  const sentBefore = h.sent.length;
  await h.emitActive(worker);
  await h.emitIdle(worker, "Stopped mid-step.");
  await sleep(30);

  assert.equal(h.row("cache-evict-check").silent_stops, 0, "manual-stop must not increment silent_stops");
  assert.equal(h.row("cache-evict-check").status, "running");
  const detail = await h.rpc("task_get", { id: "cache-evict-check" });
  assert.match(detail.activity[0].text, /manually stopped/i);
  assert.equal(h.sent.slice(sentBefore).filter((m) => m.threadId === worker || m.threadId === h.lead).length, 0,
    "manual-stop interrupt sends neither a wake nor a stop alert");

  // Replay non-manual interruption (host-daemon-restarted):
  // must wake the thread to continue WITHOUT incrementing silent_stops or escalating.
  await h.ok(["add", "Daemon restart check", "--name", "daemon-restart-check", "--to", "bench", "--level", "standard",
    "--for-user", "Verify daemon restart recovery.", "--start"], h.lead);
  const restartWorker = h.row("daemon-restart-check").thread_id;
  eventsByThread.set(restartWorker, [
    { type: "system/thread/interrupted", data: { reason: "host-daemon-restarted" } },
    { type: "turn/started", data: {} },
  ]);
  const sentBeforeDaemon = h.sent.length;
  await h.emitActive(restartWorker);
  await h.emitIdle(restartWorker, "");
  await sleep(50);

  assert.equal(h.row("daemon-restart-check").silent_stops, 0, "host-daemon-restarted must not increment silent_stops");
  assert.equal(h.row("daemon-restart-check").status, "running");
  const daemonWakes = h.sent.slice(sentBeforeDaemon).filter((m) => m.threadId === restartWorker);
  assert.equal(daemonWakes.length, 1, "host-daemon-restarted wakes the idle worker once");
  assert.match(sentText(daemonWakes[0]), /The board reconnected while daemon-restart-check was running/);
  assert.equal(h.sent.slice(sentBeforeDaemon).filter((m) => m.threadId === h.lead && sentText(m).includes("stopped without")).length, 0,
    "host-daemon-restarted sends no stop alert to lead");

  // Subsequent normal completed turn without board action still counts as a silent stop.
  eventsByThread.set(worker, [
    { type: "turn/completed", data: { status: "completed" } },
    { type: "turn/started", data: {} },
  ]);
  await h.emitActive(worker);
  await h.emitIdle(worker, "All looks fine, waiting.");
  await sleep(30);
  assert.equal(h.row("cache-evict-check").silent_stops, 1);
  const nudge = h.sent.find((m) => m.threadId === worker && sentText(m).includes("You ended your turn without a board action"));
  assert.ok(nudge, "worker receives updated auto-nudge");
  assert.match(sentText(nudge), /bb bbot watch <task-id>/);
});

// (b) Post-outage reconcile on startup
test("(b) post-outage reconcile wakes idle running jobs without incrementing silent_stops and respects manual-stop", async (t) => {
  const eventsByThread = new Map();
  const h = await setupHarness(t, { eventsByThread });
  h.live().prepare("UPDATE specialists SET max_parallel = 4 WHERE handle = 'bench'").run();

  await h.ok(["add", "Worker task A", "--name", "worker-task-a", "--to", "bench", "--level", "standard",
    "--for-user", "Run worker task A.", "--start"], h.lead);
  await h.ok(["add", "Manually stopped job", "--name", "manual-stopped-job", "--to", "bench", "--level", "standard",
    "--for-user", "Verify manual stop stays idle on reconcile.", "--start"], h.lead);

  const outageWorker = h.row("worker-task-a").thread_id;
  const manualWorker = h.row("manual-stopped-job").thread_id;

  // worker-task-a was interrupted by a server outage (no manual-stop reason).
  eventsByThread.set(outageWorker, [
    { type: "turn/completed", data: { status: "interrupted" } },
    { type: "turn/started", data: {} },
  ]);
  // manual-stopped-job was stopped explicitly by the user before restart.
  eventsByThread.set(manualWorker, [
    { type: "turn/completed", data: { status: "interrupted" } },
    { type: "system/thread/interrupted", data: { reason: "manual-stop" } },
    { type: "turn/started", data: {} },
  ]);

  const sentBefore = h.sent.length;
  await h.reload();
  const dispatcher = h.host.harness.behavior.runService("dispatcher");
  try {
    for (let i = 0; i < 40 && !h.sent.slice(sentBefore).some((m) => m.threadId === outageWorker); i++) {
      await sleep(25);
    }
    await sleep(60);
  } finally {
    dispatcher.controller.abort();
    await dispatcher.done;
  }

  assert.equal(h.row("worker-task-a").silent_stops, 0, "outage reconcile must not count a silent stop");
  assert.equal(h.row("worker-task-a").status, "running");
  const wakes = h.sent.slice(sentBefore).filter((m) => m.threadId === outageWorker);
  assert.equal(wakes.length, 1, "reconcile wakes the outage-interrupted job once");
  assert.match(sentText(wakes[0]), /The board reconnected while worker-task-a was running/);
  assert.equal(h.sent.slice(sentBefore).filter((m) => m.threadId === h.lead && sentText(m).includes("stopped without")).length, 0,
    "outage reconcile sends no stop escalation to lead");

  assert.equal(h.row("manual-stopped-job").silent_stops, 0);
  assert.equal(h.sent.slice(sentBefore).filter((m) => m.threadId === manualWorker).length, 0,
    "reconcile does not wake a manually stopped thread");
});

// (c) Unrelated replies preserve waiting_for and sibling-task watch wakes on status transitions
test("(c) unrelated replies preserve waiting_for and sibling-task watch wakes immediately on status changes and completion", async (t) => {
  const h = await setupHarness(t);
  h.live().prepare("UPDATE specialists SET max_parallel = 4 WHERE handle = 'bench'").run();

  await h.ok(["add", "Config audit", "--name", "config-audit", "--to", "bench", "--level", "standard",
    "--for-user", "Audit configuration.", "--start"], h.lead);
  await h.ok(["add", "Policy lookup", "--name", "policy-lookup", "--to", "bench", "--level", "standard",
    "--for-user", "Check team policy.", "--start"], "thr_chief");
  const auditWorker = h.row("config-audit").thread_id;
  const policyWorker = h.row("policy-lookup").thread_id;

  // config-audit asks O-n's lead -> waiting_for = "O-n's lead".
  await h.ok(["ask", fixtureId("O", 9), "Should config-audit include the service check in round 1?"], auditWorker);
  assert.equal(h.row("config-audit").waiting_for, `${fixtureId("O", 9)}'s lead`);

  // Unrelated reply from the Chief must NOT clear waiting_for on O-n's lead.
  const sentBeforeUnrelated = h.sent.length;
  await h.ok(["reply", "config-audit", "Chief: permissions fixed (chmod 700 on local state and logs)."], "thr_chief");
  assert.equal(h.row("config-audit").waiting_for, `${fixtureId("O", 9)}'s lead`, "unrelated wake keeps waiting_for intact");
  const unrelatedWake = h.sent.slice(sentBeforeUnrelated).find((m) => m.threadId === auditWorker);
  assert.match(sentText(unrelatedWake), new RegExp(String.raw`still waiting on ${fixtureId("O", 9)}'s lead; no board action is needed`));
  await h.emitActive(auditWorker);
  await h.emitIdle(auditWorker, `Acknowledged, still waiting on ${fixtureId("O", 9)}'s lead.`);
  assert.equal(h.row("config-audit").silent_stops, 0, "idle after unrelated wake while waiting_for is set is not a stop");

  // Reply from the awaited party (O-n's lead) clears waiting_for and appends a board reminder.
  const sentBeforeLead = h.sent.length;
  await h.ok(["reply", "config-audit", "Started policy-lookup (@research) for your three questions."], h.lead);
  assert.equal(h.row("config-audit").waiting_for, null, "awaited lead reply clears waiting_for");
  const leadWake = h.sent.slice(sentBeforeLead).find((m) => m.threadId === auditWorker);
  assert.match(sentText(leadWake), /Board reminder: no watcher is active on config-audit/);

  // Self-watch is rejected.
  const selfWatch = await h.cli(["watch", "config-audit", "--eta", "10m"], auditWorker);
  assert.notEqual(selfWatch.exitCode, 0);
  assert.match(selfWatch.stderr, /cannot watch itself/i);

  // Sibling-task watch: config-audit watches policy-lookup with --all-states instead of idling without a watch.
  const watcher = JSON.parse(await h.ok(["watch", "policy-lookup", "--eta", "11m", "--all-states", "--json"], auditWorker));
  assert.equal(watcher.kind, "task");
  assert.equal(watcher.target, "policy-lookup");
  await h.emitIdle(auditWorker, "Completed all local round-1 review checks while waiting for policy-lookup.");
  assert.equal(h.row("config-audit").silent_stops, 0, "active task watcher prevents silent stop");

  const sentBeforeReview = h.sent.length;
  await h.ok(["done", "--for-user", "Policy lookup finished.", "--summary", "Evidence /tmp/workspace/policy/findings.md"], policyWorker);
  await sleep(60);
  assert.equal(h.row("policy-lookup").status, "review");
  assert.equal(h.live().prepare("SELECT phase, state FROM watches WHERE id = ?").get(watcher.id).phase, "watching");
  const reviewWake = h.sent.slice(sentBeforeReview).find((m) => m.threadId === auditWorker && sentText(m).startsWith(`[watch ${watcher.id} ·`));
  assert.ok(reviewWake, "config-audit woken when policy-lookup entered review");
  assert.match(sentText(reviewWake), /is now "review"/);

  const reviewer = h.row("policy-lookup").reviewer_thread_id;
  const sentBeforeDone = h.sent.length;
  await h.ok(["review", "policy-lookup", "--approve", "--notes", "Verified."], reviewer);
  await sleep(60);

  const watchRow = h.live().prepare("SELECT phase, outcome, state FROM watches WHERE id = ?").get(watcher.id);
  assert.equal(watchRow.phase, "finished");
  assert.equal(watchRow.outcome, "success");
  assert.equal(watchRow.state, "done");
  const doneWake = h.sent.slice(sentBeforeDone).find((m) => m.threadId === auditWorker && sentText(m).startsWith(`[watch ${watcher.id} ·`));
  assert.ok(doneWake, "config-audit woken immediately when policy-lookup became done");
  assert.match(sentText(doneWake), /\/tmp\/workspace\/policy\/findings\.md/);
  assert.match(sentText(doneWake), /No active watchers remain on config-audit/);
});

// (d) Skill-reload wakes, broadcasts, and unwatch reminders
test("(d) skill-reload wakes, broadcasts, and unwatch remind running workers to keep working and take a board action", async (t) => {
  const queuedByThread = new Map();
  const h = await setupHarness(t, { queuedByThread });

  await h.ok(["add", "Report review 2", "--name", "report-review-2", "--to", "bench", "--level", "standard",
    "--for-user", "Review report 2.", "--start"], h.lead);
  const worker = h.row("report-review-2").thread_id;

  // Baseline skill hash sync.
  await h.ok(["team", "sync"], undefined);

  // Non-urgent skill sync does not wake the running worker; it attaches on the next natural wake.
  const sentBeforeSync = h.sent.length;
  await writeFile(join(h.skills, "team-bench", "SKILL.md"),
    "---\nname: team-bench\nmetadata:\n  team-handle: bench\n---\n\nBENCH ROLE MARKER v2\n");
  await h.ok(["team", "sync"], undefined);
  assert.equal(h.sent.slice(sentBeforeSync).filter((m) => m.threadId === worker).length, 0, "non-urgent skill sync does not wake running worker");

  // Urgent team broadcast wakes immediately, includes the worker continuation reminder for running jobs (not goal leads),
  // and piggybacks the deferred skill update on the same message.
  const sentBeforeBroadcast = h.sent.length;
  await h.ok(["broadcast", "--urgent", "Always check the output path before marking done."], "thr_chief");
  const workerBroadcast = h.sent.slice(sentBeforeBroadcast).find((m) => m.threadId === worker && sentText(m).includes("[team update from chief]"));
  const leadBroadcast = h.sent.slice(sentBeforeBroadcast).find((m) => m.threadId === h.lead && sentText(m).includes("[team update from chief]"));
  assert.ok(workerBroadcast && leadBroadcast);
  assert.match(sentText(workerBroadcast), /Keep working on your job right after reading this/);
  assert.match(sentText(workerBroadcast), /\[team updates\][\s\S]*team-bench\/SKILL\.md/);
  assert.doesNotMatch(sentText(leadBroadcast), /Keep working on your job right after reading this/);

  // Unwatching the last active watcher reminds the running worker to keep working or take a board action.
  const w = JSON.parse(await h.ok(["watch", "--files", `local:${h.root}/none.end`, "--until", "1", "--eta", "10m", "--json"], worker));
  const unwatchOut = await h.ok(["unwatch", w.id], worker);
  assert.match(unwatchOut, /No active watchers remain on report-review-2/);
});

// (e) OpenCode ACP Authentication required failure surfaces the OpenRouter budget error from opencode.log
test("(e) OpenCode ACP Authentication required failure surfaces the real OpenRouter budget error from opencode.log", async (t) => {
  const eventsByThread = new Map();
  const h = await setupHarness(t, { eventsByThread });
  h.live().prepare("UPDATE specialists SET max_parallel = 4 WHERE handle = 'bench'").run();

  const logDir = join(h.root, "opencode-logs");
  await mkdir(logDir, { recursive: true });
  const prevOpencodeLog = process.env.BB_TEAM_OPENCODE_LOG;
  process.env.BB_TEAM_OPENCODE_LOG = join(logDir, "opencode.log");
  t.after(() => {
    if (prevOpencodeLog === undefined) delete process.env.BB_TEAM_OPENCODE_LOG;
    else process.env.BB_TEAM_OPENCODE_LOG = prevOpencodeLog;
  });
  // Synthetic log line matching opencode.log format.
  const syntheticLogLine =
    `timestamp=2026-01-20T06:08:27.442Z level=ERROR run=00001111 message="Failed to drain Session" ` +
    `cause="AI.Error: Workspace monthly budget of $100.00 exceeded. Contact your org admin. $110.00 of $100.00 used; resets 2026-02-01T00:00:00.000Z. Limit: Workspace budget — manage at https://openrouter.ai/workspaces/demo-org/settings#budgets.\\n    at fue (/$bunfs/root/chunk-demo0001.js:3:3119)" ` +
    `role=server sessionID=ses_demo0001testsession\n`;
  await writeFile(join(logDir, "opencode.log"), syntheticLogLine);

  await h.ok(["add", "Sample task C", "--name", "sample-task-c", "--to", "bench", "--level", "standard",
    "--for-user", "Produce sample task C.", "--start"], h.lead);
  const worker = h.row("sample-task-c").thread_id;
  h.threads.set(worker, { ...h.threads.get(worker), providerId: "acp-opencode" });
  eventsByThread.set(worker, [
    { type: "provider/error", data: { providerThreadId: "ses_demo0001testsession", detail: "Authentication required: provider authentication required: {}" } },
    { type: "thread/identity", data: { providerThreadId: "ses_demo0001testsession" } },
  ]);

  const sentBefore = h.sent.length;
  const { errors } = await h.host.harness.behavior.emitThreadEvent("thread.failed", {
    thread: h.threads.get(worker),
    error: "Authentication required: provider authentication required: {}",
  });
  assert.deepEqual(errors, []);

  const failed = h.row("sample-task-c");
  assert.equal(failed.status, "needs_you");
  assert.match(failed.attention, /Authentication required/);
  assert.match(failed.attention, /Workspace monthly budget of \$100\.00 exceeded/);
  await sleep(60);
  const sentAlerts = h.sent.slice(sentBefore).filter((m) => m.threadId === h.lead).map(sentText);
  const inboxAlerts = h.live().prepare("SELECT text FROM chief_inbox WHERE task_id = 'sample-task-c'").all().map((r) => r.text);
  const allAlerts = [...sentAlerts, ...inboxAlerts].join("\n");
  assert.match(allAlerts, /FAILED/);
  assert.match(allAlerts, /Workspace monthly budget of \$100\.00 exceeded/);

  // Negative check: non-opencode provider auth error is left unchanged.
  await h.ok(["add", "Claude auth job", "--name", "claude-auth-job", "--to", "bench", "--level", "standard",
    "--for-user", "Verify non-opencode untouched.", "--start"], h.lead);
  const claudeWorker = h.row("claude-auth-job").thread_id;
  h.threads.set(claudeWorker, { ...h.threads.get(claudeWorker), providerId: "claude-code" });
  eventsByThread.set(claudeWorker, [
    { type: "thread/identity", data: { providerThreadId: "ses_demo0001testsession" } },
  ]);
  await h.host.harness.behavior.emitThreadEvent("thread.failed", {
    thread: h.threads.get(claudeWorker),
    error: "Authentication required: login expired",
  });
  assert.doesNotMatch(h.row("claude-auth-job").attention, /OpenCode log:/);
});

// (f) Worker asks to @critic/@writer that expect a reply park waiting_for; consecutive idle waiting logs deduplicate
test("(f) worker asks to @critic and @writer expecting a reply prevent false silent stops, and repeated idle waiting logs deduplicate", async (t) => {
  const h = await setupHarness(t);
  h.live().prepare("UPDATE specialists SET max_parallel = 4 WHERE handle = 'bench'").run();

  await h.ok(["add", "Pre-apply review job", "--name", "pre-apply-job", "--to", "bench", "--level", "standard",
    "--for-user", "Apply config after critic check.", "--start"], h.lead);
  const worker = h.row("pre-apply-job").thread_id;

  // 1. One-way concern update to @critic (even ending with a rhetorical '?') does NOT park waiting_for.
  await h.ok(["ask", "@critic", "C-900: Fixed and verified in the local test suite. Ready for close?"], worker);
  assert.equal(h.row("pre-apply-job").waiting_for, null, "one-way @critic update without explicit wait/review request leaves waiting_for null");

  // 2. Pre-apply review request to @critic DOES park waiting_for = "@critic" -> idle is NOT a silent stop.
  await h.ok(["ask", "@critic", "Pre-apply review request before applying the sample config."], worker);
  assert.equal(h.row("pre-apply-job").waiting_for, "@critic", "pre-apply review request parks waiting_for on @critic");
  await h.emitActive(worker);
  await h.emitIdle(worker, "Waiting for @critic pre-apply review.");
  assert.equal(h.row("pre-apply-job").silent_stops, 0, "idle while awaiting @critic review is not a silent stop");

  // Repeated idle while waiting on the exact same state does NOT insert duplicate waiting activity rows.
  await h.emitActive(worker);
  await h.emitIdle(worker, "Still waiting.");
  const waitRows = h.live().prepare("SELECT text FROM task_activity WHERE task_id = 'pre-apply-job' AND kind = 'waiting'").all();
  assert.equal(waitRows.length, 1, "consecutive identical waiting logs are deduplicated");

  // @critic reply clears waiting_for.
  const criticDesk = h.live().prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'critic'").get().desk_thread_id;
  await h.ok(["reply", "pre-apply-job", "Approved for apply."], criticDesk);
  assert.equal(h.row("pre-apply-job").waiting_for, null, "@critic reply clears waiting_for");

  // 3. One-way @writer drop does NOT park, while an explicit reply request to @writer DOES park.
  await h.ok(["ask", "@writer", "Report numbers ready for the next summary."], worker);
  assert.equal(h.row("pre-apply-job").waiting_for, null, "one-way @writer update does not park worker");
  await h.ok(["ask", "@writer", "Can you update the sample notes and reply with the section link?"], worker);
  assert.equal(h.row("pre-apply-job").waiting_for, "@writer", "explicit reply request to @writer parks waiting_for on @writer");
  await h.emitActive(worker);
  await h.emitIdle(worker, "Waiting for @writer section link.");
  assert.equal(h.row("pre-apply-job").silent_stops, 0, "idle while awaiting @writer reply is not a silent stop");

  const writerDesk = h.live().prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'writer'").get().desk_thread_id;
  await h.ok(["reply", "pre-apply-job", "Updated section 2."], writerDesk);
  assert.equal(h.row("pre-apply-job").waiting_for, null, "@writer reply clears waiting_for");

  // 4. Explicit --wait parks even on a declarative message to @writer.
  await h.ok(["ask", "@writer", "--wait", "Draft notes are ready for the sample page."], worker);
  assert.equal(h.row("pre-apply-job").waiting_for, "@writer", "--wait explicitly parks waiting_for");
});

test("(f2) worker ask to O-n or @member pauses only for a question, confirmation request, or --wait (ignoring '?' in URLs)", async (t) => {
  const h = await setupHarness(t);
  h.live().prepare("UPDATE specialists SET max_parallel = 4 WHERE handle = 'bench'").run();
  await h.ok(["add", "Verify image tag", "--name", "verify-tag-job", "--to", "bench", "--level", "standard",
    "--for-user", "Verify the image tag and report.", "--start"], h.lead);
  const worker = h.row("verify-tag-job").thread_id;
  const opsDesk = h.live().prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'ops'").get().desk_thread_id;

  const sentBefore = () => h.sent.length;

  // 1. Plain result to O-n and @ops: delivered one-way, job NOT parked.
  for (const target of [fixtureId("O", 9), "@ops"]) {
    const n = sentBefore();
    const out = await h.ok(["ask", target, "Image digest sha256:abc verified on staging."], worker);
    assert.equal(h.row("verify-tag-job").waiting_for, null, `plain result to ${target} must not park worker`);
    assert.doesNotMatch(out, /paused until/i, `plain result to ${target} does not say paused`);
    assert.ok(h.sent.length > n, `plain result to ${target} is delivered`);
  }

  // 2. '?' inside a URL (e.g. ?ref_type=heads) is NOT a question -> delivered one-way, NOT parked.
  for (const target of [fixtureId("O", 9), "@ops"]) {
    const n = sentBefore();
    await h.ok(["ask", target, "Config committed at https://gitlab.example/team/repo/-/blob/main/conf.yaml?ref_type=heads"], worker);
    assert.equal(h.row("verify-tag-job").waiting_for, null, `URL query string to ${target} must not park worker`);
    assert.ok(h.sent.length > n, `URL message to ${target} is delivered`);
  }
  // And for chief, a URL with '?' is also not treated as a question (rejected by the ask-chief guard).
  const chiefUrl = await h.cli(["ask", "chief", "Config committed at https://gitlab.example/team/repo/-/blob/main/conf.yaml?ref_type=heads"], worker);
  assert.notEqual(chiefUrl.exitCode, 0, "URL query string is not treated as a question for ask chief");

  // 3. Requests without '?' ("Please confirm...", "Need a decision...", "Please advise...", "Please clarify...", "I need input...") DO park waiting_for.
  for (const [target, replier, expectedWaiter] of [
    [fixtureId("O", 9), h.lead, `${fixtureId("O", 9)}'s lead`],
    ["@ops", opsDesk, "@ops"],
  ]) {
    for (const msg of [
      "Please confirm the image tag before I push.",
      "Need a decision: tag v2.1 or v2.2.",
      "Please advise which cluster to use.",
      "Please clarify the image tag.",
      "I need input on the image tag.",
    ]) {
      await h.ok(["ask", target, msg], worker);
      assert.equal(h.row("verify-tag-job").waiting_for, expectedWaiter, `"${msg}" to ${target} parks worker`);
      await h.ok(["reply", "verify-tag-job", "Go with v2.1."], replier);
      assert.equal(h.row("verify-tag-job").waiting_for, null);
    }
  }

  // 4. Real question with '?' DOES park waiting_for.
  await h.ok(["ask", "@ops", "Which cluster should I target?"], worker);
  assert.equal(h.row("verify-tag-job").waiting_for, "@ops", "real question to @ops parks worker");
  await h.ok(["reply", "verify-tag-job", "Use cluster-a."], opsDesk);
  assert.equal(h.row("verify-tag-job").waiting_for, null);

  await h.ok(["ask", fixtureId("O", 9), "Should I publish the tag now?"], worker);
  assert.equal(h.row("verify-tag-job").waiting_for, `${fixtureId("O", 9)}'s lead`, "real question to lead parks worker");
  await h.ok(["reply", "verify-tag-job", "Yes."], h.lead);
  assert.equal(h.row("verify-tag-job").waiting_for, null);

  // 5. Explicit --wait on a plain statement DOES park waiting_for.
  await h.ok(["ask", fixtureId("O", 9), "--wait", "Staging check is green; waiting on your go-ahead."], worker);
  assert.equal(h.row("verify-tag-job").waiting_for, `${fixtureId("O", 9)}'s lead`, "--wait to lead parks worker");
  await h.ok(["reply", "verify-tag-job", "Proceed."], h.lead);
  assert.equal(h.row("verify-tag-job").waiting_for, null);
});

// (g) Draft MR watches confirm the current head pipeline; non-draft MRs still wait for merge
test("(g) draft MR watches survive replacement pipelines and finish on confirmed current-head results", () => {
  const draft = ({ id, status, head = "source-head-a", pipelineSha = head, source = "merge_request_event", mergeStatus = "draft_status" }) => ({
    title: "Draft: Tidy sample output",
    draft: true,
    state: "opened",
    detailed_merge_status: mergeStatus,
    sha: head,
    diff_refs: { head_sha: head },
    head_pipeline: {
      id,
      status,
      sha: pipelineSha,
      source,
      web_url: `https://gitlab.example/p/-/pipelines/${id}`,
    },
  });

  // Three failed → replacement running → success shapes using made-up pipeline IDs:
  // new merge-request pipeline, retried push pipeline, and merged-results pipeline (temporary merge SHA).
  const sequences = [
    { first: 71001, next: 71002, head: "source-head-a", mergeStatus: "not_approved" },
    { first: 72001, next: 72001, head: "source-head-b", source: "push" },
    { first: 73001, next: 73002, head: "source-head-c", pipelineSha: "temporary-merge-c" },
  ];
  for (const [index, item] of sequences.entries()) {
    const label = `sequence ${index + 1}`;
    const firstFailed = evaluateMr(draft({ ...item, id: item.first, status: "failed" }));
    assert.equal(firstFailed.terminal, false, `${label}: a pipeline first seen failed needs a later check`);
    const replacementRunning = evaluateMr(
      draft({ ...item, id: item.next, status: "running" }),
      firstFailed.state,
    );
    assert.equal(replacementRunning.terminal, false, `${label}: the replacement run keeps the watch active`);
    const mergeSuffix = item.mergeStatus === "not_approved" ? " · not_approved" : "";
    assert.equal(replacementRunning.state, `open (draft) · pipeline ${item.next} running${mergeSuffix}`);
    const replacementPassed = evaluateMr(
      draft({ ...item, id: item.next, status: "success" }),
      replacementRunning.state,
    );
    assert.equal(replacementPassed.terminal, true, `${label}: an observed run can finish`);
    assert.equal(replacementPassed.outcome, "success");
    assert.match(replacementPassed.detail, new RegExp(`head pipeline ${item.next} success`));
  }

  // A watch that starts on an already-finished pipeline finishes on the next unchanged
  // check instead of stalling, while a different pipeline resets confirmation.
  const firstPassed = evaluateMr(draft({ id: 74001, status: "success" }));
  assert.equal(firstPassed.terminal, false);
  const confirmedPassed = evaluateMr(draft({ id: 74001, status: "success" }), firstPassed.state);
  assert.equal(confirmedPassed.terminal, true);
  assert.equal(confirmedPassed.outcome, "success");

  const firstFailed = evaluateMr(draft({ id: 75001, status: "failed" }));
  const confirmedFailed = evaluateMr(draft({ id: 75001, status: "failed" }), firstFailed.state);
  assert.equal(confirmedFailed.terminal, true);
  assert.equal(confirmedFailed.outcome, "failure");

  const stale = draft({ id: 76001, status: "failed", source: "push", pipelineSha: "older-source-head" });
  const staleFirst = evaluateMr(stale);
  const staleLater = evaluateMr(stale, staleFirst.state);
  assert.equal(staleFirst.terminal, false, "an old commit's pipeline cannot finish the watch");
  assert.equal(staleLater.terminal, false, "a repeatedly stale pipeline is still not the current head");

  const noPipe = evaluateMr({ ...draft({ id: 77001, status: "running" }), head_pipeline: null });
  assert.equal(noPipe.terminal, false);
  assert.equal(noPipe.state, "open (draft) · pipeline no pipeline");

  const nonDraft = evaluateMr({ title: "Ready sample change", draft: false, state: "opened", detailed_merge_status: "mergeable", head_pipeline: { id: 78001, status: "success" } });
  assert.equal(nonDraft.terminal, false, "non-draft MR keeps waiting for merge/close");
  assert.equal(nonDraft.state, "open · pipeline success · mergeable");

  const merged = evaluateMr({ title: "Ready sample change", draft: false, state: "merged", detailed_merge_status: "mergeable", head_pipeline: { status: "success" } });
  assert.equal(merged.terminal, true);
  assert.equal(merged.outcome, "success");
});

test("long active turns are chased only after an hour without events, and unreadable activity is retried", async (t) => {
  const events = new Map();
  const h = await setupHarness(t, { eventsByThread: events });
  await h.ok(
    [
      "add",
      "Draw chart",
      "--name",
      "draw-chart",
      "--to",
      "bench",
      "--level",
      "standard",
      "--for-user",
      "Draw the chart.",
      "--start",
    ],
    h.lead,
  );
  const worker = h.row("draw-chart").thread_id;
  const minute = 60_000;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await h.emitActive(worker);
  const live = h.threads.get(worker);
  let next;
  const reads = [];
  const get = events.get.bind(events);
  events.get = (id) => {
    if (id !== worker) return get(id);
    reads.push(id);
    return next();
  };
  const notices = () => h.sent.map(sentText).filter((s) => s.includes("has been running with no thread activity"));
  const event = (age) => [{ type: "item/completed", threadId: worker, seq: 7, createdAt: now - age * minute }];

  // Drive the actual dispatcher's initial pass to its minute sleep.
  const timeout = globalThis.setTimeout;
  let finish;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === minute) finish();
    return timeout(fn, ms, ...args);
  });
  async function pass() {
    const ready = new Promise((resolve) => {
      finish = resolve;
    });
    const service = h.host.harness.behavior.runService("dispatcher");
    try {
      await Promise.race([ready, service.done]);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      service.controller.abort();
      await service.done;
    }
  }
  live.updatedAt = now - 60 * minute;
  next = () => event(1);
  await pass();
  assert.equal(reads.length, 0, "no event read until the old test is met");
  live.updatedAt = now - 90 * minute;
  await pass();
  assert.equal(reads.length, 1);
  assert.deepEqual(notices(), []);
  next = () => {
    throw new Error("temporary read failure");
  };
  await pass();
  next = () => [];
  await pass();
  assert.equal(reads.length, 3);
  assert.deepEqual(notices(), []);
  const old = event(65);
  next = () => old;
  await pass();
  assert.equal(notices().length, 1);
  assert.match(notices()[0], /no thread activity for 65 min; it may be stuck\./);
  now += 60 * minute - 1;
  await pass();
  assert.equal(notices().length, 1);
  assert.equal(reads.length, 4);
  now++;
  await pass();
  assert.equal(notices().length, 2);
  assert.match(notices()[1], /no thread activity for 125 min; it may be stuck\./);
  now += 60 * minute;
  next = () => {
    h.live().prepare("UPDATE tasks SET thread_id = 'replacement' WHERE id='draw-chart'").run();
    return old;
  };
  await pass();
  assert.equal(notices().length, 2, "a replaced worker cannot raise an alert");
});
