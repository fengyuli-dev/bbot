import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { test } from "node:test";
import { createFakePluginHost } from "./fake-host.mjs";
import plugin, { buildFlowMap, flowWindows, loadFlowHistory, setRunOverride } from "../dist/server.js";

const INTERNAL_ID_RE = /\b(?:[ABCGNOPRTW]-\d+|thr_[a-z0-9_]+)\b/i;

test("flow_map RPC computes hierarchy, directed flows, relay hops, auto churn, efficiency trends, and coordination stalls", async (t) => {
  setRunOverride(async (cmd, args) => {
    if (args[0] === "automation" && args[1] === "list") {
      return {
        code: 0,
        stdout: JSON.stringify([
          { id: "auto_1", enabled: true },
          { id: "auto_2", enabled: false },
          { id: "auto_3", enabled: true },
          { id: "auto_4", enabled: true },
        ]),
        stderr: "",
        timedOut: false,
      };
    }
    return { code: 1, stdout: "", stderr: "unexpected command", timedOut: false };
  });
  t.after(() => setRunOverride(null));

  const host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [] }] },
      providers: {
        list: async () => [
          { id: "claude-code", name: "Claude Code" },
          { id: "acp-devin", name: "Devin" },
        ],
      },
    },
  });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();

  const now = Date.now();
  const h = 3600_000;

  // Harnesses & role mappings
  db.prepare(
    "INSERT OR REPLACE INTO harnesses (name, provider_id, model, reasoning_level, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("claude-opus-high", "claude-code", "claude-opus-5-5", "high", null, now);
  db.prepare(
    "INSERT OR REPLACE INTO harnesses (name, provider_id, model, reasoning_level, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("devin-gemini-neon-high", "acp-devin", "gemini-4-neon-high", "high", null, now);
  db.prepare("INSERT OR REPLACE INTO role_harness (role, harness) VALUES (?, ?)").run("chief", "claude-opus-high");
  db.prepare("INSERT OR REPLACE INTO role_harness (role, harness) VALUES (?, ?)").run("leads", "claude-opus-high");
  db.prepare("INSERT OR REPLACE INTO role_harness (role, harness) VALUES (?, ?)").run("desks", "claude-opus-high");
  db.prepare("INSERT OR REPLACE INTO strings (key, value) VALUES ('chiefThreadId', 'thr_chief_1')").run();

  // Specialists
  db.prepare(
    "INSERT OR REPLACE INTO specialists (handle, name, mission, instructions, review_mode, max_parallel, enabled, created_at, updated_at, desk_thread_id, harness) VALUES (?, ?, ?, '', 'agent', 2, 1, ?, ?, ?, ?)",
  ).run("builder", "Build engineer", "Builds images and plugins", now, now, "thr_desk_builder", "claude-opus-high");
  db.prepare(
    "INSERT OR REPLACE INTO specialists (handle, name, mission, instructions, review_mode, max_parallel, enabled, created_at, updated_at, desk_thread_id, harness) VALUES (?, ?, ?, '', 'agent', 2, 1, ?, ?, ?, ?)",
  ).run("critic", "Critic", "Reviews work", now, now, "thr_desk_critic", "claude-opus-high");

  // Active automations must come from live BB automations (3 enabled), NOT retired routines table
  db.prepare(
    "INSERT INTO routines (handle, title, brief, cron, enabled, created_at) VALUES ('ops', 'stale-dec8', 'old', '0 * * * *', 1, ?)",
  ).run(now - 200 * h);

  // Open goal + team-waiting goal + closed goal (closed must not appear in open hierarchy)
  db.prepare(
    `INSERT INTO goals (id, text, criteria, status, created_at, updated_at, title, plan_task_id, lead_title) VALUES (21, 'Visualize team flow', 'Live map', 'open', ?, ?, 'workflow-metrics', '${fixtureId("o", 21)}', 'workflow-metrics')`,
  ).run(now - 2 * h, now - 1 * h);
  db.prepare(
    `INSERT INTO goals (id, text, criteria, status, created_at, updated_at, title, plan_task_id, lead_title) VALUES (23, 'Wait on team check', 'Done', 'open', ?, ?, 'team-wait-goal', '${fixtureId("o", 23)}', 'team-wait-goal')`,
  ).run(now - 3 * h, now - 1 * h);
  db.prepare(
    `INSERT INTO goals (id, text, criteria, status, created_at, updated_at, title, plan_task_id, lead_title) VALUES (22, 'Closed goal', 'Done', 'met', ?, ?, 'old-goal', '${fixtureId("o", 22)}', 'old-goal')`,
  ).run(now - 48 * h, now - 30 * h);

  // Plan tasks + active jobs + team-waiting job + finished jobs in current & previous 24h windows
  const insertTask = db.prepare(`
    INSERT INTO tasks (id, seq, kind, title, brief, status, priority, review_mode, position, created_at, updated_at, started_at, finished_at, assignee, goal_id, requester, worker_harness, thread_id, waiting_for, waiting_since)
    VALUES (?, ?, ?, ?, '', ?, 'normal', 'agent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertTask.run(fixtureId("o", 21), 1, "goal", "workflow-metrics", "running", 1, now - 2 * h, now - 1 * h, now - 2 * h, null, null, 21, "chief", "claude-opus-high", "thr_lead_21", null, null);
  insertTask.run(fixtureId("o", 23), 6, "goal", "team-wait-goal", "running", 6, now - 3 * h, now - 1 * h, now - 3 * h, null, null, 23, "chief", "claude-opus-high", "thr_lead_23", null, null);
  insertTask.run("job-active", 2, "task", `Build flow view for ${fixtureId("O", 21)}`, "running", 2, now - 90 * 60_000, now - 5 * 60_000, now - 85 * 60_000, null, "builder", 21, fixtureId("o", 21), "devin-gemini-neon-high", "thr_w1", null, null);
  insertTask.run("job-review", 3, "task", "Check palette contrast", "review", 3, now - 4 * h, now - 10 * 60_000, now - 3 * h, null, "builder", 21, fixtureId("o", 21), "claude-opus-high", "thr_w2", null, null);
  insertTask.run("job-team-wait", 7, "task", "Await install slot", "needs_you", 7, now - 70 * 60_000, now - 15 * 60_000, now - 65 * 60_000, null, "builder", 23, fixtureId("o", 23), "claude-opus-high", "thr_w5", `${fixtureId("O", 21)}'s lead`, now - 15 * 60_000);
  insertTask.run("job-done-cur", 4, "task", "Finished job in 24h", "done", 4, now - 6 * h, now - 4 * h, now - 5.5 * h, now - 4 * h, "builder", 21, fixtureId("o", 21), "claude-opus-high", "thr_w3", null, null);
  insertTask.run("job-done-prev", 5, "task", "Finished job in prior 24h", "done", 5, now - 36 * h, now - 30 * h, now - 35 * h, now - 30 * h, "builder", null, "chief", "claude-opus-high", "thr_w4", null, null);

  // Active watch on job-active
  db.prepare(
    "INSERT INTO watches (id, kind, target, label, task_id, interval_sec, phase, state, created_at) VALUES ('w-1', 'pipeline', 'p1', 'ci-build-poll', 'job-active', 60, 'watching', 'running', ?)",
  ).run(now - 20 * 60_000);

  // Feed rows in current 24h:
  // A goal record is a board event, not a chat message.
  db.prepare(
    `INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'user', 'goal', '${fixtureId("O", 21)}: Visualize team flow', NULL, NULL)`,
  ).run(now - 100 * 60_000);
  // 1) Chief -> Goal lead (explicit relay of user words -> triggers 3-hop detection too!)
  db.prepare(
    `INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'chief', 'ask', ?, NULL, '${fixtureId("o", 21)}')`,
  ).run(now - 95 * 60_000, `→ ${fixtureId("O", 21)}'s lead: User, Apr 1 (verbatim): place the team chart on the settings page`);
  // 2) Temporal relay chain on SAME goal (goal:21): worker reports -> O-n lead asks @critic within 2 minutes with high token containment
  db.prepare(
    "INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'worker of job-active', 'report', ?, 'job-active', NULL)",
  ).run(now - 50 * 60_000, "Settings page flow diagram renders directed edges and efficiency trends cleanly");
  db.prepare(
    `INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'coordinator of ${fixtureId("o", 21)}', 'ask', ?, 'job-active', 'critic')`,
  ).run(now - 48 * 60_000, "→ @critic: Settings page flow diagram renders directed edges and efficiency trends cleanly");
  // 2b) Cross-goal non-relay: O-n lead receives different message; must NOT trigger relay when O-n lead speaks (entity-scoped!)
  db.prepare(
    "INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'worker of job-team-wait', 'report', ?, 'job-team-wait', NULL)",
  ).run(now - 46 * 60_000, "Install slot released for telemetry dashboard rollout verification pipeline");
  db.prepare(
    `INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'coordinator of ${fixtureId("o", 21)}', 'ask', ?, NULL, 'builder')`,
  ).run(now - 45 * 60_000, "→ @builder: Install slot released for telemetry dashboard rollout verification pipeline");
  // 2c) Duplicate ask written to BOTH feed and task_activity within 1 second -> must be counted ONCE
  db.prepare(
    "INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'worker of job-active', 'ask', '→ @builder: Confirming shared schema path', 'job-active', 'builder')",
  ).run(now - 35 * 60_000);
  db.prepare(
    "INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'worker:thr_w1', 'ask', '→ @builder: Confirming shared schema path')",
  ).run(now - 35 * 60_000 + 500);
  // 2d) Unique task_activity-only ask (no matching feed row) -> MUST be counted
  db.prepare(
    "INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'worker:thr_w1', 'ask', '→ @critic: Pause review confirmation needed')",
  ).run(now - 34 * 60_000);
  // 2e) Self-loop (leads -> leads) -> must NOT skew efficiency KPIs relative to edges
  db.prepare(
    `INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'coordinator of ${fixtureId("o", 21)}', 'ask', '→ ${fixtureId("O", 23)}''s lead: Coordinating plugin install order', NULL, '${fixtureId("o", 23)}')`,
  ).run(now - 33 * 60_000);
  // 3) Automation -> Chief
  db.prepare(
    "INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'automation', 'ask', '→ the Chief: Scheduled check passed', NULL, NULL)",
  ).run(now - 30 * 60_000);
  // 4) Historical 'office' phrasing
  db.prepare(
    `INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, '@critic', 'ask', '→ ${fixtureId("O", 21)}''s office: Plan checked for ${fixtureId("A", 7)} and ${fixtureId("C", 12)}', NULL, 'critic')`,
  ).run(now - 25 * 60_000);

  // Task activity rows in current 24h:
  db.prepare(`INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'coordinator:thr_lead_21', 'created', 'Created for @builder under ${fixtureId("o", 21)}')`).run(now - 90 * 60_000);
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'coordinator:thr_lead_21', 'reply', 'LOCATION CHANGE (user): move visualization to settings page')").run(now - 40 * 60_000);
  // Direct grant/decision reply with overlapping words -> must NOT be tagged as pure relay!
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'coordinator:thr_lead_21', 'reply', 'Granted, with one condition: wait until the settings page flow diagram finishes installing')").run(now - 47 * 60_000);
  // User-facing briefing (`relayed`) -> direct brief to user, NOT pure inter-agent relay!
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-done-cur', ?, 'chief:thr_chief_1', 'relayed', 'Briefing the user on this job')").run(now - 3 * h);
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'system', 'waiting', 'Agent idle, waiting on ci-build-poll')").run(now - 15 * 60_000);
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-active', ?, 'watcher', 'watch', 'State running for ci-build-poll')").run(now - 10 * 60_000);
  // Review verdicts: Approved + Review after Done approved + Review after Done found problems + system error
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-done-cur', ?, 'reviewer:thr_r1', 'review', 'Approved: all checks pass')").run(now - 4.2 * h);
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-done-cur', ?, 'reviewer:thr_r2', 'review', 'Review after Done approved: clean follow-up')").run(now - 4.1 * h);
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-review', ?, 'reviewer:thr_r3', 'review', 'Review after Done found problems: missing edge case')").run(now - 2 * h);
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-review', ?, 'system', 'review', 'Reviewer thread failed to start')").run(now - 1.9 * h);

  // Previous 24h window events (for trend comparison)
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('job-done-prev', ?, 'chief:thr_chief_1', 'created', 'Created for @builder')").run(now - 36 * h);
  db.prepare("INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, 'worker of job-done-prev', 'report', 'All done', 'job-done-prev', NULL)").run(now - 31 * h);

  // Approvals: 1 granted in window, 1 pending now
  db.prepare(
    `INSERT INTO approvals (requester, task_id, action, details, status, decided_by, created_at, decided_at) VALUES ('worker of job-done-cur', 'job-done-cur', 'Publish plugin to local install', 'Verified', 'granted', 'coordinator of ${fixtureId("o", 21)}', ?, ?)`,
  ).run(now - 5 * h, now - 4.8 * h);
  db.prepare(
    `INSERT INTO approvals (requester, task_id, action, details, status, decided_by, created_at, decided_at) VALUES ('worker of job-active', 'job-active', 'Deploy ${fixtureId("A", 9)} update for ${fixtureId("O", 21)}', 'Pending', 'pending', NULL, ?, NULL)`,
  ).run(now - 5 * 60_000);

  // Hidden team turns
  db.prepare("INSERT INTO internal_replies (thread_id, row_id) VALUES ('thr_chief_1', 'row_1'), ('thr_lead_21', 'row_2')").run();

  const res = await host.harness.callRpc("flow_map", { windowHours: 24 });
  // One build per window for a few minutes: board changes and repeat calls reuse it.
  db.prepare("INSERT INTO feed (at, actor, kind, text) VALUES (?, 'user', 'ask', '→ Chief: later')").run(now);
  const again = await host.harness.callRpc("flow_map", { windowHours: 24 });
  assert.equal(again.now, res.now, "a second call within the cache time reuses the first build");
  assert.notEqual((await host.harness.callRpc("flow_map", { windowHours: 168 })).windowHours, 24);

  // Hierarchy checks
  assert.equal(res.hierarchy.goals.length, 2, "both open goals appear; closed goal excluded");
  const effGoal = res.hierarchy.goals.find((g) => g.id === 21);
  const waitGoal = res.hierarchy.goals.find((g) => g.id === 23);
  assert.equal(effGoal?.title, "workflow-metrics");
  assert.equal(waitGoal?.status, "waiting", "goal with only team-waiting job (needs_you + waiting_for) shows Waiting, not Idle");
  assert.equal(waitGoal?.waitingCount, 1);
  assert.equal(res.hierarchy.chief.harnessLabel, "Claude Code · Opus 5.5");
  assert.equal(res.hierarchy.automations.activeCount, 3, "active automations count comes from live BB automations, not retired routines");
  const builderDesk = res.hierarchy.desks.find((d) => d.handle === "builder");
  assert.ok(builderDesk);
  assert.equal(builderDesk.runningJobs.length, 3);
  assert.equal(builderDesk.runningJobs.find((j) => j.id === "job-active")?.harnessLabel, "Devin · Gemini 4 Neon");

  // Efficiency & trends + 1:1 reconciliation between KPIs and directed edges (no self-loop skew)
  const edgeAgentSum = res.edges.reduce((s, e) => s + (e.total - e.autoChurnCount), 0);
  const edgeRelaySum = res.edges.reduce((s, e) => s + e.relayCount, 0);
  const edgeChurnSum = res.edges.reduce((s, e) => s + e.autoChurnCount, 0);
  assert.equal(res.efficiency.agentMessages, edgeAgentSum, "efficiency.agentMessages must reconcile 1:1 with edges");
  assert.equal(res.efficiency.relayMessages, edgeRelaySum, "efficiency.relayMessages must reconcile 1:1 with edges");
  assert.equal(res.efficiency.autoChurnEvents, edgeChurnSum, "efficiency.autoChurnEvents must reconcile 1:1 with edges");

  assert.equal(res.efficiency.finishedJobs, 1);
  assert.equal(res.efficiency.prevFinishedJobs, 1);
  // Exact 3 real relays: chief->leads (verbatim), leads->critic (temporal same-goal), leads->workers (LOCATION CHANGE).
  // Excluded: cross-goal O-n->O-n, "Granted, with one condition...", and chief->user briefing (`relayed`).
  assert.equal(res.efficiency.relayMessages, 3, `expected exact 3 pure relays, got ${res.efficiency.relayMessages}`);
  assert.equal(res.efficiency.autoChurnEvents, 3, "waiting + watch + system review error counted as auto churn");
  assert.equal(res.efficiency.hiddenTeamTurns, 2);
  assert.equal(res.efficiency.hiddenTeamThreads, 2);
  assert.equal(res.efficiency.hopBreakdown.threePlusHops, 1, "job-active routed via Chief -> Lead -> Worker counts as 3 hops");

  // Directed edges: deduplication, goal metadata, chief->user brief (not relay), unique task_activity ask
  const workersToDesks = res.edges.find((e) => e.id === "workers->desks");
  assert.equal(workersToDesks?.total, 1, "duplicate ask in feed + task_activity within 1s must be counted once");
  const workersToCritic = res.edges.find((e) => e.id === "workers->critic");
  assert.equal(workersToCritic?.total, 1, "unique task_activity-only ask must still be counted");
  const userToChief = res.edges.find((e) => e.id === "user->chief");
  assert.equal(userToChief, undefined, "goal metadata alone is not a user message to the Chief");
  const chiefToUser = res.edges.find((e) => e.id === "chief->user");
  assert.equal(chiefToUser?.relayCount, 0, "task_activity kind=relayed user briefing is direct brief, not pure relay");
  const chiefToLeads = res.edges.find((e) => e.id === "chief->leads");
  assert.ok(chiefToLeads && chiefToLeads.relayCount === 1, "Chief -> Goal leads explicit relay edge detected");
  const leadsToDesks = res.edges.find((e) => e.id === "leads->desks");
  assert.equal(leadsToDesks?.relayCount, 0, `cross-goal message (${fixtureId("O", 23)} report vs ${fixtureId("O", 21)} ask) must not match as relay`);
  const leadsToWorkers = res.edges.find((e) => e.id === "leads->workers");
  assert.equal(leadsToWorkers?.relayCount, 1, "LOCATION CHANGE is relay, but 'Granted, with one condition...' is not");
  const boardToWorkers = res.edges.find((e) => e.id === "board->workers");
  assert.ok(boardToWorkers && boardToWorkers.dominantCategory === "auto_churn", "Board -> Workers flagged as automatic notice churn");
  const autoToChief = res.edges.find((e) => e.id === "automations->chief");
  assert.ok(autoToChief && autoToChief.total === 1, "Automation -> Chief captured");

  // Coordination paths & current waits & accurate review verdict counts
  assert.equal(res.coordination.approvalFlow.grantedInWindow, 1);
  assert.equal(res.coordination.approvalFlow.pendingNow, 1);
  assert.equal(res.coordination.jobLifecycle.reviewApprovals, 2, "Approved + Review after Done approved both count as approved");
  assert.equal(res.coordination.jobLifecycle.reviewChangesRequested, 1, "Review after Done found problems counts as changes; system error excluded");
  assert.equal(res.coordination.currentWaits.length, 3, "watcher wait + review wait + team wait captured");
  assert.ok(res.coordination.topRelayChains.length >= 1, "at least one A -> B -> C relay chain detected");

  // Zero internal IDs leak in any user-facing text
  for (const edge of res.edges) {
    for (const ex of edge.examples) {
      assert.doesNotMatch(ex.text, INTERNAL_ID_RE, `edge example leaked ID: ${ex.text}`);
      assert.doesNotMatch(ex.actorLabel, INTERNAL_ID_RE, `actorLabel leaked ID: ${ex.actorLabel}`);
      assert.doesNotMatch(ex.targetLabel, INTERNAL_ID_RE, `targetLabel leaked ID: ${ex.targetLabel}`);
    }
  }
  for (const item of res.coordination.approvalFlow.pendingItems) {
    assert.doesNotMatch(item.action, INTERNAL_ID_RE, `pending approval leaked ID: ${item.action}`);
  }
  for (const job of builderDesk.runningJobs) {
    assert.doesNotMatch(job.title, INTERNAL_ID_RE, `job title leaked ID: ${job.title}`);
  }
});

