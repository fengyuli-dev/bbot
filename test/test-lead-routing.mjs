import { bootTeam } from "./team-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  makeThreadResponse,
} from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("a goal's team traffic goes to its lead, hidden from the user; old offices are left alone", async (t) => {
  const deletedRows = [];
  const archived = [];
  const queued = new Map();
  const { host, threads, spawned, sent, live, cli, ok } = await bootTeam(t, plugin, {
    threadSdk: () => ({
      archive: async ({ threadId }) => { archived.push(threadId); },
      queuedMessages: {
        list: async ({ threadId }) => queued.get(threadId) ?? [],
        delete: async (row) => {
          deletedRows.push(row);
          queued.set(row.threadId, (queued.get(row.threadId) ?? []).filter((m) => m.id !== row.queuedMessageId));
        },
      },
    }),
  });
  // New goals are user-facing by default, and no office opens for them.
  const added = await ok(["goal", "add", "Ship the new setup", "--title", "Ship the new setup"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  assert.equal(live.prepare("SELECT level, office_thread_id FROM goals WHERE id = ?").get(goalId).level, "user-facing");
  assert.equal(live.prepare("SELECT office_thread_id FROM goals WHERE id = ?").get(goalId).office_thread_id, null);
  const lead = added.match(/@thread:(\S+)/)[1];
  assert.equal(spawned.some((s) => s.pluginMetadata?.role === "goal-office"), false);

  // An old goal office from before (archived) keeps its record and is left alone: no
  // traffic goes there, archiving or deleting it neither restores it nor recreates it,
  // and the retire command is gone.
  const block = (text) => [{ type: "text", text, mentions: [] }];
  const oldOffice = "thr_old_office";
  threads.set(oldOffice, makeThreadResponse({ id: oldOffice, status: "idle" }));
  live.prepare("UPDATE goals SET office_thread_id = ? WHERE id = ?").run(oldOffice, goalId);
  queued.set(oldOffice, [{ id: "q1", senderThreadId: "thr_bench", content: block("Queued for the office") }]);
  const spawnedBefore = spawned.length;
  await host.harness.behavior.emitThreadEvent("thread.archived", { thread: threads.get(oldOffice) });
  await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: threads.get(oldOffice) });
  assert.notEqual((await cli(["goal", "retire-office", `O-${goalId}`], "thr_chief")).exitCode, 0);
  await ok(["ask", `O-${goalId}`, "After the old office"], "thr_chief");
  assert.equal(sent.at(-1).threadId, lead);
  assert.equal(sent.some((s) => s.threadId === oldOffice), false);
  assert.equal(sent.some((s) => s.input.some((b) => b.text === "Queued for the office")), false);
  assert.deepEqual(deletedRows, []);
  assert.deepEqual(archived, []);
  assert.equal(spawned.length, spawnedBefore);
  assert.equal(live.prepare("SELECT office_thread_id FROM goals WHERE id = ?").get(goalId).office_thread_id, oldOffice, "nothing deleted");
});
