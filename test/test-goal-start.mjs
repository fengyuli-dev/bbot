import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

process.env.BB_TEAM_RECONCILE_DELAY_MS = "1";

const GOAL = "Read the example rules and summarize three of them.";
const CRITERIA = "The reply has exactly three bullets, each stating a different rule.";
const INTRO = "Introduce yourself in one sentence as the lead for this goal.";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bb-goal-start-"));
  const roles = join(root, ".bbot", "roles");
  const put = async (rel, text) => {
    const path = join(roles, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
  };
  await put("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n\n## How work flows\n\nPlan and delegate.\n");
  await put("agent-team/references/bb.md", [
    "### Goal lead", "", "Lead {goalId}: plan from its recorded goal and criteria.", "",
    "### Chief: front", "", "Run the team.", "",
    "### Team message label", "", "Team update for this goal", "",
    "### Chief team message label", "", "Team update for the Chief", "",
    "### Instructions changed", "", "Instructions changed: {path}", "",
    "### Role changed", "", "Role changed: {path}", "",
    "### Rules", "", "Follow the approval rules and user holds.", "",
  ].join("\n"));
  await put("agent-team/references/user-facing.md", "# Talking with the user\n\nReport verified results.\n");
  await put("team-chief-of-staff/SKILL.md", "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n---\n\n# Chief\n");
  await put("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\n# Goal lead\n\nStart by planning the brief.\n");

  const threads = new Map();
  const spawned = [];
  const sent = [];
  let failSpawns = 0;
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          if (failSpawns > 0) {
            failSpawns--;
            throw new Error("simulated launch failure");
          }
          const thread = makeThreadResponse({ id: `thr_${spawned.length + 1}`, status: "idle", title: payload.title });
          spawned.push({ thread, ...payload });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(message); },
        update: async () => {},
        archive: async () => {},
        stop: async () => {},
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        events: { list: async () => [] },
        promptHistory: async () => [],
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);
  const initialDb = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    initialDb.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  host.bb.storage.database().prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();

  const run = (argv, threadId) => host.harness.behavior.runCli(argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const result = await run(argv, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const text = (message) => message.input.map((block) => block.text).join("\n");
  const prompt = (launch) => launch.prompt ?? launch.input.map((block) => block.text).join("\n");
  const leadLaunch = (lead) => spawned.find((item) => item.thread.id === lead);
  const plan = (id) => host.bb.storage.database().prepare(
    "SELECT t.* FROM goals g JOIN tasks t ON t.id = g.plan_task_id WHERE g.id = ?",
  ).get(id);
  const add = async (title, { criteria = CRITERIA, chief = false } = {}) => {
    const out = await ok([
      "goal", "add", GOAL, "--title", title,
      ...(criteria === null ? [] : ["--criteria", criteria]),
    ], chief ? "thr_chief" : undefined);
    const id = Number(out.match(/O-(\d+)/)[1]);
    return { id, lead: out.match(/@thread:(\S+)/)?.[1] ?? null, out };
  };
  return {
    host, roles, root, threads, spawned, sent, run, ok, text, prompt, leadLaunch, plan, add,
    db: () => host.bb.storage.database(),
    failNextSpawn: () => { failSpawns++; },
    reload: async () => { host = await host.harness.lifecycle.reload(plugin); },
    dispatch: (threadId, initiator, senderThreadId, text) =>
      host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({
        thread: { id: threadId }, initiator, senderThreadId,
        input: { blocks: [{ type: "text", text, mentions: [] }] },
      })),
    put,
  };
}

test("a Chief-created goal briefs its lead directly instead of waiting for a missing handoff", async (t) => {
  const f = await fixture(t);
  const { id, lead } = await f.add("project-rules-summary", { chief: true });

  assert.equal(f.plan(id).status, "running");
  const launch = f.leadLaunch(lead);
  assert.ok(launch);
  assert.match(f.prompt(launch), new RegExp(`Lead goal o-${id}: project-rules-summary`));
  assert.match(f.prompt(launch), new RegExp(GOAL.replace(/[.*]/g, "\\$&")));
  assert.match(f.prompt(launch), /Done when:\nThe reply has exactly three bullets/);
  assert.doesNotMatch(f.prompt(launch), new RegExp(INTRO));
  assert.equal(f.sent.filter((message) => message.threadId === lead).length, 0, "the first prompt is the brief, not a second handoff");
});

