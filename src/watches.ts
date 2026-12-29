// Durable job watchers. Each watcher polls one thing (GitLab MR, pipeline or
// job, a Slurm job, or any shell check), records every state change, and
// wakes the thread that created it on every change, on overdue, and when it
// cannot check. Polling never exceeds 30 minutes between checks.
import type { Database } from "better-sqlite3";
import { STATUS_LABEL, type TaskStatus, type Watch, type WatchEvent, type WatchKind } from "./contract";
import { Gitlab, parseGitlabRef, refLabel, type CheckResult } from "./gitlab";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { posix, resolve, sep } from "node:path";
import { clip, dbGeneration, minutes, pt, run, shortId, WORKSPACE_WRAPPER } from "./util";

export const MAX_INTERVAL_SEC = 30 * 60;
const MIN_INTERVAL_SEC = 60;
/** A watched GitLab pipeline or job keeps a row "running", so look often enough that its end shows soon. */
const GITLAB_RUN_INTERVAL_SEC = 15;
const ERROR_NOTIFY_THRESHOLD = 3;
const LOOK_EVERY_MS = 1_000;
const LOOK_LIMIT_MS = 500;

export const WATCH_QUIET_MIGRATIONS = [
  `ALTER TABLE watches ADD COLUMN overdue_notified_state TEXT`,
  `ALTER TABLE watches ADD COLUMN notify_intermediate INTEGER NOT NULL DEFAULT 0`,
];

