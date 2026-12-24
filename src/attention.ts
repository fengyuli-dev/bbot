// What needs the user, what runs and when it finishes, and what is stuck: one picture for the
// sidebar status line, the goal strip under lead and Chief titles, and the home "Now" card.
// Pure, so tests can build it from fixtures; server.ts gathers the inputs.
//
// Use plain words and no internal ids. Show a finish time only when
// computed from at least MIN_SAMPLES similar finished jobs (src/eta.ts) and still ahead, never while
// a planned step or temporary blocker prevents a reliable finish estimate; each question once,
// with the conversation to answer it in. Show only what the board
// proves right now, else nothing.
import { z } from "zod";
import type { Goal, Task, Watch } from "./contract";
import { activityWaits } from "./activity-waits";
import { approvalQuestionText, withoutIds } from "./ui/plain";
import { midTurn, turnState } from "./ui/attention-words";

export const attentionJobSchema = z.object({
  /** For opening the job on the board; never shown. */
  taskId: z.string(),
  /** Concise task title for compact surfaces like the Now card. */
  title: z.string().optional(),
  /** The job in the user's words. */
  text: z.string(),
  member: z.string().nullable(),
  startedAt: z.number().nullable(),
  /** Computed finish (src/eta.ts), still ahead; null: no estimate, already past, or the job waits on something. */
  expectedAt: z.number().nullable(),
  /** Measured finish range shown in place of expectedAt (src/eta.ts); null with expectedAt. */
  lowAt: z.number().nullable().optional(),
  highAt: z.number().nullable().optional(),
  /** Running longer than the median of its similar jobs. */
  pastMedian: z.boolean(),
  /** A watched step past its ETA, or a job longer than every similar one with no recent activity: stuck. */
  overdue: z.boolean(),
  /** The temporary blocker pausing the job, in a few plain words; null: planned work is running. */
  waitingOn: z.string().nullable(),
  /** Why a blocked job stopped, in its own words (ids removed); null unless the job is blocked. */
  blocker: z.string().nullable().optional(),
});
export type AttentionJob = z.infer<typeof attentionJobSchema>;

export const attentionAskSchema = z.object({
  /** Stable key for lists; never shown. */
  key: z.string(),
  taskId: z.string().nullable().optional(),
  kind: z.enum(["approval", "decision", "concern", "review"]),
  text: z.string(),
  /** Where the user answers: the goal lead's conversation or the Chief. */
  threadId: z.string().nullable(),
  place: z.string(),
  /** Goal it belongs to (for grouping); null: the Chief's. */
  goalKey: z.string().nullable(),
  since: z.number(),
});
export type AttentionAsk = z.infer<typeof attentionAskSchema>;

export const attentionStuckSchema = z.object({
  key: z.string(),
  kind: z.enum(["update-late", "past-usual", "blocked", "errored"]),
  text: z.string(),
  threadId: z.string().nullable(),
  taskId: z.string().nullable(),
  goalKey: z.string().nullable(),
});
export type AttentionStuck = z.infer<typeof attentionStuckSchema>;

/** Standardized row states, in priority order (first match wins). */
export const ATTENTION_STATES = ["needs-you", "failed", "stalled", "running", "waiting", "idle", "finished"] as const;
export type AttentionState = (typeof ATTENTION_STATES)[number];

export const attentionFinishedGoalSchema = z.object({
  key: z.string(),
  title: z.string(),
  leadTitle: z.string(),
  leadThreadId: z.string(),
  finishedAt: z.number(),
  note: z.string().nullable(),
});
export type AttentionFinishedGoal = z.infer<typeof attentionFinishedGoalSchema>;

export const attentionGoalSchema = z.object({
  key: z.string(),
  /** Short goal name for the board, in the user's words. */
  title: z.string(),
  /** The lead conversation's name (e.g. search-v2.1), the user's term for the goal. */
  leadTitle: z.string(),
  leadThreadId: z.string().nullable(),
  state: z.enum(ATTENTION_STATES),
  /** The state from the goal's jobs alone, before the lead's own turn is counted. */
  jobsState: z.enum(ATTENTION_STATES).optional(),
  /** The lead's conversation is mid-turn (bb shows its spinner). */
  threadActive: z.boolean().optional().default(false),
  threadUpdatedAt: z.number().nullable(),
  running: z.array(attentionJobSchema),
  /** Soonest computed finish among running jobs. */
  nextResultAt: z.number().nullable(),
  /** When every job that is not waiting is expected done; null when any has no estimate or all wait. */
  doneAt: z.number().nullable(),
  lastUpdateAt: z.number().nullable(),
  /** The lead's next update deadline; null when no update is due (nothing running, waiting on the user, or on hold). */
  nextUpdateAt: z.number().nullable(),
  /** How late the lead's update is, in ms (0 when on time). */
  updateLateMs: z.number(),
  hold: z.string().nullable(),
  leadWaitReason: z.string().nullable(),
  askCount: z.number(),
  stuckCount: z.number(),
});
export type AttentionGoal = z.infer<typeof attentionGoalSchema>;

