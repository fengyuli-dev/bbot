import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";

process.env.BB_TEAM_IDLE_RECHECK_MS = "20";
process.env.BB_TEAM_CRITIC_URGENT_MS = "5000";
process.env.BB_TEAM_CRITIC_BATCH_MS = "120000";
const { default: plugin, clipMiddle, criticRelevantAsk } = await import("../dist/server.js");

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (m) => m.input.map((b) => b.text).join("\n");

async function boot(t, { workspaceRoot } = {}) {
  const threads = new Map();
  const sent = [];
  let n = 0;
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: {
        list: async () => [{ id: "proj_test", name: "Workspace", sources: workspaceRoot ? [{ path: workspaceRoot, isDefault: true }] : [] }],
      },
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
          sent.push({ ...message, at: Date.now() });
        },
        update: async () => {},
        archive: async () => {},
        stop: async () => {},
        events: { list: async () => [] },
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
        promptHistory: async () => [],
        queuedMessages: { list: async () => [], delete: async () => {} },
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
  const desk = (handle, id) => {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run(id, handle);
  };
  return { host, threads, sent, live, cli, ok, row, run, desk };
}

test("Row 5: any team thread sends info directly to any job without changing or resuming it, and jobs answer each other straight back", async (t) => {
  const { sent, ok, cli, row, run, desk, live } = await boot(t);
  desk("critic", "thr_critic");
  desk("ops", "thr_ops");

  const g1 = Number((await ok(["goal", "add", "Theme refresh", "--title", "theme-refresh"], "thr_chief")).match(/O-(\d+)/)[1]);
  const lead1 = (await ok(["goal", "lead", `O-${g1}`])).trim().replace("@thread:", "");
  const g2 = Number((await ok(["goal", "add", "Workflow metrics", "--title", "workflow-metrics"], "thr_chief")).match(/O-(\d+)/)[1]);
  const lead2 = (await ok(["goal", "lead", `O-${g2}`])).trim().replace("@thread:", "");

  await ok(["add", "Metrics view job", "--name", "metrics-view-job", "--to", "bench", "--goal", `O-${g2}`, "--review", "none", "--for-user", "Metrics view job."], lead2);
  run("metrics-view-job", "thr_flow");

  // 1. Cross-goal lead messages another goal's job directly ("build artifacts ready, re-run integration suite").
  const beforeCross = sent.length;
  await ok(["reply", "metrics-view-job", "build artifacts ready, re-run integration suite"], lead1);
  const msg = sent.slice(beforeCross).find((m) => m.threadId === "thr_flow");
  assert.ok(msg, `message reached ${fixtureId("O", 2)} job directly`);
  assert.equal(msg.senderThreadId, lead1, `sender thread is ${fixtureId("O", 1)}'s lead, not ${fixtureId("O", 2)}'s`);
  assert.match(text(msg), new RegExp(`\\[from O-${g1}'s lead · reply: \`bb bbot ask O-${g1}`), `reply hint points back to ${fixtureId("O", 1)} lead`);

  // Cross-goal lead still cannot edit, stop, or move O-n's job.
  for (const cmd of [["edit", "metrics-view-job", "--title", "No"], ["stop", "metrics-view-job"], ["move", "metrics-view-job", "cancelled"]]) {
    const denied = await cli(cmd, lead1);
    assert.notEqual(denied.exitCode, 0, `${cmd.join(" ")} must stay forbidden`);
  }

  // 2. Peer info does NOT resume a held (needs_you) job, while its own manager DOES.
  live.prepare("UPDATE tasks SET status = 'needs_you', attention = 'Blocked on approval' WHERE id = 'metrics-view-job'").run();
  await ok(["reply", "metrics-view-job", "Heads up: main moved"], lead1);
  assert.equal(row("metrics-view-job").status, "needs_you", "unrelated peer cannot resume a held job");
  await ok(["reply", "metrics-view-job", "Proceed now"], lead2);
  assert.equal(row("metrics-view-job").status, "running", "the job's own lead resumes it");

  // 3. A job asks @critic a question, and @critic replies straight back to the job.
  await ok(["ask", "@critic", "What do you need in your feed?"], "thr_flow");
  const beforeCriticReply = sent.length;
  await ok(["reply", "metrics-view-job", "Keep USER lines, sign-offs, approvals and 10m batches."], "thr_critic");
  const criticMsg = sent.slice(beforeCriticReply).find((m) => m.threadId === "thr_flow");
  assert.ok(criticMsg && /\[from @critic · reply: `bb bbot ask @critic/.test(text(criticMsg)), "@critic replies straight to the job");

  // 4. Job-to-job question and straight-back answer (clears waiting_for).
  await ok(["add", "Helper job", "--name", "helper-job", "--to", "ops", "--goal", `O-${g2}`, "--review", "none", "--for-user", "Helper job."], lead2);
  run("helper-job", "thr_helper");
  const beforeJobAsk = sent.length;
  const askOut = await ok(["ask", "helper-job", "Which branch has the fixture?"], "thr_flow");
  assert.match(askOut, /End your turn to wait/);
  assert.equal(row("metrics-view-job").waiting_for, "job helper-job");
  const toHelper = sent.slice(beforeJobAsk).find((m) => m.threadId === "thr_helper");
  assert.ok(toHelper && /\[from job metrics-view-job · reply: `bb bbot reply metrics-view-job/.test(text(toHelper)));

  const beforeJobAnswer = sent.length;
  await ok(["reply", "metrics-view-job", "Use alice/direct-routes."], "thr_helper");
  const backToFlow = sent.slice(beforeJobAnswer).find((m) => m.threadId === "thr_flow");
  assert.ok(backToFlow && /\[from job helper-job · reply: `bb bbot reply helper-job/.test(text(backToFlow)));
  assert.equal(row("metrics-view-job").waiting_for, null, "direct job answer clears waiting_for");

  // 5. Self-reply and non-team thread are refused; peer note works during review.
  assert.notEqual((await cli(["reply", "metrics-view-job", "Talking to myself"], "thr_flow")).exitCode, 0);
  assert.notEqual((await cli(["reply", "metrics-view-job", "Stranger"], "thr_stranger")).exitCode, 0);
  assert.notEqual((await cli(["note", "--task", "metrics-view-job", "Stranger note"], "thr_stranger")).exitCode, 0);
  await ok(["note", "--task", "metrics-view-job", "Peer context note"], lead1);
  assert.ok(live.prepare("SELECT text FROM task_activity WHERE task_id = 'metrics-view-job' AND kind = 'progress'").all().some((r) => r.text.includes("Peer context note")));
});

test("Row 3: @critic feed drops member ask/report copies, keeps decisions/approvals/goals with middle clipping and 2m/10m cadence", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "critic-feed-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const skillsRoot = join(tmp, ".bbot", "roles");
  const writeFile = (rel, body) => {
    const p = join(tmp, ".bbot", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  writeFile("AGENTS.md", "# Workspace rules\n");
  writeFile("roles/agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n");
  writeFile("roles/agent-team/references/bb.md", [
    "### Critic feed", "Check updates.",
    "### Skill changed", "Skill {skill} changed in {repo}.",
    "### Operating model changed", "OM changed {path}",
    "### Instructions changed", "BB changed {path}",
    "### Role changed", "Role changed {path}",
    "### Team update", "Apply now.",
    "### Approval requested", "Approval A-{id}.",
    "### Approval granted", "Granted.",
    "### Approval denied", "Denied.",
    "### Approval revoked", "Revoked.",
  ].join("\n\n"));
  writeFile("roles/agent-team/references/user-facing.md", "# User facing\n");
  writeFile("roles/team-chief-of-staff/SKILL.md", "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n  team-name: Chief\n  team-mission: Chief.\n---\n\n# Chief\n");
  writeFile("roles/team-critic/SKILL.md", "---\nname: team-critic\nmetadata:\n  team-handle: critic\n  team-name: Critic\n  team-mission: Oversight.\n---\n\n# Critic\n");
  writeFile("roles/team-ops/SKILL.md", "---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Ops.\n---\n\n# Ops\n");

  const { sent, ok, run, desk, live } = await boot(t, { workspaceRoot: tmp });
  desk("critic", "thr_critic");
  desk("ops", "thr_ops");
  desk("writer", "thr_writer");
  await ok(["team", "sync"], undefined);

  // Unit checks for clipMiddle and criticRelevantAsk.
  const longBrief = "START " + "x".repeat(800) + " CONSTRAINTS: never touch prod.";
  const clipped = clipMiddle(longBrief, 600);
  assert.ok(clipped.length <= 600);
  assert.ok(clipped.startsWith("START "));
  assert.ok(clipped.endsWith("CONSTRAINTS: never touch prod."), "clipMiddle keeps constraints at the end");
  assert.equal(criticRelevantAsk("worker", "writer", "User said ship it"), false);
  assert.equal(criticRelevantAsk("desk", "ops", "User said check it"), false);
  assert.equal(criticRelevantAsk("chief", "writer", 'User said write the test summary'), false);
  assert.equal(criticRelevantAsk("chief", "ops", "Can you check the logs?"), false);
  assert.equal(criticRelevantAsk("chief", "ops", 'User said keep this example short'), true);
  assert.equal(criticRelevantAsk("coordinator", "ops", "New rule: one sender only"), true);

  // Clear initial critic inbox / sent baseline.
  live.prepare("DELETE FROM chief_inbox WHERE recipient = 'critic'").run();
  const startSent = sent.length;

  // Routine asks and reports MUST be dropped from @critic's feed.
  await ok(["add", "Worker task", "--name", "worker-task", "--to", "ops", "--review", "none", "--brief", longBrief, "--for-user", "Worker task."], "thr_chief");
  run("worker-task", "thr_worker");
  await ok(["ask", "@ops", "Routine status check?"], "thr_chief");
  await ok(["ask", "@writer", "Here is some report material."], "thr_worker");
  await ok(["report", "--progress", "50% done on worker-task"], "thr_worker");
  await ok(["report", "Desk routine progress"], "thr_ops");
  await settle();

  const criticInbox1 = live.prepare("SELECT text, urgent FROM chief_inbox WHERE recipient = 'critic'").all();
  assert.equal(criticInbox1.some((r) => /Routine status check|report material|50% done|Desk routine progress/.test(r.text)), false, "routine asks, @writer copies, and reports dropped from critic feed");
  const newTaskLine = criticInbox1.find((r) => r.text.startsWith("NEW TASK worker-task"));
  assert.ok(newTaskLine, "NEW TASK queued for @critic");
  assert.equal(newTaskLine.urgent, 0, "NEW TASK is batched (not urgent)");
  assert.ok(newTaskLine.text.includes("CONSTRAINTS: never touch prod."), "NEW TASK brief preserves trailing constraints");
  assert.equal(sent.slice(startSent).filter((m) => m.threadId === "thr_critic").length, 0, "batched NEW TASK does not wake @critic immediately");

  // Chief ask restating user words IS forwarded immediately (urgent) and wakes @critic once;
  // a second urgent item within the cooldown waits instead of double-waking [critic feed].
  await ok(["ask", "@ops", 'User said complete the example within two hours'], "thr_chief");
  await settle();
  const criticFeeds1 = sent.slice(startSent).filter((m) => m.threadId === "thr_critic" && text(m).includes("[critic feed]"));
  assert.equal(criticFeeds1.length, 1, "first urgent item flushes immediately");
  assert.match(text(criticFeeds1[0]), /complete the example within two hours/);

  // Second urgent item within cooldown (Chief approval request) stays queued in [critic feed] until cooldown elapses.
  await ok(["approval", "request", "Deploy prod function", "--details", "Why, change, undo"], "thr_chief");
  await settle();
  const criticFeeds2 = sent.slice(startSent).filter((m) => m.threadId === "thr_critic" && text(m).includes("[critic feed]"));
  assert.equal(criticFeeds2.length, 1, "urgent cooldown batches back-to-back urgent [critic feed] items");
  assert.ok(live.prepare("SELECT text, urgent FROM chief_inbox WHERE recipient = 'critic'").all().some((r) => /APPROVAL A-\d+ requested/.test(r.text) && r.urgent === 1), "approval request is queued urgent for @critic");

  // SKILL CHANGED: team-ops change does NOT notify @critic; AGENTS.md and team-critic DO.
  live.prepare("DELETE FROM chief_inbox WHERE recipient = 'critic'").run();
  writeFile("roles/team-ops/SKILL.md", "---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Ops v2.\n---\n\n# Ops\n");
  await ok(["team", "sync"], undefined);
  assert.equal(live.prepare("SELECT text FROM chief_inbox WHERE recipient = 'critic' AND text LIKE 'SKILL CHANGED%'").all().length, 0, "team-ops skill change skipped for @critic");

  writeFile("AGENTS.md", "# Workspace rules v2\n");
  writeFile("roles/team-critic/SKILL.md", "---\nname: team-critic\nmetadata:\n  team-handle: critic\n  team-name: Critic\n  team-mission: Oversight v2.\n---\n\n# Critic\n");
  await ok(["team", "sync"], undefined);
  const skillLines = live.prepare("SELECT text FROM chief_inbox WHERE recipient = 'critic' AND text LIKE 'SKILL CHANGED%'").all().map((r) => r.text);
  assert.ok(skillLines.some((l) => l.includes("AGENTS.md")), "AGENTS.md change notifies @critic");
  assert.ok(skillLines.some((l) => l.includes("team-critic")), "team-critic change notifies @critic");
});

test("Row 6: @writer gets automatic batched review confirmation only for jobs that actually sent material to @writer", async (t) => {
  const { ok, run, desk, live, threads } = await boot(t);
  desk("writer", "thr_writer");
  desk("critic", "thr_critic");

  // Job A: no report material sent to @writer -> @writer gets nothing on review approve.
  await ok(["add", "Internal tooling fix", "--name", "tooling-fix", "--to", "ops", "--review", "before", "--for-user", "Internal tooling fix."], "thr_chief");
  run("tooling-fix", "thr_tooling", "agent");
  await ok(["done", "--summary", "Fixed tooling", "--for-user", "Fixed tooling."], "thr_tooling");
  const revA = live.prepare("SELECT reviewer_thread_id FROM tasks WHERE id = 'tooling-fix'").get().reviewer_thread_id;
  threads.set(revA, makeThreadResponse({ id: revA, status: "active" }));
  await ok(["review", "--approve", "--notes", "Verified"], revA);
  await settle();
  assert.equal(live.prepare("SELECT COUNT(*) n FROM chief_inbox WHERE recipient = 'writer'").get().n, 0, "jobs that never sent material to @writer do not wake @writer");

  // Job B: worker sends report material to @writer -> @writer gets one batched REVIEWED confirmation automatically.
  await ok(["add", "Benchmark sweep", "--name", "bench-sweep", "--to", "bench", "--review", "before", "--for-user", "Benchmark sweep."], "thr_chief");
  run("bench-sweep", "thr_bench", "agent");
  await ok(["ask", "@writer", "Sweep result: 95th percentile 42 ms (unreviewed)"], "thr_bench");
  await ok(["done", "--summary", "Sweep finished: 42 ms", "--for-user", "Sweep finished at 42 ms."], "thr_bench");
  const revB = live.prepare("SELECT reviewer_thread_id FROM tasks WHERE id = 'bench-sweep'").get().reviewer_thread_id;
  threads.set(revB, makeThreadResponse({ id: revB, status: "active" }));
  await ok(["review", "--approve", "--notes", "Verified sweep"], revB);
  await settle();
  const writerMsgs = live.prepare("SELECT text, urgent FROM chief_inbox WHERE recipient = 'writer'").all();
  assert.equal(writerMsgs.length, 1);
  assert.match(writerMsgs[0].text, /REVIEWED: bench-sweep @bench "Benchmark sweep" passed @critic review/);
  assert.equal(writerMsgs[0].urgent, 0, "review confirmation is batched");
});