export const WATCH_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS watches (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    label TEXT NOT NULL,
    url TEXT,
    host TEXT,
    until_re TEXT,
    thread_id TEXT,
    task_id TEXT,
    interval_sec INTEGER NOT NULL,
    eta_at INTEGER,
    phase TEXT NOT NULL,
    outcome TEXT,
    state TEXT,
    detail TEXT,
    last_checked_at INTEGER,
    next_check_at INTEGER,
    last_change_at INTEGER,
    error_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    overdue_notified_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS watch_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    watch_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    state TEXT NOT NULL,
    note TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS watch_events_by_watch ON watch_events(watch_id, at)`,
];

interface Row {
  id: string;
  kind: WatchKind;
  target: string;
  label: string;
  url: string | null;
  host: string | null;
  until_re: string | null;
  thread_id: string | null;
  task_id: string | null;
  interval_sec: number;
  eta_at: number | null;
  phase: Watch["phase"];
  outcome: Watch["outcome"];
  state: string | null;
  detail: string | null;
  last_checked_at: number | null;
  next_check_at: number | null;
  last_change_at: number | null;
  error_count: number;
  last_error: string | null;
  approval_id: number | null;
  overdue_notified_at: number | null;
  overdue_notified_state?: string | null;
  notify_intermediate?: number;
  created_at: number;
}

export interface AddWatchInput {
  kind: WatchKind | null;
  target: string;
  label: string | null;
  etaMinutes: number | null;
  intervalMinutes: number | null;
  until: string | null;
  host: string | null;
  threadId: string | null;
  taskId: string | null;
  /** Free-form command checks from agents wait for the user's approval. */
  pendingApproval?: boolean;
  /** Opt in to waking the caller on non-terminal intermediate state changes (default: off). */
  notifyIntermediate?: boolean;
}

export type Notify = (watch: Watch, message: string) => Promise<void>;

const SLURM_TERMINAL: Record<string, CheckResult["outcome"]> = {
  COMPLETED: "success",
  FAILED: "failure",
  TIMEOUT: "failure",
  OUT_OF_MEMORY: "failure",
  NODE_FAIL: "failure",
  BOOT_FAIL: "failure",
  DEADLINE: "failure",
  PREEMPTED: "failure",
  CANCELLED: "cancelled",
};

export class Watches {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly gitlab: Gitlab,
    private readonly root: () => string,
    private readonly notify: Notify,
    private readonly authorized: (watch: Watch) => boolean,
    private readonly changed: () => void,
    /** Instruction text from agent-team/references/bb.md. */
    private readonly tpl: (name: string, vars?: Record<string, string>) => string = () => "",
  ) {}

  private listCache: { key: string; at: number; nextExpiryAt: number; watches: Watch[] } | null = null;

  private toWatch(r: Row, now = Date.now()): Watch {
    return {
      id: r.id,
      kind: r.kind,
      target: r.target,
      label: r.label,
      url: r.url,
      host: r.host,
      until: r.until_re,
      threadId: r.thread_id,
      taskId: r.task_id,
      intervalSec: r.interval_sec,
      etaAt: r.eta_at,
      phase: r.phase,
      outcome: r.outcome,
      state: r.state,
      detail: r.detail,
      lastCheckedAt: r.last_checked_at,
      nextCheckAt: r.next_check_at,
      lastChangeAt: r.last_change_at,
      errorCount: r.error_count,
      lastError: r.last_error,
      approvalId: r.approval_id ?? null,
      createdAt: r.created_at,
      overdue: r.phase === "watching" && r.eta_at !== null && now > r.eta_at,
      notifyIntermediate: Boolean(r.notify_intermediate),
    };
  }

  get(id: string): Watch | null {
    const row = this.db.prepare(`SELECT * FROM watches WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.toWatch(row) : null;
  }

  require(id: string): Watch {
    const w = this.get(id);
    if (!w) throw new Error(`No watcher ${id}. Run \`bb bbot watches --all\` to see ids.`);
    return w;
  }

  /** `taskId` narrows the whole history to one job's watches. */
  list(opts: { includeFinished: boolean; taskId?: string }): Watch[] {
    const now = Date.now();
    if (!opts.includeFinished) {
      const key = dbGeneration(this.db);
      const cached = this.listCache;
      if (cached && cached.key === key && now >= cached.at && now < cached.nextExpiryAt) return cached.watches.slice();
      const rows = this.db
        .prepare(
          `SELECT * FROM watches WHERE (phase = 'watching' OR last_change_at > ?)
           ORDER BY CASE phase WHEN 'watching' THEN 0 ELSE 1 END, COALESCE(last_change_at, created_at) DESC LIMIT 500`,
        )
        .all(now - 24 * 3600_000) as Row[];
      let nextExpiryAt = Infinity;
      for (const r of rows) {
        if (r.phase !== "watching" && r.last_change_at !== null) nextExpiryAt = Math.min(nextExpiryAt, r.last_change_at + 24 * 3600_000);
        if (r.phase === "watching" && r.eta_at !== null && now <= r.eta_at) nextExpiryAt = Math.min(nextExpiryAt, r.eta_at + 1);
      }
      const watches = rows.map((r) => this.toWatch(r, now));
      this.listCache = { key, at: now, nextExpiryAt, watches };
      return watches.slice();
    }
    const { taskId } = opts;
    const rows = this.db
      .prepare(
        `SELECT * FROM watches ${taskId ? "WHERE task_id = ?" : ""}
         ORDER BY CASE phase WHEN 'watching' THEN 0 ELSE 1 END, COALESCE(last_change_at, created_at) DESC LIMIT 500`,
      )
      .all(...(taskId ? [taskId] : [])) as Row[];
    return rows.map((r) => this.toWatch(r, now));
  }

  events(id: string): WatchEvent[] {
    return this.db
      .prepare(`SELECT at, state, note FROM watch_events WHERE watch_id = ? ORDER BY at DESC LIMIT 200`)
      .all(id) as WatchEvent[];
  }

  /** An active or pending watcher for the same thing from the same thread, if any. */
  duplicateOf(kind: WatchKind, target: string, threadId: string | null): Watch | null {
    const r = this.db
      .prepare(`SELECT id FROM watches WHERE phase IN ('watching', 'pending') AND kind = ? AND target = ? AND COALESCE(thread_id,'') = ?`)
      .get(kind, target.trim(), threadId ?? "") as { id: string } | undefined;
    return r ? this.require(r.id) : null;
  }

  add(input: AddWatchInput): Watch {
    const target = input.target.trim();
    let kind = input.kind;
    let label = input.label?.trim() || "";
    let url: string | null = null;
    let normalized = target;
    const ref = parseGitlabRef(target);
    const resolveTask = (id: string): { id: string; title: string } | undefined => {
      const key = id.trim().toLowerCase();
      const direct = this.db.prepare(`SELECT id, title FROM tasks WHERE id = ?`).get(key) as { id: string; title: string } | undefined;
      if (direct) return direct;
      const alias = this.db.prepare(`SELECT new FROM task_alias WHERE old = ?`).get(key) as { new: string } | undefined;
      return alias ? (this.db.prepare(`SELECT id, title FROM tasks WHERE id = ?`).get(alias.new) as { id: string; title: string } | undefined) : undefined;
    };
    if (kind === null) {
      if (ref) kind = ref.kind;
      else if (/^\d+$/.test(target)) kind = "slurm";
      else if (resolveTask(target)) kind = "task";
      else
        throw new Error(
          `"${clip(target, 120)}" is not a GitLab URL, group/project!iid, Slurm job id, or board task id. For a shell check pass it with --command.`,
        );
    }
    if (kind === "mr" || kind === "pipeline" || kind === "job") {
      if (!ref) throw new Error(`Cannot read a GitLab ${kind} from "${clip(target, 120)}". Pass its URL or group/project!iid.`);
      if (ref.kind !== kind) throw new Error(`"${clip(target, 120)}" is a GitLab ${ref.kind}, not a ${kind}.`);
      normalized = ref.url;
      url = ref.url;
      label ||= refLabel(ref);
    } else if (kind === "slurm") {
      if (!/^\d+(_\d+)?$/.test(target)) throw new Error("A Slurm watcher needs a numeric job id.");
      if (!input.host) throw new Error(/* @site slurmHint */ "A Slurm watcher needs --host (an SSH alias known to ssh, such as cluster).");
      label ||= `Slurm ${target} on ${input.host}`;
    } else if (kind === "task") {
      const watched = resolveTask(target);
      if (!watched) throw new Error(`No board task "${clip(target, 120)}".`);
      if (input.taskId && watched.id === input.taskId) throw new Error("A task cannot watch itself.");
      normalized = watched.id;
      label ||= `task ${watched.id}`;
    } else if (kind === "files") {
      // host:glob — counted with `ls -1d` on that host. The glob is limited to a
      // safe character set, so it can be put in a remote command line verbatim.
      const m = target.match(/^([\w.@-]+):(.+)$/);
      if (!m || !/^[\w./*?~-]+$/.test(m[2] as string) || (m[2] as string).includes(".."))
        throw new Error(/* @site filesHint */ "A files watcher needs <host>:<glob>, e.g. cluster:/work/results/*.json. Use local for this machine.");
      if (input.until && !/^\d+$/.test(input.until)) throw new Error("For a files watcher, --until is the file count that means finished, e.g. 4.");
      label ||= `${m[2]} on ${m[1]}`;
    } else {
      // Free-form shell checks run only after the user approves them (see
      // server.ts); the read-only screen is advice shown with the request.
      label ||= clip(target, 60);
    }
    if (input.until && kind !== "files") {
      try {
        new RegExp(input.until);
      } catch {
        throw new Error(`--until is not a valid regular expression: ${input.until}`);
      }
    }
    if (input.host && !/^[\w.@-]+$/.test(input.host)) throw new Error("--host must be an SSH alias.");
    // A late request must not watch for a job that already closed; a met goal still routes updates to its lead.
    const [parent] = this.closedJobs(input.taskId);
    if (parent) throw new Error(input.pendingApproval ? "Use an open task." : `${parent.id} is already ${STATUS_LABEL[parent.status]}.`);

    const dup = this.db
      .prepare(`SELECT id FROM watches WHERE phase IN ('watching', 'pending') AND kind = ? AND target = ? AND COALESCE(thread_id,'') = ?`)
      .get(kind, normalized, input.threadId ?? "") as { id: string } | undefined;
    if (dup) return this.require(dup.id);

    const now = Date.now();
    const intervalSec = input.intervalMinutes === null && (kind === "pipeline" || kind === "job")
      ? GITLAB_RUN_INTERVAL_SEC
      : Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, Math.round((input.intervalMinutes ?? defaultInterval(kind)) * 60)));
    const id = `w${shortId()}`;
    this.db
      .prepare(
        `INSERT INTO watches (id, kind, target, label, url, host, until_re, thread_id, task_id,
          interval_sec, eta_at, phase, next_check_at, notify_intermediate, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        normalized,
        label,
        url,
        input.host,
        input.until,
        input.threadId,
        input.taskId,
        intervalSec,
        input.etaMinutes === null ? null : now + input.etaMinutes * 60_000,
        input.pendingApproval ? "pending" : "watching",
        input.pendingApproval ? null : now,
        input.notifyIntermediate ? 1 : 0,
        now,
      );
    this.changed();
    return this.require(id);
  }

  setApproval(id: string, approvalId: number): void {
    this.db.prepare(`UPDATE watches SET approval_id = ? WHERE id = ?`).run(approvalId, id);
  }

  /** Closed jobs that must not be watched for: this one, or any with a live watcher. */
  closedJobs(id?: string | null): { id: string; status: TaskStatus }[] {
    return this.db.prepare(`SELECT t.id, t.status FROM tasks t LEFT JOIN goals g ON g.id = t.goal_id AND t.kind = 'goal'
      WHERE t.status IN ('done', 'cancelled') AND g.status IS NOT 'met'
        AND ${id === undefined ? "t.id IN (SELECT task_id FROM watches WHERE phase IN ('watching', 'pending'))" : "t.id = ?"}`)
      .all(...(id === undefined ? [] : [id])) as { id: string; status: TaskStatus }[];
  }

  byApproval(id: number): Watch | null {
    const row = this.db.prepare("SELECT * FROM watches WHERE approval_id = ? AND phase IN ('watching', 'pending')").get(id) as Row | undefined;
    return row ? this.toWatch(row) : null;
  }

  /** The user decided on a pending command check. */
  resolvePending(approvalId: number, granted: boolean): Watch | null {
    const row = this.db.prepare(`SELECT * FROM watches WHERE approval_id = ? AND phase = 'pending'`).get(approvalId) as Row | undefined;
    if (!row) return null;
    const now = Date.now();
    if (granted) {
      if (!this.authorized(this.toWatch(row))) throw new Error(`A-${approvalId} is already withdrawn.`);
      // The ETA clock starts when the check starts.
      const etaShift = row.eta_at === null ? null : row.eta_at + (now - row.created_at);
      this.db.prepare(`UPDATE watches SET phase = 'watching', next_check_at = ?, eta_at = ? WHERE id = ?`).run(now, etaShift, row.id);
      this.event(row.id, "approved", "Check approved by the user");
    } else {
      this.db.prepare(`UPDATE watches SET phase = 'stopped', last_change_at = ? WHERE id = ?`).run(now, row.id);
      this.event(row.id, "denied", "Check denied by the user");
    }
    this.changed();
    return this.require(row.id);
  }

  /** Stop every active or pending watcher of a task (cancel, delete, done, stop). */
  stopForTask(taskId: string, note: string): number {
    const ids = (this.db.prepare(`SELECT id FROM watches WHERE task_id = ? AND phase IN ('watching', 'pending')`).all(taskId) as { id: string }[]).map((r) => r.id);
    for (const id of ids) {
      this.db.prepare(`UPDATE watches SET phase = 'stopped', next_check_at = NULL, last_change_at = ? WHERE id = ?`).run(Date.now(), id);
      this.event(id, "stopped", note);
    }
    if (ids.length) this.changed();
    return ids.length;
  }

  stop(id: string): Watch {
    this.require(id);
    this.db.prepare(`UPDATE watches SET phase = 'stopped', next_check_at = NULL, last_change_at = ? WHERE id = ?`).run(Date.now(), id);
    this.event(id, "stopped", "Stopped by request");
    this.changed();
    return this.require(id);
  }

  setEta(id: string, etaMinutes: number): Watch {
    this.require(id);
    this.db.prepare(`UPDATE watches SET eta_at = ?, overdue_notified_at = NULL, overdue_notified_state = NULL WHERE id = ?`).run(Date.now() + etaMinutes * 60_000, id);
    this.changed();
    return this.require(id);
  }

  dueIds(): string[] {
    return (
      this.db
        .prepare(`SELECT id FROM watches WHERE phase = 'watching' AND (next_check_at IS NULL OR next_check_at <= ?) ORDER BY next_check_at LIMIT 50`)
        .all(Date.now()) as { id: string }[]
    ).map((r) => r.id);
  }

  private looks = new Map<string, { busy: boolean; nextAt: number; found: boolean }>();
  /**
   * Watches whose files now all exist, so check() can end them ahead of its regular time. A look never
   * blocks the server: it is asynchronous, one at a time per watch, and answered within LOOK_LIMIT_MS;
   * a slow one is repeated less often. Only plain patterns (no `**`) under the workspace or the temp
   * folder qualify, since other disks may be network storage that can stall. Everything else, a watch
   * whose last check failed, and one already reported here is left to the regular check.
   */
  async localFilesReady(): Promise<string[]> {
    const rows = this.db.prepare(`SELECT id, target, until_re FROM watches WHERE phase = 'watching' AND kind = 'files' AND target LIKE 'local:%' AND until_re IS NOT NULL AND error_count = 0`)
      .all() as { id: string; target: string; until_re: string }[];
    const ids = new Set(rows.map((r) => r.id));
    for (const [id, look] of this.looks) if (!ids.has(id) && !look.busy) this.looks.delete(id);
    const ready = await Promise.all(rows.map(async (r) => {
      const path = this.quickPath(r.target.slice("local:".length));
      const look = this.looks.get(r.id) ?? { busy: false, nextAt: 0, found: false };
      this.looks.set(r.id, look);
      if (!path || look.busy || look.found || performance.now() < look.nextAt) return null;
      const from = performance.now();
      look.busy = true;
      const seen = hasFiles(path, Number(r.until_re)).catch(() => false).finally(() => {
        look.busy = false;
        look.nextAt = performance.now() + Math.max(LOOK_EVERY_MS, (performance.now() - from) * 50);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((done) => { timer = setTimeout(() => done(false), LOOK_LIMIT_MS); });
      look.found = await Promise.race([seen, late]);
      clearTimeout(timer);
      return look.found ? r.id : null;
    }));
    return ready.filter((id): id is string => id !== null);
  }

  /** The full pattern when a quick look is safe, else null. */
  private quickPath(pattern: string): string | null {
    if (pattern.includes("**")) return null;
    const path = resolve(this.root(), pattern);
    return [this.root(), tmpdir()].some((dir) => path.startsWith(resolve(dir) + sep)) ? path : null;
  }

  /** Send at most one overdue notice per watch state; afterwards the card flag stays overdue without waking the thread again until state or ETA changes. */
  async sweepOverdue(): Promise<void> {
    const now = Date.now();
    const rows = this.db
      .prepare(`SELECT * FROM watches WHERE phase = 'watching' AND eta_at IS NOT NULL AND eta_at < ?`)
      .all(now) as Row[];
    for (const row of rows) {
      const stateKey = row.state ?? "__unchecked__";
      if (row.overdue_notified_at !== null && (row.overdue_notified_state === null || row.overdue_notified_state === undefined || row.overdue_notified_state === stateKey)) {
        continue;
      }
      this.db.prepare(`UPDATE watches SET overdue_notified_at = ?, overdue_notified_state = ? WHERE id = ?`).run(now, stateKey, row.id);
      const w = this.toWatch(row);
      this.event(row.id, "overdue", `Expected by ${pt(row.eta_at)}`);
      await this.notify(
        w,
        `OVERDUE by ${minutes(now - (row.eta_at as number))}: ${w.label} is still "${w.state ?? "not yet checked"}" (expected by ${pt(row.eta_at)}). ${this.tpl("Watch overdue", { watch: w.id })} (No further overdue reminders for this state; the board card remains flagged overdue.)`,
      );
      this.changed();
    }
  }

  /** Check one watcher now. Safe to call concurrently; overlapping calls no-op. */
  async check(id: string, signal?: AbortSignal): Promise<Watch> {
    if (this.inFlight.has(id)) return this.require(id);
    this.inFlight.add(id);
    try {
      const w = this.require(id);
      if (w.phase !== "watching") return w;
      if (!this.authorized(w)) return this.stop(id);
      const now = Date.now();
      let result: CheckResult;
      try {
        result = await this.observe(w, signal);
      } catch (error) {
        const message = clip(error instanceof Error ? error.message : String(error), 600);
        const count = w.errorCount + 1;
        const backoff = Math.min(MAX_INTERVAL_SEC, w.intervalSec * Math.min(4, count)) * 1000;
        const res = this.db
          .prepare(`UPDATE watches SET error_count = ?, last_error = ?, last_checked_at = ?, next_check_at = ? WHERE id = ? AND phase = 'watching'`)
          .run(count, message, now, now + backoff, id);
        if (res.changes === 0) return this.require(id);
        if (count === ERROR_NOTIFY_THRESHOLD) {
          this.event(id, "check-error", message);
          await this.notify(
            w,
            `CANNOT CHECK ${w.label}: ${count} consecutive failures. Last error: ${message}. The watcher keeps retrying every ${minutes(backoff)}.`,
          );
        }
        this.changed();
        return this.require(id);
      }

      const changed = result.state !== w.state;
      const phase = result.terminal ? "finished" : "watching";
      const upd = this.db
        .prepare(
          `UPDATE watches SET state = ?, detail = ?, phase = ?, outcome = ?, last_checked_at = ?,
            next_check_at = ?, last_change_at = CASE WHEN ? THEN ? ELSE last_change_at END,
            error_count = 0, last_error = NULL WHERE id = ? AND phase = 'watching'`,
        )
        .run(
          result.state,
          result.detail,
          phase,
          result.outcome,
          now,
          result.terminal ? null : now + w.intervalSec * 1000,
          changed ? 1 : 0,
          now,
          id,
        );
      // Stopped while the check ran (task cancelled, done or stopped): drop it.
      if (upd.changes === 0) return this.require(id);
      // The first observation is the baseline the caller already saw; terminal
      // outcomes always wake the caller, while intermediate state changes wake
      // only when opted in (--all-states / notifyIntermediate).
      if ((changed && w.state !== null) || result.terminal) {
        this.event(id, result.state, result.detail);
        if (changed && !result.terminal) {
          if (w.notifyIntermediate && w.etaAt !== null && now > w.etaAt) {
            this.db.prepare(`UPDATE watches SET overdue_notified_at = ?, overdue_notified_state = ? WHERE id = ?`).run(now, result.state, id);
          } else {
            this.db.prepare(`UPDATE watches SET overdue_notified_at = NULL, overdue_notified_state = NULL WHERE id = ?`).run(id);
          }
        }
        if (result.terminal || w.notifyIntermediate) {
          const next = this.require(id);
          const from = w.state === null ? "" : ` (was "${w.state}")`;
          const eta =
            w.etaAt === null
              ? ""
              : result.terminal
                ? ` Expected by ${pt(w.etaAt)}; finished ${now > w.etaAt ? `${minutes(now - w.etaAt)} late` : "on time"}.`
                : ` Expected by ${pt(w.etaAt)}.`;
          const head = result.terminal
            ? `FINISHED (${result.outcome}): ${w.label} is "${result.state}"${from}.`
            : `${w.label} is now "${result.state}"${from}.`;
          const detail = result.detail ? `\n${clip(result.detail, 1800)}` : "";
          const link = w.url ? `\n${w.url}` : "";
          const remainder = result.terminal && w.taskId && activeWatchSummary(this.db, w.taskId).count === 0
            ? `\nNo active watchers remain on ${w.taskId}. Continue now and finish your turn with \`bb bbot done\`, another \`bb bbot watch\`, or \`bb bbot block\`.`
            : "";
          await this.notify(next, `${head}${eta}${link}${detail}${remainder}`);
        }
      }
      // A frequent check that saw nothing new does not make every open page refetch.
      if (changed || result.terminal || w.errorCount > 0 || w.lastCheckedAt === null || now - w.lastCheckedAt >= MIN_INTERVAL_SEC * 1000) this.changed();
      return this.require(id);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Immediately check active task watchers targeting `targetTaskId` after a status change. */
  async checkTargetTask(targetTaskId: string): Promise<void> {
    const ids = (this.db.prepare(`SELECT id FROM watches WHERE phase = 'watching' AND kind = 'task' AND target = ?`).all(targetTaskId) as { id: string }[]).map((r) => r.id);
    await Promise.all(ids.map((id) => this.check(id).catch(() => undefined)));
  }

  private async observe(w: Watch, signal?: AbortSignal): Promise<CheckResult> {
    if (w.kind === "task") {
      const row = this.db.prepare(`SELECT id, title, status, attention, summary FROM tasks WHERE id = ?`).get(w.target) as
        { id: string; title: string; status: string; attention: string | null; summary: string | null } | undefined;
      if (!row) return { state: "deleted", terminal: true, outcome: "cancelled", detail: `Task ${w.target} no longer exists.` };
      const matchedUntil = w.until ? new RegExp(w.until).test(row.status) : false;
      const terminal = matchedUntil || row.status === "done" || row.status === "cancelled";
      const outcome = row.status === "cancelled" ? "cancelled" : terminal ? "success" : null;
      const detail = row.status === "done" && row.summary
        ? clip(row.summary, 1200)
        : row.status === "needs_you" && row.attention
          ? clip(row.attention, 600)
          : null;
      return { state: row.status, terminal, outcome, detail };
    }
    if (w.kind === "mr" || w.kind === "pipeline" || w.kind === "job") {
      const ref = parseGitlabRef(w.target);
      if (!ref) throw new Error(`Unreadable GitLab target ${w.target}`);
      return this.gitlab.check(ref, signal, w.state);
    }
    const sshCmd = WORKSPACE_WRAPPER ? `${this.root()}/${WORKSPACE_WRAPPER}` : "ssh";
    const sshArgs = (host: string, remote: string) => (WORKSPACE_WRAPPER ? ["ssh", host, remote] : [host, remote]);
    if (w.kind === "slurm") {
      const res = await run(
        sshCmd,
        sshArgs(w.host as string, `sacct -j ${w.target} -X -n -P -o State,ExitCode,Elapsed,NodeList | head -1`),
        { cwd: this.root(), timeoutMs: 90_000, signal },
      );
      if (res.code !== 0) throw new Error(`sacct via ${WORKSPACE_WRAPPER ? `${WORKSPACE_WRAPPER} ssh` : "ssh"} ${w.host} failed: ${clip(res.stderr || res.stdout, 300)}`);
      const [stateRaw = "", exit = "", elapsed = "", nodes = ""] = res.stdout.trim().split("|");
      const state = stateRaw.split(" ")[0] || "UNKNOWN";
      const outcome = SLURM_TERMINAL[state] ?? null;
      return {
        state,
        terminal: outcome !== null,
        outcome,
        detail: `exit ${exit || "?"}, elapsed ${elapsed || "?"}${nodes ? `, nodes ${nodes}` : ""}`,
      };
    }
    if (w.kind === "files") {
      const [host, glob] = [w.target.slice(0, w.target.indexOf(":")), w.target.slice(w.target.indexOf(":") + 1)];
      const cmd = `ls -1d -- ${glob} 2>/dev/null | wc -l`;
      const res =
        host === "local"
          ? // zsh: nullglob drops patterns that match nothing, and the -e test drops literal paths
            // that do not exist (a literal path is not a pattern, so nullglob alone keeps it).
            await run("/bin/zsh", ["-c", `setopt nullglob; n=0; for p in ${glob}; do [[ -e $p || -L $p ]] && (( n++ )); done; print -- $n`], { cwd: this.root(), timeoutMs: 60_000, signal })
          : await run(sshCmd, sshArgs(host, cmd), { cwd: this.root(), timeoutMs: 90_000, signal });
      if (res.code !== 0 && !res.stdout.trim()) throw new Error(`file count on ${host} failed: ${clip(res.stderr, 300)}`);
      const count = Number(res.stdout.trim().split("\n").pop() ?? "0") || 0;
      const want = w.until ? Number(w.until) : null;
      const done = want !== null && count >= want;
      return { state: `${count} file${count === 1 ? "" : "s"}${want !== null ? ` of ${want}` : ""}`, terminal: done, outcome: done ? "success" : null, detail: null };
    }
    // Direct read-only allowlist runs without a shell; approved shell checks run in zsh.
    const parsed = parseAutoRunCommand(w.target);
    const res = parsed.ok
      ? await run(parsed.program, parsed.args, { cwd: this.root(), timeoutMs: 120_000, signal })
      : await run("/bin/zsh", ["-lc", w.target], { cwd: this.root(), timeoutMs: 120_000, signal });
    if (res.timedOut) throw new Error("check command timed out after 120 s");
    const out = (res.stdout.trim() || res.stderr.trim()).split("\n");
    const first = clip(out[out.length - 1] ?? "", 200);
    const state = `${first || "(no output)"}${res.code === 0 ? "" : ` [exit ${res.code}]`}`;
    if (w.until) {
      // Multiline so "^4$" matches a line, regardless of trailing newlines.
      const matched = new RegExp(w.until, "m").test(res.stdout.slice(-65_536));
      return {
        state,
        terminal: matched,
        outcome: matched ? (res.code === 0 ? "success" : "failure") : null,
        detail: out.length > 1 ? clip(out.slice(-8).join("\n"), 1200) : null,
      };
    }
    return { state, terminal: false, outcome: null, detail: out.length > 1 ? clip(out.slice(-8).join("\n"), 1200) : null };
  }

  private event(id: string, state: string, note: string | null) {
    this.db.prepare(`INSERT INTO watch_events (watch_id, at, state, note) VALUES (?, ?, ?, ?)`).run(id, Date.now(), state, note);
  }

  counts() {
    return this.db.prepare(`SELECT COUNT(*) overdue FROM watches WHERE phase = 'watching' AND eta_at < ?`).get(Date.now()) as { overdue: number };
  }

}

