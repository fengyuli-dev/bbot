// Frontend-safe Zod schema for the live Team Flow visualization and efficiency metrics.
// Kept free of server/SQLite imports so src/contract.ts and src/ui/flow-view.tsx can import it directly.
import { z } from "zod";

export const FLOW_WINDOWS = [24, 168, 720] as const;
export type FlowWindowHours = (typeof FLOW_WINDOWS)[number];

export const FLOW_ROLES = [
  "user",
  "chief",
  "leads",
  "desks",
  "workers",
  "critic",
  "automations",
  "board",
] as const;
export type FlowRole = (typeof FLOW_ROLES)[number];

export const FLOW_EVENT_KINDS = [
  "ask",
  "reply",
  "report",
  "relay",
  "review",
  "approval",
  "notice",
  "watch",
  "brief",
  "automation",
  "concern",
  "create",
] as const;
export type FlowEventKind = (typeof FLOW_EVENT_KINDS)[number];

export const FLOW_CATEGORIES = ["direct", "relay", "auto_churn", "oversight"] as const;
export type FlowCategory = (typeof FLOW_CATEGORIES)[number];

export const flowExampleSchema = z.object({
  at: z.number(),
  kind: z.enum(FLOW_EVENT_KINDS),
  category: z.enum(FLOW_CATEGORIES),
  isRelay: z.boolean(),
  isAutoChurn: z.boolean(),
  actorLabel: z.string(),
  targetLabel: z.string(),
  text: z.string(),
  taskId: z.string().nullable(),
  taskTitle: z.string().nullable(),
});
export type FlowExample = z.infer<typeof flowExampleSchema>;

export const flowEdgeSchema = z.object({
  id: z.string(),
  from: z.enum(FLOW_ROLES),
  to: z.enum(FLOW_ROLES),
  total: z.number(),
  directCount: z.number(),
  relayCount: z.number(),
  autoChurnCount: z.number(),
  oversightCount: z.number(),
  dominantCategory: z.enum(FLOW_CATEGORIES),
  kinds: z.record(z.string(), z.number()),
  examples: z.array(flowExampleSchema),
});
export type FlowEdge = z.infer<typeof flowEdgeSchema>;

export const flowRelayChainSchema = z.object({
  path: z.array(z.enum(FLOW_ROLES)),
  label: z.string(),
  count: z.number(),
});
export type FlowRelayChain = z.infer<typeof flowRelayChainSchema>;

export const flowHierarchyJobSchema = z.object({
  id: z.string(),
  title: z.string(),
  goalTitle: z.string(),
  status: z.enum(["running", "review", "needs_you"]),
  waitingOn: z.string().nullable(),
  harnessLabel: z.string(),
  threadId: z.string().nullable(),
});
export type FlowHierarchyJob = z.infer<typeof flowHierarchyJobSchema>;

export const flowHierarchyGoalSchema = z.object({
  id: z.number(),
  title: z.string(),
  leadThreadId: z.string().nullable(),
  harnessLabel: z.string(),
  status: z.enum(["running", "waiting", "needs_you", "idle"]),
  runningCount: z.number(),
  reviewCount: z.number(),
  waitingCount: z.number(),
  holdReason: z.string().nullable(),
});
export type FlowHierarchyGoal = z.infer<typeof flowHierarchyGoalSchema>;

export const flowHierarchyDeskSchema = z.object({
  handle: z.string(),
  name: z.string(),
  deskThreadId: z.string().nullable(),
  harnessLabel: z.string(),
  runningJobs: z.array(flowHierarchyJobSchema),
});
export type FlowHierarchyDesk = z.infer<typeof flowHierarchyDeskSchema>;

export const flowHierarchySchema = z.object({
  chief: z.object({
    threadId: z.string().nullable(),
    harnessLabel: z.string(),
    runningDirectJobs: z.number(),
    inboxCount: z.number(),
  }),
  goals: z.array(flowHierarchyGoalSchema),
  desks: z.array(flowHierarchyDeskSchema),
  automations: z.object({
    activeCount: z.number(),
    eventsInWindow: z.number(),
  }),
});
export type FlowHierarchy = z.infer<typeof flowHierarchySchema>;

