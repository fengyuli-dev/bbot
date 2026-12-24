import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("plugin settings keep only teamMessages, ignore legacy keys, and derive project/workspace from BB", async (t) => {
  const projectId = "proj_workspace";
  const root = await mkdtemp(join(tmpdir(), "bb-trim-settings-"));
  const protocols = join(root, ".bbot", "roles", "agent-team", "references", "bb.md");
  await mkdir(dirname(protocols), { recursive: true });
  await writeFile(join(root, ".bbot", "roles", "agent-team", "SKILL.md"), "---\nname: agent-team\n---\n\n# bbot\n");
  await writeFile(protocols, "### Chief: front\n\nDerived workspace instructions.\n");

  const opsDesk = "thr_ops_desk";
  const criticDesk = "thr_critic_desk";
  const threads = new Map([opsDesk, criticDesk].map((id) => [
    id, makeThreadResponse({ id, status: "idle" }),
  ]));
  const spawns = [];
  const host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    // Legacy stored values from before the settings trim must be ignored cleanly.
    settings: {
      project: "proj_stale",
      workspaceRoot: "/nonexistent/legacy/root",
      jobEnvironmentId: "env_stale",
      permissionMode: "accept-edits",
      teamMessages: "hide",
    },
    sdk: {
      projects: {
        list: async () => [
          { id: "proj_other", name: "Other", sources: [{ path: "/nonexistent/other", isDefault: true }] },
          {
            id: projectId,
            name: "Workspace",
            sources: [
              { path: "/tmp/example/Documents/Workspace", isDefault: false },
              { path: root, isDefault: true },
            ],
          },
        ],
      },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        spawn: async (args) => {
          spawns.push(args);
          const thread = makeThreadResponse({
            id: `thr_job_${spawns.length}`,
            status: "idle",
          });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async () => {},
        stop: async () => {},
        archive: async () => {},
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await plugin(host.bb);

  // Only teamMessages is exposed on the plugin settings page.
  assert.deepEqual(Object.keys(host.harness.registrations.settingsDescriptors), ["teamMessages"]);
  await assert.rejects(host.harness.behavior.setSettings({ project: "proj_other" }));
  await assert.rejects(host.harness.behavior.setSettings({ workspaceRoot: "/tmp" }));
  await assert.rejects(host.harness.behavior.setSettings({ jobEnvironmentId: "env_1" }));
  await assert.rejects(host.harness.behavior.setSettings({ permissionMode: "auto" }));

  // Workspace skills were loaded from the project's derived default source, not the legacy setting.
  const chiefId = "thr_chief_test";
  host.bb.storage.database().prepare("INSERT INTO strings (key, value) VALUES ('chiefThreadId', ?)").run(chiefId);
  const resolved = await host.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ pluginMetadata: { role: "chief" } }),
  );
  assert.match(resolved.instructions ?? "", /Derived workspace instructions\./);

  // Jobs, relaunches, and reviews derive the Workspace project, use project-default + full access, and keep desk links.
  const saveDesk = host.bb.storage.database().prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?");
  saveDesk.run(opsDesk, "ops");
  saveDesk.run(criticDesk, "critic");
  const ok = async (args, threadId) => {
    const result = await host.harness.behavior.runCli(args, { threadId });
    assert.equal(result.exitCode, 0, result.stderr);
    return result;
  };
  const roleSpawns = (taskId) => spawns.filter((args) => args.pluginMetadata?.taskId === taskId);

  await ok(["add", "check-defaults", "--name", "check-defaults", "--to", "ops", "--review", "agent", "--start"]);
  await ok(["relaunch", "check-defaults"]);
  const replacement = [...threads.keys()].at(-1);
  await ok(["done", "--summary", "Verified defaults.", "--for-user", "Verified defaults."], replacement);

  assert.deepEqual(roleSpawns("check-defaults").map((args) => ({
    projectId: args.projectId,
    environment: args.environment,
    permissionMode: args.permissionMode,
    parentThreadId: args.parentThreadId,
    role: args.pluginMetadata.role,
  })), [
    { projectId, environment: { type: "project-default" }, permissionMode: "full", parentThreadId: opsDesk, role: "worker" },
    { projectId, environment: { type: "project-default" }, permissionMode: "full", parentThreadId: opsDesk, role: "worker" },
    { projectId, environment: { type: "project-default" }, permissionMode: "full", parentThreadId: criticDesk, role: "reviewer" },
  ]);
});
