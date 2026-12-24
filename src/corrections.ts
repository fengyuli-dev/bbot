import type { z } from "zod";
import type { correctionSchema } from "./contract";
import type { QuietTimelineRow } from "./quiet-turns";

const RAW_TIME_ZONE: string = /* @site timeZone */ "";
const TIME_ZONE: string | undefined = RAW_TIME_ZONE || undefined;

export const CORRECTION_MIGRATIONS = [
  `CREATE TABLE reply_corrections (
    threadId TEXT NOT NULL, rowId TEXT NOT NULL, start INTEGER NOT NULL,
    original TEXT NOT NULL, replacement TEXT NOT NULL, reason TEXT NOT NULL,
    correctedAt INTEGER NOT NULL, PRIMARY KEY(threadId, rowId, start)
  )`,
];

export type Correction = z.infer<typeof correctionSchema>;

export function correctionOffset(text: string, original: string, replacement: string, reason: string) {
  if (!original.trim() || !replacement.trim() || original === replacement ||
      [original, replacement, reason].some(s => /[\r\n]/.test(s) || s !== s.trim() || s.length > 500))
    throw new Error("Quote a short, single-line change without leading or trailing spaces.");
  const start = text.indexOf(original);
  if (start < 0) throw new Error("The exact old text is missing from that answer.");
  if (text.lastIndexOf(original) !== start) throw new Error("That text occurs more than once. Quote a longer unique phrase.");
  // Markdown cannot strike through part of a code span or a link destination.
  // Point the caller to the safe fallback instead of claiming an invisible edit.
  const before = text.slice(0, start);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if ((before.match(/^ {0,3}(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2 ||
      (line.match(/`+/g)?.length ?? 0) % 2 || /\]\([^)]*$/.test(line))
    throw new Error("Quote the whole code span or link, or use the short correction block.");
  return start;
}

const clock = new Intl.DateTimeFormat("en-US", {
  hour: "numeric", minute: "2-digit", ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), timeZoneName: "short",
});

// Treat the quoted and replacement text as literals, including dollar signs,
// Markdown punctuation and table separators.
const literal = (text: string) => text.replace(/[\\`*_~|<>[\]&]/g, "\\$&");

/** Decorate a fresh BB snapshot only. Offsets always refer to the unmodified source. */
export function correctedRows<T extends QuietTimelineRow>(rows: T[], threadId: string, edits: Correction[]): T[] {
  if (!edits.length) return rows;
  const byRow = new Map<string, Correction[]>();
  for (const edit of edits) {
    if (edit.threadId !== threadId) continue;
    const list = byRow.get(edit.rowId) ?? [];
    list.push(edit);
    byRow.set(edit.rowId, list);
  }
  return rows.map(row => {
    const changes = byRow.get(row.id);
    if (!changes || row.kind !== "conversation" || row.role !== "assistant" || !row.text) return row;
    let text = row.text;
    for (const { start, original, replacement, reason, correctedAt } of changes.sort((a, b) => b.start - a.start)) {
      if (!text.startsWith(original, start)) continue;
      const note = reason ? " · " + literal(reason) : "";
      text = text.slice(0, start) + "~~" + literal(original) + "~~ → " + literal(replacement) +
        " *(corrected " + clock.format(correctedAt) + note + ")*" + text.slice(start + original.length);
    }
    // BB caches rendered messages by row id. Give the display copy a new
    // key on each change, preserving messageSeq for links and navigation.
    return text === row.text ? row : { ...row, id: row.id + ":corrected:" + changes.length, text };
  });
}