export const flowEfficiencySchema = z.object({
  finishedJobs: z.number(),
  prevFinishedJobs: z.number(),
  agentMessages: z.number(),
  prevAgentMessages: z.number(),
  messagesPerFinishedJob: z.number().nullable(),
  prevMessagesPerFinishedJob: z.number().nullable(),
  relayMessages: z.number(),
  prevRelayMessages: z.number(),
  relaySharePct: z.number(),
  prevRelaySharePct: z.number().nullable(),
  avgHopsUserToWorker: z.number().nullable(),
  prevAvgHopsUserToWorker: z.number().nullable(),
  medianHopsUserToWorker: z.number().nullable(),
  hopBreakdown: z.object({
    oneHop: z.number(),
    twoHops: z.number(),
    threePlusHops: z.number(),
  }),
  autoChurnEvents: z.number(),
  prevAutoChurnEvents: z.number(),
  autoChurnSharePct: z.number(),
  prevAutoChurnSharePct: z.number().nullable(),
  autoChurnPerFinishedJob: z.number().nullable(),
  prevAutoChurnPerFinishedJob: z.number().nullable(),
  hiddenTeamTurns: z.number(),
  hiddenTeamThreads: z.number(),
});
export type FlowEfficiency = z.infer<typeof flowEfficiencySchema>;

export const flowCurrentWaitSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  goalTitle: z.string(),
  owner: z.string(),
  waitKind: z.enum(["watcher", "team", "user", "review", "dependency", "queue"]),
  waitingOn: z.string(),
  since: z.number(),
  durationMs: z.number(),
});
export type FlowCurrentWait = z.infer<typeof flowCurrentWaitSchema>;

export const flowCoordinationSchema = z.object({
  jobLifecycle: z.object({
    createdInWindow: z.number(),
    startedInWindow: z.number(),
    reviewedInWindow: z.number(),
    finishedInWindow: z.number(),
    nowPlanned: z.number(),
    nowRunning: z.number(),
    nowInReview: z.number(),
    nowNeedsYou: z.number(),
    reviewApprovals: z.number(),
    reviewChangesRequested: z.number(),
    medianStartWaitMs: z.number().nullable(),
    medianRunMs: z.number().nullable(),
  }),
  approvalFlow: z.object({
    requestedInWindow: z.number(),
    pendingNow: z.number(),
    grantedInWindow: z.number(),
    deniedInWindow: z.number(),
    withdrawnInWindow: z.number(),
    medianDecisionMs: z.number().nullable(),
    pendingItems: z.array(
      z.object({
        requesterLabel: z.string(),
        action: z.string(),
        taskId: z.string().nullable(),
        taskTitle: z.string().nullable(),
        createdAt: z.number(),
      }),
    ),
  }),
  currentWaits: z.array(flowCurrentWaitSchema),
  topRelayChains: z.array(flowRelayChainSchema),
});
export type FlowCoordination = z.infer<typeof flowCoordinationSchema>;

// ---------------------------------------------------------------- design vs actual (src/design.ts)

/** ok: as designed · warn: drifting · bad: breaks the design · info: measured, no target. */
export const DESIGN_STATUSES = ["ok", "warn", "bad", "info"] as const;
export type DesignStatus = (typeof DESIGN_STATUSES)[number];

/** Where a finished job's time went, in the order a job moves through them. */
export const JOB_STAGES = ["queued", "working", "watch", "you", "review", "team", "blocked", "stopped"] as const;
export type JobStage = (typeof JOB_STAGES)[number];

export const designExampleSchema = z.object({
  label: z.string(),
  detail: z.string(),
  taskId: z.string().nullable(),
  /** Set when the example has no job: the thread where it happened. */
  threadId: z.string().nullable(),
});
export type DesignExample = z.infer<typeof designExampleSchema>;

export const designCheckSchema = z.object({
  id: z.string(),
  rule: z.string(),
  expected: z.string(),
  actual: z.string(),
  prevActual: z.string().nullable(),
  trend: z.enum(["better", "worse", "same"]).nullable(),
  status: z.enum(DESIGN_STATUSES),
  example: designExampleSchema.nullable(),
});
export type DesignCheck = z.infer<typeof designCheckSchema>;

export const designRouteSchema = z.object({
  from: z.enum(FLOW_ROLES),
  to: z.enum(FLOW_ROLES),
  designed: z.boolean(),
  total: z.number(),
  forwarded: z.number(),
  status: z.enum(DESIGN_STATUSES),
  example: designExampleSchema.nullable(),
});
export type DesignRoute = z.infer<typeof designRouteSchema>;

