import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
process.env.BB_TEAM_HEALTH_PROBES = "on";
process.env.BB_TEAM_HEALTH_POLL_MS = "25";
process.env.BB_TEAM_HEALTH_TIMEOUT_MS = "400";
process.env.BB_TEAM_HEALTH_SETUP_POLL_MS = "15";
const versions = (opencode = "opencode v2.4.3") => JSON.stringify({ bb: "0.52.0", providers: { "acp-opencode": opencode, "claude-code": "2.1.348 (Claude Code)" } });
process.env.BB_TEAM_SETUP_VERSIONS = versions();
const { default: plugin } = await import("../dist/server.js");

const HOUR = 60 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("checks run only on setup changes and after a setup-type job failure; jobs never wait", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-team-health-"));
  const threads = new Map();
  const probes = [];
  const workers = [];
  const deleted = [];
  const broken = new Set();
  let n = 0;
  let host;
  // Simulated clock: the test moves time forward without waiting.
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  // How each fake harness answers a probe turn.
  const answer = (payload, codeword) => {
    if (broken.has(payload.model)) return { event: "thread.failed", error: `Model not found: ${payload.model}` };
    if (payload.model === "silent-model") return { event: "thread.idle", text: "" };
    if (payload.model === "hang-model") return null;
    return { event: "thread.idle", text: `\`${codeword}\`` };
  };
  host = createFakePluginHost({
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
        output: async () => ({ output: null }),
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `thr_${++n}`, status: "active", title: payload.title });
          threads.set(thread.id, thread);
          if (payload.pluginMetadata?.role === "probe") {
            probes.push({ ...payload, threadId: thread.id });
            const codeword = /: (HEALTH-[A-Z0-9]+)$/.exec(payload.prompt)?.[1];
            const a = answer(payload, codeword);
            if (a) setTimeout(() => {
              const done = { ...thread, status: a.event === "thread.failed" ? "error" : "idle" };
              threads.set(thread.id, done);
              void host.harness.behavior.emitThreadEvent(a.event, a.event === "thread.failed"
                ? { thread: done, error: a.error }
                : { thread: done, lastAssistantText: a.text });
            }, 5);
          } else {
            threads.set(thread.id, { ...thread, status: "active" });
            if (payload.pluginMetadata?.role === "worker") workers.push({ ...payload, threadId: thread.id });
          }
          return thread;
        },
        delete: async ({ threadId }) => { deleted.push(threadId); threads.delete(threadId); return { ok: true }; },
        send: async () => {},
        update: async () => {},
        stop: async () => ({ ok: true }),
        archive: async () => {},
        events: { list: async () => [] },
      },
    },
  });
  let service = null;
  t.after(async () => {
    Date.now = realNow;
    service?.controller.abort();
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, id);
  }
  db.prepare("UPDATE specialists SET max_parallel = 500 WHERE handle = 'ops'").run();
  const ok = async (argv) => {
    const r = await host.harness.behavior.runCli(argv, { projectId: "proj_test" });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const chiefLines = () => db.prepare("SELECT text FROM chief_inbox WHERE recipient = 'chief' AND (text LIKE 'Harness %' OR text LIKE 'Every harness %') ORDER BY id").all().map((r) => r.text);
  const record = (name) => JSON.parse(db.prepare("SELECT value FROM strings WHERE key = ?").get(`harnessHealth:${name}`)?.value ?? "null");
  const probedModels = (from) => probes.slice(from).map((p) => p.model);
  // Let the setup loop run several polls and every check it starts finish.
  const settle = async () => {
    let stable = 0;
    let last = -1;
    const deadline = realNow() + 5000;
    while (stable < 4 && realNow() < deadline) {
      await sleep(30);
      const idle = probes.every((p) => deleted.includes(p.threadId));
      stable = idle && probes.length === last ? stable + 1 : 0;
      last = probes.length;
    }
  };
  let jobs = 0;
  const startJob = async () => {
    const name = `health-job-${++jobs}`;
    await ok(["add", `Health job ${jobs}`, "--name", name, "--to", "ops", "--level", "standard", "--review", "none", "--start"]);
    const row = db.prepare("SELECT status, thread_id FROM tasks WHERE id = ?").get(name);
    assert.equal(row.status, "running", `${name} launched at once`);
    return workers.find((w) => w.threadId === row.thread_id);
  };

  // This is an existing installation with its own pool, past first-run discovery.
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('levelsSeeded', 1)").run();
  // The pool before the plugin's setup loop first runs: two good profiles and a light one.
  await ok(["harness", "add", "scratch-a", "--provider", "acp-opencode", "--model", "openrouter/a/model", "--reasoning", "high"]);
  await ok(["harness", "add", "scratch-b", "--provider", "acp-opencode", "--model", "openrouter/b/model", "--reasoning", "high"]);
  await ok(["harness", "add", "scratch-light", "--provider", "acp-opencode", "--model", "openrouter/light/model", "--reasoning", "max"]);
  await ok(["harness", "add", "scratch-silent", "--provider", "acp-opencode", "--model", "silent-model", "--reasoning", "high"]);
  await ok(["harness", "add", "scratch-hang", "--provider", "acp-opencode", "--model", "hang-model", "--reasoning", "high"]);
  await ok(["harness", "set", "standard", "--pool", "scratch-a,scratch-b"]);
  await ok(["harness", "use", "scratch-light", "--for", "light"]);
  assert.equal(probes.length, 0, "editing profiles before the loop runs checks nothing by itself");

  // Jobs launch at once on unchecked profiles: nothing waits for a check.
  await startJob();
  assert.equal(probes.length, 0, "placing a job never runs a check");

  // Startup: one check per profile whose setup fingerprint has no check yet.
  service = host.harness.behavior.runService("harness-health");
  await settle();
  assert.deepEqual(probedModels(0).sort(), ["openrouter/a/model", "openrouter/b/model", "openrouter/light/model"]);
  for (const name of ["scratch-a", "scratch-b", "scratch-light"]) assert.equal(record(name).status, "healthy");
  assert.ok(probes.every((p) => p.visibility === "hidden" && p.environment.type === "project-default" && p.permissionMode === "full"));
  assert.equal(deleted.length, probes.length, "every probe thread is deleted");

  // (1) Steady state over a simulated day: no checks, with jobs launching throughout.
  let before = probes.length;
  for (let h = 0; h < 24; h++) {
    offset += HOUR;
    await sleep(40);
    if (h % 4 === 0) await startJob();
  }
  await settle();
  assert.equal(probes.length, before, `no checks in a steady day: ${probedModels(before).join(", ")}`);
  assert.deepEqual(chiefLines(), []);

  // (2) A profile edit triggers exactly one check, of that profile.
  before = probes.length;
  await ok(["harness", "add", "scratch-b", "--provider", "acp-opencode", "--model", "openrouter/b2/model", "--reasoning", "high"]);
  await settle();
  offset += 6 * HOUR;
  await settle();
  assert.deepEqual(probedModels(before), ["openrouter/b2/model"], "one check of the edited profile");
  assert.equal(record("scratch-b").status, "healthy");

  // A profile joining the pool is checked once; the others are not.
  before = probes.length;
  await ok(["harness", "add", "scratch-c", "--provider", "acp-opencode", "--model", "openrouter/c/model", "--reasoning", "high"]);
  await settle();
  assert.equal(probes.length, before, "a profile outside the pool is not checked");
  await ok(["harness", "set", "standard", "--pool", "scratch-a,scratch-b,scratch-c"]);
  await settle();
  assert.deepEqual(probedModels(before), ["openrouter/c/model"]);

  // A provider CLI upgrade checks every pool profile on that provider once.
  before = probes.length;
  process.env.BB_TEAM_SETUP_VERSIONS = versions("opencode v2.5.0");
  offset += HOUR;
  await settle();
  assert.deepEqual(probedModels(before).sort(), ["openrouter/a/model", "openrouter/b2/model", "openrouter/c/model", "openrouter/light/model"]);
  before = probes.length;
  offset += 5 * HOUR;
  await settle();
  assert.equal(probes.length, before, "no further checks after the upgrade was checked");

  // Manual checks still work and still catch each failure signature, without Chief lines for unused profiles.
  const check = async (name) => JSON.parse(await ok(["harness", "check", name, "--json"]))[0];
  assert.match((await check("scratch-silent")).reason, /no reply/);
  assert.match((await check("scratch-hang")).reason, /no finished turn/);
  assert.deepEqual(chiefLines(), []);

  // (3) A setup-type failure at turn start marks the profile not working after one check, and draws skip it.
  const transient = await startJob();
  before = probes.length;
  await host.harness.behavior.emitThreadEvent("thread.failed", { thread: { ...threads.get(transient.threadId), status: "error" }, error: "429 rate limit exceeded" });
  await settle();
  assert.equal(probes.length, before, "a transient error starts no check");
  let victim;
  for (let i = 0; i < 40 && !victim; i++) {
    const w = await startJob();
    if (w.model === "openrouter/c/model") victim = w;
  }
  assert.ok(victim, "a job was drawn onto scratch-c");
  broken.add("openrouter/c/model");
  before = probes.length;
  await host.harness.behavior.emitThreadEvent("thread.failed", { thread: { ...threads.get(victim.threadId), status: "error" }, error: "404 Not Found: model openrouter/c/model does not exist" });
  await settle();
  assert.deepEqual(probedModels(before), ["openrouter/c/model"], "exactly one check after the failure");
  assert.equal(record("scratch-c").status, "unhealthy");
  const down = chiefLines().filter((l) => l.startsWith("Harness scratch-c "));
  assert.equal(down.length, 1, JSON.stringify(down));
  assert.match(down[0], /scratch-c is not working: 2 failures in a row .*checked again after the next setup change or every 3 h/);
  const drawn = [];
  for (let i = 0; i < 10; i++) drawn.push((await startJob()).model);
  assert.ok(drawn.every((m) => m !== "openrouter/c/model"), `drawn: ${drawn.join(", ")}`);
  assert.ok(db.prepare("SELECT COUNT(*) n FROM task_activity WHERE kind = 'harness' AND text LIKE 'Health check: skipped scratch-c (not working)%'").get().n >= 1);
  const listed = await ok(["harness", "list"]);
  assert.match(listed, /scratch-c\s+NOT WORKING since/);
  assert.match(listed, /for skipped providers at startup, when a profile's setup changes/);
  assert.equal((await host.harness.behavior.callRpc("harness_list", null)).health["scratch-c"].status, "unhealthy");

  // A setup change while marked: the mark stays until a check passes. The upgrade check of the
  // still-broken profile fails, and draws keep skipping it with healthy alternatives.
  before = probes.length;
  process.env.BB_TEAM_SETUP_VERSIONS = versions("opencode v2.6.0");
  offset += HOUR;
  assert.equal(record("scratch-c").status, "unhealthy", "stored record is still the old setup's");
  await settle();
  assert.deepEqual(probedModels(before).sort(), ["openrouter/a/model", "openrouter/b2/model", "openrouter/c/model", "openrouter/light/model"]);
  assert.equal(record("scratch-c").status, "unhealthy");
  assert.match(record("scratch-c").config, /opencode v2\.6\.0/);
  const afterUpgrade = [];
  for (let i = 0; i < 30; i++) afterUpgrade.push((await startJob()).model);
  assert.ok(afterUpgrade.every((m) => m !== "openrouter/c/model"), `drawn after upgrade: ${afterUpgrade.join(", ")}`);
  assert.match(await ok(["harness", "list"]), /scratch-c\s+NOT WORKING since/);
  assert.equal(chiefLines().filter((l) => l.startsWith("Harness scratch-c ")).length, 1, "no second down line");

  // While marked: no checks until 3 h pass; then one recheck, which brings it back once fixed.
  before = probes.length;
  offset += 2 * HOUR;
  await settle();
  assert.equal(probes.length, before, "not rechecked before 3 h");
  broken.delete("openrouter/c/model");
  offset += HOUR + 60_000;
  await settle();
  assert.deepEqual(probedModels(before), ["openrouter/c/model"], "one recheck after 3 h");
  assert.equal(record("scratch-c").status, "healthy");
  assert.match(chiefLines().filter((l) => l.startsWith("Harness scratch-c ")).at(-1), /passed its health check again/);
  const back = [];
  for (let i = 0; i < 30; i++) back.push((await startJob()).model);
  assert.ok(back.includes("openrouter/c/model"), "a recovered profile is drawn again");

  // A checked profile leaving and rejoining the pool gets exactly one check; an unchanged pool none.
  before = probes.length;
  await ok(["harness", "set", "standard", "--pool", "scratch-a,scratch-b"]);
  await settle();
  assert.equal(probes.length, before, "leaving the pool runs no check");
  await ok(["harness", "set", "standard", "--pool", "scratch-a,scratch-b,scratch-c"]);
  await settle();
  assert.deepEqual(probedModels(before), ["openrouter/c/model"], "one check on rejoining");
  before = probes.length;
  await ok(["harness", "set", "standard", "--pool", "scratch-a,scratch-b,scratch-c"]);
  offset += 5 * HOUR;
  await settle();
  assert.equal(probes.length, before, "setting the same pool again runs no check");

  // Every drawn profile marked not working: jobs still launch, with one deduplicated Chief line.
  for (const m of ["openrouter/a/model", "openrouter/b2/model", "openrouter/c/model"]) broken.add(m);
  for (const name of ["scratch-a", "scratch-b", "scratch-c"]) {
    await check(name);
    await check(name);
    assert.equal(record(name).status, "unhealthy");
  }
  for (let i = 0; i < 3; i++) await startJob();
  const allDown = chiefLines().filter((l) => l.startsWith("Every harness "));
  assert.equal(allDown.length, 1, JSON.stringify(allDown));
  assert.match(allDown[0], /launch on them anyway/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE attention = 'Waiting for a working harness'").get().n, 0, "no job waits");

  await sleep(30);
  assert.equal(deleted.length, probes.length, "every probe thread is deleted");
});
