import assert from "node:assert/strict";
import { test } from "node:test";
import { taskLanes } from "../src/ui/task-lanes.ts";

test("open goals stay current after their tasks are done, ordered only by agent tasks (ignoring legacy mapNodes)", () => {
  const board = {
    goals: [
      { id: 1, status: "open", updatedAt: 10 },
      { id: 2, status: "open", updatedAt: 20 },
      { id: 3, status: "open", updatedAt: 30 },
      { id: 4, status: "met", updatedAt: 40 },
      { id: 5, status: "dropped", updatedAt: 50 },
      { id: 6, status: "open", updatedAt: 5 },
    ],
    tasks: [
      { id: "prepare", kind: "task", goalId: 1, status: "done", updatedAt: 10 },
      { id: "check", kind: "task", goalId: 1, status: "done", updatedAt: 11 },
      { id: "lead", kind: "goal", goalId: 1, status: "running", updatedAt: 12 },
      { id: "running", kind: "task", goalId: 2, status: "running", updatedAt: 20 },
      { id: "done", kind: "task", goalId: 3, status: "done", updatedAt: 30 },
      { id: "completed", kind: "task", goalId: 4, status: "done", updatedAt: 40 },
      { id: "unfinished", kind: "task", goalId: 5, status: "ready", updatedAt: 50 },
      { id: "queued", kind: "task", goalId: 6, status: "ready", updatedAt: 5 },
      { id: "one-off", kind: "task", goalId: null, status: "done", updatedAt: 25 },
    ],
    mapNodes: [
      { id: 1, goalId: 1, kind: "milestone", status: "open", label: "Verify the result", updatedAt: 11 },
      { id: 2, goalId: 3, kind: "milestone", status: "done", label: "Collect evidence", updatedAt: 30 },
    ],
  };

  const { current, finished } = taskLanes(board, "", () => false);

  assert.deepEqual(current.map((lane) => lane.key), ["o2", "o6", "other", "o3", "o1"]);
  assert.deepEqual(current[4].tasks.map((task) => task.id), ["prepare", "check"]);
  assert.deepEqual(finished.map((lane) => lane.key), ["o5", "o4"]);
  assert.deepEqual(taskLanes(board, "no match", () => false), {
    current: [{ key: "other", goal: null, tasks: [] }],
    finished: [],
  });
});

test("a question on finished work stays visible, and goal search includes its tasks", () => {
  const board = {
    goals: [{ id: 1, title: "Launch", status: "met", updatedAt: 1 }],
    tasks: [
      { id: "handoff", title: "Handoff", goalId: 1, status: "done", kind: "task", updatedAt: 1 },
      { id: "current", goalId: null, status: "running", kind: "task", updatedAt: 3 },
    ],
  };
  assert.equal(taskLanes(board, "", t => t.id === "handoff").current[0].goal.id, 1);
  assert.equal(taskLanes(board, "LAUNCH", () => false).finished[0].tasks[0].id, "handoff");
});

test("a newly opened goal appears on the board before its first job", () => {
  const goal = { id: 1, title: "First goal", status: "open", updatedAt: 1 };
  const { current } = taskLanes({ goals: [goal], tasks: [] }, "", () => false);

  assert.deepEqual(current.find((lane) => lane.goal?.id === goal.id)?.tasks, []);
});
