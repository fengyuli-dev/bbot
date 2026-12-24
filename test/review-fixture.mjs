import assert from "node:assert/strict";

// Downstream routing/grant tests exercise both steps through the real CLI.
export async function withReview(host, argv, ctx) {
  const cli = (args, context) => host.harness.behavior.runCli(args, context);
  const result = await cli(argv, ctx);
  const id = result.stdout?.match(/^Proposed (P-\d+) /)?.[1];
  if (!id) return result;
  await new Promise(setImmediate);
  const db = host.bb.storage.database();
  db.prepare("UPDATE specialists SET desk_thread_id = COALESCE(desk_thread_id, 'thr_fixture_critic') WHERE handle = 'critic'").run();
  const threadId = db.prepare("SELECT desk_thread_id FROM specialists WHERE handle = 'critic'").get().desk_thread_id;
  const verdict = await cli(["pause", "review", id, "--allow"], { ...ctx, threadId });
  assert.equal(verdict.exitCode, 0, verdict.stderr);
  assert.match(verdict.stdout, /allow after/);
  await new Promise(setImmediate);
  return { ...result, stdout: result.stdout + "\n" + verdict.stdout };
}
