// Single source of truth for team hierarchy, directed message flows, relay-hop detection,
// automatic notice churn, and coordination efficiency metrics from the board and BB prompt history.
// Reusable both inside the plugin RPC handler (server.ts) and from standalone analysis scripts.
import type { Database } from "better-sqlite3";
import type { FlowHistory } from "./flow-history";
import type {
  FlowCategory,
  FlowCoordination,
  FlowEdge,
  FlowEfficiency,
  FlowEventKind,
  FlowExample,
  FlowHierarchy,
  FlowMap,
  FlowRelayChain,
  FlowRole,
  FlowWindowHours,
} from "./flow-schema";
import { buildDesign } from "./design";
import { modelLabel, providerLabel } from "./ui/model-label";
import { plainWithGoals, withoutGpuHours, withoutIds } from "./ui/plain";

export const FLOW_ROLE_LABEL: Record<FlowRole, string> = {
  user: "You",
  chief: "Chief",
  leads: "Goal leads",
  desks: "Member desks",
  workers: "Job workers",
  critic: "@critic",
  automations: "Automations",
  board: "Board & Watchers",
};

/** Max gap between incoming A->B and outgoing B->C to count as a temporal relay hop. */
export const RELAY_WINDOW_MS = 10 * 60_000;
const EXAMPLES_PER_EDGE = 12;

export interface FlowEvent {
  at: number;
  from: FlowRole;
  to: FlowRole;
  fromEntity: string;
  promptThreadId?: string;
  toEntity: string;
  kind: FlowEventKind;
  category: FlowCategory;
  isRelay: boolean;
  isAutoChurn: boolean;
  actorLabel: string;
  targetLabel: string;
  rawText: string;
  text: string;
  taskId: string | null;
  taskTitle: string | null;
  sourceTable: "feed" | "task_activity" | "approvals" | "prompt_history_entries";
  relayVia?: FlowRole;
  relayOrigin?: FlowRole;
}

export interface FlowBuildOptions {
  titles?: ReadonlyMap<string, string>;
  windowHours?: FlowWindowHours | number;
  now?: number;
  providers?: readonly { id: string; name: string }[];
  activeAutomations?: number;
  /**
   * The user's typed messages, read beforehand through BB's API by `loadFlowHistory`
   * (never from bb.db; see flow-history.ts). Omitted: the map shows no user chats.
   */
  history?: FlowHistory | null;
}

interface GoalRow {
  id: number;
  title: string | null;
  lead_title: string | null;
  text: string;
  status: string;
  plan_task_id: string | null;
  office_thread_id: string | null;
  created_at: number;
}

interface TaskRow {
  id: string;
  kind: string;
  title: string;
  status: string;
  assignee: string | null;
  goal_id: number | null;
  parent_id: string | null;
  requester: string | null;
  thread_id: string | null;
  waiting_for: string | null;
  created_at: number;
  finished_at: number | null;
}

interface HarnessRow {
  name: string;
  provider_id: string;
  model: string | null;
  reasoning_level: string | null;
}

interface FeedRow {
  id: number;
  at: number;
  actor: string;
  kind: string;
  text: string;
  task_id: string | null;
  handle: string | null;
}

interface ActivityRow {
  id: number;
  task_id: string;
  at: number;
  actor: string;
  kind: string;
  text: string;
}

interface ApprovalRow {
  id: number;
  requester: string;
  task_id: string | null;
  action: string;
  status: string;
  decided_by: string | null;
  created_at: number;
  decided_at: number | null;
}

// ---------------------------------------------------------------- pure classifiers (reusable by @research)

const RELAY_TEXT_PATTERNS: readonly RegExp[] = [
  /\bverbatim\b/i,
  /\bfrom the user\b/i,
  /\bkick-off from the chief\b/i,
  /\bgoal reopened for the user\b/i,
  /\bcriteria update requested by the chief\b/i,
  /\b(?:palette|location) change\b/i,
  /\blead note\s*\(from\b/i,
  /\bchief additions\s*\(from\b/i,
  /\bo-\d+\s+lead:/i,
  /\b(?:forwarded|passing along|re-sending|relaying|fyi\/shared)\b/i,
];

const DIRECT_DECISION_OR_REVIEW_RE =
  /^\s*(?:(?:granted|approved|denied|declined|accepted|rejected|dismissed|confirmed|lgtm|proceed|go ahead|chief decision)\b|(?:lead|chief)\s*:\s*(?:design accepted|approved|granted|go ahead|yes\b|no\b|ok\b|looks good|please review|please check|handover)\b|(?:please review|can you review|could you review|review request|chief handover|handover|the plugin install slot is free|install slot is free)\b)/i;

const STOP_WORDS = new Set([
  "this", "that", "with", "from", "have", "will", "your", "they", "them", "their", "what", "when", "where",
  "which", "about", "there", "been", "were", "into", "more", "some", "only", "also", "just", "than", "then",
  "over", "such", "make", "done", "task", "goal", "lead", "chief", "user", "team", "work", "jobs", "message",
  "reply", "note", "update", "status", "please", "need", "needs", "check", "still", "should", "would", "could",
  "before", "after", "under", "right", "first", "here", "next", "same", "once", "keep", "back", "file", "files",
  "main", "push", "pushed", "commit", "review", "thread", "agent", "agents", "test", "tests", "running", "ready",
]);

function contentTokens(text: string): Set<string> {
  const out = new Set<string>();
  const words = text.toLowerCase().replace(/[^a-z0-9_]+/g, " ").split(" ");
  for (const w of words) {
    if (w.length >= 4 && !STOP_WORDS.has(w) && !/^\d+$/.test(w)) out.add(w);
  }
  return out;
}

function overlapSets(ta: ReadonlySet<string>, tb: ReadonlySet<string>): { shared: number; containment: number } {
  if (!ta.size || !tb.size) return { shared: 0, containment: 0 };
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  let shared = 0;
  for (const w of small) if (big.has(w)) shared++;
  return { shared, containment: shared / small.size };
}

/** True when text is a direct decision, grant, handover, or review request rather than pure forwarding. */
export function isDirectDecisionOrReview(text: string): boolean {
  return DIRECT_DECISION_OR_REVIEW_RE.test(text);
}

/** True when text carries explicit pure-forwarding markers from an intermediary role. */
export function hasExplicitRelayText(text: string): boolean {
  if (isDirectDecisionOrReview(text)) return false;
  return RELAY_TEXT_PATTERNS.some((re) => re.test(text));
}

/** Classify any `task_activity.kind = 'review'` row cleanly without miscounting Review-after-Done approvals or system errors. */
export function classifyReviewVerdict(actor: string, text: string): "approved" | "changes" | "system" {
  if (parseActorRole(actor) === "board") return "system";
  const trimmed = text.trim();
  if (/^(?:approved|review after done approved)\b/i.test(trimmed)) return "approved";
  if (/^(?:changes requested|review after done found problems)\b/i.test(trimmed)) return "changes";
  return "system";
}

function normalizeAskKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 64);
}

