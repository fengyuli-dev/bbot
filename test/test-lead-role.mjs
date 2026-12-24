import { fixtureId } from "./fixture-id.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const LEAD = "LEAD ROLE MARKER";
const GUIDE = "USER FACING MARKER";
const CHIEF = "CHIEF ROLE MARKER";
const RULES = "RULES MARKER";

async function writeSkills(dir, { lead = true } = {}) {
  const at = (rel, text) => mkdir(join(dir, rel, ".."), { recursive: true }).then(() => writeFile(join(dir, rel), text));
  await at("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n\n## How work flows\n\nWork flows.\n");
  await at("agent-team/references/bb.md", [
    "### Goal lead", "", "Lead template for {goalId}.", "",
    "### Chief: front", "", "Chief front.", "",
    "### Rules", "", RULES, "",
  ].join("\n"));
  await at("agent-team/references/user-facing.md", `# Talking with the user\n\n${GUIDE}\n`);
  await at("team-chief-of-staff/SKILL.md", `---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n---\n\n${CHIEF}\n`);
  if (lead) await at("team-goal-lead/SKILL.md", `---\nname: team-goal-lead\n---\n\n${LEAD}\n`);
}

test("goal leads run on team-goal-lead and the user-facing guide and settle stuck reviews; old office roles get nothing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-team-lead-"));
  const skills = join(root, ".bbot", "roles");
  await writeSkills(skills);
  const threads = new Map();
  let n = 0;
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
          const thread = makeThreadResponse({ id: `thr_${++n}`, status: "idle", title: payload.title });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async () => {},
        update: async () => {},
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
  const cli = (argv, threadId) => host.harness.behavior.runCli(argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const r = await cli(argv, threadId);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const instructions = async (pluginMetadata) =>
    (await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ pluginMetadata }))).instructions ?? "";

  live.prepare(`INSERT INTO goals (id, title, text, criteria, created_at, updated_at)
    VALUES (9, 'Qualify the candidate', 'Qualify the candidate', 'Pass the gate', 1, 1)`).run();
  await ok(["goal", "lead", fixtureId("O", 9)]);
  await ok(["ask", fixtureId("O", 9), "Open the lead"], "thr_chief");
  const goal = live.prepare("SELECT g.plan_task_id, t.thread_id AS lead FROM goals g JOIN tasks t ON t.id = g.plan_task_id WHERE g.id = 9").get();

  const leadText = await instructions({ role: "coordinator", taskId: goal.plan_task_id });
  assert.match(leadText, new RegExp(LEAD));
  assert.match(leadText, new RegExp(GUIDE));
  assert.equal(leadText.split(RULES).length - 1, 1, "the approval rules appear once");
  assert.doesNotMatch(leadText, new RegExp(CHIEF));
  assert.match(leadText, new RegExp(String.raw`Lead template for ${fixtureId("O", 9)}`));
  const chiefText = await instructions({ role: "chief" });
  assert.match(chiefText, new RegExp(CHIEF));
  assert.match(chiefText, new RegExp(GUIDE));
  assert.doesNotMatch(chiefText, new RegExp(LEAD));
  // Old office threads (the Chief's and goals') get no role instructions.
  assert.equal(await instructions({ role: "office" }), "");
  assert.equal(await instructions({ role: "goal-office", goalId: "9" }), "");

  // A role file that disappears mid-install keeps its loaded text.
  await unlink(join(skills, "team-goal-lead", "SKILL.md"));
  await unlink(join(skills, "agent-team", "references", "user-facing.md"));
  await ok(["team", "sync"]);
  const kept = await instructions({ role: "coordinator", taskId: goal.plan_task_id });
  assert.match(kept, new RegExp(LEAD));
  assert.match(kept, new RegExp(GUIDE));

  // A fresh start without them says so and names who fixes it.
  await new Promise((resolve) => setTimeout(resolve, 300));
  host = await host.harness.lifecycle.reload(plugin);
  const missing = await instructions({ role: "coordinator", taskId: goal.plan_task_id });
  assert.match(missing, /Your role skill team-goal-lead is not installed .*Ask @ops/);
  assert.match(missing, /user-facing guide .* is not installed .*Ask @ops/);
  await writeSkills(skills);
  await ok(["team", "sync"]);

  // A goal's lead may settle its own job only once review stopped converging.
  await ok(["add", "Candidate check", "--name", "candidate-check", "--goal", fixtureId("O", 9), "--for-user", "Check the candidate."], goal.lead);
  const stuck = (rounds) =>
    host.bb.storage.database().prepare("UPDATE tasks SET status = 'needs_you', review_rounds = ? WHERE id = 'candidate-check'").run(rounds);
  stuck(1);
  assert.notEqual((await cli(["move", "candidate-check", "done"], goal.lead)).exitCode, 0);
  stuck(4);
  await ok(["move", "candidate-check", "done"], goal.lead);
  await ok(["add", "Other check", "--name", "other-check", "--for-user", "Check something else."], "thr_chief");
  host.bb.storage.database().prepare("UPDATE tasks SET status = 'needs_you', review_rounds = 4 WHERE id = 'other-check'").run();
  assert.notEqual((await cli(["move", "other-check", "done"], goal.lead)).exitCode, 0);
  // Let the Done notice finish before the host closes its database.
  await new Promise((resolve) => setTimeout(resolve, 300));
});
