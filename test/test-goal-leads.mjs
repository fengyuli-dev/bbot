import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");
import { approvalQuestionText, feedText } from "../src/ui/plain.ts";

test("goal leads are persistent, own linked jobs, and take their goal's team traffic hidden from the user", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  const deletedRows = [];
  const archivedThreads = [];
  const unarchivedThreads = [];
  const approvalMessages = new Map();
  const approvalEvents = [];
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
          if (title) threads.get(threadId).title = title;
          if (visibility) threads.get(threadId).visibility = visibility;
        },
        message: async ({ threadId, seq }) => {
          const message = approvalMessages.get(`${threadId}:${seq}`);
          assert.ok(message, `Unknown message ${threadId}:${seq}`);
          return message;
        },
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: {
          list: async ({ threadId, afterSeq, types }) => {
            const events = approvalEvents.filter((e) => e.threadId === threadId);
            if (!types) return events.slice(-1);
            if (types[0] === "item/completed") return events.filter((e) => e.type === "item/completed").reverse();
            if (afterSeq) return events.filter((e) => e.type === "client/turn/requested" && e.seq > Number(afterSeq));
            return [
            { type: "client/turn/requested", data: { requestId: "request_user", initiator: "user", senderThreadId: null } },
            { type: "client/turn/requested", data: { requestId: "request_agent", initiator: "agent", senderThreadId: "thr_candidate" } },
            { type: "client/turn/requested", data: { requestId: "request_retry", initiator: "system", retryOfRequestId: "request_user" } },
            ];
          },
        },
        stop: async () => { assert.fail("Migration must never stop a thread"); },
        archive: async ({ threadId }) => {
          archivedThreads.push(threadId);
          const th = threads.get(threadId);
          if (th) threads.set(threadId, { ...th, archivedAt: Date.now() });
        },
        unarchive: async ({ threadId }) => {
          unarchivedThreads.push(threadId);
          const th = threads.get(threadId);
          if (th) threads.set(threadId, { ...th, archivedAt: null });
        },
        queuedMessages: {
          delete: async (row) => { deletedRows.push(row); },
        },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const result = await cli(argv, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };

  // Set the same persisted pointers a running installation already has.
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  let live = host.bb.storage.database();
  // The Chief stays on its thread (no harness move during this test).
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();

  live.prepare(`INSERT INTO goals (id, title, text, criteria, created_at, updated_at)
    VALUES (9, 'Qualify the candidate', 'Qualify the candidate', 'Pass the gate', 1, 1)`).run();
  await ok(["add", "Candidate benchmark", "--name", "candidate-run"]);
  live.prepare(`UPDATE tasks SET goal_id = 9, status = 'running', thread_id = 'thr_candidate'
    WHERE id = 'candidate-run'`).run();
  threads.set("thr_candidate", makeThreadResponse({ id: "thr_candidate", status: "active" }));

  const lead = (await ok(["goal", "lead", fixtureId("O", 9)])).trim().replace("@thread:", "");
  assert.equal((await ok(["goal", "lead", fixtureId("O", 9)])).trim(), `@thread:${lead}`);
  const initialLead = spawned.find(({ thread }) => thread.id === lead);
  assert.equal(initialLead.title, "qualify-candidate");
  assert.equal(initialLead.pinned, false);
  await ok(["goal", "edit", fixtureId("O", 9), "--lead-title", "svc-v2-launch"]);
  assert.equal(threads.get(lead).title, "svc-v2-launch");
  // Slugs in the user's style keep dots inside words (app-v2.1); malformed slugs are refused.
  await ok(["goal", "edit", fixtureId("O", 9), "--lead-title", "app-v2.1"]);
  assert.equal(threads.get(lead).title, "app-v2.1");
  for (const bad of ["app.-v2", ".app-v2", "app..1-v2", "single", "App-v2.1"])
    assert.notEqual((await cli(["goal", "edit", fixtureId("O", 9), "--lead-title", bad])).exitCode, 0, bad);
  await ok(["goal", "edit", fixtureId("O", 9), "--lead-title", "svc-v2-launch"]);
  assert.equal(threads.get(lead).title, "svc-v2-launch");
  assert.notEqual((await cli(["rename", fixtureId("O", 9), "new-plan"], lead)).exitCode, 0);
  await assert.rejects(host.harness.behavior.callRpc("task_delete", { id: fixtureId("o", 9) }), /Manage this goal/);
  assert.equal((await ok(["goal", "lead", fixtureId("O", 9)])).trim(), `@thread:${lead}`);
  assert.match(await ok(["objective", "list"]), /Qualify the candidate/);
  assert.match(await ok(["list", "--parent", fixtureId("O", 9)]), /candidate-run/);
  assert.deepEqual(live.prepare("SELECT parent_id, status, thread_id FROM tasks WHERE id = 'candidate-run'").get(),
    { parent_id: fixtureId("o", 9), status: "running", thread_id: "thr_candidate" });
  assert.equal(spawned.find(({ thread }) => thread.id === lead).providerId, "claude-code");
  await ok(["ask", fixtureId("O", 9), "Follow this job"], "thr_chief");
  // No office: the lead takes the goal's team traffic, hidden from the user.
  assert.equal(sent.at(-1).threadId, lead);
  assert.equal(live.prepare("SELECT office_thread_id FROM goals WHERE id = 9").get().office_thread_id, null);
  assert.equal(spawned.some((s) => /office/.test(s.pluginMetadata?.role ?? "")), false);
  const allText = (m) => m.input.map((b) => b.text).join("\n");
  // The Chief's messages go out from its own thread.
  assert.equal(sent.at(-1).senderThreadId, "thr_chief");
  assert.match(allText(sent.at(-1)), /reply: `bb bbot ask chief/);
  threads.set("thr_bench", makeThreadResponse({ id: "thr_bench", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'bench'").run("thr_bench");
  await ok(["ask", "@bench", "Check the candidate job"], "thr_chief");
  assert.equal(sent.at(-1).threadId, "thr_bench");
  assert.equal(sent.at(-1).senderThreadId, "thr_chief");
  // A Chief message about one goal's work returns to that goal's lead, never the Chief.
  await ok(["reply", "candidate-run", "Please check the pending run"], "thr_chief");
  assert.equal(sent.at(-1).threadId, "thr_candidate");
  assert.equal(sent.at(-1).senderThreadId, lead);
  assert.match(sent.at(-1).input[0].text, new RegExp(String.raw`reply: \`bb bbot ask ${fixtureId("O", 9)}`));
  await ok(["ask", "@bench", "--goal", fixtureId("O", 9), "Check the candidate gate"], "thr_chief");
  assert.equal(sent.at(-1).threadId, "thr_bench");
  assert.equal(sent.at(-1).senderThreadId, lead);
  assert.match(sent.at(-1).input[0].text, new RegExp(String.raw`reply: \`bb bbot ask ${fixtureId("O", 9)}`));
  // Messages from members reach the lead at once (no batching on a message); only reports batch.
  await ok(["ask", "chief", "--goal", fixtureId("O", 9), "Gate result for the candidate"], "thr_bench");
  assert.equal(sent.at(-1).threadId, lead);
  assert.match(allText(sent.at(-1)), /Gate result for the candidate/);
  await ok(["ask", "chief", "Candidate follow-up needed?"], "thr_candidate");
  assert.equal(sent.at(-1).threadId, lead);
  assert.match(allText(sent.at(-1)), /reply: `bb bbot reply candidate-run[\s\S]*Candidate follow-up/);
  await ok(["report", "--urgent", "--goal", fixtureId("O", 9), "Desk check of the candidate"], "thr_bench");
  assert.equal(sent.at(-1).threadId, lead);
  assert.match(allText(sent.at(-1)), /\[goal inbox\][\s\S]*Desk check of the candidate/);
  // Board lines that default to the Chief's mailbox follow the job's goal instead.
  await ok(["add", "Extra candidate check", "--name", "extra-check", "--for-user", "Check one more candidate setting."], "thr_candidate");
  assert.equal(live.prepare("SELECT group_concat(recipient) r FROM chief_inbox WHERE task_id = 'extra-check' AND recipient <> 'critic'").get().r, "goal:9");
  assert.equal(live.prepare(`SELECT COUNT(*) n FROM chief_inbox ci JOIN tasks t ON t.id = ci.task_id
    JOIN goals g ON g.id = t.goal_id WHERE ci.recipient = 'chief' AND g.status = 'open'`).get().n, 0);
  // "office" is not an address any more; "chief" reaches the Chief, hidden from the user.
  assert.notEqual((await cli(["ask", "office", "Here is the result"], "thr_candidate")).exitCode, 0);
  await ok(["ask", "chief", "Here is a result with no goal"], "thr_bench");
  assert.equal(sent.at(-1).threadId, "thr_chief");
  assert.equal(sent.at(-1).input[0].text, "Team update for the Chief");
  assert.equal(sent.at(-1).input[1].visibility, "agent-only");
  await ok(["ask", "@bench", "Follow through on this goal"], lead);
  assert.equal(sent.at(-1).threadId, "thr_bench");
  assert.equal(sent.at(-1).senderThreadId, lead);
  await ok(["reply", "candidate-run", "Please check the gate"], lead);
  assert.equal(sent.at(-1).threadId, "thr_candidate");
  assert.equal(sent.at(-1).senderThreadId, lead);
  assert.match(sent.at(-1).input[0].text, new RegExp(String.raw`reply: \`bb bbot ask ${fixtureId("O", 9)}`));

  await ok(["report", "--progress", "--urgent", "Benchmark still running"], "thr_candidate");
  const brief = sent.at(-1);
  assert.equal(brief.threadId, lead);
  assert.equal(brief.input[0].text, "Team update for this goal");
  assert.equal(brief.input[1].visibility, "agent-only");

  const hook = host.harness.inspection.registrations.hooks["message.dispatch"];
  const block = (text) => [{ type: "text", text, mentions: [] }];
  const attempt = (id, initiator, senderThreadId, blocks, queuedMessages) =>
    hook(makeMessageDispatchHookContext({ thread: { id }, initiator, senderThreadId, input: { blocks }, queuedMessages }));

  assert.equal((await attempt(lead, "agent", "thr_relay", brief.input)).action, "proceed");
  for (const id of ["request_user", "request_retry", "request_agent", "unknown"]) {
    const content = block("Retry this turn");
    const actual = await attempt(lead, "system", null, content, [{
      id: `msg_${id}`, initiator: "system", senderThreadId: null, content,
      payload: { kind: "retry", retryOfTurnRequestId: id, attempt: 1, reason: "test" },
    }]);
    assert.equal(actual.action, ["request_user", "request_retry"].includes(id) ? "proceed" : "reject");
  }
  assert.equal((await attempt(lead, "system", null, block("A board digest"))).action, "reject");
  for (const [front, destination] of [[lead, lead], ["thr_chief", "thr_chief"]]) {
    const raw = block("Routine team message");
    assert.equal((await attempt(front, "agent", "thr_candidate", raw)).action, "reject");
    assert.equal(sent.some((entry) => entry.threadId === front && entry.input.some((b) => b.text === raw[0].text)), false);
    assert.ok(live.prepare("SELECT 1 FROM office_redirects WHERE target_thread_id = ?").get(front));
    const oldTeamMessage = { id: `msg_${front}`, content: raw, initiator: "agent", senderThreadId: "thr_candidate", payload: { kind: "inline" } };
    const userMessage = { id: `user_${front}`, content: block("What is the status?"), initiator: "user", senderThreadId: null, payload: { kind: "inline" } };
    assert.equal((await attempt(front, "mixed", "mixed", [...raw, ...userMessage.content], [oldTeamMessage, userMessage])).action, "wait");
    const service = host.harness.behavior.runService("team-redirects");
    for (let i = 0; i < 50 && !deletedRows.some((row) => row.threadId === front); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    service.controller.abort();
    await service.done;
    assert.ok(sent.some((entry) => entry.threadId === destination && entry.input.some((b) => b.text === raw[0].text)));
    assert.deepEqual(deletedRows.find((row) => row.threadId === front), { threadId: front, queuedMessageId: oldTeamMessage.id });
  }

  const request = await ok(["approval", "request", "change the production deployment", "--details", "Example request"], "thr_candidate");
  const approval = request.match(/A-\d+/)[0];
  const unrelated = (await ok(["approval", "request", "change a different production deployment", "--details", "Unrelated"], "thr_candidate")).match(/A-\d+/)[0];
  const quote = "I approve change the production deployment.";
  assert.equal((await attempt(lead, "agent", "thr_candidate", block(quote))).action, "reject");
  assert.equal((await attempt(lead, "user", null, block(quote))).action, "proceed");
  await attempt(lead, "user", null, block("No, hold off on the deployment."));
  assert.notEqual((await cli(["approval", "grant", approval, "--note", `user: ${quote}`], lead)).exitCode, 0);
  assert.notEqual((await cli(["approval", "grant", approval, "--note", `user: ${quote}`], "thr_bench")).exitCode, 0);
  // Native board decisions are explicit direct-user commands, distinct from an agent quoting the user.
  assert.match(await ok(["approval", "grant", approval, "--note", "User decided in the board"]), /granted/i);
  assert.equal(sent.at(-1).threadId, "thr_candidate");
  assert.match(await ok(["approval", "revoke", approval, "--note", "User withdrew in the board"]), /withdrawn/i);
  assert.match(await ok(["approval", "deny", unrelated, "--note", "User declined in the board"]), /denied/i);

  const requestFor = async (action) =>
    (await ok(["approval", "request", action, "--details", "Example scope"], "thr_candidate")).match(/A-\d+/)[0];
  const approve = (verb, id, seq, answer) =>
    ["approval", verb, id, "--reply", String(seq), "--note", `user: ${answer}`];
  const verify = (id, seq, decision) =>
    ["approval", "verify-reply", id, "--reply", String(seq), "--decision", decision];
  const dashboard = async () => (await host.harness.behavior.callRpc("dashboard", null)).approvals;
  const shown = async () => (await dashboard()).map((a) => `A-${a.id}`);
  const idle = (text, threadId = lead) =>
    host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(threadId), lastAssistantText: text });
  const said = (seq, text, threadId = lead) => {
    const at = Date.now();
    const msg = {
      role: "assistant", threadId, messageSeq: seq, sourceSeqStart: seq - 1, sourceSeqEnd: seq,
      startedAt: at, createdAt: at, text,
    };
    approvalMessages.set(`${threadId}:${seq}`, { message: msg, before: [], after: [] });
    approvalEvents.push({ threadId, type: "item/completed", seq, data: { item: { type: "agentMessage", text } } });
    return msg;
  };
  const answered = (seq, question, text, override = {}) => {
    const msg = {
      role: "user", initiator: "user", senderThreadId: null, threadId: question.threadId, messageSeq: seq,
      sourceSeqStart: seq, sourceSeqEnd: seq, createdAt: Date.now() + 1, text,
      turnRequest: { status: "accepted", isGrouped: false }, ...override,
    };
    approvalMessages.set(`${msg.threadId}:${seq}`, { message: msg, before: [question], after: [] });
    return msg;
  };
  const userEvent = ({ threadId, messageSeq, initiator, senderThreadId }) =>
    approvalEvents.push({ threadId, type: "client/turn/requested", seq: messageSeq, data: { initiator, senderThreadId } });
  threads.set("thr_critic", makeThreadResponse({ id: "thr_critic", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'critic'").run("thr_critic");

  const cabinet = await requestFor("Switch the staging service to build 2.1");
  const other = await requestFor("update a different service");
  const { items } = await host.harness.behavior.callRpc("feed", { limit: 100 });
  const prepared = items.find((item) => item.kind === "approval" && item.text.startsWith(`${cabinet} requested:`));
  assert.ok(prepared);
  assert.equal(feedText(prepared.kind, prepared.text), "Approval request prepared");
  const question = "Can we switch the staging service to build 2.1 after the checks pass?";
  const question2 = "Can we update a different service?";
  const oldQuestion = said(210, question);
  assert.deepEqual(await shown(), []);
  assert.notEqual((await cli(["approval", "ask", cabinet, "--question", question], "thr_bench")).exitCode, 0);
  assert.notEqual((await cli(["approval", "ask", cabinet, "--question", question], "thr_chief")).exitCode, 0);
  await ok(["approval", "ask", cabinet, "--question", question], lead);
  await idle(question);
  assert.deepEqual(await shown(), []);
  answered(211, oldQuestion, "Yes.");
  assert.notEqual((await cli(approve("grant", cabinet, 211, "Yes."), lead)).exitCode, 0);
  assert.notEqual((await cli(["approval", "ask", other, "--question", question], lead)).exitCode, 0);
  await ok(["approval", "ask", other, "--question", question2], lead);
  assert.deepEqual(await shown(), []);

  const actual = said(220, question);
  await idle(question);
  assert.deepEqual(await shown(), [cabinet]);
  const answer = "That works for me. Keep the checks in place.";
  answered(221, actual, answer);
  answered(222, actual, "Thanks for the update.");
  answered(223, actual, "I don’t approve this.");
  answered(224, actual, "Yes, but do not deploy it.");
  answered(225, actual, "Maybe after I see the results.");
  answered(226, actual, answer, { initiator: "agent", senderThreadId: "thr_bench" });
  answered(227, actual, answer, { turnRequest: { status: "accepted", isGrouped: true } });
  answered(228, actual, `Yes, I approve ${other}.`);
  for (const args of [
    approve("grant", cabinet, 221, answer),
    approve("grant", cabinet, 221, "Fabricated answer"),
    approve("grant", cabinet, 222, "Thanks for the update."),
    approve("grant", cabinet, 223, "I don’t approve this."),
    approve("grant", cabinet, 224, "Yes, but do not deploy it."),
    approve("grant", cabinet, 225, "Maybe after I see the results."),
    approve("grant", cabinet, 226, answer),
    approve("grant", cabinet, 227, answer),
    approve("grant", cabinet, 228, `Yes, I approve ${other}.`),
    approve("grant", other, 221, answer),
  ]) assert.notEqual((await cli(args, lead)).exitCode, 0, args.join(" "));
  assert.notEqual((await cli(verify(cabinet, 221, "granted"), lead)).exitCode, 0);
  assert.notEqual((await cli(approve("grant", cabinet, 221, answer), "thr_chief")).exitCode, 0);
  await ok(verify(cabinet, 221, "granted"), "thr_critic");
  assert.notEqual((await cli(approve("deny", cabinet, 221, answer), lead)).exitCode, 0);
  assert.match(await ok(approve("grant", cabinet, 221, answer), lead), /granted/i);
  assert.deepEqual(await shown(), []);
  assert.deepEqual(JSON.parse(await ok(["approval", "evidence", cabinet, "--json"], "thr_critic")).map((a) => [a.question, a.quote, a.reviewed_by]), [[question, answer, "@critic"]]);

  const otherQuestion = said(240, question2);
  await idle(question2);
  assert.deepEqual(await shown(), [other]);
  answered(241, otherQuestion, "That plan is fine with me.");
  await ok(verify(other, 241, "granted"), "thr_critic");
  const laterNo = answered(242, otherQuestion, "No, thanks.");
  userEvent(laterNo);
  assert.notEqual((await cli(approve("grant", other, 241, "That plan is fine with me."), lead)).exitCode, 0);
  assert.notEqual((await cli(verify(other, 242, "granted"), "thr_critic")).exitCode, 0);
  assert.match(await ok(approve("deny", other, 242, "No, thanks."), lead), /denied/i);
  assert.deepEqual(await shown(), []);

  const mismatched = await requestFor("cut over the billing service");
  const unrelatedQuestion = "Can we rerun a smoke check?";
  await ok(["approval", "ask", mismatched, "--question", unrelatedQuestion], lead);
  const unrelatedAsk = said(250, unrelatedQuestion);
  answered(251, unrelatedAsk, "Yes.");
  assert.notEqual((await cli(approve("grant", mismatched, 251, "Yes."), lead)).exitCode, 0);
  await ok(["approval", "withdraw-request", mismatched, "--reason", "Wrong question"], "thr_chief");

  const canonical = await requestFor("switch one staging service");
  const defaultQuestion = "Can we switch one staging service?";
  assert.ok((await ok(["approval", "ask", canonical], lead)).includes(defaultQuestion));
  const canonicalAsk = said(260, defaultQuestion);
  await idle(defaultQuestion);
  assert.deepEqual(await shown(), [canonical]);
  userEvent(answered(261, canonicalAsk, "Yes, go ahead."));
  assert.deepEqual(await shown(), []);
  assert.equal(live.prepare("SELECT status FROM approvals WHERE id = ?").get(Number(canonical.slice(2))).status, "pending");
  assert.match(await ok(approve("grant", canonical, 261, "Yes, go ahead."), lead), /granted/i);
  assert.deepEqual(await shown(), []);
  const revocation = "I withdraw my approval.";
  const withdrawnReply = answered(262, canonicalAsk, revocation);
  userEvent(withdrawnReply);
  assert.notEqual((await cli(approve("revoke", canonical, 261, "Yes, go ahead."), lead)).exitCode, 0);
  assert.match(await ok(approve("revoke", canonical, 262, revocation), lead), /withdrawn/i);
  const decisionHistory = JSON.parse(await ok(["approval", "evidence", canonical, "--json"], "thr_critic"));
  assert.deepEqual(decisionHistory.map((d) => [d.question_seq, d.reply_seq, d.decision, d.quote]), [
    [260, 261, "granted", "Yes, go ahead."],
    [260, 262, "withdrawn", revocation],
  ]);

  const stoppable = await requestFor("switch the other staging service");
  const stoppableQuestion = "Can we switch the other staging service?";
  await ok(["approval", "ask", stoppable], lead);
  const stoppableAsk = said(370, stoppableQuestion);
  answered(371, stoppableAsk, "Yes.");
  await ok(approve("grant", stoppable, 371, "Yes."), lead);
  userEvent(answered(372, stoppableAsk, "Do not proceed."));
  assert.match(await ok(approve("revoke", stoppable, 372, "Do not proceed."), lead), /withdrawn/i);

  const alternatives = await requestFor("rerun the smoke check? Or cut over the release");
  const compoundQuestion = "Can we rerun the smoke check? Or cut over the release?";
  assert.notEqual((await cli(["approval", "ask", alternatives], lead)).exitCode, 0);
  assert.notEqual((await cli(["approval", "ask", alternatives, "--question", compoundQuestion], lead)).exitCode, 0);
  const reviewedQuestion = "Should we rerun the smoke check or cut over the release?";
  await ok(["approval", "ask", alternatives, "--question", reviewedQuestion], lead);
  answered(381, said(380, reviewedQuestion), "Yes.");
  assert.notEqual((await cli(approve("grant", alternatives, 381, "Yes."), lead)).exitCode, 0);

  const autoOld = await requestFor("Repeatable scoped action");
  const autoNew = await requestFor("Repeatable scoped action");
  const listing = JSON.parse(await ok(["approval", "list", "--all", "--json"], "thr_chief"));
  assert.equal(listing.find((a) => `A-${a.id}` === autoOld).status, "withdrawn");
  assert.match(await ok(["approval", "withdraw-request", autoNew, "--reason", "Superseded"], lead), /withdrawn/i);
  const autoOther = await requestFor("Repeatable scoped action 2");
  assert.match(await ok(["approval", "withdraw-request", autoOther, "--reason", "Superseded"], "thr_chief"), /withdrawn/i);
  assert.notEqual((await cli(["approval", "withdraw-request", cabinet, "--reason", "Already granted"], "thr_chief")).exitCode, 0);

  await requestFor("replace the staging billing worker");
  const relabel = await requestFor("replace the staging billing worker");
  await ok(["approval", "ask", relabel], lead);
  const reasked = said(400, "Can we replace the staging billing worker?");
  const exactRelabel = "I approve Replace the staging billing worker.";
  userEvent(answered(401, reasked, exactRelabel));
  assert.match(await ok(approve("grant", relabel, 401, exactRelabel), lead), /granted/i);

  const revised = await requestFor("run the extra test");
  await ok(["approval", "ask", revised], lead);
  const firstAsk = said(410, "Can we run the extra test?");
  userEvent(answered(411, firstAsk, "Yes."));
  const revisedText = "Can we run the extra test after the new checks pass?";
  await ok(["approval", "ask", revised, "--question", revisedText], lead);
  await ok(verify(revised, 411, "granted"), "thr_critic");
  const revisedAsk = said(420, revisedText);
  const stale = await cli(approve("grant", revised, 411, "Yes."), lead);
  assert.notEqual(stale.exitCode, 0);
  assert.match(stale.stderr, /most recently displayed/);
  assert.notEqual((await cli(verify(revised, 411, "granted"), "thr_critic")).exitCode, 0);
  userEvent(answered(421, revisedAsk, "Yes."));
  await ok(verify(revised, 421, "granted"), "thr_critic");
  assert.match(await ok(approve("grant", revised, 421, "Yes."), lead), /granted/i);

  // The dashboard must keep the displayed wording and its original conversation together.
  const action = "switch the canary service";
  const projected = await requestFor(action);
  const projectedId = Number(projected.slice(2));
  const projectedApproval = async () => (await dashboard()).find(({ id }) => id === projectedId);
  const originalText = "May we switch the canary after the smoke test passes?";
  await ok(["approval", "ask", projected, "--question", originalText], lead);
  assert.equal(await projectedApproval(), undefined);
  said(430, originalText);
  await idle(originalText);

  const newLead = "thr_replacement_lead";
  threads.set(newLead, makeThreadResponse({ id: newLead, status: "idle" }));
  const setLead = live.prepare(`UPDATE tasks SET thread_id = ? WHERE id = '${fixtureId("o", 9)}'`);
  setLead.run(newLead);
  const latestText = "The smoke test passed.  May we switch the canary for ten minutes?";
  await ok(["approval", "ask", projected, "--question", latestText], newLead);
  const displayedApproval = async () => {
    const a = await projectedApproval();
    assert.ok(a);
    assert.equal(a.action, action);
    assert.equal(a.details, "Example scope");
    return a.question;
  };
  assert.deepEqual(await displayedApproval(), { text: originalText, threadId: lead });

  const latest = said(440, latestText, newLead);
  await idle(latestText, newLead);
  const unseenText = "May we switch the canary tomorrow morning?";
  await ok(["approval", "ask", projected, "--question", unseenText], newLead);
  assert.deepEqual(await displayedApproval(), { text: latestText, threadId: newLead });
  assert.equal(approvalQuestionText(latestText), latestText);

  // Registration accepts typographic variants of internal ids and GPU-hour accounting; the board falls back
  // to its generic text for them while keeping the displayed question's own conversation for the answer link.
  let variant = latest;
  for (const [seq, text] of [
    [450, "May we switch the canary under task A\u2011731?"],
    [460, "May we switch the canary for 9 GPU\u2011hours?"],
    [470, "May we switch the canary for 9 GPU\u00a0hours?"],
    [480, "May we switch the canary for 9 GPU_hours?"],
    [490, "May we use GPU_hours_total: 9?"],
  ]) {
    await ok(["approval", "ask", projected, "--question", text], newLead);
    variant = said(seq, text, newLead);
    await idle(text, newLead);
    assert.deepEqual(await displayedApproval(), { text, threadId: newLead });
    assert.equal(approvalQuestionText(text), null, text);
  }
  for (const separator of ["_", "\u2011", "\u00a0"]) {
    const amount = `9 GPU${separator}hours`;
    assert.equal(feedText("task", `Scheduled a test, using ${amount}.`), "Scheduled a test.");
    assert.doesNotMatch(feedText("rule", `Budget ${amount}.`), /9|GPU/);
  }
  assert.equal(feedText("task", "GPU_hours: 9"), "Details recorded for the team");
  assert.equal(feedText("task", "GPU_hours_total: 9"), "Details recorded for the team");
  assert.equal(feedText("task", "9 GPU-hours."), "Details recorded for the team");
  assert.doesNotMatch(feedText("task", "We spent 7 GPU_hours_total."), /7|GPU|_total/);
  assert.equal(feedText("task", "The test finished in 2 hours."), "The test finished in 2 hours.");
  userEvent(answered(491, variant, "Yes, go ahead."));
  assert.equal(await projectedApproval(), undefined);
  assert.equal(live.prepare("SELECT status FROM approvals WHERE id = ?").get(projectedId).status, "pending");
  setLead.run(lead);

  // The user approves a plan while changing it themselves: the lead files a new request for the
  // changed plan and records the user's earlier reply for it, without asking the user again.
  const fromPlan = (id, prior, seq, answer) => [...approve("grant", id, seq, answer), "--from", prior];
  const verifyFrom = (id, prior, seq) => [...verify(id, seq, "granted"), "--from", prior];
  const planA = await requestFor("drain half the web workers, start a staging replica and test it");
  const planAText = "May we drain half the web workers, start a staging replica on the freed hosts and test it?";
  await ok(["approval", "ask", planA, "--question", planAText], lead);
  // The lead's message wraps the registered question inside a longer update.
  const planAsk = said(500, `Needs your decision before proceeding: ${planAText}`);
  const changed = "Approved with one change:\n\nSkip the staging replica and deploy the new release directly onto the drained hosts to test it there.";
  const changedReply = answered(501, planAsk, changed);
  userEvent(changedReply);
  const planB = await requestFor("drain half the web workers, skip the staging replica and deploy the new release directly");
  await ok(["approval", "withdraw-request", planA, "--reason", "Superseded: the user changed the plan"], "thr_chief");
  // The user keeps talking about other things; that does not undo the approval.
  userEvent(answered(503, said(502, "Here is the summary status."), "Does the summary include the latest metrics?"));
  // Without naming the earlier request, the old rule still refuses a reply that precedes this request.
  assert.notEqual((await cli(approve("grant", planB, 501, changed), lead)).exitCode, 0);
  // Only @critic verifies; a plan change is never recorded unreviewed.
  const unreviewed = await cli(fromPlan(planB, planA, 501, changed), lead);
  assert.notEqual(unreviewed.exitCode, 0);
  assert.match(unreviewed.stderr, /verify-reply/);
  assert.notEqual((await cli(verifyFrom(planB, planA, 501), lead)).exitCode, 0);
  // Words are quoted exactly, the reply is the user's own, and a different job's request cannot borrow it.
  await ok(verifyFrom(planB, planA, 501), "thr_critic");
  assert.notEqual((await cli(fromPlan(planB, planA, 501, "Approved."), lead)).exitCode, 0);
  answered(504, planAsk, changed, { initiator: "agent", senderThreadId: "thr_bench" });
  assert.notEqual((await cli(fromPlan(planB, planA, 504, changed), lead)).exitCode, 0);
  assert.notEqual((await cli(fromPlan(planB, planA, 501, changed), "thr_chief")).exitCode, 0);
  assert.match(await ok(fromPlan(planB, planA, 501, changed), lead), /granted/i);
  const planEvidence = JSON.parse(await ok(["approval", "evidence", planB, "--json"], "thr_critic"));
  assert.deepEqual(planEvidence.map((e) => [e.question_seq, e.reply_seq, e.quote, e.reviewed_by]), [[500, 501, changed, "@critic"]]);
  // A later withdrawal by the user still works.
  const stopPlan = "I withdraw my approval.";
  userEvent(answered(510, said(509, "Starting the drain now. Anything else?"), stopPlan));
  await ok(verify(planB, 510, "withdrawn"), "thr_critic");
  assert.match(await ok(approve("revoke", planB, 510, stopPlan), lead), /withdrawn/i);

  // An unrelated message cannot be used: one sent before the earlier request existed, one that
  // follows no question, and a reply to a different job.
  const planC = await requestFor("scale the billing service to eight replicas");
  const planD = await requestFor("scale the billing service to eight replicas after the tests pass");
  const beforeRequest = answered(520, said(519, "Want an update?"), "approved, skip the tests");
  live.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(beforeRequest.createdAt + 5, Number(planC.slice(2)));
  live.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(beforeRequest.createdAt + 6, Number(planD.slice(2)));
  userEvent(beforeRequest);
  assert.notEqual((await cli(verifyFrom(planD, planC, 520), "thr_critic")).exitCode, 0);
  live.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(1, Number(planC.slice(2)));
  live.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(2, Number(planD.slice(2)));
  const noQuestion = answered(522, said(521, "The drain finished."), "approved, skip the tests");
  userEvent(noQuestion);
  assert.notEqual((await cli(verifyFrom(planD, planC, 522), "thr_critic")).exitCode, 0);
  live.prepare("UPDATE approvals SET task_id = 'other-job' WHERE id = ?").run(Number(planC.slice(2)));
  const otherJob = answered(524, said(523, "May we scale the billing service to eight replicas?"), "approved, skip the tests");
  userEvent(otherJob);
  assert.notEqual((await cli(verifyFrom(planD, planC, 524), "thr_critic")).exitCode, 0);
  live.prepare("UPDATE approvals SET task_id = 'candidate-run' WHERE id = ?").run(Number(planC.slice(2)));
  // A later "no" from the user stops a plan-change grant.
  await ok(verifyFrom(planD, planC, 524), "thr_critic");
  userEvent(answered(526, said(525, "Shall I start?"), "No."));
  assert.notEqual((await cli(fromPlan(planD, planC, 524, "approved, skip the tests"), lead)).exitCode, 0);

  // A side question and its answer may come between the approval question and the user's reply.
  const replyAfter = (seq, rows, text) => {
    const msg = {
      role: "user", initiator: "user", senderThreadId: null, threadId: lead, messageSeq: seq,
      sourceSeqStart: seq, sourceSeqEnd: seq, createdAt: Date.now() + 1, text,
      turnRequest: { status: "accepted", isGrouped: false },
    };
    approvalMessages.set(`${lead}:${seq}`, { message: msg, before: rows, after: [] });
    userEvent(msg);
    return msg;
  };
  const sideAsk = await requestFor("restart the canary service");
  await ok(["approval", "ask", sideAsk], lead);
  const sideQuestion = said(530, "Can we restart the canary service?");
  await idle("Can we restart the canary service?");
  const side = replyAfter(531, [sideQuestion], "How long does a restart take?");
  const sideAnswer = said(532, "About ten minutes.");
  replyAfter(533, [sideQuestion, side, sideAnswer], "Yes.");
  assert.notEqual((await cli(approve("grant", sideAsk, 533, "Yes."), lead)).exitCode, 0);
  await ok(verify(sideAsk, 533, "granted"), "thr_critic");
  assert.match(await ok(approve("grant", sideAsk, 533, "Yes."), lead), /granted/i);

  const sidePrior = await requestFor("trim the canary to two replicas and start a shadow copy");
  const sidePriorText = "May we trim the canary to two replicas and start a shadow copy?";
  await ok(["approval", "ask", sidePrior, "--question", sidePriorText], lead);
  const sidePriorAsk = said(540, `Needs you: ${sidePriorText}`);
  const side2 = replyAfter(541, [sidePriorAsk], "Is the dashboard still working?");
  const side2Answer = said(542, "Yes, it is. Anything else?");
  const sideChange = "approved, skip the shadow copy";
  replyAfter(543, [sidePriorAsk, side2, side2Answer], sideChange);
  const sideNew = await requestFor("trim the canary to two replicas and deploy the new release directly");
  await ok(verifyFrom(sideNew, sidePrior, 543), "thr_critic");
  assert.match(await ok(fromPlan(sideNew, sidePrior, 543, sideChange), lead), /granted/i);
  assert.equal(JSON.parse(await ok(["approval", "evidence", sideNew, "--json"], "thr_critic"))[0].question_seq, 540);

  // The user approves without being asked (a standing approval, optionally for a time): the lead
  // records the user's own message, @critic always verifies it, and later requests in the window
  // may cite it until it ends or the user says stop.
  const status = (id) => live.prepare("SELECT status FROM approvals WHERE id = ?").get(Number(id.slice(2))).status;
  const standingText = "For the next 3-4 hours, release any demo builds that pass the test suite.";
  const standingMsg = replyAfter(601, [said(600, "The shadow copy is ready; the patch is being prepared.")], standingText);
  standingMsg.createdAt -= 3.5 * 3600_000;
  const standingA = await requestFor("finish the candidate rollout under the user's standing approval");
  const standing = (verb, id, seq, answer, ...flags) => [...approve(verb, id, seq, answer), ...flags];
  const verifyStanding = (id, seq, ...flags) => [...verify(id, seq, "granted"), ...flags];
  // The old recorder refuses a message that answers no question; --standing accepts it only after @critic.
  assert.notEqual((await cli(approve("grant", standingA, 601, standingText), lead)).exitCode, 0);
  const unverified = await cli(standing("grant", standingA, 601, standingText, "--standing", "--for", "4h"), lead);
  assert.notEqual(unverified.exitCode, 0);
  assert.match(unverified.stderr, /verify-reply .*--standing --for 4h/);
  assert.notEqual((await cli(verifyStanding(standingA, 601, "--standing", "--for", "4h"), lead)).exitCode, 0);
  const badFor = await cli(verifyStanding(standingA, 601, "--standing", "--for", "3 days"), "thr_critic");
  assert.notEqual(badFor.exitCode, 0);
  assert.match(badFor.stderr, /longer end of a range \(4h for '3-4 hours'\)/);
  // Taking the shorter end (3h) would already have ended the user's approval.
  assert.match((await cli(verifyStanding(standingA, 601, "--standing", "--for", "3h"), "thr_critic")).stderr, /too long before|ended/);
  await ok(verifyStanding(standingA, 601, "--standing", "--for", "4h"), "thr_critic");
  // The window @critic verified is the one recorded; words stay verbatim.
  assert.notEqual((await cli(standing("grant", standingA, 601, standingText, "--standing", "--for", "5h"), lead)).exitCode, 0);
  assert.notEqual((await cli(standing("grant", standingA, 601, "Only release a single demo build.", "--standing", "--for", "4h"), lead)).exitCode, 0);
  const standingUntil = standingMsg.createdAt + 4 * 3600_000;
  const standingGrant = await ok(standing("grant", standingA, 601, standingText, "--standing", "--for", "4h"), lead);
  assert.match(standingGrant, /GRANTED\s+\[standing approval until/);
  const untilPT = new Date(standingUntil).toLocaleTimeString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" });
  assert.ok(standingGrant.includes(untilPT), `grant quotes the expiry ${untilPT}: ${standingGrant}`);
  const standingEvidence = JSON.parse(await ok(["approval", "evidence", standingA, "--json"], "thr_critic"));
  assert.deepEqual(standingEvidence.map((e) => [e.question_seq, e.reply_seq, e.quote, e.reviewed_by, e.standing_until, e.standing_from]),
    [[null, 601, standingText, "@critic", standingUntil, Number(standingA.slice(2))]]);

  // A later request in the window cites the standing approval; @critic still checks its scope.
  const standingB = await requestFor("retire the previous release after the new build passes its checks");
  const fromStanding = ["--from-standing", standingA];
  assert.notEqual((await cli(["approval", "grant", standingB, "--note", `user: ${standingText}`, ...fromStanding], lead)).exitCode, 0);
  assert.notEqual((await cli(["approval", "grant", standingB, "--note", `user: ${standingText}`, ...fromStanding, "--for", "4h"], lead)).exitCode, 0);
  await ok(["approval", "verify-reply", standingB, "--decision", "granted", ...fromStanding], "thr_critic");
  assert.match(await ok(["approval", "grant", standingB, "--note", `user: ${standingText}`, ...fromStanding], lead), /under A-/);
  assert.equal(JSON.parse(await ok(["approval", "evidence", standingB, "--json"], "thr_critic"))[0].standing_from, Number(standingA.slice(2)));
  // A message cannot back an ordinary request just because it backs a standing approval.
  const standingX = await requestFor("restart the web portal");
  await ok(verify(standingX, 601, "granted"), "thr_critic").catch(() => {});
  assert.notEqual((await cli(approve("grant", standingX, 601, standingText), lead)).exitCode, 0);

  // Agent-sent text never counts, even when it quotes the user.
  const agentQuote = replyAfter(605, [said(604, "Relaying the user.")], standingText);
  approvalMessages.get(`${lead}:605`).message.initiator = "agent";
  approvalMessages.get(`${lead}:605`).message.senderThreadId = "thr_bench";
  assert.ok(agentQuote);
  assert.notEqual((await cli(verifyStanding(standingX, 605, "--standing", "--for", "4h"), "thr_critic")).exitCode, 0);
  // An unrelated old message, and one naming a different request, are refused.
  const oldMsg = replyAfter(607, [said(606, "Daily summary sent.")], "Sounds good, go ahead with release updates.");
  oldMsg.createdAt -= 13 * 3600_000;
  assert.match((await cli(verifyStanding(standingX, 607, "--standing"), "thr_critic")).stderr, /too long before/);
  replyAfter(609, [said(608, "Anything else?")], "I approve update a different service.");
  assert.notEqual((await cli(verifyStanding(standingX, 609, "--standing"), "thr_critic")).exitCode, 0);
  // A one-hour window given two hours ago has ended.
  const expiredMsg = replyAfter(611, [said(610, "Status update.")], "You can run release updates for the next hour.");
  expiredMsg.createdAt -= 2 * 3600_000;
  assert.match((await cli(verifyStanding(standingX, 611, "--standing", "--for", "1h"), "thr_critic")).stderr, /too long before|ended/);
  // The window is honored: once it ends, a later request cannot cite it.
  const standingC = await requestFor("scale the new billing release to eight replicas");
  const window = live.prepare("SELECT standing_until FROM approval_reply_evidence WHERE approval_id = ?").get(Number(standingA.slice(2))).standing_until;
  live.prepare("UPDATE approval_reply_evidence SET standing_until = ? WHERE standing_from = ?").run(Date.now() - 1, Number(standingA.slice(2)));
  assert.match((await cli(["approval", "verify-reply", standingC, "--decision", "granted", ...fromStanding], "thr_critic")).stderr, /ended/);
  assert.match(await ok(["approval", "list", "--all"], "thr_critic"), /standing approval ended/);
  live.prepare("UPDATE approval_reply_evidence SET standing_until = ? WHERE standing_from = ?").run(window, Number(standingA.slice(2)));
  await ok(["approval", "verify-reply", standingC, "--decision", "granted", ...fromStanding], "thr_critic");

  // The user's later "stop" ends it: no further request may cite it, and revoking it ends every
  // request recorded under it.
  const stopMsg = replyAfter(621, [said(620, "Starting the scale-up.")], "Stop.");
  assert.notEqual((await cli(["approval", "grant", standingC, "--note", `user: ${standingText}`, ...fromStanding], lead)).exitCode, 0);
  assert.notEqual((await cli(approve("revoke", standingA, 621, "Stop."), lead)).exitCode, 0);
  await ok(verify(standingA, 621, "withdrawn"), "thr_critic");
  assert.match(await ok(approve("revoke", standingA, 621, "Stop."), lead), /WITHDRAWN[\s\S]*WITHDRAWN/);
  assert.equal(status(standingB), "withdrawn");
  assert.equal(status(standingC), "pending");
  assert.ok(stopMsg);

  const criteria = "Long requirement. ".repeat(180).trim();
  // Goal leads always run on user-facing; non-user-facing --level is rejected.
  assert.notEqual((await cli(["goal", "add", "Deploy changes", "--title", "Production goal", "--level", "deep", "--criteria", criteria])).exitCode, 0);
  await ok(["goal", "add", "Deploy changes", "--title", "Production goal", "--criteria", criteria]);
  assert.equal(live.prepare("SELECT level FROM goals WHERE id = 10").get().level, "user-facing");
  const prodLead = spawned.find((entry) => entry.title === "production-goal" && entry.providerId === "claude-code");
  assert.ok(prodLead);
  assert.equal(prodLead.pinned, false);
  assert.equal(live.prepare("SELECT criteria FROM goals WHERE id = 10").get().criteria, criteria);
  const editedCriteria = `${criteria} Preserve the last line.`;
  await ok(["goal", "edit", fixtureId("O", 10), "--criteria", editedCriteria]);
  assert.equal(live.prepare("SELECT criteria FROM goals WHERE id = 10").get().criteria, editedCriteria);
  assert.match(live.prepare(`SELECT brief FROM tasks WHERE id = '${fixtureId("o", 10)}'`).get().brief, /Preserve the last line\.$/);
  await ok(["goal", "edit", fixtureId("O", 10), "--title", "Updated production board title"]);
  threads.delete(prodLead.thread.id);
  host = await host.harness.lifecycle.reload(plugin);
  live = host.bb.storage.database();
  const reopened = (await ok(["goal", "lead", fixtureId("O", 10)])).trim().replace("@thread:", "");
  assert.notEqual(reopened, prodLead.thread.id);
  const reopenedLead = spawned.find((entry) => entry.thread.id === reopened);
  assert.equal(reopenedLead.title, "production-goal");
  assert.equal(reopenedLead.pinned, false);
  assert.equal((await ok(["goal", "lead", fixtureId("O", 9)])).trim(), `@thread:${lead}`);
  assert.equal(threads.get(lead).title, "svc-v2-launch");
  // No office opens for any goal, after a reload and a rename.
  assert.equal(live.prepare("SELECT COUNT(*) n FROM goals WHERE office_thread_id IS NOT NULL").get().n, 0);
  await ok(["goal", "edit", fixtureId("O", 10), "--lead-title", "prod-goal-lead"]);
  assert.equal(threads.get(reopened).title, "prod-goal-lead");
  for (const [level, allowedProviders] of [
    ["easy", ["acp-opencode"]],
    ["normal", ["codex", "claude-code"]],
    ["hard", ["claude-code"]],
    ["light", ["acp-opencode"]],
  ]) {
    const name = `check-${level}`;
    await ok(["add", name, "--name", name, "--goal", fixtureId("O", 9), "--level", level, "--start"]);
    await ok(["done", name, "--summary", "Evidence", "--for-user", "Check complete."]);
    const review = spawned.find((entry) => entry.title === `review · ${name}`);
    assert.ok(allowedProviders.includes(review?.providerId), `review of ${name}: got ${review?.providerId}`);
    await ok(["review", name, "--approve", "--notes", "Evidence checked."]);
  }
  assert.equal(live.prepare("SELECT level FROM tasks WHERE id = 'check-light'").get().level, "light");

  // Review after: Done at once; @critic reviews alongside and its findings go to the goal's lead.
  await ok(["add", "after-check", "--name", "after-check", "--level", "normal", "--review", "after", "--for-user", "Check a chart.", "--start"], lead);
  assert.equal(live.prepare("SELECT review_mode FROM tasks WHERE id = 'after-check'").get().review_mode, "after");
  assert.match(await ok(["list"]), /after-check.*\(standard, review after\)/);
  const afterWorker = spawned.find((entry) => entry.title === "after-check");
  assert.ok(afterWorker);
  assert.match(await ok(["done", "--summary", "Chart drawn", "--for-user", "Chart drawn."], afterWorker.thread.id), /It is Done; a fresh @critic review/);
  assert.equal(live.prepare("SELECT status FROM tasks WHERE id = 'after-check'").get().status, "done");
  const afterReview = spawned.find((entry) => entry.title === "review · after-check");
  assert.ok(afterReview, "review after Done starts");
  const sentBefore = sent.length;
  await ok(["review", "--changes", "1. The axis label is wrong."], afterReview.thread.id);
  const afterRow = live.prepare("SELECT status, reviewer_thread_id FROM tasks WHERE id = 'after-check'").get();
  assert.deepEqual({ ...afterRow }, { status: "done", reviewer_thread_id: null });
  const delivered = [...sent.slice(sentBefore).map((m) => JSON.stringify(m)),
    ...live.prepare("SELECT text FROM chief_inbox WHERE recipient = 'goal:9' AND urgent = 1").all().map((r) => r.text)];
  assert.ok(delivered.some((text) => /found problems[\s\S]*axis label/.test(text)), "findings reach the lead");
  // Only the Chief or a goal lead may choose review after or none.
  const denied = await cli(["add", "sneaky", "--name", "sneaky", "--to", "bench", "--review", "none", "--for-user", "Skip review."], afterWorker.thread.id);
  assert.notEqual(denied.exitCode, 0);
  assert.match(denied.stderr, /Chief or the goal's lead/);
  await ok(["edit", "check-easy", "--review", "before"]);
  assert.equal(live.prepare("SELECT review_mode FROM tasks WHERE id = 'check-easy'").get().review_mode, "agent");

  await ok(["done", "--summary", "Qualification evidence", "--for-user", "Qualification checked."], lead);
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = 9").get().status, "open");
  await ok(["review", fixtureId("O", 9), "--approve", "--notes", "Qualification signed off."]);
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = 9").get().status, "met");

  // Finished jobs are auto-archived, but a goal's lead thread is never auto-archived
  // (neither on close/afterDone nor by sweepFinished); only the user archives it.
  await ok(["goal", "drop", fixtureId("O", 10), "--note", `User dropped ${fixtureId("O", 10)}.`]);
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = 10").get().status, "dropped");

  // A slug board title is also the lead's name, dots included.
  await ok(["goal", "add", "Ship Service v2 to staging", "--title", "app-v2.1", "--criteria", criteria]);
  assert.equal(live.prepare("SELECT lead_title FROM goals WHERE title = 'app-v2.1'").get().lead_title, "app-v2.1");
  assert.ok(spawned.find((entry) => entry.title === "app-v2.1"));
  await ok(["goal", "drop", fixtureId("O", 11), "--note", "Test goal."]);

  // Also cover afterDone() directly on a kind='goal' task.
  threads.set("thr_legacy_goal", makeThreadResponse({ id: "thr_legacy_goal", status: "idle" }));
  live.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at)
    VALUES ('legacy-goal', 999, 'goal', 'proj_test', 'Legacy goal', '', 'running', 'normal', '[]', 'none', 'thr_legacy_goal', 99, 1, 1)`).run();
  await ok(["done", "legacy-goal", "--summary", "Legacy goal done", "--for-user", "Legacy goal done."]);
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Verify sweepFinished() archives an idle finished job past the cutoff, but keeps closed/dropped goal leads.
  threads.set("thr_swept_job", makeThreadResponse({ id: "thr_swept_job", status: "idle" }));
  const oldTs = Date.now() - 10 * 60_000;
  live.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at, finished_at)
    VALUES ('swept-job', 1000, 'task', 'proj_test', 'Swept job', '', 'done', 'normal', '[]', 'none', 'thr_swept_job', 100, ?, ?, ?)`).run(oldTs, oldTs, oldTs);
  live.prepare(`UPDATE tasks SET finished_at = ?, updated_at = ? WHERE id IN ('${fixtureId("o", 9)}', '${fixtureId("o", 10)}', 'legacy-goal')`).run(oldTs, oldTs);

  const dispatcher = host.harness.behavior.runService("dispatcher");
  for (let i = 0; i < 120 && !archivedThreads.includes("thr_swept_job"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  dispatcher.controller.abort();
  await dispatcher.done;

  assert.equal(archivedThreads.includes(afterWorker.thread.id), true, "finished job thread archived by afterDone");
  assert.equal(archivedThreads.includes("thr_swept_job"), true, "finished job thread archived by sweepFinished");
  assert.equal(archivedThreads.includes(lead), false, "closed goal lead thread must not be auto-archived");
  assert.equal(archivedThreads.includes(reopened), false, "dropped goal lead thread must not be auto-archived");
  assert.equal(archivedThreads.includes("thr_legacy_goal"), false, "goal task thread must not be auto-archived by afterDone or sweepFinished");

  // Once a goal is closed, a manual archive by the user is respected (not auto-unarchived).
  unarchivedThreads.length = 0;
  await host.harness.behavior.emitThreadEvent("thread.archived", { thread: threads.get(lead) });
  assert.equal(unarchivedThreads.includes(lead), false, "closed goal lead stays archived when user archives it");
});

test("migrateLeadNames runs once without overwriting user-edited titles, and goal edit --title syncs equal lead names", async (t) => {
  const threads = new Map();
  let seq = 0;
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
          const thread = makeThreadResponse({ id: `thr_t_${++seq}`, status: "idle", title: payload.title });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async () => {},
        update: async ({ threadId, title, visibility }) => {
          if (title) threads.get(threadId).title = title;
          if (visibility) threads.get(threadId).visibility = visibility;
        },
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] },
        archive: async ({ threadId }) => {
          const th = threads.get(threadId);
          if (th) threads.set(threadId, { ...th, archivedAt: Date.now() });
        },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const cli = (argv, threadId) => withReview(host, argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const result = await cli(argv, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };

  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  // Match a live installation where earlier one-time migrations already completed.
  for (const flag of ["shortTitles", "namesMigrated"]) {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, 1)").run(flag);
  }
  // Goal 1: user edited lead thread to match board title (svc-v2.1) while stored lead_title is outdated.
  threads.set("thr_o1", makeThreadResponse({ id: "thr_o1", status: "idle", title: "svc-v2.1" }));
  db.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at, goal_id)
    VALUES ('${fixtureId("o", 1)}', 1, 'goal', 'proj_test', 'svc-v2.1', '', 'running', 'normal', '[]', 'agent', 'thr_o1', 1, 1, 1, 1)`).run();
  db.prepare(`INSERT INTO goals (id, title, text, criteria, lead_title, plan_task_id, created_at, updated_at)
    VALUES (1, 'svc-v2.1', 'Qualify and roll out Service v2', 'Done', 'svc-v2-launch', '${fixtureId("o", 1)}', 1, 1)`).run();

  // Goal 2: user edited lead thread to an arbitrary custom title.
  threads.set("thr_o2", makeThreadResponse({ id: "thr_o2", status: "idle", title: "My custom Search thread" }));
  db.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at, goal_id)
    VALUES ('${fixtureId("o", 2)}', 2, 'goal', 'proj_test', 'search-v1', '', 'running', 'normal', '[]', 'agent', 'thr_o2', 2, 1, 1, 2)`).run();
  db.prepare(`INSERT INTO goals (id, title, text, criteria, lead_title, plan_task_id, created_at, updated_at)
    VALUES (2, 'search-v1', 'Optimize Search v1', 'Done', 'search-v1', '${fixtureId("o", 2)}', 1, 1)`).run();

  // Goal 3: a title that is not a known default is left alone.
  threads.set("thr_o3", makeThreadResponse({ id: "thr_o3", status: "idle", title: "Old lead name" }));
  db.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at, goal_id)
    VALUES ('${fixtureId("o", 3)}', 3, 'goal', 'proj_test', 'Launch service v2', '', 'running', 'normal', '[]', 'agent', 'thr_o3', 3, 1, 1, 3)`).run();
  db.prepare(`INSERT INTO goals (id, title, text, criteria, lead_title, plan_task_id, created_at, updated_at)
    VALUES (3, 'Launch service v2', 'Launch a new service version', 'Done', 'svc-v2-launch', '${fixtureId("o", 3)}', 1, 1)`).run();

  // Goal 4: legacy goal.text default still gets migrated once.
  threads.set("thr_o4", makeThreadResponse({ id: "thr_o4", status: "idle", title: "Long legacy goal wording" }));
  db.prepare(`INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at, goal_id)
    VALUES ('${fixtureId("o", 4)}', 4, 'goal', 'proj_test', 'Legacy board title', '', 'running', 'normal', '[]', 'agent', 'thr_o4', 4, 1, 1, 4)`).run();
  db.prepare(`INSERT INTO goals (id, title, text, criteria, lead_title, plan_task_id, created_at, updated_at)
    VALUES (4, 'Legacy board title', 'Long legacy goal wording', 'Done', 'legacy-board-title', '${fixtureId("o", 4)}', 1, 1)`).run();

  host = await host.harness.lifecycle.reload(plugin);
  let live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();

  const runStartupPass = async () => {
    const dispatcher = host.harness.behavior.runService("dispatcher");
    for (let i = 0; i < 80; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (live.prepare("SELECT value FROM meta WHERE key = 'leadNamesMigrated'").get()?.value === 1 && i >= 52) break;
    }
    dispatcher.controller.abort();
    await dispatcher.done;
  };

  await runStartupPass();
  assert.equal(live.prepare("SELECT value FROM meta WHERE key = 'leadNamesMigrated'").get()?.value, 1);
  assert.equal(threads.get("thr_o1").title, "svc-v2.1", "must not overwrite title matching goal.title");
  assert.equal(threads.get("thr_o2").title, "My custom Search thread", "must not overwrite custom user title");
  assert.equal(threads.get("thr_o3").title, "Old lead name", "unknown titles are never renamed");
  assert.equal(threads.get("thr_o4").title, "legacy-board-title", "legacy goal.text migrates once");

  // One-time flag: even if the user later edits a thread to a legacy string, reload never overwrites it.
  threads.get("thr_o3").title = "Old lead name";
  threads.get("thr_o4").title = "Long legacy goal wording";
  host = await host.harness.lifecycle.reload(plugin);
  live = host.bb.storage.database();
  await runStartupPass();
  assert.equal(threads.get("thr_o3").title, "Old lead name", "second startup does not rerun migrateLeadNames");
  assert.equal(threads.get("thr_o4").title, "Long legacy goal wording", "second startup does not rerun migrateLeadNames");

  // goal edit --title keeps lead_title (and unmodified lead thread) in sync when title and lead_title were equal.
  await ok(["goal", "add", "Ship Service v2 to staging", "--title", "app-v2.1", "--criteria", "Done"]);
  const g5 = live.prepare("SELECT id, title, lead_title, plan_task_id FROM goals WHERE title = 'app-v2.1'").get();
  const g5Thread = live.prepare("SELECT thread_id FROM tasks WHERE id = ?").get(g5.plan_task_id).thread_id;
  assert.equal(g5.lead_title, "app-v2.1");
  assert.equal(threads.get(g5Thread).title, "app-v2.1");

  await ok(["goal", "edit", `O-${g5.id}`, "--title", "svc-v2.1"]);
  assert.deepEqual(
    { ...live.prepare("SELECT title, lead_title FROM goals WHERE id = ?").get(g5.id) },
    { title: "svc-v2.1", lead_title: "svc-v2.1" },
  );
  assert.equal(threads.get(g5Thread).title, "svc-v2.1");

  // If the user renamed the live thread, goal edit --title updates DB lead_title without overwriting the user's thread title.
  threads.get(g5Thread).title = "My custom app thread";
  await ok(["goal", "edit", `O-${g5.id}`, "--title", "app-v2.1-prod"]);
  assert.deepEqual(
    { ...live.prepare("SELECT title, lead_title FROM goals WHERE id = ?").get(g5.id) },
    { title: "app-v2.1-prod", lead_title: "app-v2.1-prod" },
  );
  assert.equal(threads.get(g5Thread).title, "My custom app thread", "goal edit --title must not overwrite a user-edited thread title");

  // Explicit --lead-title diverges lead_title from title and renames the live thread.
  await ok(["goal", "edit", `O-${g5.id}`, "--lead-title", "app-v2.1-lead"]);
  assert.equal(live.prepare("SELECT lead_title FROM goals WHERE id = ?").get(g5.id).lead_title, "app-v2.1-lead");
  assert.equal(threads.get(g5Thread).title, "app-v2.1-lead");

  // Once title and lead_title differ, goal edit --title does not overwrite lead_title.
  await ok(["goal", "edit", `O-${g5.id}`, "--title", "app-v2.1-next"]);
  assert.deepEqual(
    { ...live.prepare("SELECT title, lead_title FROM goals WHERE id = ?").get(g5.id) },
    { title: "app-v2.1-next", lead_title: "app-v2.1-lead" },
  );
  assert.equal(threads.get(g5Thread).title, "app-v2.1-lead");

  // A non-slug --title leaves lead_title unchanged even when they were equal.
  await ok(["goal", "add", "Test non-slug edit", "--title", "app-v2.1-test", "--criteria", "Done"]);
  const g6 = live.prepare("SELECT id, plan_task_id FROM goals WHERE title = 'app-v2.1-test'").get();
  const g6Thread = live.prepare("SELECT thread_id FROM tasks WHERE id = ?").get(g6.plan_task_id).thread_id;
  await ok(["goal", "edit", `O-${g6.id}`, "--title", "Plain board title"]);
  assert.deepEqual(
    { ...live.prepare("SELECT title, lead_title FROM goals WHERE id = ?").get(g6.id) },
    { title: "Plain board title", lead_title: "app-v2.1-test" },
  );
  assert.equal(threads.get(g6Thread).title, "app-v2.1-test");
});
