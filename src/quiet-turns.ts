/**
 * Classify rows of a "quiet" front thread's timeline: the Chief and each
 * goal lead. These threads take the team's traffic themselves; with the "Team
 * messages" setting on Hide (the default) the user sees only their own conversation
 * there. On Show, the page does not filter at all.
 *
 * Team-traffic turns start with a non-user message whose visible text is a
 * team-message label ("Team update for the Chief", "Team update for this goal").
 * Everything in that turn (the label message, work/tool summaries, and the
 * routine reply) is hidden from the user unless the thread explicitly marked the
 * turn for the user (via `bb bbot brief` or `bb bbot approval ask`), in which case
 * only the assistant reply row(s) are shown.
 *
 * User-initiated turns (and historical `[office brief]` turns from the retired
 * goal offices) are never hidden. A turn that holds both a user message and a team
 * message (BB can dispatch queued messages together) counts as the user's turn:
 * only the team label row itself is hidden.
 */

export interface QuietTimelineRow {
  id: string;
  kind: string;
  role?: string;
  text?: string;
  initiator?: string;
  senderThreadId?: string | null;
  turnId?: string | null;
  messageSeq?: number;
  createdAt?: number;
  completedAt?: number | null;
}

export type QuietTurnReadDecision = "mark-read" | "keep-unread" | "need-older";

export function rowTimestamp(row: QuietTimelineRow): number | null {
  const created = typeof row.createdAt === "number" && Number.isFinite(row.createdAt) ? row.createdAt : null;
  const completed = typeof row.completedAt === "number" && Number.isFinite(row.completedAt) ? row.completedAt : null;
  if (created === null) return completed;
  if (completed === null) return created;
  return Math.max(created, completed);
}

export interface LeadBriefAnchor {
  userRowId: string | null;
  turnId: string | null;
  isTeamTurn: boolean;
}

export interface QuietRowsResult {
  hiddenRowIds: string[];
  briefedUserRowIds: string[];
  briefedRowIds: string[];
}

export type QuietLabels = string | readonly string[];

const labelList = (labels: QuietLabels): string[] =>
  (typeof labels === "string" ? [labels] : [...labels]).map((l) => l.trim()).filter(Boolean);

export function isTeamUpdateUserRow(row: QuietTimelineRow, labels: QuietLabels): boolean {
  if (row.kind !== "conversation" || row.role !== "user") return false;
  if (row.initiator === "user" && !row.senderThreadId) return false;
  if (typeof row.text !== "string") return false;
  const trimmed = row.text.trim();
  return labelList(labels).some((target) => trimmed === target || trimmed.endsWith(`\n${target}`));
}

export function currentLeadTurnAnchor(rows: readonly QuietTimelineRow[], labels: QuietLabels): LeadBriefAnchor {
  let userIdx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r?.kind === "conversation" && r.role === "user") {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0) {
    const lastTurn = [...rows].reverse().find((r) => r.turnId)?.turnId ?? null;
    return { userRowId: null, turnId: lastTurn, isTeamTurn: false };
  }
  const userRow = rows[userIdx]!;
  let turnId = userRow.turnId ?? null;
  for (let i = rows.length - 1; i >= userIdx; i--) {
    const tid = rows[i]?.turnId;
    if (tid) {
      turnId = tid;
      break;
    }
  }
  return {
    userRowId: userRow.id,
    turnId,
    isTeamTurn: isTeamUpdateUserRow(userRow, labels),
  };
}

export function classifyLeadTimeline(
  rows: readonly QuietTimelineRow[],
  briefedUserRowIds: ReadonlySet<string>,
  briefedTurnIds: ReadonlySet<string>,
  labels: QuietLabels,
): QuietRowsResult {
  const hiddenRowIds: string[] = [];
  const matchedBriefedUserRowIds: string[] = [];
  const briefedRowIds: string[] = [];

  // Turns that also hold a message the user wrote stay visible.
  const userTurnIds = new Set<string>();
  for (const row of rows) {
    if (row.kind === "conversation" && row.role === "user" && row.turnId && !isTeamUpdateUserRow(row, labels))
      userTurnIds.add(row.turnId);
  }

  let inTeamTurn = false;
  let turnBriefed = false;
  let currentUserRowId: string | null = null;
  let recordedUserRow = false;

  for (const row of rows) {
    if (row.kind === "conversation" && row.role === "user") {
      if (isTeamUpdateUserRow(row, labels)) {
        hiddenRowIds.push(row.id);
        if (row.turnId && userTurnIds.has(row.turnId)) continue;
        inTeamTurn = true;
        currentUserRowId = row.id;
        turnBriefed = briefedUserRowIds.has(row.id) || (row.turnId != null && briefedTurnIds.has(row.turnId));
        recordedUserRow = false;
        if (turnBriefed) {
          matchedBriefedUserRowIds.push(row.id);
          recordedUserRow = true;
        }
      } else {
        inTeamTurn = false;
        turnBriefed = false;
        currentUserRowId = null;
        recordedUserRow = false;
      }
      continue;
    }

    if (!inTeamTurn) continue;
    if (row.turnId && userTurnIds.has(row.turnId)) {
      inTeamTurn = false;
      continue;
    }

    if (!turnBriefed && row.turnId != null && briefedTurnIds.has(row.turnId)) {
      turnBriefed = true;
      if (currentUserRowId && !recordedUserRow) {
        matchedBriefedUserRowIds.push(currentUserRowId);
        recordedUserRow = true;
      }
    }

    if (row.kind === "conversation" && row.role === "assistant") {
      if (turnBriefed) {
        briefedRowIds.push(row.id);
      } else {
        hiddenRowIds.push(row.id);
      }
    } else {
      hiddenRowIds.push(row.id);
    }
  }

  return {
    hiddenRowIds,
    briefedUserRowIds: matchedBriefedUserRowIds,
    briefedRowIds,
  };
}

