// The one place that decides whether open work is running, waiting, idle or stalled. Display only:
// it changes no job, approval, pause or review.
//
// Running: something is really moving, directly or one step behind the work:
//   - a turn of the Chief, a lead, an agent, a reviewer or the critic, or a queued message that
//     will start one;
//   - an outside step under a watch;
//   - a job queued for a slot that is free or held by a running job (the same for reviews);
//   - a question, proposal or approval whose answerer is at work on it by the same test;
//   - a job that depends on, or watches, a job that is itself running (cycles never count). For
//     the Chief's own row, a job still in Backlog never starts by itself, so it counts only behind
//     work in the Chief's row: a goal's work already shows on that goal's row.
//   An expected wait with something moving behind it stays running however long it takes.
//   Every row that reads running can be traced to one of these.
// Waiting: a recorded temporary block, the work's own or its prerequisite's.
// Neither: idle, then stalled once the board's own chase time for that case has passed.
import type { Goal, Task } from "./contract";
import type { AttentionInput } from "./attention";
import { midTurn } from "./ui/attention-words";

/**
 * How long work stays "running" after a turn ends or a job changes hands, so the next agent can
 * start without a flicker. Agents that go on by themselves nearly always do so well inside a
 * second; a longer grace would only delay "idle", which should show within 2 seconds.
 */
export const GRACE_MS = 1_500;
/** Board.chase reminds about an unanswered question, and about a goal's sign-off, after this long. */
export const CHASE_MS = 30 * 60_000;

/** A job longer than any similar one counts as stuck only after this long with no activity. */
export const STALL_MS = 60 * 60_000;

/** A late watched step counts as stuck only when at least this late and the agent has been quiet this long. */
export const WATCH_STALL_MS = 15 * 60_000;

/** The dispatcher runs at least this often. Work it could have started for longer than this is not about to start. */
export const DISPATCH_EVERY_MS = 60_000;

export type Work = "running" | "waiting" | "idle" | "stalled";

/** A proposal the critic checks, its result on the way back, or an approval nobody decided yet. */
export interface PendingStep {
  jobId: string | null;
  threadId: string | null;
  /** The conversation that must act on it next. */
  handlerThreadId: string | null;
  at: number;
}
/** Who must answer a running job's question: conversations, or jobs doing the work for it. */
export interface Answerer { threadIds: string[]; jobIds: string[]; since: number }

