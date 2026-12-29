import assert from "node:assert/strict";
import { bootTeam } from "./team-fixture.mjs";
import { test } from "node:test";
import plugin from "../dist/server.js";

const at = (minute) => Date.parse("2026-12-15T09:00:00-08:00") + minute * 60_000;
const prompt = (n, label) => ({
  id: "u" + n, turnId: "t" + n, kind: "conversation", role: "user", createdAt: at(n - 1),
  initiator: label ? "agent" : "user", text: label ? "Team update for " + label : "Status?",
});
const reply = (n, text) => ({
  id: "a" + n, turnId: "t" + n, kind: "conversation", role: "assistant", text, createdAt: at(n),
});

async function fixture(t) {
  const reads = [];
  const rows = {
    thr_chief: [prompt(10), reply(10, "Visible"), prompt(18, "the Chief"), reply(18, "Hidden"), prompt(21, "the Chief")],
    thr_lead: [prompt(9), reply(9, "Old"), prompt(14), reply(14, "Passed\non Tuesday"),
      prompt(16, "this goal"), reply(16, "Briefed"), prompt(17, "this goal"), reply(17, "Internal only")],
  };
  const b = await bootTeam(t, plugin, {
    pointers: false,
    review: false,
    resetChief: false,
    beforeReload: ({ db }) => db.prepare("INSERT INTO strings (key, value) VALUES ('chiefThreadId', 'thr_chief')").run(),
    threadSdk: () => ({
      timeline: async ({ threadId, beforeAnchorId, signal }) => {
        reads.push({ threadId, beforeAnchorId, signal });
        const all = rows[threadId];
        if (!all) throw new Error("missing");
        if (all === "slow") return new Promise(() => {});
        // Newest page starts inside a hidden turn.
        return beforeAnchorId ? { rows: all.slice(0, -2) }
          : { rows: all.slice(-2), timelinePage: { olderCursor: { anchorId: "older", anchorSeq: 5 } } };
      },
    }),
  });
  const db = b.live;
  const add = (id, status, minute, note = "", kind = "task") => {
    db.prepare(`INSERT INTO tasks (id, seq, kind, title, status, priority, review_mode, position, created_at, updated_at, attention)
      VALUES (?, 1, ?, ?, ?, 'normal', 'none', 0, ?, ?, ?)`).run(id, kind, id, status, at(0), at(30), note);
    db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, 'worker', 'status', ?)")
      .run(id, at(minute), "Running → " + (status === "done" ? "Done" : "Needs you") + (note ? ": " + note : ""));
  };
  add("plan", "running", 1, "", "goal");
  db.prepare("UPDATE tasks SET thread_id = 'thr_lead' WHERE id = 'plan'").run();
  db.prepare(`INSERT INTO goals (text, lead_title, plan_task_id, created_at, updated_at)
    VALUES ('Measure', 'test-lead', 'plan', 1, 1)`).run();
  db.prepare(`INSERT INTO lead_brief_turns (thread_id, turn_id, created_at) VALUES ('thr_lead','t16',?)`).run(at(15));
  const run = (args, threadId = "thr_chief") => b.cli(["brief", ...args], threadId);
  const ok = (args, threadId = "thr_chief") => b.ok(["brief", ...args], threadId);
  return { rows, db, add, run, ok, reads };
}