export const attentionDoneSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  member: z.string().nullable(),
  finishedAt: z.number(),
  goalTitle: z.string().nullable(),
});
export type AttentionDone = z.infer<typeof attentionDoneSchema>;

export const attentionSchema = z.object({
  now: z.number(),
  chief: z.object({
    threadId: z.string().nullable(),
    state: z.enum(ATTENTION_STATES),
    /** The state from team jobs alone, before the Chief's own turn is counted. */
    jobsState: z.enum(ATTENTION_STATES).optional(),
    /** The Chief's conversation is mid-turn (bb shows its spinner). */
    threadActive: z.boolean().optional().default(false),
    threadUpdatedAt: z.number().nullable(),
    askCount: z.number(),
    /** Jobs that belong to no open goal. */
    running: z.array(attentionJobSchema),
  }),
  goals: z.array(attentionGoalSchema),
  finishedGoals: z.array(attentionFinishedGoalSchema).optional().default([]),
  /** Board activity only. The sidebar adds the live conversation status. */
  sidebar: z.object({
    desks: z.array(z.object({ threadId: z.string(), taskIds: z.array(z.string()) })),
    extra: z.array(z.object({
      goalKey: z.string().nullable(), taskId: z.string(),
      state: z.enum(["needs you", "stuck", "running", "waiting"]),
    })),
  }),
  /** Job and reviewer threads stay blank. */
  excludedThreadIds: z.array(z.string()).optional().default([]),
  asks: z.array(attentionAskSchema),
  stuck: z.array(attentionStuckSchema),
  runningCount: z.number(),
  waitingCount: z.number(),
  nextResultAt: z.number().nullable(),
  recentDone: z.array(attentionDoneSchema).optional().default([]),
  doneLast24hCount: z.number().optional().default(0),
});
export type Attention = z.infer<typeof attentionSchema>;

// ---------------------------------------------------------------- inputs

export interface ProgressInput {
  id: number;
  lastUpdateAt: number | null;
  nextDueAt: number;
  /** An update is due only while a job runs that waits on no one but the team. */
  active: boolean | number;
}
export interface EstimateInput { expectedAt: number | null; lowAt?: number | null; highAt?: number | null; pastMedian: boolean; basis: string }
export interface AttentionInput {
  now: number;
  chiefThreadId: string | null;
  /** bb thread status of the Chief and each lead conversation, by thread id. */
  threadStatus: Record<string, string | null>;
  threadUpdatedAt: Record<string, number>;
  goals: Goal[];
  progress: ProgressInput[];
  /** Open jobs (kind task); running ones get an estimate. */
  tasks: Task[];
  /** Optional completed tasks (last 24 h) for compact "Done recently" surfaces. */
  doneTasks?: Task[];
  desks: { handle: string; threadId: string }[];
  reviews: { task: Task; queued: boolean }[];
  /** Job and reviewer threads stay blank. */
  excludedThreadIds?: string[];
  estimate: (t: Task) => EstimateInput;
  /** Each running job's conversation: bb status and last activity time, by task id. */
  jobActivity?: Record<string, { status: string | null; at: number | null; pending: boolean }>;
  /** Pending approvals already put to the user, with the displayed question. */
  approvals: { id: number; taskId: string | null; createdAt: number; question: { text: string; threadId: string } }[];
  watches: Watch[];
  maxParallel: (assignee: string | null) => number;
  pendingSteps: { jobs: Set<string>; threads: Set<string> };
  /** Reviewed questions shown to the user and not answered since. */
  decisions: { id: number; threadId: string; taskId: string | null; text: string; shownAt: number }[];
  concerns: { id: number; taskId: string | null; about: string; text: string; forUser: boolean; status: string; createdAt: number }[];
}