/**
 * Filter a quiet thread's timeline rows before BB's virtualizer renders them,
 * removing unbriefed team-traffic turns while preserving all user-initiated
 * turns, historical office briefs, and assistant replies of briefed turns.
 */
export function filterLeadTimelineRows<T extends QuietTimelineRow>(
  rows: readonly T[],
  briefedUserRowIds: ReadonlySet<string>,
  briefedTurnIds: ReadonlySet<string>,
  labels: QuietLabels,
): T[] {
  const { hiddenRowIds } = classifyLeadTimeline(rows, briefedUserRowIds, briefedTurnIds, labels);
  if (hiddenRowIds.length === 0) return [...rows];
  const hidden = new Set(hiddenRowIds);
  return rows.filter((row) => !hidden.has(row.id));
}

export function quietTurnReadDecision(input: {
  rows: readonly QuietTimelineRow[];
  briefedUserRowIds: ReadonlySet<string>;
  briefedTurnIds: ReadonlySet<string>;
  labels: QuietLabels;
  lastReadAt: number | null;
  hasOlderPages: boolean;
}): QuietTurnReadDecision {
  const { rows, briefedUserRowIds, briefedTurnIds, labels, lastReadAt, hasOlderPages } = input;
  if (lastReadAt === null || rows.length === 0) return "keep-unread";

  let firstUserIdx = -1;
  let lastUserIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r?.kind === "conversation" && r.role === "user") {
      if (firstUserIdx < 0) firstUserIdx = i;
      lastUserIdx = i;
    }
  }
  if (lastUserIdx < 0) return hasOlderPages ? "need-older" : "keep-unread";

  const lastUser = rows[lastUserIdx]!;
  if (!isTeamUpdateUserRow(lastUser, labels)) return "keep-unread";

  let lastTurnId = lastUser.turnId ?? null;
  for (let i = rows.length - 1; i >= lastUserIdx; i--) {
    const tid = rows[i]?.turnId;
    if (tid) {
      lastTurnId = tid;
      break;
    }
  }
  if (briefedUserRowIds.has(lastUser.id) || (lastTurnId !== null && briefedTurnIds.has(lastTurnId))) {
    return "keep-unread";
  }

  const { hiddenRowIds } = classifyLeadTimeline(rows, briefedUserRowIds, briefedTurnIds, labels);
  const hidden = new Set(hiddenRowIds);

  for (let i = lastUserIdx; i < rows.length; i++) {
    if (!hidden.has(rows[i]!.id)) return "keep-unread";
  }
  if (lastTurnId !== null) {
    for (const row of rows) {
      if (row.turnId === lastTurnId && !hidden.has(row.id)) return "keep-unread";
    }
  }

  const scanStart = hasOlderPages ? firstUserIdx : 0;
  for (let i = scanStart; i < rows.length; i++) {
    const row = rows[i]!;
    if (hidden.has(row.id)) continue;
    const ts = rowTimestamp(row);
    if (ts === null || ts > lastReadAt) return "keep-unread";
  }

  if (!hasOlderPages) return "mark-read";

  for (let i = 0; i < firstUserIdx; i++) {
    const ts = rowTimestamp(rows[i]!);
    if (ts === null || ts > lastReadAt) return "need-older";
  }

  const firstUser = rows[firstUserIdx]!;
  const firstUserTs = rowTimestamp(firstUser);
  const firstTurn = firstUser.turnId ?? null;
  const firstTurnCrossesRead =
    firstTurn !== null &&
    isTeamUpdateUserRow(firstUser, labels) &&
    rows.some((r) => r.turnId === firstTurn && (rowTimestamp(r) ?? Infinity) > lastReadAt);
  if (firstUserTs !== null && firstUserTs <= lastReadAt && !firstTurnCrossesRead) return "mark-read";

  return "need-older";
}

