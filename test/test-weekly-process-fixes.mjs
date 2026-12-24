import { fixtureId } from "./fixture-id.mjs";
import { withReview } from "./review-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const text = (m) => m.input.map((b) => b.text).join("\n");

async function boot(t, { workspaceRoot, ...extraSettings } = {}) {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    settings: extraSettings,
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
          const thread = makeThreadResponse({ id: `thr_${spawned.length + 1}`, status: "idle", title: payload.title });
          spawned.push({ thread, ...payload });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(message); },
        update: async () => {},
        archive: async () => {},
        stop: async () => {},
        events: { list: async () => [] },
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
  const ok = async (argv, threadId) => {
    const result = await withReview(host, argv, { threadId, projectId: "proj_test" });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  return { host, live, threads, spawned, sent, ok };
}

test("chief broadcasts and rule commands do not echo back to the chief", async (t) => {
  const { live, threads, sent, ok } = await boot(t);
  threads.set("thr_ops_desk", makeThreadResponse({ id: "thr_ops_desk", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_ops_desk' WHERE handle = 'ops'").run();

  const before = sent.length;
  await ok(["broadcast", "Test team update"], "thr_chief");
  await ok(["rule", "add", "Test rule"], "thr_chief");
  await ok(["rule", "rm", fixtureId("B", 1)], "thr_chief");
  await settle();

  // Routine broadcasts/rules defer to each thread's next natural wake and never echo back to Chief.
  assert.equal(sent.slice(before).length, 0, "Routine broadcasts do not wake threads immediately");
  const chiefPending = live.prepare("SELECT text FROM thread_updates WHERE thread_id = 'thr_chief' AND delivered_at IS NULL").all();
  const opsPending = live.prepare("SELECT text FROM thread_updates WHERE thread_id = 'thr_ops_desk' AND delivered_at IS NULL").all();
  assert.equal(chiefPending.length, 0, "Chief must not queue its own broadcasts");
  assert.equal(opsPending.length, 3, "Other live threads queue all three updates for their next wake");

  // Urgent broadcasts wake live threads at once and still never echo back to Chief.
  const beforeUrgent = sent.length;
  await ok(["broadcast", "--urgent", "STOP all deploys"], "thr_chief");
  await settle();
  const urgentMsgs = sent.slice(beforeUrgent);
  assert.equal(urgentMsgs.some((m) => m.threadId === "thr_chief"), false, "Chief must not receive its own urgent broadcast");
  const opsUrgent = urgentMsgs.filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(opsUrgent.length, 1, "Ops desk receives urgent broadcast plus the 3 queued updates in one message");
  assert.match(text(opsUrgent[0]), /STOP all deploys[\s\S]*\[team updates\][\s\S]*Test team update[\s\S]*Test rule[\s\S]*withdrawn/);
});

test("reviewed DONE notice includes @writer reminder and auto-withdrawn pending approval escalates", async (t) => {
  const { live, threads, sent, ok } = await boot(t);
  const added = await ok(["goal", "add", "Ship candidate", "--title", "Ship candidate"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];

  await ok(["add", "Prep MR", "--name", "prep-mr", "--to", "rollout", "--review", "before", "--for-user", "Prep MR."]);
  live.prepare(`UPDATE tasks SET goal_id = ?, parent_id = NULL, status = 'review', thread_id = 'thr_prep', reviewer_thread_id = 'thr_rev' WHERE id = 'prep-mr'`).run(goalId);
  threads.set("thr_prep", makeThreadResponse({ id: "thr_prep", status: "idle" }));
  threads.set("thr_rev", makeThreadResponse({ id: "thr_rev", status: "active" }));

  // Attach a pending approval to prep-mr before it finishes review.
  await ok(["approval", "request", "Deploy prod", "--details", "Test details"], "thr_prep");
  await settle();

  const before = sent.length;
  await ok(["ask", "@writer", "Prep MR result pending review"], "thr_prep");
  await ok(["review", "--approve", "--notes", "Looks good"], "thr_rev");
  await settle();

  const toLead = sent.slice(before).filter((m) => m.threadId === lead).map(text).join("\n");
  assert.match(toLead, /Passed @critic review\./);
  assert.doesNotMatch(toLead, /tell @writer it is reviewed/);
  assert.match(toLead, /pending approval A-\d+ auto-withdrawn/);
  const writerLines = live.prepare("SELECT text, urgent FROM chief_inbox WHERE recipient = 'writer'").all();
  assert.ok(writerLines.some((r) => /REVIEWED: prep-mr/.test(r.text) && r.urgent === 0), "@writer gets automatic batched review confirmation");

  // Moving a reviewMode=agent task to Done without passing review must NOT emit "Passed @critic review".
  await ok(["add", "Skipped review job", "--name", "skip-rev", "--to", "rollout", "--review", "before", "--for-user", "Skip rev."]);
  live.prepare(`UPDATE tasks SET goal_id = ?, parent_id = NULL, status = 'needs_you', thread_id = 'thr_skip' WHERE id = 'skip-rev'`).run(goalId);
  threads.set("thr_skip", makeThreadResponse({ id: "thr_skip", status: "idle" }));
  const beforeMove = sent.length;
  await ok(["move", "skip-rev", "done"], "thr_chief");
  await settle();
  const moveMsgs = sent.slice(beforeMove).filter((m) => m.threadId === lead).map(text).join("\n");
  assert.match(moveMsgs, /skip-rev[\s\S]*is DONE/);
  assert.doesNotMatch(moveMsgs, /Passed @critic review/);
});

test("syncSkills coalesces multiple changed skill files into one message per thread", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "skills-sync-"));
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
  writeSkill(
    "team-chief-of-staff/SKILL.md",
    "---\nname: team-chief-of-staff\nmetadata:\n  team-handle: chief\n  team-name: Chief\n  team-mission: Default contact.\n---\n\n# Chief\n",
  );
  writeSkill("team-goal-lead/SKILL.md", "---\nname: team-goal-lead\n---\n\n# Goal lead\n");
  writeSkill(
    "team-ops/SKILL.md",
    "---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Workspace upkeep.\n---\n\n# Ops\n",
  );

  const { live, threads, sent, ok } = await boot(t, { workspaceRoot: tmp });
  const added = await ok(["goal", "add", "Test sync", "--title", "Test sync"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  threads.set("thr_ops_desk", makeThreadResponse({ id: "thr_ops_desk", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_ops_desk' WHERE handle = 'ops'").run();

  // Baseline sync.
  await ok(["team", "sync"], "thr_chief");
  await settle();

  // Modify 5 skill files that all apply to Chief, goal lead, and/or desks.
  for (const rel of [
    "agent-team/SKILL.md",
    "agent-team/references/bb.md",
    "agent-team/references/user-facing.md",
    "team-chief-of-staff/SKILL.md",
    "team-goal-lead/SKILL.md",
  ]) {
    const p = join(skillsRoot, rel);
    writeFileSync(p, readFileSync(p, "utf8") + "\n<!-- sync test -->\n");
  }

  const before = sent.length;
  live.prepare("DELETE FROM chief_inbox WHERE recipient = ?").run(`goal:${goalId}`);
  await ok(["team", "sync"], undefined);
  await settle();

  // Non-urgent skill sync queues updates without waking any thread immediately.
  assert.equal(sent.slice(before).length, 0, "syncSkills does not wake live threads immediately");
  const leadThread = live.prepare("SELECT t.thread_id FROM goals g JOIN tasks t ON t.id = g.plan_task_id WHERE g.id = ?").get(goalId).thread_id;

  // Next natural wake on each thread delivers all queued skill updates coalesced into one message.
  await ok(["ask", "chief", "Natural wake for chief"], "thr_ops_desk");
  await ok(["ask", `O-${goalId}`, "Natural wake for lead"], "thr_chief");
  await ok(["ask", "@ops", "Natural wake for ops"], "thr_chief");
  await settle();

  const chiefMsgs = sent.slice(before).filter((m) => m.threadId === "thr_chief");
  const leadQueued = sent.slice(before).filter((m) => m.threadId === leadThread).map(text);
  const opsMsgs = sent.slice(before).filter((m) => m.threadId === "thr_ops_desk");
  assert.equal(chiefMsgs.length, 1, `Chief should receive 1 coalesced message, got ${chiefMsgs.length}`);
  assert.equal(leadQueued.length, 1, `Lead should receive 1 coalesced update, got ${leadQueued.length}`);
  assert.equal(opsMsgs.length, 1, `Ops desk should receive 1 coalesced message, got ${opsMsgs.length}`);
  assert.match(text(chiefMsgs[0]), /agent-team\/SKILL\.md/);
  assert.match(text(chiefMsgs[0]), /bb\.md/);
  assert.match(text(chiefMsgs[0]), /team-chief-of-staff\/SKILL\.md/);
  assert.match(leadQueued[0], /agent-team\/SKILL\.md/);
  assert.match(leadQueued[0], /bb\.md/);
  assert.match(leadQueued[0], /team-goal-lead\/SKILL\.md/);
});

test("a skill's job limit applies on sync, and levels shows measured job durations", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "skills-cap-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const skillsRoot = join(tmp, ".bbot", "roles");
  const writeSkill = (rel, body) => {
    const p = join(skillsRoot, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  const ops = (cap) => `---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Workspace upkeep.\n  team-max-parallel: "${cap}"\n---\n\n# Ops\n`;
  writeSkill("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n");
  writeSkill("agent-team/references/bb.md", "### Chief: front\n\nChief front.\n");
  writeSkill("team-ops/SKILL.md", ops(1));
  const { live, ok, host } = await boot(t, { workspaceRoot: tmp });
  await ok(["team", "sync"], "thr_chief");
  const cap = () => live.prepare("SELECT max_parallel FROM specialists WHERE handle = 'ops'").get().max_parallel;
  assert.equal(cap(), 1);
  writeSkill("team-ops/SKILL.md", ops(3));
  await ok(["team", "sync"], "thr_chief");
  assert.equal(cap(), 3, "a changed team-max-parallel applies, not only on first load");
  const refused = await host.harness.behavior.runCli(["team", "hire", "ops", "--max-parallel", "5"], { threadId: "thr_chief", projectId: "proj_test" });
  assert.notEqual(refused.exitCode, 0);
  assert.match(refused.stderr + refused.stdout, /come from its skill/);

  const now = Date.now();
  for (const [i, m] of [4, 9, 12, 15, 40].entries()) {
    await ok(["add", `Lookup ${i}`, "--name", `r${i}`, "--to", "ops", "--for-user", "A lookup."], "thr_chief");
    live.prepare("UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id = ?").run(now - m * 60_000, now, `r${i}`);
  }
  const out = await ok(["levels"], "thr_chief");
  assert.match(out, /@ops\s+5 jobs: median 12 min, 90% within 40 min/);
});

test("concerns sent to Chief or a goal lead point to the shared correction rule", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "concern-user-facing-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const skillsRoot = join(tmp, ".bbot", "roles");
  const writeSkill = (rel, body) => {
    const p = join(skillsRoot, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  writeSkill("agent-team/SKILL.md", "---\nname: agent-team\n---\n\n# bbot\n");
  // Standalone repos ship roles/ at the plugin root; monorepo checkouts keep skills/ beside plugin/.
  const template = [
    new URL("../roles/agent-team/references/bb.md", import.meta.url),
    new URL("../../skills/agent-team/references/bb.md", import.meta.url),
  ].find((u) => existsSync(u));
  if (!template) throw new Error("Could not locate agent-team/references/bb.md");
  writeSkill("agent-team/references/bb.md", readFileSync(template, "utf8"));
  writeSkill("team-ops/SKILL.md", "---\nname: team-ops\nmetadata:\n  team-handle: ops\n  team-name: Ops\n  team-mission: Workspace upkeep.\n---\n\n# Ops\n");
  writeSkill("team-critic/SKILL.md", "---\nname: team-critic\nmetadata:\n  team-handle: critic\n  team-name: Critic\n  team-mission: Oversight.\n---\n\n# Critic\n");

  const { live, threads, sent, ok } = await boot(t, { workspaceRoot: tmp });
  const added = await ok(["goal", "add", "Ship candidate", "--title", "Ship candidate"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];
  threads.set("thr_ops_desk", makeThreadResponse({ id: "thr_ops_desk", status: "idle" }));
  threads.set("thr_critic_desk", makeThreadResponse({ id: "thr_critic_desk", status: "idle" }));
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_ops_desk' WHERE handle = 'ops'").run();
  live.prepare("UPDATE specialists SET desk_thread_id = 'thr_critic_desk' WHERE handle = 'critic'").run();

  const before = sent.length;
  await ok(["concern", "raise", `o-${goalId}`, "Quick answer mixed up which side changed"], "thr_critic_desk");
  await ok(["concern", "raise", "chief", "Status summary cited an older count"], "thr_critic_desk");
  await ok(["concern", "raise", "@ops", "Cleanup missed an old temp folder"], "thr_critic_desk");
  await settle();

  const msgs = sent.slice(before);
  const toLead = msgs.filter((m) => m.threadId === lead).map(text).join("\n");
  const toChief = msgs.filter((m) => m.threadId === "thr_chief").map(text).join("\n");
  const toOps = msgs.filter((m) => m.threadId === "thr_ops_desk").map(text).join("\n");

  assert.match(toLead, /follow Corrections in the user-facing guide/);
  assert.match(toChief, /follow Corrections in the user-facing guide/);
  assert.match(toOps, /\[concern C-\d+ from @critic\]/);
  assert.doesNotMatch(toOps, /follow Corrections in the user-facing guide/);
});
