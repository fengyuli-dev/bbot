// Plain-language helpers for text the user reads on the board. Pure, so tests can import them.

const HYPHEN = "[-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]";
const GPU_HOUR_UNIT = `GPU(?:${HYPHEN}|[\\s_])*(?:hours?|hrs?)(?:_\\w*)?\\b`;
const GPU_HOURS = new RegExp(GPU_HOUR_UNIT, "i");
const GPU_HOUR_AMOUNT = new RegExp(
  `[,;]?\\s*(?:and\\s+)?(?:(?:spend|spending|spent|use|using|uses|used|costs?|about|~)\\s+)*(?:up to\\s+)?[~≈]?[\\d.,]+\\s*(?:test\\s+)?${GPU_HOUR_UNIT}(?:\\s+(?:on|for)\\s+[^,.;)]*)?`,
  "gi",
);
const INTERNAL_ID = new RegExp(`\\b(?:[ABCGNOPRTW]${HYPHEN}\\d+|thr_[a-z0-9_]+)\\b`, "i");
const TEAM_DETAILS = "Details recorded for the team";

function foldForDisplay(text: string): string {
  return text.normalize("NFKC").replace(/[\u00AD\u180E\u200B-\u200D\u2060\uFEFF]/g, "");
}

/** Text for the user without internal numbers such as approval, concern, thread or goal ids (A-n, C-n, O-n, thr_...). */
export function withoutIds(text: string): string {
  return text
    // Older task descriptions and results can contain a redundant zone after a local time.
    .replace(/(\b\d{1,2}(?::\d{2})?\s*[ap]m|\b\d{1,2}:\d{2})\s+(?:P[SD]?T|Pacific(?: time)?|California time)\b/gi, "$1")
    .replace(new RegExp(`\\b([ABCGNOPRTW])${HYPHEN}(\\d+)\\b`, "gi"), (_, prefix, n) => `${prefix === "o" ? prefix : prefix.toUpperCase()}-${n}`)
    .replace(/\b[Oo]-\d+['’]s\b/g, "the goal's")
    .replace(/\bo-\d+\b/g, "the goal")
    .replace(/\b[ABCGNPRTW]-\d+['’]s\b/g, "its")
    .replace(/\s*\((?:[ABCGNOPRTW]-\d+(?:,\s*)?)+\)/g, "")
    .replace(/\b[ABCGNOPRTW]-\d+\b:?\s*/g, "")
    .replace(/\bthr_[a-z0-9_]+\b/gi, "the thread")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:)])/g, "$1")
    .trim();
}