export function activity(input: AttentionInput) {
  const { now } = input;
  const recent = (at: number | null | undefined) => at != null && now - at < GRACE_MS;
  const queued = new Set(input.queuedThreadIds);
  /** About to start a turn, or just out of one. */
  const between = (id: string) => queued.has(id) || recent(input.turnEndedAt?.[id]);
  const working = (id: string | null | undefined, status = id ? input.threadStatus[id] : null) =>
    Boolean(id) && (midTurn(status) || between(id as string));
  const moved = (t: Task) => recent(input.jobChangedAt?.[t.id]);
  const reviewOf = new Map(input.reviews.map((r) => [r.task.id, r]));
  const taskById = new Map([...input.reviews.map((r) => r.task), ...input.tasks].map((t) => [t.id, t]));
  // A watch that just finished is about to wake the conversation that set it.
  const watches = input.watches.filter((w) => w.phase === "watching" || (w.phase === "finished" && recent(w.lastChangeAt)));
  const reviewerWorking = (t: Task) => working(t.reviewerThreadId, input.jobActivity?.[t.id]?.status);
  const stepRunning = (s: PendingStep) => recent(s.at) || working(s.handlerThreadId);

  function watch(taskId: string | null, threadId: string | null, path: ReadonlySet<string> = new Set()): { work: Work; overdue: boolean; lateMs: number; quietMs: number; label: string | null; kind: (typeof watches)[number]["kind"] | null } | null {
    const mine = watches.filter((w) => (taskId && w.taskId === taskId) || (threadId && !w.taskId && w.threadId === threadId));
    if (!mine.length) return null;
    const ownerTask = taskId ? taskById.get(taskId) ?? null : null;
    const ownerMidTurn = ownerTask && ownerTask.kind === "task"
      ? working(ownerTask.threadId, input.jobActivity?.[ownerTask.id]?.status)
      : working(threadId);
    const ownerLast = ownerTask && ownerTask.kind === "task"
      ? lastActivityAt(ownerTask, input)
      : Math.max(ownerTask?.updatedAt ?? 0, threadId ? (input.threadUpdatedAt?.[threadId] ?? 0) : 0);
    const quietMs = now - ownerLast;
    let maxLateMs = 0;
    let lateLabel: string | null = null;
    let lateKind: (typeof mine)[number]["kind"] | null = null;
    const stalled = (w: (typeof mine)[number]) => {
      if (w.phase !== "watching") return false;
      const lateMs = w.etaAt != null ? now - w.etaAt : (w.overdue ? WATCH_STALL_MS : 0);
      const stepLate = w.etaAt != null ? lateMs >= WATCH_STALL_MS : w.overdue;
      if (!stepLate || ownerMidTurn || quietMs < WATCH_STALL_MS) return false;
      if (lateMs >= maxLateMs) { maxLateMs = lateMs; lateLabel = w.label ?? null; lateKind = w.kind; }
      return true;
    };
    let overdue = false;
    // An outside step counts while on time or while the agent is still active / within the 15-minute grace.
    const all = mine.map((w): Work => {
      if (w.phase !== "watching") return "running";
      const isStalled = stalled(w);
      if (isStalled) overdue = true;
      if (w.kind === "task") return target(w.target, path);
      return isStalled ? "idle" : "running";
    });
    return { work: all.includes("running") ? "running" : all.includes("waiting") ? "waiting" : "idle", overdue, lateMs: maxLateMs, quietMs, label: lateLabel, kind: lateKind };
  }

  /** The row that shows a job: its open goal's, else the Chief's (null). */
  const openGoals = new Set(input.goals.filter((g) => g.status === "open").map((g) => g.id));
  const rowOf = (id: string) => {
    const goalId = input.goals.find((g) => g.planTaskId === id)?.id ?? taskById.get(id)?.goalId;
    return goalId != null && openGoals.has(goalId) ? goalId : null;
  };

  /** The work of a watched job, or of a watched goal's lead and jobs. */
  function target(id: string, path: ReadonlySet<string>, own = false): Work {
    const t = taskById.get(id);
    if (!t || path.has(id)) return "idle";
    if (t.kind === "task") return job(t, path, own);
    const goal = input.goals.find((g) => g.planTaskId === id);
    if (!goal) return "idle";
    const next = new Set(path).add(id);
    return working(goal.leadThreadId) || front(goal, goal.leadThreadId, next) === "running" ||
      input.tasks.some((x) => x.kind === "task" && x.goalId === goal.id && job(x, next, own) === "running") ? "running" : "idle";
  }

  /** A slot is free and the dispatcher is about to start the work, or a job in one of the slots is running. */
  const slotMoves = (t: Task, holders: Task[], slots: number, running: (t: Task) => boolean) =>
    holders.length < slots
      ? !!input.dispatcherBusy || now - (input.startableSince?.[t.id] ?? -Infinity) < DISPATCH_EVERY_MS
      : holders.some(running);

  /** `own`: asked for the Chief's row, directly or through Backlog jobs of the Chief's row only. */
  function job(t: Task, path: ReadonlySet<string>, own: boolean): Work {
    if (path.has(t.id)) return "idle";
    const next = new Set(path).add(t.id);
    if (t.heldBy) return "waiting";
    if (moved(t) || input.pendingSteps.some((s) => s.jobId === t.id && stepRunning(s))) return "running";
    if (t.status === "running" || t.status === "review" || t.status === "done") {
      const watched = watch(t.id, null, next)?.work;
      if (watched === "running") return "running";
      if (t.status !== "running") {
        if (reviewerWorking(t)) return "running";
        const holders = input.reviews.map((r) => r.task).filter((x) => x.kind === "task" && x.reviewerThreadId);
        return reviewOf.get(t.id)?.queued && slotMoves(t, holders, input.maxParallel("critic"), reviewerWorking) ? "running" : "idle";
      }
      if (working(t.threadId, input.jobActivity?.[t.id]?.status)) return "running";
      if (watched) return watched;
      const reply = input.answerers?.[t.id];
      if (!reply) return "idle";
      if (reply.threadIds.some((id) => working(id)) || reply.jobIds.some((id) => target(id, next) === "running")) return "running";
      return now - reply.since > CHASE_MS ? "stalled" : "idle";
    }
    if (t.status === "needs_you") return "idle";
    if (t.blockedBy.length) {
      const chiefBacklog = own && t.status === "backlog" && rowOf(t.id) === null;
      const before = t.blockedBy.map((id) => target(id, next, chiefBacklog));
      if (before.includes("waiting")) return "waiting";
      const elsewhere = chiefBacklog && t.blockedBy.every((id) => rowOf(id) !== null);
      return !elsewhere && before.every((w) => w === "running") ? "running" : "idle";
    }
    if (t.status !== "ready") return "idle";
    // As the dispatcher counts them: a member's running jobs that are not parked on a watch.
    const holders = input.tasks.filter((x) => x.kind === "task" && x.status === "running" && x.assignee === t.assignee && x.activeWatches === 0);
    return slotMoves(t, holders, input.maxParallel(t.assignee), (x) => job(x, next, false) === "running") ? "running" : "idle";
  }

  /** What the Chief (goal null) or a lead has open beyond its jobs and its own live turn. */
  function front(goal: Goal | null, threadId: string | null, path: ReadonlySet<string> = new Set()): Work {
    if (threadId && between(threadId)) return "running";
    const plan = goal?.planTaskId ?? null;
    if (input.pendingSteps.some((s) => ((threadId && s.threadId === threadId) || (plan && s.jobId === plan)) && stepRunning(s))) return "running";
    const watched = watch(plan, threadId, path)?.work;
    if (watched === "running") return "running";
    // A job that just finished is about to wake whoever asked for it.
    if (input.doneTasks?.some((t) => moved(t) && (goal ? t.goalId === goal.id : t.goalId === null || !openGoals.has(t.goalId)))) return "running";
    const signOff = plan ? reviewOf.get(plan)?.task : undefined;
    if (signOff) {
      if (moved(signOff) || working(input.criticThreadId)) return "running";
      if (now - signOff.updatedAt > CHASE_MS) return "stalled";
    }
    return watched ?? "idle";
  }
  return { job: (t: Task) => job(t, new Set(), true), front, watch };
}

