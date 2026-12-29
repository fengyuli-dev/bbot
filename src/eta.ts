// Computed job estimates: the expected finish of a job comes from the measured
// durations (start to Done) of similar finished jobs, never from an agent's guess.
// Match the review requirement when the member has enough history. Quick
// jobs with no review otherwise skew the estimates for jobs awaiting sign-off.
// Use the last 30 completions in the selected group to follow changes in pace.
// Estimate a range around the median remaining time for comparable jobs that
// have run at least as long. Suppress it below MIN_SAMPLES.
// Every estimate the board gives is recorded on the job (activity kind "eta")
// so the weekly review can compare it with the actual finish.
import type { Database } from "better-sqlite3";
import type { Task, Watch } from "./contract";
import { TIME_ZONE } from "./site";
import { dbGeneration, minutes } from "./util";

const EXTRA_BENCHMARK_KEYWORDS: string[] = /* @site benchmarkKeywords */ [];
const BENCHMARK_RE = new RegExp(
  `\\b(soak|benchmark\\w*|${EXTRA_BENCHMARK_KEYWORDS.length ? `${EXTRA_BENCHMARK_KEYWORDS.join("|")}|` : ""}terminal-bench|accuracy|a\\/b|sweep|smoke|qualif\\w*|reproduce|perf(ormance)? (run|test))\\b`,
  "i",
);

/** Kinds of work, checked in order; the first match wins. */
const KINDS: [string, RegExp][] = [
  ["deploy", /\b(deploy\w*|undeploy\w*|roll ?out|rollout|stand up|gateway|(?:re)?launch)\b/i],
  ["benchmark", BENCHMARK_RE],
  ["image build", /\b(image|build|chart|container|helm|checkpoint|patch)\b/i],
  ["design concept", /\b(mockups?|concepts?|wireframes?|prototypes?|(?:design|layout|visual) (?:options?|directions?)|options? for you to (?:pick|choose))\b/i],
  ["plugin change", /\b(sidebar|palette|theme|dashboard|plugin|board|tiers?|approvals?|goals?|leads?|messag\w*|deliver\w*|desks?|threads?|concerns?|toggle|queue\w*|watch\w*|bb (?:team|bbot))\b/i],
  ["skill or rule edit", /\b(skills?|rules?|agents\.md|instructions?|wording|docs)\b/i],
  ["report", /\b(report|write-?up|top ?5|summary)\b/i],
  ["research", /\b(find|why|check|investigat\w*|explain|trace|diagnos\w*|root[- ]cause|audit|verify|compare|look ?up|research|search|who|when|does|can|is|what|how|inventory)\b/i],
  ["cleanup", /\b(clean\w*|worktrees?|caches?|prune|archive|backup|tidy|remove|shrink|slim|disk|stale)\b/i],
];
/** After the machine work above, a title that opens with a question or lookup verb is research. */
const RESEARCH_OPENER = /^\s*(find|why|check|investigate|explain|trace|diagnose|verify|compare|look up|search|who|when|does|can|is|what|how|list|map|read|track|inventory)\b/i;

export const MIN_SAMPLES = 3;
const WINDOW_MS = 60 * 24 * 3600_000;

/** Classify the work its owner does. Titles and introductions often name another role's output. */
export function workKind(t: Pick<Task, "assignee" | "title" | "userIntro">): string {
  if (t.assignee === "bench") {
    // Explicit investigations and live endpoint/UI status checks use the desk's research history.
    // Generic verbs like "search" and "compare" also describe experiments and belong with benchmark runs.
    if (/^\s*(why|is|diagnose|investigate)\b/i.test(t.title)) return "research";
    if (/^\s*check\b.*\b(endpoint|staging|page|ui|health|status|live|work)\b/i.test(t.title)) return "research";
    return "benchmark";
  }
  const text = `${t.title} ${t.userIntro ?? ""}`;
  if (t.assignee === "research" && /\b(review|audit|check|workflow|lens|investigat\w*|find|why|compare|map|search|trace|diagnos\w*|read)\b/i.test(text))
    return "research";
  if (/^\s*inventory\b/i.test(t.title)) return "research";
  if (/^\s*connect\b/i.test(t.title)) return "skill or rule edit";
  for (const [kind, re] of KINDS.slice(0, 3)) if (re.test(text)) return kind;
  if (/\b(articles?|blogs?)\b/i.test(t.title)) return "report";
  if (RESEARCH_OPENER.test(t.title)) return "research";
  for (const [kind, re] of KINDS.slice(3)) if (re.test(text)) return kind;
  return "other";
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? (s[Math.floor((s.length - 1) / 2)] as number) : 0;
};

