// Display only. A planned queue, on-time watch, review or team reply is running work, however
// long it takes. Only an explicitly recorded job block reads "waiting"; missed watch deadlines,
// unexpected failures and stalls are classified separately in attention.ts.
import type { Task } from "./contract";
import type { AttentionInput } from "./attention";

export function activityWaits(input: AttentionInput) {
  // A lead can watch work directly on the goal plan (the Chief can watch
  // from its own conversation). Neither case should create an extra job.
  const watches = input.watches.filter((w) => w.phase === "watching");
  function activeWatch(taskId: string | null, threadId: string | null) {
    const matching = watches.filter((w) =>
      (taskId && w.taskId === taskId) || (threadId && !w.taskId && w.threadId === threadId));
    if (!matching.length) return null;
    return { waitingOn: null, overdue: matching.some((w) => w.overdue) };
  }

  function job(t: Task): string | null {
    if (t.status === "review" || t.status === "done") return null;
    // agentBlock records a temporary blocker and hands it to the job's owner. In contrast,
    // waitingFor/waitingSince on a running job is an expected team reply and remains running.
    if (t.heldBy) return "a temporary blocker";
    return null;
  }
  return { job, activeWatch };
}
