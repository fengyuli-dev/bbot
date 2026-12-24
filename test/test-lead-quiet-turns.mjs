import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";
import { filterLeadTimelineRows, fillFilteredTimeline, timelineRequestMode } from "../src/quiet-turns.ts";

test("goal lead quiet-turn state tracks leads, explicit briefs, and approval asks without hiding user turns", async (t) => {
  const threads = new Map();
  const timelines = new Map();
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
        update: async () => {},
        timeline: async ({ threadId }) => ({
          rows: timelines.get(threadId) ?? [],
          timelinePage: { olderCursor: null },
        }),
        events: { list: async () => [{ seq: 10 }] },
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
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const rpc = (method, input) => host.harness.behavior.callRpc(method, input);

  const added = await ok(["goal", "add", "Keep chat clean", "--title", "Keep chat clean"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];

  const rows = [
    { id: "r_user_1", kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text: "What is the status?", turnId: "t1" },
    { id: "r_work_1", kind: "turn", turnId: "t1" },
    { id: "r_asst_1", kind: "conversation", role: "assistant", text: "Everything is on track.", turnId: "t1" },
    { id: "r_team_1", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "[bb message from thread:thr_relay]\n\nTeam update for this goal", turnId: "t2" },
    { id: "r_work_2", kind: "turn", turnId: "t2" },
    { id: "r_asst_2", kind: "conversation", role: "assistant", text: "Nothing on this goal needs you.", turnId: "t2" },
    { id: "r_team_2", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "Team update for this goal", turnId: "t5" },
    { id: "r_work_5", kind: "turn", turnId: "t5" },
    { id: "r_asst_5", kind: "conversation", role: "assistant", text: "Benchmark finished: +12% throughput.", turnId: "t5" },
  ];
  timelines.set(lead, rows);

  const before = await rpc("lead_quiet_state", { threadId: lead });
  assert.equal(before.enabled, true);
  assert.equal(before.isLead, true);
  // The Chief and every goal lead are quiet threads.
  assert.deepEqual(before.leadThreadIds, ["thr_chief", lead]);
  assert.ok(before.labels.includes("Team update for this goal"));
  assert.ok(before.labels.includes("Team update for the Chief"));
  assert.deepEqual(before.briefedUserRowIds, []);
  assert.deepEqual(before.briefedTurnIds, []);

  // Lead explicitly marks current turn (t5) visible with `bb bbot brief`.
  const briefOut = await ok(["brief"], lead);
  assert.match(briefOut, /shown to the user/i);

  const afterBrief = await rpc("lead_quiet_state", { threadId: lead });
  assert.ok(afterBrief.briefedUserRowIds.includes("r_team_2"));
  assert.ok(afterBrief.briefedTurnIds.includes("t5"));

  // Any focused thread (the Chief, the Tasks board, a desk beside an unfocused lead in a
  // split pane) receives every quiet thread and briefed key, so split panes filter too.
  const chiefState = await rpc("lead_quiet_state", { threadId: "thr_chief" });
  assert.equal(chiefState.enabled, true);
  assert.equal(chiefState.isLead, true);
  assert.deepEqual(chiefState.leadThreadIds, ["thr_chief", lead]);
  assert.ok(chiefState.briefedUserRowIds.includes("r_team_2"));
  const deskState = await rpc("lead_quiet_state", { threadId: "thr_some_desk" });
  assert.equal(deskState.isLead, false);
  assert.deepEqual(deskState.leadThreadIds, ["thr_chief", lead]);

  // A team turn where the lead asks for an approval auto-briefs its reply.
  await ok(["add", "Deploy candidate", "--name", "deploy-cand", "--goal", `O-${goalId}`, "--for-user", "Deploy the candidate after approval."], lead);
  live.prepare(`UPDATE tasks SET status = 'running', thread_id = 'thr_worker' WHERE id = 'deploy-cand'`).run();
  threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", status: "active" }));
  await ok(["approval", "request", "deploy candidate to prod", "--details", "Example"], "thr_worker");
  const approvalId = live.prepare("SELECT id FROM approvals ORDER BY id DESC LIMIT 1").get().id;

  rows.push(
    { id: "r_team_3", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "Team update for this goal", turnId: "t6" },
    { id: "r_work_6", kind: "turn", turnId: "t6" },
  );
  await ok(["approval", "ask", `A-${approvalId}`], lead);

  const afterApproval = await rpc("lead_quiet_state", { threadId: lead });
  assert.ok(afterApproval.briefedUserRowIds.includes("r_team_3"));
  assert.ok(afterApproval.briefedTurnIds.includes("t6"));

  // A decision does not reveal a team turn on submission or review alone.
  rows.push({ id: "r_team_4", kind: "conversation", role: "user", initiator: "agent",
    senderThreadId: "thr_relay", text: "Team update for this goal", turnId: "t7" });
  const args = ["pause", "propose", "Which goal takes priority?", "--reason", "The deadlines conflict."];
  const proposed = await host.harness.behavior.runCli(args, { threadId: lead });
  const id = proposed.stdout.match(/P-\d+/)[0];
  await new Promise(setImmediate);
  const critic = live.prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'critic'").get().desk_thread_id;
  assert.notEqual((await cli(["brief", "--pause", id], lead)).exitCode, 0);
  await ok(["pause", "review", id, "--allow"], critic);
  const shown = async () => (await rpc("lead_quiet_state", { threadId: lead })).briefedTurnIds.includes("t7");
  assert.equal(await shown(), false);
  assert.match(await ok(["brief", "--pause", id], lead), /Which goal takes priority/);
  assert.equal(await shown(), true);
});

test("Team messages setting: Hide filters Chief and lead team turns, Show displays them, routing never changes", async (t) => {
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
        update: async () => {},
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] },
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
  host.bb.storage.database().prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const rpc = (method, input) => host.harness.behavior.callRpc(method, input);
  threads.set("thr_bench", makeThreadResponse({ id: "thr_bench", status: "idle" }));
  host.bb.storage.database().prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'bench'").run("thr_bench");

  const added = await ok(["goal", "add", "Toggle team messages", "--title", "Toggle team messages"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];
  assert.equal(spawned.some((s) => /office/.test(s.pluginMetadata?.role ?? "")), false, "no office opens");

  // Routing: a team message reaches the Chief or the lead wrapped as hidden team traffic.
  const route = async () => {
    await ok(["ask", "chief", "Chief note"], "thr_bench");
    const toChief = sent.at(-1);
    await ok(["ask", `O-${goalId}`, "Lead note"], "thr_chief");
    const toLead = sent.at(-1);
    return [toChief, toLead].map((m) => ({ threadId: m.threadId, label: m.input[0].text, hidden: m.input.slice(1).map((b) => b.visibility) }));
  };
  const hideRouting = await route();
  assert.deepEqual(hideRouting, [
    { threadId: "thr_chief", label: "Team update for the Chief", hidden: ["agent-only"] },
    { threadId: lead, label: "Team update for this goal", hidden: ["agent-only"] },
  ]);

  // Hide (the default): both front threads are filtered.
  const hide = await rpc("lead_quiet_state", { threadId: lead });
  assert.equal(hide.enabled, true);
  assert.deepEqual(hide.leadThreadIds, ["thr_chief", lead]);

  // Switching to Show takes effect live: the board publishes a change (the page refetches
  // lead_quiet_state and the timelines), the filter turns off, and the Chief and lead stay
  // listed so their timelines are refetched whole. Routing is identical.
  const signalsBefore = host.harness.inspection.realtimeSignals.length;
  await host.harness.behavior.setSettings({ teamMessages: "show" });
  for (let i = 0; i < 50 && host.harness.inspection.realtimeSignals.length === signalsBefore; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(host.harness.inspection.realtimeSignals.length > signalsBefore, "a change signal reaches open pages");
  const show = await rpc("lead_quiet_state", { threadId: "thr_chief" });
  assert.equal(show.enabled, false);
  assert.equal(show.isLead, true);
  assert.deepEqual(show.leadThreadIds, ["thr_chief", lead]);
  assert.deepEqual(await route(), hideRouting);
  // `bb bbot brief` still works on Show (it only matters once the user switches back).
  assert.match(await ok(["brief"], lead), /shown to the user/);

  // Back to Hide: filtered again.
  await host.harness.behavior.setSettings({ teamMessages: "hide" });
  const back = await rpc("lead_quiet_state", { threadId: null });
  assert.equal(back.enabled, true);
  assert.deepEqual(back.leadThreadIds, ["thr_chief", lead]);
  // Removed setting values are refused.
  await assert.rejects(host.harness.behavior.setSettings({ goalOffices: "on" }));
});

test("the page filters only on Hide, refetches Chief and lead timelines whole on Show, and never blanks a thread", async () => {
  const leads = new Set(["thr_chief", "thr_lead"]);
  const seen = new Set(["thr_chief", "thr_lead"]);
  // Hide: Chief and lead are filtered; other threads untouched.
  assert.equal(timelineRequestMode({ enabled: true, leadThreadIds: leads }, seen, "thr_chief"), "filter");
  assert.equal(timelineRequestMode({ enabled: true, leadThreadIds: leads }, seen, "thr_lead"), "filter");
  assert.equal(timelineRequestMode({ enabled: true, leadThreadIds: leads }, seen, "thr_desk"), "pass");
  // Show: full unfiltered snapshots for the Chief and lead (replacing a filtered cache).
  assert.equal(timelineRequestMode({ enabled: false, leadThreadIds: leads }, seen, "thr_chief"), "snapshot");
  assert.equal(timelineRequestMode({ enabled: false, leadThreadIds: leads }, seen, "thr_lead"), "snapshot");
  assert.equal(timelineRequestMode({ enabled: false, leadThreadIds: leads }, seen, "thr_desk"), "pass");
  // A lead whose goal closed while the page was open still gets a whole snapshot.
  assert.equal(timelineRequestMode({ enabled: true, leadThreadIds: new Set(["thr_chief"]) }, seen, "thr_lead"), "snapshot");

  const labels = ["Team update for this goal", "Team update for the Chief"];
  const none = new Set();
  const rows = [
    { id: "u1", kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text: "How is it going?", turnId: "t1" },
    { id: "a1", kind: "conversation", role: "assistant", text: "On track.", turnId: "t1" },
    { id: "m2", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "Team update for this goal", turnId: "t2" },
    { id: "a2", kind: "conversation", role: "assistant", text: "Routine reply.", turnId: "t2" },
  ];
  // Hide: the team turn is gone and the user's turn stays.
  assert.deepEqual(filterLeadTimelineRows(rows, none, none, labels).map((r) => r.id), ["u1", "a1"]);
  // Show: the page does not filter, so every row, team turns included, is shown as BB sends it.
  // No blank thread on Hide: a page of only team turns pulls older pages until user turns show.
  const teamOnly = (n) => [
    { id: `m${n}`, kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "Team update for the Chief", turnId: `t${n}` },
    { id: `a${n}`, kind: "conversation", role: "assistant", text: `routine ${n}`, turnId: `t${n}` },
  ];
  const page = { rows: [10, 11, 12].flatMap(teamOnly), timelinePage: { olderCursor: { anchorId: "m10", anchorSeq: 10 } } };
  const older = { rows: rows.slice(0, 2), timelinePage: { olderCursor: null } };
  const filled = await fillFilteredTimeline(page, async () => older, none, none, labels);
  assert.ok(filled.rows.some((r) => r.id === "u1"), "the user's turn from an older page is shown");
});

test("a stored Goal offices value from before is ignored: no office opens and team turns stay hidden", async (t) => {
  const spawned = [];
  const threads = new Map();
  const host = createFakePluginHost({
    pluginId: "bbot",
    settings: { goalOffices: "on" },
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
        send: async () => {},
        update: async () => {},
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const added = await host.harness.behavior.runCli(["goal", "add", "Old setting", "--title", "Old setting"], { projectId: "proj_test" });
  assert.equal(added.exitCode, 0, added.stderr);
  const lead = added.stdout.match(/@thread:(\S+)/)[1];
  assert.equal(spawned.some((s) => /office/.test(s.pluginMetadata?.role ?? "")), false);
  const state = await host.harness.behavior.callRpc("lead_quiet_state", { threadId: lead });
  assert.equal(state.enabled, true);
  assert.ok(state.leadThreadIds.includes(lead));
});

test("met goal leads stay in lead_quiet_state and can brief, while dropped goal leads are excluded", async (t) => {
  const threads = new Map();
  const timelines = new Map();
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
        update: async () => {},
        archive: async () => {},
        timeline: async ({ threadId }) => ({
          rows: timelines.get(threadId) ?? [],
          timelinePage: { olderCursor: null },
        }),
        events: { list: async () => [{ seq: 10 }] },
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
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const rpc = (method, input) => host.harness.behavior.callRpc(method, input);

  const metAdded = await ok(["goal", "add", "Finish search", "--title", "Finish search"], "thr_chief");
  const metId = Number(metAdded.match(/O-(\d+)/)[1]);
  const metLead = metAdded.match(/@thread:(\S+)/)[1];

  const dropAdded = await ok(["goal", "add", "Dropped idea", "--title", "Dropped idea"], "thr_chief");
  const dropId = Number(dropAdded.match(/O-(\d+)/)[1]);
  const dropLead = dropAdded.match(/@thread:(\S+)/)[1];

  // Mark the first goal met and drop the second.
  live.prepare("UPDATE goals SET status = 'met', note = 'Met' WHERE id = ?").run(metId);
  await ok(["goal", "drop", `O-${dropId}`, "--note", "User dropped this"], "thr_chief");

  // Team traffic still routes to the met goal's lead wrapped as hidden team traffic.
  await ok(["ask", `O-${metId}`, "Post-completion update"], "thr_chief");
  const toMetLead = sent.at(-1);
  assert.equal(toMetLead.threadId, metLead);
  assert.equal(toMetLead.input[0].text, "Team update for this goal");

  // The met goal's lead stays quiet; the dropped goal's lead is excluded.
  const metState = await rpc("lead_quiet_state", { threadId: metLead });
  assert.equal(metState.enabled, true);
  assert.equal(metState.isLead, true);
  assert.ok(metState.leadThreadIds.includes("thr_chief"));
  assert.ok(metState.leadThreadIds.includes(metLead), "met goal lead must stay in leadThreadIds");
  assert.equal(metState.leadThreadIds.includes(dropLead), false, "dropped goal lead must not be in leadThreadIds");

  const dropState = await rpc("lead_quiet_state", { threadId: dropLead });
  assert.equal(dropState.isLead, false);
  assert.equal(dropState.leadThreadIds.includes(dropLead), false);

  // Brief turns on a met goal's lead still record and surface via lead_quiet_state.
  timelines.set(metLead, [
    { id: "r_met_team", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "Team update for this goal", turnId: "t_met_1" },
    { id: "r_met_work", kind: "turn", turnId: "t_met_1" },
  ]);
  await ok(["brief"], metLead);
  const afterBrief = await rpc("lead_quiet_state", { threadId: metLead });
  assert.ok(afterBrief.briefedUserRowIds.includes("r_met_team"));
  assert.ok(afterBrief.briefedTurnIds.includes("t_met_1"));
});

test("feedFrontTurn never forwards answers to @critic, including visible ones", async (t) => {
  const threads = new Map();
  const timelines = new Map();
  const spawned = [];
  const sent = [];

  const firstPromptAt = Date.now() - 60_000;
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
        update: async () => {},
        timeline: async ({ threadId }) => ({
          rows: timelines.get(threadId) ?? [],
          timelinePage: { olderCursor: null },
        }),
        events: { list: async () => [{ seq: 10 }] },
        promptHistory: async () => [{ createdAt: firstPromptAt, input: [{ type: "text", text: "Start the search" }] }],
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
  threads.set("thr_critic", makeThreadResponse({ id: "thr_critic", status: "idle" }));
  db.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'critic'").run("thr_critic");
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const ok = async (argv, threadId) => {
    const res = await withReview(host, argv, { threadId, projectId: "proj_test" });
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };

  const added = await ok(["goal", "add", "Quiet critic feed", "--title", "Quiet critic feed"], "thr_chief");
  const lead = added.match(/@thread:(\S+)/)[1];
  // Prime criticSeenPromptAt with the user's initial turn.
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead), lastAssistantText: "Started." });
  live.prepare("DELETE FROM chief_inbox WHERE recipient = 'critic'").run();

  // Turn 1: lead runs `bb bbot brief` and sends a user-visible reply.
  timelines.set(lead, [
    { id: "r_t1", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: "Team update for this goal", turnId: "t1" },
  ]);
  await ok(["brief"], lead);
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead), lastAssistantText: "Dashboards are live." });

  // Turn 2: hidden team-traffic turn (no `bb bbot brief`) must NOT be fed to @critic as `→ user:`.
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead), lastAssistantText: "Internal canary check logged." });

  const fed = live.prepare("SELECT text FROM chief_inbox WHERE recipient = 'critic'").all().map((r) => r.text);
  assert.equal(fed.filter((x) => x.includes("Dashboards are live.")).length, 0, "briefed reply stays out of @critic inbox");
  assert.equal(fed.filter((x) => x.includes("Internal canary check logged.")).length, 0, "subsequent hidden turn must not be fed as -> user");
});
