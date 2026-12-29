import assert from "node:assert/strict";
import { bootTeam } from "./team-fixture.mjs";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { makeThreadResponse } from "./fake-host.mjs";
import plugin from "../dist/server.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The public copy keeps the role skills in roles/ beside the plugin's own files.
const REPO_SKILLS = existsSync(join(PLUGIN_ROOT, "roles")) ? join(PLUGIN_ROOT, "roles") : join(PLUGIN_ROOT, "..", "skills");

test("done rejects empty and placeholder summaries and accepts concrete ones", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-done-guards-"));
  await cp(REPO_SKILLS, join(root, ".bbot", "roles"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const missingFile = join(root, "does-not-exist.md");

  const { live: db, spawned: spawns, desk, cli: run } = await bootTeam(t, plugin, {
    root,
    agentSkillIds: ["agent-team-commands"],
    pointers: false,
    autoReload: false,
    review: false,
    threadSdk: ({ threads, spawned }) => ({
      spawn: async (args) => {
        const thread = makeThreadResponse({ id: `thr_${spawned.length + 1}`, status: "idle", pluginMetadata: args.pluginMetadata });
        spawned.push({ thread, ...args });
        threads.set(thread.id, thread);
        return thread;
      },
    }),
  });
  const syncRes = await run(["team", "sync"]);
  assert.equal(syncRes.exitCode, 0, syncRes.stderr);

  desk("ops", "thr_ops_desk");
  desk("critic", "thr_critic_desk");
  const addOps = await run(["add", "check-ops", "--name", "check-ops", "--to", "ops", "--review", "agent", "--start", "--brief", "Verify evidence."]);
  assert.equal(addOps.exitCode, 0, addOps.stderr);
  const opsWorkerThread = `thr_${spawns.findIndex((a) => a.pluginMetadata?.taskId === "check-ops" && a.pluginMetadata.role === "worker") + 1}`;

  // Empty and placeholder summaries are rejected before leaving running state.
  for (const bad of ["", "   ", "x", "ok", "done", "Done.", "Finished!", "TBD"]) {
    const r = await run(["done", "--summary", bad, "--for-user", "Check finished with 12 passing tests."], opsWorkerThread);
    assert.notEqual(r.exitCode, 0, `placeholder summary ${JSON.stringify(bad)} must be rejected`);
    assert.match(r.stderr, /placeholder|concrete --summary/i);
  }

  // Concrete summaries are accepted (including links to paths that may no longer exist locally, since link checks are not enforced).
  const goodRes = await run(
    [
      "done",
      "--summary",
      `Verified 12/12 checks, compared with [docs](https://example.com/spec), and cleaned up [temp](${missingFile}).`,
      "--for-user",
      "All 12 checks passed cleanly.",
    ],
    opsWorkerThread,
  );
  assert.equal(goodRes.exitCode, 0, goodRes.stderr);
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id = 'check-ops'").get().status, "review");
});
