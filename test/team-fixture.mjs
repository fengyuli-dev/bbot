import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import { withReview } from "./review-fixture.mjs";

/** Boot the shared team CLI fixture; tests override only the BB behaviour they exercise. */
export async function bootTeam(t, plugin, {
  root,
  settings,
  agentSkillIds,
  providers = [],
  sdk = {},
  threadSdk,
  emptyTimeline = false,
  threadExtras = true,
  pointers = true,
  autoReload = true,
  idPrefix = "thr_",
  sendTimestamp = false,
  review = true,
  beforeReload,
  resetChief = true,
} = {}) {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  const overrides = threadSdk?.({ threads, spawned, sent }) ?? {};
  let host = createFakePluginHost({
    pluginId: "bbot",
    ...(settings === undefined ? {} : { settings }),
    ...(agentSkillIds === undefined ? {} : { agentSkillIds }),
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: root ? [{ path: root, isDefault: true }] : [] }] },
      providers: { list: async () => providers },
      ...sdk,
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `${idPrefix}${spawned.length + 1}`, status: "idle", title: payload.title });
          spawned.push({ thread, ...payload });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(sendTimestamp ? { ...message, at: Date.now() } : message); },
        update: async () => {},
        events: { list: async () => [] },
        ...(threadExtras ? {
          archive: async () => {},
          stop: async () => {},
          promptHistory: async () => [],
          queuedMessages: { list: async () => [], delete: async () => {} },
        } : {}),
        ...(emptyTimeline ? { timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }) } : {}),
        ...overrides,
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const initial = host.bb.storage.database();
  for (const [key, id] of pointers ? [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]] : []) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    initial.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  if (beforeReload) await beforeReload({ host, db: initial, threads, spawned, sent });
  if (autoReload) host = await host.harness.lifecycle.reload(plugin);
  let live = host.bb.storage.database();
  const clearChiefStale = () => {
    if (resetChief) live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  };
  clearChiefStale();
  const cli = (argv, threadId) => review
    ? withReview(host, argv, { threadId, projectId: "proj_test" })
    : host.harness.behavior.runCli(argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const result = await cli(argv, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const reload = async () => {
    host = await host.harness.lifecycle.reload(plugin);
    live = host.bb.storage.database();
    clearChiefStale();
  };
  const row = (id) => live.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  const run = (id, thread, mode = "none") => {
    live.prepare("UPDATE tasks SET status = 'running', review_mode = ?, thread_id = ? WHERE id = ?").run(mode, thread, id);
    threads.set(thread, makeThreadResponse({ id: thread, status: "active" }));
  };
  const desk = (handle, id) => {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = ?").run(id, handle);
  };
  return {
    get host() { return host; },
    get live() { return live; },
    threads, spawned, sent, cli, ok, reload, row, run, desk,
    rpc: (method, input) => host.harness.behavior.callRpc(method, input),
  };
}
