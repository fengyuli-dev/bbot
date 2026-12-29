import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { configureModels, createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");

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
            { reasoningEffort: "max", description: "Max" },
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
            { reasoningEffort: "low", description: "Low" },
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
            { reasoningEffort: "xhigh", description: "Extra high" },
          ],
        },
        {
          id: "claude-sonnet-5-5",
          model: "claude-sonnet-5-5",
          displayName: "Sonnet 5.5",
          description: "",
          isDefault: true,
          reasoningDiscovery: "known",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Low" },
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
            { reasoningEffort: "low", description: "Low" },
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
            { reasoningEffort: "low", description: "Low" },
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
            { reasoningEffort: "xhigh", description: "Extra high" },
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
            { reasoningEffort: "low", description: "Low" },
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
            { reasoningEffort: "xhigh", description: "Extra high" },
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
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [],
        },
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
  };
}

function makeHost(modelsByProvider = makeModelsFixture()) {
  const projectId = "proj_test";
  const threads = new Map();
  const spawns = [];
  const updates = [];
  const archives = [];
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
        models: async ({ providerId }) => {
          const entry = modelsByProvider[providerId];
          if (!entry) {
            return {
              models: [],
              selectedOnlyModels: [],
              modelLoadError: { code: "provider_unavailable", detail: `No provider ${providerId}`, providerId },
            };
          }
          return entry;
        },
      },
      threadSections: {
        list: async () => [],
        create: async () => ({ id: "sec_team" }),
      },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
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
        send: async () => {},
        stop: async () => {},
        archive: async ({ threadId }) => { archives.push(threadId); },
        update: async (args) => { updates.push(args); },
      },
    },
  });
  return { host, projectId, threads, spawns, updates, archives };
}

test("four-tier harness set, standard pool management, and rollback preservation", async (t) => {
  const { host, projectId } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);

  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId });
  const ok = async (args, threadId) => {
    const res = await run(args, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res;
  };

  await configureModels(host, projectId);
  const initialList = await ok(["harness", "list"]);
  assert.match(initialList.stdout, /user-facing \(Chief\)\s+claude-opus-high/);
  assert.match(initialList.stdout, /user-facing \(leads\)\s+claude-opus-medium/);
  assert.match(initialList.stdout, /user-facing \(desks\)\s+claude-opus-medium/);
  assert.match(initialList.stdout, /hard \(user-explicit\)\s+claude-fable-5-2-high/);
  assert.match(initialList.stdout, /standard \(random\)\s+codex-gpt-6\.2-astra-medium, claude-opus-medium/);
  assert.match(initialList.stdout, /light\s+opencode-default/);

  // 1. Reusing existing profile on hard prints unchanged before/after.
  const reuseHard = await ok(["harness", "set", "hard", "claude-code", "claude-fable-5-2", "high"]);
  assert.match(reuseHard.stdout, /^hard: claude-fable-5-2-high .* → claude-fable-5-2-high .* \(reused profile claude-fable-5-2-high, unchanged\)$/);

  // 2. Old alias `easy` maps to `light`, creates new profile, leaves old profile for rollback.
  const setEasy = await ok(["harness", "set", "easy", "codex", "gpt-6.2-sol", "medium"]);
  assert.match(setEasy.stdout, /^light: opencode-default .* → codex-gpt-6\.2-sol-medium .* \(created profile codex-gpt-6\.2-sol-medium\)$/);
  const afterEasy = await ok(["harness", "list"]);
  assert.match(afterEasy.stdout, /light\s+codex-gpt-6\.2-sol-medium/);
  assert.match(afterEasy.stdout, /opencode-default\s+acp-opencode/);

  // 3. Standard pool: --add, --remove (by profile and by provider/model/reasoning), --pool.
  const added = await ok(["harness", "set", "standard", "--add", "claude-code", "claude-sonnet-5-5", "medium"]);
  assert.match(added.stdout, /created profile claude-sonnet-5-5-medium, added to pool/);
  assert.match(added.stdout, /pool\[codex-gpt-6\.2-astra-medium, claude-opus-medium, claude-sonnet-5-5-medium\]/);

  const removed = await ok(["harness", "set", "standard", "--remove", "claude-sonnet-5-5-medium"]);
  assert.match(removed.stdout, /removed claude-sonnet-5-5-medium \(profile kept for rollback\)/);

  const setPool = await ok(["harness", "set", "standard", "--pool", "claude-opus-medium,codex-gpt-6.2-astra-medium"]);
  assert.match(setPool.stdout, /→ pool\[claude-opus-medium, codex-gpt-6\.2-astra-medium\] \(set pool\)/);

  // Removing down to 1 works; removing the last one fails.
  await ok(["harness", "set", "standard", "--remove", "codex", "gpt-6.2-astra", "medium"]);
  const failEmpty = await run(["harness", "set", "standard", "--remove", "claude-opus-medium"]);
  assert.notEqual(failEmpty.exitCode, 0);
  assert.match(failEmpty.stderr, /Cannot remove the last profile/);

  // 4. user-facing, chief, leads, desks, @member targets.
  const uf = await ok(["harness", "set", "user-facing", "claude-code", "claude-sonnet-5-5", "medium"]);
  assert.match(uf.stdout.split("\n")[0], /^user-facing: claude-opus-medium .* → claude-sonnet-5-5-medium .* \(reused profile claude-sonnet-5-5-medium\)$/);

  // Chief stays on claude-opus-high independently.
  const listJson = JSON.parse((await ok(["harness", "list", "--json"])).stdout);
  assert.equal(listJson.tiers["user-facing"].chief, "claude-opus-high");
  assert.equal(listJson.tiers["user-facing"].leads, "claude-sonnet-5-5-medium");
  assert.equal(listJson.tiers["user-facing"].desks, "claude-sonnet-5-5-medium");
});