/** Whether at least `count` files match; stops at the first `count`. */
async function hasFiles(path: string, count: number): Promise<boolean> {
  if (!/[*?[\]{}()!+@\\]/.test(path)) return count <= 1 && fs.stat(path).then(() => true);
  let n = 0;
  for await (const _ of fs.glob(path)) if (++n >= count) return true;
  return false;
}

function defaultInterval(kind: WatchKind): number {
  return kind === "task" ? 1 : kind === "mr" ? 10 : kind === "command" ? 10 : 5;
}

const watchFields = `label, CASE WHEN phase = 'pending' AND approval_id IS NULL THEN 'in review' WHEN phase = 'pending' THEN 'awaiting approval' ELSE state END AS state`;
type WatchState = { label: string; state: string | null };

export function activeWatchSummary(db: Database, taskId: string) {
  return summarize(db.prepare(`SELECT ${watchFields} FROM watches WHERE task_id = ? AND phase IN ('watching', 'pending') ORDER BY created_at`)
    .all(taskId) as WatchState[]);
}

export function activeWatchSummaries(db: Database) {
  const rows = db.prepare(`SELECT task_id, ${watchFields} FROM watches WHERE task_id IS NOT NULL AND phase IN ('watching', 'pending') ORDER BY created_at`)
    .all() as (WatchState & { task_id: string })[];
  const byTask = new Map<string, WatchState[]>();
  for (const row of rows) {
    const group = byTask.get(row.task_id) ?? [];
    group.push(row);
    byTask.set(row.task_id, group);
  }
  return (id: string) => summarize(byTask.get(id) ?? []);
}

