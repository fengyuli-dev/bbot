import { fixtureId } from "./fixture-id.mjs";
import { bootTeam } from "./team-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeThreadResponse } from "./fake-host.mjs";
import plugin, { setRunOverride } from "../dist/server.js";

async function approvalHost(t, hooks = {}) {
  const messages = new Map();
  const events = [];
  const b = await bootTeam(t, plugin, {
    emptyTimeline: true,
    threadSdk: ({ sent }) => ({
      send: async (message) => { sent.push(message); await hooks.duringSend?.(message); },
      message: async ({ threadId, seq }) => {
        const message = messages.get(`${threadId}:${seq}`);
        if (!message) throw new Error(`Unknown message ${threadId}:${seq}`);
        return message;
      },
      events: {
        list: async ({ threadId, afterSeq, types }) => {
          hooks.duringRead?.(threadId, afterSeq);
          const mine = events.filter((e) => e.threadId === threadId);
          if (!types) return mine.slice(-1);
          if (types[0] === "item/completed") return mine.filter((e) => e.type === "item/completed").reverse();
          return mine.filter((e) => e.type === "client/turn/requested" && e.seq > Number(afterSeq ?? 0));
        },
      },
      unarchive: async () => {},
    }),
  });
  const { threads, sent, cli, ok, live, desk } = b;
  const refused = async (argv, threadId, pattern) => {
    const result = await cli(argv, threadId);
    assert.notEqual(result.exitCode, 0, `expected refusal: ${argv.join(" ")} from ${threadId}`);
    if (pattern) assert.match(`${result.stderr}\n${result.stdout}`, pattern);
    return result;
  };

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
  desk("critic", "thr_critic");
  desk("bench", "thr_bench");

  const said = (threadId, seq, text) => {
    const at = Date.now();
    const msg = { role: "assistant", threadId, messageSeq: seq, sourceSeqStart: seq - 1, sourceSeqEnd: seq, startedAt: at, createdAt: at, text };
    messages.set(`${threadId}:${seq}`, { message: msg, before: [], after: [] });
    events.push({ threadId, type: "item/completed", seq, data: { item: { type: "agentMessage", text } } });
    return msg;
  };
  const userSays = (threadId, seq, text, override = {}, previous = "Status update for you.") => {
    const msg = {
      role: "user", initiator: "user", senderThreadId: null, threadId, messageSeq: seq, sourceSeqStart: seq, sourceSeqEnd: seq,
      createdAt: Date.now() + 1, text, turnRequest: { status: "accepted", isGrouped: false }, ...override,
    };
    messages.set(`${threadId}:${seq}`, { message: msg, before: [said(threadId, seq - 1, previous)], after: [] });
    events.push({ threadId, type: "client/turn/requested", seq, data: { initiator: msg.initiator, senderThreadId: msg.senderThreadId } });
    return msg;
  };
  const requestFor = async (action) =>
    (await ok(["approval", "request", action, "--details", "Why, what changes, how to undo"], "thr_job")).match(/A-\d+/)[0];
  const grant = (id, seq, text, ...flags) => ["approval", "grant", id, "--reply", String(seq), "--note", `user: ${text}`, ...flags];
  const verify = (id, seq, decision, ...flags) => ["approval", "verify-reply", id, "--reply", String(seq), "--decision", decision, ...flags];
  const status = (id) => live.prepare("SELECT status FROM approvals WHERE id = ?").get(Number(id.slice(2))).status;

  const check = id => b.rpc("watch_check", { id });
  return { ok, refused, live, sent, threads, userSays, status, requestFor, grant, verify, ownLead, otherLead, check, reload: b.reload, database: () => b.live };
}

