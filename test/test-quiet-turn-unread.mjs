import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");
import { isAgentTeamSectionThread, isThreadUnread, quietTurnReadDecision } from "../src/quiet-turns.ts";

const GOAL_LABEL = "Team update for this goal";
const CHIEF_LABEL = "Team update for the Chief";
const LABELS = [GOAL_LABEL, CHIEF_LABEL];
const none = new Set();

const userTurn = (n, baseTs, text = `user question ${n}`) => [
  { id: `u${n}`, kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text, turnId: `t${n}`, createdAt: baseTs },
  { id: `w${n}`, kind: "turn", turnId: `t${n}`, createdAt: baseTs + 10, completedAt: baseTs + 40 },
  { id: `a${n}`, kind: "conversation", role: "assistant", text: `answer ${n}`, turnId: `t${n}`, createdAt: baseTs + 50 },
];

const teamTurn = (n, baseTs, label = GOAL_LABEL) => [
  { id: `m${n}`, kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: `[bb message from thread:thr_relay]\n\n${label}`, turnId: `t${n}`, createdAt: baseTs },
  { id: `w${n}`, kind: "turn", turnId: `t${n}`, createdAt: baseTs + 10, completedAt: baseTs + 40 },
  { id: `a${n}`, kind: "conversation", role: "assistant", text: `routine ${n}`, turnId: `t${n}`, createdAt: baseTs + 50 },
];

