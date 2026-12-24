// Words, times and row summaries for the attention surfaces (src/ui/attention.tsx). Pure, with
// type-only imports, so tests can import this file directly.
import type { Attention, AttentionFinishedGoal, AttentionGoal, AttentionJob, AttentionState } from "../attention";

const RAW_TIME_ZONE: string = /* @site timeZone */ "";
const TIME_ZONE: string | undefined = RAW_TIME_ZONE || undefined;

/** Minimal bb sidebar thread shape used for fallback status on top-level non-team threads. */
export interface SidebarThreadLike {
  parentThreadId?: string | null;
  status?: string | null;
  updatedAt?: number;
  runtimeStatus?: string | null;
  hasPendingInteraction?: boolean;
  queuedWork?: string;
}

// ---------------------------------------------------------------- words and times

const CLOCK = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), weekday: "short" });
const DATE = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), month: "short", day: "numeric" });

/** "6:10 PM", "Sun 9:00 AM" within a week, else "Dec 28, 9:00 AM". */
export function clockPT(ms: number, now = Date.now()): string {
  const t = CLOCK.format(new Date(ms));
  if (DATE.format(new Date(ms)) === DATE.format(new Date(now))) return t;
  return Math.abs(ms - now) < 6 * 24 * 3600_000 ? `${DAY.format(new Date(ms))} ${t}` : `${DATE.format(new Date(ms))}, ${t}`;
}

/** Compact clock for narrow sidebar rows: "6:10 PM", "Sun 9:00a" within a week, else "Dec 28". */
export function sidebarClockPT(ms: number, now = Date.now()): string {
  const t = CLOCK.format(new Date(ms));
  if (DATE.format(new Date(ms)) === DATE.format(new Date(now))) return t;
  const short = t.replace(/ (AM|PM)$/, (_, m: string) => m[0].toLowerCase());
  return Math.abs(ms - now) < 6 * 24 * 3600_000 ? `${DAY.format(new Date(ms))} ${short}` : DATE.format(new Date(ms));
}