// The user's approving words can land in another goal lead's (or the Chief's) conversation than
// the one responsible for the request. That conversation records the grant from its own thread,
// bound to the user's message there, after @critic verifies it; nobody closes the request
// "administratively" because the user approved.
test("another lead's or the Chief's conversation records the user's standing approval for a request", async (t) => {
  const hooks = {};
  const { ok, refused, live, sent, userSays, status, requestFor, grant, verify, ownLead, otherLead } = await approvalHost(t, hooks);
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
  // The lookup can yield before SQLite records a decision. Both expiry and
  // withdrawal during this gap must roll back the evidence and the grant.
  const cite = ["approval", "grant", timedB, "--note", `user: ${timedWords}`, "--from-standing", timedA];
  const rootId = Number(timedA.slice(2));
  const childId = Number(timedB.slice(2));
  const until = live.prepare("SELECT standing_until FROM approval_reply_evidence WHERE approval_id = ?").get(rootId).standing_until;
  const realNow = Date.now;
  let clock;
  const mocked = t.mock.method(Date, "now", () => clock ?? realNow());
  for (const race of ["expire", "withdraw"]) {
    hooks.duringRead = (thread, after) => {
      if (thread !== otherLead || Number(after) !== 31) return;
      if (race === "expire") clock = until;
      else live.prepare("UPDATE approvals SET status='withdrawn' WHERE id = ?").run(rootId);
    };
    await refused(cite, otherLead, race === "expire" ? /ended/ : /Cite a granted standing approval/);
    hooks.duringRead = undefined;
    assert.equal(status(timedB), "pending");
    assert.equal(live.prepare("SELECT COUNT(*) n FROM approval_reply_evidence WHERE approval_id = ?").get(childId).n, 0);
    clock = undefined;
    live.prepare("UPDATE approvals SET status='granted' WHERE id = ?").run(rootId);
  }
  mocked.mock.restore();
  assert.match(await ok(["approval", "grant", timedB, "--note", `user: ${timedWords}`, "--from-standing", timedA], otherLead), /under A-/);

  // The user's later stop there ends it, recorded from that same conversation after @critic checks it.
  userSays(otherLead, 41, "Stop.");
  await refused(grant(timedA, 41, "Stop."), ownLead);
  await refused(["approval", "revoke", timedA, "--reply", "41", "--note", "user: Stop."], ownLead);
  await refused(["approval", "revoke", timedA, "--reply", "41", "--note", "user: Stop."], otherLead, new RegExp(`--thread ${otherLead}`));
  await ok(verify(timedA, 41, "withdrawn", "--thread", otherLead), "thr_critic");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  hooks.duringSend = async m => {
    if (m.input.some(part => part.text?.includes(`[approval ${timedA} REVOKED]`))) {
      entered.resolve();
      await release.promise;
    }
  };
  const revoking = ok(["approval", "revoke", timedA, "--reply", "41", "--note", "user: Stop."], otherLead);
  try {
    await Promise.race([entered.promise, revoking.then(() => assert.fail("missing root notice"))]);
    assert.equal(status(timedB), "withdrawn", "family invalidation precedes the first send");
  } finally {
    release.resolve();
    hooks.duringSend = undefined;
  }
  assert.match(await revoking, /WITHDRAWN[\s\S]*WITHDRAWN/);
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

test("a timed approval covers existing and new requests on another job after its first job finishes", async t => {
  const { ok, live, threads, userSays, status, requestFor, grant, verify, otherLead, check } = await approvalHost(t);
  const words = "You have standing approval for billing service releases for 3 hours.";
  const root = await requestFor("start the billing release");
  userSays(otherLead, 31, words);
  await ok(verify(root, 31, "granted", "--standing", "--for", "3h", "--thread", otherLead), "thr_critic");
  await ok(grant(root, 31, words, "--standing", "--for", "3h"), otherLead);
  await ok(["add", "Complete the billing release", "--name", "second-job"]);
  live.prepare("UPDATE tasks SET goal_id=12, status='running', thread_id='thr_job2' WHERE id='second-job'").run();
  threads.set("thr_job2", makeThreadResponse({ id: "thr_job2", status: "active" }));
  const cite = async action => {
    const id = (await ok(["approval", "request", action, "--details", "Release details"], "thr_job2")).match(/A-\d+/)[0];
    await ok(["approval", "verify-reply", id, "--decision", "granted", "--from-standing", root, "--thread", otherLead], "thr_critic");
    await ok(["approval", "grant", id, "--note", "user: " + words, "--from-standing", root], otherLead);
    assert.equal(status(id), "granted");
    return id;
  };
  const before = await cite("stage the billing release");
  let attempts = 0;
  setRunOverride(async () => {
    attempts++;
    return { stdout: "waiting", stderr: "", code: 0 };
  });
  t.after(() => setRunOverride(null));
  await ok(["watch", "--command", "printf waiting", "--eta", "5m"], "thr_job2");
  const proposal = live.prepare("SELECT id FROM pause_reviews WHERE watch_id IS NOT NULL").get();
  await ok(["pause", "review", "P-" + proposal.id, "--allow"], "thr_critic");
  const watch = live.prepare("SELECT id, approval_id FROM watches WHERE task_id='second-job'").get();
  const watchApproval = "A-" + watch.approval_id;
  await ok(["approval", "verify-reply", watchApproval, "--decision", "granted", "--from-standing", root, "--thread", otherLead], "thr_critic");
  await ok(["approval", "grant", watchApproval, "--note", "user: " + words, "--from-standing", root], otherLead);
  await new Promise(setImmediate);
  assert.equal(attempts, 1);
  const once = await requestFor("check release logs once");
  await ok(["approval", "grant", once, "--note", "Check them once."]);
  const listRows = async () => JSON.parse(await ok(["approval", "list", "--all", "--json"], "thr_chief"));
  const single = async () => (await listRows()).find(row => row.id === Number(once.slice(2)));
  assert.equal((await single()).liveGrant, true);
  live.prepare("UPDATE tasks SET review_mode='none' WHERE id='release-job'").run();
  await ok(["done", "release-job", "--summary", "Release started.", "--for-user", "Release started."], "thr_job");
  assert.equal(live.prepare("SELECT status FROM tasks WHERE id='release-job'").get().status, "done");
  assert.equal((await check(watch.id)).phase, "watching");
  assert.equal(attempts, 2);
  const after = await cite("finish the billing release");
  assert.equal((await single()).status, "granted");
  assert.equal((await single()).liveGrant, false);
  const list = await ok(["approval", "list", "--all"], "thr_chief");
  for (const id of [root, before, after]) {
    assert.match(list.split("\n").find(line => line.startsWith(id + " ")), /GRANTED\s+\[standing approval until/);
  }
  const current = async () => {
    const rows = await listRows();
    return [root, before, after].map(id => rows.find(row => row.id === Number(id.slice(2))).liveGrant);
  };
  assert.deepEqual(await current(), [false, true, true]);
  const until = live.prepare("SELECT standing_until FROM approval_reply_evidence WHERE approval_id=?").get(Number(root.slice(2))).standing_until;
  const clock = t.mock.method(Date, "now", () => until);
  assert.deepEqual(await current(), [false, false, false]);
  clock.mock.restore();
  await ok(["approval", "revoke", root, "--note", "Stop the release."]);
  assert.equal((await check(watch.id)).phase, "stopped");
  assert.equal(attempts, 2);
  assert.deepEqual(await current(), [false, false, false]);
  assert.equal(status(before), "withdrawn");
  assert.equal(status(after), "withdrawn");
});

test("replacing a plan retires that action without cancelling the user's standing window", async t => {
  const { ok, ownLead, userSays, requestFor, grant, verify } = await approvalHost(t);
  const obsolete = await requestFor("deploy the earlier build");
  const root = await requestFor("deploy the billing release to two workers");
  const words = "You have standing approval for billing releases for 3 hours.";
  userSays(ownLead, 31, words);
  await ok(verify(root, 31, "granted", "--standing", "--for", "3h"), "thr_critic");
  await ok(grant(root, 31, words, "--standing", "--for", "3h"), ownLead);
  const revision = "Deploy to one worker first, then check it.";
  userSays(ownLead, 33, revision, {}, "May we deploy the billing release to two workers?");
  const replacement = await requestFor("deploy the billing release to one worker");
  await ok(verify(replacement, 33, "granted", "--from", root), "thr_critic");
  await ok(grant(replacement, 33, revision, "--from", root), ownLead);
  // A historical grant may explain why a pending request was withdrawn.
  await ok(["approval", "withdraw-request", obsolete, "--reason", `Superseded by ${root}, which the user approved.`], ownLead);
  const subsequent = await requestFor("check the billing release");
  await ok(["approval", "verify-reply", subsequent, "--decision", "granted", "--from-standing", root], "thr_critic");
  await ok(["approval", "grant", subsequent, "--note", "user: " + words, "--from-standing", root], ownLead);
  const rows = JSON.parse(await ok(["approval", "list", "--all", "--json"], "thr_chief"));
  assert.equal(rows.find(row => row.id === Number(obsolete.slice(2))).status, "withdrawn");
  const decisions = [root, replacement, subsequent].map(id => rows.find(row => row.id === Number(id.slice(2))));
  assert.deepEqual(decisions.map(a => a.status), ["granted", "granted", "granted"]);
  assert.deepEqual(decisions.map(a => a.liveGrant), [false, true, true]);
});

test("grants end on job close and stay ended on reopen, root revocation, or missing user reply", async (t) => {
  const { ok, live, threads, userSays, requestFor, grant, verify, ownLead } = await approvalHost(t);
  const isLive = async (id) => {
    const rows = JSON.parse(await ok(["approval", "list", "--all", "--json"], "thr_chief"));
    return rows.find((row) => row.id === Number(id.slice(2))).liveGrant;
  };

  // 1 & 2. Grant on an open job, close it (not live), reopen it (still not live via approval_ends).
  const jobGrant = await requestFor("deploy build 3.0");
  await ok(["approval", "grant", jobGrant, "--note", "Approved by user."]);
  assert.equal(await isLive(jobGrant), true);
  live.prepare("UPDATE tasks SET review_mode = 'none' WHERE id = 'release-job'").run();
  await ok(["done", "release-job", "--summary", "Deployed.", "--for-user", "Deployed."], "thr_job");
  assert.equal(await isLive(jobGrant), false);
  await ok(["move", "release-job", "ready"], "thr_chief");
  assert.equal(await isLive(jobGrant), false, "reopened job must not revive its old grant");
  // Also guard closed-job status directly even without an approval_ends row.
  const closedNoEnd = await requestFor("deploy build 3.1");
  await ok(["approval", "grant", closedNoEnd, "--note", "Approved by user."]);
  assert.equal(await isLive(closedNoEnd), true);
  live.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = 'release-job'").run();
  assert.equal(await isLive(closedNoEnd), false, "closed job status alone ends liveGrant");
  live.prepare("UPDATE tasks SET status = 'running' WHERE id = 'release-job'").run();

  // 3. Revoking the original standing approval ends a child grant based on it (even if child row still says granted).
  const root = await requestFor("standing billing release");
  const words = "Standing approval for billing releases for 3 hours.";
  userSays(ownLead, 61, words);
  await ok(verify(root, 61, "granted", "--standing", "--for", "3h"), "thr_critic");
  await ok(grant(root, 61, words, "--standing", "--for", "3h"), ownLead);
  await ok(["add", "Second billing step", "--name", "second-step"]);
  live.prepare("UPDATE tasks SET goal_id = 12, status = 'running', thread_id = 'thr_job2' WHERE id = 'second-step'").run();
  threads.set("thr_job2", makeThreadResponse({ id: "thr_job2", status: "active" }));
  const child = (await ok(["approval", "request", "run second billing step", "--details", "Details"], "thr_job2")).match(/A-\d+/)[0];
  await ok(["approval", "verify-reply", child, "--decision", "granted", "--from-standing", root], "thr_critic");
  await ok(["approval", "grant", child, "--note", `user: ${words}`, "--from-standing", root], ownLead);
  assert.equal(await isLive(child), true);
  live.prepare("UPDATE approvals SET status = 'withdrawn' WHERE id = ?").run(Number(root.slice(2)));
  assert.equal(await isLive(child), false, "withdrawn root standing approval ends child liveGrant");

  // 4. Status granted by an agent with no recorded user reply is not live.
  const unbacked = await requestFor("unbacked prod deploy");
  live.prepare("UPDATE approvals SET status = 'granted', decided_by = 'chief', decided_at = ? WHERE id = ?").run(Date.now(), Number(unbacked.slice(2)));
  assert.equal(await isLive(unbacked), false, "agent-decided grant without user reply evidence must not be live");
});