/** Conversation rows (user or assistant messages) a reader would see. */
export function visibleConversationCount(rows: readonly QuietTimelineRow[]): number {
  return rows.filter((r) => r.kind === "conversation").length;
}

/**
 * Below this many visible messages, a page of a quiet thread pulls in older pages,
 * so a run of team-traffic turns never leaves the user an empty thread.
 */
export const MIN_VISIBLE_MESSAGES = 8;
/** At most this many older pages are pulled in per request. */
export const MAX_FILL_PAGES = 10;

export interface TimelineCursor {
  anchorId: string;
  anchorSeq: number;
}

export interface TimelinePageLike<T extends QuietTimelineRow> {
  rows: T[];
  timelinePage?: { olderCursor?: TimelineCursor | null; [k: string]: unknown } | null;
  [k: string]: unknown;
}

/**
 * Filter one timeline response and, while it shows too few messages and older
 * history exists, prepend older pages (filtered the same way). The returned
 * response's older cursor points past the oldest page read, so BB's "load older"
 * continues from there.
 */
export async function fillFilteredTimeline<T extends QuietTimelineRow, R extends TimelinePageLike<T>>(
  first: R,
  fetchOlder: (cursor: TimelineCursor) => Promise<TimelinePageLike<T> | null>,
  briefedUserRowIds: ReadonlySet<string>,
  briefedTurnIds: ReadonlySet<string>,
  labels: QuietLabels,
): Promise<R> {
  let rows: T[] = [...first.rows];
  let page = first.timelinePage ?? null;
  let filtered = filterLeadTimelineRows(rows, briefedUserRowIds, briefedTurnIds, labels);
  for (let i = 0; i < MAX_FILL_PAGES && visibleConversationCount(filtered) < MIN_VISIBLE_MESSAGES; i++) {
    const cursor = page?.olderCursor ?? null;
    if (!cursor) break;
    const older = await fetchOlder(cursor).catch(() => null);
    if (!older || !Array.isArray(older.rows)) break;
    const seen = new Set(rows.map((r) => r.id));
    rows = [...older.rows.filter((r) => !seen.has(r.id)), ...rows];
    page = { ...(page ?? {}), olderCursor: older.timelinePage?.olderCursor ?? null };
    if ("olderRowsSourceSeqEnd" in (older.timelinePage ?? {})) page.olderRowsSourceSeqEnd = older.timelinePage?.olderRowsSourceSeqEnd;
    filtered = filterLeadTimelineRows(rows, briefedUserRowIds, briefedTurnIds, labels);
    if (older.rows.length === 0 && !older.timelinePage?.olderCursor) break;
  }
  return { ...first, rows: filtered, ...(page ? { timelinePage: page } : {}) };
}

/**
 * BB also pushes a thread's latest rows over its realtime socket, straight into
 * its cache. For a quiet thread, replace the pushed timeline with null: BB then
 * refetches the timeline over HTTP, which the content script filters. Returns
 * null when the message needs no change.
 */
export function quietRealtimeMessage(raw: string, quietThreadIds: ReadonlySet<string>): string | null {
  if (!raw.includes("\"thread-timeline\"")) return null;
  let msg: { type?: unknown; target?: { threadId?: unknown }; timeline?: unknown };
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!msg || msg.type !== "thread-timeline" || msg.timeline == null) return null;
  const threadId = msg.target?.threadId;
  if (typeof threadId !== "string" || !quietThreadIds.has(threadId)) return null;
  return JSON.stringify({ ...msg, timeline: null });
}

/**
 * The newest event number BB's realtime socket announced for each quiet thread in
 * one message: thread `changed` notices (`metadata.timelineSequence`) and timeline
 * pushes (`timeline.maxSeq`). BB shows "Loading latest messages…" until its cached
 * timeline reaches the newest announced number, so the content script uses this to
 * notice a refetch that came back older (see `mountQuietLeadTurns`).
 */
export function announcedTimelineSeqs(raw: string, quietThreadIds: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw.includes("timelineSequence") && !raw.includes("\"thread-timeline\"")) return out;
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return out;
  }
  const note = (threadId: unknown, seq: unknown) => {
    if (typeof threadId !== "string" || !quietThreadIds.has(threadId)) return;
    if (typeof seq !== "number" || !Number.isFinite(seq)) return;
    out.set(threadId, Math.max(out.get(threadId) ?? 0, seq));
  };
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const obj = value as Record<string, any>;
    if (obj.type === "changed" && obj.entity === "thread") note(obj.id, obj.metadata?.timelineSequence);
    else if (obj.type === "thread-timeline") note(obj.target?.threadId, obj.timeline?.maxSeq);
    else for (const v of Object.values(obj)) if (v && typeof v === "object") visit(v, depth + 1);
  };
  visit(msg, 0);
  return out;
}