/** Replace goal ids (O-n, o-n) with the goal's readable name when known, then strip any other internal ids. */
export function plainWithGoals(
  text: string,
  goals?: readonly { id: number; title?: string | null; leadTitle?: string | null; text?: string }[],
): string {
  let out = text;
  if (goals?.length) {
    const labelOf = (id: number) => {
      const g = goals.find((o) => o.id === id);
      return g ? (g.title ?? g.leadTitle ?? g.text ?? null) : null;
    };
    out = out
      .replace(/\b[Oo]-(\d+)(['’]s)\b/g, (m, num, poss) => {
        const label = labelOf(Number(num));
        return label ? `${label}${poss}` : m;
      })
      .replace(/\b[Oo]-(\d+)\b/g, (m, num) => labelOf(Number(num)) ?? m);
  }
  return withoutIds(out);
}

/** Turn a list of dependency task ids into readable titles (never raw ids). */
export function dependencySummary(
  ids: readonly string[],
  allTasks?: readonly { id: string; title: string }[],
  prefix = "Waiting on",
): string {
  if (!ids.length) return "";
  if (allTasks?.length) {
    const names = ids
      .map((id) => withoutIds(allTasks.find((t) => t.id === id)?.title ?? ""))
      .filter((t): t is string => Boolean(t));
    if (names.length === ids.length) {
      if (names.length <= 2) return `${prefix} ${names.join(" and ")}`;
      return `${prefix} ${names[0]} and ${names.length - 1} more`;
    }
  }
  return `${prefix} ${ids.length} earlier ${ids.length === 1 ? "task" : "tasks"}`;
}

/** Readable role label for a thread Info section or activity actor. */
export function roleLabel(role: string, goals?: readonly { id: number; title?: string | null; leadTitle?: string | null }[]): string {
  const head = role.split(":")[0]?.trim() ?? role.trim();
  const goalMatch = head.match(/^coordinator of o-(\d+)$/i) ?? head.match(/^O-(\d+)$/);
  if (goalMatch) {
    const g = goals?.find((o) => o.id === Number(goalMatch[1]));
    return g ? `${g.title ?? g.leadTitle ?? "Goal"} lead` : "Goal lead";
  }
  if (/^coordinator$/i.test(head) || /^lead$/i.test(head)) return "Goal lead";
  if (/^chief$/i.test(head)) return "Chief";
  if (/^worker$/i.test(head) || /^worker of /i.test(head)) return "Task agent";
  if (/^reviewer$/i.test(head) || /^reviewer of /i.test(head)) return "Reviewer";
  if (head.startsWith("@")) return head;
  return plainWithGoals(head, goals);
}

/** Text without GPU-hour accounting, keeping wall-clock time for display. */
export function withoutGpuHours(text: string): string {
  const plain = text.replace(GPU_HOUR_AMOUNT, "").replace(/\s{2,}/g, " ").trim();
  // Hide accounting that could not be removed cleanly, or would leave only punctuation.
  if (GPU_HOURS.test(foldForDisplay(plain)) ||
      (!/[\p{L}\p{N}]/u.test(plain) && GPU_HOURS.test(foldForDisplay(text)))) return TEAM_DETAILS;
  return plain;
}

/** One Activity entry as the user may read it: no internal numbers, approval notes or GPU-hour accounting. */
export function feedText(kind: string, text: string): string {
  if (kind === "approval") {
    const state = /^A-\d+\s+(requested|withdrawn|revoked|granted|denied)\b/i.exec(text)?.[1]?.toLowerCase();
    if (state === "requested") return "Approval request prepared";
    if (state) return `Approval ${state}`;
  }
  const plain = withoutGpuHours(withoutIds(text));
  if (kind === "rule") return plain === TEAM_DETAILS ? "Recorded a rule from the user" : `Recorded a rule from the user: ${plain}`;
  // Concerns and goals lose their leading number; name what they are instead.
  if (kind === "concern") return `Concern ${plain}`;
  if (kind === "goal") return `Goal${/^[a-z]/.test(plain) ? " " : ": "}${plain}`;
  return plain;
}

/** Keep the registered wording intact when it is suitable for the board; null sends the caller to its fallback. */
export function approvalQuestionText(text: string): string | null {
  const folded = foldForDisplay(text);
  return text.trim() && !INTERNAL_ID.test(folded) && !GPU_HOURS.test(folded) ? text : null;
}

/** Resolve named job references in team notes, without rewriting ordinary words or URLs. */
export function taskReferences(tasks: readonly { id: string; title: string }[]) {
  const names = new Map(tasks.map(t => [t.id, t.title === t.id ? t.title.replace(/-/g, " ") : t.title]));
  return (text: string) => text.replace(/(?<![\w/.-])[a-z0-9]+(?:[.-][a-z0-9]+)+(?![\w/-])/g,
    key => names.get(key) ?? key);
}

/** Say how many tasks the button reveals and how many remain hidden before the click. */
export const EARLIER_PAGE = 12;

export function earlierTasksLabel(hidden: number): string {
  return hidden > EARLIER_PAGE ? `Show ${EARLIER_PAGE} of ${hidden} earlier` : `Show ${hidden} earlier`;
}

/** Tooltip explaining what clicking the earlier-tasks button reveals. */
export function earlierTasksTooltip(hidden: number, pageStep?: number): string {
  if (pageStep && pageStep < hidden) return `Show ${pageStep} of ${hidden} earlier tasks`;
  return `Show ${hidden} earlier`;
}

const WAIT_FILLER = new Set(["poll", "polling", "watch", "watcher", "wait", "waiting", "check", "checker", "return", "back", "loop", "monitor", "status"]);

/**
 * What a job waits on, in a few plain words: the watch label without the watcher's raw state
 * ("rack9-return-poll · rack9=ABSENT | …" -> "rack9"). A slug label loses trailing filler words
 * (poll, watch, return…) and its hyphens; other labels (an MR, a Slurm job) stay as written.
 */
export function plainWait(waitingOn: string | null | undefined): string | null {
  if (!waitingOn) return null;
  const cleaned = withoutGpuHours(withoutIds(waitingOn));
  const more = Number(cleaned.match(/\(\+(\d+)\)\s*$/)?.[1] ?? 0);
  let head = (cleaned.split(/\s+·\s+|\s*\|\s*/)[0] ?? "").replace(/\s*\(\+\d+\)\s*$/, "").trim();
  if (/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+$/.test(head)) {
    const words = head.split(/[-_]/);
    while (words.length > 1 && WAIT_FILLER.has(words[words.length - 1].toLowerCase())) words.pop();
    head = words.join(" ");
  }
  if (head.length > 48) head = `${head.slice(0, 47).trimEnd()}…`;
  if (!head) return null;
  return more ? `${head} and ${more} more` : head;
}

/** Show role names for team processes and handles for specialists, independent of the assignee. */
export function actorLabel(actor: string, handle: string | null = null): string {
  const head = actor.includes(":") ? (actor.split(":")[0] ?? actor) : actor;
  if (head === "worker") return handle ? `@${handle}` : "Agent";
  if (head === "system" || head === "dispatcher") return "bbot";
  if (head === "user") return "You";
  return roleLabel(head);
}

export interface FoldableEntry {
  at: number;
  actor: string;
  kind: string;
  text: string;
  taskId?: string | null;
}

function isWatcherPollNoise(item: FoldableEntry): boolean {
  if (item.actor.startsWith("watcher")) return true;
  if (item.actor === "system" && /\b(?:Agent idle,\s*waiting on|waiting on\b)/i.test(item.text)) return true;
  return false;
}

/**
 * Collapse consecutive noisy transitions on the same task within `windowMs` (e.g.
 * Running -> Review + Approved + Review -> Done, or repeated system/watcher poll cycles)
 * into a single row keeping the newest headline and a repeat count when folded.
 */
export function foldActivity<T extends FoldableEntry>(items: readonly T[], windowMs = 2 * 60_000): (T & { repeatCount: number })[] {
  const out: (T & { repeatCount: number })[] = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    const sameTask = Boolean(prev && ((item.taskId && prev.taskId === item.taskId) || (!item.taskId && !prev.taskId)));
    const bothPoll = Boolean(prev && sameTask && isWatcherPollNoise(prev) && isWatcherPollNoise(item));
    const closeInTime = prev ? Math.abs(prev.at - item.at) <= windowMs : false;
    const transitionPair =
      sameTask &&
      closeInTime &&
      ["status", "review", "done", "result"].includes(prev.kind) &&
      ["status", "review", "done", "result"].includes(item.kind);
    const sameRepeat = sameTask && prev.kind === item.kind && prev.text === item.text;
    if (prev && (transitionPair || sameRepeat || bothPoll)) {
      prev.repeatCount += 1;
      continue;
    }
    out.push({ ...item, repeatCount: 1 });
  }
  return out;
}