/** Compact span for the sidebar line: "40m", "5h", "2d". */
export function shortSpan(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Span in words: "40 min", "5 h", "2 d". */
export function longSpan(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** bb shows its spinner on a conversation in these states: it is mid-turn. */
export const midTurn = (status: string | null | undefined) => status === "active" || status === "starting";

/**
 * The Chief's or a lead's state once its own conversation counts: mid-turn reads "running", as
 * bb's own spinner does, unless the user is needed or something failed (those stay on top).
 */
export function turnState(jobsState: AttentionState, threadActive: boolean): AttentionState {
  return threadActive && jobsState !== "needs-you" && jobsState !== "failed" ? "running" : jobsState;
}

type TurnAware = { state: AttentionState; jobsState?: AttentionState; threadActive?: boolean };
/** Re-apply the turn rule with bb's live thread status (null: keep the picture's). */
export function applyTurn<T extends TurnAware>(x: T, live: boolean | null): T {
  return live === null || live === Boolean(x.threadActive) ? x : { ...x, threadActive: live, state: turnState(x.jobsState ?? x.state, live) };
}

/** "running" when the conversation itself is working and no task gives a better phrase. */
function turnPhrase(jobs: readonly AttentionJob[], now: number): string {
  return !jobs.some((j) => j.waitingOn === null) ? "running" : runningPhrase(jobs, now);
}

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const MINUTE = 60_000;
/** The first moment a finish time no longer reads as ahead: the start of the minute it shows. */
export const shownMinute = (at: number) => Math.floor(at / MINUTE) * MINUTE;
/**
 * A finish time the board can stand behind: computed and shown as a later minute than the
 * viewer's clock. "~6:22 PM" never shows at 6:22 PM or later; `now` is the clock when the words
 * are drawn, not when the picture was fetched.
 */
export const ahead = (at: number | null | undefined, now: number): at is number => at != null && shownMinute(at) > now;

/** Two clock times as one span: "4:10–5:40 PM", "11:40 AM–1:10 PM", "Sun 9:00 AM–Mon 2:00 AM". */
export function clockSpan(a: string, b: string): string {
  if (a === b) return `~${a}`;
  const split = (x: string) => /^(.*?)(\d{1,2}:\d\d)( ?(?:AM|PM|a|p))$/.exec(x);
  const x = split(a), y = split(b);
  return x && y && x[1] === y[1] && x[3] === y[3] ? `${x[1]}${x[2]}–${y[2]}${y[3]}` : `${a}–${b}`;
}

/** A running job's finish: its measured range ("4:10–5:40 PM"), else "~4:35 PM"; "" when nothing is ahead. */
export function finishPT(j: Pick<AttentionJob, "expectedAt" | "lowAt" | "highAt">, now: number, fmt: (ms: number, now: number) => string = clockPT): string {
  if (j.lowAt != null && ahead(j.highAt, now)) return ahead(j.lowAt, now) ? clockSpan(fmt(j.lowAt, now), fmt(j.highAt, now)) : `by ~${fmt(j.highAt, now)}`;
  return ahead(j.expectedAt, now) ? `~${fmt(j.expectedAt, now)}` : "";
}

/**
 * What a set of running jobs is doing, in standardized words: "running", with "· ~10:40 PM"
 * only when every job that is not waiting has a computed finish still ahead; "waiting on rack9"
 * when every job waits on one named thing ("2 jobs waiting" if targets differ). Never a guessed,
 * padded or past time; job counts stay in the tooltip.
 */
export function runningPhrase(jobs: readonly AttentionJob[], now: number): string {
  if (!jobs.length) return "idle";
  const active = jobs.filter((j) => j.waitingOn === null);
  if (!active.length) return activeWaitPhrase(jobs) as string;
  if (!active.every((j) => ahead(j.expectedAt, now))) return "running";
  // When all of them are done: the latest finish, as a range when every job has one.
  const ranged = active.every((j) => j.lowAt != null && j.highAt != null);
  const all = {
    expectedAt: Math.max(...active.map((j) => j.expectedAt as number)),
    lowAt: ranged ? Math.max(...active.map((j) => j.lowAt as number)) : null,
    highAt: ranged ? Math.max(...active.map((j) => j.highAt as number)) : null,
  };
  return `running · ${finishPT(all, now, sidebarClockPT)}`;
}

/**
 * Wait label when every running job in a scope waits on something:
 * "waiting on rack9" when all share one target, "2 jobs waiting" when targets differ,
 * or null when any job is actively working or there are no jobs.
 */
export function activeWaitPhrase(jobs: readonly AttentionJob[]): string | null {
  if (!jobs.length || jobs.some((j) => j.waitingOn === null)) return null;
  // A blocked job counts as itself (two blocked jobs with one title are two waits); other waits by what they name.
  const on = new Set(jobs.map((j) => (j.blocker ? `job:${j.taskId}` : `on:${j.waitingOn}`)));
  return on.size === 1 ? `waiting on ${waitTarget(jobs[0] as AttentionJob)}` : `${plural(jobs.length, "job")} waiting`;
}

/**
 * What a waiting job holds the work on. A blocked job is itself the thing waited on: its title
 * ("waiting on Fix the chart"), with why it is blocked in the tooltip; otherwise its own wait.
 */
export const waitTarget = (j: AttentionJob): string => (j.blocker ? j.title || j.text : (j.waitingOn as string));

/** A free-text reason cut at a word to fit a status line ("CI blocks new deployments…"); the full text goes on hover. */
export function shortReason(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.(–—-]+$/, "")}…`;
}

/**
 * A waiting goal's status words: what its lead waits for ("waiting · Platform outage"), else what
 * its jobs wait on ("waiting on rack9", "2 jobs waiting"), else just "waiting". A user hold is
 * not the lead's wait: the goal reads idle then, and the hold shows on hover.
 */
export function goalWaitLine(g: Pick<AttentionGoal, "running" | "leadWaitReason" | "hold">): string {
  if (g.leadWaitReason && !g.hold) {
    // "Waiting for a test machine" reads once: "waiting for a test machine".
    const own = /^waiting\b\s*(?=\S)/i.exec(g.leadWaitReason.trim());
    const reason = shortReason(own ? g.leadWaitReason.trim().slice(own[0].length) : g.leadWaitReason);
    return own ? `waiting ${reason}` : `waiting · ${reason}`;
  }
  return activeWaitPhrase(g.running) ?? "waiting";
}

/** The finish words of the job that finishes at `at` (the soonest), as a range when it has one. */
export function nextFinishWords(jobs: readonly AttentionJob[], at: number | null, now: number): string {
  if (at === null) return "";
  const j = jobs.find((x) => x.waitingOn === null && x.expectedAt === at);
  return j ? finishPT(j, now) : ahead(at, now) ? `~${clockPT(at, now)}` : "";
}

/** Soonest computed finish still ahead of `now` across non-waiting running jobs, or null. */
export function activeNextFinish(jobs: readonly AttentionJob[], now: number): number | null {
  let best: number | null = null;
  for (const j of jobs) {
    if (j.waitingOn === null && ahead(j.expectedAt, now) && (best === null || j.expectedAt < best)) {
      best = j.expectedAt;
    }
  }
  return best;
}

/**
 * Partition a set of tasks using the single shared attention picture so running counts,
 * review/checking counts, failed-job exclusions, and wait labels match across every surface.
 */
export function partitionActiveTasks<T extends { id: string; kind: string; status: string }>(
  tasks: readonly T[],
  attention: Attention | null,
  scope: "all" | number | null,
  now: number,
  askTaskIds?: ReadonlySet<string>,
): {
  attentionJobs: AttentionJob[];
  running: T[];
  waiting: T[];
  checking: T[];
  blocked: T[];
  nextFinishAt: number | null;
  /** The soonest job's finish in words ("4:10–5:40 PM"); "" with no next finish. */
  nextFinishText: string;
  waitPhrase: string | null;
} {
  const attentionJobs = !attention
    ? []
    : scope === "all"
      ? [...attention.goals.flatMap((g) => g.running), ...attention.chief.running]
      : scope === null
        ? attention.chief.running
        : (attention.goals.find((g) => g.key === `g${scope}`)?.running ?? []);
  const visible = attentionJobs.filter((j) => !j.overdue && !askTaskIds?.has(j.taskId));
  const runningIds = new Set(visible.filter((j) => j.waitingOn === null).map((j) => j.taskId));
  const waitingIds = new Set(visible.filter((j) => j.waitingOn !== null).map((j) => j.taskId));
  const waiting = tasks.filter((t) => t.kind === "task" && waitingIds.has(t.id));
  const failedIds = new Set(
    (attention?.stuck ?? []).filter((s) => s.kind !== "update-late" && s.taskId).map((s) => s.taskId as string),
  );
  const running = attention
    ? tasks.filter((t) => t.kind === "task" && runningIds.has(t.id))
    : tasks.filter((t) => t.kind === "task" && t.status === "running");
  const checking = tasks.filter(
    (t) => t.kind === "task" && t.status === "review" && !runningIds.has(t.id) && !waitingIds.has(t.id) && !failedIds.has(t.id) && !askTaskIds?.has(t.id),
  );
  const blocked = tasks.filter(
    (t) => t.kind === "task" && ((t.status === "needs_you" && !runningIds.has(t.id) && !waitingIds.has(t.id)) || failedIds.has(t.id)) && !askTaskIds?.has(t.id),
  );
  const nextFinishAt = activeNextFinish(visible, now);
  const waitPhrase = nextFinishAt === null ? activeWaitPhrase(visible) : null;
  return { attentionJobs, running, waiting, checking, blocked, nextFinishAt, nextFinishText: nextFinishWords(attentionJobs, nextFinishAt, now), waitPhrase };
}

/** A job's state in words: stalled, waiting on what, or its computed finish; "" when the board has nothing certain to say. */
export function jobFinish(j: AttentionJob, now: number, full = false): string {
  if (j.overdue) return "stalled";
  if (j.waitingOn !== null && j.blocker) return `blocked: ${full ? j.blocker : shortReason(j.blocker, 40)}`;
  if (j.waitingOn !== null) return `waiting on ${j.waitingOn}`;
  return finishPT(j, now);
}

/** Tooltip for a pill that already says what its jobs are doing: each job and its own state. */
export function jobsTooltip(jobs: readonly AttentionJob[], now: number, shown = runningPhrase(jobs, now)): string {
  return tooltipText([{ header: "Running:", items: jobItems(jobs, now, shown) }], []);
}

// ---------------------------------------------------------------- tone

export type Tone = "you" | "late" | "running" | "waiting" | "quiet";
export const TONE_OF: Record<AttentionState, Tone> = {
  "needs-you": "you",
  failed: "late",
  stalled: "late",
  running: "running",
  waiting: "waiting",
  idle: "quiet",
  finished: "quiet",
};
/**
 * Text colors in the board's status palette (common.tsx CONCEPT_A_VARS). The theme may set the
 * --st-* variables to darker shades where the background is darker (the selected sidebar row).
 */
export const TONE_COLOR: Record<Tone, string> = {
  you: "var(--st-you-text, #b45309)",
  late: "var(--st-late-text, #b91c1c)",
  running: "var(--st-run-text, #047857)",
  waiting: "var(--st-wait-text, #1d4ed8)",
  quiet: "color-mix(in srgb, var(--foreground) 78%, var(--background))",
};
/** Dot colors in the same palette (icons need 3:1, so dots may be lighter than text). */
export const DOT_COLOR: Record<Tone, string> = {
  you: "var(--st-you-dot, #c76508)",
  late: "var(--st-late-dot, #ef4444)",
  running: "var(--st-run-dot, #059669)",
  waiting: "var(--st-wait-dot, #3b82f6)",
  quiet: "color-mix(in srgb, var(--foreground) 54%, transparent)",
};

// ---------------------------------------------------------------- sidebar rows

export interface RowSummary {
  tone: Tone;
  /** The few words on the row's metadata line. */
  line: string;
  /** Details for the tooltip. */
  detail: string;
  /** The glyph that replaces the draft pencil; null shows none. */
  glyph: { icon: string; label: string; tone: "default" | "error" | "running" } | null;
}

const SOURCE_MONTH = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const SOURCE_DATE = `(${SOURCE_MONTH} \\d{1,2}(?:, \\d{4})?|\\d{4}-\\d{2}-\\d{2})`;
/** Source date before a recorded message. */
const LEADING_SOURCE = new RegExp(`^user,\\s+${SOURCE_DATE}:\\s*`, "i");
/** Source date following a recorded message. */
const TRAILING_SOURCE = new RegExp(`\\s*\\(user,\\s+${SOURCE_DATE}(?:,\\s*([^)]*))?\\)\\s*$`, "i");
/** An exact clock time; a trailing zone abbreviation is matched but not shown (all board times share one clock). */
const EXACT_TIME = /^(\d{1,2}:\d{2}\s*[AP]M)(?:\s+[A-Z]{2,4})?$/i;

/** Keep the date and quote from a recorded pause reason without naming the user twice. */
export function pauseDetail(reason: string): string {
  const lead = LEADING_SOURCE.exec(reason);
  if (lead) return `Paused by you on ${lead[1]}: ${reason.slice(lead[0].length)}`;
  const trail = TRAILING_SOURCE.exec(reason);
  if (trail) {
    const exact = EXACT_TIME.exec(trail[2]?.trim() ?? "");
    const when = exact ? `${trail[1]} at ${exact[1]}` : trail[1];
    return `Paused by you on ${when}: ${reason.slice(0, trail.index)}`;
  }
  return `Paused by you: ${reason}`;
}

/**
 * Tooltip text from groups of lines. The row already shows the name and the state word, so no
 * line repeats them: a header ("Needs you:", "Running:") shows only when it tells two lists apart.
 * Items are bullets when there are several or when notes follow.
 */
function tooltipText(lists: { header: string; items: string[] }[], notes: string[]): string {
  const filled = lists.filter((l) => l.items.length);
  const lines: string[] = [];
  for (const l of filled) {
    if (filled.length > 1) lines.push(l.header);
    const bullets = filled.length > 1 || l.items.length > 1 || notes.length > 0;
    lines.push(...(bullets ? l.items.map((x) => `  • ${x}`) : l.items));
  }
  return [...lines, ...notes].join("\n");
}

/** A job for a tooltip list: its title and, when certain, its state ("~6:40 PM", "waiting on rack9"). */
export function jobItem(j: AttentionJob, now: number): string {
  const f = jobFinish(j, now, true);
  return `${j.title || j.text}${f ? ` — ${f}` : ""}`;
}

/**
 * Tooltip items for running jobs. A lone job whose state the visible words already give
 * ("running · ~6:32 PM", "waiting on rack9") shows just its title.
 */
export function jobItems(jobs: readonly AttentionJob[], now: number, shown = ""): string[] {
  const only = jobs.length === 1 ? jobs[0] : null;
  if (only) {
    const f = jobFinish(only, now);
    const words = !f || f === "stalled" || f.startsWith("waiting on ") || f.startsWith("blocked: ") ? f : finishPT(only, now, sidebarClockPT);
    if (f && shown.includes(words)) return [only.title || only.text];
  }
  return jobs.map((j) => jobItem(j, now));
}

/** A stuck note without the goal name the row already shows ("docs-v2: X has run 3 h" → "X has run 3 h"). */
function stuckNote(text: string, leadTitle: string): string {
  const prefix = `${leadTitle}: `;
  if (!text.startsWith(prefix)) return text;
  const rest = text.slice(prefix.length);
  return rest.startsWith("its conversation") ? `The lead's conversation${rest.slice("its conversation".length)}` : upperFirst(rest);
}

