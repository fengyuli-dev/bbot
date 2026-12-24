// Shared RPC contract between server.ts and app.tsx. Imports only zod and the
// SDK's defineRpcContract so the frontend bundle stays free of server code.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { attentionSchema } from "./attention";
import { flowMapSchema } from "./flow-schema";
import { siteRpcContract } from "./site-contract";
import { z } from "zod";

export const correctionSchema = z.object({
  threadId: z.string(), rowId: z.string(), start: z.number().int().nonnegative(),
  original: z.string(), replacement: z.string(), reason: z.string(),
  correctedAt: z.number().int().nonnegative().max(8640000000000000),
});

// ---------------------------------------------------------------- board

export const TASK_STATUSES = [
  "backlog",
  "ready",
  "running",
  "needs_you",
  "review",
  "done",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog",
  ready: "Ready",
  running: "Running",
  needs_you: "Needs you",
  review: "Review",
  done: "Done",
  cancelled: "Cancelled",
};

export const FOLLOW_UP_LABEL = "Waiting for follow-up";

/**
 * A held job whose question went to a team member (its lead, the Chief or a desk) waits
 * on that member, not on the user, so it never reads "Needs you".
 */
export function taskStatusLabel(status: TaskStatus, awaitingFollowUp: boolean, waitingFor: string | null = null): string {
  if (awaitingFollowUp) return FOLLOW_UP_LABEL;
  if (status === "needs_you" && waitingFor) return `Waiting on ${waitingFor}`;
  return STATUS_LABEL[status];
}

/**
 * agent: @critic reviews before the job is Done ("before"); after: the job is
 * Done at once and @critic reviews it alongside, sending findings to its
 * owner; human: the user reviews; none: Done when the worker reports.
 */
export const REVIEW_MODES = ["agent", "after", "human", "none"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export const REVIEW_WORD: Record<ReviewMode, string> = {
  agent: "review before",
  after: "review after",
  human: "user review",
  none: "no review",
};

export function parseReview(value: string): ReviewMode {
  const v = value.trim().toLowerCase();
  if (v === "before" || v === "agent" || v === "critic") return "agent";
  if (v === "after" || v === "none" || v === "human") return v;
  throw new Error(`Unknown review "${value}": use before, after or none (or human).`);
}

export const TASK_KINDS = ["task", "goal"] as const;

export const threadStateSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  archived: z.boolean(),
  updatedAt: z.number(),
});
export type ThreadState = z.infer<typeof threadStateSchema>;

/** Word limits for the user's two one-line texts, shown in full on the task board. */
export const INTRO_WORDS = 20;
export const TITLE_WORDS = 8;
/** A goal's board title and lead name: one short slug, e.g. `docs-index`, `search-v2.1` (dots inside words). */
export const GOAL_SLUG = /^[a-z0-9]+(?:\.[a-z0-9]+)*(?:-[a-z0-9]+(?:\.[a-z0-9]+)*){1,2}$/;
export const OUTCOME_WORDS = 30;

/** Job tiers: light, standard (default, random pool), hard (user-explicit only). */
export const LEVELS = ["light", "standard", "hard"] as const;
export type Level = (typeof LEVELS)[number];
/** Goal lead tiers: user-facing by default; standard/hard kept for backwards compatibility. */
export const GOAL_LEVELS = ["user-facing", "standard", "hard"] as const;
export type GoalLevel = (typeof GOAL_LEVELS)[number];
/** Earlier names, still accepted so running jobs and scripts keep working. */
const LEVEL_ALIASES: Record<string, Level> = { easy: "light", normal: "standard", deep: "hard" };

/** A job tier from user or agent input (old names accepted), or null if unknown. */
export function toLevel(value: string | null | undefined): Level | null {
  const v = (value ?? "").trim().toLowerCase();
  if ((LEVELS as readonly string[]).includes(v)) return v as Level;
  return LEVEL_ALIASES[v] ?? null;
}

