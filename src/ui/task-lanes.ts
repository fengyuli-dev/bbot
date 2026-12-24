import type { Goal, Task, TaskStatus } from "../contract";

export type Stage = "done" | "now" | "next";
export const STAGE_OF: Record<TaskStatus, Stage | null> = {
  done: "done",
  running: "now",
  review: "now",
  needs_you: "now",
  ready: "next",
  backlog: "next",
  cancelled: null,
};

export interface Lane {
  key: string;
  goal: Goal | null;
  tasks: Task[];
}

function laneRank(lane: Lane, needsUser: (task: Task) => boolean): number {
  if (lane.tasks.some(needsUser)) return 0;
  if (!lane.goal && lane.tasks.every((t) => STAGE_OF[t.status] === "done")) return 3;
  if (lane.tasks.some((t) => STAGE_OF[t.status] === "now")) return 1;
  if (lane.tasks.some((t) => STAGE_OF[t.status] === "next")) return 2;
  return 4;
}

function lastTouched(lane: Lane): number {
  return Math.max(lane.goal?.updatedAt ?? 0, ...lane.tasks.map((t) => t.updatedAt));
}

/** A job the Tasks board counts: an agent task that is not cancelled (the board loads no archived tasks). */
export const isBoardJob = (t: Pick<Task, "kind" | "status">) => t.status !== "cancelled" && t.kind === "task";

/**
 * A goal's jobs and finished count exactly as the board's goal frame counts them, so the goal
 * dialog and the board never disagree.
 */
export function goalJobCounts(tasks: readonly Task[], goalId: number | null): { jobs: Task[]; done: number; total: number } {
  const jobs = goalId === null ? [] : tasks.filter((t) => isBoardJob(t) && t.goalId === goalId);
  return { jobs, done: jobs.filter((t) => STAGE_OF[t.status] === "done").length, total: jobs.length };
}

export function taskLanes(
  data: { goals: Goal[]; tasks: Task[] },
  query: string,
  needsUser: (task: Task) => boolean,
): { current: Lane[]; finished: Lane[] } {
  const q = query.trim().toLowerCase();
  const matchedGoals = new Set(data.goals.filter((g) => q && g.title?.toLowerCase().includes(q)).map((g) => g.id));
  const match = (t: Task) =>
    !q ||
    (t.goalId !== null && matchedGoals.has(t.goalId)) ||
    `${t.id} ${t.title} ${t.userIntro ?? ""} ${t.userOutcome ?? ""} ${t.assignee ?? ""}`.toLowerCase().includes(q);
  const tasks = data.tasks.filter((t) => isBoardJob(t) && match(t));
  const byGoal = new Map<number, Task[]>();
  const other: Task[] = [];
  for (const t of tasks) {
    if (t.goalId !== null) {
      const group = byGoal.get(t.goalId) ?? [];
      group.push(t);
      byGoal.set(t.goalId, group);
    } else other.push(t);
  }

  const current: Lane[] = [];
  const finished: Lane[] = [];
  for (const goal of data.goals) {
    const goalTasks = byGoal.get(goal.id) ?? [];
    if (goalTasks.length === 0 && (goal.status !== "open" || q)) continue;
    const lane = { key: `o${goal.id}`, goal, tasks: goalTasks };
    if (goal.status === "open" || goalTasks.some(needsUser)) current.push(lane);
    else finished.push(lane);
  }
  // Other work is a permanent card for jobs without a goal.
  current.push({ key: "other", goal: null, tasks: other });

  const byRecency = (a: Lane, b: Lane) => lastTouched(b) - lastTouched(a);
  current.sort((a, b) => laneRank(a, needsUser) - laneRank(b, needsUser) || byRecency(a, b));
  finished.sort(byRecency);
  return { current, finished };
}
