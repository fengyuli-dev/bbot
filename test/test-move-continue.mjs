import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_MOVE_CONTINUE_MS = "60";
process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
const { default: plugin } = await import("../dist/server.js");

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
    "### Not converging", "", "It is not converging and will not be raised again.", "",
  ].join("\n"));
  await at("agent-team/references/user-facing.md", `# Talking with the user\n\n${GUIDE}\n`);
  await at("team-chief-of-staff/SKILL.md", `---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n---\n\n${CHIEF}\n`);
  if (lead) await at("team-goal-lead/SKILL.md", `---\nname: team-goal-lead\n---\n\n${LEAD}\n`);
}

const sentText = (m) => m.input.map((b) => b.text).join("\n");
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

test("a directory switch continues the job instead of counting a silent stop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-team-move-"));
  const skills = join(root, ".bbot", "roles");
  await writeSkills(skills);
  const threads = new Map();
  const sent = [];
  const events = new Map();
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
        send: async (payload) => { sent.push(payload); },
        update: async () => {},
        stop: async () => {},
        archive: async () => {},
        events: {
          // Newest first, as BB returns them with order "desc".
          list: async ({ threadId, types }) => (types?.includes("system/operation") ? events.get(threadId) ?? [] : []),
        },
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
  host.bb.storage.database().prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const ok = async (argv, threadId) => {
    const r = await withReview(host, argv, { threadId, projectId: "proj_test" });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const id = "move-job";
  const row = () => host.bb.storage.database().prepare("SELECT status, thread_id, silent_stops FROM tasks WHERE id = ?").get(id);
  await ok(["add", "Move job", "--name", id, "--to", "bench", "--level", "standard", "--for-user", "Run it.", "--start"], "thr_chief");
  const worker = row().thread_id;
  assert.ok(worker, "the job started");
  const idle = async () => {
    const thread = { ...threads.get(worker), status: "idle" };
    threads.set(worker, thread);
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "The task worktree is ready. I will continue there." });
    assert.deepEqual(errors, []);
  };
  const continues = () => sent.filter((m) => m.threadId === worker && /now runs in \/w\/\.tmp\/repo-job/.test(sentText(m)));

  const move = { seq: 62, type: "system/operation", data: { operation: "environment_directory_update", status: "completed",
    metadata: { nextPath: "/w/.tmp/repo-job" } } };
  const turnStarted = (seq) => ({ seq, type: "turn/started", data: {} });

  // BB starts the next turn itself: the switch is not a stop and the board sends nothing.
  events.set(worker, [move, turnStarted(10)]);
  await idle();
  events.set(worker, [turnStarted(70), move, turnStarted(10)]);
  await settle();
  assert.equal(continues().length, 0, "BB's own continuation is not duplicated");
  assert.equal(row().silent_stops, 0, "a directory switch is not a silent stop");
  assert.equal(row().status, "running");
  assert.equal(row().thread_id, worker, "no re-draw");
  assert.match((await host.harness.behavior.callRpc("task_get", { id })).activity[0].text, /moved its thread to \/w\/\.tmp\/repo-job/);

  // That next turn ends without a board action: an ordinary silent stop.
  await idle();
  await settle();
  assert.equal(row().silent_stops, 1);
  assert.ok(sent.some((m) => m.threadId === worker && /ended your turn without a board action/.test(sentText(m))));

  // Nothing starts a turn after another switch: the board continues the job itself, once.
  events.set(worker, [{ ...move, seq: 120 }, turnStarted(100)]);
  await idle();
  await settle();
  assert.equal(continues().length, 1, "the board starts the next turn in the new directory");
  assert.equal(row().silent_stops, 1, "still not counted as a stop");
  assert.equal(row().thread_id, worker);
});
