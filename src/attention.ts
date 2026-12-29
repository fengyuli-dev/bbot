// What needs the user, what runs and when it finishes, and what is stuck: one picture for the
// Tasks page and Dashboard.
// Pure, so tests can build it from fixtures; server.ts gathers the inputs.
//
// Use plain words and no internal ids. Show a finish time only when
// computed from at least MIN_SAMPLES similar finished jobs (src/eta.ts) and still ahead, never while
// a planned step or temporary blocker prevents a reliable finish estimate; each question once,
// with the conversation to answer it in. Show only what the board
// proves right now, else nothing.
import { z } from "zod";
import type { Goal, Task, Watch } from "./contract";
import { activity, lastActivityAt, STALL_MS, type Answerer, type PendingStep, type Work } from "./activity";
import { approvalQuestionText, withoutIds } from "./ui/plain";
import { decideRow, midTurn, STALLED_TOOLTIP, turnState } from "./ui/attention-words";

export const attentionJobSchema = z.object({
  /** For opening the job on the board; never shown. */
  taskId: z.string(),
  /** Concise task title for compact surfaces. */
  title: z.string().optional(),
  /** The job in the user's words. */
  text: z.string(),
  startedAt: z.number().nullable(),
  /** Computed finish (src/eta.ts), still ahead; null: no estimate, already past, or the job waits on something. */
  expectedAt: z.number().nullable(),
  /** Measured finish range shown in place of expectedAt (src/eta.ts); null with expectedAt. */
  lowAt: z.number().nullable().optional(),
  highAt: z.number().nullable().optional(),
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
  taskId: z.string().nullable(),
  goalKey: z.string().nullable(),
});
export type AttentionStuck = z.infer<typeof attentionStuckSchema>;

/** Standardized row states, in priority order (first match wins). */
export const ATTENTION_STATES = ["needs-you", "failed", "stalled", "running", "waiting", "idle", "finished"] as const;
export type AttentionState = (typeof ATTENTION_STATES)[number];

export const attentionFinishedGoalSchema = z.object({
  key: z.string(),
});
export type AttentionFinishedGoal = z.infer<typeof attentionFinishedGoalSchema>;

export const attentionGoalSchema = z.object({
  key: z.string(),
  /** The lead conversation's name (e.g. search-v2.1), the user's term for the goal. */
  leadTitle: z.string(),
  state: z.enum(ATTENTION_STATES),
  /** The state from the goal's jobs alone, before the lead's own turn is counted. */
  jobsState: z.enum(ATTENTION_STATES).optional(),
  /** The lead's conversation is mid-turn (bb shows its spinner). */
  threadActive: z.boolean().optional().default(false),
  running: z.array(attentionJobSchema),
  /** The lead's next update deadline; null when no update is due (nothing running, waiting on the user, or on hold). */
  nextUpdateAt: z.number().nullable(),
  /** How late the lead's update is, in ms (0 when on time). */
  updateLateMs: z.number(),
  hold: z.string().nullable(),
  leadWaitReason: z.string().nullable(),
  askCount: z.number(),
});
export type AttentionGoal = z.infer<typeof attentionGoalSchema>;

export const attentionSchema = z.object({
  now: z.number(),
  /** Changes with everything that can change the picture; set by the server. */
  version: z.string().optional(),
  /** Time left until an imminent change, measured when serving this response. */
  refreshInMs: z.number().optional(),
  chief: z.object({
    state: z.enum(ATTENTION_STATES),
    /** The state from team jobs alone, before the Chief's own turn is counted. */
    jobsState: z.enum(ATTENTION_STATES).optional(),
    /** Jobs that belong to no open goal. */
    running: z.array(attentionJobSchema),
  }),
  goals: z.array(attentionGoalSchema),
  finishedGoals: z.array(attentionFinishedGoalSchema).optional().default([]),
  asks: z.array(attentionAskSchema),
  stuck: z.array(attentionStuckSchema),
  /** Jobs the board still has as running while nothing works on them: they read "Idle". */
  idleTaskIds: z.array(z.string()).optional().default([]),
  runningCount: z.number(),
  waitingCount: z.number(),
});
export type Attention = z.infer<typeof attentionSchema>;

// ---------------------------------------------------------------- inputs