export interface GoalDetailOptions {
  /** The state words the surface shows ("running · ~6:32 PM"); a lone job does not repeat them. */
  shown?: string;
  /** The surface shows "next update by" itself. */
  nextUpdateShown?: boolean;
  /** List running tasks (off where another pill on the same strip lists them). */
  tasks?: boolean;
}

export function goalPauseDetail(g: Pick<AttentionGoal, "hold" | "leadWaitReason">): string | undefined {
  if (g.hold) return pauseDetail(g.hold);
  if (g.leadWaitReason) return `Paused by the lead: ${g.leadWaitReason}`;
}

/** What a goal's row does not already say: questions, running tasks with finish times, late update, pause, stuck notes. */
export function goalDetail(g: AttentionGoal, a: Attention, now: number, opts: GoalDetailOptions = {}): string {
  const asks = a.asks.filter((x) => x.goalKey === g.key).map((x) => x.text);
  const running = opts.tasks === false ? [] : jobItems(g.running, now, opts.shown);
  const notes: string[] = [];
  if (g.threadActive && !g.running.length) notes.push("The lead's conversation is working now");
  if (g.updateLateMs) notes.push(`Update ${longSpan(g.updateLateMs)} late (was due ${clockPT(a.now - g.updateLateMs, now)})`);
  else if (!opts.nextUpdateShown && ahead(g.nextUpdateAt, now)) notes.push(`Next update by ${clockPT(g.nextUpdateAt, now)}`);
  const pause = goalPauseDetail(g);
  if (pause) notes.push(pause);
  for (const s of a.stuck.filter((x) => x.goalKey === g.key && x.kind !== "update-late")) notes.push(stuckNote(s.text, g.leadTitle));
  return tooltipText([{ header: "Needs you:", items: asks }, { header: "Running:", items: running }], notes);
}

