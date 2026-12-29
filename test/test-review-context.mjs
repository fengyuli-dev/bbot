import { fixtureId } from "./fixture-id.mjs";
import { bootTeam } from "./team-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import plugin from "../dist/server.js";

// A job or its review may run on any provider, so each gets only the job's own goal.
test("job kickoff and review prompts carry only the job's own goal, and none for a one-off job", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-review-context-"));
  const protocols = join(root, ".bbot", "roles", "agent-team", "references", "bb.md");
  await mkdir(dirname(protocols), { recursive: true });
  await writeFile(join(root, ".bbot", "roles", "agent-team", "SKILL.md"), "---\nname: agent-team\n---\n\n# bbot\n");
  await writeFile(protocols, "### Chief: front\n\nChief.\n");
  t.after(() => rm(root, { recursive: true, force: true }));

  const { live: db, spawned: spawns, desk, ok } = await bootTeam(t, plugin, {
    root,
    agentSkillIds: ["agent-team-commands"],
    pointers: false,
    autoReload: false,
    review: false,
  });
  desk("ops", "thr_ops_desk");
  desk("critic", "thr_critic_desk");
  const goal = db.prepare(`INSERT INTO goals (text, criteria, title, lead_title, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`);
  goal.run("Own goal in the user's words", "OWN-CRITERIA: soak passes", "own-goal", "own-lead");
  goal.run("Other goal about a separate project", "OTHER-CRITERIA: details from another goal", "other-goal", "other-lead");
  const spawnPrompt = (taskId, role) => {
    const s = spawns.find((a) => a.pluginMetadata?.taskId === taskId && a.pluginMetadata.role === role);
    assert.ok(s, `a ${role} was spawned for ${taskId}`);
    return s.prompt;
  };
  // Spawned threads are numbered in spawn order.
  const workerThread = (taskId) => `thr_${spawns.findIndex((a) => a.pluginMetadata?.taskId === taskId && a.pluginMetadata.role === "worker") + 1}`;

  await ok(["add", "goal-job", "--name", "goal-job", "--to", "ops", "--goal", fixtureId("O", 1), "--review", "agent", "--start", "--brief", "Do the goal job."]);
  await ok(["done", "--summary", "Did it.", "--for-user", "Did it."], workerThread("goal-job"));
  for (const role of ["worker", "reviewer"]) {
    const withGoal = spawnPrompt("goal-job", role);
    assert.match(withGoal, /own-goal: Own goal in the user's words/, `${role} gets its goal's title and words`);
    assert.match(withGoal, /OWN-CRITERIA/, `${role} gets its goal's criteria`);
    assert.doesNotMatch(withGoal, /OTHER-CRITERIA|separate project|other-goal/, `${role} gets no other goal`);
  }

  await ok(["add", "one-off", "--name", "one-off", "--to", "ops", "--review", "agent", "--start", "--brief", "A one-off chore."]);
  await ok(["done", "--summary", "Completed one-off chore.", "--for-user", "Done."], workerThread("one-off"));
  for (const role of ["worker", "reviewer"]) {
    const oneOff = spawnPrompt("one-off", role);
    assert.doesNotMatch(oneOff, /OWN-CRITERIA|OTHER-CRITERIA|own-goal|other-goal|user's goal/, `a one-off ${role} gets no goal`);
  }
});
