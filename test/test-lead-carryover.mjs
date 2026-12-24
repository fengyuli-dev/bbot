import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("goal add --lead-from reuses a closed goal's live lead with routing, instructions, and quiet turns following it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-team-carryover-"));
  const skills = join(root, ".bbot", "roles");
  const at = (rel, text) => mkdir(join(skills, rel, ".."), { recursive: true }).then(() => writeFile(join(skills, rel), text));
  await at("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n\n## How work flows\n\nWork flows.\n");
  await at("agent-team/references/bb.md", [
    "### Goal lead", "", "Lead template for {goalId} ({goal}).", "",
    "### Goal inbox", "", "Goal inbox tail.", "",
    "### Team message label", "", "Team update for this goal", "",
    "### Chief team message label", "", "Team update for the Chief", "",
    "### Rules", "", "Rules marker.", "",
  ].join("\n"));
  await at("agent-team/references/user-facing.md", "# Talking with the user\n\nGuide.\n");
  await at("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\nLead role.\n");

  const threads = new Map();
  const timelines = new Map();
  const prompts = new Map();
  const spawned = [];
  const sent = [];
  const unarchived = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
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
          const thread = makeThreadResponse({ id: `thr_${spawned.length + 1}`, status: "idle", title: payload.title });
          spawned.push({ thread, ...payload });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(message); },
        update: async ({ threadId, title }) => {
          const thread = threads.get(threadId);
          if (thread && title) threads.set(threadId, { ...thread, title });
        },
        archive: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (thread) threads.set(threadId, { ...thread, archivedAt: Date.now() });
        },
        unarchive: async ({ threadId }) => {
          unarchived.push(threadId);
          const thread = threads.get(threadId);
          if (thread) threads.set(threadId, { ...thread, archivedAt: null });
        },
        timeline: async ({ threadId }) => ({
          rows: timelines.get(threadId) ?? [],
          timelinePage: { olderCursor: null },
        }),
        promptHistory: async ({ threadId }) => prompts.get(threadId) ?? [],
        events: { list: async () => [] },
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  threads.set("thr_critic", makeThreadResponse({ id: "thr_critic", status: "idle" }));
  threads.set("thr_bench", makeThreadResponse({ id: "thr_bench", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'critic'").run("thr_critic");
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'bench'").run("thr_bench");

  const cli = (argv, threadId) => host.harness.behavior.runCli(argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const res = await cli(argv, threadId);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const rpc = (method, input) => host.harness.behavior.callRpc(method, input);
  const allText = (m) => m.input.map((b) => b.text).join("\n");

  // 1. Create O-n and reject --lead-from while O-n is still open (no orphan goal created).
  const g1Out = await ok(["goal", "add", "Qualify v9 weights", "--title", "Qualify v9 weights", "--criteria", "Accuracy passes"], "thr_chief");
  const g1 = Number(g1Out.match(/O-(\d+)/)[1]);
  const lead1 = g1Out.match(/@thread:(\S+)/)[1];
  const goalsBefore = live.prepare("SELECT COUNT(*) n FROM goals").get().n;
  const openFail = await cli(["goal", "add", "Roll out v9", "--title", "Roll out v9", "--lead-from", `O-${g1}`], "thr_chief");
  assert.notEqual(openFail.exitCode, 0);
  assert.match(openFail.stderr, /still open/);
  assert.equal(live.prepare("SELECT COUNT(*) n FROM goals").get().n, goalsBefore, "failed validation must not leave an orphan goal");

  // Close O-n via done + @critic approval (so O-n is met and its lead remains live).
  await ok(["done", "--for-user", "v9 passed qualification.", "--summary", "All accuracy gates passed."], lead1);
  await ok(["review", `o-${g1}`, "--approve", "--notes", "Verified all gates."], "thr_critic");
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(g1).status, "met");

  // 2. Create follow-on goal O-n reusing O-n's live lead.
  const spawnedBefore = spawned.length;
  const g2Out = await ok([
    "goal", "add", "Roll out v2 to staging",
    "--title", "Roll out v9 to prod",
    "--criteria", "v9 serves production traffic with approval",
    "--lead-title", "rollout-v9-prod",
    "--lead-from", `O-${g1}`,
  ], "thr_chief");
  const g2 = Number(g2Out.match(/O-(\d+)/)[1]);
  assert.equal(spawned.length, spawnedBefore, "must reuse live lead without spawning a new thread");
  assert.match(g2Out, new RegExp(`reusing lead from O-${g1}.*@thread:${lead1}`));
  assert.equal((await ok(["goal", "lead", `O-${g2}`])).trim(), `@thread:${lead1}`);
  assert.equal(threads.get(lead1).title, "rollout-v9-prod");

  // Handoff notice reached the reused lead hidden from the user.
  const handoff = sent.at(-1);
  assert.equal(handoff.threadId, lead1);
  assert.equal(handoff.input[0].text, "Team update for this goal");
  assert.equal(handoff.input[1].visibility, "agent-only");
  assert.match(allText(handoff), new RegExp(`You now lead O-${g2}.*carrying over from O-${g1}`));
  assert.match(allText(handoff), /v9 serves production traffic/);

  // Quiet state lists the reused lead once (no duplicate across met O-n + open O-n).
  const quiet = await rpc("lead_quiet_state", { threadId: lead1 });
  assert.equal(quiet.isLead, true);
  assert.equal(quiet.leadThreadIds.filter((id) => id === lead1).length, 1, "reused lead must not be duplicated in leadThreadIds");

  // Cannot reuse the same lead again while O-n is open (referencing either O-n or O-n).
  const inUseFail = await cli(["goal", "add", "Third goal", "--title", "Third goal", "--lead-from", `O-${g1}`], "thr_chief");
  assert.notEqual(inUseFail.exitCode, 0);
  assert.match(inUseFail.stderr, new RegExp(`already leads open goal O-${g2}`));

  // bb.agents.configure resolves the reused thread to O-n even though spawn pluginMetadata still says o-n.
  const configured = await host.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      pluginMetadata: { role: "coordinator", taskId: `o-${g1}` },
      thread: { id: lead1 },
    }),
  );
  assert.match(configured.instructions ?? "", new RegExp(`Lead template for O-${g2} \\(o-${g2}\\)`));
  assert.match(configured.instructions ?? "", /Roll out v2 to staging/);

  // Jobs created by the reused lead attach to O-n and route updates/questions to lead1 as O-n.
  await ok(["add", "Stage prod rollout", "--name", "stage-v9-prod", "--to", "bench", "--for-user", "Stage the v9 rollout."], lead1);
  const jobRow = live.prepare("SELECT goal_id, parent_id FROM tasks WHERE id = 'stage-v9-prod'").get();
  assert.deepEqual(jobRow, { goal_id: g2, parent_id: `o-${g2}` });
  live.prepare("UPDATE tasks SET status = 'running', thread_id = 'thr_stage' WHERE id = 'stage-v9-prod'").run();
  threads.set("thr_stage", makeThreadResponse({ id: "thr_stage", status: "active" }));
  await ok(["report", "--progress", "--now", "Staging rollout now"], "thr_stage");
  assert.equal(sent.at(-1).threadId, lead1);
  assert.equal(sent.at(-1).input[0].text, "Team update for this goal");
  assert.match(allText(sent.at(-1)), /Staging rollout now/);

  // ask O-n and ask O-n both reach lead1 wrapped as hidden team traffic; replies from lead1 point to O-n.
  await ok(["ask", `O-${g2}`, "Check prod readiness"], "thr_chief");
  assert.equal(sent.at(-1).threadId, lead1);
  assert.equal(sent.at(-1).input[0].text, "Team update for this goal");
  await ok(["ask", `O-${g1}`, `Need a number from ${fixtureId("O", 1)}`], "thr_chief");
  assert.equal(sent.at(-1).threadId, lead1);
  assert.equal(sent.at(-1).input[0].text, "Team update for this goal");
  await ok(["ask", "@bench", "Run final check"], lead1);
  assert.equal(sent.at(-1).threadId, "thr_bench");
  assert.match(sent.at(-1).input[0].text, new RegExp(`reply: \`bb bbot ask O-${g2}`));

  // User messages in lead1 go to O-n and do NOT auto-reopen met O-n.
  prompts.set(lead1, [{ createdAt: Date.now() + 1000, input: [{ type: "text", text: "How is rollout going?" }] }]);
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(lead1), lastAssistantText: "Staging is underway." });
  assert.equal(live.prepare("SELECT status FROM goals WHERE id = ?").get(g1).status, "met", `user turn on ${fixtureId("O", 2)} must not reopen ${fixtureId("O", 1)}`);
  const criticFeedLines = live.prepare("SELECT text FROM chief_inbox WHERE recipient = 'critic'").all().map((r) => r.text);
  assert.ok(criticFeedLines.some((l) => l.includes(`USER → O-${g2} lead`) && l.includes("How is rollout going?")));

  // Reopening O-n while O-n is open detaches O-n's thread so O-n gets a fresh lead without stealing lead1 from O-n.
  const reopenOut = await ok(["goal", "reopen", `O-${g1}`, "--note", `User asked for one more ${fixtureId("O", 1)} check`], "thr_chief");
  const reopenedLead1 = reopenOut.match(/@thread:(\S+)/)[1];
  assert.notEqual(reopenedLead1, lead1, `reopened ${fixtureId("O", 1)} must open a fresh lead while ${fixtureId("O", 2)} owns lead1`);
  assert.equal((await ok(["goal", "lead", `O-${g2}`])).trim(), `@thread:${lead1}`);

  // 3. Reusing a dropped goal's live lead restores frontThread, routing, quiet list, and unarchive protection.
  const g3Out = await ok(["goal", "add", "Explore old path", "--title", "Explore old path"], "thr_chief");
  const g3 = Number(g3Out.match(/O-(\d+)/)[1]);
  const dropLead = g3Out.match(/@thread:(\S+)/)[1];
  await ok(["goal", "drop", `O-${g3}`, "--note", "User pivoted to combined path"], "thr_chief");
  assert.equal((await rpc("lead_quiet_state", { threadId: dropLead })).isLead, false);
  assert.equal((await rpc("lead_quiet_state", { threadId: dropLead })).leadThreadIds.includes(dropLead), false);

  const spawnedBeforeDropReuse = spawned.length;
  const g4Out = await ok(["goal", "add", "Combined path", "--title", "Combined path", "--lead-from", `O-${g3}`], "thr_chief");
  const g4 = Number(g4Out.match(/O-(\d+)/)[1]);
  assert.equal(spawned.length, spawnedBeforeDropReuse);
  assert.equal((await ok(["goal", "lead", `O-${g4}`])).trim(), `@thread:${dropLead}`);

  const quietAfter = await rpc("lead_quiet_state", { threadId: dropLead });
  assert.equal(quietAfter.isLead, true);
  assert.ok(quietAfter.leadThreadIds.includes(dropLead));

  const hook = host.harness.inspection.registrations.hooks["message.dispatch"];
  const block = (text) => [{ type: "text", text, mentions: [] }];
  assert.equal((await hook(makeMessageDispatchHookContext({
    thread: { id: dropLead }, initiator: "agent", senderThreadId: "thr_bench", input: { blocks: block("Raw msg") },
  }))).action, "reject");

  await host.harness.behavior.emitThreadEvent("thread.archived", { thread: threads.get(dropLead) });
  assert.ok(unarchived.includes(dropLead), "reused lead for open goal must be unarchived");

  // Dropping O-n too removes dropLead from quiet threads and rejects --lead-from once archived.
  await ok(["goal", "drop", `O-${g4}`, "--note", "User done with combined path"], "thr_chief");
  const quietEnded = await rpc("lead_quiet_state", { threadId: dropLead });
  assert.equal(quietEnded.isLead, false);
  assert.equal(quietEnded.leadThreadIds.includes(dropLead), false);

  threads.set(dropLead, { ...threads.get(dropLead), archivedAt: Date.now() });
  const archivedFail = await cli(["goal", "add", "After archive", "--title", "After archive", "--lead-from", `O-${g4}`], "thr_chief");
  assert.notEqual(archivedFail.exitCode, 0);
  assert.match(archivedFail.stderr, /no longer live/);
});