export interface ProgressInput {
  id: number;
  nextDueAt: number;
  /** An update is due only while a job runs that waits on no one but the team. */
  active: boolean | number;
}
export interface EstimateInput { expectedAt: number | null; lowAt?: number | null; highAt?: number | null; pastMedian: boolean; basis: string; longestAt?: number | null }
export interface AttentionInput {
  now: number;
  chiefThreadId: string | null;
  /** bb thread status of the Chief and each lead conversation, by thread id. */
  threadStatus: Record<string, string | null>;
  threadUpdatedAt?: Record<string, number>;
  goals: Goal[];
  progress: ProgressInput[];
  /** Open jobs (kind task); running ones get an estimate. */
  tasks: Task[];
  /** Optional completed tasks (last 24 h) for activity inference. */
  doneTasks?: Task[];
  reviews: { task: Task; queued: boolean }[];
  estimate: (t: Task) => EstimateInput;
  /** Each running job's conversation: bb status and last activity time, by task id. */
  jobActivity?: Record<string, { status: string | null; at: number | null }>;
  /** Pending approvals already put to the user, with the displayed question. */
  approvals: { id: number; taskId: string | null; createdAt: number; question: { text: string; threadId: string } }[];
  watches: Watch[];
  maxParallel: (assignee: string | null) => number;
  pendingSteps: PendingStep[];
  /** The critic's desk, whose status is in threadStatus: it checks proposals and signs off goals. */
  criticThreadId?: string | null;
  /** Conversations at rest whose queued message will start a turn. */
  queuedThreadIds?: string[];
  /** When the dispatcher could first have started each queued job or review, by task id. */
  startableSince?: Record<string, number>;
  /** The dispatcher is starting jobs, one after another, right now. */
  dispatcherBusy?: boolean;
  /** Who must answer the question each running job asked, by task id. */
  answerers?: Record<string, Answerer>;
  /** When each conversation's last turn ended, for the short grace in activity.ts. */
  turnEndedAt?: Record<string, number>;
  /** When each job last changed hands (created, new status, verdict or agent), for the same grace. */
  jobChangedAt?: Record<string, number>;
  /** Reviewed questions shown to the user and not answered since. */
  decisions: { id: number; threadId: string; taskId: string | null; text: string; shownAt: number }[];
  concerns: { id: number; taskId: string | null; text: string; forUser: boolean; status: string; createdAt: number }[];
}