const RAW_TIME_ZONE: string = /* @site timeZone */ "";
const TIME_ZONE: string | undefined = RAW_TIME_ZONE || undefined;

const SHORT_DAY = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), weekday: "short" });
const SHORT_DATE = new Intl.DateTimeFormat("en-US", { ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}), month: "short", day: "numeric" });

/** Short date for "since Fri" or "since Dec 12". */
export function shortDayPT(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const n = new Date(now);
  if (SHORT_DATE.format(d) === SHORT_DATE.format(n)) return "today";
  return Math.abs(now - ms) < 6 * 24 * 3600_000 ? SHORT_DAY.format(d) : SHORT_DATE.format(d);
}

/** Shorten a task title for compact inline dependency tags ("after Design audit"). */
export function shortTaskName(title: string, maxChars = 28): string {
  const clean = withoutIds(title).trim();
  if (clean.length <= maxChars) return clean;
  const words = clean.split(/\s+/);
  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > maxChars - 1 && out) break;
    out = next;
  }
  return out.length < clean.length ? `${out}…` : out;
}

/** Only task events belong in history. Agent instructions, reports, model choices
 * and routing notes remain in the thread. Never pass an unknown log line through. */
export function activityLabel(kind: string, text: string): string | null {
  switch (kind) {
    case "created": return "Created";
    case "rename": return "Renamed";
    case "queued": return "Queued";
    case "block": return "Blocked";
    case "result":
    case "done": return "Submitted a result";
    case "edit": {
      const names: Record<string, string> = {
        title: "title", brief: "instructions", userIntro: "description", userOutcome: "result",
        goalId: "goal", parentId: "parent task", dependsOn: "required tasks", assignee: "owner",
        reviewMode: "review settings", labels: "labels", harness: "model", harnessReason: "reason for pinning", model: "model",
        providerId: "provider", level: "model tier",
      };
      const fields = text.replace(/^Edited /, "").split(/,\s*/).flatMap(k => Object.hasOwn(names, k) ? [names[k]] : []);
      return "Updated " + (fields.length && fields.length <= 2 ? [...new Set(fields)].join(" and ") : "task");
    }
    case "review":
      if (/^(?:Review after Done )?approved\b/i.test(text)) return "Approved";
      if (/^Changes requested/i.test(text)) return "Requested fixes";
      if (/found problems/i.test(text)) return "Found problems";
      if (/^Could not start/i.test(text)) return "Couldn’t start the review";
      if (/stopped without/i.test(text)) return "Review stopped";
      if (/^The review after Done failed/i.test(text)) return "Review failed";
      return null;
    case "status": {
      const match = /^(.+?)\s*→\s*([^:]+)(?::\s*(.*))?$/s.exec(text);
      if (!match) return null;
      const [, from, to, note = ""] = match;
      switch (to) {
        case "Done": return "Finished";
        case "Review": return "Sent for review";
        case "Running":
          if (/^Sent review findings/.test(note)) return "Sent back for fixes";
          if (/^(?:Restarted|Re-drawn|Moved to a fresh agent)/.test(note)) return "Restarted";
          return /^(Ready|Backlog)$/.test(from) || /^(Agent|Coordinator) started/.test(note) ? "Started" : "Resumed";
        case "Cancelled": return "Cancelled";
        case "Ready": return "Ready to start";
        case "Backlog": return "Moved to planned tasks";
        case "Needs you":
          if (/thread failed/i.test(note)) return "Failed";
          if (note === "Stopped") return "Stopped";
          return "Blocked";
        case "Waiting for follow-up": return "Waiting for a reply";
        default: return to.startsWith("Waiting on ") ? "Waiting for the team" : null;
      }
    }
    default: return null;
  }
}

