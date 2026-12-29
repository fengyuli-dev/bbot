import assert from "node:assert/strict";
import { bootTeam } from "./team-fixture.mjs";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKILLS_ROOT = existsSync(join(PLUGIN_ROOT, "roles", "agent-team"))
  ? join(PLUGIN_ROOT, "roles")
  : join(PLUGIN_ROOT, "..", "skills");

async function makeHarness(t, opts = {}) {
  const root = await mkdtemp(join(tmpdir(), "bb-review-loop-"));
  const skillsDest = join(root, ".bbot", "roles", "agent-team");
  await mkdir(dirname(skillsDest), { recursive: true });
  await cp(join(SKILLS_ROOT, "agent-team"), skillsDest, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const outputs = new Map();
  const eventsByThread = new Map();
  const modelEntry = (id, displayName) => ({
    models: [{ id, model: id, displayName, description: "", isDefault: false, reasoningDiscovery: "known", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }] }],
    selectedOnlyModels: [], modelLoadError: null,
  });
  const modelsByProvider = { "claude-code": modelEntry("claude-opus-5-5", "Opus 5.5"), codex: modelEntry("gpt-6.2-astra", "GPT-6.2-Astra") };

  const b = await bootTeam(t, plugin, {
    root,
    agentSkillIds: ["agent-team-commands"],
    pointers: false,
    autoReload: false,
    review: false,
    sdk: {
      providers: {
        list: async () => Object.keys(modelsByProvider).map((id) => ({ id, name: id, available: true })),
        models: async ({ providerId }) => modelsByProvider[providerId],
      },
    },
    threadSdk: ({ threads, spawned }) => ({
      get: async ({ threadId }) => threads.get(threadId),
      output: async ({ threadId }) => ({ output: outputs.get(threadId) ?? null }),
      spawn: async (args) => {
        const id = `thr_${spawned.length + 1}`;
        const thread = makeThreadResponse({ id, status: "idle", providerId: args.providerId ?? "codex" });
        spawned.push({ thread, ...args });
        threads.set(id, thread);
        return thread;
      },
      events: { list: async ({ threadId }) => eventsByThread.get(threadId) ?? [] },
    }),
  });
  const { host, live: db, threads, spawned: spawns, desk } = b;
  desk("ops", "thr_ops_desk");
  desk("critic", "thr_critic_desk");
  const ok = async (args, threadId) => {
    const r = await b.cli(args, threadId);
    assert.equal(r.exitCode, 0, r.stderr);
    return r;
  };
  if (!opts.skipPool) {
    await ok(["harness", "set", "standard", "--pool", "claude-default,codex-default"]);
  }
  const jobRow = (id) => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  const roleSpawns = (taskId, role) => spawns.filter((s) => s.pluginMetadata?.taskId === taskId && s.pluginMetadata.role === role);
  return { host, db, threads, outputs, eventsByThread, spawns, ok, jobRow, roleSpawns };
}

