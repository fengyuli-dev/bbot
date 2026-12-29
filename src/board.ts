// The agent board: tasks and goals whose work runs in bb threads.
//
// - A task is assigned to a specialist (or none) and runs in one worker
//   thread. The board follows that thread. A failed thread that works again
//   returns to Running; repeated stops without a report free the worker's
//   slot and leave recovery with the goal's lead or the Chief.
// - Workers report with `bb bbot done|block|note|watch`. `done` sends the
//   task to Review: a fresh reviewer agent, the user, or straight to Done.
// - Ready tasks start once their dependencies are Done, within the global cap
//   and each specialist's own cap.
// - Notices about top-level work go to the Chief's inbox; notices
//   about a goal's subtasks go to that goal's coordinator.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { Database } from "better-sqlite3";
import {
  toLevel,
  type Harness,
  type Level,
  type Goal,
  CRITIC_SIGNOFF,
  STATUS_LABEL,
  taskStatusLabel,
  type Activity,
  type ReviewMode,
  type Task,
  type TaskInput,
  type TaskStatus,
  type ThreadState,
} from "./contract";
import { CRITIC, UNASSIGNABLE, type Team } from "./team";
import { assertReadableText, findInternalIds, sanitizeDerivedSlug, type ReadableLookup } from "./readable-names";
import { clip, dbGeneration } from "./util";
import { silentMinutes, SILENCE_MS } from "./recovery";
import { activeWatchSummary, activeWatchSummaries } from "./watches";

/** Longest notice kept in a mailbox: enough for a job's full done summary. */
const NOTICE_MAX = 20_000;

const PLACEHOLDER_SUMMARY_RE = /^(?:done|fixed|ok|okay|completed|finished|tbd|todo|wip|n\/?a|none|placeholder|see above|same|yes|no|x|\.+|-+)[.!\s]*$/i;

/** Reject empty or placeholder done summaries before entering review. */
export function assertDoneSubmission(summary: string): void {
  const trimmed = summary.trim();
  if (!trimmed || trimmed.length < 4 || PLACEHOLDER_SUMMARY_RE.test(trimmed)) {
    throw new Error("Provide a concrete --summary with results, evidence paths, links, or numbers instead of an empty or placeholder summary.");
  }
}