test("user chats follow current and former team threads, excluding agent messages, reopens and automation asks", async (t) => {
  const host = createFakePluginHost({ pluginId: "bbot" });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const seed = host.bb.storage.database();
  const root = dirname(seed.name);
  const dir = join(root, "plugins", "bbot");
  mkdirSync(dir, { recursive: true });
  const boardPath = join(dir, "data.db");
  await seed.backup(boardPath);
  const db = new Database(boardPath);
  t.after(() => db.close());
  const now = Date.now();
  const day = 86_400_000;
  db.exec(`
    INSERT OR REPLACE INTO strings (key, value) VALUES ('chiefThreadId', 'thr_chief');
    INSERT OR REPLACE INTO specialists (handle, name, mission, instructions, review_mode, max_parallel, enabled, created_at, updated_at, desk_thread_id)
      VALUES ('ops', 'Ops', '', '', 'agent', 2, 1, 0, 0, 'thr_ops'), ('critic', 'Critic', '', '', 'agent', 2, 1, 0, 0, 'thr_critic');
    INSERT INTO goals (id, text, criteria, status, created_at, updated_at, title, plan_task_id)
      VALUES (21, 'Map', '', 'open', 0, 0, 'team map', '${fixtureId("o", 21)}');
    INSERT INTO tasks (id, seq, kind, title, brief, status, priority, review_mode, position, created_at, updated_at, goal_id, thread_id)
      VALUES ('${fixtureId("o", 21)}', 1, 'goal', 'Map', '', 'running', 'normal', 'agent', 1, 0, 0, 21, 'thr_lead');
    INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES ('${fixtureId("o", 21)}', 0, 'coordinator:thr_old', 'status', 'Started');
  `);
  db.exec("INSERT INTO strings (key, value) VALUES ('criticSeenPromptAt:thr_retired', '1')");
  // A fake of BB's API with BB's semantics: prompt history pages newest first; thread lists
  // filter by IDs and archived state and leave deleted threads out.
  const threads = [
    { id: "thr_chief", projectId: "ours", title: "chief", originPluginId: "bbot", archivedAt: null, deletedAt: null },
    { id: "thr_past", projectId: "ours", title: "Chief of Staff", originPluginId: "bbot", archivedAt: now, deletedAt: null },
    { id: "thr_desk", projectId: "ours", title: "@ops", originPluginId: "bbot", archivedAt: now, deletedAt: null },
    { id: "thr_retired", projectId: "ours", title: "Previous goal", originPluginId: "bbot", archivedAt: now, deletedAt: null },
    { id: "thr_unrelated", projectId: "elsewhere", title: "Chief of Staff", originPluginId: "bbot", archivedAt: now, deletedAt: null },
  ];
  const entries = [];
  const prompt = (thread, text, at = now - 1000, scope = "thread") =>
    entries.push({ id: entries.length, threadId: thread, scope, input: [{ type: "text", text, mentions: [] }], createdAt: at, projectId: "ours" });
  const sdk = {
    experimental_promptHistory: {
      list: async ({ cursor, limit } = {}) => {
        const sorted = [...entries].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
        const from = cursor ? Number(cursor) : 0;
        const page = sorted.slice(from, from + Number(limit));
        return { entries: page, nextCursor: from + page.length < sorted.length ? String(from + page.length) : null };
      },
    },
    threads: {
      get: async ({ threadId }) => threads.find(th => th.id === threadId),
      list: async ({ threadIds, archived }) => threads.filter(th => threadIds.includes(th.id) && th.deletedAt == null && (archived === undefined || (th.archivedAt != null) === archived)),
    },
  };
  prompt("thr_chief", "Show the flow", now - day);
  prompt("thr_chief", "After the cutoff", now);
  prompt("thr_chief", "Previous window", now - day - 1);
  prompt("thr_chief", "  [bb message from thread:thr_worker] forwarded");
  prompt("thr_lead", "Reopen this goal");
  prompt("thr_old", "Earlier lead thread");
  prompt("thr_ops", "Your desk is open", now - 2000, "project");
  prompt("thr_ops", "Check the setup");
  prompt("thr_critic", "Review the evidence");
  prompt("thr_ops", "api_key=example");
  prompt("thr_unrelated", "Private thread");
  prompt("thr_past", "Old Chief message", now - 2000);
  prompt("thr_past", "[chief inbox] 1 update");
  prompt("thr_retired", "Earlier goal");
  prompt("thr_desk", "[team update from chief] hello");
  prompt("thr_desk", "Earlier desk chat");
  prompt("thr_old", "[bb automation due:auto_123] Scheduled check");
  const feed = db.prepare("INSERT INTO feed (at, actor, kind, text) VALUES (?, 'user', ?, ?)");
  feed.run(now - 500, "goal", `${fixtureId("O", 21)} reopened automatically by user message`);
  feed.run(now - 500, "ask", `→ ${fixtureId("O", 21)}'s lead: [quota-check] New commits`);
  feed.run(now - 500, "ask", `→ ${fixtureId("O", 21)}'s lead: 9 AM PT: send the morning reminder`);
  feed.run(now - 500, "ask", "→ @ops: (Sent by a bb Automation script, not the user.) Schedule failed");
  feed.run(now - 500, "ask", "→ @ops: Automation 'weekly nightly build check' could not start its task");
  feed.run(now - 500, "ask", "→ @ops: Check [quota-check] please");
  // Without bb.db rows the map shows no user chats; it never opens bb.db itself.
  const noHistory = buildFlowMap(db, { now, windowHours: 24 });
  assert.equal(noHistory.edges.find(e => e.id === "user->chief"), undefined);
  const { prevWindowStart } = flowWindows(24, now);
  // Small pages make the loader follow BB's cursor across pages.
  const pagedSdk = { ...sdk, experimental_promptHistory: { list: (args) => sdk.experimental_promptHistory.list({ ...args, limit: "3" }) } };
  const flowHistory = await loadFlowHistory(pagedSdk, { since: prevWindowStart, until: now, chiefThreadId: "thr_chief" });
  assert.ok(flowHistory && !flowHistory.truncated);
  const map = buildFlowMap(db, { now, windowHours: 24, history: flowHistory });
  const edge = id => map.edges.find(e => e.id === id);
  assert.deepEqual(edge("user->chief").examples.map(e => e.text), ["Old Chief message", "Show the flow"]);
  assert.equal(edge("user->leads").total, 3);
  assert.equal(edge("user->leads").examples.filter(e => e.targetLabel === "team map lead").length, 2);
  assert.equal(edge("user->desks").total, 4);
  assert.ok(edge("user->desks").examples.some(e => e.text.startsWith("Message hidden")));
  assert.equal(edge("user->critic").total, 1);
  assert.equal(edge("automations->leads").kinds.automation, 3);
  assert.equal(edge("automations->desks").total, 2);
  assert.equal(edge("automations->desks").examples[0].actorLabel, "Automation");
  assert.equal(map.efficiency.prevAgentMessages, 1);
  assert.equal(map.efficiency.agentMessages, 15);
});