test("round 1 stays fresh, round 2 gets its history, the owner decides after rejection 2, and a reopen starts fresh", async (t) => {
  const { ok, jobRow, roleSpawns } = await makeHarness(t);

  await ok(["add", "Verify latency report", "--name", "latency-report", "--to", "ops", "--review", "agent", "--start", "--brief", "Verify latency report numbers and links."]);
  const w1 = jobRow("latency-report").thread_id;

  // Round 1 submission -> reviewer 1 must be fully fresh with no prior context.
  await ok(["done", "--for-user", "Checked latency report.", "--summary", "Initial latency report check complete."], w1);
  const r1Spawns = roleSpawns("latency-report", "reviewer");
  assert.equal(r1Spawns.length, 1);
  const r1Prompt = r1Spawns[0].prompt;
  assert.match(r1Prompt, /Initial latency report check complete\./);
  assert.doesNotMatch(r1Prompt, /Earlier review rounds|Round 1 findings|Worker's answers|Check the earlier findings/);

  // Round 1 rejection -> worker adds a note and resubmits.
  const r1Thread = jobRow("latency-report").reviewer_thread_id;
  await ok(["review", "--changes", "1. Missing latency table.\n2. Wrong commit SHA."], r1Thread);
  await ok(["note", "Verified commit SHA abc1234 in git log."], w1);
  await ok(["done", "--for-user", "Fixed latency table and commit SHA.", "--summary", "Added latency table and fixed commit SHA to abc1234."], w1);

  // Round 2 reviewer must receive earlier findings, worker answers, and later-round policy without duplicating the current summary.
  const r2Spawns = roleSpawns("latency-report", "reviewer");
  assert.equal(r2Spawns.length, 2);
  const r2Prompt = r2Spawns[1].prompt;
  assert.match(r2Prompt, /## Earlier review rounds \(round 2\)/);
  assert.match(r2Prompt, /Check the earlier findings and the worker's answers below first/);
  assert.match(r2Prompt, /do not add\s+style or nice-to-have points/);
  assert.match(r2Prompt, /### Round 1 findings[\s\S]*Missing latency table\.[\s\S]*Wrong commit SHA\./);
  assert.match(r2Prompt, /### Worker's answers after round 1/);
  assert.match(r2Prompt, /Verified commit SHA abc1234 in git log\./);
  assert.equal(r2Prompt.split("Added latency table and fixed commit SHA to abc1234.").length - 1, 1, "round 2 summary is shown once under What the worker reported");
  assert.match(r2Prompt, /Submitted summary: see "What the worker reported" above\./);

  // The second rejection goes to the owner, not to a replacement worker or a third review.
  await ok(["review", "--changes", "1. Latency table still omits the 99th percentile column."], jobRow("latency-report").reviewer_thread_id);
  const settled = jobRow("latency-report");
  assert.equal(settled.status, "needs_you");
  assert.equal(settled.step_ups, 0);
  assert.equal(settled.thread_id, w1);
  assert.equal(roleSpawns("latency-report", "worker").length, 1);
  assert.equal(roleSpawns("latency-report", "reviewer").length, 2);

  // The owner settles it, then reopens it: the next cycle is fresh again with no stale findings.
  await ok(["move", "latency-report", "done"]);
  await ok(["move", "latency-report", "ready"]);
  await ok(["move", "latency-report", "running"]);
  await ok(["done", "--for-user", "Follow-up refresh complete.", "--summary", "Refreshed report after reopen."], jobRow("latency-report").thread_id);
  const reopened = roleSpawns("latency-report", "reviewer");
  assert.equal(reopened.length, 3);
  assert.doesNotMatch(reopened[2].prompt, /Earlier review rounds|Missing latency table|99th percentile/);
});

test("a silent-stop step-up falls back to events.list agentMessage and directory-move activity", async (t) => {
  const { host, db, threads, eventsByThread, ok, jobRow, roleSpawns } = await makeHarness(t);

  await ok(["add", "Fallback state job", "--name", "fallback-state", "--to", "ops", "--review", "agent", "--start", "--brief", "Check fallback handoff."]);
  const w1 = jobRow("fallback-state").thread_id;
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, 'system', 'note', ?)")
    .run("fallback-state", Date.now(), "Agent moved its thread to /tmp/workspace/.tmp/demo-fallback; continuing there");
  eventsByThread.set(w1, [{
    seq: 9,
    type: "item/completed",
    data: { item: { type: "agentMessage", text: "Saved patch in .tmp/demo-fallback/fix.patch." } },
  }]);
  db.prepare("UPDATE tasks SET silent_stops = 1 WHERE id = 'fallback-state'").run();
  const thread = { ...threads.get(w1), status: "idle" };
  threads.set(w1, thread);
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  await new Promise(setImmediate);

  const workerSpawns = roleSpawns("fallback-state", "worker");
  assert.equal(workerSpawns.length, 2);
  const prompt = workerSpawns[1].prompt;
  assert.match(prompt, /Working directory: \/tmp\/workspace\/\.tmp\/demo-fallback/);
  assert.match(prompt, /Saved patch in \.tmp\/demo-fallback\/fix\.patch\./);
});

test("long findings (>3,600 chars) and long answers (>2,500 chars) survive intact without truncation or duplicate summaries", async (t) => {
  const { ok, jobRow, roleSpawns } = await makeHarness(t);

  await ok(["add", "Long review findings job", "--name", "long-findings", "--to", "ops", "--review", "agent", "--start", "--brief", "Verify complete findings survive handoff."]);
  const w1 = jobRow("long-findings").thread_id;
  await ok(["done", "--for-user", "Initial submission.", "--summary", "Initial summary."], w1);

  const r1Pad = "A".repeat(3600);
  const r1Tail = "3. FINAL_R1_FINDING_PAST_3600: fix the trailing metric calculation.";
  const r1Findings = `1. Opening defect. ${r1Pad}\n${r1Tail}`;
  await ok(["review", "--changes", r1Findings], jobRow("long-findings").reviewer_thread_id);

  const ansPad = "B".repeat(2500);
  const ansTail = "FINAL_R1_ANSWER_PAST_2500: verified trailing metric equals 42.7 ms.";
  const r2Summary = `Fixed all three findings. ${ansPad}\n${ansTail}`;
  await ok(["done", "--for-user", "Fixed all findings.", "--summary", r2Summary], w1);

  // Round 2 reviewer gets complete round 1 findings past char 3,600 and complete answer past char 2,500 once (not duplicated).
  const r2Prompt = roleSpawns("long-findings", "reviewer")[1].prompt;
  assert.ok(r2Prompt.includes(r1Tail), "round 2 reviewer preserves last finding past 3,600 chars");
  assert.ok(r2Prompt.includes(ansTail), "round 2 reviewer preserves last answer past 2,500 chars");
  assert.equal(r2Prompt.split(ansTail).length - 1, 1, "round 2 reviewer does not duplicate current summary");

  // Round 2 rejection goes to the owner with no replacement worker or third review.
  const r2Pad = "C".repeat(3700);
  const r2Tail = "3. FINAL_R2_OPEN_FINDING_PAST_3700: update tooltip fallback for dark theme.";
  const r2Findings = `1. First open defect. ${r2Pad}
${r2Tail}`;
  await ok(["review", "--changes", r2Findings], jobRow("long-findings").reviewer_thread_id);
  assert.equal(jobRow("long-findings").status, "needs_you");
  assert.equal(jobRow("long-findings").step_ups, 0);
  assert.equal(roleSpawns("long-findings", "worker").length, 1);
  assert.equal(roleSpawns("long-findings", "reviewer").length, 2);
});

test("every team.tpl() and team.section() referenced by the plugin exists in agent-team skills", async () => {
  const bbMd = await readFile(join(SKILLS_ROOT, "agent-team", "references", "bb.md"), "utf8");
  const skillMd = await readFile(join(SKILLS_ROOT, "agent-team", "SKILL.md"), "utf8");
  const headings = new Set([...bbMd.matchAll(/^### (.+)$/gm)].map((m) => m[1].trim()));
  const sections = new Set([...skillMd.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim()));

  for (const rel of ["server.ts", "src/board.ts", "src/team.ts", "src/brief.ts", "src/pauses.ts", "src/watches.ts"]) {
    const src = await readFile(join(PLUGIN_ROOT, rel), "utf8");
    const tplRe = rel === "src/team.ts" ? /\b(?:this\.|team\.)tpl\(\s*"([^"]+)"/g : /\b(?:this\.)?team\.tpl\(\s*"([^"]+)"/g;
    for (const m of src.matchAll(tplRe)) {
      assert.ok(headings.has(m[1]), `Missing template "### ${m[1]}" in bb.md (referenced in ${rel})`);
    }
    for (const m of src.matchAll(/\b(?:this\.)?team\.section\(\s*"([^"]+)"/g)) {
      assert.ok(sections.has(m[1]), `Missing section "## ${m[1]}" in agent-team/SKILL.md (referenced in ${rel})`);
    }
  }
});