/** A planned task can keep timestamps and checks from a previous run. */
export function currentRun<T extends { phase: string }>(
  task: { status: string; startedAt: number | null },
  watches: readonly T[],
) {
  const planned = task.status === "backlog" || task.status === "ready";
  // A finished or cancelled task waits on nothing, whatever its watches still say.
  const closed = task.status === "done" || task.status === "cancelled";
  return {
    startedAt: planned ? null : task.startedAt,
    checks: planned || closed ? [] : watches.filter(w => w.phase === "pending" || w.phase === "watching"),
  };
}

/** A check is overdue once its expected time passes while it is still watching (same rule as the server). */
export const isOverdue = (w: { overdue: boolean; phase: string; etaAt: number | null }, now: number) =>
  w.overdue || (w.phase === "watching" && w.etaAt !== null && now > w.etaAt);

/** The moments a task's checks change on screen (due, next check), for the dialog's local timer. */
export const checkTimes = (watches: readonly { etaAt: number | null; nextCheckAt: number | null }[]) =>
  watches.flatMap((x) => [x.etaAt, x.nextCheckAt]);

/** Compact previews sit inside buttons. Keep link text here and open links in the dialog. */
export function previewText(text: string): string {
  return withoutGpuHours(withoutIds(text.replace(/\[([^\]\n]+)\]\((?:https?:\/\/|\/)[^\s)]+\)/g, "$1")));
}