function summarize(rows: WatchState[]) {
  const first = rows[0];
  return {
    count: rows.length,
    waitingOn: first ? `${first.label}${first.state ? ` · ${first.state}` : ""}${rows.length > 1 ? ` (+${rows.length - 1})` : ""}` : null,
  };
}

// Strict fail-closed allowlist for no-approval command checks.
// Only plain local read-only commands tokenized into literal arguments pass,
// and Watches.observe() executes them directly via execHostFile (never a shell).
// Arbitrary shell syntax, redirections, pipes, substitutions, stdin ("-"),
// network tools, remote commands, and unlisted programs/options all wait for approval.
export type ParsedAutoRun =
  | { ok: true; program: string; args: string[] }
  | { ok: false; reason: string };

const UNQUOTED_SHELL_META = /[|&;<>(){}[\]*?~#$`\\!]/;
const CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f]/;
const SAFE_GIT_REF = /^[A-Za-z0-9._/@^~-]+$/;
const AUTO_RUN_PROGRAMS = new Set(["echo", "grep", "head", "tail", "cat", "wc", "ls", "stat", "test", "git"]);
const GREP_SHORT_CLUSTER = /^-[ivclLnqsFEwxoHa]+$/;
const GREP_LONG_FLAGS = new Set([
  "--ignore-case", "--invert-match", "--count", "--files-with-matches", "--files-without-match",
  "--line-number", "--quiet", "--silent", "--no-messages", "--fixed-strings", "--extended-regexp",
  "--word-regexp", "--line-regexp", "--only-matching", "--with-filename", "--no-filename", "--text",
]);
const GREP_INT_OPTS = new Set(["-m", "--max-count", "-A", "--after-context", "-B", "--before-context", "-C", "--context"]);
const TEST_UNARY = new Set(["-e", "-f", "-d", "-s", "-L", "-r"]);
const GIT_STATUS_FLAGS = new Set(["-s", "--short", "-b", "--branch", "--porcelain", "-uno", "--untracked-files=no", "--untracked-files=normal"]);
const GIT_REV_PARSE_FLAGS = new Set(["--short", "--abbrev-ref", "--is-inside-work-tree", "--verify"]);
const GIT_DESCRIBE_FLAGS = new Set(["--tags", "--always", "--abbrev=0", "--exact-match"]);
const GIT_LOG_FLAGS = new Set(["--oneline", "--no-decorate"]);
const NUMERIC_SHORT = /^-[1-9]\d*$/;

