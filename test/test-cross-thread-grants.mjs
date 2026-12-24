import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

// The user's approving words can land in another goal lead's (or the Chief's) conversation than
// the one responsible for the request. That conversation records the grant from its own thread,
// bound to the user's message there, after @critic verifies it; nobody closes the request
// "administratively" because the user approved.
test("another lead's or the Chief's conversation records the user's standing approval for a request", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  const messages = new Map();
  const events = [];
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
        message: async ({ threadId, seq }) => {
          const message = messages.get(`${threadId}:${seq}`);
          if (!message) throw new Error(`Unknown message ${threadId}:${seq}`);
          return message;
        },
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: {
          list: async ({ threadId, afterSeq, types }) => {
            const mine = events.filter((e) => e.threadId === threadId);
            if (!types) return mine.slice(-1);
            if (types[0] === "item/completed") return mine.filter((e) => e.type === "item/completed").reverse();
            return mine.filter((e) => e.type === "client/turn/requested" && e.seq > Number(afterSeq ?? 0));
          },
        },
        stop: async () => {},
        archive: async () => {},
        unarchive: async () => {},
        queuedMessages: { delete: async () => {} },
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
  const refused = async (argv, threadId, pattern) => {
    const result = await cli(argv, threadId);
    assert.notEqual(result.exitCode, 0, `expected refusal: ${argv.join(" ")} from ${threadId}`);
    if (pattern) assert.match(`${result.stderr}\n${result.stdout}`, pattern);
    return result;
  };

  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();

  // Two open goals: the request belongs to the first goal's job; the user speaks in the second's lead.
  live.prepare(`INSERT INTO goals (id, title, text, criteria, created_at, updated_at) VALUES
    (12, 'Billing service', 'Ship the billing service', 'Live', 1, 1),
    (19, 'Web portal', 'Ship the web portal', 'Live', 1, 1)`).run();
  await ok(["add", "Roll out v2 workers", "--name", "release-job"]);
  live.prepare("UPDATE tasks SET goal_id = 12, status = 'running', thread_id = 'thr_job' WHERE id = 'release-job'").run();
  threads.set("thr_job", makeThreadResponse({ id: "thr_job", status: "active" }));
  const ownLead = (await ok(["goal", "lead", fixtureId("O", 12)])).trim().replace("@thread:", "");
  const otherLead = (await ok(["goal", "lead", fixtureId("O", 19)])).trim().replace("@thread:", "");
  assert.notEqual(ownLead, otherLead);
  threads.set("thr_critic", makeThreadResponse({ id: "thr_critic", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_critic' WHERE handle = 'critic'").run();
  threads.set("thr_bench", makeThreadResponse({ id: "thr_bench", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_bench' WHERE handle = 'bench'").run();

  const said = (threadId, seq, text) => {
    const at = Date.now();
    const msg = { role: "assistant", threadId, messageSeq: seq, sourceSeqStart: seq - 1, sourceSeqEnd: seq, startedAt: at, createdAt: at, text };
    messages.set(`${threadId}:${seq}`, { message: msg, before: [], after: [] });
    events.push({ threadId, type: "item/completed", seq, data: { item: { type: "agentMessage", text } } });
    return msg;
  };
  const userSays = (threadId, seq, text, override = {}) => {
    const msg = {
      role: "user", initiator: "user", senderThreadId: null, threadId, messageSeq: seq, sourceSeqStart: seq, sourceSeqEnd: seq,
      createdAt: Date.now() + 1, text, turnRequest: { status: "accepted", isGrouped: false }, ...override,
    };
    messages.set(`${threadId}:${seq}`, { message: msg, before: [said(threadId, seq - 1, "Status update for you.")], after: [] });
    events.push({ threadId, type: "client/turn/requested", seq, data: { initiator: msg.initiator, senderThreadId: msg.senderThreadId } });
    return msg;
  };
  const requestFor = async (action) =>
    (await ok(["approval", "request", action, "--details", "Why, what changes, how to undo"], "thr_job")).match(/A-\d+/)[0];
  const grant = (id, seq, text, ...flags) => ["approval", "grant", id, "--reply", String(seq), "--note", `user: ${text}`, ...flags];
  const verify = (id, seq, decision, ...flags) => ["approval", "verify-reply", id, "--reply", String(seq), "--decision", decision, ...flags];
  const status = (id) => live.prepare("SELECT status FROM approvals WHERE id = ?").get(Number(id.slice(2))).status;

  // The user's approving message lands in the other lead's conversation.
  const split = await requestFor("split the billing service into two worker pools");
  const words = "Yes, split the billing service into two worker pools and deploy build 2.4.";
  userSays(otherLead, 11, words);

  // Before the change the other lead could not record it at all; without --standing it still cannot,
  // and the refusal tells it how.
  await refused(grant(split, 11, words), otherLead, /--standing/);
  // Only the user's conversations may record it: never a job thread, a member's desk or an unknown thread.
  for (const from of ["thr_job", "thr_bench", "thr_unknown"]) await refused(grant(split, 11, words, "--standing"), from);
  // @critic always verifies first; the refusal names the exact verify command with the thread.
  await refused(grant(split, 11, words, "--standing"), otherLead, new RegExp(`verify-reply ${split} --reply 11 --decision granted --standing --thread ${otherLead}`));
  // @critic: the request's own conversation does not hold that message; --thread must name a user
  // conversation and goes only with a standing grant.
  await refused(verify(split, 11, "granted", "--standing"), "thr_critic");
  await refused(verify(split, 11, "granted", "--standing", "--thread", "thr_job"), "thr_critic", /Chief's or a goal lead's/);
  await refused(verify(split, 11, "granted", "--thread", otherLead), "thr_critic", /Chief's or a goal lead's/);
  await refused(verify(split, 11, "granted", "--standing", "--thread", otherLead), otherLead);
  // Agent-sent text in that conversation never counts, even when it repeats the user's words.
  userSays(otherLead, 13, words, { initiator: "agent", senderThreadId: "thr_job" });
  await refused(verify(split, 13, "granted", "--standing", "--thread", otherLead), "thr_critic");
  await ok(verify(split, 11, "granted", "--standing", "--thread", `@thread:${otherLead}`), "thr_critic");
  // Words stay verbatim.
  await refused(grant(split, 11, "Go ahead.", "--standing"), otherLead);
  const sentBefore = sent.length;
  assert.match(await ok(grant(split, 11, words, "--standing"), otherLead), /GRANTED/);
  assert.equal(status(split), "granted");
  // The evidence is bound to the other lead's conversation and the user's message there.
  const evidence = JSON.parse(await ok(["approval", "evidence", split, "--json"], "thr_critic"));
  assert.deepEqual(evidence.map((e) => [e.thread_id, e.reply_seq, e.quote, e.reviewed_by, e.decision]),
    [[otherLead, 11, words, "@critic", "granted"]]);
  // The requester sees GRANTED as usual.
  const notice = sent.slice(sentBefore).find((m) => m.threadId === "thr_job");
  assert.ok(notice, "the requesting job is told");
  assert.match(JSON.stringify(notice.input), new RegExp(`approval ${split} GRANTED`));

  // The same message cannot back an unrelated ordinary request.
  const unrelated = await requestFor("restart the web portal cache");
  await refused(grant(unrelated, 11, words), otherLead);
  await ok(verify(unrelated, 11, "granted", "--standing", "--thread", otherLead), "thr_critic");
  await refused(grant(unrelated, 11, words, "--standing"), otherLead, /already bound/);
  assert.equal(status(unrelated), "pending");

  // The Chief's conversation works the same way.
  const redeploy = await requestFor("redeploy the billing service with build 2.4");
  const chiefWords = "Yes, redeploy the billing service with build 2.4.";
  userSays("thr_chief", 21, chiefWords);
  await ok(verify(redeploy, 21, "granted", "--standing", "--thread", "thr_chief"), "thr_critic");
  assert.match(await ok(grant(redeploy, 21, chiefWords, "--standing"), "thr_chief"), /GRANTED/);

  // A timed standing approval in the other lead's conversation covers a later request in its window.
  const timedA = await requestFor("scale the billing service to four replicas");
  const timedWords = "You have standing approval for billing service releases for 3 hours.";
  userSays(otherLead, 31, timedWords);
  await ok(verify(timedA, 31, "granted", "--standing", "--for", "3h", "--thread", otherLead), "thr_critic");
  assert.match(await ok(grant(timedA, 31, timedWords, "--standing", "--for", "3h"), otherLead), /standing approval until/);
  const timedB = await requestFor("retire the old billing service release");
  // The citation must be recorded in the citing conversation.
  await refused(["approval", "grant", timedB, "--note", `user: ${timedWords}`, "--from-standing", timedA], ownLead);
  await ok(["approval", "verify-reply", timedB, "--decision", "granted", "--from-standing", timedA, "--thread", otherLead], "thr_critic");
  assert.match(await ok(["approval", "grant", timedB, "--note", `user: ${timedWords}`, "--from-standing", timedA], otherLead), /under A-/);

  // The user's later stop there ends it, recorded from that same conversation after @critic checks it.
  userSays(otherLead, 41, "Stop.");
  await refused(grant(timedA, 41, "Stop."), ownLead);
  await refused(["approval", "revoke", timedA, "--reply", "41", "--note", "user: Stop."], ownLead);
  await refused(["approval", "revoke", timedA, "--reply", "41", "--note", "user: Stop."], otherLead, new RegExp(`--thread ${otherLead}`));
  await ok(verify(timedA, 41, "withdrawn", "--thread", otherLead), "thr_critic");
  assert.match(await ok(["approval", "revoke", timedA, "--reply", "41", "--note", "user: Stop."], otherLead), /WITHDRAWN[\s\S]*WITHDRAWN/);
  assert.equal(status(timedB), "withdrawn");
  // A conversation that never recorded the grant cannot revoke it from its own thread either.
  userSays("thr_chief", 43, "Stop.");
  await refused(verify(split, 43, "withdrawn", "--thread", "thr_chief"), "thr_critic", /Chief's or a goal lead's/);

  // An administrative closure must not stand in for the user's approval.
  const closed = await requestFor("cut the billing service over to build 2.5");
  for (const reason of [
    "The user approved this in the other lead's conversation at 2:15 PM.",
    "User’s approval was given in another thread; closing administratively.",
    "Approved in the web portal conversation; nothing to record here.",
    "Already granted elsewhere by the user.",
  ]) {
    await refused(["approval", "withdraw-request", closed, "--reason", reason], ownLead, /record a grant/);
    await refused(["approval", "withdraw-request", closed, "--reason", reason], "thr_chief", /verify-reply .*--thread/);
  }
  assert.equal(status(closed), "pending");
  // Citing an earlier grant that this request revised is still refused, as is a
  // granted request for another job.
  for (const reason of [
    `Superseded: the user's revised replica count on granted ${redeploy} is recorded as a note; cannot bind the cross-thread reply.`,
    `Superseded by ${redeploy}, which the user approved.`,
  ]) {
    await refused(["approval", "withdraw-request", closed, "--reason", reason], ownLead, /record a grant/);
  }
  live.prepare("INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, review_mode, thread_id, position, created_at, updated_at) VALUES ('other-job', 998, 'task', 'proj_test', 'Other', '', 'running', 'normal', '[]', 'none', 'thr_other', 98, 1, 1)").run();
  live.prepare("UPDATE tasks SET goal_id = 12 WHERE id = 'other-job'").run();
  const otherJobGrant = await requestFor("cut over the other job's service");
  live.prepare("UPDATE approvals SET task_id = 'other-job', status = 'granted' WHERE id = ?").run(Number(otherJobGrant.slice(2)));
  await refused(["approval", "withdraw-request", closed, "--reason", `Superseded by ${otherJobGrant}, which the user approved.`], ownLead, /record a grant/);
  assert.equal(status(closed), "pending");
  // A newer granted request for the same job that replaced this one may be cited.
  const replacement = await requestFor("cut the billing service over to build 2.5, revised");
  const replacementWords = "You can cut the billing service over to build 2.5 with the revised plan.";
  userSays(otherLead, 51, replacementWords);
  await ok(verify(replacement, 51, "granted", "--standing", "--thread", otherLead), "thr_critic");
  await ok(grant(replacement, 51, replacementWords, "--standing"), otherLead);
  for (const reason of [
    "Superseded: the user changed the plan",
    "Duplicate; the user has not approved it yet.",
    "Waiting for user approval on a newer request instead.",
  ]) {
    const extra = await requestFor(`cut over variant ${reason.length}`);
    assert.match(await ok(["approval", "withdraw-request", extra, "--reason", reason], ownLead), /withdrawn/i, reason);
  }
  assert.match(await ok(["approval", "withdraw-request", closed, "--reason", `Superseded by ${replacement}, which the user approved.`], ownLead), /withdrawn/i);
  const dup = await requestFor("cut the billing service over to the newest build");
  assert.match(await ok(["approval", "withdraw-request", dup, "--reason", "Duplicate of a newer request."], "thr_chief"), /withdrawn/i);
});