/** Classify any DB actor string into one of the canonical team roles. */
export function parseActorRole(actor: string): FlowRole {
  const head = actor.trim().split(":")[0]?.trim().toLowerCase() ?? "";
  if (!head || head === "system" || head === "dispatcher" || head === "watcher" || head === "skills") return "board";
  if (head === "user") return "user";
  if (head === "automation" || head.startsWith("automation")) return "automations";
  if (head === "chief") return "chief";
  if (head === "@critic" || head === "critic" || head === "reviewer" || head.startsWith("reviewer ")) return "critic";
  if (head === "coordinator" || head.startsWith("coordinator ") || /^o-\d+$/.test(head) || head.startsWith("goal:")) return "leads";
  if (head === "worker" || head.startsWith("worker ") || head.startsWith("task:")) return "workers";
  if (head.startsWith("@")) return "desks";
  return "workers";
}

/** Resolve a specific entity identifier (chief, goal:<id>, @<handle>, task:<id>) for entity-scoped relay tracking. */
function resolveActorEntity(
  actor: string,
  role: FlowRole,
  taskId: string | null,
  tasksById: ReadonlyMap<string, TaskRow>,
  threadToGoalId: ReadonlyMap<string, number>,
): string {
  if (role === "chief") return "chief";
  if (role === "user") return "user";
  if (role === "critic") return "@critic";
  if (role === "automations") return "automations";
  if (role === "board") return "board";
  const parts = actor.trim().split(":");
  const head = (parts[0] ?? "").trim().toLowerCase();
  const threadPart = (parts[1] ?? "").trim();
  if (role === "desks") {
    const handle = head.startsWith("@") ? head : `@${head}`;
    return handle || "desks";
  }
  if (role === "leads") {
    const gm = actor.match(/\b[Oo]-(\d+)\b/) ?? actor.match(/\bgoal:(\d+)\b/i);
    if (gm) return `goal:${Number(gm[1])}`;
    if (threadPart) {
      const gid = threadToGoalId.get(threadPart);
      if (gid != null) return `goal:${gid}`;
    }
    const t = taskId ? tasksById.get(taskId) : undefined;
    if (t?.goal_id != null) return `goal:${t.goal_id}`;
    return "leads";
  }
  if (taskId) return `task:${taskId}`;
  const wm = head.match(/^worker of (.+)$/i);
  if (wm && wm[1]) return `task:${wm[1]}`;
  return "workers";
}

/** Parse the recipient role and specific entity of an `ask` line (handles both current `lead` and historical `office` phrasing). */
export function parseAskTarget(
  text: string,
  handle: string | null,
  goalsById: ReadonlyMap<number, GoalRow>,
): { role: FlowRole; entity: string; label: string; body: string } {
  const m = text.match(/^→\s*([^:\n]+?):\s*([\s\S]*)$/);
  if (m) {
    const rawTarget = (m[1] ?? "").trim();
    const body = (m[2] ?? "").trim();
    const lower = rawTarget.toLowerCase();
    if (lower.includes("chief")) return { role: "chief", entity: "chief", label: "Chief", body };
    const goalMatch = rawTarget.match(/\b[Oo]-(\d+)\b/);
    if (goalMatch) {
      const gid = Number(goalMatch[1]);
      const g = goalsById.get(gid);
      const gName = g ? cleanGoalName(g) : "Goal";
      return { role: "leads", entity: `goal:${gid}`, label: `${gName} lead`, body };
    }
    if (lower === "@critic" || lower === "critic") return { role: "critic", entity: "@critic", label: "@critic", body };
    if (lower.startsWith("@")) return { role: "desks", entity: lower.split(/\s+/)[0] ?? lower, label: rawTarget, body };
  }
  if (handle) {
    const h = handle.toLowerCase().replace(/^@/, "");
    if (h === "critic") return { role: "critic", entity: "@critic", label: "@critic", body: text };
    if (/^o-\d+$/.test(h)) {
      const gid = Number(h.slice(2));
      const g = goalsById.get(gid);
      return { role: "leads", entity: `goal:${gid}`, label: g ? `${cleanGoalName(g)} lead` : "Goal lead", body: text };
    }
    return { role: "desks", entity: `@${h}`, label: `@${h}`, body: text };
  }
  return { role: "chief", entity: "chief", label: "Chief", body: text };
}

function cleanGoalName(g: Pick<GoalRow, "title" | "lead_title" | "text">): string {
  const raw = g.title ?? g.lead_title ?? g.text;
  const cleaned = withoutIds(raw);
  return cleaned.length > 42 ? `${cleaned.slice(0, 41).trimEnd()}…` : cleaned || "Goal";
}