test("quietTurnReadDecision: classifies quiet, visible, briefed, mixed, and pre-existing unread turns", () => {
  const readUserThenQuiet = [...userTurn(1, 1000), ...teamTurn(2, 2000)];
  // User read t1 (lastReadAt = 1500 >= 1050), then quiet team turn t2 ran at 2000..2050.
  assert.equal(quietTurnReadDecision({
    rows: readUserThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "mark-read");

  // Exact timestamp equality on visible row counts as read.
  assert.equal(quietTurnReadDecision({
    rows: readUserThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1050,
    hasOlderPages: false,
  }), "mark-read");

  // User never read t1's reply (1050 > 1000): quiet turn t2 must NOT clear unread.
  assert.equal(quietTurnReadDecision({
    rows: readUserThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1000,
    hasOlderPages: false,
  }), "keep-unread");

  // Explicitly marked unread (lastReadAt: null) stays unread.
  assert.equal(quietTurnReadDecision({
    rows: readUserThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: null,
    hasOlderPages: false,
  }), "keep-unread");

  // Latest turn is user-started -> stays unread.
  assert.equal(quietTurnReadDecision({
    rows: [...teamTurn(1, 1000), ...userTurn(2, 2000)],
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 2000,
    hasOlderPages: false,
  }), "keep-unread");

  // Latest turn is a briefed team turn (by turnId or userRowId) -> stays unread.
  assert.equal(quietTurnReadDecision({
    rows: readUserThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: new Set(["t2"]),
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "keep-unread");
  assert.equal(quietTurnReadDecision({
    rows: readUserThenQuiet,
    briefedUserRowIds: new Set(["m2"]),
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "keep-unread");

  // Earlier briefed turn is still unread (2050 > 1500), followed by quiet turn t3 -> stays unread.
  const briefedThenQuiet = [...userTurn(1, 1000), ...teamTurn(2, 2000), ...teamTurn(3, 3000)];
  assert.equal(quietTurnReadDecision({
    rows: briefedThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: new Set(["t2"]),
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "keep-unread");
  // Once the user reads the briefed turn (lastReadAt = 2500 >= 2050), quiet turn t3 marks read.
  assert.equal(quietTurnReadDecision({
    rows: briefedThenQuiet,
    briefedUserRowIds: none,
    briefedTurnIds: new Set(["t2"]),
    labels: LABELS,
    lastReadAt: 2500,
    hasOlderPages: false,
  }), "mark-read");

  // Mixed turn (team message + user message in the same turnId, either order) -> stays unread.
  const mixed = [
    { id: "m1", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: CHIEF_LABEL, turnId: "t1", createdAt: 2000 },
    { id: "u1", kind: "conversation", role: "user", initiator: "user", senderThreadId: null, text: "also check this", turnId: "t1", createdAt: 2005 },
    { id: "a1", kind: "conversation", role: "assistant", text: "Done.", turnId: "t1", createdAt: 2050 },
  ];
  assert.equal(quietTurnReadDecision({
    rows: mixed,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "keep-unread");
  assert.equal(quietTurnReadDecision({
    rows: [mixed[1], mixed[0], mixed[2]],
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "keep-unread");
});

test("quietTurnReadDecision: requests older pages until past lastReadAt or a visible unread row appears", () => {
  const latestQuietOnly = [...teamTurn(3, 3000), ...teamTurn(4, 4000)];
  // Oldest loaded turn starts at 3000 > lastReadAt 1500, and older pages exist -> need-older.
  assert.equal(quietTurnReadDecision({
    rows: latestQuietOnly,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: true,
  }), "need-older");
  // Same rows with no older pages -> mark-read.
  assert.equal(quietTurnReadDecision({
    rows: latestQuietOnly,
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: false,
  }), "mark-read");
  // Leading orphan assistant row from a split turn past lastReadAt -> need-older.
  assert.equal(quietTurnReadDecision({
    rows: [
      { id: "a_orphan", kind: "conversation", role: "assistant", text: "maybe visible", turnId: "t0", createdAt: 1800 },
      ...teamTurn(3, 3000),
    ],
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: true,
  }), "need-older");
  // Leading team turn whose start is <= lastReadAt (1400) but reply is > lastReadAt (1600):
  // could be a split mixed turn if older page exists -> need-older.
  assert.equal(quietTurnReadDecision({
    rows: [
      { id: "m2", kind: "conversation", role: "user", initiator: "agent", senderThreadId: "thr_relay", text: GOAL_LABEL, turnId: "t2", createdAt: 1400 },
      { id: "a2", kind: "conversation", role: "assistant", text: "split reply", turnId: "t2", createdAt: 1600 },
      ...teamTurn(3, 3000),
    ],
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: true,
  }), "need-older");
  // Once older page reaches a user turn starting <= lastReadAt with no unread visible rows -> mark-read.
  assert.equal(quietTurnReadDecision({
    rows: [...userTurn(1, 1000), ...latestQuietOnly],
    briefedUserRowIds: none,
    briefedTurnIds: none,
    labels: LABELS,
    lastReadAt: 1500,
    hasOlderPages: true,
  }), "mark-read");
});

test("quiet hidden turns mark Chief and goal leads read without clearing real unread replies", async (t) => {
  const threads = new Map();
  const timelines = new Map(); // threadId -> array of pages (newest last: pages[pages.length - 1] is latest)
  const spawned = [];
  const markedRead = [];
  let onTimelineRead = null;

  const setThread = (id, patch) => {
    const prev = threads.get(id) ?? makeThreadResponse({ id, status: "idle" });
    const next = { ...prev, ...patch };
    threads.set(id, next);
    return next;
  };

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
        send: async () => {},
        update: async () => {},
        updatePluginMetadata: async () => {},
        archive: async () => {},
        markRead: async ({ threadId }) => {
          markedRead.push(threadId);
          const th = threads.get(threadId);
          if (th) {
            const readAt = Math.max(th.latestAttentionAt, th.lastReadAt ?? 0) + 1;
            threads.set(threadId, { ...th, lastReadAt: readAt });
            return { ...th, lastReadAt: readAt };
          }
          return makeThreadResponse({ id: threadId, status: "idle" });
        },
        timeline: async ({ threadId, beforeAnchorId }) => {
          if (onTimelineRead) await onTimelineRead({ threadId, beforeAnchorId });
          const pages = timelines.get(threadId) ?? [[]];
          let idx = pages.length - 1;
          if (beforeAnchorId) {
            const m = /^page_(\d+)$/.exec(beforeAnchorId);
            idx = m ? Number(m[1]) : -1;
          }
          if (idx < 0 || idx >= pages.length) {
            return { rows: [], timelinePage: { olderCursor: null } };
          }
          return {
            rows: pages[idx],
            timelinePage: {
              olderCursor: idx > 0 ? { anchorId: `page_${idx - 1}`, anchorSeq: idx } : null,
            },
          };
        },
        events: { list: async () => [{ seq: 10 }] },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    setThread(id, { status: "idle", lastReadAt: 1500, latestAttentionAt: 1050 });
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  setThread("thr_bench", { status: "idle", lastReadAt: 1500, latestAttentionAt: 1050 });
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'bench'").run("thr_bench");

  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const runTurn = async (threadId, newAttentionAt, lastAssistantText = "Done.") => {
    const before = setThread(threadId, { status: "active" });
    await host.harness.behavior.emitThreadEvent("thread.active", { thread: before });
    const after = setThread(threadId, { status: "idle", latestAttentionAt: newAttentionAt });
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: after, lastAssistantText });
    return threads.get(threadId);
  };

  const added = await ok(["goal", "add", "Keep dots clean", "--title", "Keep dots clean"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];
  setThread(lead, { lastReadAt: 1500, latestAttentionAt: 1050 });

  // 1. Chief: hidden team turn marks thread read.
  timelines.set("thr_chief", [[...userTurn(1, 1000), ...teamTurn(2, 2000, CHIEF_LABEL)]]);
  markedRead.length = 0;
  let chiefAfter = await runTurn("thr_chief", 2060, "routine 2");
  assert.deepEqual(markedRead, ["thr_chief"]);
  assert.ok(chiefAfter.lastReadAt >= chiefAfter.latestAttentionAt);

  // 2. Chief: user-started turn stays unread.
  timelines.set("thr_chief", [[...userTurn(1, 1000), ...teamTurn(2, 2000, CHIEF_LABEL), ...userTurn(3, 3000)]]);
  markedRead.length = 0;
  chiefAfter = await runTurn("thr_chief", 3060, "answer 3");
  assert.deepEqual(markedRead, []);
  assert.ok(chiefAfter.lastReadAt < chiefAfter.latestAttentionAt);

  // 3. Chief: hidden team turn while user's t3 reply is still unread does NOT clear unread.
  timelines.set("thr_chief", [[
    ...userTurn(1, 1000),
    ...teamTurn(2, 2000, CHIEF_LABEL),
    ...userTurn(3, 3000),
    ...teamTurn(4, 4000, CHIEF_LABEL),
  ]]);
  markedRead.length = 0;
  chiefAfter = await runTurn("thr_chief", 4060, "routine 4");
  assert.deepEqual(markedRead, []);
  assert.ok(chiefAfter.lastReadAt < chiefAfter.latestAttentionAt);

  // 4. Chief: after user reads t3 (lastReadAt = 4100), a new hidden team turn t5 marks read.
  setThread("thr_chief", { lastReadAt: 4100 });
  timelines.set("thr_chief", [[
    ...userTurn(1, 1000),
    ...teamTurn(2, 2000, CHIEF_LABEL),
    ...userTurn(3, 3000),
    ...teamTurn(4, 4000, CHIEF_LABEL),
    ...teamTurn(5, 5000, CHIEF_LABEL),
  ]]);
  markedRead.length = 0;
  chiefAfter = await runTurn("thr_chief", 5060, "routine 5");
  assert.deepEqual(markedRead, ["thr_chief"]);
  assert.ok(chiefAfter.lastReadAt >= chiefAfter.latestAttentionAt);

  // 5. Chief: briefed team turn stays unread, and a following quiet turn preserves that unread dot.
  timelines.set("thr_chief", [[
    ...userTurn(3, 3000),
    ...teamTurn(6, 6000, CHIEF_LABEL),
  ]]);
  await ok(["brief"], "thr_chief");
  markedRead.length = 0;
  chiefAfter = await runTurn("thr_chief", 6060, "Briefing you now.");
  assert.deepEqual(markedRead, []);
  assert.ok(chiefAfter.lastReadAt < chiefAfter.latestAttentionAt);

  timelines.set("thr_chief", [[
    ...userTurn(3, 3000),
    ...teamTurn(6, 6000, CHIEF_LABEL),
    ...teamTurn(7, 7000, CHIEF_LABEL),
  ]]);
  markedRead.length = 0;
  chiefAfter = await runTurn("thr_chief", 7060, "routine 7");
  assert.deepEqual(markedRead, []);
  assert.ok(chiefAfter.lastReadAt < chiefAfter.latestAttentionAt);

  // 6. Chief: explicitly marked unread (lastReadAt: null) stays unread across quiet turns.
  setThread("thr_chief", { lastReadAt: null, latestAttentionAt: 7060 });
  timelines.set("thr_chief", [[...userTurn(1, 1000), ...teamTurn(8, 8000, CHIEF_LABEL)]]);
  markedRead.length = 0;
  await runTurn("thr_chief", 8060, "routine 8");
  assert.deepEqual(markedRead, []);

  // 7. Goal lead: hidden team turn marks read; `approval ask` turn stays unread; later quiet turn keeps it unread.
  timelines.set(lead, [[...userTurn(1, 1000), ...teamTurn(2, 2000, GOAL_LABEL)]]);
  markedRead.length = 0;
  let leadAfter = await runTurn(lead, 2060, "routine 2");
  assert.deepEqual(markedRead, [lead]);
  assert.ok(leadAfter.lastReadAt >= leadAfter.latestAttentionAt);

  await ok(["add", "Ship config", "--name", "ship-cfg", "--goal", `O-${goalId}`, "--for-user", "Ship the config."], lead);
  live.prepare(`UPDATE tasks SET status = 'running', thread_id = 'thr_worker' WHERE id = 'ship-cfg'`).run();
  setThread("thr_worker", { status: "active" });
  await ok(["approval", "request", "ship config to prod", "--details", "Details"], "thr_worker");
  const approvalId = live.prepare("SELECT id FROM approvals ORDER BY id DESC LIMIT 1").get().id;

  timelines.set(lead, [[
    ...userTurn(1, 1000),
    ...teamTurn(2, 2000, GOAL_LABEL),
    ...teamTurn(3, 3000, GOAL_LABEL),
  ]]);
  await ok(["approval", "ask", `A-${approvalId}`], lead);
  markedRead.length = 0;
  leadAfter = await runTurn(lead, 3060, "Need your approval to ship config to prod.");
  assert.deepEqual(markedRead, []);
  assert.ok(leadAfter.lastReadAt < leadAfter.latestAttentionAt);

  // Paginated check: unread approval turn lives on an older page behind a page of quiet turns.
  timelines.set(lead, [
    [...userTurn(1, 1000), ...teamTurn(3, 3000, GOAL_LABEL)],
    [...teamTurn(4, 4000, GOAL_LABEL), ...teamTurn(5, 5000, GOAL_LABEL)],
  ]);
  markedRead.length = 0;
  leadAfter = await runTurn(lead, 5060, "routine 5");
  assert.deepEqual(markedRead, []);

  // After user reads the approval (lastReadAt = 5100), a quiet turn across pages marks read.
  setThread(lead, { lastReadAt: 5100 });
  timelines.set(lead, [
    [...userTurn(1, 1000), ...teamTurn(3, 3000, GOAL_LABEL)],
    [...teamTurn(4, 4000, GOAL_LABEL), ...teamTurn(5, 5000, GOAL_LABEL), ...teamTurn(6, 6000, GOAL_LABEL)],
  ]);
  markedRead.length = 0;
  leadAfter = await runTurn(lead, 6060, "routine 6");
  assert.deepEqual(markedRead, [lead]);

  // 8. Plugin reload (no preTurnAttention in memory): still preserves unread visible turn and clears quiet turn after read.
  host = await host.harness.lifecycle.reload(plugin);
  setThread(lead, { lastReadAt: 2500, latestAttentionAt: 3060 });
  timelines.set(lead, [
    [...userTurn(1, 1000), ...teamTurn(3, 3000, GOAL_LABEL)],
    [...teamTurn(7, 7000, GOAL_LABEL)],
  ]);
  markedRead.length = 0;
  // Emit only thread.idle (no preceding thread.active) to simulate reload mid-turn.
  setThread(lead, { status: "idle", latestAttentionAt: 7060 });
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead), lastAssistantText: "routine 7" });
  assert.deepEqual(markedRead, []);

  // Now with lastReadAt past the briefed turn, still marks read even without thread.active.
  setThread(lead, { lastReadAt: 4000, latestAttentionAt: 7160 });
  markedRead.length = 0;
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead), lastAssistantText: "routine 7" });
  assert.deepEqual(markedRead, [lead]);

  // 9. More than 10 pages of quiet turns since lastReadAt: preTurnWasRead fallback still clears unread.
  setThread(lead, { lastReadAt: 8000, latestAttentionAt: 7160 });
  timelines.set(lead, Array.from({ length: 12 }, (_, idx) => teamTurn(20 + idx, 9000 + idx * 100, GOAL_LABEL)));
  markedRead.length = 0;
  await runTurn(lead, 10500, "routine 31");
  assert.deepEqual(markedRead, [lead]);

  // 10. Met goal lead still marks quiet turns read; dropped goal lead does not; desks always mark read.
  host.bb.storage.database().prepare("UPDATE goals SET status = 'met', note = 'Done' WHERE id = ?").run(goalId);
  setThread(lead, { lastReadAt: 10600, latestAttentionAt: 10500 });
  timelines.set(lead, [[...userTurn(1, 1000), ...teamTurn(40, 11000, GOAL_LABEL)]]);
  markedRead.length = 0;
  await runTurn(lead, 11060, "routine 40");
  assert.deepEqual(markedRead, [lead]);

  host.bb.storage.database().prepare("UPDATE goals SET status = 'dropped', note = 'Dropped' WHERE id = ?").run(goalId);
  setThread(lead, { lastReadAt: 11100, latestAttentionAt: 11060 });
  timelines.set(lead, [[...userTurn(1, 1000), ...teamTurn(41, 12000, GOAL_LABEL)]]);
  markedRead.length = 0;
  await runTurn(lead, 12060, "routine 41");
  assert.deepEqual(markedRead, []);

  setThread("thr_bench", { lastReadAt: 1500, latestAttentionAt: 1050 });
  timelines.set("thr_bench", [[...teamTurn(42, 12500, GOAL_LABEL)]]);
  markedRead.length = 0;
  let deskAfter = await runTurn("thr_bench", 12560, "routine 42");
  assert.deepEqual(markedRead, ["thr_bench"]);
  assert.ok(deskAfter.lastReadAt >= deskAfter.latestAttentionAt);

  // Desk with lastReadAt: null is also marked read, and an already-read desk skips redundant markRead.
  setThread("thr_bench", { lastReadAt: null, latestAttentionAt: 12560 });
  markedRead.length = 0;
  deskAfter = await runTurn("thr_bench", 12600, "routine 42b");
  assert.deepEqual(markedRead, ["thr_bench"]);
  assert.ok(deskAfter.lastReadAt >= deskAfter.latestAttentionAt);

  setThread("thr_bench", { lastReadAt: 13000, latestAttentionAt: 12600 });
  markedRead.length = 0;
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get("thr_bench"), lastAssistantText: "already read" });
  assert.deepEqual(markedRead, []);

  // 11. teamMessages: "show" keeps all team turns unread on Chief, while desks/jobs/reviews still mark read.
  await host.harness.behavior.setSettings({ teamMessages: "show" });
  setThread("thr_chief", { lastReadAt: 12500, latestAttentionAt: 12000 });
  timelines.set("thr_chief", [[...userTurn(1, 1000), ...teamTurn(43, 13000, CHIEF_LABEL)]]);
  markedRead.length = 0;
  await runTurn("thr_chief", 13060, "routine 43");
  assert.deepEqual(markedRead, []);

  setThread("thr_bench", { lastReadAt: 12500, latestAttentionAt: 12000 });
  markedRead.length = 0;
  await runTurn("thr_bench", 13060, "desk reply while teamMessages=show");
  assert.deepEqual(markedRead, ["thr_bench"]);

  // Worker job, critic review, section thread, and desk child mark read on idle and failed; unrelated threads do not.
  host.bb.storage.database().prepare("INSERT OR REPLACE INTO strings (key, value) VALUES ('teamSectionId', 'sec_team')").run();
  host.bb.storage.database().prepare("UPDATE tasks SET status = 'review', reviewer_thread_id = 'thr_reviewer' WHERE id = 'ship-cfg'").run();
  setThread("thr_worker", { lastReadAt: 1000, latestAttentionAt: 1000, parentThreadId: "thr_bench" });
  markedRead.length = 0;
  await runTurn("thr_worker", 13100, "job turn done");
  assert.deepEqual(markedRead, ["thr_worker"]);

  setThread("thr_reviewer", { lastReadAt: null, latestAttentionAt: 13200, parentThreadId: "thr_bench" });
  markedRead.length = 0;
  await runTurn("thr_reviewer", 13250, "review done");
  assert.deepEqual(markedRead, ["thr_reviewer"]);

  setThread("thr_in_section", { lastReadAt: 1000, latestAttentionAt: 1000, sectionId: "sec_team" });
  markedRead.length = 0;
  await runTurn("thr_in_section", 13300, "section turn");
  assert.deepEqual(markedRead, ["thr_in_section"]);

  setThread("thr_desk_child", { lastReadAt: 1000, latestAttentionAt: 1000, parentThreadId: "thr_bench" });
  markedRead.length = 0;
  setThread("thr_desk_child", { status: "error", latestAttentionAt: 13350 });
  await host.harness.behavior.emitThreadEvent("thread.failed", { thread: threads.get("thr_desk_child"), error: "boom" });
  assert.deepEqual(markedRead, ["thr_desk_child"]);

  // Nested descendant under a desk job still belongs to bbot and marks read.
  setThread("thr_example_grandchild", { lastReadAt: 1000, latestAttentionAt: 1000, parentThreadId: "thr_worker" });
  markedRead.length = 0;
  await runTurn("thr_example_grandchild", 13380, "nested sub-job turn");
  assert.deepEqual(markedRead, ["thr_example_grandchild"]);

  // An adopted personal-section thread (role=worker, no desk ancestor, outside bbot) stays unread on idle and failed.
  setThread("thr_adopted", { title: "Personal task", sectionId: "sec_personal", parentThreadId: null, status: "active", lastReadAt: 1000, latestAttentionAt: 1000 });
  await ok(["adopt", "--thread", "thr_adopted"], "thr_chief");
  markedRead.length = 0;
  let adoptedAfter = await runTurn("thr_adopted", 13390, "adopted personal reply");
  assert.deepEqual(markedRead, []);
  assert.equal(adoptedAfter.lastReadAt, 1000);
  setThread("thr_adopted", { status: "error", latestAttentionAt: 13395 });
  await host.harness.behavior.emitThreadEvent("thread.failed", { thread: threads.get("thr_adopted"), error: "failed" });
  assert.deepEqual(markedRead, []);
  assert.equal(threads.get("thr_adopted").lastReadAt, 1000);

  setThread("thr_adopted_child", { sectionId: null, parentThreadId: "thr_adopted", lastReadAt: 1000, latestAttentionAt: 1000 });
  markedRead.length = 0;
  await runTurn("thr_adopted_child", 13398, "child of personal thread");
  assert.deepEqual(markedRead, []);

  setThread("thr_general", { lastReadAt: 1000, latestAttentionAt: 1000 });
  markedRead.length = 0;
  await runTurn("thr_general", 13400, "regular thread");
  assert.deepEqual(markedRead, []);
  await host.harness.behavior.setSettings({ teamMessages: "hide" });

  // 12. Race guard: if latestAttentionAt advances or user marks unread while timeline() is in flight, skip markRead.
  setThread("thr_chief", { lastReadAt: 13500, latestAttentionAt: 13060 });
  timelines.set("thr_chief", [[...userTurn(1, 1000), ...teamTurn(44, 14000, CHIEF_LABEL)]]);
  onTimelineRead = async () => {
    setThread("thr_chief", { latestAttentionAt: 14500 });
  };
  markedRead.length = 0;
  await runTurn("thr_chief", 14060, "routine 44");
  assert.deepEqual(markedRead, []);

  setThread("thr_chief", { lastReadAt: 14600, latestAttentionAt: 14500 });
  timelines.set("thr_chief", [[...userTurn(1, 1000), ...teamTurn(45, 15000, CHIEF_LABEL)]]);
  onTimelineRead = async () => {
    setThread("thr_chief", { lastReadAt: null });
  };
  markedRead.length = 0;
  await runTurn("thr_chief", 15060, "routine 45");
  assert.deepEqual(markedRead, []);
  onTimelineRead = null;
});

test("isThreadUnread and isAgentTeamSectionThread classify desks, section threads, desk ancestry, and out-of-section threads", () => {
  assert.equal(isThreadUnread({ lastReadAt: null, latestAttentionAt: 100 }), true);
  assert.equal(isThreadUnread({ lastReadAt: 99, latestAttentionAt: 100 }), true);
  assert.equal(isThreadUnread({ lastReadAt: 100, latestAttentionAt: 100 }), false);
  assert.equal(isThreadUnread({ lastReadAt: 101, latestAttentionAt: 100 }), false);

  const base = {
    chiefThreadId: "thr_chief",
    relayThreadId: "thr_relay",
    teamSectionId: "sec_team",
    deskThreadIds: new Set(["thr_ops", "thr_critic"]),
    isGoalLead: false,
    taskRole: null,
  };
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_ops" }), true);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_job", parentThreadId: "thr_ops", taskRole: "worker" }), true);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_rev", parentThreadId: "thr_critic", taskRole: "reviewer" }), true);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_example_grandchild", parentThreadId: "thr_job", ancestorThreadIds: ["thr_job", "thr_ops"], taskRole: "worker" }), true);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_sec_child", parentThreadId: "thr_other", ancestorThreadIds: ["thr_other"], ancestorSectionIds: ["sec_team"] }), true);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_other", sectionId: "sec_team" }), true);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_child", parentThreadId: "thr_critic" }), true);
  // Out-of-section worker/reviewer (e.g., adopted personal thread) must NOT match by role alone.
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_adopted", sectionId: "sec_personal", parentThreadId: null, taskRole: "worker" }), false);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_out_rev", sectionId: null, parentThreadId: null, taskRole: "reviewer" }), false);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_chief", sectionId: "sec_team" }), false);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_relay", sectionId: "sec_team" }), false);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_lead", isGoalLead: true, sectionId: "sec_team" }), false);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_coord", taskRole: "coordinator", sectionId: "sec_team" }), false);
  assert.equal(isAgentTeamSectionThread({ ...base, threadId: "thr_general" }), false);
});