// Explicit stdin and terminal aliases ("/dev/stdin", "/dev/fd/0", "/proc/self/fd/0", "/dev/tty"):
// checks run with an open stdin pipe that never receives input, so reading one hangs until the timeout.
const STDIN_ALIAS = /(^|\/)(dev\/(stdin|tty\w*|pts|fd)|proc\/.+\/fd)(\/|$)/;

function isSafePathArg(arg: string): boolean {
  return arg.length > 0 && arg !== "-" && !STDIN_ALIAS.test(posix.normalize(arg));
}

function tokenizeLiteral(command: string): { ok: true; words: string[] } | { ok: false; reason: string } {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, reason: "empty command" };
  if (CONTROL_CHARS.test(command)) return { ok: false, reason: "newlines and control characters need approval" };
  const words: string[] = [];
  let i = 0;
  const n = trimmed.length;
  while (i < n) {
    while (i < n && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
    if (i >= n) break;
    const ch = trimmed[i] as string;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let word = "";
      let closed = false;
      while (i < n) {
        const c = trimmed[i] as string;
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        if (quote === '"' && (c === "$" || c === "`" || c === "\\")) {
          return { ok: false, reason: "expansions and escapes inside double quotes need approval" };
        }
        word += c;
        i++;
      }
      if (!closed) return { ok: false, reason: "unclosed quote" };
      if (i < n && trimmed[i] !== " " && trimmed[i] !== "\t") {
        return { ok: false, reason: "mixed quoted and unquoted tokens need approval" };
      }
      words.push(word);
    } else {
      let word = "";
      while (i < n && trimmed[i] !== " " && trimmed[i] !== "\t") {
        const c = trimmed[i] as string;
        if (c === "'" || c === '"') {
          return { ok: false, reason: "mixed quoted and unquoted tokens need approval" };
        }
        if (UNQUOTED_SHELL_META.test(c)) {
          return { ok: false, reason: `shell syntax "${c}" needs approval` };
        }
        word += c;
        i++;
      }
      if (word.startsWith("=")) return { ok: false, reason: 'shell syntax "=" needs approval' };
      words.push(word);
    }
  }
  return words.length ? { ok: true, words } : { ok: false, reason: "empty command" };
}