/** Width of the shown band (high / low), centered (geometrically) on the median. */
export const BAND = 6;
const quantile = (v: number[], p: number) => {
  const s = [...v].sort((a, b) => a - b);
  if (!s.length) return 0;
  const i = p * (s.length - 1);
  const lo = s[Math.floor(i)] as number;
  return lo + ((s[Math.ceil(i)] as number) - lo) * (i - Math.floor(i));
};
const spread = (v: number[]) => {
  const mid = quantile(v, 0.5);
  return { low: Math.round(mid / Math.sqrt(BAND)), high: Math.round(mid * Math.sqrt(BAND)), mid: Math.round(mid) };
};

const CLOCK = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), month: "short", day: "numeric" });
/** "4:50 PM", or "Dec 12, 9:10 AM" when not today. */
export function clock(ms: number, now = Date.now()): string {
  const d = DAY.format(new Date(ms));
  return d === DAY.format(new Date(now)) ? CLOCK.format(new Date(ms)) : `${d}, ${CLOCK.format(new Date(ms))}`;
}
const dur = (ms: number) => minutes(Math.max(60_000, ms));
/** "15–40 min", "40 min–2 h" */
export function durRange(low: number, high: number): string {
  const a = dur(low), b = dur(high);
  if (a === b) return a;
  return /^\d+ min$/.test(a) && /^\d+ min$/.test(b) ? `${a.slice(0, -4)}–${b}` : `${a}–${b}`;
}
/** "4:10–5:40 PM", "11:40 AM–1:10 PM", "Dec 12, 9:10 AM–Dec 13, 2:00 AM" */
export function clockRange(low: number, high: number, now = Date.now()): string {
  const a = clock(low, now), b = clock(high, now);
  if (a === b) return `~${a}`;
  const day = (x: string) => (x.includes(", ") ? x.slice(0, x.lastIndexOf(", ")) : "");
  const half = (x: string) => x.slice(-2);
  return day(a) === day(b) && half(a) === half(b) ? `${a.slice(0, -3)}–${b.slice(day(b) ? day(b).length + 2 : 0)}` : `${a}–${b}`;
}

export interface Estimate {
  taskId: string;
  kind: string;
  /** What the median is drawn from. */
  basis: "similar" | "member" | "kind" | "none";
  n: number;
  medianMs: number;
  /** When the job started, or is expected to start if queued. */
  startAt: number | null;
  expectedAt: number | null;
  /** Finish band (BAND wide around the median of comparable jobs, given the time already run); null: no reliable estimate. */
  lowAt: number | null;
  highAt: number | null;
  /** Running longer than the median of its similar jobs. */
  pastMedian: boolean;
  /** Where the finish came from once past the median. */
  source: "median" | "watcher" | "longer similar jobs" | "none";
  /** When it will have run longer than every job it is compared with. */
  longestAt: number | null;
  done: boolean;
  text: string;
}

interface Sample { reviewMode: Task["reviewMode"]; assignee: string | null; kind: string; ms: number }

export class Eta {
  constructor(
    private db: Database,
    private deps: {
      get: (id: string) => Task | null;
      running: (assignee: string | null) => Task[];
      maxParallel: (assignee: string | null) => number;
      watches: (taskId: string) => Watch[];
      log: (taskId: string, actor: string, text: string) => void;
    },
  ) {}

  private sampleCache: { key: string; at: number; nextExpiryAt: number; samples: Sample[] } | null = null;

  private samples(now: number): Sample[] {
    const key = dbGeneration(this.db);
    const cached = this.sampleCache;
    if (cached && cached.key === key && now >= cached.at && now < cached.nextExpiryAt) return cached.samples;
    const rows = this.db
      .prepare(`SELECT assignee, title, user_intro, review_mode, finished_at, finished_at - started_at ms FROM tasks
        WHERE kind = 'task' AND status = 'done' AND started_at IS NOT NULL AND finished_at >= ? AND finished_at >= started_at
        ORDER BY finished_at, id`)
      .all(now - WINDOW_MS) as { assignee: string | null; title: string; user_intro: string | null; review_mode: Task["reviewMode"]; finished_at: number; ms: number }[];
    const samples = rows.map((r) => ({ reviewMode: r.review_mode, assignee: r.assignee, kind: workKind({ assignee: r.assignee, title: r.title, userIntro: r.user_intro }), ms: r.ms }));
    const nextExpiryAt = rows.length ? rows[0]!.finished_at + WINDOW_MS + 1 : Infinity;
    this.sampleCache = { key, at: now, nextExpiryAt, samples };
    return samples;
  }