test("dispatcher startup clears pre-existing unread dots on bbot desks, jobs, and reviews without touching Chief, leads, or adopted out-of-section threads", async (t) => {
  const threads = new Map();
  const markedRead = [];
  const setThread = (id, patch) => {
    const prev = threads.get(id) ?? makeThreadResponse({ id, status: "idle" });
    const next = { ...prev, ...patch };
    threads.set(id, next);
    return next;
  };
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [] }] },
      providers: { list: async () => [] },
      threadSections: {
        list: async () => [{ id: "sec_team", name: "bbot" }],
        create: async () => ({ id: "sec_team", name: "bbot" }),
      },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        list: async ({ sectionId, archived }) =>
          [...threads.values()].filter((th) => {
            if (archived === false && (th.archivedAt !== null || th.deletedAt !== null)) return false;
            if (sectionId && th.sectionId !== sectionId) return false;
            return true;
          }),
        spawn: async (payload) => {
          const id = `thr_spawn_${threads.size + 1}`;
          return setThread(id, { title: payload.title, sectionId: payload.sectionId ?? null, lastReadAt: 5000, latestAttentionAt: 5000 });
        },
        send: async () => {},
        update: async () => {},
        updatePluginMetadata: async () => {},
        archive: async () => {},
        markRead: async ({ threadId }) => {
          markedRead.push(threadId);
          const th = threads.get(threadId);
          const readAt = Math.max(th?.latestAttentionAt ?? 0, th?.lastReadAt ?? 0) + 1;
          return setThread(threadId, { lastReadAt: readAt });
        },
        events: { list: async () => [] },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  db.prepare("INSERT INTO strings (key, value) VALUES ('chiefThreadId', 'thr_chief')").run();
  db.prepare("INSERT INTO strings (key, value) VALUES ('relayThreadId', 'thr_relay')").run();
  db.prepare("INSERT INTO strings (key, value) VALUES ('teamSectionId', 'sec_team')").run();
  setThread("thr_chief", { lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_relay", { lastReadAt: 1000, latestAttentionAt: 2000, visibility: "hidden" });
  setThread("thr_lead", { lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_general", { lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_adopted", { title: "Personal work", sectionId: "sec_personal", parentThreadId: null, lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_critic", { title: "@critic", sectionId: "sec_team", lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_research", { title: "@research", sectionId: "sec_team", lastReadAt: null, latestAttentionAt: 2000 });
  setThread("thr_ops", { title: "@ops", sectionId: "sec_team", lastReadAt: 3000, latestAttentionAt: 2000 });
  setThread("thr_job", { title: "fix-bug", parentThreadId: "thr_ops", lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_example_grandchild", { title: "sub-fix", parentThreadId: "thr_job", lastReadAt: 1000, latestAttentionAt: 2000 });
  setThread("thr_rev", { title: "review · fix-bug", parentThreadId: "thr_critic", lastReadAt: 1000, latestAttentionAt: 2000 });

  const now = Date.now();
  for (const s of db.prepare("SELECT handle FROM specialists").all()) {
    const id = s.handle === "critic" ? "thr_critic" : s.handle === "research" ? "thr_research" : s.handle === "ops" ? "thr_ops" : `thr_desk_${s.handle}`;
    if (!threads.has(id)) setThread(id, { title: `@${s.handle}`, sectionId: "sec_team", lastReadAt: 3000, latestAttentionAt: 2000 });
    db.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run(id, s.handle);
  }
  db.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at, goal_id)
    VALUES ('${fixtureId("o", 1)}', 1, 'goal', 'proj_test', 'Goal', '', 'running', 'normal', '[]', 'none', 'thr_lead', 1, ?, ?, 1)`).run(now, now);
  db.prepare(`INSERT INTO goals (id, text, criteria, title, status, plan_task_id, created_at, updated_at)
    VALUES (1, 'Goal', '', 'goal-one', 'open', '${fixtureId("o", 1)}', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, assignee, thread_id, reviewer_thread_id, position, created_at, updated_at)
    VALUES ('fix-bug', 2, 'task', 'proj_test', 'Fix bug', '', 'review', 'normal', '[]', 'agent', 'ops', 'thr_job', 'thr_rev', 2, ?, ?)`).run(now, now);

  host = await host.harness.lifecycle.reload(plugin);
  const adopted = await withReview(host, ["adopt", "--thread", "thr_adopted"], { threadId: "thr_chief", projectId: "proj_test" });
  assert.equal(adopted.exitCode, 0, adopted.stderr);

  const dispatcher = host.harness.behavior.runService("dispatcher");
  for (let i = 0; i < 120 && markedRead.length < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  dispatcher.controller.abort();
  await dispatcher.done;

  assert.deepEqual([...markedRead].sort(), ["thr_critic", "thr_example_grandchild", "thr_job", "thr_research", "thr_rev"]);
  assert.ok(threads.get("thr_critic").lastReadAt >= threads.get("thr_critic").latestAttentionAt);
  assert.ok(threads.get("thr_research").lastReadAt >= threads.get("thr_research").latestAttentionAt);
  assert.ok(threads.get("thr_job").lastReadAt >= threads.get("thr_job").latestAttentionAt);
  assert.ok(threads.get("thr_example_grandchild").lastReadAt >= threads.get("thr_example_grandchild").latestAttentionAt);
  assert.ok(threads.get("thr_rev").lastReadAt >= threads.get("thr_rev").latestAttentionAt);
  assert.equal(threads.get("thr_adopted").lastReadAt, 1000);
  assert.equal(threads.get("thr_chief").lastReadAt, 1000);
  assert.equal(threads.get("thr_lead").lastReadAt, 1000);
  assert.equal(threads.get("thr_general").lastReadAt, 1000);
});