function validateEcho(args: string[]): string | null {
  if (args.length === 0) return "echo requires an argument";
  const start = args[0] === "-n" ? 1 : 0;
  if (start >= args.length) return "echo requires a non-option argument";
  for (let i = start; i < args.length; i++) {
    if ((args[i] as string).startsWith("-")) return `echo option "${args[i]}" needs approval`;
  }
  return null;
}

function validateGrep(args: string[]): string | null {
  let explicitPatterns = 0;
  let afterEnd = false;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!afterEnd && a === "--") {
      afterEnd = true;
      continue;
    }
    if (!afterEnd && a.startsWith("-")) {
      if (a === "-e" || a === "--regexp") {
        if (i + 1 >= args.length) return `grep option "${a}" is missing a pattern`;
        explicitPatterns++;
        i++;
        continue;
      }
      if (GREP_INT_OPTS.has(a)) {
        const val = args[i + 1];
        if (!val || !/^\d+$/.test(val)) return `grep option "${a}" requires a non-negative integer`;
        i++;
        continue;
      }
      if (GREP_LONG_FLAGS.has(a) || GREP_SHORT_CLUSTER.test(a)) continue;
      return `grep option "${a}" needs approval`;
    }
    positionals.push(a);
  }
  const files = explicitPatterns > 0 ? positionals : positionals.slice(1);
  if (explicitPatterns === 0 && positionals.length < 1) return "grep requires a pattern and at least one file";
  if (files.length < 1) return "grep requires at least one file path (reading stdin needs approval)";
  for (const f of files) {
    if (!isSafePathArg(f)) return `grep file argument "${f}" needs approval`;
  }
  return null;
}