test("a goal added by the user from the board starts without a Chief handoff", async (t) => {
  const f = await fixture(t);
  const { id, lead } = await f.add("board-rules-summary");

  assert.equal(f.plan(id).status, "running");
  assert.match(f.prompt(f.leadLaunch(lead)), new RegExp(GOAL.replace(/[.*]/g, "\\$&")));
  assert.match(f.prompt(f.leadLaunch(lead)), /Done when:/);
  assert.equal(f.sent.filter((message) => message.threadId === "thr_chief" && f.text(message).includes(GOAL)).length, 0);
});

test("an unbriefed goal opens its lead in Backlog, never Running", async (t) => {
  const f = await fixture(t);
  const { id, lead } = await f.add("unbriefed-idea", { criteria: null });

  assert.equal(f.plan(id).status, "backlog");
  assert.equal(f.plan(id).started_at, null);
  assert.match(f.prompt(f.leadLaunch(lead)), new RegExp(INTRO));
  const firstLine = (await f.ok(["show", `o-${id}`])).split("\n")[0];
  assert.match(firstLine, /Backlog/);
  assert.doesNotMatch(firstLine, /Running/);
});

test("adding criteria by edit briefs once, and a later edit never rebriefs", async (t) => {
  const f = await fixture(t);
  const { id, lead } = await f.add("criteria-later", { criteria: null });
  assert.equal(f.plan(id).status, "backlog");

  await f.ok(["goal", "edit", `O-${id}`, "--criteria", CRITERIA]);
  assert.equal(f.plan(id).status, "running");
  const briefs = f.sent.filter((message) => message.threadId === lead && f.text(message).includes(GOAL));
  assert.equal(briefs.length, 1);
  assert.match(f.text(briefs[0]), /Done when:/);

  await f.ok(["goal", "edit", `O-${id}`, "--criteria", `${CRITERIA} Include the source.`]);
  assert.equal(f.plan(id).status, "running");
  assert.equal(f.sent.filter((message) => message.threadId === lead && f.text(message).includes(GOAL)).length, 1);
});