/** `now` is the viewer's clock (default: when the picture was computed); times at or before it are dropped. */
export function goalRow(g: AttentionGoal, a: Attention, now = a.now): RowSummary {
  const tone = TONE_OF[g.state];
  const { line, glyph } = goalLine(g, now);
  return { tone, line, detail: goalDetail(g, a, now, { shown: line }), glyph };
}

function goalLine(g: AttentionGoal, now: number): Pick<RowSummary, "line" | "glyph"> {
  switch (g.state) {
    case "needs-you":
      return { line: g.askCount > 1 ? `needs you · ${g.askCount}` : "needs you", glyph: { icon: "MessageQuestion", label: "Needs you", tone: "default" } };
    case "failed":
      return { line: "failed", glyph: { icon: "CircleX", label: "Failed", tone: "error" } };
    case "stalled":
      return { line: "stalled", glyph: { icon: "AlertTriangle", label: "Stalled", tone: "error" } };
    case "running":
      return { line: turnPhrase(g.running, now), glyph: { icon: "Loading", label: g.running.length ? "Tasks running" : "Running", tone: "running" } };
    case "waiting":
      return { line: goalWaitLine(g), glyph: null };
    case "finished":
      return { line: "finished", glyph: null };
    default:
      return { line: "idle", glyph: null };
  }
}