function validateFileReader(
  prog: string,
  args: string[],
  opts: {
    shortCluster?: RegExp;
    longFlags: Set<string>;
    intOpts?: Set<string>;
    /** head/tail: accept the numeric short form "-N" (digits only) as "-n N". */
    numericShort?: boolean;
    requireFiles: boolean;
  },
): string | null {
  let afterEnd = false;
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!afterEnd && a === "--") {
      afterEnd = true;
      continue;
    }
    if (!afterEnd && a.startsWith("-")) {
      if (opts.intOpts?.has(a)) {
        const val = args[i + 1];
        if (!val || !/^[1-9]\d*$/.test(val)) return `${prog} option "${a}" requires a positive integer`;
        i++;
        continue;
      }
      if (opts.numericShort && NUMERIC_SHORT.test(a)) continue;
      if (opts.longFlags.has(a) || opts.shortCluster?.test(a)) continue;
      return `${prog} option "${a}" needs approval`;
    }
    if (!isSafePathArg(a)) return `${prog} argument "${a}" needs approval`;
    files.push(a);
  }
  if (opts.requireFiles && files.length < 1) return `${prog} requires at least one file path (reading stdin needs approval)`;
  return null;
}

/** Rewrite head/tail "-N" to "-n N" so the program always sees the documented form, wherever it sits. */
function normalizeNumericShort(args: string[]): string[] {
  const out: string[] = [];
  let afterEnd = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (afterEnd) out.push(a);
    else if (a === "--") {
      afterEnd = true;
      out.push(a);
    } else if (a === "-n" || a === "--lines") {
      out.push(a, ...(i + 1 < args.length ? [args[++i] as string] : []));
    } else if (NUMERIC_SHORT.test(a)) out.push("-n", a.slice(1));
    else out.push(a);
  }
  return out;
}

function validateTest(args: string[]): string | null {
  if (args.length !== 2 || !TEST_UNARY.has(args[0] as string) || !isSafePathArg(args[1] as string) || (args[1] as string).startsWith("-")) {
    return "test only allows a single file predicate (-e/-f/-d/-s/-L/-r) with a literal path";
  }
  return null;
}

function validateGit(args: string[]): string | null {
  let i = 0;
  if (args[0] === "-C") {
    const dir = args[1];
    if (!dir || dir.startsWith("-") || !isSafePathArg(dir)) return "git -C requires a literal directory path";
    i = 2;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === "status") {
    for (const a of rest) {
      if (!GIT_STATUS_FLAGS.has(a)) return `git status argument "${a}" needs approval`;
    }
    return null;
  }
  if (sub === "rev-parse" || sub === "describe") {
    const allowed = sub === "rev-parse" ? GIT_REV_PARSE_FLAGS : GIT_DESCRIBE_FLAGS;
    let refs = 0;
    for (const a of rest) {
      if (a.startsWith("-")) {
        if (!allowed.has(a)) return `git ${sub} option "${a}" needs approval`;
      } else {
        if (++refs > 1 || !SAFE_GIT_REF.test(a)) return `git ${sub} argument "${a}" needs approval`;
      }
    }
    return null;
  }
  if (sub === "log") {
    let refs = 0;
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j] as string;
      if (a === "-n" || a === "--max-count") {
        const val = rest[j + 1];
        if (!val || !/^[1-9]\d*$/.test(val)) return `git log option "${a}" requires a positive integer`;
        j++;
      } else if (a.startsWith("-")) {
        if (!GIT_LOG_FLAGS.has(a) && !/^-[1-9]\d*$/.test(a)) return `git log option "${a}" needs approval`;
      } else {
        if (++refs > 1 || !SAFE_GIT_REF.test(a)) return `git log argument "${a}" needs approval`;
      }
    }
    return null;
  }
  return `git subcommand "${sub ?? ""}" needs approval`;
}

export function parseAutoRunCommand(command: string): ParsedAutoRun {
  const tok = tokenizeLiteral(command);
  if (!tok.ok) return tok;
  const [program = "", ...args] = tok.words;
  if (!program || program.includes("/") || program.includes("=")) {
    return { ok: false, reason: `program "${program}" must be a bare allowlisted command` };
  }
  if (!AUTO_RUN_PROGRAMS.has(program)) {
    return { ok: false, reason: `"${program}" is not on the local read-only allowlist (${[...AUTO_RUN_PROGRAMS].join(", ")})` };
  }
  let problem: string | null = null;
  if (program === "echo") problem = validateEcho(args);
  else if (program === "grep") problem = validateGrep(args);
  else if (program === "head" || program === "tail") {
    problem = validateFileReader(program, args, { shortCluster: /^-[qv]+$/, longFlags: new Set(["--quiet", "--silent", "--verbose"]), intOpts: new Set(["-n", "--lines"]), numericShort: true, requireFiles: true });
    if (!problem) return { ok: true, program, args: normalizeNumericShort(args) };
  }
  else if (program === "cat") problem = validateFileReader("cat", args, { shortCluster: /^-[nbs]+$/, longFlags: new Set(["--number", "--number-nonblank", "--squeeze-blank"]), requireFiles: true });
  else if (program === "wc") problem = validateFileReader("wc", args, { shortCluster: /^-[lwcmL]+$/, longFlags: new Set(["--lines", "--words", "--bytes", "--chars", "--max-line-length"]), requireFiles: true });
  else if (program === "ls") problem = validateFileReader("ls", args, { shortCluster: /^-[1aAlhtrdSF]+$/, longFlags: new Set(["--all", "--almost-all", "--directory", "--human-readable", "--reverse", "--classify"]), requireFiles: false });
  else if (program === "stat") problem = validateFileReader("stat", args, { shortCluster: /^-L$/, longFlags: new Set(["--dereference"]), requireFiles: true });
  else if (program === "test") problem = validateTest(args);
  else if (program === "git") problem = validateGit(args);
  return problem ? { ok: false, reason: problem } : { ok: true, program, args };
}