  /** The durations an estimate for this job is drawn from. */
  private pool(t: Task, history: Sample[]): { basis: Estimate["basis"]; kind: string; ms: number[] } {
    const kind = workKind(t);
    const matched = history.filter((s) => s.reviewMode === t.reviewMode);
    const all = matched.filter((s) => s.assignee === t.assignee).length >= MIN_SAMPLES ? matched : history;
    const recent = (rows: Sample[]) => rows.slice(-30).map((s) => s.ms);
    const similar = kind === "other" ? [] : recent(all.filter((s) => s.assignee === t.assignee && s.kind === kind));
    if (similar.length >= MIN_SAMPLES) return { basis: "similar", kind, ms: similar };
    const sameKind = kind === "other" ? [] : recent(all.filter((s) => s.kind === kind));
    if (similar.length === MIN_SAMPLES - 1 && sameKind.length >= MIN_SAMPLES) return { basis: "kind", kind, ms: sameKind };
    const member = recent(all.filter((s) => s.assignee === t.assignee));
    if (member.length >= MIN_SAMPLES) return { basis: "member", kind, ms: member };
    if (sameKind.length >= MIN_SAMPLES) return { basis: "kind", kind, ms: sameKind };
    return { basis: "none", kind, ms: [] };
  }

  /** One picture shares its watches and completed jobs across all running jobs. */
  forPicture(now: number, watches: Watch[]) {
    const estimates = new Map<string, Estimate>();
    let history: Sample[] | undefined;
    return (t: Task) => {
      const known = estimates.get(t.id);
      if (known) return known;
      history ??= this.samples(now);
      const e = this.estimate(t, now, 0, { history, watches });
      estimates.set(t.id, e);
      return e;
    };
  }

