// The SDK's fake host, except thread-less CLI calls come from the user's own terminal
// (`bb bbot --as-user …`). Without the marker the plugin treats them as an automation script;
// tests of that path use `runCli(argv, ctx, { automation: true })`.
import { createFakePluginHost as createSdkHost } from "@get-bb/plugin-sdk/testing";

export * from "@get-bb/plugin-sdk/testing";

function asUser(host) {
  const { behavior, lifecycle } = host.harness;
  const runCli = behavior.runCli.bind(behavior);
  behavior.runCli = (argv, ctx, { automation = false } = {}) =>
    runCli(ctx?.threadId || automation || argv[0] === "--as-user" ? argv : ["--as-user", ...argv], ctx);
  const reload = lifecycle.reload.bind(lifecycle);
  lifecycle.reload = async (...args) => asUser(await reload(...args));
  return host;
}

export function createFakePluginHost(...args) {
  return asUser(createSdkHost(...args));
}

// Harness health checks start real probe turns; tests that exercise them turn them on.
process.env.BB_TEAM_HEALTH_PROBES ??= "off";

// Explicit profiles for tests that change models and reasoning on live threads.
export async function configureModels(host, projectId) {
  const run = async (...args) => {
    const result = await host.harness.behavior.runCli(["harness", ...args], { projectId });
    if (result.exitCode) throw new Error(result.stderr);
  };
  for (const effort of ["medium", "high"]) {
    await run("add", `claude-opus-${effort}`, "--provider", "claude-code", "--model", "claude-opus-5-5", "--reasoning", effort);
  }
  await run("set", "hard", "claude-code", "claude-fable-5-2", "high");
  await run("set", "user-facing", "claude-code", "claude-opus-5-5", "medium");
  await run("set", "chief", "claude-code", "claude-opus-5-5", "high");
  await run("set", "standard", "codex", "gpt-6.2-astra", "medium");
  await run("set", "standard", "--add", "claude-code", "claude-opus-5-5", "medium");
}