export function autoRunProblem(command: string): string | null {
  const parsed = parseAutoRunCommand(command);
  return parsed.ok ? null : parsed.reason;
}

/** Split at a top-level shell operator (outside quotes); null when the operator is absent. */
function splitTopLevel(command: string, op: "|" | "&&"): string[] | null {
  const parts: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (op === "|" && c === "|") {
      if (command[i + 1] === "|" || command[i - 1] === "|") return null;
      parts.push(command.slice(start, i));
      start = i + 1;
    } else if (op === "&&" && c === "&" && command[i + 1] === "&") {
      parts.push(command.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  if (quote || parts.length === 0) return null;
  parts.push(command.slice(start));
  return parts.map((p) => p.trim());
}

/** Quote a literal word so tokenizeLiteral() reads it back unchanged. */
function quoteWord(word: string): string | null {
  if (/^[A-Za-z0-9._/@%+=:,^-]+$/.test(word) && !word.startsWith("=")) return word;
  if (!word.includes("'")) return `'${word}'`;
  if (!/["$`\\]/.test(word)) return `"${word}"`;
  return null;
}

function joinWords(words: string[]): string | null {
  const quoted = words.map(quoteWord);
  return quoted.every((w) => w !== null) ? quoted.join(" ") : null;
}

/** POSIX shell quoting for a command shown to copy into a shell. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Split attached counts into the separate form the allowlist takes, stopping at "--" and skipping
 * option values: head/tail "-n5"/"--lines=5", grep "-m1"/"-A3"/"--max-count=1", git log "-n1".
 */
function splitAttachedCounts(words: string[], attached: RegExp, valued: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (w === "--") {
      out.push(...words.slice(i));
      break;
    }
    if (valued.has(w)) {
      out.push(w, ...(i + 1 < words.length ? [words[++i] as string] : []));
      continue;
    }
    const m = attached.exec(w);
    if (m) out.push(m[1] as string, m[2] as string);
    else out.push(w);
  }
  return out;
}

/** Rewrite one simple command into the allowlist's spelling without changing what it does. */
function normalizeWords(words: string[]): string[] {
  let [program = "", ...args] = words;
  const bare = /^\/(?:usr\/)?bin\/([a-z]+)$/.exec(program)?.[1];
  if (bare && AUTO_RUN_PROGRAMS.has(bare)) program = bare;
  if (program === "head" || program === "tail") {
    args = splitAttachedCounts(args, /^(-n|--lines)=?([1-9]\d*)$/, new Set(["-n", "--lines"]));
  } else if (program === "grep") {
    args = splitAttachedCounts(args, /^(-[mABC]|--max-count|--after-context|--before-context|--context)=?(\d+)$/, new Set(["-e", "--regexp", ...GREP_INT_OPTS]));
  } else if (program === "git") {
    const at = args[0] === "-C" ? 2 : 0;
    if (args[at] === "log") {
      args = [...args.slice(0, at + 1), ...splitAttachedCounts(args.slice(at + 1), /^(-n|--max-count)=?([1-9]\d*)$/, new Set(["-n", "--max-count"]))];
    }
  }
  return [program, ...args];
}

/**
 * When a refused watch command has an exactly equivalent allowlisted form, return it, so the agent
 * can re-run the watch without asking the user. Every candidate is re-checked by parseAutoRunCommand;
 * anything uncertain returns null (no equivalent recognized).
 */
export function suggestAutoRun(command: string): string | null {
  if (parseAutoRunCommand(command).ok) return null;
  const accept = (words: string[] | null) => {
    const candidate = words ? joinWords(words) : null;
    return candidate && parseAutoRunCommand(candidate).ok ? candidate : null;
  };
  const tok = tokenizeLiteral(command);
  if (tok.ok) return accept(normalizeWords(tok.words));
  // cat FILE | head/tail ARGS  ->  head/tail ARGS FILE
  const pipe = splitTopLevel(command, "|");
  if (pipe?.length === 2) {
    const left = tokenizeLiteral(pipe[0] as string);
    const right = tokenizeLiteral(pipe[1] as string);
    if (!left.ok || !right.ok) return null;
    const [cat, file, ...extra] = normalizeWords(left.words);
    if (cat !== "cat" || !file || extra.length || file.startsWith("-") || !isSafePathArg(file)) return null;
    const reader = normalizeWords(right.words);
    const [prog, ...rargs] = reader;
    if (prog !== "head" && prog !== "tail") return null;
    const opts = rargs.slice(0, rargs.includes("--") ? rargs.indexOf("--") : rargs.length);
    // Verbose output names the input: "standard input" from the pipe but the file name when direct.
    if (opts.some((a) => a === "--verbose" || /^-[qv]*v[qv]*$/.test(a))) return null;
    // The reader must read the pipe only (no file of its own), or the rewrite would change what it reads.
    const alone = joinWords(reader);
    const aloneProblem = alone ? autoRunProblem(alone) : null;
    if (!aloneProblem || !/requires at least one file path/.test(aloneProblem)) return null;
    return accept([...reader, file]);
  }
  // cd DIR && git ...  ->  git -C DIR ...
  const and = splitTopLevel(command, "&&");
  if (and?.length === 2) {
    const left = tokenizeLiteral(and[0] as string);
    const right = tokenizeLiteral(and[1] as string);
    if (!left.ok || !right.ok || left.words.length !== 2 || left.words[0] !== "cd") return null;
    const dir = left.words[1] as string;
    const git = normalizeWords(right.words);
    if (dir.startsWith("-") || git[0] !== "git" || git[1] === "-C") return null;
    return accept(["git", "-C", dir, ...git.slice(1)]);
  }
  return null;
}
