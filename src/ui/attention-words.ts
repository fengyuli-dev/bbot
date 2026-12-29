// Words and times for the attention surfaces (Tasks, Dashboard). Pure, with
// type-only imports, so tests can import this file directly.
import type { Attention, AttentionGoal, AttentionJob, AttentionState } from "../attention";

const RAW_TIME_ZONE: string = /* @site timeZone */ "";
const TIME_ZONE: string | undefined = RAW_TIME_ZONE || undefined;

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

/** The one sentence for work that stalled without a more exact reason. */
export const STALLED_TOOLTIP = "Taking longer than usual with no recent activity";

/** What the Chief or a goal knows about its work; activity.ts supplies `running` and `waiting`. */
export interface RowFacts { needsYou: boolean; failed: boolean; stalled: boolean; running: boolean; waiting: boolean }
/** The state word before a thread's own turn counts (turnState adds that). The only copy of this order. */
export function decideRow(f: RowFacts): AttentionState {
  return f.needsYou ? "needs-you" : f.failed ? "failed" : f.stalled ? "stalled" : f.running ? "running" : f.waiting ? "waiting" : "idle";
}

/** Whether the Chief or any goal reads "running" (the picture is then refetched more often). */
export const anyRunning = (a: Pick<Attention, "chief" | "goals">) => a.chief.state === "running" || a.goals.some((g) => g.state === "running");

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

/** A running conversation shows a finish only when every active job has one ahead. */
export function runningPhrase(jobs: readonly AttentionJob[], now: number): string {
  const active = jobs.filter((j) => j.waitingOn === null);
  if (!active.length) return "running";
  if (!active.every((j) => ahead(j.expectedAt, now))) return "running";
  // When all of them are done: the latest finish, as a range when every job has one.
  const ranged = active.every((j) => j.lowAt != null && j.highAt != null);
  const all = {
    expectedAt: Math.max(...active.map((j) => j.expectedAt as number)),
    lowAt: ranged ? Math.max(...active.map((j) => j.lowAt as number)) : null,
    highAt: ranged ? Math.max(...active.map((j) => j.highAt as number)) : null,
  };
  return `running · ${finishPT(all, now)}`;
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
  return { running, waiting, checking, blocked, nextFinishAt, nextFinishText: nextFinishWords(attentionJobs, nextFinishAt, now), waitPhrase };
}

/** A job's state in words: stalled, waiting on what, or its computed finish; "" when the board has nothing certain to say. */
export function jobFinish(j: AttentionJob, now: number): string {
  if (j.overdue) return "stalled";
  if (j.waitingOn !== null && j.blocker) return `blocked: ${j.blocker}`;
  if (j.waitingOn !== null) return `waiting on ${j.waitingOn}`;
  return finishPT(j, now);
}

// ---------------------------------------------------------------- goal and job summaries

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
  const f = jobFinish(j, now);
  return `${j.title || j.text}${f ? ` — ${f}` : ""}`;
}

/** A stuck note without the goal name the row already shows ("docs-v2: X has run 3 h" → "X has run 3 h"). */
function stuckNote(text: string, leadTitle: string): string {
  const prefix = `${leadTitle}: `;
  if (!text.startsWith(prefix)) return text;
  const rest = text.slice(prefix.length);
  return rest.startsWith("its conversation") ? `The lead's conversation${rest.slice("its conversation".length)}` : upperFirst(rest);
}

export function goalPauseDetail(g: Pick<AttentionGoal, "hold" | "leadWaitReason">): string | undefined {
  if (g.hold) return pauseDetail(g.hold);
  if (g.leadWaitReason) return `Paused by the lead: ${g.leadWaitReason}`;
}

/** What a goal's summary does not already say: questions, running tasks with finish times, late update, pause, stuck notes. */
export function goalDetail(g: AttentionGoal, a: Attention, now: number, stalledLabel = false): string {
  const asks = a.asks.filter((x) => x.goalKey === g.key).map((x) => x.text);
  const only = g.running.length === 1 ? g.running[0] : null;
  const running = stalledLabel && only?.overdue ? [only.title || only.text] : g.running.map((j) => jobItem(j, now));
  const notes: string[] = [];
  if (g.threadActive && !g.running.length) notes.push("The lead's conversation is working now");
  if (g.updateLateMs) notes.push(`Update ${longSpan(g.updateLateMs)} late (was due ${clockPT(a.now - g.updateLateMs, now)})`);
  else if (ahead(g.nextUpdateAt, now)) notes.push(`Next update by ${clockPT(g.nextUpdateAt, now)}`);
  const pause = goalPauseDetail(g);
  if (pause) notes.push(pause);
  for (const s of a.stuck.filter((x) => x.goalKey === g.key && x.kind !== "update-late")) notes.push(stuckNote(s.text, g.leadTitle));
  return tooltipText([{ header: "Needs you:", items: asks }, { header: "Running:", items: running }], notes);
}

/** Plain-word reason for a stuck task from the shared picture, without repeating its goal prefix. */
export function stuckReasonFor(a: Attention | null, taskId: string): string | null {
  if (!a) return null;
  const s = a.stuck.find((x) => x.taskId === taskId);
  if (!s) return null;
  const lead = s.goalKey ? a.goals.find((g) => g.key === s.goalKey)?.leadTitle : null;
  return lead ? stuckNote(s.text, lead) : s.text;
}

