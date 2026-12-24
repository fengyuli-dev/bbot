import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

process.env.BB_TEAM_HEALTH_PROBES = "on";
process.env.BB_TEAM_HEALTH_POLL_MS = "5";
process.env.BB_TEAM_HEALTH_TIMEOUT_MS = "1000";
process.env.BB_TEAM_SETUP_VERSIONS = '{"bb":"test","providers":{}}';

const providers = ["claude-code", "codex", "acp-opencode"];
const profiles = ["claude-default", "codex-default", "opencode-default"];

for (const signedIn of [1, 2, 4, 3, 5, 6, 7]) {
  const working = providers.filter((_, i) => signedIn & (1 << i));
  test(`fresh install signed in to ${working.join(" and ")}`, async (t) => {
    const threads = new Map();
    const launches = [];
    const projectId = "proj_test";
    const host = createFakePluginHost({
      pluginId: "bbot",
      agentSkillIds: ["agent-team-commands"],
      sdk: {
        projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [] }] },
        // All three CLIs are installed. Only the signed-in ones can finish a turn.
        providers: { list: async () => providers.map((id) => ({ id, displayName: id, available: true })) },
        threads: {
          spawn: async (args) => {
            const id = `thr_${launches.length + 1}`;
            const status = working.includes(args.providerId) ? "idle" : "error";
            const thread = makeThreadResponse({ id, status, providerId: args.providerId });
            threads.set(id, thread);
            launches.push({ ...args, id });
            return thread;
          },
          get: async ({ threadId }) => threads.get(threadId),
          output: async ({ threadId }) => ({ output: launches.find((s) => s.id === threadId).prompt.split(" ").at(-1) }),
          delete: async ({ threadId }) => threads.delete(threadId),
          send: async () => {},
          stop: async () => {},
          update: async () => {},
        },
      },
    });
    t.after(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    const cli = async (...args) => {
      const result = await host.harness.behavior.runCli(args, { projectId });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout;
    };
    const role = (name, job) => launches.find((s) =>
      s.pluginMetadata.role === name && (!job || s.pluginMetadata.taskId === job));
    await Promise.all([cli("chief"), cli("desk", "ops")]);
    await cli("goal", "add", "Check the guide", "--title", "check-guide");
    for (const name of ["chief", "agent", "coordinator"]) assert.equal(role(name)?.providerId, working[0], name);

    const standard = working.length > 1 ? working.filter((id) => id !== "acp-opencode") : working;
    const list = JSON.parse(await cli("harness", "list", "--json"));
    assert.deepEqual(list.harnesses.map((h) => h.name), profiles);
    assert.deepEqual(list.tiers.standard, standard.map((id) => profiles[providers.indexOf(id)]));
    for (const [tier, allowed] of [
      ["light", [working.includes("acp-opencode") ? "acp-opencode" : working[0]]],
      ["standard", standard],
      ["hard", [working[0]]],
    ]) {
      const job = `check-${tier}`;
      await cli("add", job, "--name", job, "--level", tier, "--to", "ops", "--review", "before", "--start");
      await cli("done", job, "--summary", "Checked.", "--for-user", "Checked the guide.");
      for (const name of ["worker", "reviewer"]) {
        assert.ok(allowed.includes(role(name, job)?.providerId), `${tier} ${name}`);
      }
      await cli("review", job, "--approve", "--notes", "Verified.");
    }
    assert.equal(launches.filter((s) => s.pluginMetadata.role === "probe").length, 3);
    for (const s of launches) {
      assert.equal(s.model, undefined);
      assert.equal(s.reasoningLevel, undefined);
      assert.equal(s.permissionMode, "full");
      if (s.pluginMetadata.role === "probe") assert.ok(!threads.has(s.id));
      else assert.ok(working.includes(s.providerId));
    }
  });
}

test("an explicit model and pool survive discovery and reload", async (t) => {
  const projectId = "proj_test";
  let host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [] }] },
      providers: { list: async () => [{ id: "codex", available: true }] },
      threads: {
        spawn: async () => makeThreadResponse({ id: "thr_probe", status: "error" }),
        get: async () => makeThreadResponse({ id: "thr_probe", status: "error" }),
        stop: async () => {},
        delete: async () => {},
      },
    },
  });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const cli = async (...args) => {
    const r = await host.harness.behavior.runCli(["harness", ...args], { projectId });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const failed = await host.harness.behavior.runCli(["chief"], { projectId });
  assert.notEqual(failed.exitCode, 0);
  assert.match(failed.stderr, /No provider passed/);
  await cli("add", "my-model", "--provider", "codex", "--model", "my-choice", "--reasoning", "high");
  await cli("use", "my-model", "--for", "hard");
  await cli("set", "standard", "--pool", "my-model");
  await cli("use", "codex-default", "--for", "default");
  const before = JSON.parse(await cli("list", "--json"));
  assert.equal(before.tiers.hard, "my-model");
  assert.deepEqual(before.tiers.standard, ["my-model"]);
  assert.equal(before.harnesses.find((h) => h.name === "my-model").model, "my-choice");
  host = await host.harness.lifecycle.reload(plugin);
  const after = JSON.parse(await cli("list", "--json"));
  assert.deepEqual(after.harnesses, before.harnesses);
  assert.deepEqual(after.tiers, before.tiers);
});

