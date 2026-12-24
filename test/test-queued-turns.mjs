import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
process.env.BB_TEAM_IDLE_RECHECK_MS = "80";
const { default: plugin } = await import("../dist/server.js");


async function writeSkills(dir) {
  const at = (rel, text) => mkdir(join(dir, rel, ".."), { recursive: true }).then(() => writeFile(join(dir, rel), text));
  await at("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n");
  await at("agent-team/references/bb.md", "### Goal lead\n\nLead for {goalId}.\n\n### Not converging\n\nNot converging.\n");
  await at("agent-team/references/user-facing.md", "# Talking with the user\n");
  await at("team-chief-of-staff/SKILL.md", "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n---\n\nChief.\n");
  await at("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\nLead.\n");
}

test("queued messages between turns are not stops, and replies join a running turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-team-queued-"));
  await writeSkills(join(root, ".bbot", "roles"));
  const threads = new Map();
  const queues = new Map();
  const retries = [];
  let history = [];
  const sent = [];
  let refuseSteer = false;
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
        send: async (payload) => {
          if (refuseSteer && payload.mode === "steer-if-active") throw new Error("Thread is not active");
          sent.push(payload);
        },
        queuedMessages: { list: async ({ threadId }) => queues.get(threadId) ?? [], delete: async () => ({}) },
        update: async () => {},
        stop: async () => {},
        archive: async () => {},
        events: { list: async () => history },
        retry: async (arg) => {
          retries.push(arg);
          threads.get(arg.threadId).status = "active";
          return { delivery: "sent", ok: true, attempt: 2 };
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
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const ok = async (argv, threadId) => {
    const r = await withReview(host, argv, { threadId, projectId: "proj_test" });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  const id = "light-job";
  const row = () => host.bb.storage.database().prepare("SELECT status, thread_id, silent_stops FROM tasks WHERE id = ?").get(id);
  await ok(["add", "Light job", "--name", id, "--to", "bench", "--level", "standard", "--for-user", "Theme.", "--start"], "thr_chief");
  const worker = row().thread_id;
  assert.ok(worker, "the job started");

  const turn = async (status) => {
    const thread = { ...threads.get(worker), status };
    threads.set(worker, thread);
    const { errors } = await host.harness.behavior.emitThreadEvent(`thread.${status}`, {
      thread, ...(status === "idle" ? { lastAssistantText: "Noted." } : {}),
    });
    assert.deepEqual(errors, []);
  };

  // A restart emits an error before BB schedules its retry. Even if it
  // waits for capacity, keep the original worker and reviewer.
  const interrupted = async (threadId, error = "Thread interrupted because bb restarted") => {
    const thread = { ...threads.get(threadId), status: "error" };
    threads.set(threadId, thread);
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.failed", { thread, error });
    assert.deepEqual(errors, []);
  };
  const restart = { state: "scheduled", payload: { kind: "retry", reason: "bb restarted" } };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 125));
  live.prepare("UPDATE tasks SET level = 'light' WHERE id = ?").run(id);
  await interrupted(worker);
  queues.set(worker, [restart]);
  await settle();
  assert.equal(row().status, "running");
  assert.equal(row().thread_id, worker);
  await turn("active");
  queues.set(worker, []);
  await settle();
  assert.equal(row().status, "running");

  assert.equal(retries.length, 0, "no duplicate of the built-in retry");
  const disconnect = "Thread interrupted because the host daemon disconnected";
  history = [
    { type: "system/error", data: { message: disconnect } },
    { type: "client/turn/requested", data: { requestId: "cut" } },
  ];
  await interrupted(worker, disconnect);
  await settle();
  await settle();
  assert.deepEqual(retries.map(r => r.turnRequestId), ["cut"]);
  assert.equal(row().thread_id, worker);
  await turn("active");

  const reviewer = "thr_reviewer";
  threads.set(reviewer, makeThreadResponse({ id: reviewer, status: "active" }));
  live.prepare("UPDATE tasks SET level = 'standard', status = 'review', reviewer_thread_id = ? WHERE id = ?").run(reviewer, id);
  threads.get(reviewer).providerId = "acp-devin";
  const empty = 'Send a message to continue.: {"cognition.ai/errorKind":"empty_response","cognition.ai/retryable":true}';
  history = [
    { type: "provider/error", data: { detail: empty } },
    { type: "client/turn/requested", data: { requestId: "empty" } },
  ];
  await interrupted(reviewer, empty);
  await interrupted(reviewer, empty);
  await settle();
  await settle();
  assert.deepEqual(retries.map(r => r.turnRequestId), ["cut", "empty"]);
  assert.equal(row().status, "review");
  history[1].data = { requestId: "again", retryOfRequestId: "empty", retryAttempt: 2 };
  await interrupted(reviewer, empty);
  await settle();
  await settle();
  assert.equal(retries.length, 2);
  assert.equal(row().status, "needs_you", "second empty response surfaces");
  live.prepare("UPDATE tasks SET status = 'review', attention = NULL WHERE id = ?").run(id);
  await interrupted(reviewer, empty.replace("true", "false"));
  assert.equal(row().status, "needs_you", "nonretryable failure surfaces immediately");
  live.prepare("UPDATE tasks SET status = 'review', attention = NULL WHERE id = ?").run(id);
  history = [];
  queues.set(reviewer, [{ ...restart, state: "waiting" }]);
  await interrupted(reviewer, "thread is in error state");
  await settle();
  assert.equal(row().status, "review");
  queues.set(reviewer, [{ ...restart, state: "failed_exhausted" }]);
  await settle();
  await settle();
  assert.equal(row().status, "needs_you", "an exhausted restart retry must surface");
  live.prepare("UPDATE tasks SET status = 'running', reviewer_thread_id = NULL, attention = NULL WHERE id = ?").run(id);

  // A reply to a running job joins its turn.
  await turn("active");
  await ok(["reply", id, "Brief update: keep provider icons on."], "thr_chief");
  const reply = sent.filter((m) => m.threadId === worker).at(-1);
  assert.equal(reply.mode, "steer-if-active");
  // A thread that refuses a steer (starting or stopping) still gets the message, queued.
  refuseSteer = true;
  await ok(["reply", id, "Second update."], "thr_chief");
  refuseSteer = false;
  const fallback = sent.filter((m) => m.threadId === worker).at(-1);
  assert.equal(fallback.mode, "queue-if-active");
  assert.match(fallback.input.map((b) => b.text).join("\n"), /Second update/);

  // Two turns end while messages still wait in BB's queue: neither is a stop.
  queues.set(worker, [{ state: "queued" }, { state: "queued" }]);
  await turn("idle");
  await turn("active");
  queues.set(worker, [{ state: "claimed" }]);
  await turn("idle");
  assert.equal(row().silent_stops, 0);
  assert.equal(row().thread_id, worker, "no re-draw while queued messages remain");
  // An idle with an empty queue is a real stop.
  queues.set(worker, []);
  await turn("active");
  await turn("idle");
  assert.equal(row().silent_stops, 1, "an idle with an empty queue is a stop");
  // BB 0.52 leaves a claimed row out of the queue list while it starts that row's turn, and the
  // thread still reads idle for a moment: the last queued reply must not count as a stop.
  await turn("active");
  const handoff = turn("idle");
  await new Promise((resolve) => setTimeout(resolve, 20));
  threads.set(worker, { ...threads.get(worker), status: "starting" });
  await turn("active");
  await handoff;
  assert.equal(row().silent_stops, 1, "the turn BB was starting from a claimed row is not a stop");
  assert.equal(row().thread_id, worker, "no re-draw during the hand-off");
  // Scheduled and exhausted rows do not start a turn now, and BB never sends a superseded retry on
  // its own, so none of them hides a stop.
  await turn("active");
  queues.set(worker, [{ state: "scheduled" }, { state: "failed_exhausted" }, { state: "waiting", waitingOn: { kind: "superseded" } }]);
  await turn("idle");
  assert.notEqual(row().thread_id, worker, "the second real stop re-draws the job");
});