/** The job in the user's words: the plain intro the lead gave it, else its title. */
export function jobText(t: Pick<Task, "userIntro" | "title">): string {
  return withoutIds((t.userIntro ?? t.title).trim()).replace(/[.;:]+$/, "") || withoutIds(t.title).replace(/[.;:]+$/, "") || t.title;
}

/** A job longer than any similar one counts as stuck only after this long with no activity. */
export const STALL_MS = 60 * 60_000;
const WORKER_FAILED_RE = /^The (?:worker|reviewer) thread failed:/i;
const REVIEWER_STUCK_RE = /^(?:Could not start its reviewer:|Reviewer stopped without `bb (?:bbot|team) review`\.|Its reviewer thread was (?:archived|deleted) before a verdict\.|The reviewer thread failed:)/i;
const EXPLICIT_STOP_RE = /^Agent stopped by request$/;

export function buildAttention(input: AttentionInput): Attention {
  const { now, chiefThreadId } = input;
  const open = input.goals.filter((g) => g.status === "open");
  const goalKey = (id: number | null | undefined) => (id == null ? null : open.some((g) => g.id === id) ? `g${id}` : null);
  const byLead = new Map(open.filter((g) => g.leadThreadId).map((g) => [g.leadThreadId as string, g]));
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));

  const placeOfThread = (threadId: string | null): { threadId: string | null; place: string; goalKey: string | null } => {
    if (threadId && byLead.has(threadId)) {
      const g = byLead.get(threadId) as Goal;
      return { threadId, place: g.leadTitle, goalKey: `g${g.id}` };
    }
    if (!threadId || threadId === chiefThreadId) return { threadId: chiefThreadId, place: "Chief", goalKey: null };
    return { threadId, place: "the conversation where it was asked", goalKey: null };
  };
  const placeOfTask = (taskId: string | null) => {
    const goal = taskId ? open.find((g) => g.id === taskById.get(taskId)?.goalId && g.leadThreadId) : undefined;
    return goal ? placeOfThread(goal.leadThreadId) : placeOfThread(chiefThreadId);
  };

  // ---- questions for the user, each once
  const asks: AttentionAsk[] = [];
  for (const a of input.approvals)
    asks.push({ key: `a${a.id}`, kind: "approval", taskId: a.taskId, text: approvalQuestionText(a.question.text) ?? "A decision is waiting for you", ...placeOfThread(a.question.threadId), since: a.createdAt });
  for (const d of input.decisions)
    asks.push({ key: `d${d.id}`, kind: "decision", taskId: d.taskId, text: approvalQuestionText(d.text) ?? withoutIds(d.text), ...placeOfThread(d.threadId), since: d.shownAt });
  for (const c of input.concerns) {
    if (!c.forUser || c.status !== "open") continue;
    const where = c.taskId ? placeOfTask(c.taskId) : placeOfThread(chiefThreadId);
    asks.push({ key: `c${c.id}`, kind: "concern", taskId: c.taskId, text: `The critic asks: ${withoutIds(c.text)}`, ...where, since: c.createdAt });
  }
  for (const t of input.tasks)
    if (t.status === "review" && t.reviewMode === "human" && t.attention !== "Waiting for the critic's sign-off")
      asks.push({ key: `r${t.id}`, kind: "review", taskId: t.id, text: `Review the result: ${jobText(t)}`, ...placeOfTask(t.id), since: t.updatedAt });
  // A blocked job (needs_you) is not by itself a question for the user: the board hands blocks,
  // stops and unconverged reviews to whoever asked for the job (board.askAddress), never to the user.
  // It becomes "needs you" only through a live question above (approval, decision, concern).
  asks.sort((a, b) => a.since - b.since);

  // ---- running jobs with computed finish times
  const { job: waitFor, activeWatch } = activityWaits(input);
  const watchOverdueJobs = new Set<string>();
  const jobOf = (t: Task): AttentionJob => {
    const e = t.status === "running" ? input.estimate(t) : null;
    const common = {
      taskId: t.id,
      title: withoutIds(t.title === t.id ? t.title.replace(/-/g, " ") : t.title),
      text: jobText(t),
      member: t.assignee,
      startedAt: t.startedAt,
      // A blocked job's reason, so the goal can say what it waits on (activity-waits.ts sets waitingOn).
      blocker: t.heldBy && t.status === "needs_you" ? withoutIds(t.attention ?? "").trim() || null : null,
    };
    const internal = input.pendingSteps.jobs.has(t.id);
    const waitingOn = waitFor(t);
    const watchOverdue = Boolean(activeWatch(t.id, null)?.overdue);
    if (watchOverdue) watchOverdueJobs.add(t.id);
    if (!e) return { ...common, waitingOn, expectedAt: null, overdue: watchOverdue, pastMedian: false };
    const hasSimilar = e.basis === "similar";
    const expectedAt = hasSimilar ? e.expectedAt : null;
    const pastMedian = hasSimilar && e.pastMedian;
    // eta.ts exhausts longer similar samples only when reviewRounds === 0, basis === "similar",
    // pastMedian is true, and expectedAt is null. Review fixes skip sample lookup and watched jobs
    // wait on an external event; an active or recently active worker is busy, not stuck.
    const hasWatch = t.activeWatches > 0 || Boolean(t.waitingOn);
    // A job waiting on an approval or a decision has no finish either; the question to the user
    // shows separately once it is put to them.
    const askKind = asks.find((a) => a.taskId === t.id && (a.kind === "approval" || a.kind === "decision"))?.kind as "approval" | "decision" | undefined;
    const userWait = internal || askKind;
    const exhausted = t.reviewRounds === 0 && !hasWatch && !userWait && pastMedian && expectedAt === null;
    // No finish time for a job that waits on something (its own watcher's guess is not a finish),
    // or one past its usual time: it has missed its estimate, and a rolled-forward time is a guess.
    const shownAt = !hasWatch && !userWait && !pastMedian && expectedAt !== null && expectedAt > now ? expectedAt : null;
    const live = input.jobActivity?.[t.id];
    const working = live?.status === "active" || live?.status === "starting";
    const lastActivity = Math.max(t.updatedAt, t.startedAt ?? 0, live?.at ?? 0);
    const overdue = watchOverdue || (exhausted && !working && now - lastActivity >= STALL_MS);
    return {
      ...common,
      expectedAt: shownAt,
      lowAt: shownAt !== null ? e.lowAt ?? null : null,
      highAt: shownAt !== null ? e.highAt ?? null : null,
      pastMedian,
      overdue,
      waitingOn: askKind === "approval" ? "an approval" : askKind ? "a decision" : waitingOn,
      blocker: askKind ? null : common.blocker,
    };
  };
  const taskFailed = (t: Task) =>
    t.kind === "task" &&
    ((t.status === "needs_you" && WORKER_FAILED_RE.test(t.attention ?? "")) ||
      ((t.status === "running" || t.status === "review") && input.jobActivity?.[t.id]?.status === "error"));
  // Count each phase once across the sidebar, strips and Now, including a
  // review that continues after the worker has marked a job done.
  const reviewing = new Set(input.reviews.map(({ task }) => task.id));
  const processing = (g: Goal) => Boolean(
    (g.leadThreadId && input.pendingSteps.threads.has(g.leadThreadId)) ||
    (g.planTaskId && (input.pendingSteps.jobs.has(g.planTaskId) || reviewing.has(g.planTaskId))));
  // An unstarted dependent (Ready with unresolved prerequisites, or Backlog) is planned only while
  // its prerequisites are active. Ordinary slot-queued Ready jobs (no unresolved prerequisites)
  // stay active; inactive dependents alone must not hide a temporary blocker or a user's hold.
  const isActiveWork = (t: Task, seen = new Set<string>()): boolean => {
    if (taskFailed(t) || seen.has(t.id)) return false;
    if (t.status === "running") return true;
    if (reviewing.has(t.id) && !asks.some((a) => a.taskId === t.id)) return true;
    if (t.status === "needs_you") return input.pendingSteps.jobs.has(t.id);
    if (t.status === "ready" && t.blockedBy.length === 0) return true;
    if ((t.status === "ready" || t.status === "backlog") && t.blockedBy.length > 0) {
      const next = new Set(seen).add(t.id);
      return t.blockedBy.every((id) => {
        const dependency = taskById.get(id);
        return dependency ? isActiveWork(dependency, next) : false;
      });
    }
    return false;
  };
  const running = [...input.tasks, ...input.reviews.map((r) => r.task).filter((t) => t.status === "done")]
    .filter((t) => t.kind === "task" && !taskFailed(t) && (
      isActiveWork(t) ||
      (t.status === "needs_you" && Boolean(t.heldBy) && !t.awaitingFollowUp && !REVIEWER_STUCK_RE.test(t.attention ?? ""))));
  const jobsFor = (key: string | null) => running.filter((t) => goalKey(t.goalId) === key).map(jobOf)
    .sort((a, b) => (a.expectedAt ?? Infinity) - (b.expectedAt ?? Infinity) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  const soonest = (jobs: AttentionJob[]) => {
    const at = jobs.map((j) => j.expectedAt).filter((x): x is number => x !== null);
    return at.length ? Math.min(...at) : null;
  };
  const latest = (jobs: AttentionJob[]) => {
    const active = jobs.filter((j) => j.waitingOn === null);
    return active.length && active.every((j) => j.expectedAt !== null) ? Math.max(...active.map((j) => j.expectedAt as number)) : null;
  };
  const allWaiting = (jobs: AttentionJob[]) => jobs.length > 0 && jobs.every((j) => j.waitingOn !== null);

  // ---- stuck: late lead updates, jobs past their usual time with no finish, errored conversations
  const stuck: AttentionStuck[] = [];
  // A failed start or silent stop is also visible in Now. An explicit
  // stop, a hand-off, or a question in review is not a failed start.
  const stalledReviews = new Set<string>();
  for (const t of input.tasks) {
    if (t.kind !== "task" || t.status !== "needs_you" || input.pendingSteps.jobs.has(t.id) ||
        asks.some((a) => a.taskId === t.id)) continue;
    const reason = t.attention ?? "";
    if (REVIEWER_STUCK_RE.test(reason)) stalledReviews.add(t.id);
    else if (!t.awaitingFollowUp && (t.heldBy || EXPLICIT_STOP_RE.test(reason))) continue;
    if (taskFailed(t)) continue;
    const key = goalKey(t.goalId);
    const lead = open.find((g) => g.id === t.goalId)?.leadTitle;
    stuck.push({
      key: `blocked-${t.id}`, kind: "blocked", goalKey: key, taskId: t.id, threadId: t.threadId,
      text: `${lead ? lead + ": " : ""}${jobText(t)} is blocked`,
    });
  }
  const errored = (threadId: string | null) => !!threadId && input.threadStatus[threadId] === "error";
  if (errored(chiefThreadId))
    stuck.push({ key: "chief-error", kind: "errored", text: "The Chief's conversation stopped with an error", threadId: chiefThreadId, taskId: null, goalKey: null });

  const goals: AttentionGoal[] = open.filter((g) => g.leadThreadId).map((g) => {
    const key = `g${g.id}`;
    const p = input.progress.find((r) => r.id === g.id);
    const jobs = jobsFor(key);
    const watch = activeWatch(g.planTaskId, g.leadThreadId);
    if (watch?.overdue)
      stuck.push({ key: `${key}-watch-overdue`, kind: "past-usual", text: `${g.leadTitle}: its watched step is past the expected time`, threadId: g.leadThreadId, taskId: g.planTaskId, goalKey: key });
    // A question put to the user in the lead's conversation (a shown decision or approval) means the
    // goal waits on the user: no update is due, so it shows "needs you", never "update late".
    // progress.ts counts only job-level questions, so a goal-level one would otherwise read as late.
    const waitsOnUser = asks.some((a) => a.goalKey === key && a.threadId === g.leadThreadId && (a.kind === "decision" || a.kind === "approval"));
    const nextUpdateAt = p && p.active && !waitsOnUser ? p.nextDueAt : null;
    const updateLateMs = nextUpdateAt !== null && nextUpdateAt <= now ? now - nextUpdateAt : 0;
    if (errored(g.leadThreadId))
      stuck.push({ key: `${key}-error`, kind: "errored", text: `${g.leadTitle}: its conversation stopped with an error`, threadId: g.leadThreadId, taskId: null, goalKey: key });
    if (updateLateMs > 0)
      stuck.push({ key: `${key}-late`, kind: "update-late", text: `${g.leadTitle}: update ${span(updateLateMs)} late`, threadId: g.leadThreadId, taskId: null, goalKey: key });
    for (const j of jobs.filter((x) => x.overdue))
      stuck.push({ key: `${key}-${j.taskId}`, kind: "past-usual", text: watchOverdueJobs.has(j.taskId)
        ? `${g.leadTitle}: ${j.text} has a watched step past its expected time`
        : `${g.leadTitle}: ${j.text} has run ${span(now - (j.startedAt ?? now))}, longer than any similar job, with no recent activity`, threadId: null, taskId: j.taskId, goalKey: key });
    for (const t of input.tasks)
      if (goalKey(t.goalId) === key && taskFailed(t))
        stuck.push({ key: `${key}-err-${t.id}`, kind: "errored", text: `${g.leadTitle}: ${jobText(t)} stopped with an error`, threadId: t.threadId, taskId: t.id, goalKey: key });
    const askCount = asks.filter((a) => a.goalKey === key).length;
    const stuckCount = stuck.filter((s) => s.goalKey === key).length;
    const hasFailed = errored(g.leadThreadId) || stuck.some((s) => s.goalKey === key && s.kind === "errored");
    const hasStalled = updateLateMs > 0 || stuck.some((s) => s.goalKey === key && (s.kind === "past-usual" || s.kind === "blocked"));
    const jobsState: AttentionState = askCount ? "needs-you"
      : hasFailed ? "failed"
        : hasStalled ? "stalled"
          : processing(g) || watch || (jobs.length && !allWaiting(jobs)) ? "running"
            : allWaiting(jobs) || (g.leadWaitReason && !g.userHoldReason) ? "waiting"
              : "idle";
    const threadActive = midTurn(g.leadThreadId ? input.threadStatus[g.leadThreadId] : null);
    const state = turnState(jobsState, threadActive);
    return {
      key,
      jobsState,
      threadActive,
      threadUpdatedAt: g.leadThreadId ? input.threadUpdatedAt[g.leadThreadId] ?? null : null,
      title: withoutIds(g.title ?? g.leadTitle),
      leadTitle: g.leadTitle,
      leadThreadId: g.leadThreadId,
      state,
      running: jobs,
      nextResultAt: soonest(jobs),
      doneAt: latest(jobs),
      lastUpdateAt: p?.lastUpdateAt ?? null,
      nextUpdateAt,
      updateLateMs,
      hold: g.userHoldReason ? withoutIds(g.userHoldReason) : null,
      leadWaitReason: g.leadWaitReason ? withoutIds(g.leadWaitReason) : null,
      askCount,
      stuckCount,
    };
  });

  const otherJobs = jobsFor(null);
  for (const j of otherJobs.filter((x) => x.overdue))
    stuck.push({ key: `other-${j.taskId}`, kind: "past-usual", text: watchOverdueJobs.has(j.taskId)
      ? `${j.text} has a watched step past its expected time`
      : `${j.text} has run ${span(now - (j.startedAt ?? now))}, longer than any similar job, with no recent activity`, threadId: null, taskId: j.taskId, goalKey: null });
  for (const t of input.tasks)
    if (goalKey(t.goalId) === null && taskFailed(t))
      stuck.push({ key: `other-err-${t.id}`, kind: "errored", text: `${jobText(t)} stopped with an error`, threadId: t.threadId, taskId: t.id, goalKey: null });

  const chiefWatch = activeWatch(null, chiefThreadId);
  if (chiefWatch?.overdue)
    stuck.push({ key: "chief-watch-overdue", kind: "past-usual", text: "The Chief's watched step is past its expected time", threadId: chiefThreadId, taskId: null, goalKey: null });
  const chiefAsks = asks.filter((a) => a.goalKey === null).length;
  const chiefFailed = errored(chiefThreadId) || stuck.some((s) => s.goalKey === null && s.kind === "errored");
  const chiefStalled = stuck.some((s) => s.goalKey === null && (s.kind === "past-usual" || s.kind === "blocked"));
  const chiefProcessing = chiefThreadId && input.pendingSteps.threads.has(chiefThreadId);
  const chiefJobsState: AttentionState = chiefAsks ? "needs-you"
    : chiefFailed ? "failed"
      : chiefStalled ? "stalled"
        : chiefProcessing || chiefWatch || (otherJobs.length && !allWaiting(otherJobs)) ? "running"
          : allWaiting(otherJobs) ? "waiting"
            : "idle";
  const chiefActive = midTurn(chiefThreadId ? input.threadStatus[chiefThreadId] : null);
  const finishedByLead = new Map<string, AttentionFinishedGoal>();
  for (const g of [...input.goals].filter((x) => x.status === "met" && x.leadThreadId).sort((a, b) => b.id - a.id)) {
    const tid = g.leadThreadId as string;
    if (tid === chiefThreadId || byLead.has(tid) || finishedByLead.has(tid)) continue;
    finishedByLead.set(tid, {
      key: `g${g.id}`,
      title: withoutIds(g.title ?? g.leadTitle),
      leadTitle: g.leadTitle,
      leadThreadId: tid,
      finishedAt: g.updatedAt,
      note: g.note ? withoutIds(g.note) : null,
    });
  }
  const finishedGoals = [...finishedByLead.values()];
  const isFront = (tid: string) => tid === chiefThreadId || byLead.has(tid) || finishedByLead.has(tid);
  const excludedSet = new Set<string>();
  for (const tid of input.excludedThreadIds ?? []) if (tid && !isFront(tid)) excludedSet.add(tid);
  for (const t of input.tasks) {
    if (t.kind !== "task") continue;
    if (t.threadId && !isFront(t.threadId)) excludedSet.add(t.threadId);
    if (t.reviewerThreadId && !isFront(t.reviewerThreadId)) excludedSet.add(t.reviewerThreadId);
  }
  const excludedThreadIds = [...excludedSet];

  // Provider questions and errors on reviews after delivery.
  const extra: Attention["sidebar"]["extra"] = [];
  const add = (t: Task, state: typeof extra[number]["state"]) =>
    extra.push({ goalKey: goalKey(t.goalId), taskId: t.id, state });
  for (const t of input.tasks) {
    if (t.kind !== "task") continue;
    if (t.status === "running" && input.jobActivity?.[t.id]?.pending) add(t, "needs you");
  }
  for (const { task } of input.reviews) {
    const live = input.jobActivity?.[task.id];
    if (live?.pending) add(task, "needs you");
    else if (live?.status === "error") add(task, "stuck");
  }
  const desks = input.desks.map(({ handle, threadId }) => {
    const ids = new Set(input.tasks.filter((t) => t.assignee === handle).map((t) => t.id));
    if (handle === "critic") for (const id of stalledReviews) ids.add(id);
    for (const { task } of input.reviews) {
      if (task.assignee === handle || (handle === "critic" && (task.kind === "goal" || task.reviewMode !== "human"))) ids.add(task.id);
    }
    return { threadId, taskIds: [...ids] };
  });

  const allJobs = [...goals.flatMap((g) => g.running), ...otherJobs];
  const counted = allJobs.filter((j) => !j.overdue && !asks.some((a) => a.taskId === j.taskId));
  const waitingCount = counted.filter((j) => j.waitingOn !== null).length;
  const doneSource = input.doneTasks ?? input.tasks.filter((t) => t.kind === "task" && t.status === "done");
  const recent24h = doneSource
    .filter((t) => t.kind === "task" && t.status === "done" && t.finishedAt != null && now - t.finishedAt < 24 * 3600_000)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  const goalTitleById = new Map(input.goals.map((g) => [g.id, withoutIds(g.leadTitle || g.title || "")]));
  const recentDone: AttentionDone[] = recent24h.slice(0, 3).map((t) => ({
    taskId: t.id,
    title: withoutIds(t.title === t.id ? t.title.replace(/-/g, " ") : t.title),
    member: t.assignee,
    finishedAt: t.finishedAt as number,
    goalTitle: t.goalId != null ? (goalTitleById.get(t.goalId) ?? null) : null,
  }));
  return {
    now,
    chief: {
      threadId: chiefThreadId,
      state: turnState(chiefJobsState, chiefActive),
      jobsState: chiefJobsState,
      threadActive: chiefActive,
      threadUpdatedAt: chiefThreadId ? input.threadUpdatedAt[chiefThreadId] ?? null : null,
      askCount: chiefAsks,
      running: otherJobs,
    },
    goals,
    finishedGoals,
    sidebar: { desks, extra },
    excludedThreadIds,
    asks,
    stuck,
    runningCount: counted.length - waitingCount,
    waitingCount,
    nextResultAt: soonest(allJobs),
    recentDone,
    doneLast24hCount: recent24h.length,
  };
}

/** "40 min", "5 h", "2 d": coarse, for "late" and "quiet" phrases. */
export function span(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} d`;
}