/**
 * A goal's state for the detailed views (thread Info, task dialog, board,
 * goal strip): the same 7 attention words from the shared picture, never the goal task's raw
 * status. `chipTone`/`glyph` map the state onto the board's chip styles. Null when the picture
 * does not cover the goal (no picture yet, or a goal that is neither open nor met).
 */
export interface GoalWord {
  state: AttentionState;
  /** Detailed status, lower case: "idle", "running · ~10:40 PM", "waiting on rack9", "needs you · 2". */
  line: string;
  /** Same words for a chip: first letter upper case. */
  label: string;
  detail: string;
  chipTone: "you" | "blocked" | "active" | "done";
  glyph: "you" | "stuck" | "run" | "next" | "quiet" | "done";
}

const CHIP_OF: Record<AttentionState, Pick<GoalWord, "chipTone" | "glyph">> = {
  "needs-you": { chipTone: "you", glyph: "you" },
  failed: { chipTone: "blocked", glyph: "stuck" },
  stalled: { chipTone: "blocked", glyph: "stuck" },
  running: { chipTone: "active", glyph: "run" },
  waiting: { chipTone: "done", glyph: "next" },
  idle: { chipTone: "done", glyph: "quiet" },
  finished: { chipTone: "done", glyph: "done" },
};

export function goalWord(goalId: number | null | undefined, a: Attention | null, now = a?.now ?? 0): GoalWord | null {
  if (!a || goalId == null) return null;
  const key = `g${goalId}`;
  const g = a.goals.find((x) => x.key === key);
  if (g) {
    const row = goalRow(g, a, now);
    return { state: g.state, line: row.line, label: upperFirst(row.line), detail: row.detail, ...CHIP_OF[g.state] };
  }
  const f = a.finishedGoals.find((x) => x.key === key);
  if (f) {
    const row = finishedGoalRow(f, now);
    return { state: "finished", line: row.line, label: upperFirst(row.line), detail: row.detail, ...CHIP_OF.finished };
  }
  return null;
}

