import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import { withReview } from "./review-fixture.mjs";
import { findInternalIds, internalIdError, sanitizeDerivedSlug } from "../src/readable-names.ts";

process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");

test("findInternalIds and internalIdError catch all internal ID forms and allow readable names", () => {
  const lookup = {
    goalSlug: (id) => (id === 12 ? "svc-v2.1" : null),
    taskLabel: (id) => (id === 88 ? "watch-openrouter" : null),
    hasId: (id) => id === "thr_demo4d5e6f",
  };

  for (const [sample, expectedKind, expectedRaw] of [
    [`${fixtureId("O", 12)}: watch OpenRouter`, "O", fixtureId("O", 12)],
    [`${fixtureId("o", 12)}-watch`, "O", fixtureId("o", 12)],
    ["O\u201312: en-dash", "O", "O\u201312"],
    ["O\u200B-12: zero-width", "O", fixtureId("O", 12)],
    [`Fix ${fixtureId("T", 88)} regression`, "T", fixtureId("T", 88)],
    [`Approve ${fixtureId("A", 7)} deploy`, "A", fixtureId("A", 7)],
    [`Resolve ${fixtureId("C", 12)} concern`, "C", fixtureId("C", 12)],
    [`Apply ${fixtureId("B", 3)} rule`, "B", fixtureId("B", 3)],
    [`Check ${fixtureId("P", 18)} pause`, "P", fixtureId("P", 18)],
    ["Follow @thread:thr_demo1a2b3c", "thr", "thr_demo1a2b3c"],
    ["Follow @thread:thr_demo7g8h9i", "thr", "thr_demo7g8h9i"],
    ["Fix auto_demo1a2b3c", "auto", "auto_demo1a2b3c"],
    ["Fix auto_demo9z-6oi0", "auto", "auto_demo9z-6oi0"],
    ["Check thr_demo4d5e6f", "thr", "thr_demo4d5e6f"],
  ]) {
    const hits = findInternalIds(sample, lookup);
    assert.equal(hits.length, 1, `expected 1 hit in ${JSON.stringify(sample)}, got ${JSON.stringify(hits)}`);
    assert.equal(hits[0].kind, expectedKind);
    assert.equal(hits[0].raw, expectedRaw);
  }

  for (const clean of [
    "svc-v2.1: watch OpenRouter while upstream service is down",
    "Fix auto_tool_choice parsing",
    "Enable auto_scale on staging",
    "Check auto_complete and auto_fp8 behavior",
    "Tune thr_pool and thr_count limits",
    "api-load-test",
    "gpu-bench",
    "cpu-baseline",
    "search-v1",
    "theme-refresh",
    "no-id-names",
    "no-12-errors",
    "auto-12",
    "gpt-6.3-astra",
    "Weekly triage, cleanup and checks May-15",
  ]) {
    assert.deepEqual(findInternalIds(clean, lookup), [], `unexpected hit in ${JSON.stringify(clean)}`);
    assert.equal(internalIdError(clean, "Task title", lookup), null);
  }

  assert.match(
    internalIdError(`${fixtureId("O", 12)}: watch OpenRouter`, "Task title", lookup),
    new RegExp(String.raw`Task title cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  assert.match(
    internalIdError(`${fixtureId("O", 99)}: unknown goal`, "Task title", lookup),
    /Use the goal slug \(e\.g\. "search-v2\.1"\)/,
  );
  assert.match(
    internalIdError(`Fix ${fixtureId("T", 88)}`, "Task title", lookup),
    /Use the task's readable name "watch-openrouter" instead\./,
  );
  assert.match(
    internalIdError(`Check ${fixtureId("A", 7)}`, "--for-user", lookup),
    /plain words naming the approval action/,
  );
  assert.match(
    internalIdError("Check auto_demo1a2b3c", "--for-user", lookup),
    /automation's readable name or goal slug/,
  );
  assert.equal(sanitizeDerivedSlug(`${fixtureId("o", 12)}-check`), "o12-check");
});

test("plugin rejects internal IDs across task/goal titles, names, --for-user/--outcome-for-user, and thread titles while keeping ID commands working", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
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
        update: async ({ threadId, title, visibility }) => {
          if (title && threads.has(threadId)) threads.get(threadId).title = title;
          if (visibility && threads.has(threadId)) threads.get(threadId).visibility = visibility;
        },
        updatePluginMetadata: async () => {},
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] },
        stop: async () => {},
        archive: async () => {},
        unarchive: async () => {},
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

  const cli = (argv, threadId = "thr_chief") => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId = "thr_chief") => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
    return res.stdout;
  };
  const refuse = async (argv, pattern, threadId = "thr_chief") => {
    const res = await cli(argv, threadId);
    assert.notEqual(res.exitCode, 0, `expected refusal for ${JSON.stringify(argv)}, got exit 0: ${res.stdout}`);
    assert.match(res.stderr || res.stdout, pattern);
  };

  // Seed goal O-n with readable slug svc-v2.1.
  live.prepare(`INSERT INTO goals (id, title, lead_title, text, criteria, created_at, updated_at)
    VALUES (12, 'svc-v2.1', 'svc-v2.1', 'Qualify and roll out Service v2', 'Pass checks', 1, 1)`).run();

  // Commands using goal IDs continue to work normally.
  const leadOut = await ok(["goal", "lead", fixtureId("O", 12)]);
  const leadThread = leadOut.trim().replace("@thread:", "");
  assert.equal(threads.get(leadThread).title, "svc-v2.1");
  await ok(["ask", fixtureId("O", 12), "Check OpenRouter config"]);
  assert.equal(sent.at(-1).threadId, leadThread);
  const goalsJson = JSON.parse(await ok(["goal", "list", "--all", "--json"]));
  assert.equal(goalsJson.find((g) => g.id === 12)?.title, "svc-v2.1");

  // 1. Task titles rejected for every internal ID family, naming svc-v2.1 for O-n.
  await refuse(
    ["add", `${fixtureId("O", 12)}: watch OpenRouter`, "--goal", fixtureId("O", 12), "--for-user", "Watch OpenRouter while upstream is down."],
    new RegExp(String.raw`Task title cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  for (const [badTitle, id] of [
    [`Fix ${fixtureId("T", 88)} regression`, fixtureId("T", 88)],
    [`Check ${fixtureId("A", 7)} before deploy`, fixtureId("A", 7)],
    [`Resolve ${fixtureId("C", 12)} concern`, fixtureId("C", 12)],
    [`Apply ${fixtureId("B", 3)} rule`, fixtureId("B", 3)],
    [`Answer ${fixtureId("P", 18)} question`, fixtureId("P", 18)],
    ["Inspect thr_demo1a2b3c logs", "thr_demo1a2b3c"],
    ["Clean up auto_demo1a2b3c", "auto_demo1a2b3c"],
    ["Clean up auto_demo9z-6oi0", "auto_demo9z-6oi0"],
  ]) {
    await refuse(
      ["add", badTitle, "--for-user", "Keep user-facing names readable."],
      new RegExp(`Task title cannot contain internal ID "${id}"`),
    );
  }

  // Config keys starting with auto_/thr_ are accepted (not BB IDs).
  await ok([
    "add",
    "Fix auto_tool_choice parsing",
    "--for-user",
    "Fix auto_tool_choice and auto_scale handling for ServiceA and ServiceB.",
  ]);
  await ok([
    "add",
    "Verify auto_scale limits",
    "--for-user",
    "Check auto_scale settings before rollout.",
  ]);

  // 2. Task names rejected on add --name and rename.
  for (const [badName, pattern] of [
    [`${fixtureId("o", 12)}-watch`, new RegExp(String.raw`Task name cannot contain internal ID "${fixtureId("o", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`)],
    [`${fixtureId("t", 88)}-fix`, new RegExp(String.raw`Task name cannot contain internal ID "${fixtureId("t", 88)}"`)],
    [`${fixtureId("a", 7)}-deploy`, new RegExp(String.raw`Task name cannot contain internal ID "${fixtureId("a", 7)}"`)],
    [`${fixtureId("c", 12)}-check`, new RegExp(String.raw`Task name cannot contain internal ID "${fixtureId("c", 12)}"`)],
    [`${fixtureId("b", 3)}-rule`, new RegExp(String.raw`Task name cannot contain internal ID "${fixtureId("b", 3)}"`)],
    ["p-18-pause", /Task name cannot contain internal ID "p-18"/],
    ["thr_demo1a2b3c", /Task name cannot contain internal ID "thr_demo1a2b3c"/],
    ["auto_demo1a2b3c", /Task name cannot contain internal ID "auto_demo1a2b3c"/],
    ["auto_demo9z-6oi0", /Task name cannot contain internal ID "auto_demo9z-6oi0"/],
  ]) {
    await refuse(
      ["add", "Watch OpenRouter", "--name", badName, "--for-user", "Watch OpenRouter while upstream is down."],
      pattern,
    );
  }

  // 3. --for-user rejected on add, edit, and done; --outcome-for-user rejected on edit.
  await refuse(
    ["add", "Watch OpenRouter", "--goal", fixtureId("O", 12), "--for-user", `Watch OpenRouter for ${fixtureId("O", 12)}.`],
    new RegExp(String.raw`--for-user cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  await refuse(
    ["add", "Watch OpenRouter", "--for-user", "Track auto_demo1a2b3c and thr_demo1a2b3c."],
    /--for-user cannot contain internal IDs \("auto_demo1a2b3c", "thr_demo1a2b3c"\)/,
  );

  // Accepted clean task creation (with --goal O-n still working as a command arg!).
  await ok([
    "add",
    "svc-v2.1: watch OpenRouter",
    "--name",
    "svc-v2.1-openrouter",
    "--to",
    "ops",
    "--goal",
    fixtureId("O", 12),
    "--for-user",
    "Watch OpenRouter while upstream service is down.",
    "--start",
  ]);
  const workerSpawn = spawned.find((s) => s.pluginMetadata?.taskId === "svc-v2.1-openrouter");
  assert.ok(workerSpawn, "worker thread should spawn for clean task");
  assert.equal(workerSpawn.title, "svc-v2.1-openrouter");

  // Clean title with space ("O 12 check") must not auto-derive task name "o-n-check".
  const derivedOut = await ok([
    "add",
    "O 12 check",
    "--for-user",
    "Verify a clean title never derives an internal ID.",
    "--json",
  ]);
  const derivedTask = JSON.parse(derivedOut);
  assert.equal(findInternalIds(derivedTask.id).length, 0, `derived id ${derivedTask.id} must not contain internal ID`);

  // Edit & rename refusals.
  await refuse(
    ["edit", "svc-v2.1-openrouter", "--title", `${fixtureId("O", 12)}: watch OpenRouter`],
    new RegExp(String.raw`Task title cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  await refuse(
    ["edit", "svc-v2.1-openrouter", "--for-user", `Updated for ${fixtureId("T", 88)}.`],
    new RegExp(String.raw`--for-user cannot contain internal ID "${fixtureId("T", 88)}"`),
  );
  await refuse(
    ["edit", "svc-v2.1-openrouter", "--outcome-for-user", `Fixed ${fixtureId("C", 12)} and ${fixtureId("P", 4)}.`],
    new RegExp(String.raw`--outcome-for-user cannot contain internal IDs \("${fixtureId("C", 12)}", "${fixtureId("P", 4)}"\)`),
  );
  await refuse(
    ["rename", "svc-v2.1-openrouter", `${fixtureId("o", 12)}-openrouter`],
    new RegExp(String.raw`Task name cannot contain internal ID "${fixtureId("o", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  await refuse(
    ["done", "--for-user", `Completed ${fixtureId("O", 12)} watch.`, "--summary", "Verified."],
    new RegExp(String.raw`--for-user cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
    workerSpawn.thread.id,
  );

  // Accepted clean done & edit.
  await ok(
    ["done", "--for-user", "OpenRouter watch is active for Model Staging.", "--summary", "Verified."],
    workerSpawn.thread.id,
  );
  const reviewSpawn = spawned.find((s) => s.pluginMetadata?.role === "reviewer" && s.pluginMetadata?.taskId === "svc-v2.1-openrouter");
  assert.ok(reviewSpawn);
  assert.equal(reviewSpawn.title, "review · svc-v2.1-openrouter");
  await ok(["edit", "svc-v2.1-openrouter", "--outcome-for-user", "OpenRouter watch verified for Model Staging."]);

  // 4. Goal titles & --lead-title rejected on goal add and goal edit.
  await refuse(
    ["goal", "add", "Launch Search", "--title", `${fixtureId("O", 12)}: launch search`],
    new RegExp(String.raw`Goal title cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  await refuse(
    ["goal", "add", "Launch Search", "--title", "search-v1", "--lead-title", fixtureId("o", 12)],
    new RegExp(String.raw`--lead-title cannot contain internal ID "${fixtureId("o", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  await refuse(
    ["goal", "edit", fixtureId("O", 12), "--title", `${fixtureId("T", 88)} rollout`],
    new RegExp(String.raw`Goal title cannot contain internal ID "${fixtureId("T", 88)}"`),
  );
  await refuse(
    ["goal", "edit", fixtureId("O", 12), "--lead-title", fixtureId("t", 88)],
    new RegExp(String.raw`--lead-title cannot contain internal ID "${fixtureId("t", 88)}"`),
  );
  // Accepted clean goal add.
  await ok(["goal", "add", "Launch Search on Prod", "--title", "search-v1"]);

  // 5. RPC paths also reject internal IDs.
  await assert.rejects(
    host.harness.behavior.callRpc("task_create", {
      kind: "task",
      title: `${fixtureId("O", 12)}: bad rpc title`,
      brief: "",
      status: "backlog",
      labels: [],
      parentId: null,
      assignee: null,
      dependsOn: [],
      reviewMode: "agent",
      providerId: null,
      model: null,
      start: false,
    }),
    new RegExp(String.raw`Task title cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
  await assert.rejects(
    host.harness.behavior.callRpc("task_update", { id: "svc-v2.1-openrouter", userOutcome: "Done for thr_demo1a2b3c." }),
    /--outcome-for-user cannot contain internal ID "thr_demo1a2b3c"/,
  );

  // An all-letter existing BB thread ID stored in the DB is also refused.
  live.prepare(`INSERT INTO tasks (id, seq, kind, title, brief, status, priority, labels, review_mode, position, thread_id, created_at, updated_at)
    VALUES ('existing-all-letter', 998, 'task', 'Existing job', '', 'done', 'normal', '[]', 'none', 998, 'thr_demo4d5e6f', 1, 1)`).run();
  await refuse(
    ["add", "Follow up on thr_demo4d5e6f", "--for-user", "Keep user-facing names readable."],
    /Task title cannot contain internal ID "thr_demo4d5e6f"/,
  );

  // 6. Job thread titles the plugin sets reject internal IDs (e.g. a legacy/corrupt task row).
  live.prepare(`INSERT INTO tasks (id, seq, kind, title, brief, status, priority, labels, review_mode, position, created_at, updated_at)
    VALUES ('${fixtureId("o", 12)}-legacy', 999, 'task', 'Legacy job', '', 'backlog', 'normal', '[]', 'none', 999, 1, 1)`).run();
  await refuse(
    ["start", `${fixtureId("o", 12)}-legacy`],
    new RegExp(String.raw`Job thread title cannot contain internal ID "${fixtureId("o", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );

  // 7. Adopting an untitled thread uses a clean fallback; adopting an ID-titled thread is refused.
  threads.set("thr_untitled_1", makeThreadResponse({ id: "thr_untitled_1", title: null, titleFallback: null, status: "active" }));
  await ok(["adopt", "--thread", "thr_untitled_1"]);
  const adoptedRow = live.prepare("SELECT id, title FROM tasks WHERE thread_id = 'thr_untitled_1'").get();
  assert.equal(adoptedRow.title, "Adopted conversation");
  assert.equal(findInternalIds(adoptedRow.id).length, 0);

  threads.set("thr_bad_title", makeThreadResponse({ id: "thr_bad_title", title: `${fixtureId("O", 12)}: watch logs`, status: "active" }));
  await refuse(
    ["adopt", "--thread", "thr_bad_title"],
    new RegExp(String.raw`Task title cannot contain internal ID "${fixtureId("O", 12)}"\. Use the goal slug "svc-v2\.1" instead\.`),
  );
});
