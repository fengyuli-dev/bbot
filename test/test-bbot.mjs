import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "../dist/server.js";
import { createFakePluginHost } from "./fake-host.mjs";

test("bb bbot is registered by the plugin itself and keeps CLI caller checks", async (t) => {
  const main = createFakePluginHost({ pluginId: "bbot" });
  t.after(() => main.harness.lifecycle.dispose());
  await plugin(main.bb);
  const context = { threadId: "thr_example", projectId: "proj_example", cwd: "/tmp" };
  for (const args of [["--help"], ["team", "--help"], ["goal", "add", "--help"]]) {
    const direct = await main.harness.behavior.runCli(args, context);
    assert.equal(direct.exitCode, 0);
    assert.match(direct.stdout, /bb bbot/);
    assert.doesNotMatch(direct.stdout, /bb team\b/);
  }
  const unknown = await main.harness.behavior.runCli(["unknown"], context);
  assert.notEqual(unknown.exitCode, 0);
  const denied = await main.harness.behavior.runCli(["--as-user", "status"], context);
  assert.notEqual(denied.exitCode, 0);
  assert.equal(denied.stderr, "--as-user is only for the user's own terminal, outside BB threads.");
});
