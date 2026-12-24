import assert from "node:assert/strict";
import { test } from "node:test";
import { staleTimelinePlan } from "../src/quiet-turns.ts";

// A small model of BB's thread page: it keeps a fetched timeline unless its cached
// one has a higher number, and rechecks "Loading latest messages…" (announced event
// newer than the cache) only when the rows change.
function page() {
  const s = { announced: 0, cache: { seq: 0, rows: "" }, loader: false, handed: undefined, state: undefined, retries: 0 };
  s.announce = (seq) => { s.announced = Math.max(s.announced, seq); };
  // One filtered fetch through the content script; returns whether it asked for another.
  s.fetch = (server) => {
    const plan = staleTimelinePlan({ announced: s.announced, returnedSeq: server.seq, handedSeq: s.handed, state: s.state, maxAttempts: 8 });
    s.state = plan.state ?? undefined;
    const handed = { seq: plan.reportSeq ?? server.seq, rows: server.rows };
    s.handed = Math.max(s.handed ?? 0, handed.seq);
    if (!(s.cache.seq > handed.seq)) {
      const rowsChanged = handed.rows !== s.cache.rows;
      s.cache = handed;
      if (rowsChanged) s.loader = s.announced > s.cache.seq;
    }
    if (plan.retryAttempt !== null) s.retries++;
    return plan.retryAttempt !== null;
  };
  // Keep refetching while the content script asks for it (the server answers in order).
  s.settle = (answers) => {
    let i = 0;
    while (s.fetch(answers[Math.min(i, answers.length - 1)])) i++;
    return i + 1;
  };
  return s;
}

test("a newer announcement after a spent budget still recovers the visible reply", () => {
  const p = page();
  p.fetch({ seq: 90, rows: "A" });
  p.announce(104);
  // Five stale snapshots, then the real one: the reply appears without navigation.
  const fetches = p.settle([...Array(5).fill({ seq: 100, rows: "A" }), { seq: 104, rows: "AB" }]);
  assert.equal(fetches, 6);
  assert.deepEqual(p.cache, { seq: 104, rows: "AB" });
  assert.equal(p.loader, false);
  // The reviewer's case: 105 is announced and the next snapshot stops at 104.
  p.announce(105);
  const before = p.retries;
  p.settle([{ seq: 104, rows: "AB" }, { seq: 105, rows: "ABC" }]);
  assert.ok(p.retries > before, "a newer announcement gets its own refetch");
  assert.deepEqual(p.cache, { seq: 105, rows: "ABC" });
  assert.equal(p.loader, false);
});

test("an event that only adds hidden team rows clears the loader", () => {
  const p = page();
  p.fetch({ seq: 100, rows: "A" });
  p.announce(108);
  p.settle([{ seq: 104, rows: "A" }, { seq: 108, rows: "A" }]);
  assert.equal(p.loader, false);
  assert.equal(p.cache.seq, 108);
});

test("a server that never catches up stops after the budget and keeps its real number", () => {
  const p = page();
  p.fetch({ seq: 100, rows: "A" });
  p.announce(110);
  const fetches = p.settle([{ seq: 100, rows: "A" }]);
  assert.equal(fetches, 9); // 8 refetches, then stop
  const plan = staleTimelinePlan({ announced: 110, returnedSeq: 100, handedSeq: 110, state: { target: 110, attempts: 8 }, maxAttempts: 8 });
  assert.equal(plan.reportSeq, null);
  assert.equal(plan.retryAttempt, null);
});

test("a response older than one already handed over is never passed off as current", () => {
  const plan = staleTimelinePlan({ announced: 110, returnedSeq: 104, handedSeq: 108, state: undefined, maxAttempts: 8 });
  assert.equal(plan.reportSeq, null);
  assert.equal(plan.retryAttempt, 1);
});

test("an up-to-date response resets the catch-up", () => {
  const plan = staleTimelinePlan({ announced: 110, returnedSeq: 110, handedSeq: 104, state: { target: 110, attempts: 3 }, maxAttempts: 8 });
  assert.deepEqual(plan, { reportSeq: null, retryAttempt: null, state: null });
});
