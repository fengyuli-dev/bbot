import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import { correctedRows } from "../src/corrections.ts";
import plugin from "../dist/server.js";
import { filterLeadTimelineRows } from "../src/quiet-turns.ts";

const chief = "thr_chief", lead = "thr_lead";
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "direct-replies-"));
  const messages = [];
  const dir = join(root, ".bbot");
  await mkdir(dir, { recursive: true });
  // Standalone repos ship roles/ at the plugin root; monorepo checkouts keep skills/ beside plugin/.
  const pluginRoot = resolve(import.meta.dirname, "..");
  const base = resolve(import.meta.dirname, "../../..");
  const skills = [
    join(pluginRoot, "roles"),
    join(pluginRoot, "..", "skills"),
    join(base, "skills"),
  ].find((p) => existsSync(join(p, "agent-team/references/bb.md")));
  if (!skills) throw new Error("Could not locate agent-team/references/bb.md");
  await symlink(skills, join(dir, "roles"));
  const sent = [], spawned = [];
  const history = { [chief]: [], [lead]: [] };
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: { projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: root, isDefault: true }] }] }, providers: { list: async () => [] }, threads: {
      timeline: async ({ threadId }) => ({ rows: history[threadId] ?? [] }),
      spawn: async payload => {
        const id = "thr_check" + spawned.length;
        spawned.push({ ...payload, id });
        return makeThreadResponse({ id });
      },
      get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }),
      send: async msg => sent.push(msg),
      update: async () => {},
      promptHistory: async () => [],
      events: { list: async () => messages.map(m => ({
        seq: m.messageSeq, type: "item/completed", data: { item: { type: "agentMessage", text: m.text } },
      })).reverse() },
      message: async ({ seq }) => ({ message: messages.find(m => m.messageSeq === seq) }),
    } },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true });
  });
  await plugin(host.bb);
  const db = () => host.bb.storage.database();
  db().prepare("INSERT INTO strings VALUES ('chiefThreadId', ?), ('relayThreadId', 'thr_relay')").run(chief);
  const reload = async () => { host = await host.harness.lifecycle.reload(plugin); };
  await reload();
  db().prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  db().prepare(`INSERT INTO tasks (id, seq, kind, title, status, priority, review_mode, position, created_at, updated_at, thread_id)
    VALUES ('plan', 1, 'goal','Plan','running','normal','none',0,1,1,?)`).run(lead);
  db().prepare("INSERT INTO goals(text,lead_title,plan_task_id,created_at,updated_at) VALUES ('Measure','test-lead','plan',1,1)").run();
  db().prepare("UPDATE tasks SET goal_id=1 WHERE id='plan'").run();
  const cli = (threadId, ...args) => host.harness.behavior.runCli(["brief", ...args], { threadId, projectId: "proj_test" });
  const ok = async (...args) => {
    const res = await cli(...args);
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  };
  const refuse = async (...args) => assert.notEqual((await cli(...args)).exitCode, 0, args.join(" "));
  let seq = 0;
  const prompt = (id, text, sender = "thr_relay") => history[id].push({
    id: "p" + ++seq, turnId: "t" + seq, kind: "conversation", role: "user", createdAt: Date.now(),
    initiator: text ? "user" : "agent", senderThreadId: text ? null : sender,
    text: text ?? (id === lead ? "Team update for this goal" : "Team update for the Chief"),
  });
  const reply = (id, text) => history[id].push({
    id: "a" + ++seq, messageSeq: seq, turnId: history[id].at(-1).turnId,
    kind: "conversation", role: "assistant", text, createdAt: Date.now(),
  });
  const idle = (id, completed) => host.harness.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id, status: "idle" }), lastAssistantText: completed ?? history[id]?.at(-1)?.text ?? null,
  });
  const shown = async id => {
    const state = await host.harness.behavior.callRpc("lead_quiet_state", { threadId: id });
    const rows = state.enabled ? filterLeadTimelineRows(history[id], new Set(state.briefedUserRowIds),
      new Set(state.briefedTurnIds), state.labels) : history[id];
    return correctedRows(rows, id, state.corrections).filter(r => r.role === "assistant").map(r => r.text);
  };
  const showTeam = () => host.harness.behavior.setSettings({ teamMessages: "show" });
  const correct = (threadId, seq, old, replacement, ...args) => host.harness.behavior.runCli(
    ["correct", "--message", seq, "--old", old, "--new", replacement, ...args], { threadId, projectId: "proj_test" });
  return { correct, db, history, messages, sent, spawned, reload, ok, refuse, prompt, reply, idle, shown, showTeam };
}

for (const id of [chief, lead]) {
  test(id + " replies are visible immediately and never sent for review", async t => {
    const f = await fixture(t);
    f.prompt(id, "How many?");
    f.reply(id, "Two.");
    assert.deepEqual(await f.shown(id), ["Two."]);
    await f.idle(id);
    await f.reload();
    assert.deepEqual(await f.shown(id), ["Two."]);
    await f.showTeam();
    f.prompt(id, "What changed?");
    f.reply(id, "Both finished.");
    assert.deepEqual(await f.shown(id), ["Two.", "Both finished."]);
    await f.idle(id);
    assert.equal(f.spawned.length, 0);
    assert.equal(f.sent.length, 0);
    assert.equal(f.db().prepare("SELECT count(*) n FROM answer_checks").get().n, 0);
  });

  test(id + " plain brief shows a team reply and preview keeps it internal", async t => {
    const f = await fixture(t);
    f.prompt(id);
    await f.ok(id, "--preview");
    f.reply(id, "Internal.");
    await f.idle(id);
    assert.deepEqual(await f.shown(id), []);
    f.prompt(id);
    assert.match(await f.ok(id), /will be shown/);
    f.reply(id, "Finished.");
    assert.deepEqual(await f.shown(id), ["Finished."]);
    await f.idle(id);
    assert.equal(f.spawned.length, 0);
    assert.equal(f.sent.length, 0);
    await f.showTeam();
    assert.deepEqual(await f.shown(id), ["Internal.", "Finished."]);
  });
}

