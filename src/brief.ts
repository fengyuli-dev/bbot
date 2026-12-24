// Internal context for the writer. No digest entry is itself a relay or an approval.
import type { Database } from "better-sqlite3";
import type { Team } from "./team";
import { clip, pt } from "./util";

export interface BriefItem {
  at: number;
  kind: "Done" | "Blocked" | "Needs you" | "Lead" | "Approval" | "@critic";
  text: string;
}

export const MAX_ITEMS = 13;

export function briefDigest(db: Database, team: Team, since: number | null, messages: BriefItem[], incomplete: boolean): string {
  const cutoff = since ?? 0;
  const items = messages.filter((m) => m.at > cutoff);
  // updated_at also changes on edits and notes. Use the actual transition and
  // the current state so a resumed job never appears to be blocked.
  const jobs = db.prepare(`
    SELECT t.id, t.status, t.user_outcome, t.attention, t.waiting_for, t.finished_at, a.at, a.kind, a.text
    FROM tasks t LEFT JOIN task_activity a ON a.id = (
      SELECT id FROM task_activity WHERE task_id = t.id AND kind IN ('status', 'block')
      ORDER BY at DESC, id DESC LIMIT 1
    )
    WHERE t.kind = 'task' AND t.status IN ('done', 'needs_you') AND t.updated_at > ?
  `).all(cutoff) as {
    id: string; status: string; user_outcome: string | null; attention: string | null; waiting_for: string | null;
    finished_at: number | null; at: number | null; kind: string | null; text: string | null;
  }[];
  for (const j of jobs) {
    const at = j.finished_at ?? j.at;
    if (!at || at <= cutoff || j.text?.includes("→ Waiting for follow-up")) continue;
    const blocked = j.kind === "block" || /→ (Needs you|Waiting on .+): Blocked$/.test(j.text ?? "");
    // A job held for a team member (its lead, the Chief or a desk) is not the user's to answer.
    const kind = j.status === "done" ? "Done" : blocked || j.waiting_for ? "Blocked" : "Needs you";
    const detail = kind === "Done" ? j.user_outcome : (j.waiting_for ? `waiting on ${j.waiting_for} · ` : "") + (j.attention ?? "");
    items.push({ at, kind, text: j.id + (detail ? " · " + detail : "") });
  }
  // Carry unresolved issues across replies, clearly separated from new events.
  for (const c of team.concerns()) {
    items.push({ at: c.createdAt, kind: "@critic", text: `open C-${c.id} on ${c.about} · ${c.text}` });
  }
  for (const a of team.approvals(true)) {
    const at = a.decidedAt ?? a.createdAt;
    if (at > cutoff || a.status === "pending")
      items.push({ at, kind: "Approval", text: `A-${a.id} ${a.status} · ${a.action}` });
  }
  // Keep at least the newest of each kind even on a busy board.
  items.sort((a, b) => b.at - a.at);
  const shown = new Set<BriefItem>();
  const kinds = new Set<string>();
  for (const item of items) {
    if (!kinds.has(item.kind)) shown.add(item);
    kinds.add(item.kind);
  }
  for (const item of items) {
    if (shown.size >= MAX_ITEMS) break;
    shown.add(item);
  }
  const heading = since === null ? "Recent status (no previous visible reply found)"
    : `Changed since your last visible reply (${pt(since)})`;
  const lines = [heading + (incomplete ? " · timeline incomplete, check threads" : "")
    + (shown.size < items.length ? ` · ${items.length - shown.size} more omitted` : "")];
  for (const item of items) {
    if (shown.has(item)) lines.push(`${pt(item.at)} · ${item.at <= cutoff ? "Earlier · " : ""}${item.kind} ${clip(item.text.replace(/\s+/g, " "), 155)}`);
  }
  if (!items.length) lines.push(incomplete ? "No board changes found." : "No changes found.");
  return lines.join("\n");
}
