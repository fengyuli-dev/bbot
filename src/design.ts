// Design vs actual for the bbot dashboard: each rule of how the team is meant to work
// (skills/agent-team/SKILL.md, the README's "How a message travels" and board.ts) next to what
// the board recorded in the window, with a plain one-line takeaway per picture.
// Reads only the plugin's own board tables, once per flow map build (see server.ts flowMap).
import type { Database } from "better-sqlite3";
import type {
  Design,
  DesignCheck,
  DesignExample,
  DesignRoute,
  DesignStage,
  DesignStatus,
  FlowRole,
  JobStage,
} from "./flow-schema";
import { JOB_STAGES } from "./flow-schema";
import { TIME_ZONE } from "./site";
import { withoutGpuHours, withoutIds } from "./ui/plain";

/** The slice of a flow event this file reads (src/flow.ts FlowEvent). */
export interface DesignEvent {
  at: number;
  from: FlowRole;
  to: FlowRole;
  fromEntity: string;
  promptThreadId?: string;
  toEntity: string;
  isRelay: boolean;
  isAutoChurn: boolean;
  actorLabel: string;
  targetLabel: string;
  taskId: string | null;
  taskTitle: string | null;
}

export interface DesignTask {
  id: string;
  kind: string;
  title: string;
  status: string;
  assignee: string | null;
  /** Who asked for it: "goal" (its lead), "chief", "@desk" or "task" (another job). */
  requester?: string | null;
  created_at: number;
  finished_at: number | null;
}

export interface DesignInput {
  now: number;
  windowStart: number;
  prevWindowStart: number;
  /** "24 hours", "7 days" or "30 days". */
  windowLabel: string;
  tasks: readonly DesignTask[];
  cur: { events: readonly DesignEvent[]; finishedJobs: number; agentMessages: number; relayMessages: number; autoChurnEvents: number };
  prev: { events: readonly DesignEvent[]; finishedJobs: number; agentMessages: number; relayMessages: number; autoChurnEvents: number };
  openGoals: number;
  harnessLabel: (name: string) => string;
}

export const STAGE_LABEL: Record<JobStage, string> = {
  queued: "Waiting to start",
  working: "Working",
  watch: "Waiting on CI, clusters or other jobs",
  you: "Waiting on your approval or answer",
  review: "In @critic review",
  team: "Waiting on a lead or the Chief",
  blocked: "Blocked on a question or decision",
  stopped: "Stopped or failed, until restarted",
};

/** Routes the design uses (skills/agent-team "One voice per goal"; README "How a message travels"). */
const DESIGNED = new Set<string>([
  "user->chief", "user->leads", "chief->user", "leads->user",
  "chief->leads", "leads->chief", "chief->desks", "leads->desks", "desks->leads", "desks->chief",
  "chief->workers", "leads->workers", "desks->workers", "workers->leads", "workers->chief", "workers->desks", "workers->workers",
  "workers->critic", "critic->workers", "critic->leads", "critic->chief", "critic->desks", "leads->critic", "chief->critic", "desks->critic",
  "board->workers", "board->leads", "board->chief", "board->desks", "board->critic",
  "automations->chief", "automations->leads", "automations->desks", "automations->workers",
]);

export function isDesignedRoute(from: FlowRole, to: FlowRole): boolean {
  return DESIGNED.has(`${from}->${to}`);
}

const ROLE_WORD: Record<FlowRole, string> = {
  user: "you",
  chief: "the Chief",
  leads: "goal leads",
  desks: "member desks",
  workers: "jobs",
  critic: "@critic",
  automations: "automations",
  board: "the board",
};