/**
 * A job's attention state from the shared picture: failed wins over running, then stalled,
 * waiting on something, running. Null when the picture says nothing about the job (not running,
 * not failed), so the caller shows the task's stage word (Up next, Checking, Done).
 */
export function jobState(
  task: { id: string; kind: string },
  a: Attention | null,
): { state: Extract<AttentionState, "failed" | "stalled" | "waiting" | "running">; waitingOn: string | null } | null {
  if (!a || task.kind !== "task") return null;
  if (a.stuck.some((s) => s.kind === "errored" && s.taskId === task.id)) return { state: "failed", waitingOn: null };
  const job = [...a.goals.flatMap((g) => g.running), ...a.chief.running].find((j) => j.taskId === task.id);
  if (!job && a.stuck.some((s) => (s.kind === "past-usual" || s.kind === "blocked") && s.taskId === task.id)) return { state: "stalled", waitingOn: null };
  if (!job) return null;
  if (job.overdue) return { state: "stalled", waitingOn: null };
  if (job.waitingOn !== null) return { state: "waiting", waitingOn: job.waitingOn };
  return { state: "running", waitingOn: null };
}

/**
 * The chip a job shows on every surface (map card, task dialog, thread Info), from the shared
 * picture. `asked` is whether the user is being asked about this task. Null when the picture
 * has no attention state for it: the caller shows the task's stage word instead.
 */
export function jobWord(
  task: { id: string; kind: string },
  a: Attention | null,
  asked = false,
): Pick<GoalWord, "label" | "chipTone" | "glyph"> & { state: AttentionState } | null {
  if (asked) return { state: "needs-you", label: "Needs you", ...CHIP_OF["needs-you"] };
  const js = jobState(task, a);
  if (!js) return null;
  switch (js.state) {
    case "failed":
      return { state: js.state, label: "Failed", ...CHIP_OF.failed };
    case "stalled":
      return { state: js.state, label: "Stalled", ...CHIP_OF.stalled };
    case "waiting":
      return { state: js.state, label: `Waiting on ${js.waitingOn}`, chipTone: "active", glyph: "next" };
    default:
      return { state: js.state, label: "Running", ...CHIP_OF.running };
  }
}

/** A met goal's lead row. */
export function finishedGoalRow(g: AttentionFinishedGoal, now = g.finishedAt): RowSummary {
  // The row says "finished"; only the time is new.
  return { tone: "quiet", line: "finished", detail: g.finishedAt ? `Finished at ${clockPT(g.finishedAt, now)}` : "", glyph: null };
}

/** The Chief's row covers work outside open goals. */
export function chiefRow(a: Attention, thread?: SidebarThreadLike | null): SidebarRow {
  return activeRow(a, thread);
}