export function parseLevel(value: string, allowed: readonly Level[] = LEVELS): Level {
  const l = toLevel(value);
  if (!l || !allowed.includes(l)) throw new Error(`Unknown level "${value}": use ${allowed.join(", ")}.`);
  return l;
}

export function toGoalLevel(value: string | null | undefined): GoalLevel | null {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "user-facing") return "user-facing";
  const l = toLevel(v);
  if (l === "standard" || l === "hard") return l;
  return null;
}

export function parseGoalLevel(value: string): GoalLevel {
  const l = toGoalLevel(value);
  if (!l) throw new Error(`Unknown goal level "${value}": use ${GOAL_LEVELS.join(", ")}.`);
  return l;
}

export const taskSchema = z.object({
  id: z.string(),
  kind: z.enum(TASK_KINDS),
  title: z.string(),
  brief: z.string(),
  /** For the user, in plain words: what the task is and why (at most INTRO_WORDS words). */
  userIntro: z.string().nullable(),
  /** For the user, in plain words: what came of it (at most OUTCOME_WORDS words). */
  userOutcome: z.string().nullable(),
  /** The user's goal (O-n) this task serves; the board groups tasks by it. */
  goalId: z.number().nullable(),
  status: z.enum(TASK_STATUSES),
  labels: z.array(z.string()),
  parentId: z.string().nullable(),
  assignee: z.string().nullable(),
  harness: z.string().nullable(),
  /** Capability required by an explicit job pin. Older jobs may have none. */
  harnessReason: z.string().nullable().optional(),
  /** Drawn/actual profile used by the current worker thread. */
  workerHarness: z.string().nullable().optional(),
  /** Same-provider profile waiting for the live worker thread to become idle to apply in place. */
  pendingHarness: z.string().nullable().optional(),
  /** User's explicit words authorizing the hard tier. */
  hardReason: z.string().nullable().optional(),
  /** null: no tier chosen; the job runs on the standard pool (unless overridden). */
  level: z.enum(LEVELS).nullable(),
  stepUps: z.number(),
  dependsOn: z.array(z.string()),
  blockedBy: z.array(z.string()),
  reviewMode: z.enum(REVIEW_MODES),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  threadId: z.string().nullable(),
  reviewerThreadId: z.string().nullable(),
  summary: z.string().nullable(),
  attention: z.string().nullable(),
  awaitingFollowUp: z.boolean(),
  reviewRounds: z.number(),
  position: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  childCount: z.number(),
  childDone: z.number(),
  activeWatches: z.number(),
  overdueWatches: z.number().optional(),
  waitingOn: z.string().nullable(),
  /** The team member a held (Needs you) job waits on, e.g. "O-n's lead"; null when it waits on the user. */
  heldBy: z.string().nullable().optional(),
  waitingSince: z.number().nullable().optional(),
});
export type Task = z.infer<typeof taskSchema>;

export const activitySchema = z.object({
  id: z.number(),
  at: z.number(),
  actor: z.string(),
  kind: z.string(),
  text: z.string(),
});
export type Activity = z.infer<typeof activitySchema>;

// ---------------------------------------------------------------- watches

export const WATCH_KINDS = ["mr", "pipeline", "job", "slurm", "files", "command", "task"] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];