test("hard tier requires --user-said for agent callers, desks use user-facing, and --harness accepts provider override", async (t) => {
  const { host, projectId, spawns } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);

  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId });
  const ok = async (args, threadId) => {
    const res = await run(args, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res;
  };

  await configureModels(host, projectId);
  // Desks open on user-facing (claude-opus-medium).
  const { threadId: opsDesk } = await host.harness.callRpc("desk_open", { handle: "ops" });
  const deskSpawn = spawns.find((s) => s.pluginMetadata?.role === "agent" && s.pluginMetadata?.handle === "ops");
  assert.equal(deskSpawn.providerId, "claude-code");
  assert.equal(deskSpawn.model, "claude-opus-5-5");
  assert.equal(deskSpawn.reasoningLevel, "medium");

  // Agent caller (desk) cannot start a hard job without --user-said.
  const blockedHard = await run([
    "add", "Hard task", "--name", "hard-no-quote", "--level", "hard",
    "--for-user", "Run a hard task.", "--start",
  ], opsDesk);
  assert.notEqual(blockedHard.exitCode, 0);
  assert.match(blockedHard.stderr, /requires the user's explicit instruction/);

  // With --user-said, hard job succeeds, uses claude-fable-5-2 high, and records quote in `show`.
  await ok([
    "add", "Hard task", "--name", "hard-with-quote", "--level", "hard",
    "--user-said", "user: select hard for this test",
    "--for-user", "Run a hard task.", "--start",
  ], opsDesk);
  const hardWorker = spawns.find((s) => s.pluginMetadata?.taskId === "hard-with-quote" && s.pluginMetadata?.role === "worker");
  assert.equal(hardWorker.providerId, "claude-code");
  assert.equal(hardWorker.model, "claude-fable-5-2");
  assert.equal(hardWorker.reasoningLevel, "high");

  // Editing an authorized job reuses its recorded quote. Another job needs its own.
  await ok(["edit", "hard-with-quote", "--level", "hard"], opsDesk);
  await ok(["add", "Check tools", "--name", "tier-edit", "--for-user", "Check the tools."], opsDesk);
  const editWithoutQuote = await run(["edit", "tier-edit", "--level", "hard"], opsDesk);
  assert.match(editWithoutQuote.stderr, /requires the user's explicit instruction/);

  const showHard = await ok(["show", "hard-with-quote"]);
  assert.match(showHard.stdout, /running on claude-fable-5-2-high/);
  assert.match(showHard.stdout, /Hard tier authorized by user: "user: select hard for this test"/);

  // General --harness override accepts a provider id (e.g. codex or claude-code) and picks from standard pool.
  await ok([
    "add", "Needs codex", "--name", "codex-job", "--to", "ops",
    "--harness", "codex", "--harness-reason", "Repository connector", "--review", "none", "--start",
  ]);
  const codexWorker = spawns.find((s) => s.pluginMetadata?.taskId === "codex-job" && s.pluginMetadata?.role === "worker");
  assert.equal(codexWorker.providerId, "codex");
  assert.equal(codexWorker.model, "gpt-6.2-astra");

  const statusText = (await ok(["status"])).stdout;
  assert.match(statusText, /codex-job.*\[codex-gpt-6\.2-astra-medium\]/);
});

test("escalation: light moves to standard; standard re-draws a different profile and never escalates to hard", async (t) => {
  const { host, projectId, threads, spawns } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);

  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId });
  const ok = async (args, threadId) => {
    const res = await run(args, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res;
  };

  // Start a light job and fail its worker -> moves up to standard.
  await ok(["add", "Light job", "--name", "light-esc", "--to", "ops", "--level", "light", "--review", "none", "--start"]);
  const firstLight = spawns.find((s) => s.pluginMetadata?.taskId === "light-esc");
  assert.equal(firstLight.providerId, "acp-opencode");
  const lightThreadId = `thr_${spawns.indexOf(firstLight) + 1}`;
  await host.harness.behavior.emitThreadEvent("thread.failed", { thread: threads.get(lightThreadId), error: "boom" });

  const afterFail = JSON.parse((await ok(["show", "light-esc", "--json"])).stdout).task;
  assert.equal(afterFail.level, "standard");
  const firstStdProfile = afterFail.workerHarness;
  assert.ok(["claude-default", "codex-default"].includes(firstStdProfile));

  // Two silent stops at standard -> re-draws a DIFFERENT standard profile, stays at standard.
  const stdThreadId = afterFail.threadId;
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(stdThreadId), lastAssistantText: "still thinking" });
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(stdThreadId), lastAssistantText: "still thinking" });

  const afterRedraw = JSON.parse((await ok(["show", "light-esc", "--json"])).stdout).task;
  assert.equal(afterRedraw.level, "standard");
  assert.notEqual(afterRedraw.workerHarness, firstStdProfile, "re-draw picks a different standard profile");

  // Further silent stops at standard never escalate to hard; job parks in needs_you at standard.
  const redrawThreadId = afterRedraw.threadId;
  for (let i = 0; i < 3; i++) {
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(redrawThreadId), lastAssistantText: "stuck" });
  }
  const parked = JSON.parse((await ok(["show", "light-esc", "--json"])).stdout).task;
  assert.equal(parked.level, "standard");
  assert.equal(parked.status, "needs_you");
});