  estimate(t: Task, now = Date.now(), depth = 0, picture?: { history: Sample[]; watches: Watch[] }): Estimate {
    const { basis, kind, ms } = this.pool(t, picture?.history ?? this.samples(now));
    const med = median(ms);
    const base = { taskId: t.id, kind, basis, n: ms.length, medianMs: med, longestAt: t.startedAt !== null && ms.length ? t.startedAt + Math.max(...ms) : null };
    const none = { lowAt: null, highAt: null };
    const desc =
      basis === "similar" ? `similar ${kind} jobs by @${t.assignee}`
        : basis === "kind" ? `similar ${kind} jobs across the team`
          : basis === "member" ? `@${t.assignee} jobs` : "";
    const note = basis === "member" && kind !== "other" ? `; too few similar ${kind} jobs to compare` : "";
    const from = `from ${ms.length} ${desc}${note}`;
    const all = spread(ms);
    if (t.status === "done" || t.status === "cancelled") {
      const took = t.startedAt && t.finishedAt ? t.finishedAt - t.startedAt : null;
      return { ...base, ...none, startAt: t.startedAt, expectedAt: t.finishedAt, pastMedian: false, source: "median", done: true,
        text: `${t.status === "done" ? "Done" : "Cancelled"} ${t.finishedAt ? clock(t.finishedAt, now) : ""}${took !== null ? `, took ${dur(took)}` : ""}${basis !== "none" ? ` (typically ${dur(all.mid)}, ${from})` : ""}` };
    }
    if (basis === "none")
      return { ...base, ...none, startAt: t.startedAt, expectedAt: null, pastMedian: false, source: "none", done: false,
        text: `no reliable estimate yet: fewer than ${MIN_SAMPLES} similar finished jobs; give no time until the job reports one` };

    if (t.status === "review") {
      const startAt = t.startedAt ?? now;
      return { ...base, ...none, startAt, expectedAt: null, pastMedian: false, source: "none", done: false,
        text: `in @critic review (ran ${dur(Math.max(0, now - startAt))}); no reliable estimate: finish depends on review rounds` };
    }

    const started = t.status === "running" || (t.status === "needs_you" && t.startedAt !== null);
    if (started) {
      const startAt = t.startedAt ?? now;
      const elapsed = now - startAt;
      if (t.reviewRounds > 0)
        return { ...base, ...none, startAt, expectedAt: null, pastMedian: elapsed > med, source: "none", done: false,
          text: `addressing @critic review round ${t.reviewRounds} (ran ${dur(elapsed)}); no reliable estimate for review fixes` };
      // A scheduled wait can outlast the historical median even at the start.
      const own = picture ? picture.watches.filter((w) => w.taskId === t.id) : this.deps.watches(t.id);
      const watched = own.filter((w) => w.phase === "watching" && w.etaAt && w.etaAt > now).map((w) => w.etaAt as number);
      const at = Math.max(...watched);
      if (at > startAt + med)
        return { ...base, ...none, startAt, expectedAt: at, pastMedian: elapsed > med, source: "watcher", done: false,
          text: `waiting until ~${clock(at, now)} (from the job's own watcher)` };
      // Only the comparable jobs that ran at least this long say how much is left.
      const longer = ms.filter((m) => m > elapsed);
      const pastMedian = elapsed > med;
      const ran = longer.length < ms.length ? `running ${dur(elapsed)}; ` : "";
      const pool = longer.length < ms.length ? `from the ${longer.length} of ${ms.length} ${desc} that ran this long${note}` : from;
      if (longer.length >= MIN_SAMPLES) {
        const s = spread(longer.map((m) => m - elapsed));
        const lowAt = now + Math.max(60_000, s.low), highAt = Math.max(lowAt, now + s.high);
        return { ...base, startAt, expectedAt: now + Math.max(60_000, s.mid), lowAt, highAt, pastMedian, source: pastMedian ? "longer similar jobs" : "median", done: false,
          text: `expected done ${clockRange(lowAt, highAt, now)}: typically ${dur(s.mid)} more (about ${durRange(lowAt - now, highAt - now)}; ${ran}${pool})` };
      }
      if (longer.length)
        return { ...base, ...none, startAt, expectedAt: startAt + median(longer), pastMedian, source: "longer similar jobs", done: false,
          text: `running ${dur(elapsed)}; only ${longer.length} of the ${ms.length} ${desc} ran this long, so no reliable estimate yet` };
      return { ...base, ...none, startAt, expectedAt: null, pastMedian, source: "none", done: false,
        text: `running ${dur(elapsed)}, longer than any of the ${ms.length} ${desc}, so no reliable estimate: ask the job for its remaining steps and treat it as overdue` };
    }
    const lowMs = Math.max(60_000, all.low), highMs = Math.max(lowMs, all.high);
    const once = (extra = "") => `typically ${dur(all.mid)} once started (about ${durRange(lowMs, highMs)}; ${from}${extra})`;
    if (t.status === "ready") {
      // Queue: after unfinished dependencies and, at the member's limit, after its soonest running job.
      let startAt = now;
      const waits: string[] = [];
      let unknownDep = false;
      if (depth < 4)
        for (const d of t.blockedBy) {
          const dep = this.deps.get(d);
          const e = dep ? this.estimate(dep, now, depth + 1, picture) : null;
          if (!e || e.expectedAt === null) unknownDep = true;
          else if (e.expectedAt > startAt) startAt = e.expectedAt;
          waits.push(d);
        }
      if (unknownDep) {
        return { ...base, ...none, startAt: null, expectedAt: null, pastMedian: false, source: "none", done: false,
          text: `waiting on ${waits.join(" and ")}; no reliable estimate yet; ${once()}` };
      }
      const running = this.deps.running(t.assignee);
      if (running.length >= this.deps.maxParallel(t.assignee) && depth < 4) {
        const ends = running.map((r) => this.estimate(r, now, depth + 1, picture).expectedAt).filter((x): x is number => x !== null);
        if (ends.length) startAt = Math.max(startAt, Math.min(...ends));
        waits.push(`a free @${t.assignee ?? "unassigned"} slot`);
      }
      return { ...base, startAt, expectedAt: startAt + Math.max(60_000, all.mid), lowAt: startAt + lowMs, highAt: startAt + highMs, pastMedian: false, source: "median", done: false,
        text: `expected done ${clockRange(startAt + lowMs, startAt + highMs, now)}: ${once(waits.length ? `; starts ~${clock(startAt, now)} after ${waits.join(" and ")}` : "")}` };
    }
    return { ...base, ...none, startAt: null, expectedAt: null, pastMedian: false, source: "median", done: false,
      text: `not queued; ${once()}` };
  }