export const watchSchema = z.object({
  id: z.string(),
  kind: z.enum(WATCH_KINDS),
  target: z.string(),
  label: z.string(),
  url: z.string().nullable(),
  host: z.string().nullable(),
  until: z.string().nullable(),
  threadId: z.string().nullable(),
  taskId: z.string().nullable(),
  intervalSec: z.number(),
  etaAt: z.number().nullable(),
  phase: z.enum(["pending", "watching", "finished", "stopped"]),
  approvalId: z.number().nullable(),
  outcome: z.enum(["success", "failure", "cancelled"]).nullable(),
  state: z.string().nullable(),
  detail: z.string().nullable(),
  lastCheckedAt: z.number().nullable(),
  nextCheckAt: z.number().nullable(),
  lastChangeAt: z.number().nullable(),
  errorCount: z.number(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  overdue: z.boolean(),
  notifyIntermediate: z.boolean().optional(),
});
export type Watch = z.infer<typeof watchSchema>;

export const watchEventSchema = z.object({
  at: z.number(),
  state: z.string(),
  note: z.string().nullable(),
});
export type WatchEvent = z.infer<typeof watchEventSchema>;

// ---------------------------------------------------------------- agents view

export const agentRowSchema = z.object({
  threadId: z.string(),
  title: z.string(),
  status: z.string(),
  providerId: z.string().nullable(),
  updatedAt: z.number(),
  createdAt: z.number(),
  taskId: z.string().nullable(),
  role: z.string().nullable(),
  queued: z.number(),
  parentThreadId: z.string().nullable(),
});
export type AgentRow = z.infer<typeof agentRowSchema>;


// ---------------------------------------------------------------- team

export const specialistSchema = z.object({
  handle: z.string(),
  name: z.string(),
  mission: z.string(),
  instructions: z.string(),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  reviewMode: z.enum(REVIEW_MODES),
  maxParallel: z.number(),
  memory: z.string(),
  enabled: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  running: z.number(),
  harness: z.string().nullable(),
  deskThreadId: z.string().nullable(),
  source: z.string().nullable(),
  skillPath: z.string().nullable(),
});
export type Specialist = z.infer<typeof specialistSchema>;

const specialistInput = z.object({
  handle: z.string().trim().min(2).max(25),
  name: z.string().trim().min(1).max(60),
  mission: z.string().trim().min(1).max(1000),
  instructions: z.string().max(8000),
  providerId: z.string().max(80).nullable(),
  model: z.string().max(120).nullable(),
  reviewMode: z.enum(REVIEW_MODES),
  maxParallel: z.number().int().min(1).max(10),
  enabled: z.boolean(),
  harness: z.string().max(40).nullable(),
});

export const chiefSchema = z.object({
  threadId: z.string().nullable(),
  status: z.string().nullable(),
  inbox: z.number(),
});


// ---------------------------------------------------------------- harnesses

/** A named agent harness: provider + model + reasoning level. */
export const harnessSchema = z.object({
  name: z.string(),
  providerId: z.string(),
  model: z.string().nullable(),
  reasoningLevel: z.string().nullable(),
  note: z.string().nullable(),
  available: z.boolean(),
});
export type Harness = z.infer<typeof harnessSchema>;
export const HARNESS_ROLES = ["default", "chief", "user-facing", "leads", "desks"] as const;
export type HarnessRole = (typeof HARNESS_ROLES)[number];

// ---------------------------------------------------------------- approvals

export const approvalSchema = z.object({
  id: z.number(),
  requester: z.string(),
  requesterThreadId: z.string().nullable(),
  taskId: z.string().nullable(),
  action: z.string(),
  details: z.string(),
  status: z.enum(["pending", "granted", "denied", "withdrawn"]),
  decidedBy: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
});
export type Approval = z.infer<typeof approvalSchema>;

/** A pending approval with the latest displayed question the dashboard found unanswered. */
const dashboardApprovalSchema = approvalSchema.extend({
  question: z.object({ text: z.string(), threadId: z.string() }),
});
export type DashboardApproval = z.infer<typeof dashboardApprovalSchema>;

// ---------------------------------------------------------------- critic

/** How two tasks (or a task and a map box) relate on the goal map. "a needs b": a waits for b. */
export const LINK_RELS = ["needs", "feeds", "replaces", "related"] as const;
export type LinkRel = (typeof LINK_RELS)[number];
export const linkSchema = z.object({ a: z.string(), rel: z.enum(LINK_RELS), b: z.string() });
export type TaskLink = z.infer<typeof linkSchema>;

/** A box on a goal's map that is not a task: a milestone, or a decision for the user. Referenced as "N-<id>". */
export const mapNodeSchema = z.object({
  id: z.number(),
  goalId: z.number().nullable(),
  kind: z.enum(["milestone", "decision"]),
  label: z.string(),
  status: z.enum(["open", "done"]),
  updatedAt: z.number(),
});
export type MapNode = z.infer<typeof mapNodeSchema>;

export const goalSchema = z.object({
  id: z.number(),
  /** Short label for the board (at most TITLE_WORDS words); the user's own words are in text. */
  title: z.string().nullable(),
  text: z.string(),
  criteria: z.string(),
  status: z.enum(["open", "met", "dropped"]),
  note: z.string().nullable(),
  planTaskId: z.string().nullable(),
  leadThreadId: z.string().nullable(),
  leadTitle: z.string(),
  level: z.enum(GOAL_LEVELS),
  userHoldReason: z.string().nullable(),
  userHoldAt: z.number().nullable(),
  leadWaitReason: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Goal = z.infer<typeof goalSchema>;

export const concernSchema = z.object({
  id: z.number(),
  about: z.string(),
  taskId: z.string().nullable(),
  text: z.string(),
  serious: z.boolean(),
  forUser: z.boolean(),
  status: z.enum(["open", "resolved"]),
  resolution: z.string().nullable(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
});
export type Concern = z.infer<typeof concernSchema>;

/** Attention text of a goal waiting for @critic's sign-off. */
export const CRITIC_SIGNOFF = "Waiting for the critic's sign-off";

// ---------------------------------------------------------------- team dashboard

export const agentCardSchema = z.object({
  handle: z.string(),
  name: z.string(),
  mission: z.string(),
  enabled: z.boolean(),
  harness: z.string().nullable(),
  harnessLabel: z.string(),
  threadId: z.string().nullable(),
  threadStatus: z.string().nullable(),
  lastActiveAt: z.number().nullable(),
  focus: z.string().nullable(),
  jobs: z.array(z.object({ id: z.string(), title: z.string(), status: z.enum(TASK_STATUSES) })),
  pendingApprovals: z.number(),
  memoryLines: z.number(),
});
export type AgentCard = z.infer<typeof agentCardSchema>;

export const feedItemSchema = z.object({
  at: z.number(),
  actor: z.string(),
  kind: z.string(),
  text: z.string(),
  taskId: z.string().nullable(),
  taskTitle: z.string().nullable(),
  handle: z.string().nullable(),
});
export type FeedItem = z.infer<typeof feedItemSchema>;

const ok = z.object({ ok: z.boolean(), message: z.string() });

const taskInput = z.object({
  /** Short readable name (the task's id), e.g. "api-load-test"; derived from the title when absent. */
  name: z.string().max(40).optional(),
  kind: z.enum(TASK_KINDS),
  title: z.string().trim().min(1).max(200),
  brief: z.string().max(20_000),
  userIntro: z.string().max(2000).nullable().optional(),
  userOutcome: z.string().max(4000).nullable().optional(),
  goalId: z.number().nullable().optional(),
  status: z.enum(TASK_STATUSES),
  labels: z.array(z.string().trim().min(1).max(40)).max(12),
  parentId: z.string().nullable(),
  assignee: z.string().max(24).nullable(),
  harness: z.string().max(40).nullable().optional(),
  harnessReason: z.string().max(1000).nullable().optional(),
  hardReason: z.string().max(1000).nullable().optional(),
  level: z.enum(LEVELS).optional(),
  dependsOn: z.array(z.string()).max(30),
  reviewMode: z.enum(REVIEW_MODES),
  providerId: z.string().max(80).nullable(),
  model: z.string().max(120).nullable(),
});
export type TaskInput = z.infer<typeof taskInput>;

export const rpcContract = defineRpcContract({
  ...siteRpcContract,
  board: {
    input: z.object({ includeArchived: z.boolean(), compact: z.boolean().optional() }),
    output: z.object({
      tasks: z.array(taskSchema),
      goals: z.array(goalSchema),
      links: z.array(linkSchema),
      mapNodes: z.array(mapNodeSchema),
      running: z.number(),
      projectId: z.string().nullable(),
      chief: chiefSchema,
    }),
  },
  task_get: {
    input: z.object({ id: z.string() }),
    output: z.object({
      task: taskSchema,
      activity: z.array(activitySchema),
      watches: z.array(watchSchema),
      children: z.array(taskSchema),
      threads: z.array(threadStateSchema),
    }),
  },
  task_forThread: {
    input: z.object({ threadId: z.string() }),
    output: z.object({ task: taskSchema.nullable(), role: z.string().nullable() }),
  },
  lead_quiet_state: {
    input: z.object({ threadId: z.string().nullable() }),
    output: z.object({
      enabled: z.boolean(),
      label: z.string(),
      /** Every label that starts a hidden team turn (goal leads and the Chief). */
      labels: z.array(z.string()),
      /** Quiet threads: the Chief and each open goal's lead (listed even when the "Team messages" setting is Show, so the page can refetch them unfiltered). */
      leadThreadIds: z.array(z.string()),
      isLead: z.boolean(),
      hiddenRowIds: z.array(z.string()),
      briefedUserRowIds: z.array(z.string()),
      briefedTurnIds: z.array(z.string()),
      briefedRowIds: z.array(z.string()),
      answerSince: z.number(),
      releasedRows: z.array(z.string()),
      corrections: z.array(correctionSchema),
    }),
  },
  task_create: {
    input: taskInput.extend({ start: z.boolean() }),
    output: taskSchema,
  },
  task_update: {
    input: taskInput.partial().extend({ id: z.string() }),
    output: taskSchema,
  },
  task_move: {
    input: z.object({
      id: z.string(),
      status: z.enum(TASK_STATUSES),
      beforeId: z.string().nullable(),
    }),
    output: taskSchema,
  },
  task_start: { input: z.object({ id: z.string() }), output: taskSchema },
  task_plan: { input: z.object({ id: z.string() }), output: taskSchema },
  task_reply: {
    input: z.object({ id: z.string(), text: z.string().trim().min(1).max(20_000) }),
    output: taskSchema,
  },
  task_review: {
    input: z.object({
      id: z.string(),
      verdict: z.enum(["approve", "changes"]),
      notes: z.string().max(20_000).nullable(),
    }),
    output: taskSchema,
  },
  task_stop: { input: z.object({ id: z.string() }), output: taskSchema },
  task_delete: { input: z.object({ id: z.string() }), output: ok },
  task_adopt: {
    input: z.object({ threadId: z.string(), parentId: z.string().nullable() }),
    output: taskSchema,
  },
  agents: {
    input: z.object({ includeIdle: z.boolean() }),
    output: z.object({ agents: z.array(agentRowSchema) }),
  },
  team_list: { input: z.null(), output: z.object({ specialists: z.array(specialistSchema) }) },
  team_save: { input: specialistInput, output: specialistSchema },
  team_delete: { input: z.object({ handle: z.string() }), output: ok },
  team_memory: { input: z.object({ handle: z.string(), memory: z.string().max(6000) }), output: specialistSchema },
  chief_open: { input: z.null(), output: z.object({ threadId: z.string() }) },
  desk_open: { input: z.object({ handle: z.string() }), output: z.object({ threadId: z.string() }) },
  rule_add: { input: z.object({ text: z.string().trim().min(3).max(1000), urgent: z.boolean().optional() }), output: ok },
  team_broadcast: { input: z.object({ text: z.string().trim().min(3).max(4000), urgent: z.boolean().optional() }), output: ok },
  dashboard: {
    input: z.null(),
    output: z.object({
      chief: agentCardSchema,
      agents: z.array(agentCardSchema),
      approvals: z.array(dashboardApprovalSchema),
      counts: z.record(z.string(), z.number()),
      userReviews: z.number(),
      goals: z.array(goalSchema),
      concerns: z.array(concernSchema),
    }),
  },
  /** What needs the user, what runs and when it finishes, what is stuck (sidebar, goal strip, home card). */
  attention: { input: z.null(), output: attentionSchema },
  feed: { input: z.object({ limit: z.number().int().min(10).max(500) }), output: z.object({ items: z.array(feedItemSchema) }) },
  approvals_list: { input: z.object({ includeDecided: z.boolean() }), output: z.object({ approvals: z.array(approvalSchema) }) },
  approval_decide: {
    input: z.object({ id: z.number(), decision: z.enum(["granted", "denied"]), note: z.string().max(4000).nullable() }),
    output: approvalSchema,
  },
  harness_list: {
    input: z.null(),
    output: z.object({
      harnesses: z.array(harnessSchema),
      members: z.array(z.object({ handle: z.string(), harness: z.string() })),
      hard: z.string().nullable(),
      light: z.string().nullable(),
      pool: z.array(z.string()),
      roles: z.record(z.string(), z.string().nullable()),
      providers: z.array(z.object({ id: z.string(), name: z.string() })),
      /** Health checks of the profiles jobs are drawn from (standard pool and light). */
      health: z.record(z.string(), z.object({
        status: z.enum(["unknown", "healthy", "unhealthy"]),
        fails: z.number(),
        lastProbeAt: z.number().nullable(),
        lastError: z.string().nullable(),
      })).optional(),
    }),
  },
  watches_list: {
    input: z.object({ includeFinished: z.boolean() }),
    output: z.object({ watches: z.array(watchSchema) }),
  },
  watch_events: {
    input: z.object({ id: z.string() }),
    output: z.object({ events: z.array(watchEventSchema) }),
  },
  watch_add: {
    input: z.object({
      kind: z.enum(WATCH_KINDS).nullable(),
      target: z.string().min(1).max(2000),
      label: z.string().max(120).nullable(),
      etaMinutes: z.number().min(1).max(60 * 24 * 7).nullable(),
      intervalMinutes: z.number().min(1).max(30).nullable(),
      until: z.string().max(300).nullable(),
      host: z.string().max(80).nullable(),
      taskId: z.string().nullable(),
      notifyIntermediate: z.boolean().optional(),
    }),
    output: watchSchema,
  },
  watch_check: { input: z.object({ id: z.string() }), output: watchSchema },
  watch_stop: { input: z.object({ id: z.string() }), output: watchSchema },
  watch_delete: { input: z.object({ id: z.string() }), output: ok },
  flow_map: {
    input: z.object({ windowHours: z.union([z.literal(24), z.literal(168), z.literal(720)]) }),
    output: flowMapSchema,
  },
});

export type RpcContract = typeof rpcContract;

/** True only when a task is waiting for the user's own review decision. */
export function awaitsUserReview(t: { status: string; reviewMode: string }): boolean {
  return t.status === "review" && t.reviewMode === "human" && (t as { attention?: string | null }).attention !== CRITIC_SIGNOFF;
}

/** What a task in Review is waiting for, in words. */
export function reviewLabel(t: { reviewMode: string; reviewerThreadId: string | null; attention: string | null }): string {
  if (t.attention === CRITIC_SIGNOFF) return "Critic signing off";
  if (t.reviewMode === "human") return "Waiting for your review";
  if (t.reviewerThreadId) return "Critic reviewing";
  if (t.attention === "Waiting for a reviewer slot") return "Queued for a critic review";
  return "Starting a critic review";
}

/** Realtime channel: payload `{ area }` tells open pages what to refetch. */
export const CHANGED = "changed";
/** Realtime channel for toasts: `{ title, body, taskId }`. */
export const NOTICE = "notice";
