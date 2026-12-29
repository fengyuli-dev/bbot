import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LiveStore, visibleLiveSnapshot } from "../src/ui/live-store.ts";

const makeStore = () => new LiveStore((cause) => cause instanceof Error ? cause.message : "Load failed");
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test("kept results are immediate on a later mount and stay visible during refresh", async () => {
  const store = makeStore();
  await store.load("page:compact", async () => ({ title: "Made-up first result" }));
  assert.deepEqual(store.snapshot("page:compact"), { data: { title: "Made-up first result" }, error: null });

  let notices = 0;
  const unmount = store.subscribe("page:compact", () => { notices++; });
  const next = deferred();
  const refreshing = store.load("page:compact", () => next.promise);
  assert.deepEqual(store.snapshot("page:compact").data, { title: "Made-up first result" });
  next.resolve({ title: "Made-up refreshed result" });
  await refreshing;
  unmount();
  assert.deepEqual(store.snapshot("page:compact"), { data: { title: "Made-up refreshed result" }, error: null });
  assert.equal(notices, 1);
});

test("a refresh error keeps the last result and the error visible; success clears it", async () => {
  const store = makeStore();
  await store.load("page:compact", async () => ({ title: "Made-up visible result" }));
  await store.load("page:compact", async () => { throw new Error("Made-up refresh failure"); });
  assert.deepEqual(store.snapshot("page:compact"), {
    data: { title: "Made-up visible result" }, error: "Made-up refresh failure",
  });
  await store.load("page:compact", async () => ({ title: "Made-up recovered result" }));
  assert.deepEqual(store.snapshot("page:compact"), { data: { title: "Made-up recovered result" }, error: null });
});

test("changed arguments have independent kept results and retain old content only while new data is absent", async () => {
  const store = makeStore();
  await store.load("window:24", async () => ({ title: "Made-up day" }));
  const day = store.snapshot("window:24");
  const emptyWeek = store.snapshot("window:168");
  assert.deepEqual(visibleLiveSnapshot(emptyWeek, day), { data: { title: "Made-up day" }, error: null });

  await store.load("window:168", async () => ({ title: "Made-up week" }));
  const week = store.snapshot("window:168");
  assert.deepEqual(visibleLiveSnapshot(week, day), { data: { title: "Made-up week" }, error: null });
  assert.deepEqual(store.snapshot("window:24"), day, "the earlier arguments keep their own result");
  assert.deepEqual(visibleLiveSnapshot({ data: null, error: "Made-up error" }, day), {
    data: { title: "Made-up day" }, error: "Made-up error",
  });
});

test("prefetch and page mounting share one in-flight request", async () => {
  const store = makeStore();
  const pending = deferred();
  let calls = 0;
  const load = () => { calls++; return pending.promise; };
  const prefetched = store.load("page:prefetch", load);
  const mounted = store.load("page:prefetch", load);
  assert.equal(calls, 0, "the loader starts in a microtask");
  await Promise.resolve();
  assert.equal(calls, 1);
  pending.resolve({ title: "Made-up prefetched result" });
  await Promise.all([prefetched, mounted]);
  assert.equal(calls, 1);
  assert.deepEqual(store.snapshot("page:prefetch").data, { title: "Made-up prefetched result" });
});

test("a change during a request queues one trailing refresh with the newest loader", async () => {
  const store = makeStore();
  const first = deferred();
  const trailing = deferred();
  const calls = [];
  const initial = store.load("page:refresh", () => { calls.push("made-up initial"); return first.promise; });
  await Promise.resolve();
  store.load("page:refresh", () => { calls.push("made-up superseded"); return trailing.promise; }, { queue: true });
  store.load("page:refresh", () => { calls.push("made-up newest"); return trailing.promise; }, { queue: true });

  const refreshed = new Promise((resolve) => {
    const unmount = store.subscribe("page:refresh", () => {
      if (store.snapshot("page:refresh").data === "made-up fresh value") {
        unmount();
        resolve();
      }
    });
  });
  first.resolve("made-up old value");
  await initial;
  await Promise.resolve();
  assert.deepEqual(calls, ["made-up initial", "made-up newest"], "coalesce changes into one follow-up");
  trailing.resolve("made-up fresh value");
  await refreshed;
  assert.deepEqual(store.snapshot("page:refresh"), { data: "made-up fresh value", error: null });
});

test("Overview shows a refresh error beside retained content", () => {
  const view = readFileSync(new URL("../src/ui/team-view.tsx", import.meta.url), "utf8");
  const loaded = view.slice(view.indexOf('return (\n    <div className="@container/overview'));
  assert.match(loaded, /^return \(/);
  assert.match(loaded, /<div className="@container\/overview[^"]*">\s*<ErrorLine error=\{dash.error \?\? board.error\} \/>/);
});

test("task details show a refresh error beside retained content", () => {
  const view = readFileSync(new URL("../src/ui/task-dialog.tsx", import.meta.url), "utf8");
  assert.match(view, /\{\/\* Scrollable body \*\/\}\s*<div className="[^"]*overflow-y-auto[^"]*">\s*<ErrorLine error=\{error\} \/>/);
});
