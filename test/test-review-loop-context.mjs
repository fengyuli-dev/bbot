import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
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

  const projectId = "proj_test";
  const threads = new Map([
    ["thr_ops_desk", makeThreadResponse({ id: "thr_ops_desk", status: "idle" })],
    ["thr_critic_desk", makeThreadResponse({ id: "thr_critic_desk", status: "idle" })],
  ]);
  const outputs = new Map();
  const eventsByThread = new Map();
  const spawns = [];

  const modelsByProvider = {
    "claude-code": {
      models: [{
        id: "claude-opus-5-5",
        model: "claude-opus-5-5",
        displayName: "Opus 5.5",
        description: "",
        isDefault: false,
        reasoningDiscovery: "known",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
      }],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
    codex: {
      models: [{
        id: "gpt-6.2-astra",
        model: "gpt-6.2-astra",
        displayName: "GPT-6.2-Astra",
        description: "",
        isDefault: false,
        reasoningDiscovery: "known",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
      }],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
  };

  const host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [{ path: root, isDefault: true }] }] },
      providers: {
        list: async () => Object.keys(modelsByProvider).map((id) => ({ id, name: id, available: true })),
        models: async ({ providerId }) => modelsByProvider[providerId],
      },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        output: async ({ threadId }) => ({ output: outputs.get(threadId) ?? null }),
        spawn: async (args) => {
          spawns.push(args);
          const id = `thr_${spawns.length}`;
          const thread = makeThreadResponse({ id, status: "idle", providerId: args.providerId ?? "codex" });
          threads.set(id, thread);
          return thread;
        },
        send: async () => {},
        stop: async () => {},
        archive: async () => {},
        update: async () => {},
        events: { list: async ({ threadId }) => eventsByThread.get(threadId) ?? [] },
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);

  const db = host.bb.storage.database();
  db.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run("thr_ops_desk", "ops");
  db.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run("thr_critic_desk", "critic");
  const ok = async (args, threadId) => {
    const r = await host.harness.behavior.runCli(args, { projectId, threadId });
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

test("round 1 stays fresh, round 2+ gets earlier findings and answers, and step-up carries warm handoff state", async (t) => {
  const { threads, outputs, ok, jobRow, roleSpawns } = await makeHarness(t);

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

  // Set old thread environment and final output before round 2 rejection triggers warm step-up.
  threads.set(w1, {
    ...threads.get(w1),
    status: "idle",
    environment: {
      path: "/tmp/workspace/.tmp/demo-latency-report",
      branchName: "alice/latency-report",
    },
  });
  outputs.set(w1, "Updated latency_report.md in .tmp/demo-latency-report; all 14 checks passed.");

  const r2Thread = jobRow("latency-report").reviewer_thread_id;
  await ok(["review", "--changes", "1. Latency table still omits the 99th percentile column."], r2Thread);

  // Second rejection steps up to a fresh standard worker with warm handoff.
  const steppedJob = jobRow("latency-report");
  assert.equal(steppedJob.step_ups, 1);
  assert.notEqual(steppedJob.thread_id, w1);
  const workerSpawns = roleSpawns("latency-report", "worker");
  assert.equal(workerSpawns.length, 2);
  const stepUpPrompt = workerSpawns[1].prompt;

  assert.match(stepUpPrompt, /Continue from the open findings, worker answers and earlier thread state below instead of starting\s+cold\./);
  assert.match(stepUpPrompt, /### Open review findings and earlier worker answers/);
  assert.match(stepUpPrompt, /#### Round 1 findings[\s\S]*Missing latency table\./);
  assert.match(stepUpPrompt, /#### Worker's answers after round 1[\s\S]*Verified commit SHA abc1234 in git log\.[\s\S]*Added latency table and fixed commit SHA to abc1234\./);
  assert.match(stepUpPrompt, /#### Round 2 findings \(open\)[\s\S]*Latency table still omits the 99th percentile column\./);
  assert.equal(stepUpPrompt.split("Latency table still omits the 99th percentile column.").length - 1, 1, "open findings are not duplicated");
  assert.match(stepUpPrompt, /### Earlier thread final state/);
  assert.match(stepUpPrompt, new RegExp(`Thread: ${w1}`));
  assert.match(stepUpPrompt, /Working directory: \/tmp\/workspace\/\.tmp\/demo-latency-report \(branch alice\/latency-report\)/);
  assert.match(stepUpPrompt, /Latest user outcome: Fixed latency table and commit SHA\./);
  assert.match(stepUpPrompt, /Updated latency_report\.md in \.tmp\/demo-latency-report; all 14 checks passed\./);

  // Round 3 reviewer after step-up sees both rounds' findings and answers without duplicating round 3's current summary.
  const w2 = steppedJob.thread_id;
  await ok(["done", "--for-user", "Added the 99th percentile column.", "--summary", "Added 99th percentile column from benchmark CSV."], w2);
  const r3Spawns = roleSpawns("latency-report", "reviewer");
  assert.equal(r3Spawns.length, 3);
  const r3Prompt = r3Spawns[2].prompt;
  assert.match(r3Prompt, /## Earlier review rounds \(round 3\)/);
  assert.match(r3Prompt, /### Round 1 findings[\s\S]*Missing latency table\./);
  assert.match(r3Prompt, /### Worker's answers after round 1[\s\S]*Added latency table and fixed commit SHA to abc1234\./);
  assert.match(r3Prompt, /### Round 2 findings[\s\S]*Latency table still omits the 99th percentile column\./);
  assert.equal(r3Prompt.split("Added 99th percentile column from benchmark CSV.").length - 1, 1, "round 3 summary is not duplicated");
  assert.match(r3Prompt, /### Worker's answers after round 2[\s\S]*Submitted summary: see "What the worker reported" above\./);

  // Approve, then reopen -> new round 1 must be fresh again with no stale findings.
  await ok(["review", "--approve", "--notes", "Verified table and SHA."], jobRow("latency-report").reviewer_thread_id);
  await ok(["move", "latency-report", "ready"]);
  await ok(["move", "latency-report", "running"]);
  await ok(["done", "--for-user", "Follow-up refresh complete.", "--summary", "Refreshed report after reopen."], jobRow("latency-report").thread_id);
  const r4Spawns = roleSpawns("latency-report", "reviewer");
  assert.equal(r4Spawns.length, 4);
  assert.doesNotMatch(r4Spawns[3].prompt, /Earlier review rounds|Missing latency table|99th percentile/);
});

test("step-up falls back to events.list agentMessage and directory-move activity when output/environment are absent", async (t) => {
  const { db, eventsByThread, ok, jobRow, roleSpawns } = await makeHarness(t);

  await ok(["add", "Fallback state job", "--name", "fallback-state", "--to", "ops", "--review", "agent", "--start", "--brief", "Check fallback handoff."]);
  const w1 = jobRow("fallback-state").thread_id;

  // Record a directory move activity row and an item/completed agentMessage event (no threads.output or environment).
  db.prepare("INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, 'system', 'note', ?)")
    .run("fallback-state", Date.now(), "Agent moved its thread to /tmp/workspace/.tmp/demo-fallback; continuing there");
  eventsByThread.set(w1, [{
    seq: 9,
    type: "item/completed",
    data: { item: { type: "agentMessage", text: "Saved patch in .tmp/demo-fallback/fix.patch." } },
  }]);

  await ok(["done", "--for-user", "Round 1 done.", "--summary", "Round 1 summary."], w1);
  await ok(["review", "--changes", "Round 1 defect."], jobRow("fallback-state").reviewer_thread_id);
  await ok(["done", "--for-user", "Round 2 done.", "--summary", "Round 2 answer."], w1);
  await ok(["review", "--changes", "Round 2 defect."], jobRow("fallback-state").reviewer_thread_id);

  const workerSpawns = roleSpawns("fallback-state", "worker");
  assert.equal(workerSpawns.length, 2);
  const prompt = workerSpawns[1].prompt;
  assert.match(prompt, /Working directory: \/tmp\/workspace\/\.tmp\/demo-fallback/);
  assert.match(prompt, /Saved patch in \.tmp\/demo-fallback\/fix\.patch\./);
  assert.match(prompt, /Round 2 defect\./);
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

  // Round 2 rejection with a final finding past char 3,600 -> step-up must preserve every finding and answer in full.
  const r2Pad = "C".repeat(3700);
  const r2Tail = "3. FINAL_R2_OPEN_FINDING_PAST_3700: update tooltip fallback for dark theme.";
  const r2Findings = `1. First open defect. ${r2Pad}\n${r2Tail}`;
  await ok(["review", "--changes", r2Findings], jobRow("long-findings").reviewer_thread_id);

  const stepUpPrompt = roleSpawns("long-findings", "worker")[1].prompt;
  assert.ok(stepUpPrompt.includes(r1Tail), "step-up prompt preserves round 1 last finding past 3,600 chars");
  assert.ok(stepUpPrompt.includes(ansTail), "step-up prompt preserves worker answer past 2,500 chars");
  assert.ok(stepUpPrompt.includes(r2Tail), "step-up prompt preserves round 2 open finding past 3,700 chars");
  assert.equal(stepUpPrompt.split(ansTail).length - 1, 1, "step-up prompt does not duplicate worker summary");
  assert.equal(stepUpPrompt.split(r2Tail).length - 1, 1, "step-up prompt does not duplicate open findings");

  // Round 3 reviewer preserves round 1's long answer verbatim, round 2's long finding, and round 3's long summary once.
  const w2 = jobRow("long-findings").thread_id;
  const r3Tail = "FINAL_R3_ANSWER_PAST_2500: verified dark theme tooltip contrast.";
  const r3Summary = `Resolved open defects. ${"D".repeat(2500)}\n${r3Tail}`;
  await ok(["done", "--for-user", "Resolved open defects.", "--summary", r3Summary], w2);

  const r3Prompt = roleSpawns("long-findings", "reviewer")[2].prompt;
  assert.ok(r3Prompt.includes(r1Tail), "round 3 reviewer preserves round 1 last finding");
  assert.ok(r3Prompt.includes(ansTail), "round 3 reviewer preserves round 1 long answer");
  assert.ok(r3Prompt.includes(r2Tail), "round 3 reviewer preserves round 2 last finding");
  assert.ok(r3Prompt.includes(r3Tail), "round 3 reviewer preserves round 3 long summary");
  assert.equal(r3Prompt.split(r3Tail).length - 1, 1, "round 3 reviewer does not duplicate current summary");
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