function goalLine(g: AttentionGoal, now: number): string {
  switch (g.state) {
    case "needs-you":
      return g.askCount > 1 ? `needs you · ${g.askCount}` : "needs you";
    case "failed":
      return "failed";
    case "stalled":
      return "stalled";
    case "running":
      return runningPhrase(g.running, now);
    case "waiting":
      return goalWaitLine(g);
    case "finished":
      return "finished";
    default:
      return "idle";
  }
}

/**
 * A goal's state for the detailed views (task dialog, Tasks):
 * the same 7 attention words from the shared picture, never the goal task's raw
 * status. `chipTone`/`glyph` map the state onto the board's chip styles. Null when the picture
 * does not cover the goal (no picture yet, or a goal that is neither open nor met).
 */
export interface GoalWord {
  state: AttentionState;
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
    const line = goalLine(g, now);
    return { state: g.state, label: upperFirst(line), detail: g.state === "stalled" ? goalDetail(g, a, now, true) : "", ...CHIP_OF[g.state] };
  }
  const f = a.finishedGoals.find((x) => x.key === key);
  if (f) {
    return { state: "finished", label: "Finished", detail: "", ...CHIP_OF.finished };
  }
  return null;
}

/**
 * A job's attention state from the shared picture: failed wins over running, then stalled,
 * waiting on something, running, idle (the board has it running and nothing works on it). Null when the picture says nothing about the job (not running,
 * not failed), so the caller shows the task's stage word (Up next, Checking, Done).
 */
export function jobState(
  task: { id: string; kind: string },
  a: Attention | null,
): { state: Extract<AttentionState, "failed" | "stalled" | "waiting" | "running" | "idle">; waitingOn: string | null } | null {
  if (!a || task.kind !== "task") return null;
  if (a.stuck.some((s) => s.kind === "errored" && s.taskId === task.id)) return { state: "failed", waitingOn: null };
  const job = [...a.goals.flatMap((g) => g.running), ...a.chief.running].find((j) => j.taskId === task.id);
  if (!job && a.stuck.some((s) => (s.kind === "past-usual" || s.kind === "blocked") && s.taskId === task.id)) return { state: "stalled", waitingOn: null };
  if (!job) return a.idleTaskIds?.includes(task.id) ? { state: "idle", waitingOn: null } : null;
  if (job.overdue) return { state: "stalled", waitingOn: null };
  if (job.waitingOn !== null) return { state: "waiting", waitingOn: job.waitingOn };
  return { state: "running", waitingOn: null };
}

/**
 * The chip a job shows on every surface (map card, task dialog), from the shared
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
    case "idle":
      return { state: js.state, label: "Idle", ...CHIP_OF.idle };
    default:
      return { state: js.state, label: "Running", ...CHIP_OF.running };
  }
}

// All mounted surfaces share the same LiveStore snapshot. Give the normal
// signal (batched for 150 ms) a chance to replace it before asking once.
const refreshes = new WeakMap<Attention, { timer: ReturnType<typeof setTimeout>; readers: Set<() => void> }>();
export function schedulePictureRefresh(picture: Attention | null, refetch: () => void) {
  if (picture?.refreshInMs == null) return;
  let pending = refreshes.get(picture);
  if (!pending) {
    const readers = new Set<() => void>();
    const timer = setTimeout(() => readers.values().next().value?.(), picture.refreshInMs + 280);
    pending = { timer, readers };
    refreshes.set(picture, pending);
  }
  pending.readers.add(refetch);
  return () => {
    pending.readers.delete(refetch);
    if (!pending.readers.size) {
      clearTimeout(pending.timer);
      refreshes.delete(picture);
    }
  };
}

/**
 * Finds a change whose signal never arrived: every VERSION_CHECK_MS a visible page asks which picture is
 * current and refetches only when it shows another. All rows and cards on a page share one check.
 */
export const VERSION_CHECK_MS = 2_000;
export function createVersionCheck(clock: () => number, hidden: () => boolean) {
  let last = -Infinity;
  return async (current: () => Promise<string>, shown: () => string | undefined, refetch: () => void): Promise<void> => {
    if (hidden() || clock() - last < VERSION_CHECK_MS - 100) return;
    last = clock();
    const version = await current().catch(() => null); // the next check tries again
    if (version !== null && version !== shown()) refetch(); // also when the first load failed and nothing is shown
  };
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

/** The soonest shown time still ahead of `now`, across the given times; null when none. */
export function nextExpiry(times: readonly (number | null | undefined)[], now: number): number | null {
  let best: number | null = null;
  for (const t of times) if (typeof t === "number" && t > now && (best === null || t < best)) best = t;
  return best;
}

/** When each time a picture can show (job finishes, next update) stops showing. */
export const pictureTimes = (a: Attention | null): number[] =>
  a
    ? [...a.chief.running.map((j) => j.expectedAt), ...a.goals.flatMap((g) => [g.nextUpdateAt, ...g.running.map((j) => j.expectedAt)])]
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
