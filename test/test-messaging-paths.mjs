import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
process.env.BB_TEAM_CRITIC_URGENT_MS = "0";
const { default: plugin } = await import("../dist/server.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const text = (m) => m.input.map((b) => b.text).join("\n");

async function boot(t, { failSendTo = new Set(), failDeleteQueueFor = new Set(), workspaceRoot, queuedByThread = new Map() } = {}) {
  const threads = new Map();
  const sent = [];
  const archived = [];
  let n = 0;
  let qmSeq = 0;
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: workspaceRoot ? [{ path: workspaceRoot, isDefault: true }] : [] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `thr_s${++n}`, status: "idle", title: payload.title });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => {
          if (failSendTo.has(message.threadId)) throw new Error("thread unreachable");
          sent.push({ ...message, at: Date.now() });
          if (queuedByThread.has(message.threadId)) {
            queuedByThread.get(message.threadId).push({ id: `qm_${++qmSeq}`, content: message.input });
          }
        },
        update: async () => {},
        archive: async ({ threadId }) => { archived.push(threadId); },
        stop: async () => {},
        events: { list: async () => [] },
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        promptHistory: async () => [],
        queuedMessages: {
          list: async ({ threadId }) => [...(queuedByThread.get(threadId) ?? [])],
          delete: async ({ threadId, queuedMessageId }) => {
            if (failDeleteQueueFor.has(threadId)) throw new Error("queue delete failed");
            const list = queuedByThread.get(threadId);
            if (list) {
              const i = list.findIndex((q) => q.id === queuedMessageId);
              if (i >= 0) list.splice(i, 1);
            }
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
  const row = (id) => live.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  const run = (id, thread, review = "none") => {
    live.prepare(`UPDATE tasks SET status = 'running', review_mode = ?, thread_id = ? WHERE id = ?`).run(review, thread, id);
    threads.set(thread, makeThreadResponse({ id: thread, status: "active" }));
  };
  const idle = async (thread) => {
    const t = { ...threads.get(thread), status: "idle" };
    threads.set(thread, t);
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.idle", { thread: t, lastAssistantText: "Waiting for the answer." });
    assert.deepEqual(errors, []);
  };
  const desk = (handle, id) => {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run(id, handle);
  };
  return { host, threads, sent, archived, live, cli, ok, row, run, idle, desk };
}

test("a job that asks and waits is waiting, not stalled, and the answer reaches it", async (t) => {
  const { sent, ok, row, run, idle, cli } = await boot(t);
  await ok(["add", "Check the cluster", "--name", "cluster-check", "--to", "bench", "--review", "none", "--for-user", "Check the cluster."], "thr_chief");
  run("cluster-check", "thr_job");
  const before = sent.length;
  const askedAt = Date.now();
  const out = await ok(["ask", "chief", "Which cluster should I use, rack4 or rack5?"], "thr_job");
  assert.match(out, /End your turn to wait/);
  const question = sent.slice(before).find((m) => m.threadId === "thr_chief");
  assert.ok(question, "the question reaches the Chief");
  assert.ok(question.at - askedAt < 1_000, "at once");
  assert.match(text(question), /reply: `bb bbot reply cluster-check "…"`[\s\S]*Which cluster/);

  // Idle after asking: waiting, never a silent stop or a step-up.
  for (let i = 0; i < 3; i++) await idle("thr_job");
  assert.equal(row("cluster-check").status, "running");
  assert.equal(row("cluster-check").silent_stops, 0);
  assert.equal(row("cluster-check").thread_id, "thr_job", "no fresh agent replaced it");
  const shown = JSON.parse(await ok(["show", "cluster-check", "--json"], "thr_chief"));
  assert.equal(shown.task.waitingOn, "an answer from the Chief");
  assert.ok(shown.activity.some((a) => a.kind === "ask" && /Which cluster/.test(a.text)));
  assert.equal(sent.slice(before).filter((m) => /stopped without/.test(text(m))).length, 0);

  // The answer reaches the job and ends the wait.
  const beforeAnswer = sent.length;
  await ok(["reply", "cluster-check", "Use rack4."], "thr_chief");
  assert.ok(sent.slice(beforeAnswer).some((m) => m.threadId === "thr_job" && /Use rack4/.test(text(m))));
  assert.equal(row("cluster-check").waiting_for, null);

  // After the answer, stopping with no report counts again and reaches the Chief at once.
  const beforeStop = sent.length;
  await idle("thr_job");
  await settle();
  assert.equal(row("cluster-check").silent_stops, 1);
  assert.ok(sent.slice(beforeStop).some((m) => m.threadId === "thr_chief" && /cluster-check[\s\S]*stopped without reporting/.test(text(m))),
    "a stall goes to whoever asked, at once");

  // A finished job no longer waits.
  await cli(["ask", "chief", "One more question"], "thr_job");
  await ok(["done", "--summary", "Checked rack4", "--for-user", "Checked."], "thr_job");
  assert.equal(row("cluster-check").waiting_for, null);
});

test("a message to a job in @critic's review is refused instead of cancelling the review", async (t) => {
  const { ok, cli, row, run, archived } = await boot(t);
  await ok(["add", "Measure the latency", "--name", "latency", "--to", "bench", "--for-user", "Measure latency."], "thr_chief");
  run("latency", "thr_lat", "agent");
  await ok(["done", "--summary", "Median 120 ms", "--for-user", "Median latency is 120 ms."], "thr_lat");
  const reviewer = row("latency").reviewer_thread_id;
  assert.ok(reviewer, "the review started");
  const res = await cli(["reply", "latency", "FYI: the dashboard moved"], "thr_chief");
  assert.notEqual(res.exitCode, 0);
  assert.match(res.stderr + res.stdout, /in @critic's review[\s\S]*bb bbot note latency/);
  assert.equal(row("latency").status, "review");
  assert.equal(row("latency").reviewer_thread_id, reviewer);
  assert.equal(archived.includes(reviewer), false, "the review keeps running");
  await ok(["note", "--task", "latency", "FYI: the dashboard moved"], "thr_chief");
  assert.equal(row("latency").status, "review");
});

test("a met goal's lead still receives team messages and reports, while a dropped goal stays closed", async (t) => {
  const { sent, ok, cli, run, desk, live } = await boot(t);
  desk("ops", "thr_opsdesk");
  const added = await ok(["goal", "add", "Ship the candidate", "--title", "Ship the candidate"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const leadThread = (await ok(["goal", "lead", `O-${goalId}`])).trim().replace("@thread:", "");
  await ok(["goal", "met", `O-${goalId}`, "--evidence", "All criteria met: link"], undefined);
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(goalId).status, "met");

  // Chief, workers, and desk reports can still reach a met goal's lead thread.
  const beforeChief = sent.length;
  const chiefOut = await ok(["ask", `O-${goalId}`, "User asked for a single-replica follow-up"], "thr_chief");
  assert.match(chiefOut, new RegExp(`Sent to O-${goalId}'s lead\\.`));
  assert.ok(sent.slice(beforeChief).some((m) => m.threadId === leadThread && /single-replica follow-up/.test(text(m))));

  await ok(["add", "Late follow-up", "--name", "late", "--to", "bench", "--review", "none", "--for-user", "Late follow-up."], "thr_chief");
  run("late", "thr_late");
  const beforeWorker = sent.length;
  const workerOut = await ok(["ask", `O-${goalId}`, "Where does this go now?"], "thr_late");
  assert.match(workerOut, /allow after/);
  assert.ok(sent.slice(beforeWorker).some((m) => m.threadId === leadThread && /Where does this go now/.test(text(m))));

  const beforeReport = sent.length;
  const reportOut = await ok(["report", "--now", "--goal", `O-${goalId}`, "Follow-up metrics ready"], "thr_opsdesk");
  await settle();
  assert.match(reportOut, new RegExp(`Reported to O-${goalId}'s lead\\.`));
  assert.ok(sent.slice(beforeReport).some((m) => m.threadId === leadThread && /Follow-up metrics ready/.test(text(m))));

  // A dropped goal stays closed: Chief gets goal_closed, others route to Chief.
  const droppedAdded = await ok(["goal", "add", "Old idea", "--title", "Old idea"], "thr_chief");
  const droppedId = Number(droppedAdded.match(/O-(\d+)/)[1]);
  await ok(["goal", "drop", `O-${droppedId}`, "--note", "user: drop this"], "thr_chief");
  const res = await cli(["ask", `O-${droppedId}`, "Status?"], "thr_chief");
  assert.notEqual(res.exitCode, 0);
  assert.match(res.stderr + res.stdout, new RegExp(`O-${droppedId} is closed \\(dropped\\)`));
  assert.doesNotMatch(res.stderr + res.stdout, /That is this thread/);

  const beforeDrop = sent.length;
  const dropOut = await ok(["ask", `O-${droppedId}`, "Still active?"], "thr_late");
  assert.match(dropOut, /allow after/);
  assert.ok(sent.slice(beforeDrop).some((m) => m.threadId === "thr_chief" && /Still active\?/.test(text(m))));
});

test("met goal concerns, follow-ups and escalations reach only the live lead, with Chief fallback", async (t) => {
  const failSendTo = new Set();
  const { sent, ok, threads } = await boot(t, { failSendTo });
  const added = await ok(["goal", "add", "Routing check", "--title", "Routing check"], "thr_chief");
  const goal = added.match(/O-\d+/)[0];
  const lead = added.match(/@thread:(\S+)/)[1];
  await ok(["goal", "met", goal, "--evidence", "Criteria met"]);
  const concern = (await ok(["concern", "raise", goal.toLowerCase(), "Verify late results"])).match(/C-\d+/)[0];
  assert.deepEqual(sent.filter(m => text(m).includes("Verify late results")).map(m => m.threadId), [lead]);
  for (const state of ["active", "unreachable", "archived", "missing"]) {
    if (state === "active") threads.set(lead, { ...threads.get(lead), status: "active" });
    if (state === "unreachable") failSendTo.add(lead);
    if (state === "archived") {
      failSendTo.clear();
      threads.set(lead, { ...threads.get(lead), archivedAt: Date.now() });
    }
    if (state === "missing") threads.delete(lead);
    const target = state === "active" ? lead : "thr_chief";
    const before = sent.length;
    await ok(["concern", "followup", concern, "Check again"]);
    await ok(["concern", "escalate", concern]);
    const updates = sent.slice(before);
    assert.deepEqual(updates.filter(m => text(m).includes("Check again")).map(m => m.threadId), [target]);
    assert.deepEqual(updates.filter(m => text(m).includes("escalated by @critic")).map(m => m.threadId), [target]);
  }
});

test("late review findings and watcher updates reach the met goal's lead", async (t) => {
  const { host, live, sent, ok, row } = await boot(t);
  const added = await ok(["goal", "add", "Check results", "--title", "Check results"], "thr_chief");
  const goal = added.match(/O-\d+/)[0];
  const lead = added.match(/@thread:(\S+)/)[1];
  await ok(["add", "Late review", "--name", "late-review", "--to", "bench", "--review", "after",
    "--for-user", "Check results.", "--start"], lead);
  await ok(["done", "--summary", "Finished", "--for-user", "Finished."], row("late-review").thread_id);
  await ok(["goal", "met", goal, "--evidence", "Criteria met"]);
  await ok(["review", "--changes", "Verify the measurement"], row("late-review").reviewer_thread_id);
  await settle();
  assert.deepEqual(sent.filter(m => text(m).includes("found problems") && text(m).includes("Verify the measurement")).map(m => m.threadId), [lead]);

  const now = Date.now();
  live.prepare(`INSERT INTO watches (id, kind, target, label, task_id, thread_id, interval_sec, eta_at,
    phase, next_check_at, created_at) VALUES ('w1', 'slurm', '123', 'Late watch', ?, ?, 60, ?, 'watching', ?, ?)`)
    .run(goal.toLowerCase(), lead, now - 1000, now + 60000, now - 2000);
  const watcher = host.harness.behavior.runService("watcher");
  try {
    await settle();
    assert.deepEqual(sent.filter(m => text(m).includes("OVERDUE") && text(m).includes("Late watch")).map(m => m.threadId), [lead]);
  } finally {
    watcher.controller.abort();
    await watcher.done;
  }
});

test("goal reopen reopens a met goal and its plan task, enforces callers, notifies @critic, enables linking, and requires fresh sign-off", async (t) => {
  const { sent, ok, cli, row, run, desk, live } = await boot(t);
  desk("critic", "thr_example_criticdesk");
  desk("ops", "thr_opsdesk");

  const added = await ok(["goal", "add", "Ship API v2", "--title", "Ship API v2", "--criteria", "Passes smoke"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const leadThread = (await ok(["goal", "lead", `O-${goalId}`])).trim().replace("@thread:", "");
  const planId = live.prepare("SELECT plan_task_id FROM goals WHERE id = ?").get(goalId).plan_task_id;

  const otherAdded = await ok(["goal", "add", "Other goal", "--title", "Other goal"], "thr_chief");
  const otherId = Number(otherAdded.match(/O-(\d+)/)[1]);
  const otherLead = (await ok(["goal", "lead", `O-${otherId}`])).trim().replace("@thread:", "");

  // Complete and sign off O-n via @critic.
  await ok(["done", "--summary", "Initial smoke passed", "--for-user", "Initial smoke passed."], leadThread);
  assert.equal(row(planId).status, "review");
  await ok(["review", `O-${goalId}`, "--approve", "--notes", "Signed off v1"], "thr_example_criticdesk");
  assert.equal(live.prepare("SELECT status, note FROM goals WHERE id = ?").get(goalId).status, "met");
  assert.equal(row(planId).status, "done");
  assert.ok(row(planId).finished_at !== null);

  // While met, add --goal and edit --goal are refused.
  await ok(["add", "Unlinked job", "--name", "unlinked-job", "--to", "rollout", "--for-user", "Unlinked job."], "thr_chief");
  run("unlinked-job", "thr_unlinked");
  const addRefused = await cli(["add", "New follow-up", "--name", "followup-1", "--to", "bench", "--goal", `O-${goalId}`, "--for-user", "Follow-up."], "thr_chief");
  assert.notEqual(addRefused.exitCode, 0);
  assert.match(addRefused.stderr + addRefused.stdout, new RegExp(`O-${goalId} is met`));
  const editRefused = await cli(["edit", "unlinked-job", "--goal", `O-${goalId}`], "thr_chief");
  assert.notEqual(editRefused.exitCode, 0);
  assert.match(editRefused.stderr + editRefused.stdout, new RegExp(`O-${goalId} is met`));

  // Unauthorized callers (desk, worker, @critic, another goal's lead) are refused.
  for (const callerThread of ["thr_opsdesk", "thr_unlinked", "thr_example_criticdesk", otherLead]) {
    const denied = await cli(["goal", "reopen", `O-${goalId}`, "--note", "user: use one replica"], callerThread);
    assert.notEqual(denied.exitCode, 0, `${callerThread} must be refused`);
    assert.match(denied.stderr + denied.stdout, /Only the Chief, the goal's lead, or the user can reopen a goal/);
  }

  // Blank --note is refused.
  const blankNote = await cli(["goal", "reopen", `O-${goalId}`, "--note", "   "], "thr_chief");
  assert.notEqual(blankNote.exitCode, 0);

  // Reopen by the goal's lead succeeds, clears met state, records activity, and notifies @critic.
  const beforeReopen = sent.length;
  const userWords = "Please switch to a single replica and rerun the load check.";
  const reopenOut = await ok(["goal", "reopen", `O-${goalId}`, "--note", userWords], leadThread);
  await settle();
  assert.match(reopenOut, new RegExp(`O-${goalId} reopened\\.`));

  const goalRow = live.prepare("SELECT status, note FROM goals WHERE id = ?").get(goalId);
  assert.equal(goalRow.status, "open");
  assert.equal(goalRow.note, null);
  const planRow = row(planId);
  assert.equal(planRow.status, "running");
  assert.equal(planRow.finished_at, null);
  assert.equal(planRow.summary, null);
  assert.equal(planRow.user_outcome, null);
  assert.equal(planRow.attention, null);

  const activities = live.prepare("SELECT text FROM task_activity WHERE task_id = ? ORDER BY id DESC").all(planId).map((r) => r.text);
  assert.ok(activities.some((a) => a.includes(userWords) && a.includes("Reopened from met")), "reopen note recorded in goal activity");
  assert.ok(sent.slice(beforeReopen).some((m) => m.threadId === "thr_example_criticdesk" && text(m).includes(`GOAL REOPENED O-${goalId}`) && text(m).includes(userWords)), "@critic notified of reopen");

  // After reopen, both add --goal O-n and edit --goal O-n work.
  await ok(["add", "Load check single replica", "--name", "load-check-1", "--to", "bench", "--goal", `O-${goalId}`, "--for-user", "Load check single replica."], "thr_chief");
  assert.equal(row("load-check-1").goal_id, goalId);
  assert.equal(row("load-check-1").parent_id, planId);
  await ok(["edit", "unlinked-job", "--goal", `O-${goalId}`], "thr_chief");
  assert.equal(row("unlinked-job").goal_id, goalId);
  assert.equal(row("unlinked-job").parent_id, planId);

  // Fresh @critic sign-off is required before the goal can be met again.
  const prematureCritic = await cli(["review", `O-${goalId}`, "--approve", "--notes", "Too early"], "thr_example_criticdesk");
  assert.notEqual(prematureCritic.exitCode, 0);
  const prematureUser = await cli(["review", `O-${goalId}`, "--approve", "--notes", "Too early"], undefined);
  assert.notEqual(prematureUser.exitCode, 0);
  assert.match(prematureUser.stderr + prematureUser.stdout, /not in Review/);

  await ok(["done", "--summary", "Single replica qualified", "--for-user", "Single replica qualified."], leadThread);
  assert.equal(row(planId).status, "review");
  const chiefApprove = await cli(["review", `O-${goalId}`, "--approve", "--notes", "Chief cannot sign off"], "thr_chief");
  assert.notEqual(chiefApprove.exitCode, 0);
  const leadApprove = await cli(["review", `O-${goalId}`, "--approve", "--notes", "Lead cannot sign off"], leadThread);
  assert.notEqual(leadApprove.exitCode, 0);
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(goalId).status, "open");

  await ok(["review", `O-${goalId}`, "--approve", "--notes", "Fresh sign-off v2"], "thr_example_criticdesk");
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(goalId).status, "met");

  // Chief and user can also reopen.
  await ok(["goal", "reopen", `O-${goalId}`, "--note", "user: one more check"], "thr_chief");
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(goalId).status, "open");
  await ok(["goal", "met", `O-${goalId}`, "--evidence", "Checked v3"], "thr_example_criticdesk");
  await ok(["goal", "reopen", `O-${goalId}`, "--note", "user: final check"], undefined);
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(goalId).status, "open");
});

test("a job's reports go where its other news goes: whoever asked for it", async (t) => {
  const { sent, ok, run, desk, live } = await boot(t);
  desk("ops", "thr_opsdesk");
  await ok(["add", "Prune worktrees", "--name", "prune", "--for-user", "Prune worktrees."], "thr_opsdesk");
  run("prune", "thr_prune");
  const out = await ok(["report", "Half done; 3 of 6 pruned"], "thr_prune");
  assert.match(out, /Reported to @ops \(in its next digest/);
  assert.deepEqual(live.prepare("SELECT recipient FROM chief_inbox WHERE text LIKE 'Report from%3 of 6 pruned%'").all().map((r) => r.recipient), ["ops"]);

  await ok(["add", "Parent work", "--name", "asker", "--to", "rollout", "--review", "none", "--for-user", "Asker."], "thr_chief");
  run("asker", "thr_asker");
  await ok(["add", "Side check", "--name", "side", "--to", "bench", "--for-user", "Side check."], "thr_asker");
  run("side", "thr_side");
  const before = sent.length;
  const out2 = await ok(["report", "Side check half way"], "thr_side");
  assert.match(out2, /Reported to asker, which asked for this job\./);
  assert.ok(sent.slice(before).some((m) => m.threadId === "thr_asker" && /Side check half way/.test(text(m))));
  assert.equal(sent.slice(before).some((m) => m.threadId === "thr_chief"), false);
});

test("finish, question and block reach the asker within a second; a failed sign-off lands in the Chief's inbox", async (t) => {
  const { sent, ok, run, live, threads } = await boot(t, { failSendTo: new Set(["thr_deadlead"]) });
  const times = {};
  const time = async (label, argv, thread, match) => {
    const before = sent.length;
    const at = Date.now();
    await ok(argv, thread);
    await settle();
    const hit = sent.slice(before).find((m) => m.threadId === "thr_chief" && match.test(text(m)));
    assert.ok(hit, `${label} reached the Chief`);
    times[label] = hit.at - at;
    assert.ok(times[label] < 1_000, `${label} within a second (${times[label]} ms)`);
  };
  for (const name of ["t-done", "t-ask", "t-block"]) {
    await ok(["add", name, "--name", name, "--to", "bench", "--review", "none", "--for-user", "Timing check."], "thr_chief");
    run(name, `thr_${name}`);
  }
  await time("finish", ["done", "--summary", "Finished", "--for-user", "Finished."], "thr_t-done", /t-done[\s\S]*is DONE/);
  await time("question", ["ask", "chief", "A question?"], "thr_t-ask", /A question\?/);
  await time("block", ["block", "--reason", "Need a key"], "thr_t-block", /t-block[\s\S]*is BLOCKED/);
  console.log(`delivery in tests (ms): ${JSON.stringify(times)}`);

  // Sign-off whose lead cannot be reached: the Chief gets it, nothing is dropped.
  const added = await ok(["goal", "add", "Close me", "--title", "Close me"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const plan = live.prepare("SELECT plan_task_id FROM goals WHERE id = ?").get(goalId).plan_task_id;
  live.prepare("UPDATE tasks SET thread_id = 'thr_deadlead' WHERE id = ?").run(plan);
  threads.set("thr_deadlead", makeThreadResponse({ id: "thr_deadlead", status: "idle" }));
  const before = sent.length;
  await ok(["goal", "met", `O-${goalId}`, "--evidence", "All criteria met: link"], undefined);
  await settle();
  assert.ok(sent.slice(before).some((m) => m.threadId === "thr_chief" && /is signed off[\s\S]*Could not reach/.test(text(m))));
});

test("whoever a job asked, and the desk that asked for it, can answer it with bb bbot reply", async (t) => {
  const { sent, ok, cli, row, run, desk } = await boot(t);
  desk("ops", "thr_opsdesk");
  desk("rollout", "thr_rolloutdesk");
  desk("writer", "thr_example_writerdesk");
  // 1. @ops asks for a @bench job (requester desk != assignee); the job asks @ops and @ops answers.
  await ok(["add", "Bench a tool", "--name", "bench-tool", "--to", "bench", "--for-user", "Bench a tool."], "thr_opsdesk");
  run("bench-tool", "thr_benchtool");
  assert.equal(row("bench-tool").requester, "@ops");
  const first = sent.length;
  const askedAt = Date.now();
  await ok(["ask", "@ops", "Which build should I bench?"], "thr_benchtool");
  const q = sent.slice(first).find((m) => m.threadId === "thr_opsdesk");
  assert.ok(q && q.at - askedAt < 1_000, "the question reaches the asking desk at once");
  assert.match(text(q), /reply: `bb bbot reply bench-tool/);
  const beforeAnswer = sent.length;
  await ok(["reply", "bench-tool", "The 1.7.0 build."], "thr_opsdesk");
  assert.ok(sent.slice(beforeAnswer).some((m) => m.threadId === "thr_benchtool" && /1\.7\.0 build/.test(text(m))));
  assert.equal(row("bench-tool").waiting_for, null, "the answer ends the wait");

  // 2. A Chief job asks a third member's desk; that desk answers with the hinted command.
  await ok(["add", "Check a route", "--name", "route-check", "--to", "bench", "--review", "none", "--for-user", "Check a route."], "thr_chief");
  run("route-check", "thr_route");
  await ok(["ask", "@rollout", "Is the test route still live?"], "thr_route");
  assert.equal(row("route-check").waiting_for, "@rollout");
  await ok(["reply", "route-check", "Yes, still live."], "thr_rolloutdesk");
  assert.equal(row("route-check").waiting_for, null);

  // Any team desk can send information to a running job directly, but cannot edit/manage it; non-team threads are still refused.
  const beforePeer = sent.length;
  await ok(["reply", "route-check", "FYI: report section updated"], "thr_example_writerdesk");
  assert.ok(sent.slice(beforePeer).some((m) => m.threadId === "thr_route" && /\[from @writer · reply: `bb bbot ask @writer/.test(text(m))));
  const refusedEdit = await cli(["edit", "route-check", "--title", "Hijacked"], "thr_example_writerdesk");
  assert.notEqual(refusedEdit.exitCode, 0);
  const refusedNonTeam = await cli(["reply", "route-check", "Unrelated"], "thr_random_personal");
  assert.notEqual(refusedNonTeam.exitCode, 0);
});

test("persistent mailbox send failure surfaces in the Chief's inbox once, then resets on recovery", async (t) => {
  const failSendTo = new Set(["thr_dead_ops"]);
  const { host, sent, live, ok, run, desk } = await boot(t, { failSendTo });
  desk("ops", "thr_dead_ops");
  await ok(["add", "Prune worktrees", "--name", "prune", "--for-user", "Prune worktrees."], "thr_dead_ops");
  run("prune", "thr_prune");

  const alertCount = () => sent.filter((m) => m.threadId === "thr_chief" && /Could not deliver ops's mailbox after 3 tries/.test(text(m))).length;
  // Failure 1 (triggered urgently via report --now) and failure 2: no alert yet.
  await ok(["report", "--now", "Attempt 1"], "thr_prune");
  await settle();
  assert.equal(alertCount(), 0, "no alert after 1 failure");
  await ok(["report", "--now", "Attempt 2"], "thr_prune");
  await settle();
  assert.equal(alertCount(), 0, "no alert after 2 failures");

  // Failure 3: surfaced once in the Chief's inbox.
  await ok(["report", "--now", "Attempt 3"], "thr_prune");
  await settle();
  assert.equal(alertCount(), 1, "alert surfaced once after 3 failures");

  // Failure 4: still only surfaced once.
  await ok(["report", "--now", "Attempt 4"], "thr_prune");
  await settle();
  assert.equal(alertCount(), 1, "no duplicate alert on 4th failure");

  // Recovery clears the failure counter.
  failSendTo.delete("thr_dead_ops");
  live.prepare("UPDATE chief_inbox SET at = at - 60000 WHERE recipient = 'ops'").run();
  const service = host.harness.behavior.runService("mailboxes");
  await settle();
  service.controller.abort();
  await service.done;
  assert.ok(sent.some((m) => m.threadId === "thr_dead_ops" && /Attempt 1/.test(text(m))), "mailbox delivered on recovery");

  // After recovery, 3 new failures surface a fresh alert once.
  failSendTo.add("thr_dead_ops");
  for (let i = 1; i <= 3; i++) {
    await ok(["report", "--now", `Second streak ${i}`], "thr_prune");
    await settle();
  }
  assert.equal(alertCount(), 2, "a new failure streak after recovery alerts once again");
});

test("persistent redirect send failure surfaces once in the Chief's inbox or the user's thread for user-turn redirects", async (t) => {
  const failSendTo = new Set(["thr_dead_lead"]);
  const failDeleteQueueFor = new Set(["thr_user_lead"]);
  const { host, sent, live, threads, ok } = await boot(t, { failSendTo, failDeleteQueueFor });

  // Goal 1: non-user-turn redirect whose target thread fails -> Chief's inbox once after 3 tries.
  const g1 = Number((await ok(["goal", "add", "Goal 1", "--title", "Goal 1"], "thr_chief")).match(/O-(\d+)/)[1]);
  const plan1 = live.prepare("SELECT plan_task_id FROM goals WHERE id = ?").get(g1).plan_task_id;
  live.prepare("UPDATE tasks SET thread_id = 'thr_dead_lead' WHERE id = ?").run(plan1);
  threads.set("thr_dead_lead", makeThreadResponse({ id: "thr_dead_lead", status: "idle" }));
  live.prepare(`INSERT INTO office_redirects (target_thread_id, sender_thread_id, queued_message_id, remove_from_queue, content, retry_at)
    VALUES ('thr_dead_lead', 'thr_worker', 'qm_1', 0, ?, 0)`).run(JSON.stringify([{ type: "text", text: "Raw agent note" }]));

  // Goal 2: user-turn redirect (remove_from_queue = 1) where removing from queue fails -> user's thread once after 3 tries.
  const g2 = Number((await ok(["goal", "add", "Goal 2", "--title", "Goal 2"], "thr_chief")).match(/O-(\d+)/)[1]);
  const plan2 = live.prepare("SELECT plan_task_id FROM goals WHERE id = ?").get(g2).plan_task_id;
  live.prepare("UPDATE tasks SET thread_id = 'thr_user_lead' WHERE id = ?").run(plan2);
  threads.set("thr_user_lead", makeThreadResponse({ id: "thr_user_lead", status: "idle" }));
  live.prepare(`INSERT INTO office_redirects (target_thread_id, sender_thread_id, queued_message_id, remove_from_queue, content, retry_at)
    VALUES ('thr_user_lead', 'thr_worker', 'qm_2', 1, ?, 0)`).run(JSON.stringify([{ type: "text", text: "Raw agent note while user waited" }]));

  const tickRedirects = async () => {
    live.prepare("UPDATE office_redirects SET retry_at = 0").run();
    const service = host.harness.behavior.runService("team-redirects");
    await settle();
    service.controller.abort();
    await service.done;
    await settle();
  };

  const chiefAlerts = () => sent.filter((m) => m.threadId === "thr_chief" && /Could not redeliver a queued team message for thread thr_dead_lead after 3 tries/.test(text(m))).length;
  const userThreadAlerts = () => sent.filter((m) => m.threadId === "thr_user_lead" && /Could not redeliver a queued team message for thread thr_user_lead after 3 tries/.test(text(m))).length;

  await tickRedirects();
  await tickRedirects();
  assert.equal(chiefAlerts(), 0, "no Chief alert after 2 redirect failures");
  assert.equal(userThreadAlerts(), 0, "no user-thread alert after 2 redirect failures");

  await tickRedirects();
  assert.equal(chiefAlerts(), 1, "non-user-turn redirect failure surfaced once in Chief's inbox");
  assert.equal(userThreadAlerts(), 1, "user-turn redirect failure surfaced once in the user's thread");

  await tickRedirects();
  assert.equal(chiefAlerts(), 1, "no duplicate Chief alert on 4th failure");
  assert.equal(userThreadAlerts(), 1, "no duplicate user-thread alert on 4th failure");
});

test("syncSkills avoids self-echo, skips workers in review, deduplicates queued notices, and serializes concurrent calls", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "skills-dedupe-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const skillsRoot = join(tmp, ".bbot", "roles");
  const writeSkill = (rel, body) => {
    const p = join(skillsRoot, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  writeSkill("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n");
  writeSkill(
    "agent-team/references/bb.md",
    [
      "### Chief: front",
      "Chief front.",
      "### Operating model changed",
      "Operating model changed: {path}",
      "### Instructions changed",
      "Instructions changed: {path}",
      "### Role changed",
      "Role changed: {path}",
      "### Team update",
      "Apply this from now on.",
      "### Skill changed",
      "Skill {skill} changed in {repo}.",
    ].join("\n\n"),
  );
  writeSkill("agent-team/references/user-facing.md", "# Talking with the user\n");
  writeSkill("team-chief-of-staff/SKILL.md", "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n  team-name: Chief\n  team-mission: Default.\n---\n\n# Chief\n");
  writeSkill("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\n# Lead\n");
  writeSkill("team-ops/SKILL.md", "---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Upkeep.\n  team-max-parallel: \"3\"\n---\n\n# Ops\n");

  // Track queued messages on thr_chief and thr_other_job as if both are busy.
  const queuedByThread = new Map([["thr_chief", []], ["thr_other_job", []]]);
  const { sent, live, ok, run, desk } = await boot(t, { workspaceRoot: tmp, queuedByThread });
  desk("ops", "thr_opsdesk");
  await ok(["add", "Installer job", "--name", "installer", "--to", "ops", "--review", "none", "--for-user", "Install."], "thr_chief");
  run("installer", "thr_installer");
  await ok(["add", "Other job", "--name", "other-job", "--to", "bench", "--review", "none", "--for-user", "Work."], "thr_chief");
  run("other-job", "thr_other_job");
  await ok(["add", "Reviewed job", "--name", "reviewed-job", "--to", "bench", "--review", "agent", "--for-user", "Work."], "thr_chief");
  run("reviewed-job", "thr_rev_worker", "agent");
  await ok(["done", "--summary", "Done", "--for-user", "Done."], "thr_rev_worker");
  const revThread = live.prepare("SELECT reviewer_thread_id FROM tasks WHERE id = 'reviewed-job'").get().reviewer_thread_id;

  // Baseline sync.
  await ok(["team", "sync"], undefined);
  assert.equal(live.prepare("SELECT max_parallel FROM specialists WHERE handle = 'ops'").get().max_parallel, 3);

  // Install 1: bb.md + agent-team/SKILL.md changed; installer runs `bb bbot team sync`.
  // Skill updates are deferred to each live thread's next natural wake (zero immediate wakes).
  const bbPath = join(skillsRoot, "agent-team/references/bb.md");
  const omPath = join(skillsRoot, "agent-team/SKILL.md");
  writeFileSync(bbPath, readFileSync(bbPath, "utf8") + "\n<!-- v1 -->\n");
  writeFileSync(omPath, readFileSync(omPath, "utf8") + "\n<!-- v1 -->\n");
  const before1 = sent.length;
  await ok(["team", "sync"], "thr_installer");
  assert.equal(sent.slice(before1).length, 0, "non-urgent skill sync does not wake live threads immediately");
  const pending = (tid) => live.prepare("SELECT text FROM thread_updates WHERE thread_id = ? AND delivered_at IS NULL ORDER BY id").all(tid).map((r) => r.text);
  assert.equal(pending("thr_installer").length, 0, "sync caller does not self-echo");
  assert.equal(pending("thr_rev_worker").length, 0, "worker in review is not queued");
  assert.equal(pending(revThread).length, 2, "active reviewer has both skill lines queued");
  assert.equal(pending("thr_chief").length, 2, "Chief has both skill lines queued");
  assert.equal(pending("thr_other_job").length, 2, "other job has both skill lines queued");

  // Install 2 while thr_chief and thr_other_job still have pending updates: bb.md changed again.
  // Concurrent sync calls serialize and per-thread dedup never duplicates identical text.
  writeFileSync(bbPath, readFileSync(bbPath, "utf8") + "\n<!-- v2 -->\n");
  const before2 = sent.length;
  await Promise.all([ok(["team", "sync"], "thr_installer"), ok(["team", "sync"], "thr_installer")]);
  assert.equal(sent.slice(before2).length, 0, "concurrent skill syncs still cause zero immediate wakes");
  assert.equal(pending("thr_installer").length, 0, "still no self-echo");
  assert.equal(pending("thr_opsdesk").length, 2, "concurrent syncs deduplicate per thread");
  assert.equal(pending("thr_other_job").length, 2, "duplicate bb.md line collapsed to one");

  // On other-job's next natural wake, both skill lines arrive once in one [team updates] block.
  const beforeWake = sent.length;
  await ok(["reply", "other-job", "Keep going with the bench run."], "thr_chief");
  const wakeMsgs = sent.slice(beforeWake).filter((m) => m.threadId === "thr_other_job");
  assert.equal(wakeMsgs.length, 1);
  const wakeText = text(wakeMsgs[0]);
  assert.match(wakeText, /Operating model changed/, "operating-model line delivered on next wake");
  assert.equal((wakeText.match(/Instructions changed/g) ?? []).length, 1, "bb.md line delivered once");
  assert.equal(pending("thr_other_job").length, 0, "delivered updates are acked");
});

test("the goal lead receives the full final summary when each job finishes", async (t) => {
  const { ok, sent, live, run } = await boot(t);
  const added = await ok(["goal", "add", "Time delivery", "--title", "Time delivery"], "thr_chief");
  const goal = added.match(/O-\d+/)[0];
  const lead = added.match(/@thread:(\S+)/)[1];
  const delays = [];
  for (let i = 0; i < 31; i++) {
    const id = `delivery-${i}`;
    const thread = `thr_delivery_${i}`;
    await ok(["add", id, "--name", id, "--goal", goal, "--to", "bench", "--review", "none", "--for-user", "Time delivery."], lead);
    run(id, thread);
    await ok(["done", "--summary", `Final summary for ${id}.`, "--for-user", "Finished."], thread);
    await settle();
    const receipts = sent.filter((m) => m.threadId === lead && text(m).includes(`Final summary for ${id}.`));
    assert.equal(receipts.length, 1);
    const done = live.prepare("SELECT at FROM task_activity WHERE task_id = ? AND kind = 'status' AND text LIKE '%→ Done:%'").get(id);
    assert.ok(done);
    delays.push(receipts[0].at - done.at);
  }
  delays.sort((a, b) => a - b);
  t.diagnostic(`Done to goal lead receipt (31 jobs, milliseconds): median ${delays[15]}, samples ${delays}`);
});

test("workers finish once, send follow-ups into review, and the Chief receives the corrected summary", async (t) => {
  const { ok, cli, row, run, sent } = await boot(t);
  await ok(["add", "Check both paths", "--name", "both", "--to", "bench", "--for-user", "Check both paths."], "thr_chief");
  run("both", "thr_both", "agent");
  const chiefResults = () => sent.filter((m) => m.threadId === "thr_chief" && /First path|Second path|Both paths/.test(text(m)));
  for (const args of [["ask", "chief"], ["report", "--now"]]) {
    const result = await cli([...args, "First path works"], "thr_both");
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr + result.stdout, /bb bbot done/);
  }
  await ok(["done", "--summary", "First path works", "--for-user", "First path works."], "thr_both");
  const reviewer = row("both").reviewer_thread_id;
  for (const args of [["ask", "chief"], ["report", "--progress", "--now"]]) {
    await ok([...args, "Second path also works"], "thr_both");
  }
  assert.equal(sent.filter((m) => m.threadId === reviewer && /\[review note for both\] Second path/.test(text(m))).length, 2);
  const shown = JSON.parse(await ok(["show", "both", "--json"], reviewer));
  assert.equal(shown.activity.filter((a) => a.text.includes("Worker note for review: Second path")).length, 2);
  assert.equal(chiefResults().length, 0);
  await ok(["review", "--changes", "Include both paths."], reviewer);
  await ok(["done", "--summary", "Both paths work", "--for-user", "Both paths work."], "thr_both");
  await ok(["review", "--approve", "--notes", "Verified both paths."], row("both").reviewer_thread_id);
  await settle();
  assert.equal(chiefResults().length, 1);
  assert.match(text(chiefResults()[0]), /Final report: bb bbot show both. Summary: Both paths work/);
});

test("a correction to a shared result reaches the requester even during review", async (t) => {
  const { ok, cli, run, sent, row } = await boot(t);
  for (const mode of ["agent", "after", "none"]) {
    const id = `shared-${mode}`;
    const worker = `thr_${id}`;
    await ok(["add", id, "--name", id, "--to", "bench", "--for-user", "Check the result."], "thr_chief");
    run(id, worker, mode);
    await ok(["done", "--summary", "One path works", "--for-user", "One path works."], worker);
    if (mode === "agent") {
      // Relaying an unreviewed job is refused; a worker still escalates a correction via --relayed.
      assert.notEqual((await cli(["brief", "--task", id], "thr_chief")).exitCode, 0);
      await ok(["report", "--relayed", "Correction: both paths work."], worker);
    } else {
      await ok(["ask", "chief", "Correction: both paths work."], worker);
    }
    await settle();
    assert.equal(sent.filter((m) => m.threadId === "thr_chief" && text(m).includes(id) &&
      text(m).includes("previously shared result: Correction: both paths work.")).length, 1);
    if (mode !== "none") assert.ok(sent.some((m) => m.threadId === row(id).reviewer_thread_id &&
      text(m).includes("Correction: both paths work.")));
  }
});

test("review holds a worker question across idle and wakes only the worker on return", async (t) => {
  const { host, run, idle, desk, sent, ok, row } = await boot(t);
  desk("critic", "thr_critic");
  await ok(["add", "Check inputs", "--name", "inputs", "--for-user", "Check inputs."], "thr_chief");
  run("inputs", "thr_job");
  const ask = ["ask", "chief", "Should I retry the read-only check?"];
  const before = sent.length;
  const submit = async () => (await host.harness.behavior.runCli(ask, { threadId: "thr_job" })).stdout.match(/P-\d+/)[0];
  const id = await submit();
  assert.equal(await submit(), id);
  await idle("thr_job");
  assert.equal(row("inputs").silent_stops, 0);
  assert.equal(row("inputs").waiting_for, null);
  await ok(["pause", "review", id, "--return", "Retry it.", "--basis", "Decide routine details and continue"], "thr_critic");
  assert.ok(sent.slice(before).some(m => m.threadId === "thr_job" && /Retry it/.test(text(m))));
  assert.ok(!sent.slice(before).some(m => m.threadId === "thr_chief"));
  const next = await submit();
  await ok(["move", "inputs", "cancelled"], "thr_chief");
  assert.equal(JSON.parse(await ok(["pause", "show", next], "thr_critic")).verdict, "cancelled");
});

test("15 minute fallback survives reload, preserves prior approvals and never grants", async (t) => {
  const { host, run, desk, sent, ok, live } = await boot(t);
  desk("critic", "thr_critic");
  await ok(["add", "Check service", "--name", "service", "--for-user", "Check service."], "thr_chief");
  run("service", "thr_job");
  await ok(["approval", "request", "Prior pending action", "--details", "Prior scope"], "thr_job");
  const prior = live.prepare("SELECT * FROM approvals").get();
  const action = "Restart the production service";
  const reason = "Deploy the requested change. Undo by reverting.";
  const res = await host.harness.behavior.runCli(["approval", "request", action, "--rule=unknown", "--details", reason], { threadId: "thr_job" });
  assert.match(res.stdout, /^Proposed/);
  await settle();
  assert.equal(live.prepare("SELECT count(*) AS n FROM approvals").get().n, 1);
  const { id } = live.prepare("SELECT id FROM pause_reviews WHERE verdict IS NULL").get();
  const next = await host.harness.lifecycle.reload(plugin);
  t.after(() => next.harness.lifecycle.dispose());
  const db = next.bb.storage.database();
  const tick = async () => {
    const service = next.harness.behavior.runService("pause-reviews");
    await settle();
    service.controller.abort();
    await service.done;
  };
  const age = ms => db.prepare("UPDATE pause_reviews SET created_at = ? WHERE id = ?").run(Date.now() - ms, id);
  age(899000);
  await tick();
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get().n, 1);
  age(900000);
  await tick();
  await tick();
  const [old, forwarded, duplicate] = db.prepare("SELECT * FROM approvals ORDER BY id").all();
  assert.deepEqual(old, prior);
  assert.equal(duplicate, undefined);
  assert.deepEqual([forwarded.action, forwarded.details, forwarded.status], [action, reason, "pending"]);
  assert.equal(db.prepare("SELECT verdict FROM pause_reviews WHERE id = ?").get(id).verdict, "timeout");
  assert.ok(sent.some(m => m.threadId === "thr_chief" && text(m).includes(action) && text(m).includes(reason)));
  const late = await next.harness.behavior.runCli(["pause", "review", "P-" + id, "--allow"], { threadId: "thr_critic" });
  assert.notEqual(late.exitCode, 0);
});