export const designStageSchema = z.object({
  key: z.enum(JOB_STAGES),
  totalMs: z.number(),
  sharePct: z.number(),
  prevSharePct: z.number().nullable(),
  jobs: z.number(),
  medianMs: z.number().nullable(),
  status: z.enum(DESIGN_STATUSES),
  example: designExampleSchema.nullable(),
});
export type DesignStage = z.infer<typeof designStageSchema>;

export const designMemberTimeSchema = z.object({
  member: z.string(),
  jobs: z.number(),
  avgMs: z.record(z.string(), z.number()),
  avgTotalMs: z.number(),
});
export type DesignMemberTime = z.infer<typeof designMemberTimeSchema>;

export const designSchema = z.object({
  summary: z.object({
    timeSink: z.string(),
    deviation: z.string(),
    better: z.array(z.object({ rule: z.string(), actual: z.string(), before: z.string().nullable() })),
    worse: z.array(z.object({ rule: z.string(), actual: z.string(), before: z.string().nullable() })),
  }),
  checks: z.array(designCheckSchema),
  handoffs: z.object({
    takeaway: z.string(),
    requests: z.object({ chief: z.number(), leads: z.number() }),
    goalsOpened: z.number(),
    jobsCreated: z.array(z.object({ who: z.string(), count: z.number() })),
    finished: z.number(),
    resultsTo: z.array(z.object({ who: z.string(), count: z.number() })),
    reviewed: z.number(),
    writer: z.object({ jobsSent: z.number(), noticesAfterReview: z.number(), otherSenders: z.number() }),
    updatesToYou: z.object({ chief: z.number(), leads: z.number() }),
  }),
  routes: z.object({ takeaway: z.string(), items: z.array(designRouteSchema) }),
  time: z.object({
    takeaway: z.string(),
    finishedJobs: z.number(),
    medianJobMs: z.number().nullable(),
    stages: z.array(designStageSchema),
    members: z.array(designMemberTimeSchema),
  }),
  reviews: z.object({
    takeaway: z.string(),
    reviewedJobs: z.number(),
    firstPassPct: z.number().nullable(),
    prevFirstPassPct: z.number().nullable(),
    rounds: z.object({ passed: z.number(), sentBackOnce: z.number(), two: z.number(), three: z.number(), more: z.number() }),
    sentBack: z.number(),
    members: z.array(
      z.object({ member: z.string(), jobs: z.number(), firstPassPct: z.number(), avgRounds: z.number(), sentBack: z.number(), example: designExampleSchema.nullable() }),
    ),
    stepUps: z.array(z.object({ reason: z.string(), count: z.number() })),
    worst: designExampleSchema.nullable(),
  }),
  stops: z.object({
    takeaway: z.string(),
    runs: z.number(),
    reviews: z.number(),
    stops: z.number(),
    failures: z.number(),
    prevStops: z.number(),
    prevRuns: z.number(),
    harnesses: z.array(
      z.object({
        label: z.string(),
        tiers: z.array(z.string()),
        runs: z.number(),
        reviews: z.number(),
        stops: z.number(),
        failures: z.number(),
        per10: z.number().nullable(),
        status: z.enum(DESIGN_STATUSES),
        example: designExampleSchema.nullable(),
      }),
    ),
    tiers: z.array(z.object({ tier: z.string(), who: z.string(), harnesses: z.array(z.string()) })),
  }),
  decisions: z.object({
    takeaway: z.string(),
    pauses: z.number(),
    pausesReturned: z.number(),
    pausesForwarded: z.number(),
    medianCheckMs: z.number().nullable(),
    questionsToYou: z.number(),
    answered: z.number(),
    closedUnanswered: z.number(),
    closedByPost: z.number(),
    open: z.number(),
    medianAnswerMs: z.number().nullable(),
    approvalsRequested: z.number(),
    approvalsSettledByTeam: z.number(),
    approvalsWithdrawn: z.number(),
    approvalsPending: z.number(),
    longest: designExampleSchema.nullable(),
  }),
});
export type Design = z.infer<typeof designSchema>;

export const flowMapSchema = z.object({
  now: z.number(),
  windowHours: z.number(),
  windowStart: z.number(),
  prevWindowStart: z.number(),
  hierarchy: flowHierarchySchema,
  efficiency: flowEfficiencySchema,
  edges: z.array(flowEdgeSchema),
  coordination: flowCoordinationSchema,
  design: designSchema,
});
export type FlowMap = z.infer<typeof flowMapSchema>;