test("obsolete brief options cannot start or repeat a review", async t => {
  const f = await fixture(t);
  f.prompt(chief, "Quick answer");
  for (const args of [["--draft", "One"], ["--send", "1"], ["--report", "Done"], ["--simple"],
    ["--urgent", "--quote", "Quick"], ["--draft-review", "approve"], ["--trial", "Example"], ["--evidence", "source"]])
    await f.refuse(chief, ...args);
  assert.equal(f.spawned.length, 0);
  assert.equal(f.sent.length, 0);
});

test("a registered permission question is shown without a draft", async t => {
  const f = await fixture(t);
  const question = "Can we proceed?";
  f.db().prepare("INSERT INTO approvals(id, requester, action, details, status, created_at) VALUES (10,'ops','proceed','','pending',1)").run();
  f.db().prepare("INSERT INTO approval_questions(approval_id,thread_id,action,question,registered_after_seq,registered_at) VALUES (10,?,'proceed',?,0,1)").run(chief, question);
  const shown = () => f.db().prepare("SELECT shown_seq FROM approval_questions WHERE approval_id=10").get().shown_seq;
  f.prompt(chief, "Ask now");
  f.reply(chief, question);
  const row = f.history[chief].at(-1);
  f.messages.push({ ...row, threadId: chief, sourceSeqStart: row.messageSeq, startedAt: Date.now() });
  await f.idle(chief);
  assert.equal(shown(), row.messageSeq);
});

for (const id of [chief, lead]) {
  test(id + " corrects visible answers inline in Hide and Show, across reloads", async t => {
    const f = await fixture(t);
    f.prompt(id, "How long?");
    f.reply(id, "It took 42 minutes.");
    f.prompt(id);
    f.reply(id, "Private note.");
    const res = await f.correct(id, "latest", "42", "24", "--why", "Clock check");
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /#msg=2/);
    await f.reload();
    const [answer] = await f.shown(id);
    assert.match(answer, /^It took ~~42~~ → 24 .*corrected \d+:\d\d [AP]M P[DS]T · Clock check/);
    assert.equal(f.history[id][1].text, "It took 42 minutes.");
    await f.showTeam();
    assert.deepEqual(await f.shown(id), [answer, "Private note."]);
    assert.equal((await f.correct(id, "2", "42", "24")).exitCode, 0);
    assert.equal((await f.correct(id, "2", "minutes", "seconds")).exitCode, 0);
    const [both] = await f.shown(id);
    assert.equal(both.match(/corrected/g).length, 2);
    assert.match(both, /~~minutes~~ → seconds/);
    assert.equal(f.sent.length, 0);
    assert.equal(f.spawned.length, 0);
  });
}

test("corrections reject hidden, user, ambiguous, overlapping, out-of-thread and malformed targets", async t => {
  const f = await fixture(t);
  f.prompt(chief, "Why?");
  f.reply(chief, "One and one and two. Use `option` or [docs](path).");
  f.prompt(chief);
  f.reply(chief, "Private note.");
  await f.showTeam();
  for (const [id, seq, old, replacement] of [
    [chief, "1", "Why", "What"], [chief, "4", "Private", "Shown"],
    [chief, "latest", "and", "or"], [chief, "latest", "missing", "more"],
    [chief, "2", "two", "two"], [chief, "2", "two", "a\nb"],
    [chief, "2", "option", "replacement"], [chief, "2", "path", "other"],
    [chief, "2x", "two", "three"], [lead, "2", "two", "three"], ["thr_worker", "latest", "two", "three"],
  ]) assert.notEqual((await f.correct(id, seq, old, replacement)).exitCode, 0, old);
  assert.equal(f.db().prepare("SELECT COUNT(*) AS n FROM reply_corrections").get().n, 0);
  assert.equal((await f.correct(chief, "2", "two", "three")).exitCode, 0);
  assert.notEqual((await f.correct(chief, "2", "two.", "four.")).exitCode, 0);
});

test("render only matching assistant source in its own thread, with literal Markdown and dollar signs", () => {
  const row = { id: "a1", role: "assistant", kind: "conversation", text: "Cost $10" };
  const edit = { rowId: row.id, threadId: chief, start: 5, original: "$10", replacement: "$& *5*", reason: "", correctedAt: 0 };
  const original = { ...row, messageSeq: 7 };
  const [display] = correctedRows([original], chief, [edit]);
  assert.notEqual(display.id, original.id);
  assert.equal(display.messageSeq, original.messageSeq);
  const show = (r, id = chief) => correctedRows([r], id, [edit])[0].text;
  assert.ok(show(row).includes("~~$10~~ → $\\& \\*5\\*"));
  assert.equal(show(row, lead), row.text);
  assert.equal(show({ ...row, role: "user" }), row.text);
  assert.equal(show({ ...row, text: "Cost $11" }), "Cost $11");
});
