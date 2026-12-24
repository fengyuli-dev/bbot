const RAW_TIME_ZONE: string = /* @site timeZone */ "";
const TIME_ZONE: string | undefined = RAW_TIME_ZONE || undefined;

// A nudge is internal traffic. Only a visible reply can move the user's deadline.
export const PROGRESS_MIGRATIONS = [
  `ALTER TABLE goals ADD COLUMN cadence_minutes INTEGER NOT NULL DEFAULT 120`,
  `ALTER TABLE goals ADD COLUMN progress_since INTEGER`,
  `ALTER TABLE goals ADD COLUMN last_update_at INTEGER`,
  `ALTER TABLE goals ADD COLUMN last_nudge_at INTEGER`,
];

const HOUR = 3_600_000;
const ptHour = new Intl.DateTimeFormat("en-US", {
  ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), hourCycle: "h23", hour: "numeric",
});

export function cadenceMinutes(value: string): number | null {
  const match = /^(\d+)(h|m)$/i.exec(value.trim());
  if (!match) return null;
  const minutes = Number(match[1]) * (match[2].toLowerCase() === "h" ? 60 : 1);
  return minutes >= 60 && minutes <= 240 ? minutes : null;
}

// A deadline in the sleep window moves to four elapsed hours or 9 AM PT,
// whichever comes first. Work from the later instant to handle DST changes.
export function progressDue(from: number, minutes: number): number {
  const due = from + minutes * 60_000;
  const hour = Number(ptHour.format(due));
  if (hour >= 9 && hour < 23) return due;
  const latest = from + 4 * HOUR;
  const endHour = Number(ptHour.format(latest));
  if (endHour < 9 || endHour >= 23) return latest;
  return Math.floor(latest / HOUR) * HOUR - (endHour - 9) * HOUR;
}

export interface ProgressRow {
  id: number;
  leadThreadId: string | null;
  since: number;
  cadenceMinutes: number;
  lastUpdateAt: number | null;
  lastNudgeAt: number | null;
  /**
   * A running job that does not wait on the user (pending approval, pause in review or open concern
   * for the user) and no user hold: only then is a progress update due.
   */
  active: number;
}

export function progressSchedule(row: ProgressRow) {
  const start = Math.max(row.since, row.lastUpdateAt ?? 0);
  return {
    ...row,
    nextDueAt: progressDue(start, row.cadenceMinutes),
    nextNudgeAt: progressDue(Math.max(start, row.lastNudgeAt ?? 0), row.cadenceMinutes),
  };
}

export const CAPACITY_MIGRATIONS = [
  `ALTER TABLE goals ADD COLUMN low_parallel_since INTEGER`,
  `ALTER TABLE goals ADD COLUMN zero_jobs_since INTEGER`,
  `ALTER TABLE goals ADD COLUMN last_parallel_nudge_at INTEGER`,
];

/** Appended after PAUSE_MIGRATIONS. Append-only. */
export const CAPACITY_CHANGE_MIGRATIONS = [
  `ALTER TABLE goals ADD COLUMN last_user_post_at INTEGER`,
];

export const ZERO_JOBS_MINUTES = 30;
export const ONE_JOB_MINUTES = 60;
export const CAPACITY_COOLDOWN_MINUTES = 120;

export interface CapacityRow {
  id: number;
  leadThreadId: string | null;
  running: number;
  waitingOnly: boolean;
  lowParallelSince: number | null;
  zeroJobsSince: number | null;
  lastNudgeAt: number | null;
  /** Latest job status change, approval or pause opened or closed, or user post in the lead thread. */
  lastChangeAt?: number | null;
}

export interface CapacityClock {
  lowParallelSince: number | null;
  zeroJobsSince: number | null;
}

export function nextCapacityClock(
  row: Pick<CapacityRow, "running" | "waitingOnly" | "lowParallelSince" | "zeroJobsSince">,
  now: number,
): CapacityClock {
  if (row.waitingOnly || row.running >= 2) return { lowParallelSince: null, zeroJobsSince: null };
  if (row.running === 1) return { lowParallelSince: row.lowParallelSince ?? now, zeroJobsSince: null };
  return { lowParallelSince: row.lowParallelSince ?? now, zeroJobsSince: row.zeroJobsSince ?? now };
}

// Capacity nudges are for agents, so all three timers use elapsed time around the clock.
// After a nudge, the goal is not nudged again until something changes: a job status, an approval
// or pause opening or closing, a user post in the lead thread, or the idle clock restarting
// (the goal was busy, waiting or on hold in between). The 2h cooldown stays as the minimum gap.
export function capacityDueAt(row: CapacityRow): number | null {
  if (row.waitingOnly || row.running >= 2 || row.lowParallelSince === null) return null;
  if (row.lastNudgeAt !== null && row.lowParallelSince <= row.lastNudgeAt &&
    (row.lastChangeAt ?? 0) <= row.lastNudgeAt) return null;
  const lowDue = row.lowParallelSince + ONE_JOB_MINUTES * 60_000;
  const thresholdDue = row.running === 0 && row.zeroJobsSince !== null
    ? Math.min(lowDue, row.zeroJobsSince + ZERO_JOBS_MINUTES * 60_000)
    : lowDue;
  if (row.lastNudgeAt === null) return thresholdDue;
  return Math.max(thresholdDue, row.lastNudgeAt + CAPACITY_COOLDOWN_MINUTES * 60_000);
}