/** The job in the user's words: the plain intro the lead gave it, else its title. */
export function jobText(t: Pick<Task, "userIntro" | "title">): string {
  return withoutIds((t.userIntro ?? t.title).trim()).replace(/[.;:]+$/, "") || withoutIds(t.title).replace(/[.;:]+$/, "") || t.title;
}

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
  const work = activity(input);
  const pendingJobs = new Set(input.pendingSteps.map((s) => s.jobId).filter((id): id is string => id !== null));
  const watchOverdueJobs = new Map<string, { lateMs: number; quietMs: number; label: string | null; kind: Watch["kind"] | null }>();
  const unansweredJobs = new Set<string>();
  const watchKindWords: Record<Watch["kind"], string> = {
    slurm: "a test run",
    pipeline: "a build pipeline",
    job: "a build pipeline",
    mr: "a merge request",
    files: "a file it waits for",
    command: "a watched step",
    task: "another task",
  };
  const isPlainWatchLabel = (s: string) =>
    Boolean(s) &&
    !/[/\\~*!#]|https?:\/\/|\b\d{4,}\b|\b[A-Z0-9]+_[A-Z0-9_]+\b/.test(s) &&
    !/^(?:slurm|pipeline|job|mr|files?|command|task)\b/i.test(s);
  const watchStuckWords = (lateMs: number, quietMs: number, label: string | null, kind: Watch["kind"] | null) => {
    const candidate = label ? withoutIds(label.split("·")[0] ?? label).trim() : "";
    const subject = isPlainWatchLabel(candidate) ? `watch for ${candidate}` : (kind ? watchKindWords[kind] : "a watched step");
    return quietMs < 365 * 24 * 3600_000
      ? `${subject} is ${span(lateMs)} past its estimate with no activity for ${span(quietMs)}`
      : `${subject} is ${span(lateMs)} past its estimate with no recent activity`;
  };
  const jobOf = (t: Task): AttentionJob => {
    const e = t.status === "running" ? input.estimate(t) : null;
    const common = {
      taskId: t.id,
      title: withoutIds(t.title === t.id ? t.title.replace(/-/g, " ") : t.title),
      text: jobText(t),
      startedAt: t.startedAt,
      // A blocked job's reason, so the goal can say what it waits on (activity.ts decides waitingOn).
      blocker: t.heldBy && t.status === "needs_you" ? withoutIds(t.attention ?? "").trim() || null : null,
    };
    const internal = pendingJobs.has(t.id);
    const state = work.job(t);
    const waitingOn = state === "waiting" ? "a temporary blocker" : null;
    const wInfo = work.watch(t.id, null);
    const watchOverdue = Boolean(wInfo?.overdue);
    if (watchOverdue && wInfo) watchOverdueJobs.set(t.id, { lateMs: wInfo.lateMs, quietMs: wInfo.quietMs, label: wInfo.label, kind: wInfo.kind });
    if (!e) return { ...common, waitingOn, expectedAt: null, overdue: watchOverdue };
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
    const shownAt = !hasWatch && !userWait && state === "running" && !pastMedian && expectedAt !== null && expectedAt > now ? expectedAt : null;
    const live = input.jobActivity?.[t.id];
    const working = live?.status === "active" || live?.status === "starting";
    const lastActivity = lastActivityAt(t, input);
    const pastUsual = exhausted && !working && now - lastActivity >= STALL_MS;
    // Red only for its late answer: a job past its usual time or its watched step is red anyway.
    if (state === "stalled" && !watchOverdue && !pastUsual) unansweredJobs.add(t.id);
    const overdue = watchOverdue || state === "stalled" || pastUsual;
    return {
      ...common,
      expectedAt: shownAt,
      lowAt: shownAt !== null ? e.lowAt ?? null : null,
      highAt: shownAt !== null ? e.highAt ?? null : null,
      overdue,
      waitingOn: askKind === "approval" ? "an approval" : askKind ? "a decision" : waitingOn,
      blocker: askKind ? null : common.blocker,
    };
  };
  const taskFailed = (t: Task) =>
    t.kind === "task" &&
    ((t.status === "needs_you" && WORKER_FAILED_RE.test(t.attention ?? "")) ||
      ((t.status === "running" || t.status === "review") && input.jobActivity?.[t.id]?.status === "error"));
  // Count each phase once, including a
  // review that continues after the worker has marked a job done.
  const reviewing = new Set(input.reviews.map(({ task }) => task.id));
  const openWork = [...input.tasks, ...input.reviews.map((r) => r.task).filter((t) => t.status === "done")]
    .filter((t) => t.kind === "task" && !taskFailed(t) && !(reviewing.has(t.id) && asks.some((a) => a.taskId === t.id)));
  // A blocked job is listed with what it waits on, unless its owner must act on it (see `stuck`).
  const listsBlock = (t: Task) => pendingJobs.has(t.id) || (Boolean(t.heldBy) && !t.awaitingFollowUp && !REVIEWER_STUCK_RE.test(t.attention ?? ""));
  // Which jobs the picture lists: those running, blocked or stalled by activity.ts. A job at rest is
  // left out, and one not started that only waits for a blocked job is left to that job's own line.
  const running = openWork.map((t) => ({ t, state: work.job(t), line: jobOf(t) }))
    .filter(({ t, state, line }) => line.overdue || (t.status === "needs_you" ? listsBlock(t) && state !== "idle" : state === "running" || (t.status === "running" && state === "waiting")));
  const listed = new Set(running.map(({ t }) => t.id));
  const idleTaskIds = openWork.filter((t) => t.status === "running" && !listed.has(t.id)).map((t) => t.id);
  const waitsOnBlock = (key: string | null) => openWork.some((t) => goalKey(t.goalId) === key &&
    (t.status !== "needs_you" || listsBlock(t)) && work.job(t) === "waiting");
  const jobsFor = (key: string | null) => running.filter(({ t }) => goalKey(t.goalId) === key).map(({ line }) => line)
    .sort((a, b) => (a.expectedAt ?? Infinity) - (b.expectedAt ?? Infinity) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  // ---- stuck: late lead updates, jobs past their usual time with no finish, errored conversations
  const stuck: AttentionStuck[] = [];
  // An explicit stop, a hand-off, or a question in review is not a failed start.
  for (const t of input.tasks) {
    if (t.kind !== "task" || t.status !== "needs_you" || pendingJobs.has(t.id) ||
        asks.some((a) => a.taskId === t.id)) continue;
    const reason = t.attention ?? "";
    if (!REVIEWER_STUCK_RE.test(reason) && !t.awaitingFollowUp && (t.heldBy || EXPLICIT_STOP_RE.test(reason))) continue;
    if (taskFailed(t)) continue;
    const key = goalKey(t.goalId);
    const lead = open.find((g) => g.id === t.goalId)?.leadTitle;
    const detail = withoutIds(reason).trim();
    stuck.push({
      key: `blocked-${t.id}`, kind: "blocked", goalKey: key, taskId: t.id,
      text: `${lead ? lead + ": " : ""}${jobText(t)} is blocked${detail ? ` — ${detail}` : ""}`,
    });
  }
  // An unanswered question or sign-off past its reminder time turns its row red only when nothing
  // else in the row moves and the goal is neither held by the user nor waiting on something its lead
  // recorded; the job's own card is judged on that job alone (its `overdue`).
  const jobsMove = (front: Work, jobs: AttentionJob[]) => front === "running" || jobs.some((j) => j.waitingOn === null && !j.overdue);
  const rowMoves = (threadId: string | null, front: Work, jobs: AttentionJob[]) =>
    midTurn(threadId ? input.threadStatus[threadId] : null) || jobsMove(front, jobs);
  const errored = (threadId: string | null) => !!threadId && input.threadStatus[threadId] === "error";
  if (errored(chiefThreadId))
    stuck.push({ key: "chief-error", kind: "errored", text: "The Chief's conversation stopped with an error", taskId: null, goalKey: null });

  const goals: AttentionGoal[] = open.filter((g) => g.leadThreadId).map((g) => {
    const key = `g${g.id}`;
    const p = input.progress.find((r) => r.id === g.id);
    const jobs = jobsFor(key);
    const front = work.front(g, g.leadThreadId);
    const leadWatch = work.watch(g.planTaskId, g.leadThreadId);
    if (leadWatch?.overdue)
      stuck.push({ key: `${key}-watch-overdue`, kind: "past-usual", text: `${g.leadTitle}: ${watchStuckWords(leadWatch.lateMs, leadWatch.quietMs, leadWatch.label, leadWatch.kind)}`, taskId: g.planTaskId, goalKey: key });
    const lateCounts = !g.userHoldReason && !g.leadWaitReason && !rowMoves(g.leadThreadId, front, jobs);
    if (front === "stalled" && lateCounts)
      stuck.push({ key: `${key}-signoff-late`, kind: "past-usual", text: `${g.leadTitle}: ${STALLED_TOOLTIP}`, taskId: g.planTaskId, goalKey: key });
    // A question put to the user in the lead's conversation (a shown decision or approval) means the
    // goal waits on the user: no update is due, so it shows "needs you", never "update late".
    // progress.ts counts only job-level questions, so a goal-level one would otherwise read as late.
    const waitsOnUser = asks.some((a) => a.goalKey === key && a.threadId === g.leadThreadId && (a.kind === "decision" || a.kind === "approval"));
    const nextUpdateAt = p && p.active && !waitsOnUser ? p.nextDueAt : null;
    const updateLateMs = nextUpdateAt !== null && nextUpdateAt <= now ? now - nextUpdateAt : 0;
    if (errored(g.leadThreadId))
      stuck.push({ key: `${key}-error`, kind: "errored", text: `${g.leadTitle}: its conversation stopped with an error`, taskId: null, goalKey: key });
    if (updateLateMs > 0)
      stuck.push({ key: `${key}-late`, kind: "update-late", text: `${g.leadTitle}: update ${span(updateLateMs)} late`, taskId: null, goalKey: key });
    for (const j of jobs.filter((x) => x.overdue && (lateCounts || !unansweredJobs.has(x.taskId)))) {
      const wLate = watchOverdueJobs.get(j.taskId);
      stuck.push({ key: `${key}-${j.taskId}`, kind: "past-usual", text: wLate
        ? `${g.leadTitle}: ${j.text} — ${watchStuckWords(wLate.lateMs, wLate.quietMs, wLate.label, wLate.kind)}`
        : unansweredJobs.has(j.taskId) ? `${g.leadTitle}: ${j.text}: ${STALLED_TOOLTIP}`
        : `${g.leadTitle}: ${j.text} has run ${span(now - (j.startedAt ?? now))}, longer than any similar job, with no recent activity`, taskId: j.taskId, goalKey: key });
    }
    for (const t of input.tasks)
      if (goalKey(t.goalId) === key && taskFailed(t))
        stuck.push({ key: `${key}-err-${t.id}`, kind: "errored", text: `${g.leadTitle}: ${jobText(t)} stopped with an error`, taskId: t.id, goalKey: key });
    const askCount = asks.filter((a) => a.goalKey === key).length;
    const hasFailed = errored(g.leadThreadId) || stuck.some((s) => s.goalKey === key && s.kind === "errored");
    const hasStalled = updateLateMs > 0 || stuck.some((s) => s.goalKey === key && (s.kind === "past-usual" || s.kind === "blocked"));
    const jobsState = decideRow({
      needsYou: askCount > 0,
      failed: hasFailed,
      stalled: hasStalled,
      running: jobsMove(front, jobs),
      waiting: front === "waiting" || waitsOnBlock(key) || Boolean(g.leadWaitReason && !g.userHoldReason),
    });
    const threadActive = midTurn(g.leadThreadId ? input.threadStatus[g.leadThreadId] : null);
    const state = turnState(jobsState, threadActive);
    return {
      key,
      jobsState,
      threadActive,
      leadTitle: g.leadTitle,
      state,
      running: jobs,
      nextUpdateAt,
      updateLateMs,
      hold: g.userHoldReason ? withoutIds(g.userHoldReason) : null,
      leadWaitReason: g.leadWaitReason ? withoutIds(g.leadWaitReason) : null,
      askCount,
    };
  });

  const otherJobs = jobsFor(null);
  const chiefFront = work.front(null, chiefThreadId);
  const chiefMoving = rowMoves(chiefThreadId, chiefFront, otherJobs);
  for (const j of otherJobs.filter((x) => x.overdue && !(chiefMoving && unansweredJobs.has(x.taskId)))) {
    const wLate = watchOverdueJobs.get(j.taskId);
    stuck.push({ key: `other-${j.taskId}`, kind: "past-usual", text: wLate
      ? `${j.text} — ${watchStuckWords(wLate.lateMs, wLate.quietMs, wLate.label, wLate.kind)}`
      : unansweredJobs.has(j.taskId) ? `${j.text}: ${STALLED_TOOLTIP}`
      : `${j.text} has run ${span(now - (j.startedAt ?? now))}, longer than any similar job, with no recent activity`, taskId: j.taskId, goalKey: null });
  }
  for (const t of input.tasks)
    if (goalKey(t.goalId) === null && taskFailed(t))
      stuck.push({ key: `other-err-${t.id}`, kind: "errored", text: `${jobText(t)} stopped with an error`, taskId: t.id, goalKey: null });

  const chiefWatch = work.watch(null, chiefThreadId);
  if (chiefWatch?.overdue)
    stuck.push({ key: "chief-watch-overdue", kind: "past-usual", text: `The Chief: ${watchStuckWords(chiefWatch.lateMs, chiefWatch.quietMs, chiefWatch.label, chiefWatch.kind)}`, taskId: null, goalKey: null });
  const chiefAsks = asks.some((a) => a.goalKey === null);
  const chiefFailed = errored(chiefThreadId) || stuck.some((s) => s.goalKey === null && s.kind === "errored");
  const chiefStalled = stuck.some((s) => s.goalKey === null && (s.kind === "past-usual" || s.kind === "blocked"));
  const chiefJobsState = decideRow({
    needsYou: chiefAsks,
    failed: chiefFailed,
    stalled: chiefStalled,
    running: jobsMove(chiefFront, otherJobs),
    waiting: chiefFront === "waiting" || waitsOnBlock(null),
  });
  const chiefActive = midTurn(chiefThreadId ? input.threadStatus[chiefThreadId] : null);
  const finishedByLead = new Map<string, AttentionFinishedGoal>();
  for (const g of [...input.goals].filter((x) => x.status === "met" && x.leadThreadId).sort((a, b) => b.id - a.id)) {
    const tid = g.leadThreadId as string;
    if (tid === chiefThreadId || byLead.has(tid) || finishedByLead.has(tid)) continue;
    finishedByLead.set(tid, { key: `g${g.id}` });
  }
  const finishedGoals = [...finishedByLead.values()];

  const allJobs = [...goals.flatMap((g) => g.running), ...otherJobs];
  const counted = allJobs.filter((j) => !j.overdue && !asks.some((a) => a.taskId === j.taskId));
  const waitingCount = counted.filter((j) => j.waitingOn !== null).length;
  return {
    now,
    chief: {
      state: turnState(chiefJobsState, chiefActive),
      jobsState: chiefJobsState,
      running: otherJobs,
    },
    goals,
    finishedGoals,
    asks,
    stuck,
    idleTaskIds,
    runningCount: counted.length - waitingCount,
    waitingCount,
  };
}

/** What could not be read and was never known, by conversation: its state, its queue. */
export interface Unknown { threads: Set<string>; queues: Set<string> }

/**
 * The picture when some reads failed. It is built with everything unknown at rest and once more with it
 * at work; a goal or job card that differs between the two is not known now and is omitted. The rest,
 * and every question to the user the board knows, shows as usual.
 */
export function buildPicture(input: AttentionInput, unknown: Unknown): Attention {
  if (!unknown.threads.size && !unknown.queues.size) return buildAttention(input);
  const jobs = [...input.tasks, ...input.reviews.map((r) => r.task)].filter((t) => t.kind === "task");
  const guess = (busy: boolean) => {
    const status = busy ? "active" : "idle";
    const jobActivity = { ...input.jobActivity };
    for (const t of jobs) {
      const id = t.status === "running" ? t.threadId : t.reviewerThreadId;
      const live = jobActivity[t.id];
      if (id && live) jobActivity[t.id] = { ...live, status: unknown.threads.has(id) ? status : live.status };
    }
    return buildAttention({
      ...input,
      jobActivity,
      threadStatus: { ...input.threadStatus, ...Object.fromEntries([...unknown.threads].map((id) => [id, status])) },
      queuedThreadIds: [...(input.queuedThreadIds ?? []), ...(busy ? unknown.queues : [])],
    });
  };
  const rest = guess(false), busy = guess(true);
  const rowWord = (a: Attention, key: string | null) => {
    const owner = key === null ? a.chief : a.goals.find((g) => g.key === key);
    return owner?.state === "needs-you" ? owner.state : JSON.stringify([owner?.state, owner?.jobsState]);
  };
  const jobWord = (a: Attention, id: string) => {
    const job = [...a.goals.flatMap((g) => g.running), ...a.chief.running].find((j) => j.taskId === id);
    return JSON.stringify([job && [job.overdue, job.waitingOn], a.idleTaskIds.includes(id), a.stuck.filter((s) => s.taskId === id).map((s) => s.kind)]);
  };
  const blankGoals = new Set(rest.goals.map((g) => g.key).filter((key) => rowWord(rest, key) !== rowWord(busy, key)));
  const blankChief = rowWord(rest, null) !== rowWord(busy, null);
  const blankJobs = new Set(jobs.map((t) => t.id).filter((id) => jobWord(rest, id) !== jobWord(busy, id)));
  const known = (list: AttentionJob[]) => list.filter((j) => !blankJobs.has(j.taskId));
  return {
    ...rest,
    chief: { ...rest.chief, running: known(rest.chief.running), ...(blankChief ? { state: "idle", jobsState: "idle" } as const : {}) },
    goals: rest.goals.filter((g) => !blankGoals.has(g.key)).map((g) => ({ ...g, running: known(g.running) })),
    stuck: rest.stuck.filter((s) => busy.stuck.some((x) => x.key === s.key)),
    idleTaskIds: rest.idleTaskIds.filter((id) => !blankJobs.has(id)),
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