test("validation failures and permission checks leave profiles unchanged", async (t) => {
  const { host, projectId } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);

  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId });
  const beforeProfiles = JSON.parse((await run(["harness", "list", "--json"])).stdout).harnesses.map((h) => h.name);

  for (const [args, pattern] of [
    [["harness", "set", "light", "nonexistent", "gpt-6.2-sol", "medium"], /Unknown or unavailable provider/],
    [["harness", "set", "light", "codex", "no-such-model", "medium"], /Unknown model "no-such-model"/],
    [["harness", "set", "light", "codex", "gpt-6.2-sol", "ultracode"], /Unsupported reasoning "ultracode"/],
    [["harness", "set", "reviewer", "codex", "gpt-6.2-sol", "medium"], /Reviews use their job's tier/],
    [["harness", "set", "@nobody", "codex", "gpt-6.2-sol", "medium"], /No specialist/],
    [["harness", "set", "hard", "--add", "codex", "gpt-6.2-sol", "medium"], /apply only to the standard tier/],
  ]) {
    const res = await run(args);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, pattern);
  }

  // Desk caller cannot switch harnesses.
  const { threadId: opsDesk } = await host.harness.callRpc("desk_open", { handle: "ops" });
  const denied = await run(["harness", "set", "light", "codex", "gpt-6.2-sol", "low"], opsDesk);
  assert.notEqual(denied.exitCode, 0);

  const afterProfiles = JSON.parse((await run(["harness", "list", "--json"])).stdout).harnesses.map((h) => h.name);
  assert.deepEqual(afterProfiles, beforeProfiles);
});