test("criteria edits leave Review, Needs you with an open question, and Done untouched", async (t) => {
  const f = await fixture(t);
  const reviewing = await f.add("reviewing-goal");
  f.db().prepare("UPDATE tasks SET status = 'review', reviewer_thread_id = 'thr_goal_review' WHERE id = ?").run(`o-${reviewing.id}`);
  const waiting = await f.add("waiting-goal");
  f.db().prepare("UPDATE tasks SET status = 'needs_you', waiting_for = 'the Chief' WHERE id = ?").run(`o-${waiting.id}`);
  f.db().prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('user', ?, ?, 'Example user decision', 'Open question', 'pending', 1)`)
    .run(waiting.lead, `o-${waiting.id}`);
  const done = await f.add("done-goal");
  f.db().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(`o-${done.id}`);
  const before = f.sent.length;

  for (const goal of [reviewing, waiting, done]) await f.ok(["goal", "edit", `O-${goal.id}`, "--criteria", `${CRITERIA} Edited.`]);

  assert.equal(f.plan(reviewing.id).status, "review");
  assert.equal(f.plan(reviewing.id).reviewer_thread_id, "thr_goal_review");
  assert.equal(f.plan(waiting.id).status, "needs_you");
  assert.equal(f.plan(waiting.id).waiting_for, "the Chief");
  assert.equal(f.db().prepare("SELECT status FROM approvals WHERE id = 1").get().status, "pending");
  assert.equal(f.plan(done.id).status, "done");
  assert.equal(f.sent.slice(before).filter((message) => [reviewing.lead, waiting.lead, done.lead].includes(message.threadId)).length, 0);
});

test("a Chief handoff and a lead's first job each mark work started", async (t) => {
  const f = await fixture(t);
  const handedOff = await f.add("chief-handoff", { criteria: null });
  await f.ok(["ask", `O-${handedOff.id}`, `${GOAL} Done when: ${CRITERIA}`], "thr_chief");
  assert.equal(f.plan(handedOff.id).status, "running");

  const firstJob = await f.add("first-job-start", { criteria: null });
  assert.equal(f.plan(firstJob.id).status, "backlog");
  await f.ok(["add", "Summarize the example rules", "--name", "rules-job", "--goal", `O-${firstJob.id}`, "--for-user", "Summarize the rules."], firstJob.lead);
  assert.equal(f.plan(firstJob.id).status, "running");
});

test("a direct user message starts a new goal, but team traffic does not", async (t) => {
  const f = await fixture(t);
  const direct = await f.add("direct-user-start", { criteria: null });
  assert.equal((await f.dispatch(direct.lead, "user", null, `${GOAL} Done when: ${CRITERIA}`)).action, "proceed");
  assert.equal(f.plan(direct.id).status, "running");

  const team = await f.add("team-traffic-only", { criteria: null });
  assert.equal((await f.dispatch(team.lead, "agent", "thr_chief", `${GOAL} Done when: ${CRITERIA}`)).action, "reject");
  assert.equal(f.plan(team.id).status, "backlog");
  await f.put("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\n# Goal lead\n\nPlan and check evidence.\n");
  await f.ok(["team", "sync"], "thr_chief");
  assert.equal(f.plan(team.id).status, "backlog");
});

test("Needs you survives user posts, Chief asks and jobs, while reply resumes the awaited answer", async (t) => {
  const f = await fixture(t);
  const needsYou = async (title) => {
    const goal = await f.add(title, { criteria: null });
    f.db().prepare("UPDATE tasks SET status = 'needs_you', attention = 'Waiting on user decision', waiting_for = 'the user' WHERE id = ?").run(`o-${goal.id}`);
    return goal;
  };
  const unchanged = (goal) => {
    assert.equal(f.plan(goal.id).status, "needs_you");
    assert.equal(f.plan(goal.id).attention, "Waiting on user decision");
    assert.equal(f.plan(goal.id).waiting_for, "the user");
  };

  const direct = await needsYou("question-user-post");
  await f.dispatch(direct.lead, "user", null, "This is not necessarily the answer");
  unchanged(direct);

  const asked = await needsYou("question-chief-ask");
  await f.ok(["ask", `O-${asked.id}`, "This may not resolve the open decision"], "thr_chief");
  unchanged(asked);

  const withJob = await needsYou("question-first-job");
  await f.ok(["add", "Unrelated preparation", "--name", "unrelated-prep", "--goal", `O-${withJob.id}`, "--for-user", "Prepare without deciding."], withJob.lead);
  unchanged(withJob);

  await f.ok(["reply", `o-${withJob.id}`, "The user answered the open decision"]);
  assert.equal(f.plan(withJob.id).status, "running");
  assert.equal(f.plan(withJob.id).attention, null);
  assert.equal(f.plan(withJob.id).waiting_for, null);
});

test("a failed launch keeps the brief for retry", async (t) => {
  const f = await fixture(t);
  f.failNextSpawn();
  const { id, out } = await f.add("retry-rules-summary");

  assert.match(out, /dispatcher will retry/);
  assert.equal(f.plan(id).status, "ready");
  const lead = (await f.ok(["goal", "lead", `O-${id}`])).trim().replace("@thread:", "");
  assert.equal(f.plan(id).status, "running");
  assert.match(f.prompt(f.leadLaunch(lead)), new RegExp(GOAL.replace(/[.*]/g, "\\$&")));
  assert.match(f.prompt(f.leadLaunch(lead)), /Done when:/);
});

test("a dispatcher start error cannot erase a pending first brief", async (t) => {
  const f = await fixture(t);
  f.failNextSpawn();
  const { id } = await f.add("error-retry-summary");
  f.db().prepare("UPDATE tasks SET status = 'needs_you', attention = 'Could not start its agent' WHERE id = ?").run(`o-${id}`);
  assert.equal(f.db().prepare("SELECT COUNT(*) n FROM task_activity WHERE task_id = ? AND kind = 'status' AND text LIKE '%Goal and criteria recorded; opening lead'").get(`o-${id}`).n, 1);

  const lead = (await f.ok(["goal", "lead", `O-${id}`])).trim().replace("@thread:", "");
  assert.equal(f.plan(id).status, "running");
  assert.match(f.prompt(f.leadLaunch(lead)), new RegExp(GOAL.replace(/[.*]/g, "\\$&")));
  assert.match(f.prompt(f.leadLaunch(lead)), /Done when:/);
});

test("a user hold prevents a pending brief; an explicit start after the hold sends it once", async (t) => {
  const f = await fixture(t);
  f.failNextSpawn();
  const { id } = await f.add("held-rules-summary");
  assert.equal(f.plan(id).status, "ready");

  await f.ok(["goal", "hold", `O-${id}`, "--reason", "Wait for my signal"]);
  const lead = (await f.ok(["goal", "lead", `O-${id}`])).trim().replace("@thread:", "");
  assert.equal(f.plan(id).status, "backlog");
  assert.match(f.prompt(f.leadLaunch(lead)), new RegExp(INTRO));
  assert.doesNotMatch(f.prompt(f.leadLaunch(lead)), new RegExp(GOAL.replace(/[.*]/g, "\\$&")));
  assert.equal(f.sent.filter((message) => message.threadId === lead && f.text(message).includes(GOAL)).length, 0);

  await f.ok(["goal", "hold", `O-${id}`, "--clear"]);
  await f.ok(["start", `o-${id}`]);
  assert.equal(f.plan(id).status, "running");
  const briefs = f.sent.filter((message) => message.threadId === lead && f.text(message).includes(GOAL));
  assert.equal(briefs.length, 1);
  assert.match(f.text(briefs[0]), /Done when:/);
});

test("a team update and plugin reload do not rebrief an open goal", async (t) => {
  const f = await fixture(t);
  const { id, lead } = await f.add("stable-rules-summary");
  const launchesBefore = f.spawned.length;
  const sendsBefore = f.sent.length;

  await f.put("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\n# Goal lead\n\nStart by planning the brief and checking evidence.\n");
  await f.ok(["team", "sync"], "thr_chief");
  await f.reload();
  assert.equal((await f.ok(["goal", "lead", `O-${id}`])).trim(), `@thread:${lead}`);

  assert.equal(f.spawned.length, launchesBefore, "no replacement lead");
  const newMessages = f.sent.slice(sendsBefore).filter((message) => message.threadId === lead);
  assert.equal(newMessages.filter((message) => f.text(message).includes(GOAL)).length, 0, "no repeated goal brief");
  assert.equal(newMessages.length, 0, "skill changes wait for a natural wake");

  await f.ok(["ask", `O-${id}`, "Continue with the current goal."], "thr_chief");
  const naturalWake = f.sent.slice(sendsBefore).filter((message) => message.threadId === lead);
  assert.equal(naturalWake.length, 1);
  assert.doesNotMatch(f.text(naturalWake[0]), new RegExp(`Lead goal o-${id}`));
});

test("goals already present at upgrade keep their state and get no first-goal message", async (t) => {
  const f = await fixture(t);
  const ready = await f.add("existing-ready", { criteria: null });
  const held = await f.add("existing-held", { criteria: null });
  const db = f.db();
  db.prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(`o-${ready.id}`);
  await f.ok(["goal", "hold", `O-${held.id}`, "--reason", "Keep the existing pause"]);
  for (const goal of [ready, held]) db.prepare("INSERT INTO meta (key, value) VALUES (?, 1)").run(`goalStartLegacy:${goal.id}`);
  db.prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at)
    VALUES ('user', ?, ?, 'Change the example service', 'Existing approval', 'pending', 1)`)
    .run(held.lead, `o-${held.id}`);
  const before = [ready, held].map((goal) => ({ ...f.plan(goal.id) }));
  const sentBefore = f.sent.length;
  const spawnedBefore = f.spawned.length;

  await f.reload();
  for (const goal of [ready, held]) {
    assert.equal((await f.ok(["goal", "lead", `O-${goal.id}`])).trim(), `@thread:${goal.lead}`);
    assert.equal(f.plan(goal.id).status, goal === ready ? "ready" : "backlog");
  }
  assert.equal(f.db().prepare("SELECT status FROM approvals WHERE id = 1").get().status, "pending");
  assert.deepEqual([ready, held].map((goal) => f.db().prepare("SELECT user_hold_reason FROM goals WHERE id = ?").get(goal.id).user_hold_reason), [null, "Keep the existing pause"]);
  assert.equal(f.sent.slice(sentBefore).filter((message) => [ready.lead, held.lead].includes(message.threadId)).length, 0);
  assert.equal(f.spawned.length, spawnedBefore);
  assert.equal(f.plan(ready.id).updated_at, before[0].updated_at);
  assert.equal(f.plan(held.id).updated_at, before[1].updated_at);

  await f.ok(["goal", "edit", `O-${ready.id}`, "--criteria", CRITERIA]);
  await f.dispatch(ready.lead, "user", null, `${GOAL} Done when: ${CRITERIA}`);
  await f.ok(["add", "Existing goal job", "--name", "existing-job", "--goal", `O-${ready.id}`, "--for-user", "Check the existing goal."], ready.lead);
  assert.equal(f.plan(ready.id).status, "ready", "legacy edits and work messages keep the old state");
  assert.equal(f.sent.slice(sentBefore).filter((message) => [ready.lead, held.lead].includes(message.threadId)).length, 0);

  const fresh = await f.add("fresh-after-upgrade");
  assert.equal(f.plan(fresh.id).status, "running");
  assert.match(f.prompt(f.leadLaunch(fresh.lead)), /Done when:/);
});