test("Dashboard sits beside Tasks with How it works first and Messages second, leaving just BB's message setting", () => {
  const app = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  const panels = [...app.matchAll(/app\.slots\.navPanel\(\{([^}]+)\}\)/g)].map((m) => m[1]);
  assert.equal(panels.length, 2);
  assert.match(panels[0], /title: "Tasks"[\s\S]*component: BoardPage/);
  assert.match(panels[1], /title: "Dashboard"[\s\S]*icon: "ChartColumn"[\s\S]*path: "dashboard"[\s\S]*component: DashboardPage/);
  for (const panel of panels) assert.doesNotMatch(panel, /experimental_useBadge/);
  const attention = readFileSync(new URL("../src/ui/attention.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /useAttentionBadge/);
  assert.doesNotMatch(attention, /useAttentionBadge/);
  assert.doesNotMatch(app, /app\.slots\.settingsSection/);
  const page = app.slice(app.indexOf("function DashboardPage("), app.indexOf("function BoardPage("));
  assert.match(page, /<Tabs defaultValue="design"/);
  assert.match(page, /<TabsTrigger value="design">How it works<\/TabsTrigger>\s*<TabsTrigger value="flow">Messages<\/TabsTrigger>/);
  assert.match(page, /<TabsContent value="design"[^>]*>\s*<div[^>]*>\s*<DesignView \/>/);
  assert.match(page, /<TabsContent value="flow"[^>]*>\s*<div[^>]*>\s*<FlowView \/>/);
  // The sidebar already lists leads, desks, harnesses and jobs; the dashboard does not repeat them.
  assert.doesNotMatch(app, /ModelsAndDesks|models-and-desks/);
  const flowView = readFileSync(new URL("../src/ui/flow-view.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(flowView, /Team hierarchy and harnesses|Where work stalls right now/);
});

test("FlowView keeps plain language and flat cards without left-edge bars", () => {
  const flowView = readFileSync(new URL("../src/ui/flow-view.tsx", import.meta.url), "utf8");
  assert.match(flowView, /tooltip="Estimated from who created each job/);

  // Flat-card & plain-language rules
  assert.doesNotMatch(flowView, /\bfont-mono\b/);
  assert.doesNotMatch(flowView, /\b(?:amber|emerald|red|blue|zinc)-\d{2,3}\b/);
  assert.doesNotMatch(flowView, /shadow-\[inset_3px_0_0|inset-y-0 left-0 w-\[3px\]|shadow-\[0_1px_2px_/);
  assert.doesNotMatch(flowView, /\b(?:P[SD]?T|California|Pacific)\b/);
  assert.doesNotMatch(flowView, /\bpp\b/, "use 'percentage points', never 'pp'");
});

function shmLock(path) {
  const py = `
import fcntl, os, struct, sys
fd = os.open(sys.argv[1], os.O_RDWR)
req = struct.pack("hhqqi", fcntl.F_WRLCK, 0, 128, 1, 0)
res = fcntl.fcntl(fd, fcntl.F_GETLK, req)
t, _, _, _, pid = struct.unpack("hhqqi", res)
print(pid if t != fcntl.F_UNLCK else 0)`;
  const r = spawnSync("python3", ["-I", "-c", py, `${path}-shm`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return Number(r.stdout.trim());
}

test("why the plugin never opens bb.db: a second SQLite in BB's process drops BB's locks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flow-locks-"));
  const path = join(dir, "bb.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bbDb = new Database(path);
  bbDb.pragma("journal_mode = WAL");
  bbDb.exec("CREATE TABLE prompt_history_entries (id INTEGER PRIMARY KEY, input TEXT)");
  assert.equal(shmLock(path), process.pid, "an open connection holds its -shm lock");
  bbDb.close();

  // Control, in a throwaway process because it can crash: the old way (node:sqlite opened and
  // closed beside BB's better-sqlite3 in one process) silently drops BB's lock.
  const control = `
const { createRequire } = require("node:module");
const Database = createRequire(process.cwd() + "/")("better-sqlite3");
const { DatabaseSync } = require("node:sqlite");
const bb = new Database(process.argv[1]);
bb.prepare("SELECT count(*) FROM prompt_history_entries").get();
process.stdout.write("before " + process.pid + "\\n");
require("node:child_process").execFileSync("sleep", ["1"]);
const second = new DatabaseSync(process.argv[1], { readOnly: true });
second.prepare("SELECT count(*) FROM prompt_history_entries").get();
second.close();
process.stdout.write("after\\n");
require("node:child_process").execFileSync("sleep", ["2"]);
`;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--no-warnings", "-e", control, path], { cwd: new URL("..", import.meta.url).pathname });
  const seen = [];
  let out = "";
  await new Promise((resolve) => {
    child.stdout.on("data", (c) => {
      out += c;
      if (/before \d+\n/.test(out) && seen.length === 0) seen.push(shmLock(path));
      if (/after\n/.test(out) && seen.length === 1) seen.push(shmLock(path));
    });
    child.on("close", resolve);
  });
  assert.equal(seen[0], Number(/before (\d+)/.exec(out)[1]), "control: lock held before the second SQLite");
  assert.equal(seen[1], 0, "control: an in-process second SQLite dropped BB's lock");
});

test("the plugin never opens bb.db: no second SQLite, no bb.db path, no child reader", () => {
  const root = new URL("..", import.meta.url);
  for (const file of ["server.ts", "src/flow.ts", "src/flow-history.ts", "src/board.ts", "src/team.ts"]) {
    const src = readFileSync(new URL(file, root), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    assert.doesNotMatch(src, /node:sqlite|DatabaseSync/, file);
    assert.doesNotMatch(src, /["'`][^"'`]*bb\.db/, `${file} names bb.db in code`);
  }
  const history = readFileSync(new URL("src/flow-history.ts", root), "utf8");
  assert.doesNotMatch(history, /child_process|spawn\(/);
  assert.match(history, /experimental_promptHistory\.list/);
});

test("flow history follows BB's cursor, stops at the window start and caps the read", async () => {
  let calls = 0;
  const all = Array.from({ length: 2500 }, (_, i) => ({ threadId: "thr_a", scope: i % 2 ? "thread" : "project", input: [{ type: "text", text: `m${i}` }], createdAt: 10_000 - i }));
  const sdk = {
    experimental_promptHistory: {
      list: async ({ cursor, limit }) => {
        calls++;
        const from = cursor ? Number(cursor) : 0;
        const page = all.slice(from, from + Number(limit));
        return { entries: page, nextCursor: from + page.length < all.length ? String(from + page.length) : null };
      },
    },
    threads: { get: async () => ({ projectId: "p" }), list: async () => [] },
  };
  const h = await loadFlowHistory(sdk, { since: 10_000 - 1500, until: 10_000 - 10, chiefThreadId: "thr_chief" });
  assert.equal(calls, 2, "stops paging once a page reaches the window start");
  assert.equal(h.prompts.length, 745, "thread prompts in [since, until) only");
  assert.ok(h.prompts[0].created_at < h.prompts.at(-1).created_at, "oldest first");
  assert.equal(await loadFlowHistory(undefined, { since: 0, until: 1, chiefThreadId: null }), null);
  const failing = { ...sdk, experimental_promptHistory: { list: async () => { throw new Error("down"); } } };
  const errors = [];
  assert.equal(await loadFlowHistory(failing, { since: 0, until: 1, chiefThreadId: null }, (e) => errors.push(e)), null);
  assert.equal(errors.length, 1);
});