for (const scenario of ["later sign-in", "temporary failure", "manual retry"]) {
  test(`${scenario} restores only automatic settings and checks only skipped providers`, async (t) => {
    const projectId = "proj_test";
    const checks = [];
    let ready = false;
    let host = createFakePluginHost({
      pluginId: "bbot",
      agentSkillIds: ["agent-team-commands"],
      sdk: {
        projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [] }] },
        providers: { list: async () => providers.slice(0, 2).map((id) => ({ id, available: true })) },
        threads: {
          spawn: async (args) => {
            checks.push(args.providerId);
            if (!ready && args.providerId === "claude-code") {
              throw new Error(scenario === "temporary failure" ? "service temporarily unavailable" : "not logged in");
            }
            const thread = makeThreadResponse({ id: `thr_${checks.length}`, status: "idle" });
            setTimeout(() => host.harness.behavior.emitThreadEvent("thread.idle", {
              thread, lastAssistantText: args.prompt.split(" ").at(-1),
            }), 1);
            return thread;
          },
          stop: async () => {},
          delete: async () => {},
        },
      },
    });
    t.after(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    const cli = async (...args) => {
      const result = await host.harness.behavior.runCli(["harness", ...args], { projectId });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout;
    };
    const initial = await cli("list");
    assert.match(initial, /Skipped acp-opencode: unavailable in BB/);
    assert.match(initial, scenario === "temporary failure" ? /temporarily unavailable/ : /check sign-in/);
    assert.match(initial, /bb bbot --as-user harness check claude-default/);
    assert.deepEqual(checks.sort(), ["claude-code", "codex"]);
    // Pin the same value BBot chose. It must no longer count as automatic.
    await cli("use", "codex-default", "--for", "chief");
    await cli("add", "pinned", "--provider", "codex", "--model", "my-choice");
    await cli("use", "pinned", "--for", "hard");
    if (scenario === "temporary failure") await cli("set", "standard", "--pool", "codex-default");
    ready = true;
    checks.length = 0;
    if (scenario === "manual retry") await cli("check", "claude-default");
    else host = await host.harness.lifecycle.reload(plugin);
    const { tiers, skipped } = JSON.parse(await cli("list", "--json"));
    assert.deepEqual(checks, ["claude-code"]);
    assert.deepEqual(skipped.map((s) => s.providerId), ["acp-opencode"]);
    assert.deepEqual(tiers["user-facing"], { chief: "codex-default", leads: "claude-default", desks: "claude-default" });
    assert.equal(tiers.hard, "pinned");
    assert.equal(tiers.light, "claude-default");
    assert.deepEqual(tiers.standard, scenario === "temporary failure" ? ["codex-default"] : ["claude-default", "codex-default"]);
    host = await host.harness.lifecycle.reload(plugin);
    assert.deepEqual(JSON.parse(await cli("list", "--json")).tiers, tiers);
    assert.deepEqual(checks, ["claude-code"]);
  });
}

test("existing custom harnesses without starter profiles survive upgrade untouched", async (t) => {
  const projectId = "proj_test";
  let spawned = 0;
  let host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [] }] },
      providers: { list: async () => [{ id: "codex", available: true }] },
      threads: {
        spawn: async () => {
          spawned++;
          return makeThreadResponse({ id: `thr_${spawned}`, status: "idle" });
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }),
        stop: async () => {},
        delete: async () => {},
      },
    },
  });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  db.prepare(`DELETE FROM harnesses`).run();
  db.prepare(`DELETE FROM meta WHERE key = 'levelsSeeded' OR key LIKE 'autoHarness:%'`).run();
  db.prepare(`DELETE FROM strings WHERE key LIKE 'starterSkipped:%' OR key LIKE 'level:%' OR key LIKE 'role:%'`).run();
  db.prepare(`INSERT INTO harnesses (name, provider_id, model, reasoning_level, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    "custom-live", "codex", "custom-model", "high", null, Date.now(),
  );
  for (const key of ["level:light", "level:hard", "role:user-facing"]) {
    db.prepare(`INSERT INTO strings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, "custom-live");
  }
  db.prepare(`INSERT INTO strings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    "level:standard:pool", JSON.stringify(["custom-live"]),
  );
  spawned = 0;
  host = await host.harness.lifecycle.reload(plugin);
  const res = await host.harness.behavior.runCli(["harness", "list", "--json"], { projectId });
  assert.equal(res.exitCode, 0, res.stderr);
  const list = JSON.parse(res.stdout);
  assert.deepEqual(list.harnesses.map((h) => h.name), ["custom-live"]);
  assert.equal(list.tiers.hard, "custom-live");
  assert.deepEqual(list.tiers.standard, ["custom-live"]);
  assert.equal(spawned, 0);
});