/** Non-overdue running jobs shown as a secondary pill on a goal strip (omitted when every job is overdue). */
export function leadSecondaryRunning(g: AttentionGoal): AttentionJob[] {
  if (g.state === "running" || g.state === "waiting") return [];
  return g.running.filter((j) => !j.overdue);
}

/** Partition Chief-level issues: Chief's own conversation errors stay separate from ungrouped "Other work" tasks. */
export function chiefStripIssues(a: Attention) {
  return {
    chiefAsks: a.asks.filter((x) => x.goalKey === null),
    chiefErrors: a.stuck.filter((x) => x.goalKey === null && x.taskId === null),
    otherStuck: a.stuck.filter((x) => x.goalKey === null && x.taskId !== null),
  };
}

type SidebarRow = Pick<RowSummary, "tone" | "glyph"> & {
  line: "needs you" | "stuck" | "running" | "waiting" | "idle" | "finished";
  pause?: string;
};

/** The metadata and glyph must agree even between board updates. */
function sidebarStatus(thread?: SidebarThreadLike | null, board?: {
  needsYou: boolean; stuck: boolean; active: boolean; updatedAt?: number | null; running: boolean; waiting: boolean;
}): SidebarRow {
  if (board?.needsYou || thread?.hasPendingInteraction)
    return { tone: "you", line: "needs you", glyph: { icon: "MessageQuestion", label: "Needs you", tone: "default" } };
  if (board?.stuck || thread?.status === "error" || thread?.runtimeStatus === "error" || thread?.queuedWork === "failed")
    return { tone: "late", line: "stuck", glyph: { icon: "AlertTriangle", label: "Stuck", tone: "error" } };
  // The sidebar and the attention RPC receive the same turn events independently.
  // A stale idle row must not hide a newer turn, or vice versa.
  const newerBoard = board?.updatedAt != null && thread?.updatedAt != null && board.updatedAt > thread.updatedAt;
  const active = thread && !newerBoard ? midTurn(thread.status) || midTurn(thread.runtimeStatus) : board?.active;
  const queued = thread?.queuedWork === "waiting";
  if (active || board?.running || queued)
    return { tone: "running", line: "running", glyph: { icon: "Loading", label: "Running", tone: "running" } };
  if (board?.waiting)
    return { tone: "waiting", line: "waiting", glyph: null };
  return { tone: "quiet", line: "idle", glyph: null };
}

function activeRow(a: Attention, thread?: SidebarThreadLike | null, goal?: AttentionGoal): SidebarRow {
  const owns = (item: { goalKey: string | null }) => item.goalKey === (goal?.key ?? null);
  const owner = goal ?? a.chief;
  const jobs = owner.running;
  const extra = a.sidebar?.extra.filter(owns) ?? [];
  return sidebarStatus(thread, {
    needsYou: extra.some((j) => j.state === "needs you") || a.asks.some(owns),
    stuck: extra.some((j) => j.state === "stuck") || a.stuck.some(owns),
    active: owner.threadActive,
    updatedAt: owner.threadUpdatedAt,
    running: owner.jobsState === "running" || jobs.some((j) => j.waitingOn === null) || extra.some((j) => j.state === "running"),
    waiting: owner.jobsState === "waiting" || jobs.some((j) => j.waitingOn !== null) || extra.some((j) => j.state === "waiting") || Boolean(goal?.leadWaitReason && !goal.hold),
  });
}

export function fallbackThreadRow(thread: SidebarThreadLike): SidebarRow {
  return sidebarStatus(thread);
}

export function rowFor(threadId: string, a: Attention | null, thread?: SidebarThreadLike | null): SidebarRow | null {
  if (!a) return null;
  if (a.chief.threadId === threadId) return chiefRow(a, thread);
  const goal = a.goals.find((x) => x.leadThreadId === threadId);
  if (goal) {
    const row = activeRow(a, thread, goal);
    const pause = goalPauseDetail(goal);
    return pause ? { ...row, pause } : row;
  }
  if (a.finishedGoals?.some((x) => x.leadThreadId === threadId))
    return { tone: "quiet", line: "finished", glyph: null };
  // Desks are top-level threads too. Keep them out of the generic status fallback.
  if (a.sidebar?.desks.some((desk) => desk.threadId === threadId)) return null;
  if (!thread || thread.parentThreadId != null || a.excludedThreadIds?.includes(threadId)) return null;
  return fallbackThreadRow(thread);
}

