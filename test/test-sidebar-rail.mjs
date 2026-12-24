import assert from "node:assert/strict";
import { test } from "node:test";
import { badgeValue, railItems } from "../src/ui/rail-items.ts";

const panel = (label, isVisible, badge = null) => ({
  label, isVisible, badge, action: { kind: "open-plugin-panel" },
});

test("the rail follows BB's order, keeps New thread in the header and summarizes hidden badges", () => {
  const tasks = panel("Tasks", true, { label: "1 pending", tone: "critical" });
  const docs = panel("Docs", false, { label: "3 notes" });
  const dashboard = panel("Dashboard", true);
  const logs = panel("Logs", false, { label: "Offline", tone: "warning" });
  const header = { action: { kind: "new-thread" }, isVisible: true };
  assert.deepEqual(railItems([tasks, docs, header, dashboard, logs]), {
    visible: [tasks, dashboard], hidden: [docs, logs], tone: "warning",
    more: "More, Docs: 3 notes, Logs: Offline",
  });
  assert.equal(railItems([tasks]).tone, undefined);
  assert.equal(railItems([tasks]).more, "More");
  assert.equal(railItems([logs, { ...tasks, isVisible: false }, docs]).tone, "critical");
});

test("rail counts cap at 9+, menu counts at 99+, text becomes a dot only on the rail", () => {
  for (const [badge, rail, menu] of [
    [{ count: 9 }, "9", "9"], [{ count: 10 }, "9+", "10"], [{ count: 100 }, "9+", "99+"],
    [{ text: "NEW" }, undefined, "NEW"], [{}, undefined, undefined],
  ]) {
    assert.equal(badgeValue(badge, false), rail);
    assert.equal(badgeValue(badge, true), menu);
  }
});