export const BOARD_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    project_id TEXT,
    title TEXT NOT NULL,
    brief TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '[]',
    parent_id TEXT,
    review_mode TEXT NOT NULL,
    provider_id TEXT,
    model TEXT,
    thread_id TEXT,
    reviewer_thread_id TEXT,
    summary TEXT,
    attention TEXT,
    review_rounds INTEGER NOT NULL DEFAULT 0,
    position REAL NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS task_deps (
    task_id TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    PRIMARY KEY (task_id, depends_on)
  )`,
  `CREATE TABLE IF NOT EXISTS task_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS task_activity_by_task ON task_activity(task_id, at)`,
  `CREATE INDEX IF NOT EXISTS tasks_by_thread ON tasks(thread_id)`,
  `CREATE INDEX IF NOT EXISTS tasks_by_reviewer ON tasks(reviewer_thread_id)`,
];

export const HARNESS_REASON_MIGRATIONS = [
  `ALTER TABLE tasks ADD COLUMN harness_reason TEXT`,
];

/** Records of sends made on December 27, 2026. Nothing reads them; the shipped statement stays. */
export const OUTBOX_MIGRATIONS = [
  `CREATE TABLE delivery_intents (
    id INTEGER PRIMARY KEY AUTOINCREMENT, destination TEXT NOT NULL, occurrence TEXT,
    created INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0,
    phase TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
    next INTEGER NOT NULL DEFAULT 0, issued INTEGER, watermark INTEGER, fingerprint TEXT,
    payload TEXT, updates TEXT NOT NULL, receipt TEXT, completed INTEGER, alerted INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX delivery_claim ON delivery_intents(occurrence) WHERE completed IS NULL;
  CREATE INDEX delivery_due ON delivery_intents(next) WHERE completed IS NULL;
  CREATE INDEX delivery_target ON delivery_intents(destination) WHERE completed IS NULL;
  CREATE INDEX delivery_match ON delivery_intents(fingerprint);
  CREATE INDEX delivery_completed ON delivery_intents(occurrence, completed)`,
];

/** Review rounds that may send findings back before the user decides. */
export const MAX_REVIEW_ROUNDS = 2;
/** Marks a team message delivered to the Chief or a goal lead. */
export const TEAM_MESSAGE_MARK = "[team message] ";
/** Stops without a report before the lead or the Chief takes over recovery. */
const MAX_SILENT_STOPS = 3;
/** Directory switches a job thread may make before a stop there counts as silent. */
const MAX_MOVE_CONTINUES = 3;
/** How long BB gets to start the turn after a directory switch before the board starts it. */
const MOVE_CONTINUE_DELAY_MS = Number(process.env.BB_TEAM_MOVE_CONTINUE_MS) || 15_000;
const SILENT_STOP_REASON = "stopped without a board report.";
/** Queued-message states BB drains without help; scheduled and exhausted rows do not start a turn now. */
const DRAINING_QUEUE_STATES = new Set(["queued", "claimed", "waiting", "failed_retrying"]);
/**
 * How long after a turn ends the board looks again before counting a stop. BB 0.52 leaves claimed
 * queue rows out of its queue list while it starts their turn, and the thread can still read idle then.
 */
const IDLE_RECHECK_MS = Number(process.env.BB_TEAM_IDLE_RECHECK_MS) || 15_000;
/** Marks a Review task whose reviewer agent waits for a free slot. */
const AWAITING_REVIEWER = "Waiting for a reviewer slot";
/** No standard/light profile passed its health check: the job or review starts when one does. */
// Set by an earlier build that held jobs for a health check; such rows still start on the next dispatch.
const AWAITING_HARNESS = "Waiting for a working harness";
export const awaitingStart = (attention: string | null | undefined) => attention === AWAITING_REVIEWER || attention === AWAITING_HARNESS;
/** Jobs with no member: at most this many at once. */
const UNASSIGNED_LIMIT = 2;

const BB_INTERRUPTION = /^Thread interrupted because (?:bb restarted|the bb server restarted|the host daemon disconnected|the connection to the host was lost)$/;

function retryableEmptyResponse(detail: string): boolean {
  const json = detail.match(/\{[^{}]*"cognition\.ai\/errorKind"[^{}]*\}\s*$/);
  if (!json) return false;
  try {
    const info = JSON.parse(json[0]);
    return info["cognition.ai/errorKind"] === "empty_response" && info["cognition.ai/retryable"] === true;
  } catch {
    return false;
  }
}

/**
 * OpenCode CLI v2.4.3 ACP maps OpenRouter budget/account errors (`AI.Error.Authentication`) to a
 * generic "Authentication required: provider authentication required: {}". Read the tail of
 * opencode.log for the matching sessionID so the board shows the real underlying error.
 */
function readOpencodeSessionError(logPath: string, sessionId: string): string | null {
  let fd: number | null = null;
  try {
    const size = statSync(logPath).size;
    if (size <= 0) return null;
    const readBytes = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(readBytes);
    fd = openSync(logPath, "r");
    const n = readSync(fd, buf, 0, readBytes, size - readBytes);
    const lines = buf.subarray(0, n).toString("utf8").split("\n");
    const needle = `sessionID=${sessionId}`;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      if (!line.includes("level=ERROR") || !line.includes(needle)) continue;
      const m = line.match(/\bcause="((?:\\.|[^"])*)"/);
      if (!m?.[1]) continue;
      const firstLine = m[1].replace(/\\"/g, "\"").split(/\\n|\n/)[0]?.trim();
      if (firstLine) return clip(firstLine, 360);
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch {}
  }
  return null;
}

interface Row {
  id: string;
  seq: number;
  kind: Task["kind"];
  project_id: string | null;
  title: string;
  brief: string;
  status: TaskStatus;
  labels: string;
  parent_id: string | null;
  assignee: string | null;
  harness: string | null;
  harness_reason: string | null;
  level: string | null;
  step_ups: number;
  user_intro: string | null;
  user_outcome: string | null;
  goal_id: number | null;
  worker_provider: string | null;
  worker_level: string | null;
  worker_harness: string | null;
  hard_reason: string | null;
  silent_stops: number;
  review_mode: ReviewMode;
  provider_id: string | null;
  model: string | null;
  thread_id: string | null;
  reviewer_thread_id: string | null;
  summary: string | null;
  attention: string | null;
  review_rounds: number;
  position: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  requester: string | null;
  waiting_for: string | null;
  waiting_since: number | null;
}

function needsFollowUp(row: Row): boolean {
  // Older installs used the same reason and could leave counts above the cap.
  return row.status === "needs_you" && row.silent_stops >= MAX_SILENT_STOPS &&
    (row.attention?.startsWith(`Agent ${SILENT_STOP_REASON}`) === true ||
     row.attention?.startsWith(`Coordinator ${SILENT_STOP_REASON}`) === true);
}

function runningAfterSilentStops(row: Row | undefined): boolean {
  // The previous build marked a stalled job Running on each wake without clearing the count.
  return row?.status === "running" && row.silent_stops >= MAX_SILENT_STOPS;
}

export type Role = "worker" | "reviewer" | "coordinator" | "chief";

export interface BoardConfig {
  projectId: () => Promise<string | null>;
  availableProviders: () => Promise<Set<string>>;
  chiefThreadId: () => string | null;
  /** The chief's or a desk's thread: never a job. */
  isPersistentThread: (threadId: string) => boolean;
  /** The hidden "bbot" thread: the sender of the board's own notices, so they never look like the user's messages. */
  relayThreadId: () => Promise<string | null>;
  /** For a goal lead that takes its own team traffic: the visible label of a hidden team message. */
  teamMessageLabel: (threadId: string) => string | null;
  /** Health filter for a standard/light draw: drops profiles marked not working; never checks or waits. */
  harnessGate?: (chain: (string | null)[]) => Promise<{ chain: (string | null)[]; note: string | null }>;
  /** Workspace root path, used for optional provider log enrichment (e.g. OpenCode opencode.log). */
  workspaceRoot?: () => string;
}

export interface BoardHooks {
  changed: () => void;
  stopWatches: (taskId: string, note: string) => void;
  /** Every activity line, for @critic's feed. */
  activity?: (taskId: string, actor: string, kind: string, text: string) => void;
  /** A goal reported complete waits for @critic's sign-off. */
  requestSignoff?: (task: Task, summary: string) => void;
}

export class Board {
  private dispatching = false;
  private passSeen = false;
  private startable = new Map<string, number>();
  private dispatchAgain = false;
  private readonly starting = new Set<string>();
  private activeCache: { key: string; at: number; nextExpiryAt: number; rows: Row[]; byId: Map<string, number>; withoutPending: Task[]; withPending: Task[] | null } | null = null;
  private allCache: { key: string; at: number; nextExpiryAt: number; rows: Row[]; byId: Map<string, number>; withoutPending: Task[]; withPending: Task[] | null } | null = null;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly db: Database,
    private readonly team: Team,
    private readonly config: BoardConfig,
    private readonly hooks: BoardHooks,
  ) {}

  private changed() {
    this.hooks.changed();
  }

  // ------------------------------------------------------------ reads

  /** A task's current name, following renames (old ids such as T-n keep working). */
  resolveId(id: string): string {
    const key = normalizeId(id);
    if (this.db.prepare(`SELECT 1 FROM tasks WHERE id = ?`).get(key)) return key;
    const alias = this.db.prepare(`SELECT new FROM task_alias WHERE old = ?`).get(key) as { new: string } | undefined;
    return alias?.new ?? key;
  }

  private row(id: string): Row | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(this.resolveId(id)) as Row | undefined;
  }

  /** A free task name: the wanted one, or with -2, -3 … appended. Never reuses an old name. */
  private freeName(wanted: string): string {
    const taken = (n: string) => !!this.db.prepare(`SELECT 1 FROM tasks WHERE id = ? UNION SELECT 1 FROM task_alias WHERE old = ?`).get(n, n);
    const base = wanted.slice(0, 40).replace(/-+$/, "");
    if (!taken(base)) return base;
    for (let i = 2; ; i++) {
      const suffix = `-${i}`;
      const n = `${base.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
      if (!taken(n)) return n;
    }
  }

  readableLookup(): ReadableLookup {
    const base = this.team.readableLookup();
    return {
      ...base,
      taskLabel: (num) => {
        const resolved = this.resolveId(`T-${num}`);
        const row = this.db.prepare(`SELECT id, title FROM tasks WHERE id = ?`).get(resolved) as
          | { id: string; title: string }
          | undefined;
        if (!row) return null;
        if (findInternalIds(row.id).length === 0) return row.id;
        return findInternalIds(row.title).length === 0 ? row.title : null;
      },
    };
  }

  /** Rename a task everywhere it is referenced, and keep the old name as an alias. Its threads keep their titles. */
  async rename(id: string, wanted: string, actor: string): Promise<Task> {
    const t = this.require(id);
    if (t.kind === "goal" && t.goalId !== null && this.team.goalById(t.goalId).planTaskId === t.id)
      throw new Error("Manage this goal with `bb bbot goal`.");
    const name = validName(wanted, this.readableLookup());
    if (name === t.id) return t;
    if (this.starting.has(t.id) || this.starting.has(`plan:${t.id}`)) throw new Error(`${t.id} is starting its agent; rename it in a moment.`);
    const fresh = this.freeName(name);
    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE tasks SET id = ? WHERE id = ?`).run(fresh, t.id);
      this.db.prepare(`UPDATE tasks SET parent_id = ? WHERE parent_id = ?`).run(fresh, t.id);
      this.db.prepare(`UPDATE tasks SET requester = ? WHERE requester = ?`).run(`task:${fresh}`, `task:${t.id}`);
      this.db.prepare(`UPDATE task_deps SET task_id = ? WHERE task_id = ?`).run(fresh, t.id);
      this.db.prepare(`UPDATE task_deps SET depends_on = ? WHERE depends_on = ?`).run(fresh, t.id);
      for (const table of ["task_activity", "watches", "approvals", "pause_reviews", "chief_inbox", "feed"])
        this.db.prepare(`UPDATE ${table} SET task_id = ? WHERE task_id = ?`).run(fresh, t.id);
      this.db.prepare(`UPDATE task_alias SET new = ? WHERE new = ?`).run(fresh, t.id);
      this.db.prepare(`INSERT OR REPLACE INTO task_alias (old, new) VALUES (?, ?)`).run(t.id, fresh);
      this.team.renameInLinks(t.id, fresh);
    });
    tx();
    for (const threadId of [t.threadId, t.reviewerThreadId])
      if (threadId) await this.bb.sdk.threads.updatePluginMetadata({ threadId, set: { taskId: fresh } }).catch(() => undefined);
    this.log(fresh, actor, "rename", `Renamed from ${t.id}`);
    this.changed();
    return this.require(fresh);
  }

  private toTask(r: Row, batch?: {
    deps: string[];
    kids: { n: number; d: number };
    watch: ReturnType<typeof activeWatchSummary>;
    statuses: ReadonlyMap<string, TaskStatus>;
  }, omitPendingHarness = false): Task {
    const deps = batch?.deps ?? this.depsOf(r.id);
    const blockedBy = deps.filter((d) => (batch?.statuses.get(d) ?? this.row(d)?.status) !== "done");
    const kids = batch?.kids ?? this.db
      .prepare(`SELECT COUNT(*) n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) d FROM tasks WHERE parent_id = ? AND status != 'cancelled'`)
      .get(r.id) as { n: number; d: number | null };
    const watch = batch?.watch ?? activeWatchSummary(this.db, r.id);
    const pendingMove = omitPendingHarness ? null : this.jobMoveForRow(r);
    return {
      id: r.id,
      kind: r.kind,
      title: r.title,
      brief: r.brief,
      userIntro: r.user_intro ?? null,
      userOutcome: r.user_outcome ?? null,
      goalId: r.goal_id ?? null,
      status: r.status,
      labels: safeJsonArray(r.labels),
      parentId: r.parent_id,
      assignee: r.assignee,
      harness: r.harness,
      harnessReason: r.harness_reason ?? null,
      workerHarness: r.worker_harness ?? null,
      pendingHarness: pendingMove?.kind === "same_provider" ? pendingMove.target : null,
      hardReason: r.hard_reason ?? null,
      level: toLevel(r.level),
      stepUps: r.step_ups ?? 0,
      dependsOn: deps,
      blockedBy,
      reviewMode: r.review_mode,
      providerId: r.provider_id,
      model: r.model,
      threadId: r.thread_id,
      reviewerThreadId: r.reviewer_thread_id,
      summary: r.summary,
      attention: r.attention,
      awaitingFollowUp: needsFollowUp(r),
      reviewRounds: r.review_rounds,
      position: r.position,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      childCount: kids.n,
      childDone: kids.d ?? 0,
      activeWatches: watch.count,
      waitingOn: watch.waitingOn ?? (r.waiting_for && r.status !== "needs_you" ? `an answer from ${r.waiting_for}` : null),
      heldBy: r.status === "needs_you" ? r.waiting_for : null,
      waitingSince: r.waiting_since,
    };
  }

  private depsOf(id: string): string[] {
    return (this.db.prepare(`SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on`).all(id) as { depends_on: string }[]).map(
      (r) => r.depends_on,
    );
  }

  get(id: string): Task | null {
    const now = Date.now();
    const cached = this.activeCache;
    if (cached && now >= cached.at && now < cached.nextExpiryAt && cached.key === dbGeneration(this.db)) {
      const hit = cached.byId.get(normalizeId(id));
      if (hit !== undefined) return this.snapshotTasks(cached, false)[hit]!;
    }
    const r = this.row(id);
    return r ? this.toTask(r) : null;
  }

  require(id: string): Task {
    const t = this.get(id);
    if (!t) throw new Error(`No task ${id}. Run \`bb bbot list\` to see ids.`);
    return t;
  }

  private buildTasks(rows: Row[], omitPendingHarness: boolean): Task[] {
    // Small filtered reads need no full-table aggregates. Large boards used to
    // scan every task and watch once per card, including already finished work.
    if (rows.length < 8) return rows.map((r) => this.toTask(r, undefined, omitPendingHarness));
    const children = new Map<string, { n: number; d: number }>();
    for (const group of this.db.prepare(`SELECT parent_id, COUNT(*) n, SUM(status = 'done') d
      FROM tasks WHERE parent_id IS NOT NULL AND status != 'cancelled' GROUP BY parent_id`).all() as
      { parent_id: string; n: number; d: number }[]) children.set(group.parent_id, group);
    const deps = new Map<string, string[]>();
    for (const row of this.db.prepare("SELECT task_id, depends_on FROM task_deps ORDER BY depends_on").all() as
      { task_id: string; depends_on: string }[]) {
      const ids = deps.get(row.task_id) ?? [];
      ids.push(row.depends_on);
      deps.set(row.task_id, ids);
    }
    const watch = activeWatchSummaries(this.db);
    const statuses = new Map(rows.map((r) => [r.id, r.status]));
    return rows.map((r) => this.toTask(r, {
      deps: deps.get(r.id) ?? [], kids: children.get(r.id) ?? { n: 0, d: 0 }, watch: watch(r.id), statuses,
    }, omitPendingHarness));
  }

  private listSnapshot(includeArchived: boolean, now: number) {
    const key = dbGeneration(this.db);
    const existing = includeArchived ? this.allCache : this.activeCache;
    if (existing && existing.key === key && now >= existing.at && now < existing.nextExpiryAt) return existing;
    const rows = (includeArchived
      ? this.db.prepare(`SELECT * FROM tasks ORDER BY position, seq`).all()
      : this.db.prepare(`SELECT * FROM tasks WHERE (status NOT IN ('done','cancelled') OR COALESCE(finished_at, updated_at) > ?) ORDER BY position, seq`).all(now - 14 * 24 * 3600_000)
    ) as Row[];
    let nextExpiryAt = Infinity;
    if (!includeArchived) {
      for (const r of rows) {
        if (r.status === "done" || r.status === "cancelled") {
          nextExpiryAt = Math.min(nextExpiryAt, (r.finished_at ?? r.updated_at) + 14 * 24 * 3600_000);
        }
      }
    }
    const withoutPending = this.buildTasks(rows, true);
    const byId = new Map(rows.map((r, i) => [r.id, i]));
    const snap = { key, at: now, nextExpiryAt, rows, byId, withoutPending, withPending: null as Task[] | null };
    if (includeArchived) this.allCache = snap;
    else this.activeCache = snap;
    return snap;
  }

  private snapshotTasks(snap: NonNullable<Board["activeCache"]>, omitPendingHarness: boolean): Task[] {
    if (omitPendingHarness) return snap.withoutPending;
    if (!snap.withPending) {
      snap.withPending = snap.rows.map((r, i) => {
        const move = this.jobMoveForRow(r);
        const task = snap.withoutPending[i]!;
        return move?.kind === "same_provider" ? { ...task, pendingHarness: move.target } : task;
      });
    }
    return snap.withPending;
  }

  list(opts: { includeArchived?: boolean; parentId?: string | null; status?: TaskStatus[]; assignee?: string; omitPendingHarness?: boolean } = {}): Task[] {
    const now = Date.now();
    const includeArchived = Boolean(opts.includeArchived);
    const omitPendingHarness = Boolean(opts.omitPendingHarness);
    const hasFilter = opts.parentId !== undefined || Boolean(opts.status?.length) || Boolean(opts.assignee);
    if (!hasFilter) return this.snapshotTasks(this.listSnapshot(includeArchived, now), omitPendingHarness).slice();
    const cached = includeArchived ? this.allCache : this.activeCache;
    if (cached && now >= cached.at && now < cached.nextExpiryAt && cached.key === dbGeneration(this.db)) {
      const parentId = opts.parentId === undefined ? undefined : opts.parentId === null ? null : this.resolveId(opts.parentId);
      const statuses = opts.status?.length ? new Set(opts.status) : null;
      const assignee = opts.assignee ? opts.assignee.replace(/^@/, "") : null;
      return this.snapshotTasks(cached, omitPendingHarness).filter((t) =>
        (parentId === undefined || t.parentId === parentId) &&
        (!statuses || statuses.has(t.status)) &&
        (!assignee || t.assignee === assignee),
      );
    }
    const where: string[] = [];
    const args: unknown[] = [];
    if (!includeArchived) {
      where.push(`(status NOT IN ('done','cancelled') OR COALESCE(finished_at, updated_at) > ?)`);
      args.push(now - 14 * 24 * 3600_000);
    }
    if (opts.parentId !== undefined) {
      where.push(opts.parentId === null ? `parent_id IS NULL` : `parent_id = ?`);
      if (opts.parentId !== null) args.push(this.resolveId(opts.parentId));
    }
    if (opts.status?.length) {
      where.push(`status IN (${opts.status.map(() => "?").join(",")})`);
      args.push(...opts.status);
    }
    if (opts.assignee) {
      where.push(`assignee = ?`);
      args.push(opts.assignee.replace(/^@/, ""));
    }
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY position, seq`)
      .all(...args) as Row[];
    return this.buildTasks(rows, omitPendingHarness);
  }

  activity(id: string): Activity[] {
    return this.db
      .prepare(`SELECT id, at, actor, CASE WHEN kind IN ('progress', 'block') THEN 'note' ELSE kind END AS kind, text
        FROM task_activity WHERE task_id = ? ORDER BY at DESC, id DESC LIMIT 300`)
      .all(this.resolveId(id)) as Activity[];
  }

  /** The task a thread belongs to, and in which role. The chief has no task. */
  forThread(threadId: string): { task: Task; role: Exclude<Role, "chief"> } | null {
    const w = this.db.prepare(`SELECT * FROM tasks WHERE thread_id = ?
      ORDER BY CASE WHEN status NOT IN ('done', 'cancelled') THEN 0 WHEN status = 'done' THEN 1 ELSE 2 END, updated_at DESC, seq DESC
      LIMIT 1`).get(threadId) as Row | undefined;
    if (w) return { task: this.toTask(w), role: w.kind === "goal" ? "coordinator" : "worker" };
    const r = this.db.prepare(`SELECT * FROM tasks WHERE reviewer_thread_id = ? LIMIT 1`).get(threadId) as Row | undefined;
    if (r) return { task: this.toTask(r), role: "reviewer" };
    return null;
  }

  /**
   * Agents at work. In total: working jobs not parked on a watcher, plus live
   * critic reviews. Per member (or null: jobs with no member): its working jobs.
   * With reviews: live critic reviews.
   */
  private slotsUsed(scope: { assignee?: string | null; reviews?: boolean } = {}): number {
    const tasks = this.list({ status: ["running", "review"], omitPendingHarness: true }).filter((t) => t.kind === "task");
    const working = (t: Task) => t.status === "running" && t.activeWatches === 0;
    const reviewing = (t: Task) => t.status === "review" && t.reviewerThreadId !== null;
    // Reviews of "review after" jobs run while the job is already Done.
    const after = () => (this.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE kind = 'task' AND status = 'done' AND reviewer_thread_id IS NOT NULL`).get() as { n: number }).n;
    if (scope.reviews) return tasks.filter(reviewing).length + after();
    if (scope.assignee !== undefined) return tasks.filter((t) => (t.assignee ?? null) === scope.assignee && working(t)).length;
    return tasks.filter((t) => working(t) || reviewing(t)).length + after();
  }

  /**
   * The only limits: each member's own number of jobs at once, and this many
   * for jobs with no member. (Reviews are limited by @critic's own number.)
   */
  private atLimit(t: Task): boolean {
    if (t.kind !== "task") return false;
    const spec = this.team.get(t.assignee);
    if (spec) return this.slotsUsed({ assignee: spec.handle }) >= spec.maxParallel;
    return this.slotsUsed({ assignee: null }) >= UNASSIGNED_LIMIT;
  }

  /** When each queued job or review could first have been started (nothing before it, and a free slot), by task id. */
  startableSince(tasks = this.list({ status: ["ready"], omitPendingHarness: true })): ReadonlyMap<string, number> {
    const ready = tasks.filter((t) => t.status === "ready" && t.kind === "task" && !t.blockedBy.length && !this.atLimit(t)).map((t) => t.id);
    const reviews = (this.db.prepare(`SELECT id FROM tasks WHERE kind = 'task' AND status IN ('review', 'done') AND attention IN (?, ?) AND reviewer_thread_id IS NULL`)
      .all(AWAITING_REVIEWER, AWAITING_HARNESS) as { id: string }[]).map((r) => r.id);
    const slot = reviews.length > 0 && this.slotsUsed({ reviews: true }) < (this.team.get(CRITIC)?.maxParallel ?? 3);
    const ids = new Set([...ready, ...(slot ? reviews : [])]);
    for (const id of this.startable.keys()) if (!ids.has(id)) this.startable.delete(id);
    for (const id of ids) if (!this.startable.has(id)) this.startable.set(id, Date.now());
    return this.startable;
  }

  /** Whether the dispatcher is starting jobs right now. Whoever asked is told when that ends. */
  passRunning(): boolean {
    if (this.dispatching) this.passSeen = true;
    return this.dispatching;
  }

  runningCount(): number {
    return this.slotsUsed();
  }

  // ------------------------------------------------------------ writes

  log(id: string, actor: string, kind: string, text: string) {
    const taskId = this.resolveId(id);
    this.db.prepare(`INSERT INTO task_activity (task_id, at, actor, kind, text) VALUES (?, ?, ?, ?, ?)`).run(taskId, Date.now(), actor, kind, clip(text, 20_000));
    try {
      this.hooks.activity?.(taskId, actor, kind, text);
    } catch (e) {
      this.bb.log.warn(`activity hook: ${String(e)}`);
    }
  }

  /** Skip consecutive identical idle-waiting rows so repeat idle events do not spam activity logs. */
  private logWaiting(id: string, text: string) {
    const taskId = this.resolveId(id);
    const last = this.db
      .prepare(`SELECT kind, text FROM task_activity WHERE task_id = ? ORDER BY id DESC LIMIT 1`)
      .get(taskId) as { kind: string; text: string } | undefined;
    if (last?.kind === "waiting" && last.text === clip(text, 20_000)) return;
    this.log(taskId, "system", "waiting", text);
  }

  private set(id: string, fields: Partial<Record<keyof Row, unknown>>) {
    const keys = Object.keys(fields);
    this.db
      .prepare(`UPDATE tasks SET ${[...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ")} WHERE id = ?`)
      .run(...keys.map((k) => fields[k as keyof Row]), Date.now(), this.resolveId(id));
  }

  private endPosition(status: TaskStatus, excludeId?: string): number {
    const max = this.db.prepare(`SELECT MAX(position) p FROM tasks WHERE status = ? AND id != ?`).get(status, excludeId ?? "") as { p: number | null };
    return (max.p ?? 0) + 1;
  }

  private setStatus(id: string, status: TaskStatus, actor: string, note?: string, extra: Partial<Row> = {}, sameStatusKind: "note" | "block" = "note") {
    const before = this.row(id);
    if (!before) return;
    const fields: Partial<Row> = { status, ...extra };
    const wasFollowUp = needsFollowUp(before);
    if ((wasFollowUp && (status !== "needs_you" || "attention" in extra)) ||
        (status === "running" && before.silent_stops >= MAX_SILENT_STOPS))
      // Any explicit resume starts a fresh count, including rows an older build stopped by request.
      fields.silent_stops = extra.silent_stops ?? 0;
    if (status === "done" || status === "cancelled") fields.finished_at = Date.now();
    else if (before.status === "done" || before.status === "cancelled") {
      fields.finished_at = null;
      fields.review_rounds = 0;
    }
    if (status !== "needs_you" && !("attention" in extra)) fields.attention = null;
    if (before.status !== status) {
      fields.position = this.endPosition(status, id);
      if (!("waiting_for" in extra)) {
        fields.waiting_for = null;
        fields.waiting_since = null;
      }
    }
    this.set(id, fields);
    if (before.goal_id != null && before.status !== status) {
      this.team.syncGoalCapacity(before.goal_id);
    }
    const awaitingFollowUp = needsFollowUp({ ...before, ...fields });
    if (before.status !== status || wasFollowUp !== awaitingFollowUp) {
      const from = taskStatusLabel(before.status, wasFollowUp, before.waiting_for);
      const to = taskStatusLabel(status, awaitingFollowUp, "waiting_for" in fields ? (fields.waiting_for as string | null) : before.waiting_for);
      this.log(id, actor, "status", `${from} → ${to}${note ? `: ${note}` : ""}`);
    } else if (note) this.log(id, actor, sameStatusKind, note);
    if (status === "done" || status === "cancelled") this.closeOut(id, `Job ${STATUS_LABEL[status]}`);
  }

  /** A job ended or stopped: its watchers stop and its pending approvals are withdrawn. */
  private closeOut(rawId: string, note: string) {
    const id = this.resolveId(rawId);
    this.hooks.stopWatches(id, note);
    const withdrawn = this.team.withdrawForTask(id, note);
    if (withdrawn.length > 0) {
      const ids = withdrawn.map((a) => `A-${a.id}`).join(", ");
      this.log(id, "system", "approval", `Pending approvals withdrawn (${ids}): ${note}`);
      this.escalate(
        this.require(id),
        `closed (${note}) with pending approval${withdrawn.length > 1 ? "s" : ""} ${ids} auto-withdrawn. If the question is still waiting on the user, re-file it on the executing task or goal.`,
      );
    }
  }

  private validateDeps(id: string | null, deps: string[]): string[] {
    const out = [...new Set(deps.map((d) => this.resolveId(d)))];
    for (const d of out) {
      if (d === id) throw new Error(`${d} cannot depend on itself.`);
      if (!this.row(d)) throw new Error(`Dependency ${d} does not exist.`);
      if (id && this.reaches(d, id)) throw new Error(`${id} → ${d} would create a dependency cycle.`);
    }
    return out;
  }

  private reaches(from: string, to: string, seen = new Set<string>()): boolean {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return this.depsOf(from).some((d) => this.reaches(d, to, seen));
  }

  private validateAssignee(handle: string | null | undefined): string | null {
    if (!handle) return null;
    const s = this.team.get(handle);
    if (!s) throw new Error(`No specialist @${handle.replace(/^@/, "")}. Run \`bb bbot team\` to see the team.`);
    if (!s.enabled) throw new Error(`@${s.handle} is disabled.`);
    if (UNASSIGNABLE.has(s.handle)) throw new Error(`@${s.handle} is never assigned work; it reviews finished jobs and oversees the team.`);
    return s.handle;
  }

  /** Ids are never reused, even after a delete. */
  private nextSeq(): number {
    const row = this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES ('seq', (SELECT COALESCE(MAX(seq), 0) + 1 FROM tasks))
         ON CONFLICT(key) DO UPDATE SET value = MAX(value, (SELECT COALESCE(MAX(seq), 0) FROM tasks)) + 1
         RETURNING value`,
      )
      .get() as { value: number };
    return row.value;
  }

  /** The plan is the goal's parent task. Attach existing jobs without touching their threads or watchers. */
  ensureGoalPlan(goalId: number): Task {
    return this.db.transaction(() => {
      const goal = this.team.goalById(goalId);
      if (goal.status !== "open") throw new Error(`O-${goalId} is ${goal.status}.`);
      let id = goal.planTaskId;
      if (!id) {
        id = this.freeName(`o-${goalId}`);
        const now = Date.now();
        this.db.prepare(`INSERT INTO tasks
          (id, seq, kind, title, status, priority, review_mode, position, created_at, updated_at, goal_id)
          VALUES (?, ?, 'goal', ?, 'backlog', 'normal', 'agent', ?, ?, ?, ?)`)
          .run(id, this.nextSeq(), goal.title ?? goal.text, this.endPosition("backlog"), now, now, goalId);
        this.db.prepare(`UPDATE goals SET plan_task_id = ? WHERE id = ?`).run(id, goalId);
      }
      this.syncGoalPlan(goal, id);
      // Preserve historical jobs and all active worker, review and watch IDs.
      this.db.prepare(`UPDATE tasks SET parent_id = ? WHERE kind = 'task' AND goal_id = ? AND parent_id IS NOT ?`)
        .run(id, goalId, id);
      return this.require(id);
    })();
  }

  attachGoalLead(goalId: number, threadId: string, fromGoalId: number, actor: string, brief: boolean): Task {
    const result = this.db.transaction(() => {
      const plan = this.ensureGoalPlan(goalId);
      if (brief) {
        this.setStatus(plan.id, "running", actor, `Reused lead from O-${fromGoalId}`, {
          thread_id: threadId,
          started_at: Date.now(),
        });
      } else {
        this.set(plan.id, { thread_id: threadId });
        if (plan.status === "ready") this.setStatus(plan.id, "backlog", actor, "Lead opened without a goal brief");
      }
      this.log(plan.id, "system", "thread", `Reused lead thread ${threadId} from O-${fromGoalId}`);
      return this.require(plan.id);
    })();
    this.changed();
    return result;
  }

  private syncGoalPlan(goal: Goal, id: string) {
    const title = goal.title ?? goal.text;
    const brief = [goal.text, goal.criteria ? `Done when:\n${goal.criteria}` : ""].filter(Boolean).join("\n\n");
    this.db.prepare(`UPDATE tasks SET title = ?, brief = ?, level = ?, goal_id = ? WHERE id = ?`)
      .run(title, brief, goal.level, goal.id, id);
  }

  closeGoal(goalId: number, status: "met" | "dropped", note: string | null, actor: string): Goal {
    const goal = this.team.goalById(goalId);
    if (goal.status !== "open") throw new Error(`O-${goalId} is already ${goal.status}.`);
    const result = this.db.transaction(() => {
      const saved = this.team.setGoal(goalId, status, note);
      if (goal.planTaskId) {
        this.setStatus(goal.planTaskId, status === "met" ? "done" : "cancelled", actor,
          status === "met" ? "Goal signed off" : "User dropped the goal", note ? { summary: note } : {});
      }
      return saved;
    })();
    this.changed();
    return result;
  }

  reopenGoal(goalId: number, note: string, actor: string, requestedAt = Date.now()): Goal {
    const goal = this.team.goalById(goalId);
    if (goal.status === "open") throw new Error(`O-${goalId} is already open.`);
    const reason = note.trim();
    if (!reason) throw new Error("Provide the user's words in --note.");
    const priorStatus = goal.status;
    const priorNote = goal.note;
    const leadTakenBy = goal.leadThreadId ? this.team.goalForThread(goal.leadThreadId) : null;
    const detachLead = !!leadTakenBy && leadTakenBy.id !== goalId && leadTakenBy.status === "open";
    const result = this.db.transaction(() => {
      this.team.setGoal(goalId, "open", null, Math.max(goal.createdAt, requestedAt));
      const plan = this.ensureGoalPlan(goalId);
      const activityNote = `Reopened from ${priorStatus}: ${reason}${priorNote ? ` (prior ${priorStatus} note: ${priorNote})` : ""}${detachLead ? ` (lead moved to O-${leadTakenBy.id})` : ""}`;
      this.setStatus(plan.id, "running", actor, activityNote, {
        ...(detachLead ? { thread_id: null } : {}),
        summary: null,
        user_outcome: null,
        reviewer_thread_id: null,
        attention: null,
      });
      return this.team.goalById(goalId);
    })();
    this.changed();
    return result;
  }

  // CLI and RPC share this boundary. Never reuse a previous pin's reason for a new choice.
  private jobPin(input: Partial<TaskInput>, current?: Task) {
    const requested = input.harness;
    const harness = requested === undefined ? current?.harness ?? null
      : requested ? this.team.resolveHarnessOverride(requested).name : null;
    const reason = input.harnessReason === undefined && requested === undefined
      ? current?.harnessReason ?? null : input.harnessReason?.trim() || null;
    if (!harness) {
      if (reason) throw new PluginCliError("A --harness-reason needs a harness pin.", { code: "invalid_value" });
      return { harness: null, harness_reason: null };
    }
    const standard = (input.kind ?? current?.kind) === "task" && (input.level ?? current?.level ?? "standard") === "standard";
    // Capabilities are free text. Reject empty answers, placeholders and profile names alone.
    const placeholder = /^(?:n\/?a|none|tbd|test|preference|default|(?:just )?because|unknown|better|faster|no reason)[.!]?$/i;
    if (standard && (!reason || reason.length < 2 || !/\p{L}/u.test(reason) || placeholder.test(reason)
        || /^(?:i |we )?prefer\b/i.test(reason)
        || [harness, requested].some(name => name?.toLowerCase() === reason.toLowerCase()))) {
      throw new PluginCliError("Standard jobs draw at random. For a pin, supply --harness-reason naming the capability the drawn harness lacks.", {
        code: "harness_reason_required",
        hint: 'For example, --harness-reason "access to the issue tracker".',
      });
    }
    if (reason && reason.length > 1000) throw new PluginCliError("--harness-reason must be at most 1000 characters.", { code: "invalid_value" });
    return { harness, harness_reason: reason };
  }

  async create(input: TaskInput & { start?: boolean; projectId?: string | null }, actor: string): Promise<Task> {
    if (input.kind !== "task") throw new Error("Create a goal with `bb bbot goal add`.");
    const lookup = this.readableLookup();
    assertReadableText(input.title, "Task title", lookup);
    if (input.userIntro?.trim()) assertReadableText(input.userIntro, "--for-user", lookup);
    const pin = this.jobPin(input);
    const parent = input.parentId ? this.require(input.parentId) : null;
    const goalId = input.goalId ?? parent?.goalId ?? null;
    const parentId = goalId !== null ? this.ensureGoalPlan(goalId).id : parent?.id ?? null;
    if (parentId && !this.row(parentId)) throw new Error(`Parent ${parentId} does not exist.`);
    const deps = this.validateDeps(null, input.dependsOn);
    const assignee = this.validateAssignee(input.assignee);
    const seq = this.nextSeq();
    const id = this.freeName(input.name ? validName(input.name, lookup) : nameFromTitle(input.title));
    assertReadableText(id, "Task name", lookup, { slugStyle: true });
    const now = Date.now();
    const status: TaskStatus = input.status === "running" || input.start ? "ready" : input.status;
    const projectId = input.projectId ?? (parentId ? this.row(parentId)?.project_id : null) ?? (await this.config.projectId());
    this.db
      .prepare(
        `INSERT INTO tasks (id, seq, kind, project_id, title, brief, status, priority, labels, parent_id, assignee, harness, review_mode,
          provider_id, model, position, created_at, updated_at, level, user_intro, goal_id, requester, hard_reason, harness_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        seq,
        input.kind,
        projectId,
        input.title.trim(),
        input.brief,
        status,
        "normal",
        JSON.stringify(input.labels),
        parentId,
        assignee,
        pin.harness,
        input.reviewMode,
        input.providerId || null,
        input.model || null,
        this.endPosition(status),
        now,
        now,
        input.level ?? null,
        input.userIntro?.trim() || null,
        goalId,
        this.requesterFor(actor),
        input.hardReason?.trim() || null,
        pin.harness_reason,
      );
    for (const d of deps) this.db.prepare(`INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)`).run(id, d);
    this.log(
      id,
      actor,
      "created",
      `Created${assignee ? ` for @${assignee}` : ""}${parentId ? ` under ${parentId}` : ""}${deps.length ? `, after ${deps.join(", ")}` : ""}`,
    );
    if (input.hardReason?.trim()) {
      this.log(id, actor, "level", `Hard tier authorized by user: "${clip(input.hardReason.trim(), 400)}"`);
    }
    if (parentId && goalId !== null) this.startGoalWork(parentId, actor);
    this.changed();
    if (input.start || input.status === "running") {
      // Unfinished dependencies or a full member limit keep the job in Ready; the dispatcher starts it when clear.
      const created = this.require(id);
      if (created.blockedBy.length) {
        this.log(id, "system", "queued", `Queued: waiting on ${created.blockedBy.join(", ")}`);
        return created;
      }
      if (this.atLimit(created)) {
        this.log(id, "system", "queued", `Queued: ${created.assignee ? `@${created.assignee}` : "unassigned work"} is at its limit of jobs at once`);
        return created;
      }
      return this.start(id, actor);
    }
    if (status === "ready") void this.dispatch();
    return this.require(id);
  }

  async update(id: string, patch: Partial<TaskInput>, actor: string): Promise<Task> {
    const t = this.require(id);
    const lookup = this.readableLookup();
    if (patch.title !== undefined) assertReadableText(patch.title, "Task title", lookup);
    if (patch.userIntro?.trim()) assertReadableText(patch.userIntro, "--for-user", lookup);
    if (patch.userOutcome?.trim()) assertReadableText(patch.userOutcome, "--outcome-for-user", lookup);
    const fields: Partial<Record<keyof Row, unknown>> = {};
    if (patch.title !== undefined) fields.title = patch.title.trim();
    if (patch.brief !== undefined) fields.brief = patch.brief;
    if (patch.labels !== undefined) fields.labels = JSON.stringify(patch.labels);
    if (patch.reviewMode !== undefined) fields.review_mode = patch.reviewMode;
    if (patch.providerId !== undefined) fields.provider_id = patch.providerId || null;
    if (patch.model !== undefined) fields.model = patch.model || null;
    if (patch.kind !== undefined) fields.kind = patch.kind;
    if (patch.assignee !== undefined) fields.assignee = this.validateAssignee(patch.assignee);
    if (patch.harness !== undefined || patch.harnessReason !== undefined || patch.level !== undefined || patch.kind !== undefined) {
      Object.assign(fields, this.jobPin(patch, t));
    }
    if (patch.level !== undefined) fields.level = patch.level;
    if (patch.hardReason !== undefined) fields.hard_reason = patch.hardReason?.trim() || null;
    if (patch.userIntro !== undefined) fields.user_intro = patch.userIntro?.trim() || null;
    if (patch.userOutcome !== undefined) fields.user_outcome = patch.userOutcome?.trim() || null;
    if (patch.goalId !== undefined) {
      if (t.kind !== "task") throw new Error("Update the goal with `bb bbot goal edit`.");
      fields.goal_id = patch.goalId;
      fields.parent_id = patch.goalId === null ? null : this.ensureGoalPlan(patch.goalId).id;
    }
    if (patch.parentId !== undefined) {
      const p = patch.parentId ? this.resolveId(patch.parentId) : null;
      if (p === t.id) throw new Error("A task cannot be its own parent.");
      const parent = p ? this.require(p) : null;
      if (parent?.goalId != null) {
        fields.goal_id = parent.goalId;
        fields.parent_id = this.ensureGoalPlan(parent.goalId).id;
      } else if (patch.goalId === undefined) {
        fields.parent_id = p;
        fields.goal_id = null;
      }
    }
    if (Object.keys(fields).length) this.set(t.id, fields);
    if ("goal_id" in fields) {
      if (t.goalId != null) this.team.syncGoalCapacity(t.goalId);
      if (typeof fields.goal_id === "number" && fields.goal_id !== t.goalId) this.team.syncGoalCapacity(fields.goal_id);
    }
    if (patch.dependsOn !== undefined) {
      const deps = this.validateDeps(t.id, patch.dependsOn);
      this.db.prepare(`DELETE FROM task_deps WHERE task_id = ?`).run(t.id);
      for (const d of deps) this.db.prepare(`INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)`).run(t.id, d);
    }
    const changedKeys = Object.keys(patch).filter((k) => k !== "status");
    if (changedKeys.length) this.log(t.id, actor, "edit", `Edited ${changedKeys.join(", ")}`);
    if (patch.status !== undefined && patch.status !== t.status) return this.move(t.id, patch.status, null, actor);
    this.changed();
    void this.dispatch();
    return this.require(t.id);
  }

  /** Drag-and-drop or explicit move. Side effects follow the target column. */
  async move(id: string, status: TaskStatus, beforeId: string | null, actor: string): Promise<Task> {
    const t = this.require(id);
    if (t.kind === "goal" && t.goalId !== null && this.team.goalById(t.goalId).planTaskId === t.id)
      throw new Error("Manage this goal with `bb bbot goal`.");
    if (status === "running" && t.status !== "running") return this.start(t.id, actor);
    if (status === "done" && t.status !== "done") {
      await this.stopThreads(t);
      this.finish(t.id, actor, "Marked done");
    } else if (status === "cancelled" && t.status !== "cancelled") {
      await this.stopThreads(t);
      this.setStatus(t.id, "cancelled", actor);
      this.escalate(this.require(t.id), "was cancelled.", { exceptActor: actor });
    } else if (status === "review" && t.status !== "review") {
      // A manual move to Review asks for the user's own decision.
      this.setStatus(t.id, "review", actor, "Moved to Review for the user's decision", { review_mode: "human" });
    } else if (status !== t.status) {
      if (t.status === "review") await this.retireReviewer(t);
      this.setStatus(t.id, status, actor);
    }
    const before = beforeId ? this.row(beforeId) : undefined;
    if (before && before.status === status && before.id !== t.id) {
      const prev = this.db
        .prepare(`SELECT MAX(position) p FROM tasks WHERE status = ? AND position < ? AND id != ?`)
        .get(status, before.position, t.id) as { p: number | null };
      this.set(t.id, { position: prev.p === null ? before.position - 1 : (prev.p + before.position) / 2 });
    } else if (!beforeId && status === t.status) {
      this.set(t.id, { position: this.endPosition(status, t.id) });
    }
    this.changed();
    void this.dispatch();
    return this.require(t.id);
  }

  async delete(id: string, actor: string): Promise<void> {
    const t = this.require(id);
    if (t.kind === "goal" && t.goalId !== null && this.team.goalById(t.goalId).planTaskId === t.id)
      throw new Error("Manage this goal with `bb bbot goal`.");
    await this.stopThreads(t);
    this.closeOut(t.id, "Job deleted");
    this.db.prepare(`DELETE FROM task_deps WHERE task_id = ? OR depends_on = ?`).run(t.id, t.id);
    this.db.prepare(`UPDATE tasks SET parent_id = NULL WHERE parent_id = ?`).run(t.id);
    this.db.prepare(`DELETE FROM task_activity WHERE task_id = ?`).run(t.id);
    this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(t.id);
    this.db.prepare(`DELETE FROM task_alias WHERE new = ?`).run(t.id);
    this.bb.log.info(`task ${t.id} deleted by ${actor}`);
    this.changed();
  }

  // ------------------------------------------------------------ agents

  private async resolveProject(t: Task): Promise<string> {
    const projectId = this.row(t.id)?.project_id ?? (await this.config.projectId());
    if (!projectId) throw new Error("No bb project found for agent threads. Add a Workspace project in bb.");
    return projectId;
  }

  /** The title a replacement thread keeps: the old thread's own, which the user may have chosen. */
  async threadTitle(threadId: string): Promise<string | null> {
    const old = await this.bb.sdk.threads.get({ threadId }).catch((e: { status?: number }) => {
      if (e.status === 404) return null;
      throw e;
    });
    return old?.title || null;
  }

  private async threadTitleFor(t: Task, role: "worker" | "reviewer" | "coordinator"): Promise<string> {
    const kept = role !== "reviewer" && t.threadId && (await this.threadTitle(t.threadId));
    if (kept) return kept;
    const base = t.kind === "goal" && t.goalId !== null ? this.team.goalById(t.goalId).leadTitle : t.id;
    const title = role === "reviewer" ? `review · ${base}` : base;
    assertReadableText(title, "Job thread title", this.readableLookup(), { slugStyle: true });
    return title;
  }

  private async spawn(t: Task, role: "worker" | "reviewer" | "coordinator", prompt: string, chainOverride?: (string | null)[]): Promise<string> {
    const threadTitle = await this.threadTitleFor(t, role);
    const projectId = await this.resolveProject(t);
    const spec = this.team.get(t.assignee);
    const critic = this.team.get(CRITIC);
    const available = await this.config.availableProviders();
    // Review at the job's tier at launch, including any automatic step-up.
    const level = role === "reviewer" ? this.reviewLevel(t) : t.level ?? "standard";
    // Standard and light draws skip profiles marked not working; an explicit job or member harness is used as chosen.
    let drawn = role === "coordinator" ? null : chainOverride ?? this.levelChain(level, available);
    const explicit = role === "worker" && !chainOverride && Boolean(t.harness || spec?.harness);
    let gatedDraw = false;
    if (drawn && !explicit && level !== "hard" && this.config.harnessGate) {
      const gated = await this.config.harnessGate(drawn);
      gatedDraw = gated.chain !== drawn;
      drawn = gated.chain;
      if (gated.note) this.log(t.id, "system", "harness", gated.note);
    }
    const chain = role === "coordinator"
      ? chainOverride ?? [t.harness, this.team.roleHarness("leads"), this.team.roleHarness("user-facing"), this.team.roleHarness("default")]
      : role === "worker" && !chainOverride
        ? [t.harness, spec?.harness, ...(drawn ?? [])]
        : drawn ?? [];
    // A provider switch must land on the requested profile or keep the existing lead.
    // A health-checked draw never falls back to an unchecked default.
    const allowFallback = role !== "reviewer" && level !== "hard" && !(role === "coordinator" && chainOverride) && !gatedDraw;
    const { harness, note } = this.team.resolveHarness(chain, available, allowFallback);
    if (note) this.log(t.id, "system", "harness", note);
    const parent = t.parentId ? this.row(t.parentId) : undefined;
    // Jobs nest under their specialist's desk. The board routes their notices,
    // so bb's parent reports are off.
    // Review threads are @critic's: they nest under its desk.
    const owner = role === "reviewer" ? critic : spec;
    const deskLive = owner?.deskThreadId ? await this.threadState(owner.deskThreadId) : null;
    const desk = deskLive && !deskLive.archived ? owner?.deskThreadId : null;
    const nestUnder = role === "coordinator" ? null : (desk ?? (parent?.goal_id == null ? parent?.thread_id : null));
    const thread = await this.bb.sdk.threads.spawn({
      projectId,
      environment: { type: "project-default" },
      ...(role === "coordinator" && t.goalId !== null
        ? { input: [{ type: "text" as const, text: prompt, mentions: [], visibility: "agent-only" as const }] }
        : { prompt }),
      // Short sidebar titles: the job's name (it nests under its member's desk).
      title: threadTitle,
      ...(role === "coordinator" ? { pinned: false } : {}),
      ...(harness.providerId ? { providerId: harness.providerId } : {}),
      ...(harness.model ? { model: harness.model } : {}),
      ...(harness.reasoningLevel ? { reasoningLevel: harness.reasoningLevel } : {}),
      ...(harness.sessionOptions ? { sessionOptions: harness.sessionOptions } : {}),
      ...(nestUnder ? { parentThreadId: nestUnder, parentNotifications: "off" as const } : {}),
      permissionMode: "full",
      pluginMetadata: { taskId: t.id, role },
    });
    this.log(t.id, "system", "harness", `${role} on ${harness.name ?? "bb default"}${harness.model ? ` (${harness.model})` : ""}${role === "worker" ? ` · tier ${level}` : ""}`);
    if (role === "worker") {
      this.set(t.id, { worker_provider: harness.providerId ?? null, worker_level: level, worker_harness: harness.name ?? null });
    }
    return thread.id;
  }

  /**
   * Escalation: a job that fails at light moves to standard; at standard it
   * re-draws a different standard profile once, then stays standard (never
   * auto-escalates to hard, since hard requires the user's explicit instruction).
   */
  private readonly stepping = new Set<string>();

  /** A tier's harness chain (random draw for standard; light falls back to standard, never hard). */
  private levelChain(level: Level, available: Set<string>, exclude: string[] = []): (string | null)[] {
    if (level === "light") return [this.team.levelHarness("light"), ...this.team.drawStandardHarness(available, exclude)];
    if (level === "standard") return this.team.drawStandardHarness(available, exclude);
    return [this.team.levelHarness("hard")];
  }

  private reviewLevel(t: Task): Level {
    const row = this.row(t.id);
    return toLevel(row?.worker_level) ?? t.level ?? "standard";
  }

  /** The harness profile a job's worker or reviewer thread was started on, if known. */
  harnessOfThread(threadId: string): string | null {
    const hit = this.forThread(threadId);
    if (!hit || hit.role === "coordinator") return null;
    if (hit.role === "worker") return this.row(hit.task.id)?.worker_harness ?? null;
    const r = this.db
      .prepare(`SELECT text FROM task_activity WHERE task_id = ? AND kind = 'harness' AND text LIKE 'reviewer on %' ORDER BY id DESC LIMIT 1`)
      .get(hit.task.id) as { text: string } | undefined;
    return (r && /^reviewer on ([^\s(]+)/.exec(r.text)?.[1]) || null;
  }

  private triedWorkerHarnesses(taskId: string, current: string | null): string[] {
    const seen = new Set<string>();
    if (current) seen.add(current);
    const rows = this.db
      .prepare(`SELECT text FROM task_activity WHERE task_id = ? AND kind = 'harness' AND text LIKE 'worker on %'`)
      .all(taskId) as { text: string }[];
    for (const r of rows) {
      const m = /^worker on ([^\s(]+)/.exec(r.text);
      if (m?.[1]) seen.add(m[1]);
    }
    return [...seen];
  }

  private async stepUp(t: Task, reason: string): Promise<boolean> {
    if (t.kind !== "task") return false;
    // Another handler is already moving this job up: treat it as handled.
    if (this.stepping.has(t.id)) return true;
    const row = this.row(t.id);
    if (!row) return false;
    const cur = toLevel(row.worker_level) ?? t.level ?? "standard";
    if (cur === "hard") return false;
    const next = "standard";
    const isRedraw = cur === "standard" && !row.harness;
    if (cur === "light") {
      if ((row.step_ups ?? 0) >= 2) return false;
    } else {
      // Allow one fresh standard worker, including a restart on an explicit profile.
      const alreadyRestarted = (this.db
        .prepare(`SELECT COUNT(*) n FROM task_activity WHERE task_id = ? AND kind = 'level' AND text LIKE 'Stepped up standard → standard%'`)
        .get(t.id) as { n: number }).n;
      if (alreadyRestarted >= 1) return false;
    }
    const old = t.threadId;
    this.stepping.add(t.id);
    try {
      const available = await this.config.availableProviders();
      let chain: (string | null)[];
      if (row.harness) {
        // A job override may supply required tools. Refuse an unavailable override
        // before spawn can fall back to the default provider.
        chain = [row.harness];
        this.team.resolveHarness(chain, available, false);
      } else {
        const tried = this.triedWorkerHarnesses(t.id, row.worker_harness);
        chain = this.levelChain(next, available, tried);
        if (isRedraw && !chain.some((name) => name && !tried.includes(name))) return false;
      }
      const fresh: Task = { ...t, level: next, harness: row.harness };
      const history = this.reviewHistory(t.id);
      const shownAnswers = new Set<string>();
      for (const r of history) {
        for (const a of r.answers) {
          if (a.startsWith("Submitted summary: ")) shownAnswers.add(a.slice("Submitted summary: ".length));
        }
      }
      const reviewBlock = history.length > 0
        ? `### Open review findings and earlier worker answers\n${this.formatReviewRounds(history, "####", { markLatestOpen: true })}`
        : "";
      const stateBlock = await this.oldThreadState(t, row, old, shownAnswers);
      const handoff = [
        this.team.tpl("Step-up handoff", { from: cur, reason: clip(reason, 2500), thread: old ?? "(none)" }),
        reviewBlock,
        stateBlock,
      ]
        .filter(Boolean)
        .join("\n\n");
      const threadId = await this.spawn(
        fresh,
        "worker",
        `${this.workerPrompt(fresh)}\n\n## Earlier attempt\n${handoff}`,
        chain,
      );
      const latest = this.row(t.id);
      if (!latest || latest.thread_id !== old || latest.harness !== row.harness || latest.status !== t.status || latest.attention !== t.attention) {
        // A command changed the job while the replacement started.
        // Keep the current decision and discard the replacement.
        await this.bb.sdk.threads.archive({ threadId }).catch(() => undefined);
        return true;
      }
      const drawn = latest.worker_harness;
      if (row.harness && drawn !== row.harness) {
        // Provider availability can change between the check and launch.
        this.set(t.id, { worker_harness: row.worker_harness, worker_provider: row.worker_provider, worker_level: row.worker_level });
        await this.bb.sdk.threads.stop({ threadId }).catch(() => undefined);
        await this.bb.sdk.threads.archive({ threadId }).catch(() => undefined);
        throw new Error(`The replacement could not use the requested profile ${row.harness}.`);
      }
      if (old) this.team.remapThread(old, threadId);
      this.set(t.id, { level: next, step_ups: (row.step_ups ?? 0) + 1 });
      this.log(
        t.id,
        "system",
        "level",
        isRedraw
          ? `Stepped up standard → standard (re-drew ${drawn ?? "another profile"}): ${clip(reason, 1500)}`
          : `Stepped up ${cur} → ${next}${drawn ? ` (${drawn})` : ""}: ${clip(reason, 1500)}`,
      );
      this.setStatus(t.id, "running", "system", isRedraw ? `Re-drawn at the standard tier (${drawn ?? "new profile"})` : `Restarted at the ${next} tier`, { thread_id: threadId, silent_stops: 0, summary: null, started_at: t.startedAt ?? Date.now() });
      if (old) {
        await this.bb.sdk.threads.stop({ threadId: old }).catch(() => undefined);
        await this.bb.sdk.threads.archive({ threadId: old }).catch(() => undefined);
      }
      const update = row.harness
        ? `restarted at the ${next} tier on the requested profile (${row.harness}) because ${clip(reason, 400)}`
        : isRedraw
          ? `re-drew a different standard profile${drawn ? ` (${drawn})` : ""} (a fresh agent took over) because ${clip(reason, 400)}`
          : `moved up from the ${cur} to the ${next} tier${drawn ? ` (${drawn})` : ""} (a fresh agent took over) because ${clip(reason, 400)}`;
      this.escalate(this.require(t.id), update);
      this.changed();
      return true;
    } catch (e) {
      this.log(t.id, "system", "level", `Could not restart at the ${next} tier: ${clip(String(e), 400)}`);
      return false;
    } finally {
      this.stepping.delete(t.id);
    }
  }

  private canResume(t: Task): boolean {
    const current = this.row(t.id);
    if (!current || current.thread_id !== t.threadId) return false;
    // A silent stop can land while the message is delivered; the message still wakes the worker.
    // An explicit blocker or completion written meanwhile fails both checks and is kept.
    if (runningAfterSilentStops(current) || needsFollowUp(current)) return true;
    return t.status !== "running" && current.status === t.status && current.attention === t.attention;
  }

  /**
   * Start (or resume) the task's agent now. With `expect`, only start if the
   * task is still in one of those statuses (the dispatcher's re-check).
   */
  async start(id: string, actor: string, expect?: TaskStatus[]): Promise<Task> {
    const key = this.resolveId(id);
    if (this.starting.has(key)) return this.require(key);
    this.starting.add(key);
    try {
      const t = this.require(key);
      if (expect && !expect.includes(t.status)) return t;
      if (t.kind === "goal") return await this.plan(t.id, actor);
      if (t.status === "done" || t.status === "cancelled") throw new Error(`${t.id} is ${STATUS_LABEL[t.status]}; move it back to Ready first.`);
      if (t.blockedBy.length) throw new Error(`${t.id} waits for ${t.blockedBy.join(", ")}; it starts once they finish.`);
      if (t.status === "running" && !runningAfterSilentStops(this.row(t.id))) return t;
      if (t.status === "review") await this.retireReviewer(t);
      if (t.threadId) {
        const live = await this.threadState(t.threadId);
        if (live && !live.archived) {
          if (live.status !== "active" && live.status !== "starting")
            await this.send(t.threadId, `[bbot] ${this.team.tpl("Continue", { task: t.id })}${t.attention ? ` It was paused: ${t.attention}` : ""}`);
          if (this.canResume(t))
            this.setStatus(t.id, "running", actor, "Resumed its agent thread", { started_at: t.startedAt ?? Date.now() });
          this.changed();
          return this.require(t.id);
        }
      }
      const threadId = await this.spawn(t, "worker", this.workerPrompt(t));
      if (t.threadId) this.team.remapThread(t.threadId, threadId);
      this.setStatus(t.id, "running", actor, `Agent started${t.assignee ? ` (@${t.assignee})` : ""}`, {
        thread_id: threadId,
        started_at: Date.now(),
        summary: null,
      });
      this.log(t.id, "system", "thread", `Worker thread ${threadId}`);
      this.changed();
      return this.require(t.id);
    } finally {
      this.starting.delete(key);
    }
  }

  private isThreadIdle(live: { archivedAt: number | null; deletedAt: number | null; status: string; queuedMessageCount?: number } | null | undefined): boolean {
    return Boolean(live && live.archivedAt === null && live.deletedAt === null && live.status === "idle" && !live.queuedMessageCount);
  }

  private async applyHarnessInPlace(threadId: string, providerId: string, profile: Harness): Promise<boolean> {
    if (providerId !== profile.providerId || !profile.model || !profile.reasoningLevel) return false;
    await this.bb.sdk.threads.update({ threadId, model: profile.model, reasoningLevel: profile.reasoningLevel });
    return true;
  }

  private jobMoveForRow(r: Row):
    | { kind: "same_provider"; target: string; profile: Harness; current: string | null }
    | { kind: "cross_provider"; target: string; profile: Harness; current: string | null; currentProvider: string }
    | null {
    if (r.kind !== "task" || !r.thread_id || r.status === "done" || r.status === "cancelled") return null;
    const current = r.worker_harness ?? null;
    const currentProvider = r.worker_provider ?? (current ? this.team.harness(current)?.providerId ?? null : null);
    const stale = this.team.flag(`jobStale:${r.id}`);
    const level = toLevel(r.level) ?? "standard";

    let target: string | null = null;
    if (r.harness) {
      target = r.harness;
    } else {
      const specHarness = r.assignee ? this.team.get(r.assignee)?.harness ?? null : null;
      if (specHarness) {
        target = specHarness;
      } else if (level === "standard") {
        const pool = this.team.standardPool();
        if (current && pool.includes(current)) {
          if (!stale) return null;
          target = current;
        } else {
          const same = currentProvider ? pool.find((n) => this.team.harness(n)?.providerId === currentProvider) : undefined;
          target = same ?? pool[0] ?? null;
        }
      } else {
        target = this.team.levelHarness(level);
      }
    }

    if (!target || (target === current && !stale)) return null;
    const profile = this.team.harness(target);
    if (!profile) return null;
    if (currentProvider && currentProvider === profile.providerId && profile.model && profile.reasoningLevel) {
      return { kind: "same_provider", target, profile, current };
    }
    if (currentProvider && currentProvider !== profile.providerId) {
      return { kind: "cross_provider", target, profile, current, currentProvider };
    }
    return null;
  }

  private recordWorkerHarness(taskId: string, threadId: string, target: string, profile: Harness, level: Level, updated: boolean) {
    this.set(taskId, { worker_harness: target, worker_provider: profile.providerId, worker_level: level });
    this.team.setFlag(`jobStale:${taskId}`, false);
    this.log(taskId, "system", "harness", updated ? `Worker ${threadId} moved to ${target}` : `Worker ${threadId} confirmed on ${target}`);
    this.changed();
  }

  /** Apply a live job's same-provider harness change in place once its thread is idle with an empty queue. */
  async moveJob(id: string): Promise<
    | { outcome: "none" }
    | { outcome: "moved" | "pending"; target: string; profile: Harness; current: string | null }
    | { outcome: "cross_provider"; target: string; profile: Harness; current: string | null; currentProvider: string }
  > {
    const key = this.resolveId(id);
    const row = this.row(key);
    if (!row || row.kind !== "task" || !row.thread_id || row.status === "done" || row.status === "cancelled") {
      if (this.team.flag(`jobStale:${key}`)) this.team.setFlag(`jobStale:${key}`, false);
      return { outcome: "none" };
    }
    const threadId = row.thread_id;
    let move = this.jobMoveForRow(row);
    const thread = await this.bb.sdk.threads.get({ threadId }).catch(() => null);
    if (thread && !row.worker_provider) {
      this.set(row.id, { worker_provider: thread.providerId });
      move = this.jobMoveForRow(this.row(row.id) as Row);
    }
    if (!move) {
      if (this.team.flag(`jobStale:${row.id}`)) this.team.setFlag(`jobStale:${row.id}`, false);
      return { outcome: "none" };
    }
    if (move.kind === "cross_provider") {
      if (this.team.flag(`jobStale:${row.id}`)) this.team.setFlag(`jobStale:${row.id}`, false);
      return { outcome: "cross_provider", target: move.target, profile: move.profile, current: move.current, currentProvider: move.currentProvider };
    }
    if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) {
      return { outcome: "pending", target: move.target, profile: move.profile, current: move.current };
    }
    if (thread.providerId !== move.profile.providerId) {
      this.set(row.id, { worker_provider: thread.providerId });
      if (this.team.flag(`jobStale:${row.id}`)) this.team.setFlag(`jobStale:${row.id}`, false);
      return { outcome: "cross_provider", target: move.target, profile: move.profile, current: move.current, currentProvider: thread.providerId };
    }
    const opts = await this.bb.sdk.threads.defaultExecutionOptions?.({ threadId }).catch(() => null);
    if (opts && opts.model === move.profile.model && opts.reasoningLevel === move.profile.reasoningLevel) {
      this.recordWorkerHarness(row.id, threadId, move.target, move.profile, toLevel(row.level) ?? "standard", false);
      return { outcome: "moved", target: move.target, profile: move.profile, current: move.current };
    }
    if (!this.isThreadIdle(thread)) {
      return { outcome: "pending", target: move.target, profile: move.profile, current: move.current };
    }
    const latest = this.row(row.id);
    if (!latest || latest.thread_id !== threadId) return { outcome: "none" };
    const latestMove = this.jobMoveForRow(latest);
    if (!latestMove || latestMove.kind !== "same_provider" || latestMove.target !== move.target) return { outcome: "none" };
    if (!(await this.applyHarnessInPlace(threadId, thread.providerId, move.profile))) {
      return { outcome: "cross_provider", target: move.target, profile: move.profile, current: move.current, currentProvider: thread.providerId };
    }
    this.recordWorkerHarness(row.id, threadId, move.target, move.profile, toLevel(latest.level) ?? "standard", true);
    return { outcome: "moved", target: move.target, profile: move.profile, current: move.current };
  }

  /** BB can update model and reasoning in place, but a provider change needs a new thread. */
  async moveLead(threadId: string, handoff: () => Promise<string>): Promise<string> {
    const key = `leadStale:${threadId}`;
    const goal = this.team.goalForThread(threadId);
    if (!goal?.planTaskId || !this.team.goalTakesMessages(goal) || !this.team.flag(key)) return threadId;
    const plan = this.require(goal.planTaskId);
    const target = this.team.effectiveLeadHarness();
    if (plan.harness || !target) {
      this.team.setFlag(key, false);
      return threadId;
    }
    const profile = this.team.requireHarness(target);
    const idleLead = async () => {
      const live = await this.bb.sdk.threads.get({ threadId });
      const latest = this.team.goalById(goal.id);
      if (!this.isThreadIdle(live)) return null;
      if (latest.leadThreadId !== threadId || !this.team.goalTakesMessages(latest)) return null;
      if (this.team.effectiveLeadHarness() !== target || this.require(plan.id).harness) return null;
      return live;
    };
    const live = await idleLead();
    if (!live) return threadId;
    let next = threadId;
    if (await this.applyHarnessInPlace(threadId, live.providerId, profile)) {
      // Updated model and reasoning in place.
    } else {
      const note = await handoff();
      if (!(await idleLead())) return threadId;
      next = await this.spawn(plan, "coordinator", note, [target]);
      // A message or a newer selection may have arrived while the replacement launched.
      if (!(await idleLead())) {
        await this.bb.sdk.threads.archive({ threadId: next });
        return threadId;
      }
      this.db.transaction(() => {
        this.db.prepare(`UPDATE tasks SET thread_id = ? WHERE kind = 'goal' AND thread_id = ?`).run(next, threadId);
        this.set(plan.id, { thread_id: next });
        this.team.remapThread(threadId, next);
      })();
      await this.bb.sdk.threads.archive({ threadId }).catch((e) => this.bb.log.warn(`archive ${threadId}: ${String(e)}`));
    }
    if (this.team.effectiveLeadHarness() === target) this.team.setFlag(key, false);
    this.log(plan.id, "system", "harness", `Lead ${next} moved to ${target}`);
    this.changed();
    return next;
  }

  /** Start a coordinator agent for a goal. Explicit starts brief a persistent lead; passive opens do not. */
  async plan(id: string, actor: string, brief = actor !== "system" && actor !== "dispatcher"): Promise<Task> {
    const key = `plan:${this.resolveId(id)}`;
    if (this.starting.has(key)) return this.require(id);
    this.starting.add(key);
    try {
      return await this.planOnce(id, actor, brief);
    } finally {
      this.starting.delete(key);
    }
  }

  private async planOnce(id: string, actor: string, brief: boolean): Promise<Task> {
    const t = this.require(id);
    if (t.kind !== "goal") throw new Error(`${t.id} is a job. Use \`bb bbot start ${t.id}\`.`);
    const goal = t.goalId === null ? null : this.team.goalById(t.goalId);
    if (goal && goal.planTaskId !== t.id)
      throw new Error(`Use \`bb bbot goal lead O-${t.goalId}\` to open the lead.`);
    if (t.status === "done" || t.status === "cancelled") throw new Error(`${t.id} is ${STATUS_LABEL[t.status]}.`);
    // A recorded goal and its done criteria are the brief. Ready preserves that intent across a
    // failed launch; routine lead opens and skill reloads must not brief an existing lead again.
    const legacyStart = goal !== null && this.team.flag(`goalStartLegacy:${goal.id}`);
    const pendingBrief = goal !== null && Boolean(this.db.prepare(
      "SELECT 1 FROM task_activity WHERE task_id = ? AND kind = 'status' AND text LIKE '%Goal and criteria recorded; opening lead' LIMIT 1",
    ).get(t.id));
    const shouldBrief = goal === null || (!legacyStart && (brief || t.status === "ready" || pendingBrief) &&
      Boolean(goal.text.trim() && goal.criteria.trim()) && !goal.userHoldReason);
    if (t.threadId) {
      const live = await this.threadState(t.threadId);
      if (live && !live.archived) {
        if (goal && !shouldBrief && !legacyStart) {
          if (t.status === "ready") this.setStatus(t.id, "backlog", actor, goal.userHoldReason ? "Goal is on user hold" : "Goal has no brief");
          this.changed();
          return this.require(t.id);
        }
        if (goal && !legacyStart && t.status !== "running") {
          // Queue behind an in-flight introduction if necessary. The lead cannot be Running before
          // it has actually received the goal and criteria.
          await this.send(t.threadId, this.coordinatorPrompt(t));
        } else if (!goal && live.status !== "active") {
          await this.send(t.threadId, `[bbot] ${this.team.tpl("Continue goal", { goal: t.id })}`);
        }
        this.setStatus(t.id, "running", actor, goal && !legacyStart ? "Goal brief sent to its lead" : "Coordinator resumed");
        this.changed();
        return this.require(t.id);
      }
    }
    if (goal && !legacyStart && shouldBrief && t.status === "backlog") {
      // Keep the brief pending if spawning fails. The dispatcher retries Ready goals; it never
      // invents a brief for Backlog goals during routine startup or team-skill synchronization.
      this.setStatus(t.id, "ready", actor, "Goal and criteria recorded; opening lead");
      this.changed();
    }
    const threadId = await this.spawn(t, "coordinator", shouldBrief
      ? this.coordinatorPrompt(t)
      : "Introduce yourself in one sentence as the lead for this goal. Use the goal title only. Wait for the user or a team update before discussing the work.");
    if (goal && !shouldBrief && !legacyStart) {
      this.set(t.id, { thread_id: threadId });
      this.log(t.id, "system", "thread", `Lead thread ${threadId} opened without starting the goal`);
      if (t.status === "ready") this.setStatus(t.id, "backlog", actor, goal.userHoldReason ? "Goal is on user hold" : "Goal has no brief");
    } else {
      this.setStatus(t.id, "running", actor, goal && !legacyStart ? "Goal brief sent to its lead" : "Coordinator started", { thread_id: threadId, started_at: Date.now() });
    }
    this.changed();
    return this.require(t.id);
  }

  /** Record that work reached a new goal's lead without sending the first brief again. */
  startGoalWork(id: string, actor: string, allowLegacy = false, allowNeedsYou = false): Task {
    const t = this.require(id);
    if (t.kind !== "goal" || t.goalId === null) return t;
    const goal = this.team.goalById(t.goalId);
    const legacyStart = this.team.flag(`goalStartLegacy:${goal.id}`);
    const resumable = allowNeedsYou ? ["backlog", "ready", "needs_you"] : ["backlog", "ready"];
    if ((legacyStart && !allowLegacy) || !resumable.includes(t.status)) return t;
    if (!legacyStart && goal.userHoldReason) return t;
    this.setStatus(t.id, "running", actor, legacyStart ? "Message sent to the agent" : "Work started with the goal lead", {
      started_at: t.startedAt ?? Date.now(),
    });
    this.changed();
    return this.require(t.id);
  }

  /** Whether `actor` is the awaited party recorded in `waiting_for` (or the user). */
  private answersWaitingFor(actor: string, waitingFor: string): boolean {
    if (actor === "user") return true;
    if (waitingFor === "the Chief") return actor.startsWith("chief:") || actor === "chief";
    const goalMatch = waitingFor.match(/^O-(\d+)'s lead$/);
    if (goalMatch) {
      const goal = this.team.goalById(Number(goalMatch[1]));
      return !!goal?.leadThreadId && actor === `coordinator:${goal.leadThreadId}`;
    }
    if (waitingFor.startsWith("@")) return actor.startsWith(`${waitingFor}:`) || actor === waitingFor;
    if (waitingFor.startsWith("job ")) {
      const asker = this.row(waitingFor.slice(4));
      return !!asker?.thread_id && actor === `worker:${asker.thread_id}`;
    }
    return true;
  }

  async reply(
    id: string,
    text: string,
    actor: string,
    replyTo?: string,
    senderThreadId?: string,
    opts: { canResume?: boolean; from?: string; replyHint?: string } = {},
  ): Promise<Task> {
    const t = this.require(id);
    if (!t.threadId) throw new Error(`${t.id} has no agent thread yet; start it first.`);
    if (t.status === "done" || t.status === "cancelled") throw new Error(`${t.id} is ${STATUS_LABEL[t.status]}; reopen it first.`);
    const sender = senderThreadId ?? (actor.includes(":") ? actor.slice(actor.indexOf(":") + 1) : undefined);
    // Avoid restarting a job during review.
    if (t.status === "review" && t.reviewerThreadId)
      throw new Error(`${t.id} is in @critic's review; a message now would cancel it. Add context with \`bb bbot note ${t.id} "…"\` and send changes after the verdict.`);
    const canResume = opts.canResume ?? true;
    const rowBefore = this.row(t.id);
    const waitingFor = t.status === "running" ? (rowBefore?.waiting_for ?? null) : null;
    const clearsWait = !waitingFor || this.answersWaitingFor(actor, waitingFor);
    const waitNote = t.kind !== "task" ? ""
      : t.status === "needs_you" && !canResume
        ? `\n[Note: ${t.id} is held (${t.attention ?? "Needs you"}); only its owner can resume it.]`
        : waitingFor && !clearsWait
          ? `\n[Note: ${t.id} is still waiting on ${waitingFor}; no board action is needed just to acknowledge this message.]`
          : t.activeWatches === 0
            ? `\n[Board reminder: no watcher is active on ${t.id}. If waiting on another job or external run, set \`bb bbot watch <task-id|target> --eta …\`; if on standby/hold, run \`bb bbot block --reason "…"\`; otherwise keep working and finish with \`bb bbot done\`.]`
            : "";
    const prefix = opts.from
      ? `[from ${opts.from}${opts.replyHint ? ` · reply: \`${opts.replyHint}\`` : ""}] `
      : replyTo
        ? `[reply: \`bb bbot ask ${replyTo} "…"\`] `
        : "";
    const message = `${prefix}${text}${waitNote}`;
    // Join a running turn instead of waiting for it to end.

    const threadId = t.threadId;
    await this.send(threadId, message, sender, "steer-if-active")
      .catch(() => this.send(threadId, message, sender)); // a starting or stopping thread takes only a queued message
    this.log(t.id, actor, "reply", text);
    // Only clear waiting_for when the awaited party (or the user) answers; unrelated wakes keep the wait intact.
    if (clearsWait) {
      this.db.prepare(`UPDATE tasks SET waiting_for = NULL, waiting_since = NULL, silent_stops = 0 WHERE id = ? AND status = 'running'`).run(t.id);
    } else {
      this.db.prepare(`UPDATE tasks SET silent_stops = 0 WHERE id = ? AND status = 'running'`).run(t.id);
    }
    if (canResume && this.canResume(t)) {
      if (t.kind === "goal" && t.goalId !== null) this.startGoalWork(t.id, actor, true, true);
      else this.setStatus(t.id, "running", actor, "Message sent to the agent");
    }
    this.changed();
    return this.require(t.id);
  }

  async stop(id: string, actor: string): Promise<Task> {
    const t = this.require(id);
    if (t.status === "running" || t.status === "review" || t.awaitingFollowUp)
      this.setStatus(t.id, "needs_you", actor, "Stopped", { attention: "Agent stopped by request" });
    this.closeOut(t.id, "Job stopped");
    await this.stopThreads(t);
    this.changed();
    return this.require(t.id);
  }

  private async stopThreads(t: Task) {
    if (t.reviewerThreadId) await this.retireReviewer(t);
    if (!t.threadId) return;
    const live = await this.threadState(t.threadId);
    if (live && (live.status === "active" || live.status === "starting")) {
      await this.bb.sdk.threads.stop({ threadId: t.threadId }).catch((e: unknown) => this.bb.log.warn(`stop ${t.threadId}: ${String(e)}`));
    }
  }

  private async retireReviewer(t: Task) {
    const threadId = this.row(t.id)?.reviewer_thread_id;
    if (!threadId) return;
    this.set(t.id, { reviewer_thread_id: null });
    try {
      await this.bb.sdk.threads.archive({ threadId });
      await this.bb.sdk.threads.stop({ threadId });
    } catch (e) {
      this.bb.log.warn(`retire reviewer ${threadId}: ${String(e)}`);
    }
  }

  /** Attach an existing bb thread to the board as a task. */
  async adopt(threadId: string, parentId: string | null, actor: string): Promise<Task> {
    const existing = this.forThread(threadId);
    if (existing) return existing.task;
    if (threadId === this.config.chiefThreadId() || this.config.isPersistentThread(threadId))
      throw new Error("The Chief and agent desks are persistent; they cannot become jobs.");
    const thread = await this.bb.sdk.threads.get({ threadId });
    const rawTitle = (thread.title || thread.titleFallback || "").trim();
    const t = await this.create(
      {
        kind: "task",
        title: clip(rawTitle || "Adopted conversation", 200),
        brief: "",
        status: "backlog",
        labels: [],
        parentId,
        assignee: null,
        dependsOn: [],
        reviewMode: "none",
        providerId: null,
        model: null,
        projectId: thread.projectId,
      },
      actor,
    );
    const running = thread.status === "active" || thread.status === "starting";
    this.setStatus(t.id, running ? "running" : "needs_you", actor, "Adopted existing thread", {
      thread_id: threadId,
      started_at: thread.createdAt,
      ...(running ? {} : { attention: "Adopted while idle; check its last reply" }),
    });
    await this.bb.sdk.threads.updatePluginMetadata({ threadId, set: { taskId: t.id, role: "worker" } }).catch(() => undefined);
    this.changed();
    return this.require(t.id);
  }

  /** @critic's desk moved: nest its live review threads under the new one. */
  async reparentReviews(deskThreadId: string) {
    for (const t of this.list({ status: ["review"] })) {
      if (!t.reviewerThreadId) continue;
      await this.bb.sdk.threads.update({ threadId: t.reviewerThreadId, parentThreadId: deskThreadId }).catch((e: unknown) => this.bb.log.warn(`reparent review ${t.id}: ${String(e)}`));
    }
  }

  /**
   * Move a task to a fresh agent on the harness its level (or member) now resolves to,
   * with the old thread as context. A task in Review gets a fresh critic review instead;
   * a goal waiting for @critic's sign-off is left to @critic.
   */
  async relaunch(id: string, actor: string): Promise<Task> {
    const t = this.require(id);
    if (t.kind === "goal" && t.goalId !== null) throw new Error("Keep the goal's persistent lead. Use `bb bbot goal lead`.");
    if (t.status === "done" || t.status === "cancelled") throw new Error(`${t.id} is ${STATUS_LABEL[t.status]}.`);
    if (t.status === "review") {
      if (t.attention === CRITIC_SIGNOFF) return t;
      await this.retireReviewer(t);
      await this.startReview(t.id);
      this.log(t.id, actor, "level", "Review restarted at the job's level");
      return this.require(t.id);
    }
    const old = t.threadId;
    if (!old) return this.start(t.id, actor);
    const role = t.kind === "goal" ? "coordinator" : "worker";
    const base = role === "worker" ? this.workerPrompt(t) : this.coordinatorPrompt(t);
    const threadId = await this.spawn(t, role, `${base}\n\n## Earlier agent\n${this.team.tpl("Relaunch handoff", { thread: old })}`);
    this.team.remapThread(old, threadId);
    this.setStatus(t.id, "running", actor, `Moved to a fresh agent${t.level ? ` at the ${t.level} level` : ""}`, { thread_id: threadId, silent_stops: 0, started_at: Date.now() });
    await this.bb.sdk.threads.stop({ threadId: old }).catch(() => undefined);
    await this.bb.sdk.threads.archive({ threadId: old }).catch(() => undefined);
    this.changed();
    return this.require(t.id);
  }

  /** A desk moved threads: nest its live jobs under the new one. */
  async reparentJobs(handle: string, deskThreadId: string) {
    for (const t of this.list({ assignee: handle })) {
      if (!t.threadId || t.status === "done" || t.status === "cancelled") continue;
      await this.bb.sdk.threads.update({ threadId: t.threadId, parentThreadId: deskThreadId }).catch((e: unknown) => this.bb.log.warn(`reparent ${t.id}: ${String(e)}`));
    }
  }

  // ------------------------------------------------------------ reports from agents

  async agentDone(id: string, summary: string, actor: string, userOutcome: string | null = null): Promise<Task> {
    const t = this.require(id);
    if (t.status === "done" || t.status === "cancelled") throw new Error(`${t.id} is already ${STATUS_LABEL[t.status]}.`);
    if (t.status === "review") throw new Error(`${t.id} is already in Review; wait for the verdict.`);
    assertDoneSubmission(summary);
    if (userOutcome?.trim()) {
      assertReadableText(userOutcome, "--for-user", this.readableLookup());
      this.set(t.id, { user_outcome: userOutcome.trim() });
    }
    this.log(t.id, actor, "done", summary);
    const critic = this.team.get(CRITIC);
    if (t.kind === "goal" && critic?.enabled && this.hooks.requestSignoff) {
      // A goal is complete only with @critic's sign-off against the user's goals.
      this.setStatus(t.id, "review", actor, "Reported complete; waiting for the critic's sign-off", { summary, silent_stops: 0, attention: CRITIC_SIGNOFF });
      this.hooks.requestSignoff(this.require(t.id), summary);
      this.changed();
      return this.require(t.id);
    }
    if (t.kind === "goal" && t.goalId !== null) throw new Error("Ask @critic for goal sign-off.");
    if (t.kind === "goal" || t.reviewMode === "none") {
      this.finish(t.id, actor, t.kind === "goal" ? "Goal complete" : "Reported done", summary);
      return this.require(t.id);
    }
    if (t.reviewMode === "after") {
      // Done at once; @critic reviews alongside and sends any findings to the job's owner.
      this.finish(t.id, actor, "Reported done; the critic reviews it after", summary);
      if (this.team.get(CRITIC)?.enabled) await this.startReview(t.id);
      return this.require(t.id);
    }
    this.setStatus(t.id, "review", actor, "Reported done", { summary, silent_stops: 0 });
    if (t.reviewMode === "agent") {
      await this.startReview(t.id);
    } else {
      this.escalate(this.require(t.id), `is waiting for the USER's review. Summary: ${clip(summary, 900)}`);
    }
    this.changed();
    return this.require(t.id);
  }

  agentBlock(id: string, reason: string, actor: string): Task {
    const t = this.require(id);
    if (t.status === "done" || t.status === "cancelled") throw new Error(`${t.id} is already ${STATUS_LABEL[t.status]}.`);
    // A block goes to whoever asked for the job; it waits on that member, not on the user.
    this.setStatus(t.id, "needs_you", actor, "Blocked", {
      attention: reason, silent_stops: 0, waiting_for: this.askAddress(t).who, waiting_since: Date.now(),
    }, "block");
    this.escalate(this.require(t.id), `is BLOCKED: ${reason}. ${this.team.tpl("Blocked", { task: t.id })}`);
    this.changed();
    return this.require(t.id);
  }

  /** Spawn the reviewer now if a slot is free; otherwise the dispatcher does it later. */
  private async startReview(id: string): Promise<void> {
    const t = this.require(id);
    const cap = this.team.get(CRITIC)?.maxParallel ?? 3;
    if (this.slotsUsed({ reviews: true }) >= cap) {
      if (t.attention !== AWAITING_REVIEWER) this.set(t.id, { attention: AWAITING_REVIEWER });
      return;
    }
    try {
      const reviewer = await this.spawn(t, "reviewer", this.reviewerPrompt(t));
      this.set(t.id, { reviewer_thread_id: reviewer, attention: null });
      this.log(t.id, "system", "thread", `Reviewer thread ${reviewer}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (t.status === "done") {
        this.set(t.id, { attention: null });
        this.log(t.id, "system", "review", `Could not start the review after Done: ${clip(msg, 400)}`);
        this.escalate(this.require(t.id), `is Done, but its review after Done could not start: ${clip(msg, 300)}`);
        this.changed();
        return;
      }
      this.setStatus(t.id, "needs_you", "system", "Could not start the reviewer", { attention: `Could not start its reviewer: ${clip(msg, 600)}` });
      this.escalate(this.require(t.id), `is done but its reviewer could not start: ${clip(msg, 300)}`);
    }
    this.changed();
  }

  /** The verdict on a "review after" job: it stays Done; findings go to its owner. */
  private async reviewAfter(t: Task, verdict: "approve" | "changes", notes: string | null, actor: string): Promise<Task> {
    await this.retireReviewer(t);
    if (verdict === "approve") {
      this.log(t.id, actor, "review", `Review after Done approved${notes ? `: ${notes}` : ""}`);
      this.escalate(this.require(t.id), `review after Done PASSED${notes ? `: ${clip(notes, 400)}` : ""} (if its result went to @writer, tell @writer it is reviewed).`);
    } else {
      const findings = notes?.trim() || "Changes requested (no details given).";
      this.log(t.id, actor, "review", `Review after Done found problems: ${findings}`);
      this.escalate(this.require(t.id), `is Done, but its review after Done found problems. ${this.team.tpl("Review after: findings")}\n${clip(findings, 3000)}`);
    }
    this.changed();
    void this.dispatch();
    return this.require(t.id);
  }

  markRelayed(t: Task, actor: string) {
    if (!this.isTarget(actor, this.noticeTarget(t))) throw new Error("Only the job's requester can relay its result.");
    const reviewPending = t.status === "review" || (t.status === "done" && t.reviewMode === "after" && !!(t.reviewerThreadId || awaitingStart(t.attention)));
    if (t.status !== "done" || reviewPending) {
      throw new Error(`${t.id} is ${reviewPending ? "still in @critic's review" : STATUS_LABEL[t.status]}; wait until it is Done and reviewed before relaying its result.`);
    }
    this.log(t.id, actor, "relayed", "Briefing the user on this job");
  }

  async workerFollowUp(t: Task, text: string, actor: string, relayed = false): Promise<string | null> {
    const reviewing = t.status === "review" || (t.status === "done" && t.reviewMode === "after" &&
      (t.reviewerThreadId || awaitingStart(t.attention)));
    const correction = relayed || /^correction\b/i.test(text.trim());
    const notify = correction && (t.status === "done" || (reviewing && relayed) ||
      this.db.prepare("SELECT 1 FROM task_activity WHERE task_id = ? AND kind = 'relayed' LIMIT 1").get(t.id));
    if (!reviewing && !notify) return null;
    this.note(t.id, reviewing ? `Worker note for review: ${text}` : text, actor);
    if (notify) this.escalate(t, `has a correction to a previously shared result: ${text}`);
    if (reviewing && t.reviewerThreadId) {
      await this.send(t.reviewerThreadId, `[review note for ${t.id}] ${text}`)
        .catch((e) => this.bb.log.warn(`Review note saved on ${t.id}; reviewer delivery failed: ${String(e)}`));
    }
    return notify ? "Correction sent to the requester and saved on the task." : "Saved for the reviewer on the task.";
  }

  note(id: string, text: string, actor: string): Task {
    const t = this.require(id);
    this.log(t.id, actor, "progress", text);
    this.set(t.id, {});
    this.changed();
    return this.require(t.id);
  }

  async notifyGoalSignoff(goal: Goal, message: string) {
    try {
      if (!goal.leadThreadId) throw new Error("no lead thread");
      await this.send(goal.leadThreadId, message);
    } catch (error) {
      this.team.inboxPush(null, `${message}\n(Could not reach O-${goal.id}'s lead: ${clip(String(error), 200)}.)`, "chief", true);
    }
  }

  async review(id: string, verdict: "approve" | "changes", notes: string | null, actor: string): Promise<Task> {
    const t = this.require(id);
    if (t.reviewMode === "after" && t.kind === "task" && t.status !== "review") return this.reviewAfter(t, verdict, notes, actor);
    if (t.status !== "review") throw new Error(`${t.id} is ${STATUS_LABEL[t.status]}, not in Review.`);
    if (verdict === "approve") {
      if (t.kind === "goal" && t.goalId !== null && this.team.goalById(t.goalId).planTaskId === t.id) {
        this.log(t.id, actor, "review", `Approved${notes ? `: ${notes}` : ""}`);
        const goal = this.closeGoal(t.goalId, "met", notes ?? t.summary, actor);
        await this.notifyGoalSignoff(goal, `@critic signed off O-${goal.id}. Send the user the outcome with its evidence.\n${notes ?? t.summary ?? ""}`);
        return this.require(t.id);
      }
      this.log(t.id, actor, "review", `Approved${notes ? `: ${notes}` : ""}`);
      await this.retireReviewer(t);
      this.finish(t.id, actor, "Review approved", undefined, true);
      return this.require(t.id);
    }
    const findings = notes?.trim() || "Changes requested (no details given).";
    const rounds = t.reviewRounds + 1;
    this.log(t.id, actor, "review", `Changes requested (round ${rounds}): ${findings}`);
    this.set(t.id, { review_rounds: rounds });
    await this.retireReviewer(t);
    if (rounds >= MAX_REVIEW_ROUNDS || !t.threadId) {
      // The job's lead (or whoever asked for it) settles a review that does not converge; it is
      // not a decision for the user.
      this.setStatus(t.id, "needs_you", actor, "Review did not converge", {
        attention: `Review requested changes ${rounds} times. Latest: ${clip(findings, 1500)}`,
        waiting_for: this.askAddress(t).who, waiting_since: Date.now(),
      });
      this.escalate(this.require(t.id), `did not converge after ${rounds} review rounds. ${this.team.tpl("Review not converging", { task: t.id })}\nLatest findings: ${clip(findings, 900)}`);
    } else {
      try {
        await this.send(
          t.threadId,
          `[bbot] Review of ${t.id} requested changes (round ${rounds} of ${MAX_REVIEW_ROUNDS}). ${this.team.tpl("Review changes requested")}\n\n${findings}`,
        );
        this.setStatus(t.id, "running", actor, "Sent review findings to the worker");
      } catch (e) {
        this.setStatus(t.id, "needs_you", actor, "Could not deliver review findings", {
          attention: `Review requested changes but the worker could not be messaged (${clip(String(e), 200)}). Findings: ${clip(findings, 1200)}`,
        });
        this.escalate(this.require(t.id), "has review findings that could not be delivered to its agent.");
      }
    }
    this.changed();
    return this.require(t.id);
  }

  private finish(id: string, actor: string, note: string, summary?: string, reviewed = false) {
    this.setStatus(id, "done", actor, note, summary ? { summary } : {});
    const done = this.require(id);
    this.afterDone(done, reviewed).catch((e) => this.bb.log.warn(`afterDone ${id}: ${String(e)}`));
  }

  private async afterDone(t: Task, reviewed = false) {
    const reviewedHint = reviewed ? " (Passed @critic review.)" : "";
    this.escalate(t, `is DONE${t.assignee ? ` (@${t.assignee})` : ""}. Final report: bb bbot show ${t.id}. Summary: ${t.summary ?? "(none)"}${reviewedHint}`);
    if (reviewed && this.team.get("writer")?.enabled) {
      const sentToWriter = this.db
        .prepare(`SELECT 1 FROM feed WHERE kind = 'ask' AND handle = 'writer' AND (task_id = ? OR actor = ?) LIMIT 1`)
        .get(t.id, `worker of ${t.id}`);
      if (sentToWriter) {
        this.team.inboxPush(
          t.id,
          `REVIEWED: ${t.id}${t.assignee ? ` @${t.assignee}` : ""} "${clip(t.title, 80)}" passed @critic review (bb bbot show ${t.id}).`,
          "writer",
          false,
        );
      }
    }
    // Keep the sidebar to live work: a finished task's threads stay openable
    // from its card.
    if (t.threadId && t.kind !== "goal") {
      const live = await this.threadState(t.threadId);
      if (live && !live.archived && live.status !== "active" && live.status !== "starting")
        await this.bb.sdk.threads.archive({ threadId: t.threadId }).catch((e: unknown) => this.bb.log.warn(`archive ${t.threadId}: ${String(e)}`));
    }
    if (t.parentId) {
      const parent = this.row(t.parentId);
      const siblings = this.list({ includeArchived: true, parentId: t.parentId }).filter((s) => s.status !== "cancelled");
      if (parent?.thread_id && parent.status !== "done" && parent.status !== "cancelled" && siblings.length > 0 && siblings.every((s) => s.status === "done")) {
        await this.send(parent.thread_id, `[bbot] ${this.team.tpl("Goal subtasks done", { goal: parent.id })}`)
          .catch((e) => this.team.inboxPush(parent.id, `${this.team.tpl("Goal subtasks done", { goal: parent.id })} (could not reach its thread: ${clip(String(e), 200)})`, "chief", true));
      }
    }
    await this.dispatch();
  }

  /**
   * Who asked for a job, from the actor that created it: "chief" (the Chief, the user or
   * anyone else), "goal:<id>" (a goal lead), "@<desk>" (a member's desk) or "task:<job>"
   * (a job's own agent).
   */
  private requesterFor(actor: string): string {
    if (actor.startsWith("@")) return actor.slice(0, actor.includes(":") ? actor.indexOf(":") : undefined);
    const m = /^(coordinator|worker):(.+)$/.exec(actor);
    const hit = m ? this.forThread(m[2]!) : null;
    if (hit?.role === "coordinator" && hit.task.goalId !== null) return `goal:${hit.task.goalId}`;
    if (hit?.role === "worker") return `task:${hit.task.id}`;
    return "chief";
  }

  /**
   * Route a job's result to the requester. A job for an open or met goal
   * reports to that goal's lead;
   * any other job to whoever asked for it: the desk that created it, the still-open job whose
   * agent created it, or else the Chief (also for old jobs with no recorded requester).
   * Returns a mailbox ("chief", "goal:<id>", a desk handle) or a job's live thread.
   */
  noticeTarget(t: Task): { mailbox: string } | { thread: string; taskId: string } {
    const mailbox = t.goalId === null ? null : this.team.goalMailboxForTask(t.id);
    if (mailbox) return { mailbox };
    const requester = this.row(t.id)?.requester ?? "chief";
    if (requester.startsWith("@") && this.team.get(requester.slice(1))?.enabled) return { mailbox: requester.slice(1) };
    if (requester.startsWith("task:")) {
      const asker = this.row(requester.slice(5));
      if (asker?.thread_id && asker.id !== t.id && !["done", "cancelled"].includes(asker.status)) return { thread: asker.thread_id, taskId: asker.id };
    }
    return { mailbox: "chief" };
  }

  /** Who asked for a job (noticeTarget's rule) and the `bb bbot ask` address its agent uses for questions. */
  askAddress(t: Task): { who: string; ask: string } {
    const to = this.noticeTarget(t);
    if ("thread" in to) return { who: `job ${to.taskId}`, ask: to.taskId };
    if (to.mailbox.startsWith("goal:")) return { who: `O-${to.mailbox.slice(5)}'s lead`, ask: `O-${to.mailbox.slice(5)}` };
    if (to.mailbox !== "chief") return { who: `@${to.mailbox}`, ask: `@${to.mailbox}` };
    return { who: "the Chief", ask: "chief" };
  }

  /** Whether an actor ("chief:thr", "coordinator:thr", "@ops:thr", "worker:thr") is the notice target itself. */
  private isTarget(actor: string, to: ReturnType<Board["noticeTarget"]>): boolean {
    if ("thread" in to) return actor.endsWith(`:${to.thread}`);
    if (to.mailbox === "chief") return actor.startsWith("chief:");
    if (to.mailbox.startsWith("goal:")) {
      const lead = this.team.goalById(Number(to.mailbox.slice(5))).leadThreadId;
      return !!lead && actor === `coordinator:${lead}`;
    }
    return actor.startsWith(`@${to.mailbox}:`);
  }

  /**
   * Tell whoever asked for a job (noticeTarget) at once: done, blocked, failed, stalled, stepped
   * up, review not converging, cancelled. Never batched; a done notice keeps its whole summary.
   * A failed send to a job's thread falls back to the Chief's mailbox, so nothing is dropped.
   * With `exceptActor`, the notice is skipped when that actor is the target itself.
   */
  escalate(t: Task, what: string, opts: { exceptActor?: string } = {}) {
    const line = `${t.id}${t.assignee ? ` @${t.assignee}` : ""} "${clip(t.title, 80)}" ${what}`;
    const to = this.noticeTarget(t);
    if (opts.exceptActor && this.isTarget(opts.exceptActor, to)) return;
    const full = { max: NOTICE_MAX };
    if ("mailbox" in to) {
      this.team.inboxPush(t.id, line, to.mailbox, true, full);
      return;
    }
    this.send(to.thread, `[bbot] ${line}`).catch((e) => {
      this.bb.log.warn(`requester notice ${to.taskId}: ${String(e)}`);
      this.team.inboxPush(t.id, `${line} (could not reach ${to.taskId}, which asked for it: ${clip(String(e), 200)})`, "chief", true, full);
    });
  }

  /**
   * A job's agent asked someone a question (`bb bbot ask`): until the answer arrives with
   * `bb bbot reply`, its idle thread is waiting, not stalled.
   */
  asked(id: string, recipient: string, text: string, actor: string) {
    const t = this.require(id);
    this.log(t.id, actor, "ask", `→ ${recipient}: ${text}`);
    if (t.status !== "running") return;
    this.db.prepare(`UPDATE tasks SET waiting_for = ?, waiting_since = ?, silent_stops = 0 WHERE id = ?`).run(recipient, Date.now(), t.id);
    this.changed();
  }

  // ------------------------------------------------------------ thread lifecycle

  /** Whether the job's hold is the one onThreadFailed wrote, which a provider retry resumes. */
  private threadFailureHold(row: Row): boolean {
    if (row.status !== "needs_you" || !/^The (worker|coordinator) thread failed: /.test(row.attention ?? "")) return false;
    // A free-text reason can start with the same words. The hold must come from the system's
    // failure transition. Older builds, including after a rollback, log a same-status block
    // as a "Blocked" note. New progress notes have a distinct kind even if they say "Blocked".
    const last = this.db.prepare(`SELECT actor, kind, text FROM task_activity WHERE task_id = ?
      AND (kind IN ('status', 'block') OR (kind = 'note' AND text = 'Blocked' AND actor <> 'system'))
      ORDER BY id DESC LIMIT 1`).get(row.id) as { actor: string; kind: string; text: string } | undefined;
    return last?.actor === "system" && last.kind === "status" && /: (worker|coordinator) thread failed$/.test(last.text);
  }

  async onThreadActive(threadId: string) {
    this.markTurn(threadId);
    const hit = this.forThread(threadId);
    if (!hit || hit.role === "reviewer") return;
    const row = this.row(hit.task.id);
    // Only a thread-failure hold resumes on its own; follow-up after silent stops, explicit blocks and
    // stops by request wait for an explicit action. A pending approval is handled on idle.
    if (!row || row.thread_id !== threadId || !this.threadFailureHold(row)) return;
    this.setStatus(hit.task.id, "running", "system", "Agent is working");
    this.changed();
  }

  /** Directory switches seen per thread, so an agent that only keeps moving still reaches the stop count. */
  private readonly moveContinues = new Map<string, number>();
  /** Turn starts and ends seen per thread, so a deferred stop check can tell whether its idle is still the latest. */
  private readonly turnMarks = new Map<string, number>();
  private markTurn(threadId: string): number {
    const mark = (this.turnMarks.get(threadId) ?? 0) + 1;
    this.turnMarks.set(threadId, mark);
    return mark;
  }

  /** Whether the turn that just ended was interrupted: "manual-stop", "interrupted" (e.g. outage), or null. */
  async turnInterruptState(threadId: string): Promise<"manual-stop" | "interrupted" | null> {
    let events: Awaited<ReturnType<typeof this.bb.sdk.threads.events.list>>;
    try {
      events = await this.bb.sdk.threads.events.list({
        threadId,
        types: ["turn/completed", "turn/started", "system/thread/interrupted"],
        order: "desc",
        limit: "10",
      });
    } catch (e) {
      this.bb.log.warn(`interrupted check ${threadId}: ${String(e)}`);
      return null;
    }
    let interrupted = false;
    for (const e of events) {
      if (e.type === "turn/started") break;
      if (e.type === "turn/completed") {
        if ((e.data as { status?: unknown }).status !== "interrupted") return null;
        interrupted = true;
      } else if (e.type === "system/thread/interrupted") {
        const reason = (e.data as { reason?: unknown }).reason;
        return reason === "manual-stop" ? "manual-stop" : "interrupted";
      }
    }
    return interrupted ? "interrupted" : null;
  }

  /**
   * `move`: the agent switched its thread's directory (`update_environment_directory`) in the turn that
   * just ended. BB's tool tells it to end the turn, and BB itself starts the next one unless a queued
   * message does; that is not a silent stop. If neither has started a turn after a short wait, the
   * board sends the continuation itself.
   */
  async onThreadIdle(
    threadId: string,
    lastText: string | null,
    move: { to: string; pending: () => Promise<boolean> } | null = null,
    opts: { interruptState?: "manual-stop" | "interrupted" | null } = {},
  ) {
    const mark = this.markTurn(threadId);
    const hit = this.forThread(threadId);
    if (!hit) return;
    if (this.db.prepare("SELECT 1 FROM pause_reviews WHERE thread_id = ? AND (verdict IS NULL OR wake IS NOT NULL)").get(threadId)) return;
    const t = hit.task;
    const reply = lastText ? clip(lastText, 2000) : null;
    if (hit.role === "reviewer") {
      if (t.status !== "review" && t.reviewMode === "after" && t.reviewerThreadId === threadId) {
        await this.retireReviewer(t);
        this.log(t.id, "system", "review", "The review after Done stopped without a verdict");
        this.escalate(this.require(t.id), `review after Done stopped without a verdict; the job stays Done.${reply ? ` The critic's last reply: ${clip(reply, 600)}` : ""}`);
        this.changed();
        void this.dispatch();
        return;
      }
      if (t.status === "review" && t.reviewerThreadId === threadId) {
        this.setStatus(t.id, "needs_you", "system", "Reviewer stopped without a verdict", {
          attention: `Reviewer stopped without \`bb bbot review\`.${reply ? ` Last reply: ${reply}` : ""}`,
        });
        this.escalate(this.require(t.id), `review stalled: the reviewer stopped without a verdict.${reply ? ` Its last reply: ${clip(reply, 600)}` : ""}`);
        this.changed();
      }
      return;
    }
    // A wake can run an incidental turn. Keep the board's hold until an explicit action resolves it.
    if (t.status !== "running") return;
    if (this.team.hasPendingApproval(t.id)) {
      this.logWaiting(t.id, "Agent idle, waiting for the user's approval");
      this.changed();
      void this.dispatch();
      return;
    }
    if (t.activeWatches > 0 || this.row(t.id)?.waiting_for) {
      this.logWaiting(t.id, `Agent idle, waiting on ${t.waitingOn}`);
      this.changed();
      void this.dispatch();
      return;
    }
    if (hit.role === "coordinator" && t.goalId !== null) return;
    if (hit.role === "coordinator") {
      const moving = this.list({ parentId: t.id }).filter((k) => k.status === "ready" || k.status === "running" || k.status === "review");
      if (moving.length > 0) {
        this.logWaiting(t.id, `Coordinator idle; ${moving.length} subtask${moving.length === 1 ? "" : "s"} in progress`);
        this.changed();
        return;
      }
    }
    const role = hit.role === "coordinator" ? "Coordinator" : "Agent";
    // Manual stops stay quiet without counting as silent stops; non-manual interruptions
    // (e.g. host-daemon-restarted) wake to continue without incrementing silent_stops.
    const interruptState = opts.interruptState !== undefined ? opts.interruptState : await this.turnInterruptState(threadId);
    if (interruptState === "manual-stop") {
      this.log(t.id, "system", "note", `${role} turn was manually stopped`);
      this.changed();
      void this.dispatch();
      return;
    }
    if (interruptState === "interrupted") {
      if (await this.turnFollows(threadId)) return;
      await new Promise((resolve) => setTimeout(resolve, IDLE_RECHECK_MS));
      if (this.turnMarks.get(threadId) !== mark || (await this.turnFollows(threadId))) return;
      const latest = this.row(t.id);
      if (latest?.status !== "running" || latest.thread_id !== threadId || latest.waiting_for ||
        this.team.hasPendingApproval(t.id) || this.require(t.id).activeWatches > 0) return;
      this.log(t.id, "system", "note", `${role} turn was interrupted; waking to continue`);
      await this.send(
        threadId,
        `The board reconnected while ${t.id} was running. Check your state and continue ${t.id}; finish with a board action (\`bb bbot done\`, \`bb bbot watch\`, or \`bb bbot block\`).`,
      ).catch((e) => this.bb.log.warn(`wake after interrupt ${t.id}: ${String(e)}`));
      this.changed();
      void this.dispatch();
      return;
    }
    const moves = this.moveContinues.get(threadId) ?? 0;
    if (move && moves < MAX_MOVE_CONTINUES) {
      this.moveContinues.set(threadId, moves + 1);
      this.log(t.id, "system", "note", `${role} moved its thread to ${move.to}; continuing there`);
      this.changed();
      setTimeout(() => void (async () => {
        const live = await this.threadState(threadId);
        if (live?.status !== "idle" || this.row(t.id)?.status !== "running" || this.row(t.id)?.thread_id !== threadId) return;
        if (!(await move.pending())) return;
        await this.send(
          threadId,
          `Your thread now runs in ${move.to}. Continue the job there now; finish with a board action (\`bb bbot done\`, \`bb bbot watch\` or \`bb bbot block\`).`,
        );
      })().catch((e) => this.bb.log.warn(`continue after move ${t.id}: ${String(e)}`)), MOVE_CONTINUE_DELAY_MS);
      return;
    }
    // An idle between queued messages need not be a stop.

    if (await this.turnFollows(threadId)) return;
    // While BB starts a queued message's turn, the claimed row is missing from the queue list and the
    // thread can still read idle. Look again before counting a stop or changing the harness.
    await new Promise((resolve) => setTimeout(resolve, IDLE_RECHECK_MS));
    if (this.turnMarks.get(threadId) !== mark || (await this.turnFollows(threadId))) return;
    const latest = this.row(t.id);
    if (latest?.status !== "running" || latest.thread_id !== threadId || latest.waiting_for ||
      this.team.hasPendingApproval(t.id) || this.require(t.id).activeWatches > 0) return;
    const previous = latest.silent_stops;
    // A worker that stopped without reporting twice moves up a level.
    if (previous >= 1 && previous < MAX_SILENT_STOPS && hit.role === "worker" &&
        await this.stepUp(this.require(t.id), `it stopped twice without reporting.${reply ? ` Its last reply: ${clip(reply, 800)}` : ""}`)) return;

    // Step-up may yield while another command or event updates the job.
    const current = this.row(t.id);
    if (current?.status !== "running" || current.thread_id !== threadId) return;
    const stops = current.silent_stops + 1;
    if (stops < MAX_SILENT_STOPS) {
      this.db.prepare(`UPDATE tasks SET silent_stops = ? WHERE id = ?`).run(stops, t.id);
      this.log(t.id, "system", "waiting", `${role} stopped without a board report (${stops} of ${MAX_SILENT_STOPS})`);
      this.escalate(t, `stopped without reporting. Last reply: ${reply ? clip(reply, 900) : "(none)"}`);
      if (hit.role === "worker") {
        void this.send(
          threadId,
          "You ended your turn without a board action. If your work is finished, run `bb bbot done --for-user \"...\" --summary \"...\"`; if waiting on an external run or another board job, set `bb bbot watch` (or `bb bbot watch <task-id> --eta ...`); if on standby or blocked on a decision, run `bb bbot block --reason \"...\"`; otherwise keep working.",
        ).catch(() => {});
      }
    } else {
      this.setStatus(t.id, "needs_you", "system", `${role} stopped without reporting`, {
        silent_stops: MAX_SILENT_STOPS,
        attention: `${role} ${SILENT_STOP_REASON}${reply ? ` Last reply: ${reply}` : ""}`,
      });
      if (stops === MAX_SILENT_STOPS)
        this.escalate(this.require(t.id), `has stopped without a report ${stops} times. ${this.team.tpl("Not converging")}`);
    }
    this.changed();
    void this.dispatch();
  }

  /** Whether BB will send one of the thread's queued messages by itself. Fails when the queue cannot be read. */
  async queueDrains(threadId: string): Promise<boolean> {
    const queued = await this.bb.sdk.threads.queuedMessages.list({ threadId });
    return queued.some((m) => DRAINING_QUEUE_STATES.has(m.state) && m.waitingOn?.kind !== "superseded");
  }

  /** True when BB will start another turn on its own: one already started, or a queued message will drain. */
  async turnFollows(threadId: string): Promise<boolean> {
    // Queue before thread, so a row claimed between the reads is caught once BB marks the thread starting.
    const drains = await this.queueDrains(threadId).catch(() => null);
    if (drains) return true;
    const live = await Promise.resolve().then(() => this.bb.sdk.threads.get({ threadId })).catch(() => null);
    if (live && (live.status === "active" || live.status === "starting")) return true;
    // BB never sends a superseded retry on its own; only the list tells those apart from live rows.
    return drains === null && Boolean(live?.queuedMessageCount);
  }

  // BB emits thread.failed before queuing its restart continuation. Startup
  // reconciliation can see the same temporary error without its message.
  private checkRetry(threadId: string, error: string, mark: number, missing = false, attempted = false) {
    setTimeout(() => void (async () => {
      if (this.turnMarks.get(threadId) !== mark || !this.forThread(threadId)) return;
      try {
        const queue = await this.bb.sdk.threads.queuedMessages.list({ threadId });
        const live = await this.threadState(threadId);
        if (this.turnMarks.get(threadId) !== mark || live?.archived || (live && live.status !== "error")) return;
        const retries = queue.filter((m) => m.payload?.kind === "retry");
        const pending = retries.some((m) => (m.state === "scheduled" || DRAINING_QUEUE_STATES.has(m.state)) &&
          m.waitingOn?.kind !== "superseded");
        // A claimed retry can vanish before the thread becomes active. Never
        // replace a cancelled or exhausted retry with another one.
        if (pending || !missing) {
          this.checkRetry(threadId, error, mark, !pending, attempted || retries.length > 0);
          return;
        }
        if (live && !attempted && !retries.length && await this.retryOnce(threadId, mark)) {
          this.checkRetry(threadId, error, mark, false, true);
          return;
        }
      } catch (e) {
        this.bb.log.warn(`retry check ${threadId}: ${String(e)}`);
      }
      if (this.turnMarks.get(threadId) === mark) await this.recordFailure(threadId, error);
    })().catch((e) => this.bb.log.warn(`record failure ${threadId}: ${String(e)}`)), IDLE_RECHECK_MS);
  }

  private async retryOnce(threadId: string, mark: number): Promise<boolean> {
    // Pin to the current request. BB persists retryAttempt across plugin
    // reloads and rejects stale requests or an already queued retry.
    const events = await this.bb.sdk.threads.events.list({
      threadId, types: ["client/turn/requested", "provider/error", "system/error"], order: "desc", limit: "10",
    });
    const request = events.find((e) => e.type === "client/turn/requested");
    const failure = events[0];
    if (!request || !failure || failure.type === "client/turn/requested") return false;
    const data = request.data as { requestId: string; retryAttempt?: number; retryOfRequestId?: string };
    if (!data.requestId || data.retryOfRequestId || (data.retryAttempt ?? 1) !== 1) return false;
    const detail = failure.data as { message?: string; detail?: string };
    const interrupted = failure.type === "system/error" && BB_INTERRUPTION.test(detail.message ?? "");
    const live = await this.bb.sdk.threads.get({ threadId });
    if (!interrupted && !(live.providerId === "acp-devin" && failure.type === "provider/error" &&
      retryableEmptyResponse(detail.detail ?? ""))) return false;
    if (live.status !== "error" || live.archivedAt || live.deletedAt || this.turnMarks.get(threadId) !== mark) return false;
    const hit = this.forThread(threadId);
    if (!hit) return false;
    const t = hit.task;
    if (hit.role === "reviewer" ? t.status !== "review" : t.status !== "running") return false;
    if (this.team.hasPendingApproval(t.id) || this.row(t.id)?.waiting_for || t.activeWatches) return false;
    const reason = interrupted ? "BB interrupted the turn" : "Devin returned an empty response";
    await this.bb.sdk.threads.retry({ threadId, turnRequestId: data.requestId, reason });
    this.log(t.id, "system", "note", `${reason}. Retrying once.`);
    return true;
  }

  async onThreadFailed(threadId: string, error: string | null) {
    if (!this.forThread(threadId)) return;
    const mark = this.markTurn(threadId);
    if (error && (error === "thread is in error state" || BB_INTERRUPTION.test(error) || retryableEmptyResponse(error))) {
      this.checkRetry(threadId, error, mark);
      return;
    }
    await this.recordFailure(threadId, error);
  }

  private async enrichOpencodeAuthError(threadId: string, error: string | null): Promise<string | null> {
    if (!error || !/authentication required/i.test(error)) return error;
    const live = await this.bb.sdk.threads.get({ threadId }).catch(() => null);
    if (live && live.providerId !== "acp-opencode") return error;
    const configuredLogRel = /* @site opencodeLogRel */ "";
    const logPath = process.env.BB_TEAM_OPENCODE_LOG ||
      (configuredLogRel && this.config.workspaceRoot ? join(this.config.workspaceRoot(), configuredLogRel) : null);
    if (!logPath) return error;
    const events = await this.bb.sdk.threads.events.list({
      threadId,
      types: ["provider/error", "thread/identity"],
      order: "desc",
      limit: "5",
    }).catch(() => []);
    const sessionId = events
      .map((e) => (e.data as { providerThreadId?: unknown })?.providerThreadId)
      .find((s): s is string => typeof s === "string" && s.length > 0);
    if (!sessionId) return error;
    const cause = readOpencodeSessionError(logPath, sessionId);
    return cause ? `${error} (OpenCode log: ${cause})` : error;
  }

  private async recordFailure(threadId: string, rawError: string | null) {
    const hit = this.forThread(threadId);
    if (!hit) return;
    const error = await this.enrichOpencodeAuthError(threadId, rawError);
    const t = hit.task;
    if (hit.role === "reviewer" && t.reviewMode === "after" && t.status !== "review" && t.reviewerThreadId === threadId) {
      this.set(t.id, { reviewer_thread_id: null });
      this.log(t.id, "system", "review", `The review after Done failed: ${clip(error ?? "unknown error", 400)}`);
      this.changed();
      void this.dispatch();
      return;
    }
    if (t.status === "done" || t.status === "cancelled") return;
    if (hit.role === "reviewer" && t.reviewerThreadId !== threadId) return;
    if (t.status === "needs_you" && hit.role !== "reviewer") {
      // An incidental wake on a held job failed: record it and tell the lead or the Chief, but keep the hold and its reason.
      const failure = `${hit.role} thread failed while on hold: ${clip(error ?? "unknown error", 600)}`;
      this.log(t.id, "system", "note", failure);
      this.escalate(t, failure);
      this.changed();
      return;
    }
    // An easy job's cheapest model may be unavailable: move it up instead of stopping.
    if (hit.role === "worker" && t.level === "light" && (await this.stepUp(t, `its agent failed: ${clip(error ?? "unknown error", 400)}`))) return;
    this.setStatus(t.id, "needs_you", "system", `${hit.role} thread failed`, { attention: `The ${hit.role} thread failed: ${clip(error ?? "unknown error", 1500)}` });
    this.escalate(this.require(t.id), `FAILED (${hit.role} thread): ${clip(error ?? "unknown error", 600)}`);
    this.changed();
    void this.dispatch();
  }

  /** The agent is waiting on an answer; its thread stays active, so the status stays. */
  async onInteractionPending(threadId: string, title: string) {
    const hit = this.forThread(threadId);
    if (!hit) return;
    const t = hit.task;
    if (t.status === "done" || t.status === "cancelled") return;
    this.log(t.id, "system", "question", `${hit.role} is asking: ${clip(title, 400)}`);
    this.changed();
  }

  async onThreadGone(threadId: string, how: "archived" | "deleted") {
    const hit = this.forThread(threadId);
    if (!hit) return;
    const t = hit.task;
    if (hit.role === "reviewer") {
      if (t.status !== "review" && t.reviewMode === "after" && t.reviewerThreadId === threadId) {
        this.set(t.id, { reviewer_thread_id: null });
        this.changed();
        void this.dispatch();
        return;
      }
      if (t.status === "review" && t.reviewerThreadId === threadId) {
        this.set(t.id, { reviewer_thread_id: null });
        this.setStatus(t.id, "needs_you", "system", `Reviewer thread ${how}`, { attention: `Its reviewer thread was ${how} before a verdict.` });
        this.changed();
      }
      return;
    }
    if (t.status === "running") {
      this.setStatus(t.id, "needs_you", "system", `Agent thread ${how}`, { attention: `Its agent thread was ${how}. ${this.team.tpl("Thread gone")}` });
      this.changed();
      void this.dispatch();
    }
  }

  /** Re-derive Running/Review from live thread states after a restart. */
  async reconcile() {
    // In parallel: each idle check waits before acting.
    await Promise.all(this.list({ status: ["running", "review"] }).map(async (t) => {
      const id = t.status === "review" ? t.reviewerThreadId : t.threadId;
      if (!id) return;
      const live = await this.threadState(id);
      if (!live || live.archived) await this.onThreadGone(id, "archived");
      else if (live.status === "idle") await this.reconcileIdle(t, id);
      else if (live.status === "error") await this.onThreadFailed(id, "thread is in error state");
    }));
    void this.dispatch();
  }

  /**
   * After a restart or outage, wake an idle running job thread without incrementing `silent_stops`,
   * stepping up, or escalating. Legitimately waiting threads and manual stops are left alone.
   */
  private async reconcileIdle(t: Task, threadId: string) {
    const mark = this.markTurn(threadId);
    if (this.db.prepare("SELECT 1 FROM pause_reviews WHERE thread_id = ? AND (verdict IS NULL OR wake IS NOT NULL)").get(threadId)) return;
    if (t.status === "review") {
      if (await this.turnFollows(threadId)) return;
      await new Promise((resolve) => setTimeout(resolve, IDLE_RECHECK_MS));
      if (this.turnMarks.get(threadId) !== mark || (await this.turnFollows(threadId))) return;
      const latest = this.row(t.id);
      if (latest?.status !== "review" || latest.reviewer_thread_id !== threadId) return;
      const interruptState = await this.turnInterruptState(threadId);
      if (interruptState === "manual-stop") return;
      if (interruptState === "interrupted") {
        this.log(t.id, "system", "note", "Reviewer thread was interrupted by a restart; waking to continue");
        await this.send(
          threadId,
          `The board reconnected while you were reviewing ${t.id}. Continue your review and record your verdict with \`bb bbot review --approve\` or \`--changes\`.`,
        ).catch((e) => this.bb.log.warn(`reconcile wake reviewer ${t.id}: ${String(e)}`));
        this.changed();
        return;
      }
      await this.onThreadIdle(threadId, null);
      return;
    }
    if (t.status !== "running") return;
    if (this.team.hasPendingApproval(t.id) || t.activeWatches > 0 || this.row(t.id)?.waiting_for) return;
    if (t.kind === "goal" && t.goalId !== null) return;
    if (t.kind === "goal") {
      const moving = this.list({ parentId: t.id }).filter((k) => k.status === "ready" || k.status === "running" || k.status === "review");
      if (moving.length > 0) return;
    }
    if (await this.turnFollows(threadId)) return;
    await new Promise((resolve) => setTimeout(resolve, IDLE_RECHECK_MS));
    if (this.turnMarks.get(threadId) !== mark || (await this.turnFollows(threadId))) return;
    const latest = this.row(t.id);
    if (latest?.status !== "running" || latest.thread_id !== threadId || latest.waiting_for ||
      this.team.hasPendingApproval(t.id) || this.require(t.id).activeWatches > 0) return;
    if ((await this.turnInterruptState(threadId)) === "manual-stop") return;
    const role = t.kind === "goal" ? "Coordinator" : "Agent";
    this.log(t.id, "system", "note", `${role} thread was idle after restart; waking to continue`);
    await this.send(
      threadId,
      `The board reconnected while ${t.id} was running. Check your state and continue ${t.id}; finish with a board action (\`bb bbot done\`, \`bb bbot watch\`, or \`bb bbot block\`).`,
    ).catch((e) => this.bb.log.warn(`reconcile wake ${t.id}: ${String(e)}`));
    this.changed();
  }

  /** Re-check a task after its watchers change (one stopped, finished, or failed to deliver). */
  async recheckIdle(taskId: string) {
    const t = this.get(taskId);
    if (!t || t.status !== "running" || !t.threadId || t.activeWatches > 0) return;
    const live = await this.threadState(t.threadId);
    if (live && live.status === "idle") await this.onThreadIdle(t.threadId, null);
  }

  async threadState(threadId: string): Promise<(ThreadState & { queuedMessages: number }) | null> {
    return this.threadLookup(threadId).catch(() => null);
  }

  /** The thread's state, or null when there is no such thread; throws when the lookup itself fails. */
  async threadLookup(threadId: string): Promise<(ThreadState & { queuedMessages: number; title?: string | null }) | null> {
    try {
      const t = await this.bb.sdk.threads.get({ threadId });
      return { id: t.id, title: t.title, status: t.status, archived: t.archivedAt !== null || t.deletedAt !== null, updatedAt: t.updatedAt, queuedMessages: t.queuedMessageCount ?? 0 };
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }

  /**
   * Send a team message. With no distinct sender, use the board relay so the
   * message does not look like it came from the user.
   */
  async send(threadId: string, text: string, senderThreadId?: string, mode: "queue-if-active" | "steer-if-active" = "queue-if-active") {
    const target = threadId;
    let sender = senderThreadId ?? null;
    if (!sender || sender === target) sender = await this.config.relayThreadId().catch(() => null);
    // Piggyback any deferred team/skill/rule updates onto this natural wake, once per thread.
    const pending = this.team.peekPendingThreadUpdates(target);
    let body = text;
    if (pending.length) {
      const footer = this.team.tpl("Team update").trim();
      const tail = footer && !text.includes(footer) ? `\n${footer}` : "";
      body = `${text}\n\n[team updates]\n${pending.map((u) => `- (${u.source}) ${u.text}`).join("\n")}${tail}`;
    }
    // The Chief and goal leads get team messages under one visible line, the text agent-only.
    const label = this.config.teamMessageLabel(target);
    await this.bb.sdk.threads.send({
      threadId: target,
      mode,
      permissionMode: "full",
      input: label
        ? [
          { type: "text", text: label, mentions: [] },
          { type: "text", text: `${TEAM_MESSAGE_MARK}${body}`, mentions: [], visibility: "agent-only" },
        ]
        : [{ type: "text", text: body, mentions: [] }],
      ...(sender && sender !== target ? { senderThreadId: sender } : {}),
    });
    if (pending.length) this.team.ackThreadUpdates(target, pending.map((u) => u.id));
  }

  // ------------------------------------------------------------ dispatcher

  /** Start Ready tasks and goals whose dependencies are Done and whose member is under its limit. */
  async dispatch(): Promise<void> {
    if (this.dispatching) {
      this.dispatchAgain = true;
      return;
    }
    this.dispatching = true;
    try {
      do {
        this.dispatchAgain = false;
        this.startableSince();
        const ready = this.list({ status: ["ready"], omitPendingHarness: true }).sort(
          (a, b) => a.position - b.position,
        );
        for (const t of ready) {
          const cancelledDep = t.dependsOn.find((d) => this.row(d)?.status === "cancelled");
          if (cancelledDep) {
            this.setStatus(t.id, "needs_you", "dispatcher", "Dependency cancelled", {
              attention: `It depends on ${cancelledDep}, which was cancelled. ${this.team.tpl("Dependency cancelled")}`,
            });
            this.escalate(this.require(t.id), `cannot start: its dependency ${cancelledDep} was cancelled.`);
            this.changed();
            continue;
          }
          if (t.blockedBy.length) continue;
          if (this.atLimit(t)) continue;
          try {
            await this.start(t.id, "dispatcher", ["ready"]);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.setStatus(t.id, "needs_you", "dispatcher", "Could not start", { attention: `Could not start its agent: ${clip(msg, 600)}` });
            this.escalate(this.require(t.id), `could not start: ${clip(msg, 300)}`);
            this.changed();
          }
        }
        // Reviews that waited for a reviewer slot.
        for (const t of this.list({ status: ["review"], omitPendingHarness: true })) {
          if (awaitingStart(t.attention) && !t.reviewerThreadId) await this.startReview(t.id);
        }
        const waitingAfter = this.db.prepare(`SELECT id FROM tasks WHERE status = 'done' AND attention IN (?, ?) AND reviewer_thread_id IS NULL`).all(AWAITING_REVIEWER, AWAITING_HARNESS) as { id: string }[];
        for (const { id } of waitingAfter) await this.startReview(id);
      } while (this.dispatchAgain);
    } finally {
      this.dispatching = false;
      if (this.passSeen) this.changed();
      this.passSeen = false;
    }
  }

  // ------------------------------------------------------------ chasing

  private readonly chased = new Map<string, number>();

  /** Find work that has gone quiet and tell the Chief, at most hourly per task. */
  /**
   * Archive the threads of jobs that have been Done or Cancelled for a few
   * minutes and are no longer running. Catches jobs that finished before this
   * setting existed, cancelled jobs, and archives that failed at the time.
   * The threads stay openable from the job's card.
   */
  async sweepFinished(): Promise<number> {
    let archived = 0;
    const cutoff = Date.now() - 5 * 60_000;
    for (const t of this.list({ includeArchived: true, status: ["done", "cancelled"], omitPendingHarness: true })) {
      if ((t.finishedAt ?? t.updatedAt) > cutoff) continue;
      for (const threadId of [t.kind === "goal" ? null : t.threadId, t.reviewerThreadId]) {
        if (!threadId) continue;
        const live = await this.threadState(threadId);
        if (!live || live.archived || live.status === "active" || live.status === "starting") continue;
        try {
          await this.bb.sdk.threads.archive({ threadId });
          archived++;
        } catch (e) {
          this.bb.log.warn(`sweep ${t.id}: ${String(e)}`);
        }
      }
    }
    if (archived) this.changed();
    return archived;
  }

  async chase(): Promise<void> {
    const now = Date.now();
    // Goals waiting for @critic's sign-off: remind it after 30 min, tell the chief after 2 h.
    for (const t of this.list({ status: ["review"], omitPendingHarness: true })) {
      if (t.attention !== CRITIC_SIGNOFF) continue;
      const key = `${t.id}:signoff`;
      if (now - (this.chased.get(key) ?? 0) < 60 * 60_000) continue;
      if (now - t.updatedAt > 2 * 3600_000) {
        this.chased.set(key, now);
        this.escalate(t, `has waited ${Math.round((now - t.updatedAt) / 3600_000)} h for @critic's sign-off. ${this.team.tpl("Sign-off overdue")}`);
      } else if (now - t.updatedAt > 30 * 60_000) {
        this.chased.set(key, now);
        this.hooks.requestSignoff?.(t, t.summary ?? "(see the goal)");
      }
    }
    for (const t of this.list({ status: ["running", "needs_you"], omitPendingHarness: true })) {
      if (t.kind !== "task" || t.awaitingFollowUp) continue;
      const key = `${t.id}:${t.status}`;
      const last = this.chased.get(key) ?? 0;
      if (now - last < SILENCE_MS) continue;
      if (t.status === "needs_you" && now - t.updatedAt > 2 * 3600_000) {
        this.chased.set(key, now);
        this.escalate(t, `has been waiting in Needs you for ${Math.round((now - t.updatedAt) / 3600_000)} h: ${clip(t.attention ?? "", 300)}`);
      } else if (t.status === "running" && t.activeWatches === 0 && this.row(t.id)?.waiting_for) {
        // A question nobody answered: remind whoever asked for the job, at most hourly.
        const since = this.row(t.id)?.waiting_since ?? now;
        if (now - since > 30 * 60_000) {
          this.chased.set(key, now);
          this.escalate(t, `has waited ${Math.round((now - since) / 60_000)} min for ${t.waitingOn} to its question (\`bb bbot show ${t.id}\`); answer with \`bb bbot reply ${t.id} "…"\`.`);
        }
      } else if (t.status === "running" && t.activeWatches === 0 && t.threadId) {
        const id = t.threadId;
        const mark = this.turnMarks.get(id);
        const current = () => {
          if (this.turnMarks.get(id) !== mark) return null;
          const task = this.get(t.id);
          return task?.threadId === id && task.status === "running" && !task.activeWatches && !task.waitingSince ? task : null;
        };
        const live = await this.threadState(id);
        if (!live) continue;
        const facts = {
          active: live.status === "active" && !live.archived,
          updatedAt: live.updatedAt,
          lastAlert: this.chased.get(key),
        };
        if (silentMinutes(facts, now) !== "read" || !current()) continue;

        // Only a candidate for the existing hourly notice needs an event read.
        // Failed and empty reads leave the next pass free to try again.
        const latest = await this.bb.sdk.threads.events
          .list({ threadId: id, order: "desc", limit: "1" })
          .then((events) => events[0])
          .catch(() => undefined);
        if (!latest || latest.threadId !== id || !current()) continue;
        const eventAt = latest.createdAt ?? null;
        if (typeof silentMinutes({ ...facts, eventAt }, now) !== "number") continue;

        // A new turn or an owner change during the read invalidates the notice.
        const confirmed = await this.threadState(id);
        const task = current();
        if (!confirmed || !task || confirmed.updatedAt !== live.updatedAt) continue;
        const at = Date.now();
        const minutes = silentMinutes(
          {
            active: confirmed.status === "active" && !confirmed.archived,
            updatedAt: confirmed.updatedAt,
            lastAlert: this.chased.get(key),
            eventAt,
          },
          at,
        );
        if (typeof minutes === "number") {
          this.chased.set(key, at);
          this.escalate(task, `has been running with no thread activity for ${minutes} min; it may be stuck.`);
        }
      }
    }
  }

  // ------------------------------------------------------------ prompts

  private depContext(t: Task): string {
    if (t.dependsOn.length === 0) return "";
    const lines = t.dependsOn.map((d) => {
      const dep = this.get(d);
      return dep ? `- ${dep.id} "${dep.title}" (${STATUS_LABEL[dep.status]}): ${dep.summary ? clip(dep.summary, 1500) : "no summary"}` : `- ${d}: missing`;
    });
    return `\n## Results of the tasks this depends on\n${lines.join("\n")}\n`;
  }

  workerPrompt(t: Task): string {
    const parent = t.parentId ? this.get(t.parentId) : null;
    return [
      `Job ${t.id}: ${t.title}`,
      parent ? `Part of goal ${parent.id}: ${parent.title}.` : "",
      ((a) => `Asked for by ${a.who}: your progress and result go there by themselves; ask questions with \`bb bbot ask ${a.ask} "…"\`.`)(this.askAddress(t)),
      "",
      "## Brief",
      t.brief.trim() || `(${this.team.tpl("Job: no brief")})`,
      this.team.goalBlock(t.goalId),
      this.depContext(t),
      this.team.tpl("Job: first message"),
    ]
      .filter((l) => l !== "")
      .join("\n");
  }

  /** Standing instructions for a job's agent (they survive context compaction). */
  workerInstructions(t: Task): string {
    const spec = this.team.get(t.assignee);
    const review = t.reviewMode === "agent" ? ` ${this.team.tpl("Job: critic review")}` : t.reviewMode === "after" ? ` ${this.team.tpl("Job: review after")}` : t.reviewMode === "human" ? ` ${this.team.tpl("Job: user review")}` : "";
    const writer = spec && (spec.handle === "writer" || spec.handle === "ops") ? "" : `\n${this.team.tpl("Job: results to writer")}`;
    return [
      this.team.tpl("Job", { task: t.id, member: spec ? ` for @${spec.handle}, the team's ${spec.name}` : "", review, writer }),
      `#### Board notices\n${this.team.tpl("Board notices")}`,
      `#### Writing for the user\n${this.team.tpl("Writing for the user")}`,
      this.team.rulesPointer(),
      "",
      spec ? `## Your role (from ${spec.skillPath ?? "the team definition"})\n${this.team.memberBody(spec)}` : "",
      "",
      spec ? this.team.memoryBlock(spec, "job") : "",
    ]
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
  }

  private reviewHistory(taskId: string): { round: number; findings: string; answers: string[] }[] {
    const rows = this.db
      .prepare(
        `SELECT actor, kind, text FROM task_activity
         WHERE task_id = ? AND kind IN ('review', 'done', 'progress', 'status')
         ORDER BY at ASC, id ASC`,
      )
      .all(taskId) as { actor: string; kind: string; text: string }[];
    const rounds: { round: number; findings: string; answers: string[] }[] = [];
    let current: { round: number; findings: string; answers: string[] } | null = null;
    for (const r of rows) {
      if (r.kind === "status" && /^(Done|Cancelled) → /.test(r.text)) {
        rounds.length = 0;
        current = null;
        continue;
      }
      if (r.kind === "review") {
        if (/^(Approved|Review after Done approved)\b/.test(r.text)) {
          rounds.length = 0;
          current = null;
          continue;
        }
        const m = /^Changes requested \(round (\d+)\):\s*([\s\S]*)$/.exec(r.text);
        if (m) {
          current = { round: Number(m[1]), findings: (m[2] ?? "").trim(), answers: [] };
          rounds.push(current);
        }
        continue;
      }
      if (!current) continue;
      const text = r.text.trim();
      if (!text) continue;
      if (r.kind === "done") current.answers.push(`Submitted summary: ${text}`);
      else if (r.kind === "progress" && (text.startsWith("Worker note for review:") || r.actor.startsWith("worker:"))) {
        current.answers.push(text.startsWith("Worker note for review:") ? text : `Worker note: ${text}`);
      }
    }
    return rounds;
  }

  private formatReviewRounds(
    rounds: { round: number; findings: string; answers: string[] }[],
    heading: "###" | "####",
    opts: { markLatestOpen?: boolean; currentSummary?: string | null } = {},
  ): string {
    const cur = opts.currentSummary?.trim() || null;
    return rounds
      .map((r, i) => {
        const isLast = i === rounds.length - 1;
        const open = opts.markLatestOpen && isLast && r.answers.length === 0 ? " (open)" : "";
        const lines = [`${heading} Round ${r.round} findings${open}`, r.findings];
        if (r.answers.length > 0) {
          const formatted = r.answers.map((a) =>
            isLast && cur && a === `Submitted summary: ${cur}`
              ? '- Submitted summary: see "What the worker reported" above.'
              : `- ${a}`,
          );
          lines.push("", `${heading} Worker's answers after round ${r.round}`, ...formatted);
        }
        return lines.join("\n");
      })
      .join("\n\n");
  }

  private async oldThreadState(t: Task, row: Row, old: string | null, shownAnswers: Set<string>): Promise<string> {
    const lines: string[] = [];
    let dir: string | null = null;
    let branch: string | null = null;
    let lastOutput = "";
    let status: string | null = null;
    let provider: string | null = row.worker_provider;
    if (old) {
      const live = await Promise.resolve()
        .then(() => this.bb.sdk.threads.get({ threadId: old, include: "environment" }))
        .catch(() => null);
      if (live) {
        status = live.status;
        provider = provider ?? live.providerId;
        const env = "environment" in live ? live.environment : null;
        if (env?.path) dir = env.path;
        if (env?.branchName) branch = env.branchName;
      }
      const outRes = await Promise.resolve()
        .then(() => this.bb.sdk.threads.output({ threadId: old }))
        .catch(() => null);
      if (typeof outRes?.output === "string") lastOutput = outRes.output.trim();
      if (!lastOutput) {
        const events = await Promise.resolve()
          .then(() => this.bb.sdk.threads.events.list({ threadId: old, types: ["item/completed"], order: "desc", limit: "10" }))
          .catch(() => []);
        for (const e of events) {
          if (e.type === "item/completed" && e.data.item.type === "agentMessage" && e.data.item.text.trim()) {
            lastOutput = e.data.item.text.trim();
            break;
          }
        }
      }
    }
    if (!dir) {
      const move = this.db
        .prepare(`SELECT text FROM task_activity WHERE task_id = ? AND kind = 'note' AND text LIKE '%moved its thread to %' ORDER BY id DESC LIMIT 1`)
        .get(t.id) as { text: string } | undefined;
      const m = move && /moved its thread to (.+); continuing there$/.exec(move.text);
      if (m?.[1]) dir = m[1];
    }
    const meta = [row.worker_harness ?? provider, status].filter(Boolean).join(", ");
    if (old) lines.push(`- Thread: ${old}${meta ? ` (${meta})` : ""}`);
    if (dir) lines.push(`- Working directory: ${dir}${branch ? ` (branch ${branch})` : ""}`);
    if (t.userOutcome?.trim()) lines.push(`- Latest user outcome: ${t.userOutcome.trim()}`);
    const summary = t.summary?.trim();
    if (summary && !shownAnswers.has(summary)) lines.push(`- Latest reported summary: ${summary}`);
    if (t.waitingOn) lines.push(`- Active wait: ${t.waitingOn}`);
    if (shownAnswers.size === 0) {
      const notes = this.db
        .prepare(`SELECT text FROM task_activity WHERE task_id = ? AND kind = 'progress' AND actor LIKE 'worker:%' ORDER BY id DESC LIMIT 3`)
        .all(t.id) as { text: string }[];
      for (const n of notes.reverse()) {
        if (n.text.trim()) lines.push(`- Worker note: ${n.text.trim()}`);
      }
    }
    if (lastOutput && lastOutput !== summary) lines.push("", `Final reply from ${old}:`, clip(lastOutput, 6000));
    return lines.length ? `### Earlier thread final state\n${lines.join("\n")}` : "";
  }

  reviewerPrompt(t: Task): string {
    const history = t.reviewRounds > 0 ? this.reviewHistory(t.id) : [];
    const earlierRounds = history.length > 0
      ? [
          `## Earlier review rounds (round ${t.reviewRounds + 1})`,
          this.team.tpl("Critic review: later round"),
          "",
          this.formatReviewRounds(history, "###", { currentSummary: t.summary }),
        ].join("\n")
      : "";
    return [
      `Review job ${t.id}: ${t.title}`,
      "",
      "## The brief",
      t.brief.trim() || "(title only)",
      "",
      "## What the worker reported",
      t.summary ?? "(no summary)",
      ...(earlierRounds ? ["", earlierRounds] : []),
      "",
      t.threadId ? this.team.tpl("Critic review: worker thread", { thread: t.threadId }) : "",
      "",
      this.team.goalBlock(t.goalId),
      "",
      t.reviewMode === "after" ? this.team.tpl("Critic review: after") : "",
      this.team.tpl("Critic review: verdict"),
    ].join("\n");
  }

  /** Reviewer standing instructions: its skill only, no memory or team context (round 2+ prompt adds earlier findings and answers). */
  reviewerInstructions(t: Task): string {
    const spec = this.team.get(CRITIC);
    return [
      this.team.tpl("Critic review thread", { task: t.id }),
      "",
      spec ? `## Your role (from ${spec.skillPath ?? "the team definition"})\n${this.team.memberBody(spec)}` : "",
      "",
      this.team.rulesPointer(),
    ].join("\n");
  }

  coordinatorPrompt(t: Task): string {
    const kids = this.list({ includeArchived: true, parentId: t.id });
    const existing = kids.length
      ? kids.map((k) => `- ${k.id} [${STATUS_LABEL[k.status]}]${k.assignee ? ` @${k.assignee}` : ""} ${k.title}${k.dependsOn.length ? ` (after ${k.dependsOn.join(", ")})` : ""}`).join("\n")
      : "(none yet)";
    return [`Lead goal ${t.id}: ${t.title}`, "", "## Goal", t.brief.trim() || "(title only)", "", "## Jobs so far", existing].join("\n");
  }

  coordinatorInstructions(t: Task): string {
    const goal = t.goalId === null ? null : this.team.goalById(t.goalId);
    return [
      this.team.tpl("Goal lead", { goal: t.id, goalId: goal ? `O-${goal.id}` : t.id }),
      "",
      `## Goal: ${t.title}\n${t.brief}`,
      "",
      this.team.leadRole(),
      "",
      this.team.userFacingGuide(),
      "",
      `#### Board notices\n${this.team.tpl("Board notices")}`,
      `#### Goals on the board\n${this.team.tpl("Goals on the board")}`,
      `#### Writing for the user\n${this.team.tpl("Writing for the user")}`,
      this.team.rulesPointer(),
      "",
      `## Members you can assign\n${this.team.roster("writer")}`,
      "",
      this.team.section("How work flows"),
    ]
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
  }
}

/** Legacy ids (T-n, G-n) keep their form; names are lowercase. */
export function normalizeId(id: string): string {
  const m = id.trim().match(/^([tTgG])-?(\d+)$/);
  return m ? `${(m[1] as string).toUpperCase()}-${m[2]}` : id.trim().toLowerCase();
}

export const NAME_RE = /^[a-z0-9][a-z0-9.-]{1,39}$/;

/** Names that look like legacy ids (t5, g-7) would resolve to the wrong task. */
const LEGACY_RE = /^[tg]-?\d+$/;

export function validName(name: string, lookup?: ReadableLookup): string {
  assertReadableText(name, "Task name", lookup, { slugStyle: true });
  const n = name.trim().toLowerCase().replace(/\s+/g, "-");
  if (!NAME_RE.test(n) || LEGACY_RE.test(n)) throw new Error(`Task names are 2-40 lowercase letters, digits, dots or dashes, like "api-load-test"; got "${name}".`);
  return n;
}

const STOP = new Set(["a", "an", "the", "and", "or", "of", "for", "to", "on", "in", "at", "by", "with", "from", "into", "via", "as", "is", "be", "but", "not", "so", "that", "this", "one"]);

/** A short readable name from a title: the part after the last colon, first words, at most ~32 characters. */
function nameFromTitle(title: string): string {
  const colon = title.lastIndexOf(":");
  const head = colon >= 0 ? title.slice(0, colon).toLowerCase() : "";
  const tail = colon >= 0 ? title.slice(colon + 1) : title;
  const words = tail
    .toLowerCase()
    .replace(/(\d),(\d)/g, "$1$2")
    .replace(/[(),;\/!]+/g, " ")
    .replace(/[^a-z0-9.\s-]/g, "")
    .split(/[\s-]+/)
    .map((w) => w.replace(/^\.+|\.+$/g, ""))
    .filter((w) => w && !STOP.has(w));
  // Write-ups read better with what they are up front.
  const out: string[] = /\breport/.test(head) && words[0] !== "report" ? ["report"] : [];
  for (const w of words) {
    if (out.includes(w)) continue;
    if (out.length >= 5 || [...out, w].join("-").length > 32) break;
    out.push(w);
  }
  const name = sanitizeDerivedSlug(out.join("-"));
  const safe = NAME_RE.test(name) && !LEGACY_RE.test(name) ? name : `task-${name || "new"}`.slice(0, 32).replace(/-+$/, "");
  return findInternalIds(safe).length === 0 ? safe : "task-new";
}

function safeJsonArray(text: string): string[] {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
