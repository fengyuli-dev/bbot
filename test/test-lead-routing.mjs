import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("a goal's team traffic goes to its lead, hidden from the user; old offices are left alone", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  const deletedRows = [];
  const archived = [];
  const queued = new Map();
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
        archive: async ({ threadId }) => { archived.push(threadId); },
        events: { list: async () => [] },
        promptHistory: async () => [],
        queuedMessages: {
          list: async ({ threadId }) => queued.get(threadId) ?? [],
          delete: async (row) => {
            deletedRows.push(row);
            queued.set(row.threadId, (queued.get(row.threadId) ?? []).filter((m) => m.id !== row.queuedMessageId));
          },
        },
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
    const result = await cli(argv, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const hidden = (entry, text) => {
    assert.equal(entry.input[0].text, "Team update for this goal");
    assert.notEqual(entry.input[0].visibility, "agent-only");
    assert.equal(entry.input[1].visibility, "agent-only");
    assert.match(entry.input[1].text, /^\[team message\] /);
    if (text) assert.match(entry.input.slice(1).map((b) => b.text).join("\n"), text);
  };

  // New goals are user-facing by default, and no office opens for them.
  const added = await ok(["goal", "add", "Ship the new setup", "--title", "Ship the new setup"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  assert.equal(live.prepare("SELECT level, office_thread_id FROM goals WHERE id = ?").get(goalId).level, "user-facing");
  assert.equal(live.prepare("SELECT office_thread_id FROM goals WHERE id = ?").get(goalId).office_thread_id, null);
  const lead = added.match(/@thread:(\S+)/)[1];
  assert.equal(spawned.some((s) => s.pluginMetadata?.role === "goal-office"), false);

  await ok(["add", "Candidate benchmark", "--name", "candidate-run"]);
  live.prepare(`UPDATE tasks SET goal_id = ?, parent_id = ?, status = 'running', thread_id = 'thr_candidate'
    WHERE id = 'candidate-run'`).run(goalId, `o-${goalId}`);
  threads.set("thr_candidate", makeThreadResponse({ id: "thr_candidate", status: "active" }));
  threads.set("thr_bench", makeThreadResponse({ id: "thr_bench", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'bench'").run("thr_bench");

  // ask O-n from the Chief, a job's "ask chief", and a desk's --goal message all reach the lead.
  await ok(["ask", `O-${goalId}`, "Follow this job"], "thr_chief");
  assert.equal(sent.at(-1).threadId, lead);
  assert.equal(sent.at(-1).senderThreadId, "thr_chief");
  hidden(sent.at(-1), /Follow this job/);
  // Messages from members reach the lead at once, hidden; only progress reports wait in the
  // goal mailbox and arrive as one hidden digest (--now sends it at once).
  const before = sent.length;
  await ok(["ask", "chief", "Candidate follow-up needed?"], "thr_candidate");
  await ok(["ask", "chief", "--goal", `O-${goalId}`, "Gate result"], "thr_bench");
  assert.equal(sent.slice(before).filter((s) => s.threadId === lead).length, 2);
  await ok(["report", "--progress", "Benchmark still running"], "thr_candidate");
  assert.equal(sent.slice(before).filter((s) => s.threadId === lead).length, 2, "a report waits for the digest");
  assert.ok(live.prepare("SELECT COUNT(*) n FROM chief_inbox WHERE recipient = ?").get(`goal:${goalId}`).n >= 1);
  await ok(["report", "--progress", "--now", "Checking benchmark logs"], "thr_candidate");
  assert.equal(sent.at(-1).threadId, lead);
  hidden(sent.at(-1), /\[goal inbox\][\s\S]*Benchmark still running[\s\S]*Checking benchmark logs/);
  // The lead's own messages go out from the lead, with replies addressed to O-n.
  await ok(["ask", "@bench", "Follow through on this goal"], lead);
  assert.equal(sent.at(-1).threadId, "thr_bench");
  assert.equal(sent.at(-1).senderThreadId, lead);
  assert.match(sent.at(-1).input[0].text, new RegExp(`reply: \`bb bbot ask O-${goalId}`));
  // Approval requests for the goal's jobs reach the lead.
  await ok(["approval", "request", "change the production deployment", "--details", "Example"], "thr_candidate");
  const isApproval = (s) => s.threadId === lead && s.input.some((b) => /change the production deployment/.test(b.text));
  for (let i = 0; i < 50 && !sent.some(isApproval); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  hidden(sent.find(isApproval), /change the production deployment/);
  // The Chief's own traffic reaches the Chief, hidden the same way.
  await ok(["ask", "chief", "Here is a result with no goal"], "thr_bench");
  assert.equal(sent.at(-1).threadId, "thr_chief");
  assert.equal(sent.at(-1).input[0].text, "Team update for the Chief");
  assert.equal(sent.at(-1).input[1].visibility, "agent-only");

  // The lead accepts the user's messages and hidden team messages; other agent
  // messages are rewrapped and delivered to the same lead, hidden.
  const hook = host.harness.inspection.registrations.hooks["message.dispatch"];
  const block = (text) => [{ type: "text", text, mentions: [] }];
  const attempt = (id, initiator, senderThreadId, blocks, queuedMessages) =>
    hook(makeMessageDispatchHookContext({ thread: { id }, initiator, senderThreadId, input: { blocks }, queuedMessages }));
  assert.equal((await attempt(lead, "user", null, block("How is it going?"))).action, "proceed");
  assert.equal((await attempt(lead, "agent", "thr_relay", sent.find((s) => s.threadId === lead).input)).action, "proceed");
  const raw = block("Raw bb thread tell from a job");
  assert.equal((await attempt(lead, "agent", "thr_candidate", raw)).action, "reject");
  const service = host.harness.behavior.runService("team-redirects");
  for (let i = 0; i < 50 && !sent.some((s) => s.threadId === lead && s.input.some((b) => b.text === raw[0].text)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  service.controller.abort();
  await service.done;
  const redirected = sent.find((s) => s.threadId === lead && s.input.some((b) => b.text === raw[0].text));
  assert.ok(redirected, "a raw agent message reaches the lead");
  hidden(redirected, /Raw bb thread tell/);
  assert.equal(redirected.senderThreadId, "thr_candidate");
  assert.equal((await attempt(lead, "agent", "thr_candidate", redirected.input)).action, "proceed");
  // A raw agent message to the Chief is rewrapped and redelivered to the Chief, hidden.
  assert.equal((await attempt("thr_chief", "agent", "thr_candidate", block("Routine"))).action, "reject");

  // An old goal office from before (archived) keeps its record and is left alone: no
  // traffic goes there, archiving or deleting it neither restores it nor recreates it,
  // and the retire command is gone.
  const oldOffice = "thr_old_office";
  threads.set(oldOffice, makeThreadResponse({ id: oldOffice, status: "idle" }));
  live.prepare("UPDATE goals SET office_thread_id = ? WHERE id = ?").run(oldOffice, goalId);
  queued.set(oldOffice, [{ id: "q1", senderThreadId: "thr_bench", content: block("Queued for the office") }]);
  const spawnedBefore = spawned.length;
  await host.harness.behavior.emitThreadEvent("thread.archived", { thread: threads.get(oldOffice) });
  await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: threads.get(oldOffice) });
  assert.notEqual((await cli(["goal", "retire-office", `O-${goalId}`], "thr_chief")).exitCode, 0);
  await ok(["ask", `O-${goalId}`, "After the old office"], "thr_chief");
  assert.equal(sent.at(-1).threadId, lead);
  assert.equal(sent.some((s) => s.threadId === oldOffice), false);
  assert.equal(sent.some((s) => s.input.some((b) => b.text === "Queued for the office")), false);
  assert.deepEqual(deletedRows, []);
  assert.deepEqual(archived, []);
  assert.equal(spawned.length, spawnedBefore);
  assert.equal(live.prepare("SELECT office_thread_id FROM goals WHERE id = ?").get(goalId).office_thread_id, oldOffice, "nothing deleted");
});