function sanitizeText(
  text: string,
  goals: readonly { id: number; title?: string | null; leadTitle?: string | null; text?: string }[],
  maxLen = 180,
): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const plain = withoutGpuHours(plainWithGoals(oneLine, goals))
    .replace(/^→\s*[^:]+:\s*/, "")
    .replace(/\bworker of ([a-z0-9][a-z0-9.-]*)\b/gi, "a job")
    .replace(/\bcoordinator of (?:the goal|[a-z0-9.-]+)\b/gi, "a goal lead")
    .replace(/\[(?:eta-at|eta-range|wait-until)\s[^\]]*given\s+\d+\]/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!plain) return "Status update";
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1).trimEnd()}…` : plain;
}

function plainActorLabel(
  actor: string,
  role: FlowRole,
  tasksById: ReadonlyMap<string, TaskRow>,
  goalsById: ReadonlyMap<number, GoalRow>,
): string {
  const head = actor.trim().split(":")[0]?.trim() ?? "";
  if (role === "user") return "You";
  if (role === "chief") return "Chief";
  if (role === "automations") return "Automation";
  if (role === "board") return head === "watcher" ? "Watcher" : "Board";
  if (role === "critic") return "@critic";
  if (role === "leads") {
    const gm = head.match(/\b[Oo]-(\d+)\b/);
    if (gm) {
      const g = goalsById.get(Number(gm[1]));
      if (g) return `${cleanGoalName(g)} lead`;
    }
    return "Goal lead";
  }
  if (role === "desks") return head.startsWith("@") ? head : "Member desk";
  const wm = head.match(/^worker of (.+)$/i);
  if (wm) {
    const t = tasksById.get(wm[1] ?? "");
    if (t) return withoutIds(t.title);
  }
  return "Job worker";
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function formatHarness(
  harnessName: string | null | undefined,
  harnessesByName: ReadonlyMap<string, HarnessRow>,
  providers: readonly { id: string; name: string }[],
): string {
  if (!harnessName) return "Default model";
  const h = harnessesByName.get(harnessName);
  if (!h) return harnessName.replace(/[-_]+/g, " ");
  const prov = providerLabel(h.provider_id, h.model, providers);
  const mod = modelLabel(h.model);
  return `${prov} · ${mod}`;
}

// ---------------------------------------------------------------- window event extractor (reusable by @research)

export interface WindowMetrics {
  events: FlowEvent[];
  finishedJobs: number;
  agentMessages: number;
  relayMessages: number;
  autoChurnEvents: number;
  avgHopsUserToWorker: number | null;
  medianHopsUserToWorker: number | null;
  hopBreakdown: { oneHop: number; twoHops: number; threePlusHops: number };
  relayChains: FlowRelayChain[];
}

// Older script posts used the CLI's "user" actor. Check the body after the
// recipient, so a normal user ask or a quoted tag later in a message stays intact.
function askSender(role: FlowRole, body: string): FlowRole {
  if (role !== "user") return role;
  const script = /^(?:\[[\w.-]+\]\s|\(sent by a bb automation script\b|automation '[^']+' (?:could not start|failed)\b)/i;
  // One-shot reminders also used the old CLI actor. Their body starts
  // with the scheduled local time followed by the delivery instruction.
  const timedReminder = /^\d{1,2}(?::\d{2})? [AP]M PT: (?:send|deliver|remind)\b/i;
  return script.test(body) || timedReminder.test(body) ? "automations" : role;
}

// BB stores typed messages separately from the board. Read only the team's
// known threads, excluding project-scoped startup prompts and agent deliveries.
function userMessages(
  db: Database, since: number, until: number,
  threadToGoalId: ReadonlyMap<string, number>, goalsById: ReadonlyMap<number, GoalRow>,
  history: FlowHistory | null | undefined,
): FlowEvent[] {
  // Standalone board snapshots and the SDK's fake host have no BB history.
  if (!history) return [];
  const targets = new Map<string, { role: FlowRole; entity: string; label: string }>();
  for (const [thread, id] of threadToGoalId) {
    const goal = goalsById.get(id);
    if (goal) targets.set(thread, { role: "leads", entity: `goal:${id}`, label: `${cleanGoalName(goal)} lead` });
  }
  const desks = db.prepare("SELECT handle, desk_thread_id FROM specialists WHERE desk_thread_id IS NOT NULL")
    .all() as { handle: string; desk_thread_id: string }[];
  for (const desk of desks) {
    const label = `@${desk.handle}`;
    targets.set(desk.desk_thread_id, { role: desk.handle === "critic" ? "critic" : "desks", entity: label, label });
  }
  const chief = db.prepare("SELECT value FROM strings WHERE key = 'chiefThreadId'").get() as { value: string } | undefined;
  if (chief?.value) targets.set(chief.value, { role: "chief", entity: "chief", label: "Chief" });

  const messages: FlowEvent[] = [];
  {
    // Before the board kept a lead task, it recorded the last prompt seen
    // for each front thread. Only recover archived roles inside this project.
    if (chief?.value) {
      const seen = db.prepare("SELECT key FROM strings WHERE key GLOB 'criticSeenPromptAt:thr_*'").all() as { key: string }[];
      const formerFronts = new Set(seen.map(r => r.key.split(":")[1]));
      for (const row of history.archives) {
        if (row.archived_at < since) continue;
        const thread = String(row.id);
        if (targets.has(thread) || !row.title) continue;
        const title = String(row.title);
        if (/^chief(?: of staff)?$/i.test(title)) {
          targets.set(thread, { role: "chief", entity: "chief", label: "Chief" });
        } else if (formerFronts.has(thread)) {
          targets.set(thread, { role: "leads", entity: thread, label: `${withoutIds(title)} lead` });
        } else if (desks.some(d => title === `@${d.handle}`)) {
          targets.set(thread, { role: title === "@critic" ? "critic" : "desks", entity: title, label: title });
        }
      }
    }
    const byThread = new Map<string, FlowHistory["prompts"]>();
    for (const row of history.prompts) {
      if (row.created_at < since || row.created_at >= until) continue;
      const list = byThread.get(row.thread_id);
      if (list) list.push(row);
      else byThread.set(row.thread_id, [row]);
    }
    for (const [thread, to] of targets) {
      for (const row of byThread.get(thread) ?? []) {
        const parts = JSON.parse(String(row.input)) as { type: string; text?: string }[];
        const body = parts.filter(p => p.type === "text").map(p => p.text).join("\n").trim();
        // Early BB versions persisted inbox deliveries as thread prompts too.
        if (/^\[(?:bb message from thread:|(?:desk|chief|board) inbox\]|team update from |critic feed\]|watch |approval |concern )/i.test(body)) continue;
        const automated = /^\[bb automation\b|^\(sent by [^)]*script, not the user\.\)/i.test(body);
        const from = automated ? "automations" : "user";
        messages.push({
          at: Number(row.created_at), from, fromEntity: from, actorLabel: automated ? "Automation" : "You",
          to: to.role, toEntity: to.entity, targetLabel: to.label, promptThreadId: thread,
          kind: automated ? "automation" : "ask", category: "direct", isRelay: false, isAutoChurn: false,
          // Public key prefixes (API catalog, GitLab, GitHub, Slack, Anthropic, OpenAI-style) and common secret assignments.
          rawText: body.replace(/^\[bb automation[^\]]*\]\s*/i, "") || "Sent an attachment",
          text: /\b(?:nvapi-|glpat-|ghp_|github_pat_|xox[abp]-|sk-ant-|sk-[a-z0-9]{12}|bearer\s+\S+|(?:password|api[_-]?key|token)\s*[:=])/i.test(body)
            ? "Message hidden because it may contain a credential" : "",
          taskId: null, taskTitle: null,
          sourceTable: "prompt_history_entries",
        });
      }
    }
  }
  return messages;
}

/**
 * Extract and classify every communication event and efficiency metric in `[since, until)`.
 * Exported so standalone analysis scripts can import the exact same definitions.
 */
export function extractWindowFlow(
  db: Database,
  since: number,
  until: number,
  context: {
    goals: readonly GoalRow[];
    goalsById: ReadonlyMap<number, GoalRow>;
    tasks: readonly TaskRow[];
    tasksById: ReadonlyMap<string, TaskRow>;
    /** Prompt rows from `loadFlowHistory`; omitted means no user chats. */
    history?: FlowHistory | null;
  },
): WindowMetrics {
  const { goals, goalsById, tasks, tasksById } = context;
  const goalRefs = goals.map((g) => ({ id: g.id, title: g.title, leadTitle: g.lead_title, text: g.text }));

  const feedRows = db
    .prepare("SELECT id, at, actor, kind, text, task_id, handle FROM feed WHERE at >= ? AND at < ? ORDER BY at ASC, id ASC")
    .all(since, until) as FeedRow[];

  const actRows = db
    .prepare("SELECT id, task_id, at, actor, kind, text FROM task_activity WHERE at >= ? AND at < ? ORDER BY at ASC, id ASC")
    .all(since, until) as ActivityRow[];

  const appRows = db
    .prepare("SELECT id, requester, task_id, action, status, decided_by, created_at, decided_at FROM approvals WHERE (created_at >= ? AND created_at < ?) OR (decided_at >= ? AND decided_at < ?) ORDER BY created_at ASC")
    .all(since, until, since, until) as ApprovalRow[];

  // Map lead thread IDs back to goal IDs so `coordinator:thr_...` resolves to `goal:<id>`.
  const threadToGoalId = new Map<string, number>();
  // A goal can have several lead threads over time. Only use activity on
  // the goal itself, since leads can also post on another goal's jobs.
  const formerLeads = db.prepare(`SELECT DISTINCT a.actor, t.goal_id FROM task_activity a
    JOIN tasks t ON t.id = a.task_id WHERE t.kind = 'goal' AND a.actor GLOB 'coordinator:thr_*'`)
    .all() as { actor: string; goal_id: number }[];
  for (const { actor, goal_id } of formerLeads) threadToGoalId.set(actor.slice("coordinator:".length), goal_id);
  for (const g of goals) {
    if (g.office_thread_id) threadToGoalId.set(g.office_thread_id, g.id);
    if (g.plan_task_id) {
      const ptRow = tasksById.get(g.plan_task_id);
      if (ptRow?.thread_id) threadToGoalId.set(ptRow.thread_id, g.id);
    }
  }

  const events = userMessages(db, since, until, threadToGoalId, goalsById, context.history);
  type EventInput = Omit<FlowEvent, "sourceTable" | "promptThreadId" | "relayVia" | "relayOrigin" | "isRelay" | "isAutoChurn" | "text"> &
    Partial<Pick<FlowEvent, "isRelay" | "isAutoChurn" | "text">>;
  const emit = (sourceTable: FlowEvent["sourceTable"], event: EventInput) => {
    events.push({
      at: event.at,
      from: event.from,
      to: event.to,
      fromEntity: event.fromEntity,
      toEntity: event.toEntity,
      kind: event.kind,
      category: event.category,
      isRelay: event.isRelay ?? false,
      isAutoChurn: event.isAutoChurn ?? false,
      actorLabel: event.actorLabel,
      targetLabel: event.targetLabel,
      rawText: event.rawText,
      text: event.text ?? "",
      taskId: event.taskId,
      taskTitle: event.taskTitle,
      sourceTable,
    });
  };

  const taskGoalRole = (taskId: string | null): { role: FlowRole; entity: string; label: string; title: string | null } => {
    const t = taskId ? tasksById.get(taskId) : undefined;
    if (!t) return { role: "chief", entity: "chief", label: "Chief", title: null };
    const title = withoutIds(t.title);
    if (t.goal_id != null) {
      const g = goalsById.get(t.goal_id);
      return { role: "leads", entity: `goal:${t.goal_id}`, label: g ? `${cleanGoalName(g)} lead` : "Goal lead", title };
    }
    return { role: "chief", entity: "chief", label: "Chief", title };
  };

  // Track `feed` asks by normalized body prefix so duplicate `task_activity` `kind='ask'` rows are counted once.
  const feedAskIndex = new Map<string, { at: number; from: FlowRole; to: FlowRole }[]>();
  const recordFeedAsk = (body: string, at: number, from: FlowRole, to: FlowRole) => {
    const key = normalizeAskKey(body);
    if (!key) return;
    const list = feedAskIndex.get(key);
    if (list) list.push({ at, from, to });
    else feedAskIndex.set(key, [{ at, from, to }]);
  };

  // 1. Feed rows (asks, reports, briefs, concerns, broadcasts, automated notices). Goal reopen records duplicate the typed message.
  for (const row of feedRows) {
    const actor = parseActorRole(row.actor);
    const target = row.kind === "ask" ? parseAskTarget(row.text, row.handle, goalsById) : null;
    const from = target ? askSender(actor, target.body) : actor;
    const fromEntity = resolveActorEntity(row.actor, from, row.task_id, tasksById, threadToGoalId);
    const task = row.task_id ? tasksById.get(row.task_id) : undefined;
    const taskTitle = task ? withoutIds(task.title) : null;
    const actorLabel = plainActorLabel(row.actor, from, tasksById, goalsById);

    if (target) {
      recordFeedAsk(target.body, row.at, from, target.role);
      const isAutomation = from === "automations";
      const isCritic = from === "critic" || target.role === "critic";
      const explicitRelay = (from === "chief" || from === "leads" || from === "desks") && hasExplicitRelayText(target.body);
      const kind: FlowEventKind = isAutomation ? "automation" : explicitRelay ? "relay" : "ask";
      const category: FlowCategory = explicitRelay ? "relay" : isCritic ? "oversight" : "direct";
      emit("feed", {
        at: row.at,
        from,
        to: target.role,
        fromEntity,
        toEntity: target.entity,
        kind,
        category,
        isRelay: explicitRelay,
        actorLabel,
        targetLabel: target.label,
        rawText: target.body,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "report") {
      const dest = taskGoalRole(row.task_id);
      const to = dest.role === from ? "chief" : dest.role;
      const toEntity = to === "chief" ? "chief" : dest.entity;
      emit("feed", {
        at: row.at,
        from,
        to,
        fromEntity,
        toEntity,
        kind: "report",
        category: "direct",
        actorLabel,
        targetLabel: to === "chief" ? "Chief" : dest.label,
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "brief") {
      const actualFrom: FlowRole = from === "board" ? "chief" : from;
      emit("feed", {
        at: row.at,
        from: actualFrom,
        to: "user",
        fromEntity: from === "board" ? "chief" : fromEntity,
        toEntity: "user",
        kind: "brief",
        category: "direct",
        actorLabel: from === "board" ? "Chief" : actorLabel,
        targetLabel: "You",
        rawText: row.text,
        text: "Delivered update to you",
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "concern") {
      let to: FlowRole = "chief";
      let toEntity = "chief";
      let targetLabel = "Chief";
      const aboutMatch = row.text.match(/\bon\s+([^\s:(]+)/i);
      const about = (aboutMatch?.[1] ?? "").toLowerCase();
      if (about === "chief") {
        to = "chief";
        toEntity = "chief";
        targetLabel = "Chief";
      } else if (/^o-\d+$/.test(about)) {
        const gid = Number(about.slice(2));
        to = "leads";
        toEntity = `goal:${gid}`;
        const g = goalsById.get(gid);
        targetLabel = g ? `${cleanGoalName(g)} lead` : "Goal lead";
      } else if (about.startsWith("@")) {
        to = "desks";
        toEntity = about;
        targetLabel = about;
      } else if (row.task_id) {
        to = "workers";
        toEntity = `task:${row.task_id}`;
        targetLabel = taskTitle ?? "Job worker";
      }
      emit("feed", {
        at: row.at,
        from: "critic",
        to,
        fromEntity: "@critic",
        toEntity,
        kind: "concern",
        category: "oversight",
        actorLabel: "@critic",
        targetLabel,
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "broadcast") {
      const isAuto = from === "board";
      emit("feed", {
        at: row.at,
        from,
        to: "desks",
        fromEntity,
        toEntity: "desks",
        kind: isAuto ? "notice" : "ask",
        category: isAuto ? "auto_churn" : "direct",
        isAutoChurn: isAuto,
        actorLabel,
        targetLabel: "All member desks",
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (from === "automations" && (row.kind === "harness" || row.kind === "goal" || row.kind === "team")) {
      emit("feed", {
        at: row.at,
        from: "automations",
        to: "chief",
        fromEntity: "automations",
        toEntity: "chief",
        kind: "automation",
        category: "direct",
        actorLabel: "Automation",
        targetLabel: "Chief",
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (from === "board" && (row.kind === "team" || row.kind === "desk" || row.kind === "chief" || row.kind === "question")) {
      const cleanHandle = row.handle?.replace(/^@/, "").toLowerCase();
      emit("feed", {
        at: row.at,
        from: "board",
        to: cleanHandle ? "desks" : "chief",
        fromEntity: "board",
        toEntity: cleanHandle ? `@${cleanHandle}` : "chief",
        kind: "notice",
        category: "auto_churn",
        isAutoChurn: true,
        actorLabel: "Board",
        targetLabel: cleanHandle ? `@${cleanHandle}` : "Chief",
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    }
  }

  // 2. Task activity rows (replies, briefings, unique asks, reviews, done, watch/waiting/notice churn)
  for (const row of actRows) {
    const from = parseActorRole(row.actor);
    const fromEntity = resolveActorEntity(row.actor, from, row.task_id, tasksById, threadToGoalId);
    const dest = taskGoalRole(row.task_id);
    const taskTitle = dest.title;
    const actorLabel = plainActorLabel(row.actor, from, tasksById, goalsById);

    if (row.kind === "waiting" || row.kind === "watch") {
      emit("task_activity", {
        at: row.at,
        from: "board",
        to: "workers",
        fromEntity: "board",
        toEntity: `task:${row.task_id}`,
        kind: "watch",
        category: "auto_churn",
        isAutoChurn: true,
        actorLabel: row.kind === "watch" ? "Watcher" : "Board",
        targetLabel: taskTitle ?? "Job worker",
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "eta" || row.kind === "queued" || row.kind === "level" || (row.kind === "status" && from === "board")) {
      emit("task_activity", {
        at: row.at,
        from: "board",
        to: dest.role,
        fromEntity: "board",
        toEntity: dest.entity,
        kind: "notice",
        category: "auto_churn",
        isAutoChurn: true,
        actorLabel: "Board",
        targetLabel: dest.label,
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "reply") {
      const explicitRelay = (from === "chief" || from === "leads" || from === "desks") && hasExplicitRelayText(row.text);
      emit("task_activity", {
        at: row.at,
        from,
        to: "workers",
        fromEntity,
        toEntity: `task:${row.task_id}`,
        kind: explicitRelay ? "relay" : "reply",
        category: explicitRelay ? "relay" : "direct",
        isRelay: explicitRelay,
        actorLabel,
        targetLabel: taskTitle ?? "Job worker",
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "relayed") {
      // `kind = 'relayed'` records the Chief/lead's user-facing briefing on a job, not inter-agent pure relaying.
      const actualFrom: FlowRole = from === "board" ? "chief" : from;
      emit("task_activity", {
        at: row.at,
        from: actualFrom,
        to: "user",
        fromEntity: from === "board" ? "chief" : fromEntity,
        toEntity: "user",
        kind: "brief",
        category: "direct",
        actorLabel: from === "board" ? "Chief" : actorLabel,
        targetLabel: "You",
        rawText: row.text,
        text: taskTitle ? `Briefed you on ${taskTitle}` : "Briefed you on this job",
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "ask") {
      const target = parseAskTarget(row.text, null, goalsById);
      const actualFrom = from === "board" ? "workers" : askSender(from, target.body);
      const askKey = normalizeAskKey(target.body);
      const dupes = askKey ? feedAskIndex.get(askKey) : undefined;
      if (dupes && dupes.some((d) => Math.abs(d.at - row.at) <= 5000 && d.to === target.role && (d.from === actualFrom || from === "board"))) {
        continue;
      }
      const explicitRelay = (actualFrom === "chief" || actualFrom === "leads" || actualFrom === "desks") && hasExplicitRelayText(target.body);
      emit("task_activity", {
        at: row.at,
        from: actualFrom,
        to: target.role,
        fromEntity: actualFrom === "automations" ? "automations" : from === "board" ? `task:${row.task_id}` : fromEntity,
        toEntity: target.entity,
        kind: actualFrom === "automations" ? "automation" : explicitRelay ? "relay" : "ask",
        category: explicitRelay ? "relay" : target.role === "critic" ? "oversight" : "direct",
        isRelay: explicitRelay,
        actorLabel: actualFrom === "automations" ? "Automation" : taskTitle ?? actorLabel,
        targetLabel: target.label,
        rawText: target.body,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "review") {
      const verdict = classifyReviewVerdict(row.actor, row.text);
      if (verdict === "system") {
        emit("task_activity", {
          at: row.at,
          from: "board",
          to: dest.role,
          fromEntity: "board",
          toEntity: dest.entity,
          kind: "notice",
          category: "auto_churn",
          isAutoChurn: true,
          actorLabel: "Board",
          targetLabel: dest.label,
          rawText: row.text,
          taskId: row.task_id,
          taskTitle,
        });
      } else {
        const approved = verdict === "approved";
        emit("task_activity", {
          at: row.at,
          from: "critic",
          to: approved ? dest.role : "workers",
          fromEntity: "@critic",
          toEntity: approved ? dest.entity : `task:${row.task_id}`,
          kind: "review",
          category: "oversight",
          actorLabel: "@critic",
          targetLabel: approved ? dest.label : (taskTitle ?? "Job worker"),
          rawText: row.text,
          taskId: row.task_id,
          taskTitle,
        });
      }
    } else if (row.kind === "done") {
      const actualFrom: FlowRole = from === "board" ? "workers" : from;
      const to = dest.role === actualFrom ? "chief" : dest.role;
      emit("task_activity", {
        at: row.at,
        from: actualFrom,
        to,
        fromEntity: from === "board" ? `task:${row.task_id}` : fromEntity,
        toEntity: to === "chief" ? "chief" : dest.entity,
        kind: "report",
        category: "direct",
        actorLabel: taskTitle ?? actorLabel,
        targetLabel: to === "chief" ? "Chief" : dest.label,
        rawText: row.text,
        taskId: row.task_id,
        taskTitle,
      });
    } else if (row.kind === "created" && from !== "board") {
      emit("task_activity", {
        at: row.at,
        from,
        to: "workers",
        fromEntity,
        toEntity: `task:${row.task_id}`,
        kind: "create",
        category: "direct",
        actorLabel,
        targetLabel: taskTitle ?? "Job worker",
        rawText: row.text,
        text: taskTitle ? `Started ${taskTitle}` : "",
        taskId: row.task_id,
        taskTitle,
      });
    }
  }

  // 3. Approvals (worker -> lead/chief -> user -> decision)
  for (const row of appRows) {
    const reqRole = parseActorRole(row.requester);
    const reqEntity = resolveActorEntity(row.requester, reqRole, row.task_id, tasksById, threadToGoalId);
    const dest = taskGoalRole(row.task_id);
    const cleanAction = sanitizeText(row.action, goalRefs);
    if (row.created_at >= since && row.created_at < until) {
      if (reqRole !== "leads" && reqRole !== "chief") {
        emit("approvals", {
          at: row.created_at,
          from: reqRole,
          to: dest.role,
          fromEntity: reqEntity,
          toEntity: dest.entity,
          kind: "approval",
          category: "oversight",
          actorLabel: plainActorLabel(row.requester, reqRole, tasksById, goalsById),
          targetLabel: dest.label,
          rawText: row.action,
          text: `Requested approval: ${cleanAction}`,
          taskId: row.task_id,
          taskTitle: dest.title,
        });
      }
      const askFrom: FlowRole = reqRole === "chief" || reqRole === "leads" ? reqRole : dest.role;
      const askFromEntity = reqRole === "chief" || reqRole === "leads" ? reqEntity : dest.entity;
      emit("approvals", {
        at: row.created_at,
        from: askFrom,
        to: "user",
        fromEntity: askFromEntity,
        toEntity: "user",
        kind: "approval",
        category: "oversight",
        actorLabel: askFrom === "chief" ? "Chief" : dest.label,
        targetLabel: "You",
        rawText: row.action,
        text: `Asked for approval: ${cleanAction}`,
        taskId: row.task_id,
        taskTitle: dest.title,
      });
    }
    if (row.decided_at && row.decided_at >= since && row.decided_at < until && (row.status === "granted" || row.status === "denied")) {
      const deciderRole = row.decided_by ? parseActorRole(row.decided_by) : dest.role;
      const toRole: FlowRole = deciderRole === "chief" || deciderRole === "leads" ? deciderRole : dest.role;
      const toEntity =
        toRole === "chief"
          ? "chief"
          : row.decided_by && deciderRole === "leads"
            ? resolveActorEntity(row.decided_by, "leads", row.task_id, tasksById, threadToGoalId)
            : dest.entity;
      emit("approvals", {
        at: row.decided_at,
        from: "user",
        to: toRole,
        fromEntity: "user",
        toEntity,
        kind: "approval",
        category: "oversight",
        actorLabel: "You",
        targetLabel: toRole === "chief" ? "Chief" : dest.label,
        rawText: row.action,
        text: `${row.status === "granted" ? "Approved" : "Declined"}: ${cleanAction}`,
        taskId: row.task_id,
        taskTitle: dest.title,
      });
    }
  }

  // Sort chronologically for entity-scoped temporal A -> B -> C pure relay hop detection.
  events.sort((a, b) => a.at - b.at);

  const chainCounts = new Map<string, { path: FlowRole[]; count: number }>();
  const recordChain = (path: FlowRole[]) => {
    const key = path.join("->");
    const cur = chainCounts.get(key);
    if (cur) cur.count++;
    else chainCounts.set(key, { path, count: 1 });
  };

  // Detect A -> B -> C pure relay hops keyed by specific intermediary entity (chief, goal:<id>, @<handle>).
  const INTERMEDIARIES = new Set<FlowRole>(["chief", "leads", "desks"]);
  const isSpecificIntermediary = (role: FlowRole, entity: string) =>
    INTERMEDIARIES.has(role) && (role === "chief" || entity.startsWith("goal:") || entity.startsWith("@"));
  const recentIncoming = new Map<string, { ev: FlowEvent; tokens: Set<string> }[]>();

  for (const ev of events) {
    if (ev.isAutoChurn) continue;

    // Record already-known explicit inter-agent relays into chains.
    if (ev.isRelay) {
      if (ev.from !== ev.to) {
        if (ev.relayOrigin && ev.relayVia) {
          recordChain([ev.relayOrigin, ev.relayVia, ev.to]);
        } else {
          const origin: FlowRole = /\buser\b|\bverbatim\b/i.test(ev.rawText)
            ? "user"
            : /\b@critic\b/i.test(ev.rawText)
              ? "critic"
              : /\bchief\b/i.test(ev.rawText) && ev.from !== "chief"
                ? "chief"
                : /\b(?:o-\d+\s+lead|lead note)\b/i.test(ev.rawText) && ev.from !== "leads"
                  ? "leads"
                  : ev.to === "user"
                    ? "workers"
                    : "user";
          if (origin !== ev.from && origin !== ev.to) recordChain([origin, ev.from, ev.to]);
        }
      }
    } else if (
      ev.from !== ev.to &&
      ev.to !== "user" &&
      isSpecificIntermediary(ev.from, ev.fromEntity) &&
      (ev.kind === "ask" || ev.kind === "reply" || ev.kind === "report") &&
      !isDirectDecisionOrReview(ev.rawText)
    ) {
      const inbox = recentIncoming.get(ev.fromEntity);
      if (inbox && inbox.length) {
        // Prune stale incoming messages outside the relay window.
        while (inbox.length && ev.at - (inbox[0]?.ev.at ?? 0) > RELAY_WINDOW_MS) inbox.shift();
        const evTokens = contentTokens(ev.rawText);
        if (evTokens.size >= 4) {
          for (let i = inbox.length - 1; i >= 0; i--) {
            const item = inbox[i];
            if (!item) continue;
            const prev = item.ev;
            // Must be from a different upstream entity and going to a different downstream entity.
            if (prev.fromEntity === ev.toEntity || prev.fromEntity === ev.fromEntity) continue;
            if (prev.from === ev.to || prev.from === ev.from) continue;
            const sameTask = Boolean(ev.taskId && prev.taskId && ev.taskId === prev.taskId);
            const { shared, containment } = overlapSets(item.tokens, evTokens);
            const isRelayMatch =
              (sameTask && shared >= 4 && containment >= 0.4) || (shared >= 6 && containment >= 0.45);
            if (isRelayMatch) {
              ev.isRelay = true;
              ev.kind = "relay";
              ev.category = "relay";
              ev.relayOrigin = prev.from;
              ev.relayVia = ev.from;
              recordChain([prev.from, ev.from, ev.to]);
              break;
            }
          }
        }
      }
    }

    if (isSpecificIntermediary(ev.to, ev.toEntity)) {
      const list = recentIncoming.get(ev.toEntity) ?? [];
      list.push({ ev, tokens: contentTokens(ev.rawText) });
      if (list.length > 60) list.shift();
      recentIncoming.set(ev.toEntity, list);
    }
  }

  // Efficiency metrics over this window (exclude same-role self-loops so KPIs reconcile 1:1 with directed edges).
  const finishedJobs = tasks.filter(
    (t) => t.kind === "task" && t.status === "done" && t.finished_at != null && t.finished_at >= since && t.finished_at < until,
  ).length;

  let agentMessages = 0;
  let relayMessages = 0;
  let autoChurnEvents = 0;
  for (const ev of events) {
    if (ev.from === ev.to) continue;
    if (ev.isAutoChurn) {
      autoChurnEvents++;
    } else {
      agentMessages++;
      if (ev.isRelay) relayMessages++;
    }
  }

  // Hops from user to worker for every job created in this window.
  // Pre-index Chief -> Goal lead asks in [since - 30m, until) to detect 3-hop You -> Chief -> Lead -> Worker routing.
  const chiefToLeadTimes = (
    db
      .prepare(
        "SELECT at, handle, text FROM feed WHERE kind = 'ask' AND actor = 'chief' AND at >= ? AND at < ? AND (handle LIKE 'o-%' OR text LIKE '→ O-%')",
      )
      .all(since - 30 * 60_000, until) as { at: number; handle: string | null; text: string }[]
  ).map((r) => {
    const gm = (r.handle ?? r.text).match(/[Oo]-(\d+)/);
    return { at: r.at, goalId: gm ? Number(gm[1]) : null };
  });

  const createdActors = new Map<string, FlowRole>();
  for (const row of actRows) {
    if (row.kind === "created" && !createdActors.has(row.task_id)) {
      createdActors.set(row.task_id, parseActorRole(row.actor));
    }
  }

  const hopsList: number[] = [];
  let oneHop = 0;
  let twoHops = 0;
  let threePlusHops = 0;

  for (const t of tasks) {
    if (t.kind !== "task" || t.created_at < since || t.created_at >= until) continue;
    const creator = createdActors.get(t.id) ?? (t.requester ? parseActorRole(t.requester) : t.goal_id != null ? "leads" : "chief");
    let hops = 2;
    if (creator === "user") {
      hops = 1;
    } else if (creator === "chief") {
      hops = 2; // You -> Chief -> Worker
    } else if (creator === "leads") {
      // Did Chief forward to this goal lead within 30 minutes before creation, or open the goal within 30 min?
      const goal = t.goal_id != null ? goalsById.get(t.goal_id) : undefined;
      const chiefForwarded =
        t.goal_id != null &&
        chiefToLeadTimes.some((x) => x.goalId === t.goal_id && x.at <= t.created_at && t.created_at - x.at <= 30 * 60_000);
      const freshlySpawnedGoal = Boolean(goal && t.created_at >= goal.created_at && t.created_at - goal.created_at <= 30 * 60_000);
      hops = chiefForwarded || freshlySpawnedGoal ? 3 : 2;
    } else if (creator === "desks") {
      hops = 3; // You -> Chief/Lead -> Desk -> Worker
    } else if (creator === "workers") {
      hops = 3; // Sub-task spawned by another worker
    } else if (creator === "automations") {
      hops = 2;
    }
    hopsList.push(hops);
    if (hops <= 1) oneHop++;
    else if (hops === 2) twoHops++;
    else threePlusHops++;
  }

  const avgHopsUserToWorker = hopsList.length
    ? Math.round((hopsList.reduce((s, n) => s + n, 0) / hopsList.length) * 100) / 100
    : null;
  const medianHopsUserToWorker = median(hopsList);

  const relayChains: FlowRelayChain[] = [...chainCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
    .map((c) => ({
      label: c.path.map((r) => FLOW_ROLE_LABEL[r]).join(" → "),
      count: c.count,
    }));

  return {
    events,
    finishedJobs,
    agentMessages,
    relayMessages,
    autoChurnEvents,
    avgHopsUserToWorker,
    medianHopsUserToWorker,
    hopBreakdown: { oneHop, twoHops, threePlusHops },
    relayChains,
  };
}

// ---------------------------------------------------------------- main builder

/** The shown window and the one before it, which the map compares against. */
export function flowWindows(windowHours: number | undefined, now: number) {
  const rawHours = windowHours ?? 168;
  const hours: FlowWindowHours = rawHours === 24 || rawHours === 168 || rawHours === 720 ? rawHours : 168;
  const windowMs = hours * 3600_000;
  const windowStart = now - windowMs;
  return { windowHours: hours, windowStart, prevWindowStart: windowStart - windowMs };
}

export function buildFlowMap(db: Database, opts: FlowBuildOptions = {}): FlowMap {
  const now = opts.now ?? Date.now();
  const { windowHours, windowStart, prevWindowStart } = flowWindows(opts.windowHours, now);
  const providers = opts.providers ?? [];

  // Shared reference tables
  const goals = db
    .prepare("SELECT id, title, lead_title, text, status, plan_task_id, office_thread_id, created_at FROM goals ORDER BY id DESC")
    .all() as GoalRow[];
  const goalsById = new Map(goals.map((g) => [g.id, g]));
  const tasks = db
    .prepare(
      "SELECT id, kind, title, status, assignee, goal_id, parent_id, requester, thread_id, waiting_for, created_at, finished_at FROM tasks",
    )
    .all() as TaskRow[];
  const tasksById = new Map(tasks.map((t) => [t.id, t]));

  for (const g of goals) {
    if (g.status === "open") g.title = opts.titles?.get(`g${g.id}`) ?? g.title;
    const plan = g.plan_task_id && tasksById.get(g.plan_task_id);
    if (plan && g.title) plan.title = g.title;
  }
  const goalRefs = goals.map((g) => ({ id: g.id, title: g.title, leadTitle: g.lead_title, text: g.text }));

  const harnesses = db
    .prepare("SELECT name, provider_id, model, reasoning_level FROM harnesses")
    .all() as HarnessRow[];
  const harnessesByName = new Map(harnesses.map((h) => [h.name, h]));

  const specialists = db
    .prepare("SELECT handle FROM specialists WHERE enabled = 1 ORDER BY handle ASC")
    .all() as { handle: string }[];
  const watchesByTask = new Set(
    (db.prepare("SELECT task_id FROM watches WHERE phase IN ('pending', 'watching') AND task_id IS NOT NULL")
      .all() as { task_id: string }[]).map((w) => w.task_id),
  );

  // Extract current & previous window flows using the exact same definitions
  const ctx = { goals, goalsById, tasks, tasksById, history: opts.history };
  const cur = extractWindowFlow(db, windowStart, now, ctx);
  const prev = extractWindowFlow(db, prevWindowStart, windowStart, ctx);

  // Aggregate directed edges from current window events
  const edgeMap = new Map<
    string,
    {
      from: FlowRole;
      to: FlowRole;
      total: number;
      directCount: number;
      relayCount: number;
      autoChurnCount: number;
      oversightCount: number;
      kinds: Record<string, number>;
      examples: FlowEvent[];
    }
  >();

  for (const ev of cur.events) {
    if (ev.from === ev.to) continue;
    const id = `${ev.from}->${ev.to}`;
    let agg = edgeMap.get(id);
    if (!agg) {
      agg = {
        from: ev.from,
        to: ev.to,
        total: 0,
        directCount: 0,
        relayCount: 0,
        autoChurnCount: 0,
        oversightCount: 0,
        kinds: {},
        examples: [],
      };
      edgeMap.set(id, agg);
    }
    agg.total++;
    if (ev.category === "relay") agg.relayCount++;
    else if (ev.category === "auto_churn") agg.autoChurnCount++;
    else if (ev.category === "oversight") agg.oversightCount++;
    else agg.directCount++;
    agg.kinds[ev.kind] = (agg.kinds[ev.kind] ?? 0) + 1;
    agg.examples.push(ev);
  }

  const edges: FlowEdge[] = [...edgeMap.entries()]
    .map(([id, agg]) => {
      // Dominant category highlights relay hops and automatic notice churn distinctly.
      let dominantCategory: FlowCategory = "direct";
      if (agg.autoChurnCount >= agg.total * 0.5) dominantCategory = "auto_churn";
      else if (agg.relayCount > 0 && (agg.relayCount >= agg.total * 0.25 || agg.relayCount >= agg.directCount)) dominantCategory = "relay";
      else if (agg.oversightCount >= agg.total * 0.5) dominantCategory = "oversight";
      // Keep the newest examples first, preferring relay examples when present so clicks show why it's flagged.
      const sortedExamples: FlowExample[] = agg.examples
        .sort((a, b) => Number(b.isRelay) - Number(a.isRelay) || b.at - a.at)
        .slice(0, EXAMPLES_PER_EDGE)
        .sort((a, b) => b.at - a.at)
        .map((ev) => ({
          at: ev.at,
          kind: ev.kind,
          category: ev.category,
          isRelay: ev.isRelay,
          actorLabel: ev.actorLabel,
          targetLabel: ev.targetLabel,
          text: ev.text || sanitizeText(ev.rawText, goalRefs),
          taskId: ev.taskId,
          taskTitle: ev.taskTitle,
        }));
      return {
        id,
        from: agg.from,
        to: agg.to,
        total: agg.total,
        directCount: agg.directCount,
        relayCount: agg.relayCount,
        autoChurnCount: agg.autoChurnCount,
        oversightCount: agg.oversightCount,
        dominantCategory,
        kinds: agg.kinds,
        examples: sortedExamples,
      };
    })
    .sort((a, b) => b.total - a.total);

  // Build hierarchy snapshot
  const activeJobs = tasks.filter(
    (t) => t.kind === "task" && (t.status === "running" || t.status === "review" || t.status === "needs_you"),
  );

  const openGoals = goals.filter((g) => g.status === "open");
  const hierarchyGoals = openGoals.map((g) => {
    const goalTasks = activeJobs.filter((t) => t.goal_id === g.id);
    const reviewCount = goalTasks.filter((t) => t.status === "review").length;
    const waitingCount = goalTasks.filter(
      (t) => (t.status === "running" && watchesByTask.has(t.id)) || (t.status === "needs_you" && Boolean(t.waiting_for)),
    ).length;
    const needsYouCount = goalTasks.filter((t) => t.status === "needs_you" && !t.waiting_for).length;
    const nonWaitingRunning = goalTasks.filter((t) => t.status === "running" && !watchesByTask.has(t.id)).length;
    const status: "running" | "waiting" | "needs_you" | "idle" =
      needsYouCount > 0
        ? "needs_you"
        : nonWaitingRunning + reviewCount > 0
          ? "running"
          : waitingCount > 0
            ? "waiting"
            : "idle";
    return { status };
  });

  const hierarchyDesks = specialists.map((s) => ({
    runningJobs: activeJobs.filter((t) => (t.assignee ?? "").replace(/^@/, "").toLowerCase() === s.handle.toLowerCase()).length,
  }));

  const hierarchy: FlowHierarchy = {
    chief: {
      runningDirectJobs: activeJobs.filter((t) => t.goal_id == null).length,
    },
    goals: hierarchyGoals,
    desks: hierarchyDesks,
    automations: {
      activeCount: opts.activeAutomations ?? 0,
    },
  };

  // Hidden team turns count (directly tied to the "Team messages" Hide/Show setting)
  const hiddenRow = db
    .prepare("SELECT count(*) AS turns, count(DISTINCT thread_id) AS threads FROM internal_replies")
    .get() as { turns: number; threads: number };

  const rate = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 10) / 10 : null);
  const pct = (n: number, d: number): number => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);

  const efficiency: FlowEfficiency = {
    finishedJobs: cur.finishedJobs,
    agentMessages: cur.agentMessages,
    messagesPerFinishedJob: rate(cur.agentMessages, cur.finishedJobs),
    prevMessagesPerFinishedJob: rate(prev.agentMessages, prev.finishedJobs),
    relayMessages: cur.relayMessages,
    relaySharePct: pct(cur.relayMessages, cur.agentMessages),
    prevRelaySharePct: prev.agentMessages > 0 ? pct(prev.relayMessages, prev.agentMessages) : null,
    avgHopsUserToWorker: cur.avgHopsUserToWorker,
    prevAvgHopsUserToWorker: prev.avgHopsUserToWorker,
    medianHopsUserToWorker: cur.medianHopsUserToWorker,
    hopBreakdown: cur.hopBreakdown,
    autoChurnEvents: cur.autoChurnEvents,
    autoChurnSharePct: pct(cur.autoChurnEvents, cur.agentMessages + cur.autoChurnEvents),
    prevAutoChurnSharePct:
      prev.agentMessages + prev.autoChurnEvents > 0
        ? pct(prev.autoChurnEvents, prev.agentMessages + prev.autoChurnEvents)
        : null,
    hiddenTeamTurns: hiddenRow.turns,
    hiddenTeamThreads: hiddenRow.threads,
  };

  const coordination: FlowCoordination = {
    topRelayChains: cur.relayChains,
  };

  const design = buildDesign(db, {
    now,
    windowStart,
    prevWindowStart,
    windowLabel: windowHours === 24 ? "24 hours" : windowHours === 720 ? "30 days" : "7 days",
    tasks,
    cur,
    prev,
    openGoals: goals.filter((g) => g.status === "open").length,
    harnessLabel: (name) => formatHarness(name, harnessesByName, providers),
  });

  return {
    now,
    windowHours,
    hierarchy,
    efficiency,
    edges,
    coordination,
    design,
  };
}
