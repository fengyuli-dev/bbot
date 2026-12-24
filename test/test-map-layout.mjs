import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mapSurfaces, planMap } from "../src/ui/map-layout.ts";

const T0 = 1_797_000_000_000;
const task = (id, status, i) => ({
  id,
  kind: "task",
  status,
  dependsOn: [],
  createdAt: T0 + i,
  updatedAt: T0 + i,
  finishedAt: status === "done" ? T0 + i : null,
});
const isDone = (t) => t.status === "done";

// 74 finished tasks in one chain, like a long goal where every task feeds the next.
function chain(n, openTail = 0) {
  const tasks = Array.from({ length: n }, (_, i) => task(`t${i}`, i >= n - openTail ? "running" : "done", i));
  const links = tasks.slice(1).map((t, i) => ({ a: `t${i}`, rel: "feeds", b: t.id }));
  return { tasks, links };
}

function surfaces(tasks, links, showAll, avail) {
  const plan = planMap(tasks, links, showAll, avail);
  return { plan, ...mapSurfaces(plan, isDone) };
}

test("Show all on a map too wide to fit stays stacked, stable and without duplicates", () => {
  const { tasks, links } = chain(74);
  const avail = 1076;

  const before = surfaces(tasks, links, false, avail);
  assert.equal(before.plan.stacked, false, "default view with two cards fits side by side");
  assert.equal(before.cards.length, 2);
  assert.equal(before.strip.length, 72);

  // Expand: the map is decided from its inputs only, so 25 renders give one answer.
  const seen = new Set();
  for (let i = 0; i < 25; i++) {
    const s = surfaces(tasks, links, true, avail);
    seen.add(JSON.stringify([s.plan.stacked, s.cards.map((t) => t.id), s.strip.map((t) => t.id)]));
  }
  assert.equal(seen.size, 1, "layout never changes while expanded");

  const after = surfaces(tasks, links, true, avail);
  assert.equal(after.plan.stacked, true);
  assert.equal(after.plan.showAll, false, "the map keeps the default cards; the strip lists the rest");
  const cardIds = after.cards.map((t) => t.id);
  const stripIds = after.strip.map((t) => t.id);
  assert.equal(cardIds.length, 2);
  assert.equal(stripIds.length, 72);
  assert.equal(new Set(stripIds).size, stripIds.length, "no task twice in the strip");
  assert.deepEqual(cardIds.filter((id) => stripIds.includes(id)), [], "no task both a card and a strip entry");
  assert.equal(new Set([...cardIds, ...stripIds]).size, 74, "every finished task appears exactly once");
});

test("Show all that fits shows every card and an empty strip", () => {
  const { tasks, links } = chain(3);
  const s = surfaces(tasks, links, true, 1400);
  assert.equal(s.plan.stacked, false);
  assert.equal(s.cards.length, 3);
  assert.equal(s.strip.length, 0);
});

test("Stacked map with open work lists open cards and folds finished ones into the strip once", () => {
  const { tasks, links } = chain(10, 2);
  const s = surfaces(tasks, links, true, 300);
  assert.equal(s.plan.stacked, true);
  assert.deepEqual(s.cards.map((t) => t.id).sort(), ["t8", "t9"]);
  const stripIds = s.strip.map((t) => t.id);
  assert.equal(stripIds.length, 8);
  assert.equal(new Set(stripIds).size, 8);
  assert.ok(!stripIds.includes("t8") && !stripIds.includes("t9"));
});

test("goal frame passes the user's Show all choice to the map, not a value derived from the map's own layout", () => {
  const app = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  assert.match(app, /<MapView[\s\S]*?showAll=\{showAllMap\}/);
  assert.doesNotMatch(app, /foldedDone/);
});
