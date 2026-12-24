import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { configureModels, createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");
import { modelLabel, providerLabel } from "../src/ui/model-label.ts";

function makeModelsFixture() {
  return {
    "claude-code": {
      models: [
        {
          id: "claude-opus-5-5",
          model: "claude-opus-5-5",
          displayName: "Opus 5.5",
          description: "",
          isDefault: false,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Low" },
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
        {
          id: "claude-fable-5-2",
          model: "claude-fable-5-2",
          displayName: "Fable 5.2",
          description: "",
          isDefault: false,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
    codex: {
      models: [
        {
          id: "gpt-6.2-astra",
          model: "gpt-6.2-astra",
          displayName: "GPT-6.2-Astra",
          description: "",
          isDefault: false,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
        {
          id: "gpt-6.2-sol",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol",
          description: "",
          isDefault: true,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
    "acp-devin": {
      models: [
        {
          id: "gemini-4-neon-high",
          model: "gemini-4-neon-high",
          displayName: "Gemini 4 Neon",
          description: "",
          isDefault: false,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
    "acp-opencode": {
      models: [
        {
          id: "openrouter/deepseek/deepseek-v4.1-flash-1017",
          model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
          displayName: "DeepSeek V4.1 Flash",
          description: "",
          isDefault: true,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "max",
          supportedReasoningEfforts: [],
        },
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
  };
}

function makeHost() {
  const projectId = "proj_test";
  const modelsByProvider = makeModelsFixture();
  const threads = new Map();
  const execOpts = new Map();
  const spawns = [];
  const updates = [];
  const archives = [];
  const sends = [];
  const host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [] }] },
      providers: {
        list: async () => [
          { id: "claude-code", displayName: "Claude Code", available: true },
          { id: "codex", displayName: "Codex", available: true },
          { id: "acp-devin", displayName: "Devin", available: true },
          { id: "acp-opencode", displayName: "opencode", available: true },
        ],
        models: async ({ providerId }) => modelsByProvider[providerId],
      },
      threadSections: {
        list: async () => [],
        create: async () => ({ id: "sec_team" }),
      },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        defaultExecutionOptions: async ({ threadId }) => execOpts.get(threadId) ?? null,
        spawn: async (args) => {
          spawns.push(args);
          const thread = makeThreadResponse({
            id: `thr_${spawns.length}`,
            providerId: args.providerId,
            status: "idle",
          });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (args) => { sends.push(args); },
        stop: async () => {},
        archive: async ({ threadId }) => { archives.push(threadId); },
        update: async (args) => { updates.push(args); },
      },
    },
  });
  return { host, projectId, threads, execOpts, spawns, updates, archives, sends };
}

test("task details and settings share readable model names and OpenCode routes", () => {
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("openrouter/anthropic/claude-opus-5.5"), "Opus 5.5");
  assert.equal(modelLabel("gpt-6.3-astra"), "GPT-6.3 Astra");
  assert.equal(modelLabel("gemini-4-neon-high"), "Gemini 4 Neon");
  assert.equal(modelLabel("openrouter/deepseek/deepseek-v4.1-flash-0101"), "DeepSeek V4.1 Flash 0101");
  assert.equal(modelLabel("route/another-model"), "another model");
  assert.equal(providerLabel("acp-opencode", "openrouter/anthropic/claude-opus-5.5", []), "OpenCode · OpenRouter");
  assert.equal(providerLabel("codex", null, [{ id: "codex", name: "Codex" }]), "Codex");
});

test("same-provider edit --harness applies at idle and updates board/show", async (t) => {
  let { host, projectId, threads, updates } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  await configureModels(host, projectId);

  const ok = async (...args) => {
    const res = await host.harness.behavior.runCli(args, { projectId });
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const emitIdle = async (id, count = 0) => {
    const thread = { ...threads.get(id), status: "idle", queuedMessageCount: count };
    threads.set(id, thread);
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  };
  const harnessUpdates = () => updates.filter((u) => u.reasoningLevel).map((u) => [u.threadId, u.model, u.reasoningLevel]);

  // 1. Idle job moves immediately on same-provider edit --harness.
  await ok("add", "Idle job", "--name", "idle-job", "--to", "ops", "--harness", "claude-opus-medium", "--harness-reason", "Issue tracker access", "--review", "none", "--start");
  const idleTaskBefore = JSON.parse(await ok("show", "idle-job", "--json")).task;
  const idleThread = idleTaskBefore.threadId;
  assert.equal(idleTaskBefore.workerHarness, "claude-opus-medium");

  const editIdleOut = await ok("edit", "idle-job", "--harness", "claude-opus-high", "--harness-reason", "Issue tracker access");
  assert.match(editIdleOut, /Moved live thread .* in place to claude-opus-high/);
  assert.deepEqual(harnessUpdates(), [[idleThread, "claude-opus-5-5", "high"]]);

  const showIdle = await ok("show", "idle-job");
  assert.match(showIdle, /running on claude-opus-high(?! \(moving)/);
  const statusIdle = await ok("status");
  assert.match(statusIdle, /idle-job.*\[claude-opus-high\]/);
  const boardAfterIdle = await host.harness.callRpc("board", { includeArchived: false });
  const boardIdleTask = boardAfterIdle.tasks.find((x) => x.id === "idle-job");
  assert.equal(boardIdleTask.workerHarness, "claude-opus-high");
  assert.equal(boardIdleTask.pendingHarness, null);

  // 2. Active job waits for idle with empty queue, survives reload, shows pending state on board/show.
  await ok("add", "Busy job", "--name", "busy-job", "--to", "ops", "--harness", "claude-opus-medium", "--harness-reason", "Issue tracker access", "--review", "none", "--start");
  const busyTaskBefore = JSON.parse(await ok("show", "busy-job", "--json")).task;
  const busyThread = busyTaskBefore.threadId;
  // Job asks a question so going idle is a normal wait, not a silent stop.
  const askRes = await withReview(host, ["ask", "@ops", "checking"], { projectId, threadId: busyThread });
  assert.equal(askRes.exitCode, 0, askRes.stderr);
  threads.get(busyThread).status = "active";

  const editBusyOut = await ok("edit", "busy-job", "--harness", "claude-opus-high", "--harness-reason", "Issue tracker access");
  assert.match(editBusyOut, /Queued in-place move .* to claude-opus-high when idle/);
  assert.equal(harnessUpdates().length, 1);

  const showPending = await ok("show", "busy-job");
  assert.match(showPending, /running on claude-opus-medium \(moving to claude-opus-high when idle\)/);
  const statusPending = await ok("status");
  assert.match(statusPending, /busy-job.*\[claude-opus-medium → claude-opus-high when idle\]/);
  const boardPending = (await host.harness.callRpc("board", { includeArchived: false })).tasks.find((x) => x.id === "busy-job");
  assert.equal(boardPending.workerHarness, "claude-opus-medium");
  assert.equal(boardPending.pendingHarness, "claude-opus-high");

  // Reload plugin: pending move persists; queued messages keep it waiting.
  host = await host.harness.lifecycle.reload(plugin);
  await emitIdle(busyThread, 1);
  assert.equal(harnessUpdates().length, 1);

  // Idle with empty queue applies in place once and clears pending state.
  await emitIdle(busyThread, 0);
  await emitIdle(busyThread, 0);
  assert.deepEqual(harnessUpdates().slice(1), [[busyThread, "claude-opus-5-5", "high"]]);

  const showMoved = await ok("show", "busy-job");
  assert.match(showMoved, /running on claude-opus-high(?! \(moving)/);
  const statusMoved = await ok("status");
  assert.match(statusMoved, /busy-job.*\[claude-opus-high\]/);
  const boardMoved = (await host.harness.callRpc("board", { includeArchived: false })).tasks.find((x) => x.id === "busy-job");
  assert.equal(boardMoved.workerHarness, "claude-opus-high");
  assert.equal(boardMoved.pendingHarness, null);
});

test("tier and pool changes move same-provider live jobs at idle and leave cross-provider jobs recorded only", async (t) => {
  const { host, projectId, threads, spawns, updates, archives } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  await configureModels(host, projectId);

  const ok = async (...args) => {
    const res = await host.harness.behavior.runCli(args, { projectId });
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const emitIdle = async (id) => {
    const thread = { ...threads.get(id), status: "idle", queuedMessageCount: 0 };
    threads.set(id, thread);
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  };
  const harnessUpdates = () => updates.filter((u) => u.reasoningLevel).map((u) => [u.threadId, u.model, u.reasoningLevel]);

  // Pin standard pool to claude-opus-medium so the new standard job starts on claude-opus-medium without a job override.
  await ok("harness", "set", "standard", "--pool", "claude-opus-medium");
  await ok("add", "Pool job", "--name", "pool-job", "--to", "ops", "--review", "none", "--start");
  const poolTask = JSON.parse(await ok("show", "pool-job", "--json")).task;
  const poolThread = poolTask.threadId;
  assert.equal(poolTask.workerHarness, "claude-opus-medium");
  threads.get(poolThread).status = "active";

  // Switch standard pool to claude-opus-high: live job queues an in-place move.
  const poolOut = await ok("harness", "set", "standard", "--pool", "claude-opus-high,codex-default");
  assert.match(poolOut, /Queued in-place move when idle: pool-job → claude-opus-high/);
  assert.match(await ok("show", "pool-job"), /running on claude-opus-medium \(moving to claude-opus-high when idle\)/);

  await emitIdle(poolThread);
  assert.deepEqual(harnessUpdates(), [[poolThread, "claude-opus-5-5", "high"]]);
  assert.match(await ok("show", "pool-job"), /running on claude-opus-high(?! \(moving)/);

  // Tier change via edit --level to hard (claude-fable-5-2-high, same provider claude-code) applies in place immediately while idle.
  const levelOut = await ok("edit", "pool-job", "--level", "hard", "--user-said", "user: make it hard");
  assert.match(levelOut, /Moved live thread .* in place to claude-fable-5-2-high/);
  assert.deepEqual(harnessUpdates().slice(1), [[poolThread, "claude-fable-5-2", "high"]]);
  assert.match(await ok("show", "pool-job"), /running on claude-fable-5-2-high/);

  // Tier change via harness set hard (same provider claude-code) moves the live hard job in place.
  const setHardOut = await ok("harness", "set", "hard", "claude-code", "claude-opus-5-5", "high");
  assert.match(setHardOut, /Moved in place: pool-job → claude-opus-high/);
  assert.deepEqual(harnessUpdates().slice(2), [[poolThread, "claude-opus-5-5", "high"]]);
  assert.match(await ok("show", "pool-job"), /running on claude-opus-high/);

  // Cross-provider edit --harness records override only and says so clearly.
  const spawnsBefore = spawns.length;
  const updatesBefore = harnessUpdates().length;
  const crossOut = await ok("edit", "pool-job", "--harness", "codex-gpt-6.2-astra-medium", "--harness-reason", "Issue tracker access");
  assert.match(crossOut, /Override recorded \(codex-gpt-6\.2-astra-medium\)/);
  assert.match(crossOut, /different provider: claude-code → codex/);
  assert.equal(harnessUpdates().length, updatesBefore);
  assert.equal(spawns.length, spawnsBefore);
  assert.equal(archives.length, 0);

  const showCross = await ok("show", "pool-job");
  assert.match(showCross, /override codex-gpt-6\.2-astra-medium · running on claude-opus-high(?! \(moving)/);
  const crossTask = JSON.parse(await ok("show", "pool-job", "--json")).task;
  assert.equal(crossTask.harness, "codex-gpt-6.2-astra-medium");
  assert.equal(crossTask.workerHarness, "claude-opus-high");
  assert.equal(crossTask.pendingHarness, null);

  // Cross-provider tier change on a live light job records only and reports it clearly.
  await ok("add", "Light job", "--name", "light-job", "--to", "ops", "--level", "light", "--review", "none", "--start");
  const setLightCross = await ok("harness", "set", "light", "codex", "gpt-6.2-sol", "medium");
  assert.match(setLightCross, /Recorded only \(different provider, not moved in place\): light-job stays on opencode-default \(acp-opencode → codex\)/);
  assert.equal(harnessUpdates().length, updatesBefore);
});

test("already-updated thread syncs workerHarness from live execution options without redundant update", async (t) => {
  const { host, projectId, threads, execOpts, updates } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  await configureModels(host, projectId);

  const ok = async (...args) => {
    const res = await host.harness.behavior.runCli(args, { projectId });
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };

  await ok("add", "External update job", "--name", "ext-job", "--to", "ops", "--harness", "claude-opus-medium", "--harness-reason", "Issue tracker access", "--review", "none", "--start");
  const task = JSON.parse(await ok("show", "ext-job", "--json")).task;
  threads.get(task.threadId).status = "active";
  execOpts.set(task.threadId, { model: "claude-opus-5-5", reasoningLevel: "high", permissionMode: "auto", serviceTier: "default", source: "client/turn/start" });

  await ok("edit", "ext-job", "--harness", "claude-opus-high", "--harness-reason", "Issue tracker access");
  assert.equal(updates.filter((u) => u.reasoningLevel).length, 0);
  const after = JSON.parse(await ok("show", "ext-job", "--json")).task;
  assert.equal(after.workerHarness, "claude-opus-high");
  assert.equal(after.pendingHarness, null);
});

for (const [level, override, unavailable] of [
  ["standard", "claude-opus-high"],
  ["light", "claude"],
  ["standard", null],
  ["standard", "claude-opus-high", true],
]) {
  const expected = unavailable ? "keeps the original worker if the override is unavailable"
    : `starts a fresh worker with ${override ?? "a different pool profile"}`;
  test(`second review of a ${level} job ${expected}`, async (t) => {
    const { host, projectId, spawns } = makeHost();
    t.after(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    await configureModels(host, projectId);
    const cli = async (threadId, ...args) => {
      const result = await host.harness.behavior.runCli(args, { projectId, threadId });
      assert.equal(result.exitCode, 0, result.stderr);
    };
    const job = () => host.bb.storage.database().prepare("SELECT * FROM tasks WHERE id = 'policy-lookup'").get();
    await cli(undefined, "add", "Policy lookup", "--name", "policy-lookup", "--to", "ops",
      "--level", level, ...(override ? ["--harness", override] : []),
      ...(override && level === "standard" ? ["--harness-reason", "Policy search connector"] : []), "--start");
    const original = job();
    for (let round = 1; round <= 2; round++) {
      await cli(original.thread_id, "done", "--for-user", "Checked policy.", "--summary", "Checked sources.");
      if (round === 2 && unavailable) {
        host.bb.storage.database().prepare("UPDATE harnesses SET provider_id = 'offline' WHERE name = ?").run(original.harness);
      }
      await cli(job().reviewer_thread_id, "review", "--changes", "Check the cited policy.");
    }
    const fresh = job();
    assert.equal(fresh.harness_reason, override && level === "standard" ? "Policy search connector" : null);
    if (unavailable) {
      assert.equal(fresh.thread_id, original.thread_id);
      assert.equal(fresh.harness, original.harness);
      assert.equal(fresh.step_ups, 0);
      assert.equal(spawns.filter((s) => s.pluginMetadata?.role === "worker").length, 1);
      return;
    }
    assert.notEqual(fresh.thread_id, original.thread_id);
    assert.equal(fresh.worker_level, "standard");
    assert.equal(fresh.step_ups, 1);
    assert.equal(fresh.harness, original.harness);
    if (override) {
      assert.equal(fresh.worker_harness, original.harness);
      const workers = spawns.filter((s) => s.pluginMetadata?.role === "worker");
      assert.deepEqual(workers.map((s) => s.providerId), ["claude-code", "claude-code"]);
      assert.equal(workers[1].reasoningLevel, workers[0].reasoningLevel);
    } else {
      assert.notEqual(fresh.worker_harness, original.worker_harness);
    }
  });
}

test("two silent stops keep the override and allow only one standard restart", async (t) => {
  const { host, projectId, threads, spawns } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  await configureModels(host, projectId);
  const added = await host.harness.behavior.runCli(["add", "Source check", "--name", "source-check",
    "--to", "ops", "--harness", "claude-opus-high", "--harness-reason", "Issue tracker access", "--start"], { projectId });
  assert.equal(added.exitCode, 0, added.stderr);
  const job = () => host.bb.storage.database().prepare("SELECT * FROM tasks WHERE id = 'source-check'").get();
  const original = job();
  for (let i = 0; i < 4; i++) {
    for (const status of ["active", "idle"]) {
      const thread = threads.get(job().thread_id);
      thread.status = status;
      const { errors } = await host.harness.behavior.emitThreadEvent(`thread.${status}`, { thread, lastAssistantText: "Waiting." });
      assert.deepEqual(errors, []);
    }
  }
  assert.notEqual(job().thread_id, original.thread_id);
  assert.equal(job().step_ups, 1);
  assert.equal(job().harness, "claude-opus-high");
  assert.equal(job().worker_harness, "claude-opus-high");
  assert.equal(spawns.filter((s) => s.pluginMetadata?.role === "worker").length, 2);
});
