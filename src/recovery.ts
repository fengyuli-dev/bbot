// Thread updatedAt reflects changes to the thread row. Tool calls and
// messages advance the event log independently during a long active turn.
export const SILENCE_MS = 60 * 60_000;
export function silentMinutes(
  f: {
    active: boolean;
    updatedAt: number;
    lastAlert?: number;
    eventAt?: number | null;
  },
  now: number,
): number | "read" | null {
  if (!f.active || !(now - f.updatedAt > SILENCE_MS) || (f.lastAlert !== undefined && now - f.lastAlert < SILENCE_MS))
    return null;
  if (f.eventAt === undefined) return "read";
  if (f.eventAt === null || !Number.isSafeInteger(f.eventAt) || f.eventAt <= 0 || now - f.eventAt <= SILENCE_MS) return null;
  return Math.round((now - f.eventAt) / 60_000);
}
