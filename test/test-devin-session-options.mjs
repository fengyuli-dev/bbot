import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("new acp-devin desks, jobs, and reviews pass sessionOptions mode=bypass; non-Devin threads omit it", async (t) => {
  const projectId = "proj_test";
  const threads = new Map();
  const spawns = [];
  const host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: projectId, name: "Workspace", sources: [] }] },
      providers: {
        list: async () => [
          { id: "acp-devin", displayName: "Devin", available: true },
          { id: "claude-code", displayName: "Claude Code", available: true },
          { id: "codex", displayName: "Codex", available: true },
        ],
      },
      threadSections: {
        list: async () => [],
        create: async () => ({ id: "sec_team" }),
      },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        spawn: async (args) => {
          spawns.push(args);
          const thread = makeThreadResponse({
            id: `thr_${spawns.length}`,
            status: "idle",
          });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async () => {},
        stop: async () => {},
        archive: async () => {},
        update: async () => {},
      },
    },
  });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);

  const run = (args, threadId) => host.harness.behavior.runCli(args, { threadId, projectId });
  const ok = async (args, threadId) => {
    const result = await run(args, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result;
  };

  await ok([
    "harness", "add", "devin-gemini-neon-medium",
    "--provider", "acp-devin",
    "--model", "gemini-4-neon-high",
    "--reasoning", "medium",
  ]);
  await ok(["harness", "use", "devin-gemini-neon-medium", "--for", "user-facing"]);
  await ok(["harness", "use", "devin-gemini-neon-medium", "--for", "standard"]);

  // 1. Desk spawn on acp-devin
  await host.harness.callRpc("desk_open", { handle: "ops" });
  const deskSpawn = spawns.find((s) => s.pluginMetadata?.role === "agent" && s.pluginMetadata?.handle === "ops");
  assert.ok(deskSpawn, "expected ops desk spawn");
  assert.equal(deskSpawn.providerId, "acp-devin");
  assert.deepEqual(deskSpawn.sessionOptions, { mode: "bypass" });

  // 2. Worker job + critic review on acp-devin
  await ok(["add", "devin-job", "--name", "devin-job", "--to", "ops", "--level", "normal", "--review", "before", "--start"]);
  const workerSpawn = spawns.find((s) => s.pluginMetadata?.taskId === "devin-job" && s.pluginMetadata?.role === "worker");
  assert.ok(workerSpawn, "expected devin worker spawn");
  assert.equal(workerSpawn.providerId, "acp-devin");
  assert.deepEqual(workerSpawn.sessionOptions, { mode: "bypass" });

  const workerId = threads.get(`thr_${spawns.indexOf(workerSpawn) + 1}`).id;
  await ok(["done", "--summary", "Verified devin session options in test.", "--for-user", "Finished the test job."], workerId);
  const reviewSpawn = spawns.find((s) => s.pluginMetadata?.taskId === "devin-job" && s.pluginMetadata?.role === "reviewer");
  assert.ok(reviewSpawn, "expected devin reviewer spawn");
  assert.equal(reviewSpawn.providerId, "acp-devin");
  assert.deepEqual(reviewSpawn.sessionOptions, { mode: "bypass" });

  // 3. Non-Devin job (claude-code at hard) must omit sessionOptions
  await ok(["add", "claude-job", "--name", "claude-job", "--to", "ops", "--level", "hard", "--review", "none", "--start"]);
  const claudeSpawn = spawns.find((s) => s.pluginMetadata?.taskId === "claude-job" && s.pluginMetadata?.role === "worker");
  assert.ok(claudeSpawn, "expected claude worker spawn");
  assert.equal(claudeSpawn.providerId, "claude-code");
  assert.equal(claudeSpawn.sessionOptions, undefined);
});
