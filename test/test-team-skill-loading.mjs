import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "./fake-host.mjs";
import plugin from "../dist/server.js";

test("Chief instructions are available immediately after reload and survive a failed refresh", async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "bb-team-skills-"));
  const teamSkill = join(workspaceRoot, ".bbot", "roles", "agent-team");
  const protocols = join(teamSkill, "references", "bb.md");
  const initial = "Look at the Chief inbox.";
  const inboxFooter = "Check the results against the evidence.";
  const writeProtocols = (front) => writeFile(
    protocols,
    `### Chief: front\n\n${front}\n\n### Chief inbox\n\n${inboxFooter}\n\n### Instructions changed\n\nRead the updated instructions.\n`,
  );

  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    agentSkillIds: ["agent-team-commands"],
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: workspaceRoot, isDefault: true }] }] },
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
        update: async () => {},
        events: { list: async () => [] },
        send: async (message) => sent.push(message),
      },
    },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  await mkdir(dirname(protocols), { recursive: true });
  await writeFile(join(teamSkill, "SKILL.md"), "---\nname: agent-team\n---\n\n# bbot\n");
  await writeProtocols(initial);
  await plugin(host.bb);

  const chiefId = "thr_chief_test";
  const setThread = host.bb.storage.database().prepare("INSERT INTO strings (key, value) VALUES (?, ?)");
  setThread.run("chiefThreadId", chiefId);
  setThread.run("relayThreadId", "thr_relay_test");
  host = await host.harness.lifecycle.reload(plugin);
  host.bb.storage.database().prepare("INSERT INTO meta (key, value) VALUES ('chiefStale', 0) ON CONFLICT(key) DO UPDATE SET value = 0").run();
  const chief = makePluginAgentConfigurationContext({ pluginMetadata: { role: "chief" } });
  const officeInstructions = async () => (await host.harness.behavior.resolveAgentConfiguration(chief)).instructions;
  assert.ok((await officeInstructions())?.includes(initial));

  const report = await host.harness.behavior.runCli(["report", "--urgent", "Result for the Chief"]);
  assert.equal(report.exitCode, 0, report.stderr);
  assert.equal(sent.length, 1);
  // The digest reaches the Chief itself, hidden from the user under one label line.
  assert.equal(sent[0].threadId, chiefId);
  assert.equal(sent[0].input[0].text, "Team update for the Chief");
  const body = sent[0].input.slice(1).map((b) => b.text).join("\n");
  assert.ok(body.includes(inboxFooter));
  assert.doesNotMatch(body, /workspace setup/);

  const sync = () => host.harness.behavior.runCli(["team", "sync"]);
  assert.equal((await sync()).exitCode, 0);
  await unlink(protocols);
  const missing = await sync();
  assert.equal(missing.exitCode, 0, missing.stderr);
  assert.match(missing.stdout, /Keeping the loaded team instructions/);
  assert.ok((await officeInstructions())?.includes(initial));

  const updated = "Review each team update.";
  await writeProtocols(updated);
  const restored = await sync();
  assert.equal(restored.exitCode, 0, restored.stderr);
  assert.match(restored.stdout, /changed: agent-team\/bb/);
  assert.ok((await officeInstructions())?.includes(updated));
});