export interface RefreshTarget {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
  addWindowListener?: (type: "focus", fn: () => void) => void;
  removeWindowListener?: (type: "focus", fn: () => void) => void;
  addDocumentListener?: (type: "visibilitychange", fn: () => void) => void;
  removeDocumentListener?: (type: "visibilitychange", fn: () => void) => void;
  isDocumentHidden?: () => boolean;
}

/** Drive periodic + focus/visibility refetches so time-driven labels update without board events. */
export function subscribePeriodicRefresh(
  refetch: () => void,
  opts: { pollMs?: number; refetchOnFocus?: boolean },
  target?: RefreshTarget,
): () => void {
  const cleanups: (() => void)[] = [];
  const t: RefreshTarget = target ?? {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
    addWindowListener: typeof window !== "undefined" ? (type, fn) => window.addEventListener(type, fn) : undefined,
    removeWindowListener: typeof window !== "undefined" ? (type, fn) => window.removeEventListener(type, fn) : undefined,
    addDocumentListener: typeof document !== "undefined" ? (type, fn) => document.addEventListener(type, fn) : undefined,
    removeDocumentListener: typeof document !== "undefined" ? (type, fn) => document.removeEventListener(type, fn) : undefined,
    isDocumentHidden: typeof document !== "undefined" ? () => document.hidden : undefined,
  };
  if (opts.pollMs && opts.pollMs > 0) {
    const id = t.setInterval(refetch, opts.pollMs);
    cleanups.push(() => t.clearInterval(id));
  }
  if (opts.refetchOnFocus) {
    const onFocus = () => refetch();
    const onVisible = () => {
      if (!t.isDocumentHidden?.()) refetch();
    };
    if (t.addWindowListener && t.removeWindowListener) {
      t.addWindowListener("focus", onFocus);
      cleanups.push(() => t.removeWindowListener?.("focus", onFocus));
    }
    if (t.addDocumentListener && t.removeDocumentListener) {
      t.addDocumentListener("visibilitychange", onVisible);
      cleanups.push(() => t.removeDocumentListener?.("visibilitychange", onVisible));
    }
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}


/** The viewer's clock for a picture: never behind the time it was computed. */
export const viewNow = (a: Pick<Attention, "now"> | null, clock = Date.now()) => Math.max(a?.now ?? 0, clock);

/** The soonest shown time still ahead of `now`, across the given times; null when none. */
export function nextExpiry(times: readonly (number | null | undefined)[], now: number): number | null {
  let best: number | null = null;
  for (const t of times) if (typeof t === "number" && t > now && (best === null || t < best)) best = t;
  return best;
}

/** When each time a picture can show (job finishes, the soonest result, next update) stops showing. */
export const pictureTimes = (a: Attention | null): number[] =>
  a
    ? [a.nextResultAt, ...a.chief.running.map((j) => j.expectedAt), ...a.goals.flatMap((g) => [g.doneAt, g.nextResultAt, g.nextUpdateAt, ...g.running.map((j) => j.expectedAt)])]
        .filter((x): x is number => typeof x === "number")
        // A time stops showing when its own minute starts.
        .map(shownMinute)
    : [];

export interface ExpiryTarget {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

/**
 * Call `onExpire` the moment the soonest of `times` passes, then re-arm for the next one, so a
 * shown time disappears on the viewer's clock even when no refetch arrives (or a refetch fails).
 */
export function scheduleExpiry(times: readonly (number | null | undefined)[], onExpire: (now: number) => void, target?: ExpiryTarget): () => void {
  const t: ExpiryTarget = target ?? { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) };
  let id: unknown = null;
  let stopped = false;
  const arm = () => {
    const at = nextExpiry(times, t.now());
    if (at === null || stopped) return;
    // setTimeout caps near 24.8 days; re-arming handles anything longer.
    id = t.setTimeout(() => {
      id = null;
      if (stopped) return;
      const now = t.now();
      if (now >= at) onExpire(now);
      arm();
    }, Math.min(at - t.now() + 25, 2 ** 31 - 1));
  };
  arm();
  return () => {
    stopped = true;
    if (id !== null) t.clearTimeout(id);
  };
}
