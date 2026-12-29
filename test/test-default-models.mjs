import assert from "node:assert/strict";
import { bootTeam } from "./team-fixture.mjs";
import { test } from "node:test";
import { makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

process.env.BB_TEAM_HEALTH_PROBES = "on";
process.env.BB_TEAM_HEALTH_POLL_MS = "5";
process.env.BB_TEAM_HEALTH_TIMEOUT_MS = "1000";
process.env.BB_TEAM_SETUP_VERSIONS = '{"bb":"test","providers":{}}';

const providers = ["claude-code", "codex", "acp-opencode"];
const profiles = ["claude-default", "codex-default", "opencode-default"];
const bootModels = (t, provs, threadSdk) => bootTeam(t, plugin, {
  agentSkillIds: ["agent-team-commands"],
  providers: provs,
  pointers: false,
  autoReload: false,
  review: false,
  resetChief: false,
  threadSdk,
});

for (const signedIn of [1, 2, 4, 3, 5, 6, 7]) {
  const working = providers.filter((_, i) => signedIn & (1 << i));
  test(`fresh install signed in to ${working.join(" and ")}`, async (t) => {
    const launches = [];
    const { threads, ok } = await bootModels(
      t,
      providers.map((id) => ({ id, displayName: id, available: true })),
      ({ threads: map }) => ({
        spawn: async (args) => {
          const id = `thr_${launches.length + 1}`;
          const thread = makeThreadResponse({ id, status: working.includes(args.providerId) ? "idle" : "error", providerId: args.providerId });
          map.set(id, thread);
          launches.push({ ...args, id });
          return thread;
        },
        get: async ({ threadId }) => map.get(threadId),
        output: async ({ threadId }) => ({ output: launches.find((s) => s.id === threadId).prompt.split(" ").at(-1) }),
        delete: async ({ threadId }) => map.delete(threadId),
      }),
    );
    const cli = (...args) => ok(args);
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
  const b = await bootModels(t, [{ id: "codex", available: true }], () => ({
    spawn: async () => makeThreadResponse({ id: "thr_probe", status: "error" }),
    get: async () => makeThreadResponse({ id: "thr_probe", status: "error" }),
    delete: async () => {},
  }));
  const cli = (...args) => b.ok(["harness", ...args]);
  const failed = await b.cli(["chief"]);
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
  await b.reload();
  const after = JSON.parse(await cli("list", "--json"));
  assert.deepEqual(after.harnesses, before.harnesses);
  assert.deepEqual(after.tiers, before.tiers);
});

for (const scenario of ["later sign-in", "temporary failure", "manual retry"]) {
  test(`${scenario} restores only automatic settings and checks only skipped providers`, async (t) => {
    const checks = [];
    let ready = false;
    let b;
    b = await bootModels(t, providers.slice(0, 2).map((id) => ({ id, available: true })), () => ({
      spawn: async (args) => {
        checks.push(args.providerId);
        if (!ready && args.providerId === "claude-code") {
          throw new Error(scenario === "temporary failure" ? "service temporarily unavailable" : "not logged in");
        }
        const thread = makeThreadResponse({ id: `thr_${checks.length}`, status: "idle" });
        setTimeout(() => b.host.harness.behavior.emitThreadEvent("thread.idle", {
          thread, lastAssistantText: args.prompt.split(" ").at(-1),
        }), 1);
        return thread;
      },
      delete: async () => {},
    }));
    const cli = (...args) => b.ok(["harness", ...args]);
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
    else await b.reload();
    const { tiers, skipped } = JSON.parse(await cli("list", "--json"));
    assert.deepEqual(checks, ["claude-code"]);
    assert.deepEqual(skipped.map((s) => s.providerId), ["acp-opencode"]);
    assert.deepEqual(tiers["user-facing"], { chief: "codex-default", leads: "claude-default", desks: "claude-default" });
    assert.equal(tiers.hard, "pinned");
    assert.equal(tiers.light, "claude-default");
    assert.deepEqual(tiers.standard, scenario === "temporary failure" ? ["codex-default"] : ["claude-default", "codex-default"]);
    await b.reload();
    assert.deepEqual(JSON.parse(await cli("list", "--json")).tiers, tiers);
    assert.deepEqual(checks, ["claude-code"]);
  });
}

test("existing custom harnesses without starter profiles survive upgrade untouched", async (t) => {
  let spawned = 0;
  const b = await bootModels(t, [{ id: "codex", available: true }], () => ({
    spawn: async () => makeThreadResponse({ id: `thr_${++spawned}`, status: "idle" }),
    get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }),
    delete: async () => {},
  }));
  const db = b.live;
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
  await b.reload();
  const list = JSON.parse(await b.ok(["harness", "list", "--json"]));
  assert.deepEqual(list.harnesses.map((h) => h.name), ["custom-live"]);
  assert.equal(list.tiers.hard, "custom-live");
  assert.deepEqual(list.tiers.standard, ["custom-live"]);
  assert.equal(spawned, 0);
});