export function fmtDur(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins} min`;
  const hrs = ms / 3_600_000;
  if (hrs < 24) return `${hrs < 10 ? hrs.toFixed(1).replace(/\.0$/, "") : Math.round(hrs)} h`;
  const days = hrs / 24;
  return `${days < 10 ? days.toFixed(1).replace(/\.0$/, "") : Math.round(days)} days`;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : Math.round(((s[mid - 1] as number) + (s[mid] as number)) / 2);
}

const stopsPerTen = (stops: number, runs: number) => runs ? Math.round((stops / runs) * 100) / 10 : null;
const stopStatus = (stops: number, rate: number | null): DesignStatus =>
  stops === 0 ? "ok" : rate !== null && rate >= 1 ? "bad" : "warn";
const pct = (n: number, d: number): number => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
const plain = (text: string, max = 90): string => {
  const one = withoutGpuHours(withoutIds(text.replace(/\s+/g, " ").trim()));
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};
/** Lower-case the first letter for use mid-sentence, keeping "@critic" and acronyms. */
const lower = (text: string): string => (/^[A-Z](?:[a-z]|\s)/.test(text) ? text[0]!.toLowerCase() + text.slice(1) : text);
const memberLabel = (assignee: string | null): string => (assignee ? `@${assignee.replace(/^@/, "")}` : "Unassigned");

function trendOf(cur: number | null, prev: number | null, lowerIsBetter: boolean, tolerance: number): DesignCheck["trend"] {
  if (cur === null || prev === null) return null;
  if (Math.abs(cur - prev) <= tolerance) return "same";
  return (cur < prev) === lowerIsBetter ? "better" : "worse";
}

// ---------------------------------------------------------------- job stages

const STATUS_RE = /^(.+?) → ([^:]+?)(?::\s*([\s\S]*))?$/;
/** A silent stop: older rows moved the job to Needs you, newer ones log a nudge ("1 of 3"). */
export const SILENT_STOP_RE = /stopped without (?:reporting|a board report)/i;
const STOP_RE = /stopped without reporting|thread failed|^stopped\b|archived/i;
/** Board bookkeeping that does not mean the job woke up. */
const QUIET_KINDS = new Set(["waiting", "eta", "harness", "thread", "level", "queued", "note", "edit", "rename"]);

/** Which wait an idle job is in, from the board's "Agent idle, waiting …" line. */
export function idleStage(text: string): JobStage {
  if (/waiting for the user|user's (?:approval|answer)|waiting on you\b/i.test(text)) return "you";
  if (/waiting on an answer from|waiting on (?:the chief|.*'s lead)|waiting for (?:follow-up|the office)/i.test(text)) return "team";
  return "watch";
}

export function stageOfStatus(target: string, reason: string): JobStage | "end" {
  const t = target.trim().toLowerCase();
  if (t === "backlog" || t === "ready") return "queued";
  if (t === "running") return "working";
  if (t === "review") return "review";
  if (t === "needs you") return STOP_RE.test(reason.trim()) ? "stopped" : "blocked";
  if (t.startsWith("waiting")) return "team";
  return "end";
}

interface ActRow {
  task_id: string;
  at: number;
  actor: string;
  kind: string;
  text: string;
}

/** Milliseconds a job spent in each stage between creation and finishing. */
export function stageTimes(task: Pick<DesignTask, "created_at" | "finished_at">, rows: readonly ActRow[]): Record<JobStage, number> {
  const out = Object.fromEntries(JOB_STAGES.map((s) => [s, 0])) as Record<JobStage, number>;
  const end = task.finished_at ?? task.created_at;
  let state: JobStage | null = "queued";
  let since = task.created_at;
  // An idle wait (or a nudged silent stop) goes back to work on the next real activity.
  let idle = false;
  const close = (at: number) => {
    if (state) out[state] += Math.max(0, Math.min(at, end) - since);
    since = Math.min(at, end);
  };
  for (const r of rows) {
    if (r.at > end) break;
    if (r.kind === "status") {
      const m = STATUS_RE.exec(r.text.trim());
      if (!m) continue;
      const next = stageOfStatus(m[2] ?? "", m[3] ?? "");
      close(r.at);
      state = next === "end" ? null : next;
      since = r.at;
      idle = false;
    } else if (r.kind === "waiting" && (state === "working" || idle)) {
      const next = SILENT_STOP_RE.test(r.text) ? "stopped" : idleStage(r.text);
      if (next !== state) {
        close(r.at);
        state = next;
      }
      idle = true;
    } else if (idle && !QUIET_KINDS.has(r.kind)) {
      idle = false;
      close(r.at);
      state = "working";
    }
  }
  close(end);
  return out;
}

// ---------------------------------------------------------------- builder

export function buildDesign(db: Database, input: DesignInput): Design {
  const { now, windowStart, prevWindowStart, windowLabel, tasks, cur, prev } = input;
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const titleOf = (id: string | null): string => {
    const t = id ? tasksById.get(id) : undefined;
    return t ? plain(t.title, 70) : "A job";
  };
  const example = (taskId: string | null, detail: string): DesignExample => ({ label: titleOf(taskId), detail, taskId, threadId: null });

  const finishedIn = (from: number, to: number) =>
    tasks.filter((t) => t.kind === "task" && t.status === "done" && t.finished_at != null && t.finished_at >= from && t.finished_at < to);
  const finishedCur = finishedIn(windowStart, now);
  const finishedPrev = finishedIn(prevWindowStart, windowStart);
  const finishedIds = [...finishedCur, ...finishedPrev].map((t) => t.id);

  const rowsByTask = new Map<string, ActRow[]>();
  if (finishedIds.length) {
    const rows = db
      .prepare(
        `SELECT a.task_id, a.at, a.actor, a.kind, a.text FROM task_activity a JOIN tasks t ON t.id = a.task_id
         WHERE t.kind = 'task' AND t.status = 'done' AND t.finished_at >= ? AND t.finished_at < ? ORDER BY a.task_id, a.at, a.id`,
      )
      .all(prevWindowStart, now) as ActRow[];
    for (const r of rows) {
      const list = rowsByTask.get(r.task_id);
      if (list) list.push(r);
      else rowsByTask.set(r.task_id, [r]);
    }
  }

  // ---------------- where a finished job's time goes
  const timesFor = (list: readonly DesignTask[]) => list.map((t) => ({ task: t, times: stageTimes(t, rowsByTask.get(t.id) ?? []) }));
  const curTimes = timesFor(finishedCur);
  const prevTimes = timesFor(finishedPrev);
  const totals = (list: typeof curTimes) => {
    const sum = Object.fromEntries(JOB_STAGES.map((s) => [s, 0])) as Record<JobStage, number>;
    for (const { times } of list) for (const s of JOB_STAGES) sum[s] += times[s];
    return sum;
  };
  const curSum = totals(curTimes);
  const prevSum = totals(prevTimes);
  const curAll = JOB_STAGES.reduce((n, s) => n + curSum[s], 0);
  const prevAll = JOB_STAGES.reduce((n, s) => n + prevSum[s], 0);

  const stageStatus = (s: JobStage, share: number, touched: number): DesignStatus => {
    if (s === "working" || s === "watch" || s === "you") return "info";
    if (s === "stopped") return share >= 5 ? "bad" : touched > 0 ? "warn" : "ok";
    if (s === "review") return share > 25 ? "warn" : "ok";
    return share > 25 ? "bad" : share > 10 ? "warn" : "ok";
  };
  const stages: DesignStage[] = JOB_STAGES.map((s) => {
    const touched = curTimes.filter((x) => x.times[s] > 0);
    const worst = touched.reduce<(typeof curTimes)[number] | null>((w, x) => (!w || x.times[s] > w.times[s] ? x : w), null);
    const sharePct = pct(curSum[s], curAll);
    return {
      key: s,
      totalMs: curSum[s],
      sharePct,
      prevSharePct: prevAll > 0 ? pct(prevSum[s], prevAll) : null,
      jobs: touched.length,
      medianMs: median(touched.map((x) => x.times[s])),
      status: stageStatus(s, sharePct, touched.length),
      example: worst ? example(worst.task.id, `${fmtDur(worst.times[s])} ${lower(STAGE_LABEL[s])}`) : null,
    };
  });

  const byMember = new Map<string, (typeof curTimes)[number][]>();
  for (const x of curTimes) {
    const m = memberLabel(x.task.assignee);
    byMember.set(m, [...(byMember.get(m) ?? []), x]);
  }
  const members = [...byMember.entries()]
    .map(([member, list]) => {
      const avgMs = Object.fromEntries(JOB_STAGES.map((s) => [s, Math.round(list.reduce((n, x) => n + x.times[s], 0) / list.length)]));
      return { member, jobs: list.length, avgMs, avgTotalMs: JOB_STAGES.reduce((n, s) => n + (avgMs[s] ?? 0), 0) };
    })
    .filter((m) => m.member !== "Unassigned")
    .sort((a, b) => b.jobs - a.jobs)
    .slice(0, 7);

  const lost = stages.filter((s) => s.key !== "working").sort((a, b) => b.totalMs - a.totalMs)[0];
  const working = stages.find((s) => s.key === "working");
  const slowest = [...members].sort((a, b) => b.avgTotalMs - a.avgTotalMs)[0];
  const jobDurations = finishedCur.map((t) => (t.finished_at as number) - t.created_at);
  const timeTakeaway = curAll
    ? `Jobs spend ${Math.round(working?.sharePct ?? 0)}% of their time working; the most time goes to ${lower(STAGE_LABEL[lost?.key ?? "watch"])} (${Math.round(lost?.sharePct ?? 0)}%)${slowest ? `. ${slowest.member} jobs take longest, ${fmtDur(slowest.avgTotalMs)} on average` : ""}.`
    : `No jobs finished in the last ${windowLabel}.`;

  // ---------------- reviews
  const reviewStats = (list: typeof curTimes) => {
    const per = list
      .map(({ task }) => {
        const rows = rowsByTask.get(task.id) ?? [];
        // Reopening an approved job starts a fresh review cycle, while a failed review-after-done
        // ("Done → Ready") continues the same cycle so multi-round after-done fixes are still checked.
        const cycles: { v: "pass" | "fix"; at: number }[][] = [[]];
        let lastVerdict: "pass" | "fix" | null = null;
        for (const r of rows) {
          if (r.kind === "status" && /\bDone\s*→/i.test(r.text)) {
            if (lastVerdict === "pass" && cycles[cycles.length - 1]!.length > 0) {
              cycles.push([]);
              lastVerdict = null;
            }
            continue;
          }
          if (r.kind !== "review" || /^(?:system|dispatcher|watcher)\b/.test(r.actor)) continue;
          const t = r.text.trim();
          const curCycle = cycles[cycles.length - 1]!;
          if (/^(?:approved|review after done approved)\b/i.test(t)) {
            curCycle.push({ v: "pass", at: r.at });
            lastVerdict = "pass";
          } else if (/^(?:changes requested|review after done found problems)\b/i.test(t)) {
            curCycle.push({ v: "fix", at: r.at });
            lastVerdict = "fix";
          }
        }
        const nonEmpty = cycles.filter((c) => c.length > 0);
        const verdicts = nonEmpty.flat();
        const fixes = verdicts.filter((x) => x.v === "fix");
        // Design: after two rejected reviews the owner decides. The board hands the job to its owner
        // ("Review did not converge"); a third round after that handoff is the owner's call. Older
        // jobs followed the prior step-up rule ("its review requested changes 2 times") and are left
        // out of this check rather than counted as owner decisions.
        let pastTwoChecked = false;
        let pastTwoWithoutOwner = false;
        let pastTwoSteppedUp = false;
        for (const cycle of nonEmpty) {
          const cycleFixes = cycle.filter((x) => x.v === "fix");
          const second = cycleFixes[1];
          const third = cycle[2];
          if (!second || cycle.length <= 2) continue;
          const inGap = (r: ActRow) => r.at >= second.at && (!third || r.at <= third.at);
          if (rows.some((r) => r.kind === "level" && /review requested changes 2 times/i.test(r.text) && inGap(r))) {
            pastTwoSteppedUp = true;
            continue;
          }
          pastTwoChecked = true;
          if (!rows.some((r) => r.kind === "status" && /did not converge/i.test(r.text) && inGap(r))) {
            pastTwoWithoutOwner = true;
          }
        }
        const maxCycleRounds = nonEmpty.reduce((m, c) => Math.max(m, c.length), 0);
        return { task, rounds: maxCycleRounds, first: verdicts[0]?.v ?? null, fixes: fixes.length, pastTwoChecked, pastTwoWithoutOwner, pastTwoSteppedUp };
      })
      .filter((x) => x.rounds > 0);
    const firstPass = per.filter((x) => x.rounds === 1 && x.fixes === 0 && x.first === "pass").length;
    return { per, firstPass, firstPassPct: per.length ? pct(firstPass, per.length) : null, sentBack: per.filter((x) => x.fixes > 0).length };
  };
  const rCur = reviewStats(curTimes);
  const rPrev = reviewStats(prevTimes);
  const rounds = { passed: rCur.firstPass, sentBackOnce: 0, two: 0, three: 0, more: 0 };
  for (const x of rCur.per) {
    if (x.rounds === 1) {
      if (x.first === "fix") rounds.sentBackOnce++;
    }
    else if (x.rounds === 2) rounds.two++;
    else if (x.rounds === 3) rounds.three++;
    else rounds.more++;
  }
  const reviewMembers = new Map<string, { jobs: number; first: number; rounds: number; sentBack: number; worst: (typeof rCur.per)[number] | null }>();
  for (const x of rCur.per) {
    const m = memberLabel(x.task.assignee);
    const agg = reviewMembers.get(m) ?? { jobs: 0, first: 0, rounds: 0, sentBack: 0, worst: null };
    agg.jobs++;
    agg.rounds += x.rounds;
    if (x.rounds === 1 && x.first === "pass") agg.first++;
    if (x.fixes > 0) agg.sentBack++;
    if (x.fixes && (!agg.worst || x.rounds > agg.worst.rounds)) agg.worst = x;
    reviewMembers.set(m, agg);
  }
  const reviewExample = (x: (typeof rCur.per)[number] | null) =>
    x ? example(x.task.id, x.rounds === 1 ? "fixes requested, no second review" : `${x.rounds} review rounds`) : null;
  const reviewMemberRows = [...reviewMembers.entries()]
    .filter(([m]) => m !== "Unassigned")
    .map(([member, a]) => ({
      member,
      jobs: a.jobs,
      firstPassPct: pct(a.first, a.jobs),
      avgRounds: Math.round((a.rounds / a.jobs) * 10) / 10,
      sentBack: a.sentBack,
      example: reviewExample(a.worst),
    }))
    .sort((a, b) => b.jobs - a.jobs)
    .slice(0, 7);
  const worstReview = rCur.per.filter((x) => x.fixes > 0).reduce<(typeof rCur.per)[number] | null>((w, x) => (!w || x.rounds > w.rounds ? x : w), null);
  const reworkLeader = [...reviewMemberRows].sort((a, b) => b.sentBack - a.sentBack)[0];
  const pastTwo = rCur.per.filter((x) => x.pastTwoWithoutOwner).sort((a, b) => b.rounds - a.rounds);
  const pastTwoRounds = rCur.per.filter((x) => x.pastTwoChecked).length;
  const pastTwoSteppedUp = rCur.per.filter((x) => !x.pastTwoChecked && x.pastTwoSteppedUp).length;

  // Silent stops and agent errors, charged to the run that had them (board.ts onThreadIdle,
  // onThreadFailed, stepUp). Read every job with activity since the earlier window, from its first
  // row, so a run that began before the window is known.
  const harnessRows = db
    .prepare(
      `SELECT task_id, at, actor, kind, text FROM task_activity
       WHERE task_id IN (SELECT DISTINCT task_id FROM task_activity WHERE at >= ?)
         AND (kind IN ('harness', 'status', 'level', 'note') OR (kind = 'waiting' AND text LIKE '% stopped without%'))
       ORDER BY task_id, at, id`,
    )
    .all(prevWindowStart) as ActRow[];
  const stepUps = new Map<string, number>();
  interface HarnessAgg { runs: number; reviews: number; stops: number; failures: number; prevRuns: number; prevReviews: number; prevStops: number; prevFailures: number; last: ActRow | null; lastFailure: ActRow | null }
  const harnessAgg = new Map<string, HarnessAgg>();
  const aggOf = (name: string) => {
    let a = harnessAgg.get(name);
    if (!a) harnessAgg.set(name, (a = { runs: 0, reviews: 0, stops: 0, failures: 0, prevRuns: 0, prevReviews: 0, prevStops: 0, prevFailures: 0, last: null, lastFailure: null }));
    return a;
  };
  const workers = new Map<string, { name: string; at: number }[]>();
  const reviewer = new Map<string, string>();
  const counted = new Set<string>();
  const lastFailureAt = new Map<string, number>();
  const harnessName = (text: string, role: "worker" | "reviewer") => new RegExp(`^${role} on (.+?)(?: \\(| · |$)`).exec(text)?.[1]?.trim() ?? null;
  for (const r of harnessRows) {
    if (r.at >= now) continue;
    const inCur = r.at >= windowStart;
    const inWindow = r.at >= prevWindowStart;
    const hist = workers.get(r.task_id) ?? [];
    const current = hist[hist.length - 1]?.name ?? "unknown";
    // A step-up logs its replacement worker just before the reason, so the reason belongs to the run before.
    const replaced = (): string => {
      const lastRun = hist[hist.length - 1];
      return lastRun && hist.length > 1 && r.at - lastRun.at < 10 * 60_000 ? (hist[hist.length - 2]?.name ?? current) : current;
    };
    // A run that began before the earlier window counts once in the window it continues into.
    const key = `${r.task_id}|${inCur ? "cur" : "prev"}`;
    if (inWindow && hist.length && !counted.has(key) && r.kind !== "harness") {
      counted.add(key);
      const a = aggOf(current);
      if (inCur) a.runs++;
      else a.prevRuns++;
    }
    const stop = (name: string) => {
      if (!inWindow) return;
      const a = aggOf(name);
      if (inCur) {
        a.stops++;
        if (!a.last || r.at > a.last.at) a.last = r;
      } else a.prevStops++;
    };
    const failure = (name: string) => {
      if (!inWindow) return;
      // One failure can log a status, a note and a step-up; count it once.
      const prevAt = lastFailureAt.get(r.task_id);
      lastFailureAt.set(r.task_id, r.at);
      if (prevAt !== undefined && r.at - prevAt < 2 * 60_000) return;
      const a = aggOf(name);
      if (inCur) {
        a.failures++;
        if (!a.lastFailure || r.at > a.lastFailure.at) a.lastFailure = r;
      } else a.prevFailures++;
    };
    if (r.kind === "harness") {
      const w = harnessName(r.text, "worker");
      const rv = harnessName(r.text, "reviewer");
      if (w) {
        hist.push({ name: w, at: r.at });
        workers.set(r.task_id, hist);
        counted.add(`${r.task_id}|${inCur ? "cur" : "prev"}`);
        if (inWindow) {
          const a = aggOf(w);
          if (inCur) a.runs++;
          else a.prevRuns++;
        }
      } else if (rv) {
        reviewer.set(r.task_id, rv);
        if (inWindow) {
          const a = aggOf(rv);
          if (inCur) a.reviews++;
          else a.prevReviews++;
        }
      }
    } else if (r.kind === "waiting" && /^Agent stopped without/i.test(r.text)) {
      stop(current); // first stop, or a second one the board could not step up
    } else if (r.kind === "level" && /stopped twice without reporting/i.test(r.text)) {
      stop(replaced()); // the second stop, recorded only as the step-up it caused
    } else if (r.kind === "status" && /:\s*Agent stopped without reporting/i.test(r.text)) {
      stop(current); // the third stop, which puts the job on hold
    } else if ((r.kind === "status" || r.kind === "note") && /\breviewer thread failed/i.test(r.text)) {
      failure(reviewer.get(r.task_id) ?? "unknown");
    } else if ((r.kind === "status" || r.kind === "note") && /\bworker thread failed/i.test(r.text)) {
      failure(current);
    } else if (r.kind === "level" && /its agent failed/i.test(r.text)) {
      failure(replaced());
    }
    if (inCur && r.kind === "level" && /^Stepped up/i.test(r.text)) {
      const reason = /review requested changes/i.test(r.text)
        ? "After two rejected reviews"
        : /stopped twice/i.test(r.text)
          ? "After two silent stops"
          : /agent failed/i.test(r.text)
            ? "After an agent error"
            : "Other reasons";
      stepUps.set(reason, (stepUps.get(reason) ?? 0) + 1);
    }
  }

  const firstPassPct = rCur.firstPassPct;
  const reviewTakeaway = rCur.per.length
    ? `${rounds.passed} of ${rCur.per.length} jobs passed in one round (${firstPassPct}%). Reviewers requested fixes on ${rCur.sentBack} jobs${reworkLeader && reworkLeader.sentBack > 0 ? `, most in ${reworkLeader.member} jobs (${reworkLeader.sentBack})` : ""}.`
    : `No reviewed jobs finished in the last ${windowLabel}.`;

  // ---------------- harness tiers (how jobs are placed) and silent stops
  const roleHarness = new Map(
    (db.prepare("SELECT role, harness FROM role_harness").all() as { role: string; harness: string | null }[]).map((r) => [r.role, r.harness]),
  );
  const str = (key: string): string | null =>
    (db.prepare("SELECT value FROM strings WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  let pool: string[] = [];
  try {
    const raw = str("level:standard:pool");
    pool = raw ? (JSON.parse(raw) as string[]).filter((x) => typeof x === "string") : [];
  } catch {
    pool = [];
  }
  if (!pool.length) {
    const std = str("level:standard");
    if (std) pool = [std];
  }
  const facing = roleHarness.get("user-facing") ?? roleHarness.get("default") ?? null;
  const light = str("level:light");
  const hard = str("level:hard");
  const tierRows: Design["stops"]["tiers"] = [
    { tier: "User-facing model", who: "Chief and goal leads (the only ones who write to you) and member desks (same model, never write to you)", harnesses: facing ? [input.harnessLabel(facing)] : [] },
    { tier: "Standard jobs", who: "Most jobs and their reviews; each job draws one at random", harnesses: pool.map(input.harnessLabel) },
    { tier: "Light jobs", who: "Routine bulk work with an obvious answer", harnesses: light ? [input.harnessLabel(light)] : [] },
    { tier: "Hard jobs", who: "Only when you say a task is hard", harnesses: hard ? [input.harnessLabel(hard)] : [] },
  ];
  const tiersOf = (name: string): string[] => {
    const out: string[] = [];
    if (name === facing) out.push("user-facing");
    if (pool.includes(name)) out.push("standard");
    if (name === light) out.push("light");
    if (name === hard) out.push("hard");
    return out;
  };
  // Profiles that differ only in reasoning level read the same; count them together. Totals come
  // from every profile, before any row is left off the picture.
  const byLabel = new Map<string, { tiers: Set<string> } & HarnessAgg>();
  for (const [name, a] of harnessAgg) {
    const label = name === "unknown" ? "Unknown harness" : name === "bb default" ? "BB default" : input.harnessLabel(name);
    const g = byLabel.get(label) ?? { tiers: new Set<string>(), runs: 0, reviews: 0, stops: 0, failures: 0, prevRuns: 0, prevReviews: 0, prevStops: 0, prevFailures: 0, last: null, lastFailure: null };
    for (const t of tiersOf(name)) g.tiers.add(t);
    for (const k of ["runs", "reviews", "stops", "failures", "prevRuns", "prevReviews", "prevStops", "prevFailures"] as const) g[k] += a[k];
    if (a.last && (!g.last || a.last.at > g.last.at)) g.last = a.last;
    if (a.lastFailure && (!g.lastFailure || a.lastFailure.at > g.lastFailure.at)) g.lastFailure = a.lastFailure;
    byLabel.set(label, g);
  }
  const all = [...byLabel.values()];
  const sum = (k: keyof HarnessAgg) => all.reduce((n, a) => n + (a[k] as number), 0);
  const stopRuns = sum("runs");
  const reviewRuns = sum("reviews");
  const stopCount = sum("stops");
  const failCount = sum("failures");
  const prevStopRuns = sum("prevRuns");
  const prevStopCount = sum("prevStops");
  const harnesses = [...byLabel.entries()]
    // A profile used once or twice with nothing wrong adds a row without information.
    .filter(([, a]) => a.stops > 0 || a.failures > 0 || a.runs + a.reviews >= 3)
    .map(([label, a]) => {
      // Silent stops happen to job runs; errors to job runs and reviews alike.
      const per10 = stopsPerTen(a.stops, a.runs);
      const status = a.failures && !a.stops ? "warn" : stopStatus(a.stops, per10);
      const ex = a.last ?? a.lastFailure;
      return {
        label,
        tiers: [...a.tiers],
        runs: a.runs,
        reviews: a.reviews,
        stops: a.stops,
        failures: a.failures,
        per10,
        status,
        example: ex ? example(ex.task_id, `${ex === a.last ? "stopped without reporting" : "agent error"} ${clock(ex.at)}`) : null,
      };
    })
    .sort((a, b) => Number(b.runs >= 5) - Number(a.runs >= 5) || (b.per10 ?? -1) - (a.per10 ?? -1) || b.runs - a.runs);
  const worstHarness = harnesses.find((h) => h.runs >= 5 && h.stops > 0);
  const stopsTakeaway = `${stopCount} silent ${stopCount === 1 ? "stop" : "stops"} in ${stopRuns} job runs. ` +
    (worstHarness ? `${worstHarness.label} had the highest rate at ${worstHarness.per10} per 10 job runs (at least 5 runs). ` : "") +
    `${failCount} agent ${failCount === 1 ? "error" : "errors"} across jobs and ${reviewRuns} reviews.`;

  // ---------------- pauses, approvals and questions that wait on you
  // A pause goes to @critic first; only a pause it lets through, or an approval the lead or Chief
  // cannot settle from your earlier consent, is shown to you (pause_reviews.shown_at,
  // approval_questions.shown_at). Board approval decisions are not your answers.
  const pauseRows = db
    .prepare("SELECT id, kind, task_id, thread_id, verdict, created_at, decided_at, shown_at, answered_at FROM pause_reviews WHERE created_at >= ? AND created_at < ?")
    .all(windowStart, now) as { id: number; kind: string; task_id: string | null; thread_id: string | null; verdict: string | null; created_at: number; decided_at: number | null; shown_at: number | null; answered_at: number | null }[];
  const checked = pauseRows.filter((p) => p.decided_at != null && p.verdict !== null && p.verdict !== "cancelled");
  const checkTimes = checked.map((p) => (p.decided_at as number) - p.created_at);
  const slowestPause = [...checked].sort((x, y) => (y.decided_at as number) - y.created_at - ((x.decided_at as number) - x.created_at))[0];
  const slowChecks = checkTimes.filter((ms) => ms > 15 * 60_000).length;
  const pauseShown = db
    // Before explicit answers, a later post closed every question in the chat.
    // Keep the quote itself out of the dashboard, even for anonymous examples.
    .prepare(`SELECT task_id, thread_id, shown_at, answered_at,
              instr(char(10) || coalesce(explanation, ''), char(10) || 'User answered: ') AS quoted
              FROM pause_reviews WHERE shown_at IS NOT NULL AND shown_at < ? AND (shown_at >= ? OR answered_at IS NULL OR answered_at >= ?)`)
    .all(now, windowStart, windowStart) as { task_id: string | null; thread_id: string | null; shown_at: number; answered_at: number | null; quoted: number }[];
  const approvalShown = db
    .prepare(
      `SELECT a.task_id, q.thread_id, q.shown_at, q.answered_seq, a.status, a.decided_at FROM approval_questions q JOIN approvals a ON a.id = q.approval_id
       WHERE q.shown_at IS NOT NULL AND q.shown_at < ? AND (q.shown_at >= ? OR (q.answered_seq IS NULL AND a.status = 'pending'))`,
    )
    .all(now, windowStart) as { task_id: string | null; thread_id: string; shown_at: number; answered_seq: number | null; status: string; decided_at: number | null }[];
  const approvals = db
    .prepare("SELECT id, status, created_at, decided_at FROM approvals WHERE created_at >= ? AND created_at < ?")
    .all(windowStart, now) as { id: number; status: string; created_at: number; decided_at: number | null }[];
  const askedIds = new Set(
    (db.prepare("SELECT approval_id FROM approval_questions WHERE shown_at IS NOT NULL").all() as { approval_id: number }[]).map((r) => r.approval_id),
  );
  type Wait = { taskId: string | null; threadId: string | null; ms: number; open: boolean; answered: boolean; what: string };
  const waits: Wait[] = [
    ...pauseShown.map((q) => ({ taskId: q.task_id, threadId: q.thread_id, open: q.answered_at == null, answered: q.answered_at != null && q.quoted > 0, ms: (q.answered_at ?? now) - q.shown_at, what: "question" })),
    // An approval question is answered once your reply is recorded (answered_seq); the lead's
    // decision follows it. One withdrawn or decided without your reply was closed unanswered.
    ...approvalShown.map((q) => {
      const answered = q.answered_seq != null && q.decided_at != null;
      const open = q.answered_seq == null && q.status === "pending";
      return { taskId: q.task_id, threadId: q.thread_id, open, answered, ms: ((answered ? q.decided_at : open ? now : q.decided_at) ?? now) - q.shown_at, what: "approval question" };
    }),
  ];
  const answeredWaits = waits.filter((w) => w.answered && w.ms >= 0);
  const closedByPost = pauseShown.filter((q) => q.answered_at != null && !q.quoted).length;
  const closedUnanswered = waits.filter((w) => !w.answered && !w.open).length - closedByPost;
  const openWaits = waits.filter((w) => w.open);
  const waitExample = (w: Wait | undefined): DesignExample | null =>
    // A question with no job is named generically and links its chat: its words can be sensitive.
    w
      ? {
          label: w.taskId && tasksById.has(w.taskId) ? titleOf(w.taskId) : "A question in a lead's or the Chief's chat",
          detail: `${w.what} ${w.open ? "still open after" : "waited"} ${fmtDur(w.ms)}`,
          taskId: w.taskId && tasksById.has(w.taskId) ? w.taskId : null,
          threadId: w.taskId && tasksById.has(w.taskId) ? null : w.threadId,
        }
      : null;
  const longestWait = [...answeredWaits, ...openWaits].sort((a, b) => b.ms - a.ms)[0];
  const medianYouMs = median(answeredWaits.map((w) => w.ms));
  const returned = checked.filter((p) => p.verdict === "return").length;
  const settledByTeam = approvals.filter((a) => (a.status === "granted" || a.status === "denied") && !askedIds.has(a.id)).length;
  const withdrawn = approvals.filter((a) => a.status === "withdrawn").length;
  const pendingApprovals = approvals.filter((a) => a.status === "pending").length;
  const answerSummary = answeredWaits.length ? `${answeredWaits.length} recorded answers (median ${fmtDur(medianYouMs)})` : "no recorded answers";
  const decisionsTakeaway = checked.length || waits.length || approvals.length
    ? `@critic checked ${checked.length} pauses and sent ${returned} back. ${waits.length} questions reached you, with ${answerSummary}.`
    : `Nothing waited on you in the last ${windowLabel}.`;

  // ---------------- how a request becomes jobs and comes back (board.ts add, afterDone; brief)
  const createdRows = db
    .prepare("SELECT task_id, actor FROM task_activity WHERE kind = 'created' AND at >= ? AND at < ?")
    .all(windowStart, now) as { task_id: string; actor: string }[];
  const creatorOf = (actor: string): string => {
    const head = actor.split(":")[0]?.trim().toLowerCase() ?? "";
    if (head.startsWith("coordinator")) return "Goal leads";
    if (head === "chief") return "Chief";
    if (head.startsWith("@")) return "Member desks";
    if (head.startsWith("worker")) return "Other jobs";
    if (head.startsWith("automation")) return "Automations";
    if (head === "user") return "You";
    return "Board";
  };
  const createdBy = new Map<string, number>();
  for (const r of createdRows) {
    if (tasksById.get(r.task_id)?.kind !== "task") continue;
    const by = creatorOf(r.actor);
    createdBy.set(by, (createdBy.get(by) ?? 0) + 1);
  }
  const requesterOf = (req: string | null | undefined): string =>
    !req || req === "chief" ? "Chief" : req.startsWith("goal") ? "Goal leads" : req.startsWith("@") ? "Member desks" : "Other jobs";
  const resultsTo = new Map<string, number>();
  for (const t of finishedCur) resultsTo.set(requesterOf(t.requester), (resultsTo.get(requesterOf(t.requester)) ?? 0) + 1);
  const goalsOpened = (db.prepare("SELECT count(*) AS n FROM goals WHERE created_at >= ? AND created_at < ?").get(windowStart, now) as { n: number }).n;
  const writerAsks = db
    .prepare("SELECT actor, task_id FROM feed WHERE kind = 'ask' AND handle = 'writer' AND at >= ? AND at < ?")
    .all(windowStart, now) as { actor: string; task_id: string | null }[];
  const jobsToWriter = new Set<string>();
  let othersToWriter = 0;
  for (const r of writerAsks) {
    const m = /^worker of (.+)$/.exec(r.actor);
    if (m?.[1]) jobsToWriter.add(m[1]);
    else if (!/^@writer\b/.test(r.actor)) othersToWriter++;
  }
  // The board tells @writer when a job that sent it material passes review (afterDone); those
  // notices are not kept after delivery, so they are counted from the jobs that qualify.
  const reviewedPass = new Set(rCur.per.filter((x) => x.rounds > 0).map((x) => x.task.id));
  const writerNotices = [...jobsToWriter].filter((id) => reviewedPass.has(id)).length;
  const toYouFrom = (role: FlowRole) => cur.events.filter((e) => e.to === "user" && e.from === role).length;
  const fromYouTo = (role: FlowRole) => cur.events.filter((e) => e.from === "user" && e.to === role).length;
  const sortCounts = (m: Map<string, number>) => [...m.entries()].map(([who, count]) => ({ who, count })).sort((a, b) => b.count - a.count);
  const jobsCreated = [...createdBy.values()].reduce((n, c) => n + c, 0);
  const handoffs: Design["handoffs"] = {
    takeaway: jobsCreated
      ? `Your ${fromYouTo("chief") + fromYouTo("leads")} messages became ${goalsOpened} new goals and ${jobsCreated} jobs, ${pct(createdBy.get("Goal leads") ?? 0, jobsCreated)}% started by goal leads; ${finishedCur.length} finished and went back to whoever asked, and you got ${toYouFrom("chief") + toYouFrom("leads")} updates.`
      : `No jobs were created in the last ${windowLabel}.`,
    requests: { chief: fromYouTo("chief"), leads: fromYouTo("leads") },
    goalsOpened,
    jobsCreated: sortCounts(createdBy),
    finished: finishedCur.length,
    resultsTo: sortCounts(resultsTo),
    reviewed: rCur.per.length,
    writer: { jobsSent: jobsToWriter.size, noticesAfterReview: writerNotices, otherSenders: othersToWriter },
    updatesToYou: { chief: toYouFrom("chief"), leads: toYouFrom("leads") },
  };

  // ---------------- message routes
  const routeAgg = new Map<string, { from: FlowRole; to: FlowRole; total: number; forwarded: number; lastRelay: DesignEvent | null; last: DesignEvent | null }>();
  for (const ev of cur.events) {
    if (ev.from === ev.to && ev.from !== "workers") continue;
    const id = `${ev.from}->${ev.to}`;
    let r = routeAgg.get(id);
    if (!r) routeAgg.set(id, (r = { from: ev.from, to: ev.to, total: 0, forwarded: 0, lastRelay: null, last: null }));
    r.total++;
    // Prefer the newest example that links to a job, so the user can open it.
    const better = (old: DesignEvent | null) => !old || (Boolean(ev.taskId) === Boolean(old.taskId) ? ev.at > old.at : Boolean(ev.taskId));
    if (ev.isRelay) {
      r.forwarded++;
      if (better(r.lastRelay)) r.lastRelay = ev;
    }
    if (better(r.last)) r.last = ev;
  }
  for (const id of DESIGNED) {
    if (routeAgg.has(id)) continue;
    const [from, to] = id.split("->") as [FlowRole, FlowRole];
    routeAgg.set(id, { from, to, total: 0, forwarded: 0, lastRelay: null, last: null });
  }
  // A message with no job links to its sender: the goal's lead task, a desk or the Chief's thread.
  const goalTask = new Map(
    (db.prepare("SELECT id, plan_task_id FROM goals").all() as { id: number; plan_task_id: string | null }[]).map((g) => [g.id, g.plan_task_id]),
  );
  const deskThread = new Map(
    (db.prepare("SELECT handle, desk_thread_id FROM specialists WHERE desk_thread_id IS NOT NULL").all() as { handle: string; desk_thread_id: string }[]).map((d) => [`@${d.handle}`, d.desk_thread_id]),
  );
  const chiefThread = (db.prepare("SELECT value FROM strings WHERE key = 'chiefThreadId'").get() as { value: string } | undefined)?.value ?? null;
  const eventExample = (ev: DesignEvent | null, what: string): DesignExample | null => {
    if (!ev) return null;
    const goal = /^goal:(\d+)$/.exec(ev.fromEntity);
    const taskId = ev.taskId ?? (goal ? (goalTask.get(Number(goal[1])) ?? null) : null);
    // Automations have no sender chat. Link the actual recipient, even if that desk moved.
    const threadId = taskId ? null : ev.promptThreadId ?? deskThread.get(ev.fromEntity)
      ?? (ev.fromEntity === "chief" ? chiefThread : null) ?? deskThread.get(ev.toEntity) ?? null;
    const label = ev.taskTitle ? plain(ev.taskTitle, 70) : `${ev.actorLabel} → ${ev.targetLabel}`;
    return { label, detail: `${what} ${clock(ev.at)}`, taskId: taskId && tasksById.has(taskId) ? taskId : null, threadId };
  };
  const routes: DesignRoute[] = [...routeAgg.values()]
    .map((r) => {
      const designed = isDesignedRoute(r.from, r.to);
      const status: DesignStatus = !designed
        ? r.from === "user" ? "info" : r.total > 0 ? "bad" : "ok"
        : r.forwarded >= 5 && r.forwarded / Math.max(1, r.total) >= 0.2 ? "warn" : "ok";
      return {
        from: r.from,
        to: r.to,
        designed,
        total: r.total,
        forwarded: r.forwarded,
        status,
        example: status === "warn" ? eventExample(r.lastRelay, "only passed along") : status === "bad" ? eventExample(r.last, "sent") : null,
      };
    })
    .sort((a, b) => b.total - a.total);
  const totalMsgs = routes.reduce((n, r) => n + r.total, 0);
  const offDesign = routes.filter((r) => !r.designed && r.from !== "user").reduce((n, r) => n + r.total, 0);
  const topForward = [...routes].sort((a, b) => b.forwarded - a.forwarded)[0];
  const forwardPct = pct(cur.relayMessages, cur.agentMessages);
  const routesTakeaway = totalMsgs
    ? `${offDesign ? `${offDesign} messages left the designed routes` : "Every message used a designed route"}; ${forwardPct}% were only passed along${topForward && topForward.forwarded ? `, most from ${ROLE_WORD[topForward.from]} to ${ROLE_WORD[topForward.to]}` : ""}.`
    : `No team messages in the last ${windowLabel}.`;

  // ---------------- rule-by-rule checks
  const toUserOthers = cur.events.filter((e) => e.to === "user" && e.from !== "chief" && e.from !== "leads" && e.from !== "user");
  const prevToUserOthers = prev.events.filter((e) => e.to === "user" && e.from !== "chief" && e.from !== "leads" && e.from !== "user");
  const prevForwardPct = prev.agentMessages ? pct(prev.relayMessages, prev.agentMessages) : null;
  // Prefer the newest forwarded message on a job; otherwise the newest one, linked to its sender.
  const relays = cur.events.filter((e) => e.isRelay).sort((a, b) => b.at - a.at);
  const lastRelay = relays.find((e) => e.taskId) ?? relays[0] ?? null;
  const noticesPerJob = cur.finishedJobs ? Math.round((cur.autoChurnEvents / cur.finishedJobs) * 10) / 10 : null;
  const prevNoticesPerJob = prev.finishedJobs ? Math.round((prev.autoChurnEvents / prev.finishedJobs) * 10) / 10 : null;
  const noticeCount = new Map<string, number>();
  for (const e of cur.events) if (e.isAutoChurn && e.taskId) noticeCount.set(e.taskId, (noticeCount.get(e.taskId) ?? 0) + 1);
  const noisiest = [...noticeCount.entries()].sort((a, b) => b[1] - a[1])[0];
  // Repeated wake-ups: a watcher message to a job that repeats an earlier one for the same job
  // word for word (apart from the time), i.e. it woke the job for a state that had not changed.
  const repeats = (from: number, to: number) => {
    const rows = db
      .prepare("SELECT task_id, at, text FROM task_activity WHERE kind = 'watch' AND at >= ? AND at < ? ORDER BY task_id, at, id")
      .all(from, to) as { task_id: string; at: number; text: string }[];
    const seen = new Set<string>();
    const byTask = new Map<string, number>();
    let n = 0;
    for (const r of rows) {
      const key = `${r.task_id}|${r.text.replace(/\(expected by[^)]*\)/gi, "").replace(/\bby \d+ min\b/gi, "").replace(/\s+/g, " ").slice(0, 200)}`;
      if (seen.has(key)) {
        n++;
        byTask.set(r.task_id, (byTask.get(r.task_id) ?? 0) + 1);
      } else seen.add(key);
    }
    const worst = [...byTask.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
    return { total: rows.length, repeated: n, pct: rows.length ? pct(n, rows.length) : null, worst };
  };
  const wakeCur = repeats(windowStart, now);
  const wakePrev = repeats(prevWindowStart, windowStart);
  const queued = stages.find((s) => s.key === "queued");
  const queueWaits = curTimes.map((x) => x.times.queued);
  const prevQueueWaits = prevTimes.map((x) => x.times.queued);
  const medianQueue = median(queueWaits);
  const prevMedianQueue = median(prevQueueWaits);
  const turnsOf = (list: typeof curTimes) => {
    if (!list.length) return null;
    let n = 0;
    for (const { task } of list)
      for (const r of rowsByTask.get(task.id) ?? [])
        if (r.kind === "waiting" || r.kind === "done" || r.kind === "block" || (r.kind === "status" && SILENT_STOP_RE.test(r.text))) n++;
    return Math.round((n / list.length) * 10) / 10;
  };
  const turns = turnsOf(curTimes);
  const prevTurns = turnsOf(prevTimes);
  const mostTurns = curTimes
    .map(({ task }) => ({ task, n: (rowsByTask.get(task.id) ?? []).filter((r) => r.kind === "waiting" || r.kind === "done" || r.kind === "block").length }))
    .sort((a, b) => b.n - a.n)[0];
  const newestStop = [...harnessAgg.values()].map((a) => a.last).filter((r): r is ActRow => r !== null).sort((a, b) => b.at - a.at)[0];
  const lastStop = newestStop ? example(newestStop.task_id, `stopped without reporting ${clock(newestStop.at)}`) : null;
  const per10All = stopsPerTen(stopCount, stopRuns);
  const prevPer10 = stopsPerTen(prevStopCount, prevStopRuns);

  const oldestGoal = db
    .prepare("SELECT plan_task_id, title, created_at FROM goals WHERE status = 'open' AND plan_task_id IS NOT NULL ORDER BY created_at ASC LIMIT 1")
    .get() as { plan_task_id: string; title: string | null; created_at: number } | undefined;
  const checks: DesignCheck[] = [
    {
      id: "voice",
      rule: "Only the Chief and goal leads write to you",
      expected: "No messages to you from anyone else",
      actual: toUserOthers.length ? `${toUserOthers.length} from others` : "None from others",
      prevActual: `${prevToUserOthers.length} before`,
      trend: trendOf(toUserOthers.length, prevToUserOthers.length, true, 0),
      status: toUserOthers.length ? "bad" : "ok",
      example: eventExample(toUserOthers[0] ?? null, "wrote to you"),
    },
    {
      id: "forwarded",
      rule: "Messages go straight to whoever needs them",
      expected: "Close to none only passed along (amber from 5%, red from 15%*)",
      actual: `${forwardPct}% only passed along (${cur.relayMessages})`,
      prevActual: prevForwardPct === null ? null : `${prevForwardPct}% before`,
      trend: trendOf(forwardPct, prevForwardPct, true, 0.5),
      status: forwardPct >= 15 ? "bad" : forwardPct >= 5 ? "warn" : "ok",
      example: eventExample(lastRelay, "passed along"),
    },
    {
      id: "repeat-wakes",
      rule: "Watches wake a job only when something changes",
      expected: "No wake-up that repeats an unchanged state (amber over 5%, red over 20%*)",
      actual: wakeCur.total ? `${wakeCur.repeated} of ${wakeCur.total} watch wake-ups repeated an unchanged state (${wakeCur.pct}%)` : "No watch wake-ups",
      prevActual: wakePrev.pct === null ? null : `${wakePrev.pct}% before`,
      trend: trendOf(wakeCur.pct, wakePrev.pct, true, 1),
      status: wakeCur.pct === null || wakeCur.repeated === 0 ? "ok" : wakeCur.pct > 20 ? "bad" : wakeCur.pct > 5 ? "warn" : "ok",
      example: wakeCur.worst ? example(wakeCur.worst[0], `${wakeCur.worst[1]} repeated wake-ups`) : null,
    },
    {
      id: "notices",
      rule: "Automatic board lines per finished job",
      expected: "Measured, no target (watch, idle, status and time-estimate lines)",
      actual: noticesPerJob === null ? "No finished jobs" : `${noticesPerJob} per finished job`,
      prevActual: prevNoticesPerJob === null ? null : `${prevNoticesPerJob} before`,
      trend: trendOf(noticesPerJob, prevNoticesPerJob, true, 0.5),
      status: "info",
      example: noisiest ? example(noisiest[0], `${noisiest[1]} automatic lines`) : null,
    },
    {
      id: "start",
      rule: "A job starts as soon as it is free to",
      expected: "Starts when free (amber if the median wait passes 5 min, red 30 min*)",
      actual: `Median wait ${fmtDur(medianQueue)}`,
      prevActual: prevMedianQueue === null ? null : `${fmtDur(prevMedianQueue)} before`,
      trend: trendOf(medianQueue, prevMedianQueue, true, 60_000),
      status: medianQueue === null ? "info" : medianQueue > 30 * 60_000 ? "bad" : medianQueue > 5 * 60_000 ? "warn" : "ok",
      example: queued?.example ?? null,
    },
    {
      id: "first-pass",
      rule: "A review usually passes in one round",
      expected: "Usually 1 round (amber under 70%, red under 50%*)",
      actual: firstPassPct === null ? "No reviews" : `${firstPassPct}% pass in one round (${rCur.per.length} jobs)`,
      prevActual: rPrev.firstPassPct === null ? null : `${rPrev.firstPassPct}% before`,
      trend: trendOf(firstPassPct, rPrev.firstPassPct, false, 2),
      status: firstPassPct === null ? "info" : firstPassPct >= 70 ? "ok" : firstPassPct >= 50 ? "warn" : "bad",
      example: reviewExample(worstReview),
    },
    {
      id: "three-rounds",
      rule: "After two rejected reviews the owner decides",
      expected: "After 2 rejected reviews the job goes to its owner before any 3rd",
      actual: pastTwoRounds
        ? pastTwo.length
          ? `${pastTwo.length} of ${pastTwoRounds} went past 2 rounds without the owner deciding`
          : `${pastTwoRounds} went past 2 rounds, each after its owner decided`
        : pastTwoSteppedUp
          ? `None under the two-round rule (${pastTwoSteppedUp} earlier stepped up)`
          : "None past 2 rounds",
      prevActual: null,
      trend: null,
      status: pastTwo.length ? "bad" : "ok",
      example: pastTwo[0] ? example(pastTwo[0].task.id, `${pastTwo[0].rounds} review rounds, no handoff to the owner`) : null,
    },
    {
      id: "stops",
      rule: "A job always reports before it stops",
      expected: "No silent stops (a turn that ends with no result, question or watch)",
      actual: stopCount ? `${stopCount} silent stops, ${per10All ?? "—"} per 10 job runs` : "No silent stops",
      prevActual: prevPer10 === null ? null : `${prevPer10} per 10 before`,
      trend: trendOf(per10All, prevPer10, true, 0.1),
      status: stopStatus(stopCount, per10All),
      example: lastStop,
    },
    {
      id: "pause-check",
      rule: "@critic checks each pause before it can reach you",
      expected: "Every pause checked within 15 min",
      actual: checked.length
        ? `${checked.length} checked, ${returned} sent back, median ${fmtDur(median(checkTimes))}${slowChecks ? `, ${slowChecks} over 15 min` : ""}`
        : "No pauses",
      prevActual: null,
      trend: null,
      status: slowChecks ? "warn" : checked.length ? "ok" : "info",
      example: slowestPause && slowChecks
        ? {
            ...(slowestPause.task_id && tasksById.has(slowestPause.task_id) ? example(slowestPause.task_id, "") : { label: "A pause in a lead's or the Chief's chat", taskId: null, threadId: slowestPause.thread_id }),
            detail: `checked after ${fmtDur((slowestPause.decided_at as number) - slowestPause.created_at)}`,
          }
        : null,
    },
    {
      id: "you",
      rule: "Questions and approvals shown to you",
      expected: "Measured, no target",
      actual: `${waits.length} shown, ${answerSummary}, ${closedByPost} closed by a later message without a recorded answer, ${closedUnanswered} other closures, ${openWaits.length} open`,
      prevActual: null,
      trend: null,
      status: "info",
      example: waitExample(longestWait),
    },
    {
      id: "goals",
      rule: "At most two or three open goals",
      expected: "3 or fewer",
      actual: `${input.openGoals} open now`,
      prevActual: null,
      trend: null,
      status: input.openGoals > 3 ? "warn" : "ok",
      example: oldestGoal && input.openGoals > 3 ? { ...example(oldestGoal.plan_task_id, `open since ${clock(oldestGoal.created_at)}`), label: `Oldest: ${plain(tasksById.get(oldestGoal.plan_task_id)?.title ?? oldestGoal.title ?? "a goal", 60)}` } : null,
    },
    {
      id: "turns",
      rule: "Agent turns per finished job",
      expected: "Measured (no target)",
      actual: turns === null ? "No finished jobs" : `${turns} turns per job`,
      prevActual: prevTurns === null ? null : `${prevTurns} before`,
      trend: trendOf(turns, prevTurns, true, 0.3),
      status: "info",
      example: mostTurns && mostTurns.n > 0 ? example(mostTurns.task.id, `${mostTurns.n} turns`) : null,
    },
  ];

  // ---------------- one-minute summary
  const change = (c: DesignCheck) => ({ rule: c.rule, actual: c.actual, before: c.prevActual ? c.prevActual.replace(/ before$/, "") : null });
  const better = checks.filter((c) => c.trend === "better").map(change);
  const worse = checks.filter((c) => c.trend === "worse").map(change);
  const timeSink = curAll && lost
    ? `${STAGE_LABEL[lost.key]}: ${Math.round(lost.sharePct)}% of finished jobs' time${lost.medianMs !== null ? ` (median ${fmtDur(lost.medianMs)} for the ${lost.jobs} jobs it hit)` : ""}.`
    : `No jobs finished in the last ${windowLabel}.`;

  return {
    summary: { timeSink, better, worse },
    handoffs,
    checks,
    routes: { takeaway: routesTakeaway, items: routes },
    time: { takeaway: timeTakeaway, finishedJobs: finishedCur.length, medianJobMs: median(jobDurations), stages, members },
    reviews: {
      takeaway: reviewTakeaway,
      reviewedJobs: rCur.per.length,
      sentBack: rCur.sentBack,
      firstPassPct,
      prevFirstPassPct: rPrev.firstPassPct,
      rounds,
      members: reviewMemberRows,
      stepUps: [...stepUps.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      worst: reviewExample(worstReview),
    },
    stops: { takeaway: stopsTakeaway, runs: stopRuns, stops: stopCount, prevStops: prevStopCount, prevRuns: prevStopRuns, harnesses, tiers: tierRows },
    decisions: {
      takeaway: decisionsTakeaway,
      pauses: checked.length,
      pausesReturned: returned,
      medianCheckMs: median(checkTimes),
      questionsToYou: waits.length,
      answered: answeredWaits.length,
      closedUnanswered,
      closedByPost,
      open: openWaits.length,
      medianAnswerMs: medianYouMs,
      approvalsRequested: approvals.length,
      approvalsSettledByTeam: settledByTeam,
      approvalsWithdrawn: withdrawn,
      approvalsPending: pendingApprovals,
      longest: waitExample(longestWait),
    },
  };
}

function clock(at: number): string {
  return new Date(at).toLocaleString("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