/** When anything last happened on a job. */
export const lastActivityAt = (t: Task, input: Pick<AttentionInput, "jobActivity">) =>
  Math.max(t.updatedAt, t.startedAt ?? 0, input.jobActivity?.[t.id]?.at ?? 0);

/**
 * The next moment the picture changes with time alone: a grace or an estimate that ends, a reminder
 * time that passes, a late lead update. The server rebuilds it then. Null when nothing is due.
 */
export function nextChangeAt(input: AttentionInput): number | null {
  const taskById = new Map([...input.reviews.map((r) => r.task), ...input.tasks].map((t) => [t.id, t]));
  const watchStallAt = (w: AttentionInput["watches"][number]) => {
    if (w.phase !== "watching" || w.etaAt == null) return 0;
    const t = w.taskId ? taskById.get(w.taskId) ?? null : null;
    const last = t && t.kind === "task"
      ? lastActivityAt(t, input)
      : Math.max(t?.updatedAt ?? 0, w.threadId ? (input.threadUpdatedAt?.[w.threadId] ?? 0) : 0);
    return Math.max(w.etaAt + WATCH_STALL_MS, last + WATCH_STALL_MS);
  };
  const at = [
    ...[...Object.values(input.turnEndedAt ?? {}), ...Object.values(input.jobChangedAt ?? {}), ...input.watches.map((w) => w.lastChangeAt ?? 0), ...input.pendingSteps.map((s) => s.at)].map((t) => t + GRACE_MS),
    ...input.watches.map(watchStallAt),
    ...[...Object.values(input.answerers ?? {}).map((a) => a.since), ...input.reviews.filter((r) => r.task.kind === "goal").map((r) => r.task.updatedAt)].map((t) => t + CHASE_MS + 1),
    ...Object.values(input.startableSince ?? {}).map((t) => t + DISPATCH_EVERY_MS),
    // A running job past every similar one turns red after STALL_MS with no activity.
    ...input.tasks.filter((t) => t.kind === "task" && t.status === "running").map((t) => Math.max(input.estimate?.(t)?.longestAt ?? Infinity, lastActivityAt(t, input) + STALL_MS)),
    ...input.progress.filter((p) => p.active).map((p) => p.nextDueAt),
  ].filter((t) => t > input.now && t < Infinity);
  return at.length ? Math.min(...at) : null;
}