  /** Record an estimate given for a job, so the weekly review can check it. */
  record(t: Task, e: Estimate, actor: string, now = Date.now()) {
    if (e.done) return;
    // A reopened job keeps its original start. Only explicit requests should add later estimates.
    if (actor === "system" && this.db.prepare(
      "SELECT 1 FROM task_activity WHERE task_id = ? AND kind = 'eta' AND actor = 'system' LIMIT 1",
    ).get(t.id)) return;
    // A watcher's time is when a wait ends, not when the job finishes, so the review does not score it.
    const tag = e.source === "watcher" ? `wait-until ${e.expectedAt}`
      : e.lowAt !== null && e.highAt !== null ? `eta-range ${e.lowAt} ${e.highAt}` : "eta-at none";
    this.deps.log(t.id, actor, `Estimate: ${e.text} [${tag} given ${now}]`);
  }

  /**
   * Estimates whose job finished, compared with the actual finish. A single time is off when the
   * actual is more than `factor` either way; a range when the actual falls outside
   * [low / factor, high × factor]. "No reliable estimate" is counted on its own.
   */
  review(since: number, factor = 1.5): { lines: string[]; flagged: number; checked: number; waits: number; singles: number; ranges: number; none: number; medianWidth: number | null } {
    const rows = this.db
      .prepare(`SELECT a.task_id, a.at, a.actor, a.text, t.finished_at, t.title FROM task_activity a JOIN tasks t ON t.id = a.task_id
        WHERE a.kind = 'eta' AND a.at >= ? AND t.status = 'done' AND t.finished_at IS NOT NULL ORDER BY a.at`)
      .all(since) as { task_id: string; at: number; actor: string; text: string; finished_at: number; title: string }[];
    const lines: string[] = [];
    const widths: number[] = [];
    let singles = 0;
    let none = 0;
    let waits = 0;
    for (const r of rows) {
      // Wait times shown as "waiting until" (previously logged as eta-at) are not finish estimates.
      if (/\[wait-until \d+ given \d+\]/.test(r.text) || /^Estimate: waiting until /.test(r.text)) {
        waits++;
        continue;
      }
      if (/\[eta-at none given \d+\]/.test(r.text)) {
        none++;
        continue;
      }
      const range = /\[eta-range (\d+) (\d+) given (\d+)\]/.exec(r.text);
      const single = /\[eta-at (\d+) given (\d+)\]/.exec(r.text);
      if (!range && !single) continue;
      const given = Number(range ? range[3] : single![2]);
      const actual = Math.max(60_000, r.finished_at - given);
      const who = `${r.task_id} "${r.title.slice(0, 70)}": ${actorName(r.actor)} at ${clock(given)}`;
      if (range) {
        const low = Math.max(60_000, Number(range[1]) - given), high = Math.max(low, Number(range[2]) - given);
        widths.push(high / low);
        if (actual < low / factor) lines.push(`${who} said ${durRange(low, high)} more; it took ${dur(actual)} (${(low / actual).toFixed(1)}x shorter than the low end)`);
        else if (actual > high * factor) lines.push(`${who} said ${durRange(low, high)} more; it took ${dur(actual)} (${(actual / high).toFixed(1)}x longer than the high end)`);
        continue;
      }
      singles++;
      const predicted = Math.max(60_000, Number(single![1]) - given);
      const ratio = actual / predicted;
      if (ratio > factor || ratio < 1 / factor)
        lines.push(`${who} said ${dur(predicted)} more; it took ${dur(actual)} (${ratio > 1 ? `${ratio.toFixed(1)}x longer` : `${(1 / ratio).toFixed(1)}x shorter`})`);
    }
    return { lines, flagged: lines.length, checked: singles + widths.length, waits, singles, ranges: widths.length, none, medianWidth: widths.length ? quantile(widths, 0.5) : null };
  }
}

function actorName(actor: string): string {
  if (actor === "system") return "the board at start";
  if (actor === "user") return "the user";
  const [who] = actor.split(":");
  return who === "chief" ? "the Chief" : who === "coordinator" ? "a goal lead" : who === "worker" ? "the job's agent" : who ?? actor;
}