test("brief and brief --task use actual visible replies and transition times, across goals and split pages", async (t) => {
  const { rows, db, add, run, ok, reads } = await fixture(t);
  add("edited", "done", 10);
  add("finished", "done", 11);
  add("stuck", "needs_you", 12, "Blocked");
  add("resumed", "running", 13, "Blocked");
  add("stopped", "needs_you", 19, "Stopped");
  db.prepare("INSERT INTO concerns (about, text, status, created_at) VALUES ('plan', 'Check totals', 'open', ?), ('plan','Closed','resolved',?)").run(at(3), at(12));
  db.prepare(`INSERT INTO approvals (requester, action, details, status, created_at, decided_at)
    VALUES ('ops','Gate one','','pending',?,NULL), ('ops','Gate two','','granted',?,?), ('ops','Old decision','','denied',?,?)`)
    .run(at(7), at(5), at(15), at(1), at(8));
  const preview = await ok(["--preview"]);
  // A cold caller timeline needs the same initial read in preview and normal use.
  assert.equal(reads.filter((r) => r.threadId === "thr_chief" && !r.beforeAnchorId).length, 1);
  assert.equal(reads.find((r) => r.threadId === "thr_chief").signal, undefined);
  assert.ok(reads.find((r) => r.threadId === "thr_lead").signal);
  assert.equal(db.prepare("SELECT count(*) n FROM lead_brief_turns WHERE thread_id = 'thr_chief'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM feed WHERE kind = 'brief'").get().n, 0);
  assert.notEqual((await run(["--task", "stuck"])).exitCode, 0);
  assert.notEqual((await run(["--preview", "--task", "finished"])).exitCode, 0);
  assert.notEqual((await run([], "thr_worker")).exitCode, 0);
  const out = await ok([]);
  assert.ok(out.startsWith(preview));
  assert.equal(await ok(["--task", "finished"]), out, "markers alone do not advance the cutoff");
  assert.match(out, /Changed since your last visible reply .*9:10 AM PST/);
  assert.match(out, /9:11 AM PST · Done finished/);
  assert.match(out, /9:12 AM PST · Blocked stuck/);
  assert.match(out, /9:19 AM PST · Needs you stopped/);
  assert.match(out, /9:14 AM PST · Lead test-lead · Passed on Tuesday/);
  assert.match(out, /9:16 AM PST · Lead test-lead · Briefed/);
  assert.match(out, /9:03 AM PST · Earlier · @critic .*Check totals/);
  assert.match(out, /9:07 AM PST · Earlier · Approval .*pending/);
  assert.match(out, /9:15 AM PST · Approval .*granted/);
  assert.doesNotMatch(out, /Hidden|Internal only|edited|resumed|Old|Closed|incomplete/);
  add("lead-job", "done", 20);
  db.prepare("UPDATE tasks SET goal_id = 1 WHERE id = 'lead-job'").run();
  assert.notEqual((await run(["--task", "lead-job"])).exitCode, 0, "only the requester can relay");
  rows.thr_lead.push(prompt(22, "this goal"));
  const lead = await ok([], "thr_lead");
  assert.match(lead, /9:16 AM PST\)/);
  assert.match(lead, /Needs you stopped/);
  assert.match(lead, /Done lead-job/);
  assert.equal(await ok(["--task", "lead-job"], "thr_lead"), lead);
  assert.doesNotMatch(lead, /Done finished|Blocked stuck|Lead test-lead/);
  rows.thr_chief.push(reply(21, "Delivered"));
  assert.doesNotMatch(await ok(["--preview"]), /Done finished|stopped|Passed on Tuesday/);
});

test("busy boards keep a bounded digest, including other kinds and a warning for missing history", async (t) => {
  const { rows, add, ok } = await fixture(t);
  delete rows.thr_lead;
  add("blocked", "needs_you", 11, "Blocked");
  for (let i = 0; i < 20; i++) add("item-" + i, "done", 12 + i);
  const out = await ok([]);
  assert.equal(out.split("\n").length, 15);
  assert.match(out, /timeline incomplete.*8 more omitted/);
  assert.match(out, /Blocked blocked/);
  assert.match(out, /Done item-19/);
});

test("a stalled lead cannot hold up the Chief's reply", { timeout: 2000 }, async (t) => {
  const { rows, add, ok } = await fixture(t);
  rows.thr_lead = "slow";
  add("ready", "done", 12);
  // Keep the test process alive even when only AbortSignal's unref'ed timer remains.
  const timer = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(timer));
  const out = await ok([]);
  assert.match(out, /timeline incomplete/);
  assert.match(out, /Done ready/);
  assert.match(out, /shown to the user/);
});

test("dependency gate holds --depends jobs until prerequisite is done, and brief --task waits for Done", async (t) => {
  const { live, spawned, cli, ok, desk } = await bootTeam(t, plugin, { emptyTimeline: true });
  desk("bench", "thr_desk_bench");
  await ok(["add", "First job", "--name", "dep-first", "--to", "bench", "--for-user", "First step."], "thr_chief");
  const depOut = await ok(
    ["add", "Second job", "--name", "dep-second", "--to", "bench", "--depends", "dep-first", "--for-user", "Second step.", "--start"],
    "thr_chief",
  );
  assert.match(depOut, /waiting on dep-first/i);
  assert.equal(live.prepare("SELECT status FROM tasks WHERE id = 'dep-second'").get().status, "ready");
  assert.equal(spawned.length, 0);
  const directStart = await cli(["start", "dep-second"], "thr_chief");
  assert.notEqual(directStart.exitCode, 0);
  assert.match(directStart.stderr, /waits for dep-first/i);
  assert.equal(live.prepare("SELECT status FROM tasks WHERE id = 'dep-second'").get().status, "ready");
  assert.equal(spawned.length, 0);

  live.prepare("UPDATE tasks SET status = 'running', started_at = ? WHERE id = 'dep-first'").run(Date.now());
  const badBrief = await cli(["brief", "--task", "dep-first"], "thr_chief");
  assert.notEqual(badBrief.exitCode, 0);
  assert.match(badBrief.stderr, /wait until it is Done and reviewed/i);
  live.prepare("UPDATE tasks SET status = 'done', review_mode = 'none', finished_at = ? WHERE id = 'dep-first'").run(Date.now());
  await ok(["brief", "--task", "dep-first"], "thr_chief");
  await ok(["start", "dep-second"], "thr_chief");
  assert.equal(live.prepare("SELECT status FROM tasks WHERE id = 'dep-second'").get().status, "running");
});
