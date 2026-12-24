import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";
import {
  classifyLeadTimeline,
  fillFilteredTimeline,
  filterLeadTimelineRows,
  quietRealtimeMessage,
  MIN_VISIBLE_MESSAGES,
} from "../src/quiet-turns.ts";


const CHIEF_LABEL = "Team update for the Chief";
const LABELS = ["Team update for this goal", CHIEF_LABEL];
const none = new Set();

const userTurn = (n, text = `user question ${n}`) => [
  { id: `u${n}`, kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text, turnId: `t${n}` },
  { id: `w${n}`, kind: "turn", turnId: `t${n}` },
  { id: `a${n}`, kind: "conversation", role: "assistant", text: `answer ${n}`, turnId: `t${n}` },
];
const teamTurn = (n) => [
  { id: `m${n}`, kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: `[bb message from thread:thr_relay]\n\n${CHIEF_LABEL}`, turnId: `t${n}` },
  { id: `w${n}`, kind: "turn", turnId: `t${n}` },
  { id: `a${n}`, kind: "conversation", role: "assistant", text: `routine ${n}`, turnId: `t${n}` },
];

test("Chief timeline: team turns hidden, user turns and briefed replies kept", () => {
  const rows = [
    { id: "seed", kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text: "You are starting as the user's Chief.", turnId: null },
    ...userTurn(1),
    ...teamTurn(2),
    ...teamTurn(3),
    ...userTurn(4),
    // Historical brief from the old office stays visible.
    { id: "ob", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_office", text: "[bb message from thread:thr_office]\n\nUpdate from your office", turnId: "t5" },
    { id: "ob-a", kind: "conversation", role: "assistant", text: "Office brief relayed", turnId: "t5" },
  ];
  const kept = filterLeadTimelineRows(rows, none, new Set(["t3"]), LABELS).map((r) => r.id);
  assert.deepEqual(kept, ["seed", "u1", "w1", "a1", "a3", "u4", "w4", "a4", "ob", "ob-a"]);
});

test("a turn holding both a user message and a team message stays the user's turn", () => {
  const rows = [
    { id: "u1", kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text: "how is it going?", turnId: "t1" },
    { id: "m1", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: CHIEF_LABEL, turnId: "t1" },
    { id: "w1", kind: "turn", turnId: "t1" },
    { id: "a1", kind: "conversation", role: "assistant", text: "All on track.", turnId: "t1" },
  ];
  const { hiddenRowIds } = classifyLeadTimeline(rows, none, none, LABELS);
  assert.deepEqual(hiddenRowIds, ["m1"]);
  // Order reversed: the team message first, then the user's, in one turn.
  const reversed = [rows[1], rows[0], rows[2], rows[3]];
  assert.deepEqual(classifyLeadTimeline(reversed, none, none, LABELS).hiddenRowIds, ["m1"]);
});

test("a page of only team traffic pulls in older pages instead of rendering blank", async () => {
  const older = [...userTurn(1), ...userTurn(2), ...userTurn(3), ...userTurn(4), ...userTurn(5)];
  const latest = Array.from({ length: 20 }, (_, i) => teamTurn(10 + i)).flat();
  const calls = [];
  const out = await fillFilteredTimeline(
    { rows: latest, tag: "tag-latest", timelinePage: { olderCursor: { anchorId: "x", anchorSeq: 100 }, returnedSegmentCount: 20 } },
    async (cursor) => {
      calls.push(cursor);
      return { rows: older, timelinePage: { olderCursor: { anchorId: "y", anchorSeq: 5 } } };
    },
    none, none, LABELS,
  );
  assert.equal(calls.length, 1);
  assert.equal(out.tag, "tag-latest");
  assert.deepEqual(out.rows.filter((r) => r.kind === "conversation").map((r) => r.id), ["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4", "u5", "a5"]);
  assert.ok(out.rows.filter((r) => r.kind === "conversation").length >= MIN_VISIBLE_MESSAGES);
  // Loading older history continues past the oldest page read.
  assert.deepEqual(out.timelinePage.olderCursor, { anchorId: "y", anchorSeq: 5 });
  assert.equal(out.timelinePage.returnedSegmentCount, 20);

  // With no older history, the page is just filtered.
  const alone = await fillFilteredTimeline({ rows: latest, timelinePage: { olderCursor: null } }, async () => assert.fail("no older page"), none, none, LABELS);
  assert.deepEqual(alone.rows, []);
  // Enough visible messages: no extra page is read.
  const enough = await fillFilteredTimeline({ rows: older, timelinePage: { olderCursor: { anchorId: "z", anchorSeq: 1 } } }, async () => assert.fail("no older page"), none, none, LABELS);
  assert.equal(enough.rows.length, older.length);
});

test("realtime timeline pushes for quiet threads become refetch signals", () => {
  const quiet = new Set(["thr_chief"]);
  const push = (threadId) => JSON.stringify({ type: "thread-timeline", target: { kind: "thread-timeline", threadId, segmentLimit: null, deferContent: true }, timeline: { tag: "t", rows: [{ id: "x" }] } });
  const rewritten = JSON.parse(quietRealtimeMessage(push("thr_chief"), quiet));
  assert.equal(rewritten.timeline, null);
  assert.equal(rewritten.target.threadId, "thr_chief");
  assert.equal(quietRealtimeMessage(push("thr_other"), quiet), null);
  assert.equal(quietRealtimeMessage(JSON.stringify({ type: "pong" }), quiet), null);
  assert.equal(quietRealtimeMessage("not json \"thread-timeline\"", quiet), null);
});

test("the Chief takes its own team traffic hidden and briefs its turns; an old office stays as it was", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  const archived = [];
  const queued = new Map();
  const timelines = new Map();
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
        archive: async ({ threadId }) => {
          archived.push(threadId);
          const th = threads.get(threadId);
          if (th) threads.set(threadId, { ...th, archivedAt: Date.now() });
        },
        timeline: async ({ threadId }) => ({ rows: timelines.get(threadId) ?? [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [{ seq: 10 }] },
        promptHistory: async () => [],
        queuedMessages: {
          list: async ({ threadId }) => queued.get(threadId) ?? [],
          delete: async ({ threadId, queuedMessageId }) => {
            queued.set(threadId, (queued.get(threadId) ?? []).filter((m) => m.id !== queuedMessageId));
          },
        },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["officeThreadId", "thr_chief_office"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const cli = (argv, threadId) => host.harness.behavior.runCli(argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const r = await cli(argv, threadId);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const rpc = (method, input) => host.harness.behavior.callRpc(method, input);
  const hidden = (entry, text) => {
    assert.equal(entry.threadId, "thr_chief");
    assert.equal(entry.input[0].text, CHIEF_LABEL);
    assert.notEqual(entry.input[0].visibility, "agent-only");
    for (const b of entry.input.slice(1)) assert.equal(b.visibility, "agent-only");
    if (text) assert.match(entry.input.slice(1).map((b) => b.text).join("\n"), text);
  };
  threads.set("thr_bench", makeThreadResponse({ id: "thr_bench", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'bench'").run("thr_bench");

  // An old Chief's office thread left from before (archived) is never routed to or touched.
  threads.set("thr_chief_office", { ...threads.get("thr_chief_office"), archivedAt: 1 });

  // Every address for the Chief reaches the Chief's own thread, hidden from the user.
  await ok(["ask", "chief", "Result with no goal"], "thr_bench");
  hidden(sent.at(-1), /Result with no goal/);
  assert.equal(sent.at(-1).senderThreadId, "thr_bench");
  // "office" is no longer an address.
  const beforeAlias = sent.length;
  assert.notEqual((await cli(["ask", "office", "No offices"], "thr_bench")).exitCode, 0);
  assert.equal(sent.length, beforeAlias);
  await ok(["report", "--now", "Desk report with no goal"], "thr_bench");
  hidden(sent.at(-1), /\[chief inbox\][\s\S]*Desk report with no goal/);
  // The Chief's own messages go out from its thread, and replies come back to "chief".
  await ok(["ask", "@bench", "Check this"], "thr_chief");
  assert.equal(sent.at(-1).threadId, "thr_bench");
  assert.equal(sent.at(-1).senderThreadId, "thr_chief");
  assert.match(sent.at(-1).input[0].text, /reply: `bb bbot ask chief/);
  assert.equal(spawned.some((s) => s.pluginMetadata?.role === "office"), false, "no Chief's office is opened");

  // The Chief's thread accepts the user's messages and hidden team messages; a raw agent
  // message is rewrapped and redelivered to the Chief, hidden.
  const hook = host.harness.inspection.registrations.hooks["message.dispatch"];
  const block = (text) => [{ type: "text", text, mentions: [] }];
  const attempt = (initiator, senderThreadId, blocks) =>
    hook(makeMessageDispatchHookContext({ thread: { id: "thr_chief" }, initiator, senderThreadId, input: { blocks } }));
  assert.equal((await attempt("user", null, block("What needs me?"))).action, "proceed");
  assert.equal((await attempt("agent", "thr_relay", sent.find((s) => s.threadId === "thr_chief").input)).action, "proceed");
  assert.equal((await attempt("agent", "thr_bench", block("Raw bb thread tell"))).action, "reject");
  const service = host.harness.behavior.runService("team-redirects");
  const isRaw = (s) => s.threadId === "thr_chief" && s.input.some((b) => b.text === "Raw bb thread tell");
  for (let i = 0; i < 50 && !sent.some(isRaw); i++) await new Promise((r) => setTimeout(r, 10));
  service.controller.abort();
  await service.done;
  hidden(sent.find(isRaw), /Raw bb thread tell/);

  // The Chief is a quiet thread: its team turns are hidden; `bb bbot brief` shows one.
  const state = await rpc("lead_quiet_state", { threadId: "thr_chief" });
  assert.equal(state.enabled, true);
  assert.equal(state.isLead, true);
  assert.ok(state.leadThreadIds.includes("thr_chief"));
  timelines.set("thr_chief", [...userTurn(1), ...teamTurn(2)]);
  assert.match(await ok(["brief"], "thr_chief"), /shown to the user/);
  const briefed = await rpc("lead_quiet_state", { threadId: null });
  assert.ok(briefed.briefedTurnIds.includes("t2"));
  assert.ok(briefed.briefedUserRowIds.includes("m2"));
  const kept = filterLeadTimelineRows(timelines.get("thr_chief"), new Set(briefed.briefedUserRowIds), new Set(briefed.briefedTurnIds), briefed.labels);
  assert.deepEqual(kept.map((r) => r.id), ["u1", "w1", "a1", "a2"]);

  // The old office was never sent anything, and archiving events for it change nothing:
  // it is not retired, restored, unarchived or recreated.
  assert.equal(sent.some((m) => m.threadId === "thr_chief_office"), false);
  const before = spawned.length;
  await host.harness.behavior.emitThreadEvent("thread.archived", { thread: threads.get("thr_chief_office") });
  await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: threads.get("thr_chief_office") });
  assert.equal(sent.some((m) => m.threadId === "thr_chief_office"), false);
  assert.equal(archived.includes("thr_chief_office"), false);
  assert.equal(spawned.length, before);
});