test("live leads follow inherited and explicit harness changes only when idle with an empty queue", async (t) => {
  let { host, projectId, threads, spawns, updates, archives } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const ok = async (...args) => {
    const res = await host.harness.behavior.runCli(args, { projectId });
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  await configureModels(host, projectId);
  const lead = async (title) => (await ok("goal", "add", title, "--title", title)).match(/@thread:(thr_\w+)/)[1];
  const idle = await lead("Idle goal");
  const busy = await lead("Busy goal");
  const queued = await lead("Queued goal");
  const emitIdle = async (id, count = 0) => {
    const thread = { ...threads.get(id), status: "idle", queuedMessageCount: count };
    threads.set(id, thread);
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  };
  threads.get(busy).status = "active";
  threads.get(queued).queuedMessageCount = 1;
  const set = (role, effort) => ok("harness", "set", role, "claude-code", "claude-opus-5-5", effort);
  const moves = () => updates.filter((u) => u.reasoningLevel).map((u) => [u.threadId, u.model, u.reasoningLevel]);
  await set("user-facing", "high");
  assert.match((await ok("team", "show", "ops")).split("\n")[0], /harness claude-opus-high/);
  assert.match(await ok("team"), /harness claude-opus-high/);
  assert.deepEqual(moves(), [[idle, "claude-opus-5-5", "high"]]);
  host = await host.harness.lifecycle.reload(plugin);
  await emitIdle(queued, 1);
  assert.equal(moves().length, 1);
  await emitIdle(busy);
  await emitIdle(busy);
  assert.deepEqual(moves().slice(1), [[busy, "claude-opus-5-5", "high"]]);

  // Explicit leads override the shared setting, including for a delayed move.
  await set("leads", "low");
  await set("user-facing", "medium");
  await set("leads", "low");
  await emitIdle(queued);
  assert.deepEqual(moves().slice(2).sort(), [idle, busy, queued].sort().map((id) => [id, "claude-opus-5-5", "low"]));
  assert.match((await ok("team", "show", "ops")).split("\n")[0], /harness claude-opus-medium/);
  assert.equal(archives.length, 0);
  assert.equal(spawns.length, 3);

  // Changing providers requires a handoff. Only the replaced lead is retired.
  threads.get(busy).status = "starting";
  threads.get(queued).queuedMessageCount = 1;
  threads.get(idle).title = "My own title";
  await ok("harness", "set", "leads", "codex", "gpt-6.2-astra", "high");
  assert.deepEqual(archives, [idle]);
  assert.equal(spawns[3].title, "My own title");
  assert.equal(spawns.length, 4);
  assert.equal(spawns[3].providerId, "codex");
  assert.equal(spawns[3].reasoningLevel, "high");
  assert.deepEqual(spawns[3].pluginMetadata, spawns[0].pluginMetadata);
  assert.ok(spawns[3].input[0].text.includes(idle));
  assert.match(await ok("goal", "lead", fixtureId("O", 1)), /thr_4/);
});

test("the tier view follows CLI assignments and shows only explicit member overrides", async (t) => {
  const { host, projectId } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const read = () => host.harness.behavior.callRpc("harness_list", null);
  const cli = async (...args) => {
    const result = await host.harness.behavior.runCli(["harness", ...args], { projectId });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const before = JSON.parse(await cli("list", "--json"));
  const initial = await read();
  assert.deepEqual(initial.pool, before.tiers.standard);
  assert.equal(initial.hard, before.tiers.hard);
  assert.equal(initial.light, before.tiers.light);
  assert.deepEqual(initial.harnesses, before.harnesses);
  assert.deepEqual(initial.members, []);
  assert.deepEqual(JSON.parse(await cli("list", "--json")), before);

  for (const target of ["chief", "leads", "desks", "@ops"]) {
    await cli("set", target, "claude-code", "claude-sonnet-5-5", "high");
  }
  const name = "claude-sonnet-5-5-high";
  const updated = await read();
  for (const role of ["chief", "leads", "desks"]) assert.equal(updated.roles[role], name);
  assert.deepEqual(updated.members, [{ handle: "ops", harness: name }]);
  await cli("use", "default", "--for", "@ops");
  assert.deepEqual((await read()).members, []);
});

test("tier settings expose no write or model discovery methods", async (t) => {
  const { host } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  for (const method of ["harness_change", "harness_assign", "harness_save", "harness_delete", "harness_models"]) {
    await assert.rejects(host.harness.behavior.callRpc(method, null), /has no rpc method/);
  }
});

test("CLI guards still protect tiers, member overrides, pool entries and pinned jobs", async (t) => {
  const { host, projectId } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const run = (...args) => host.harness.behavior.runCli(args, { projectId });
  const blocked = async (reason, ...args) => {
    const result = await run("harness", ...args);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, reason);
  };
  for (const target of ["user-facing", "hard", "light", "standard", "default"]) {
    await blocked(/Cannot clear/, "use", "default", "--for", target);
  }
  await blocked(/tier hard/, "rm", "claude-default");
  await blocked(/tier standard/, "rm", "codex-default");
  await blocked(/user-facing/, "rm", "claude-default");
  await blocked(/Unsupported reasoning/, "set", "light", "claude-code", "claude-sonnet-5-5", "max");
  const name = "claude-sonnet-5-5-high";
  assert.equal((await run("harness", "set", "@ops", "claude-code", "claude-sonnet-5-5", "high")).exitCode, 0);
  await blocked(/@ops/, "rm", name);
  assert.equal((await run("harness", "use", "default", "--for", "@ops")).exitCode, 0);
  const job = await run("add", "Pinned job", "--name", "pinned-job", "--to", "ops", "--harness", name, "--harness-reason", "Issue tracker access");
  assert.equal(job.exitCode, 0, job.stderr);
  await blocked(/job Pinned job/, "rm", name);
});

test("standard job pins require their own capability reason on add and edit, and clear together", async (t) => {
  const { host, projectId, spawns } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const { threadId } = await host.harness.callRpc("desk_open", { handle: "ops" });
  const run = (...args) => host.harness.behavior.runCli(args, { projectId, threadId });
  const ok = async (...args) => {
    const result = await run(...args);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const refuse = async (...args) => {
    const result = await run(...args);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /--harness-reason.*capability/);
  };
  const add = ["add", "Tool check", "--name", "tool-check", "--for-user", "Check the required tools.", "--harness", "claude"];
  await refuse(...add, "--start");
  for (const reason of ["  ", "n/a", "preference", "I prefer Claude", "claude", "..."]) {
    await refuse(...add, "--level", "normal", "--harness-reason", reason);
  }
  assert.equal(spawns.filter(s => s.pluginMetadata?.role === "worker").length, 0);
  await ok(...add, "--harness-reason", "  Document search connector  ");
  const show = async () => JSON.parse(await ok("show", "tool-check", "--json")).task;
  assert.equal((await show()).harnessReason, "Document search connector");
  assert.match(await ok("show", "tool-check"), /Harness reason: Document search connector/);
  await refuse("edit", "tool-check", "--harness", "codex");
  await refuse("edit", "tool-check", "--harness", "claude");
  await ok("edit", "tool-check", "--brief", "Keep the pin.");
  assert.equal((await show()).harnessReason, "Document search connector");
  await ok("edit", "tool-check", "--harness", "codex", "--harness-reason", "Repository connector");
  const card = (await host.harness.callRpc("board", { includeArchived: false, compact: true })).tasks.find(t => t.id === "tool-check");
  assert.equal(card.harnessReason, "Repository connector");
  assert.match(card.harness, /^codex-/);
  const routing = async () => JSON.parse(await ok("harness", "list", "--json")).standardToday;
  assert.deepEqual(await routing(), { pool: 0, pinned: 1, member: 0 });
  await ok("edit", "tool-check", "--harness", "");
  assert.deepEqual(await routing(), { pool: 1, pinned: 0, member: 0 });
  assert.equal((await show()).harness, null);
  assert.equal((await show()).harnessReason, null);
  assert.doesNotMatch(await ok("show", "tool-check"), /Harness reason:/);
});

test("RPC checks the resulting tier, including manual transitions from exempt tiers", async (t) => {
  const { host } = makeHost();
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const create = (options) => host.harness.behavior.callRpc("task_create", {
    kind: "task", title: "Check tools", brief: "", status: "backlog", labels: [], parentId: null,
    assignee: null, dependsOn: [], reviewMode: "agent", providerId: null, model: null, start: false,
    harness: "claude-default", ...options,
  });
  const update = (id, options) => host.harness.behavior.callRpc("task_update", { id, ...options });
  await assert.rejects(create({}), /--harness-reason/);
  await assert.rejects(create({ level: "standard", harnessReason: " " }), /--harness-reason/);
  const job = await create({ harnessReason: "Image generation" });
  await assert.rejects(update(job.id, { harness: "codex" }), /--harness-reason/);
  await assert.rejects(update(job.id, { harnessReason: null }), /--harness-reason/);
  assert.equal((await update(job.id, { harness: null })).harnessReason, null);
  for (const level of ["light", "hard"]) {
    const exempt = await create({ level });
    assert.equal(exempt.harnessReason, null);
    await assert.rejects(update(exempt.id, { level: "standard" }), /--harness-reason/);
    const changed = await update(exempt.id, { level: "standard", harnessReason: "Browser control" });
    assert.equal(changed.harnessReason, "Browser control");
    assert.equal(changed.level, "standard");
  }
});