/** Catch-up progress for one quiet thread: the announced event being chased and refetches spent on it. */
export interface CatchUpState {
  target: number;
  attempts: number;
}

export interface StaleTimelinePlan {
  /** Event number to hand BB with this response (null: leave the response's own). */
  reportSeq: number | null;
  /** Ask BB for another refetch after this many delay steps (null: none). */
  retryAttempt: number | null;
  /** Catch-up state to keep for the thread (null: caught up). */
  state: CatchUpState | null;
}

/**
 * What to do with a filtered timeline response for a quiet thread, given the newest
 * event number BB was told about (`announced`), the response's own number, the
 * highest number this script already handed BB, and the catch-up state so far.
 *
 * A response older than the announced event is handed over as current to it, since
 * BB rechecks "still catching up" only when the rows change (an event that only
 * adds hidden team rows would otherwise leave the loader up for good), and another
 * refetch is requested to bring in any visible rows the response missed. Each newer
 * announcement gets a fresh budget of `maxAttempts` refetches. Once the budget is
 * spent the response keeps its own number, so BB shows its loader rather than a
 * timeline passed off as current. A response older than one already handed over is
 * never passed off as current (BB keeps its newer copy anyway).
 */
export function staleTimelinePlan(input: {
  announced: number | undefined;
  returnedSeq: number | null;
  handedSeq: number | undefined;
  state: CatchUpState | undefined;
  maxAttempts: number;
}): StaleTimelinePlan {
  const { announced, returnedSeq, handedSeq, state, maxAttempts } = input;
  if (announced === undefined || returnedSeq === null || returnedSeq >= announced)
    return { reportSeq: null, retryAttempt: null, state: null };
  const base = state && state.target >= announced ? state : { target: announced, attempts: 0 };
  const attempts = base.attempts + 1;
  const next = { target: announced, attempts };
  if (attempts > maxAttempts) return { reportSeq: null, retryAttempt: null, state: next };
  const reportSeq = returnedSeq >= (handedSeq ?? 0) ? announced : null;
  return { reportSeq, retryAttempt: attempts, state: next };
}

/**
 * How the page treats a timeline request (the "Team messages" setting decides
 * `enabled`):
 * - "filter": a quiet thread on Hide; ask for a full snapshot and drop unbriefed team turns;
 * - "snapshot": a Chief or lead thread on Show (or one filtered earlier on this page);
 *   ask for a full snapshot, unfiltered, so a cache filtered before is replaced whole;
 * - "pass": every other thread; leave the request alone.
 */
export function timelineRequestMode(
  config: { enabled: boolean; leadThreadIds: ReadonlySet<string> },
  frontThreads: ReadonlySet<string>,
  threadId: string,
): "filter" | "snapshot" | "pass" {
  if (config.enabled && config.leadThreadIds.has(threadId)) return "filter";
  if (config.leadThreadIds.has(threadId) || frontThreads.has(threadId)) return "snapshot";
  return "pass";
}

export function isThreadUnread(thread: { lastReadAt: number | null; latestAttentionAt: number }): boolean {
  return thread.lastReadAt === null || thread.lastReadAt < thread.latestAttentionAt;
}

export function isAgentTeamSectionThread(ctx: {
  threadId: string;
  sectionId?: string | null;
  parentThreadId?: string | null;
  ancestorThreadIds?: readonly string[];
  ancestorSectionIds?: readonly (string | null | undefined)[];
  chiefThreadId: string | null;
  relayThreadId: string | null;
  teamSectionId: string | null;
  deskThreadIds: ReadonlySet<string>;
  isGoalLead: boolean;
  taskRole: "worker" | "reviewer" | "coordinator" | null;
}): boolean {
  if (ctx.threadId === ctx.chiefThreadId || ctx.threadId === ctx.relayThreadId || ctx.isGoalLead || ctx.taskRole === "coordinator") {
    return false;
  }
  if (ctx.deskThreadIds.has(ctx.threadId)) return true;
  if (ctx.teamSectionId !== null && ctx.sectionId === ctx.teamSectionId) return true;
  if (ctx.parentThreadId != null && ctx.deskThreadIds.has(ctx.parentThreadId)) return true;
  if (ctx.ancestorThreadIds?.some((id) => ctx.deskThreadIds.has(id))) return true;
  if (ctx.teamSectionId !== null && ctx.ancestorSectionIds?.some((id) => id === ctx.teamSectionId)) return true;
  return false;
}
