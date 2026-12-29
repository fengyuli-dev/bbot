// Shared frontend pieces: data hooks, status presentation, small controls.
import { createContext, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, SelectHTMLAttributes } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { CHANGED, awaitsUserReview, type RpcContract, type Task, type TaskStatus } from "../contract";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { withoutIds } from "./plain";
import type { Attention } from "../attention";
import {
  anyRunning,
  createVersionCheck,
  goalWord,
  jobWord,
  scheduleExpiry,
  schedulePictureRefresh,
  STALLED_TOOLTIP,
  stuckReasonFor,
  subscribePeriodicRefresh,
  VERSION_CHECK_MS,
} from "./attention-words";
import { LiveStore, visibleLiveSnapshot, type LiveSnapshot } from "./live-store";

export const PANEL_PATH = "board";

/**
 * The viewer's clock, re-rendering the moment any of `times` passes (no refetch needed), so a
 * shown finish time disappears on time on every surface. Never behind `floor` (the data's time).
 */
export function useViewNow(times: readonly (number | null | undefined)[], floor = 0): number {
  const [clock, setClock] = useState(() => Date.now());
  const key = times.filter((x) => typeof x === "number").join(",");
  useEffect(() => {
    setClock(Date.now());
    return scheduleExpiry(times, setClock);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return Math.max(clock, floor);
}

/** Open (creating on first use) the Chief thread beside the current one. */
export function useAskChief() {
  const rpc = useRpc<RpcContract>();
  const navigate = useBbNavigate();
  return () =>
    void rpc.call("chief_open", null).then(
      ({ threadId }) => navigate.toThread(threadId, { split: true }),
      () => toast.error("Couldn’t open the Chief’s thread. Try again."),
    );
}

/** Where the user answers a question: the lead of its open goal, or the Chief for anything else. */
export type AnswerPlace = { label: string; threadId: string | null };

/** Link to the conversation where the user answers. */
export function AnswerLink({ place, sentence = false }: { place: AnswerPlace; sentence?: boolean }) {
  const navigate = useBbNavigate();
  const askChief = useAskChief();
  return (
    <>
      {sentence ? "Answer" : "answer"} in{" "}
      <button
        type="button"
        className="inline cursor-pointer rounded-sm text-left font-medium text-warning-text underline decoration-warning/50 underline-offset-2 transition-colors hover:decoration-warning focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        title={`Open the ${place.label} conversation`}
        onClick={(e) => {
          e.stopPropagation();
          if (place.threadId) navigate.toThread(place.threadId, { split: true });
          else askChief();
        }}
      >
        {place.label}
      </button>
    </>
  );
}

export { actorLabel, plainWithGoals, withoutGpuHours, withoutIds } from "./plain";

export function useBoardRpc() {
  return useRpc<RpcContract>();
}

export interface LiveOptions {
  /** Shared result key: the RPC name plus every argument that changes its result. */
  cacheKey: string;
  /** Refetch on every board change (default). Off for costly views that poll instead. */
  realtime?: boolean;
  /** Also refetch on a timer so time-driven states stay fresh without board events. */
  pollMs?: number;
  /** Also refetch when the window regains focus or becomes visible. */
  refetchOnFocus?: boolean;
}

const ignoreChange = () => {};
const liveResults = new LiveStore(errorText);

/** Warm a page's result before it mounts. A mounted page joins the same request. */
export function preloadLive<T>(cacheKey: string, load: () => Promise<T>): void {
  void liveResults.load(cacheKey, load);
}

/** Show the last result immediately, then refresh on mount and each server change signal. */
export function useLive<T>(load: () => Promise<T>, deps: readonly unknown[], opts: LiveOptions) {
  const cacheKey = opts.cacheKey;
  const loadRef = useRef(load);
  loadRef.current = load;
  const subscribe = useCallback((listener: () => void) => liveResults.subscribe(cacheKey, listener), [cacheKey]);
  const cached = useSyncExternalStore(
    subscribe,
    () => liveResults.snapshot<T>(cacheKey),
    () => liveResults.snapshot<T>(cacheKey),
  );
  const previous = useRef<LiveSnapshot<T> | null>(null);
  const visible = visibleLiveSnapshot(cached, previous.current);
  previous.current = visible;
  const loadCurrent = useCallback(() => {
    void liveResults.load(cacheKey, () => loadRef.current());
  }, [cacheKey]);
  const refetch = useCallback(() => {
    void liveResults.load(cacheKey, () => loadRef.current(), { queue: true });
  }, [cacheKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => loadCurrent(), [loadCurrent, ...deps]);
  useRealtime(CHANGED, opts.realtime === false ? ignoreChange : refetch);
  useEffect(() => {
    if (!opts.pollMs && !opts.refetchOnFocus) return;
    return subscribePeriodicRefresh(refetch, opts);
  }, [refetch, opts.pollMs, opts.refetchOnFocus]);
  return { data: visible.data, error: visible.error, refetch };
}

export function errorText(cause: unknown): string {
  if (cause instanceof Error && /not found|no such task|unknown task/i.test(cause.message)) return "Task not found.";
  return "Couldn’t load the latest data. Refresh to try again.";
}

import { TIME_ZONE } from "../site";

const DATE_TIME = new Intl.DateTimeFormat("en-US", {
  ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}),
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
export function pt(ms: number | null | undefined): string {
  return ms ? DATE_TIME.format(new Date(ms)) : "—";
}

const ATTENTION_POLL_MS = 60_000;
const RUNNING_POLL_MS = 10_000;
const checkVersion = createVersionCheck(() => performance.now(), () => document.hidden);

/** The shared attention picture; refetched on board changes, when a version check finds a newer one, on a poll, and on window focus. */
export function useAttentionLive() {
  const rpc = useBoardRpc();
  const [pollMs, setPollMs] = useState(ATTENTION_POLL_MS);
  const live = useLive(() => rpc.call("attention", null), [], { cacheKey: "attention", pollMs, refetchOnFocus: true });
  const running = live.data !== null && anyRunning(live.data);
  useEffect(() => setPollMs(running ? RUNNING_POLL_MS : ATTENTION_POLL_MS), [running]);
  const shown = useRef<string | undefined>(undefined);
  shown.current = live.data?.version;
  const { refetch } = live;
  useEffect(() => schedulePictureRefresh(live.data, refetch), [live.data, refetch]);
  const call = useRef(rpc.call);
  call.current = rpc.call;
  useEffect(() => {
    const timer = window.setInterval(() => void checkVersion(() => call.current("attention_version", null), () => shown.current, refetch), VERSION_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [refetch]);
  return { ...live, names: JSON.stringify(live.data?.goals.map(g => [g.key, g.leadTitle])) };
}

// ---------------------------------------------------------------- status color only for meaning
//
// Use one palette across surfaces. Each status
// chip is a light tint with dark same-hue text in light mode and a darker tint with bright
// same-hue text in dark mode; cards never take a status color.
//   you      amber    needs you                    dot #c76508 / #f59e0b, text #b45309 / #fbbf24
//   blocked  red      failed or stalled            dot #ef4444 / #f87171, text #b91c1c / #f87171
//   active   green    running                      dot #059669 / #34d399, text #047857 / #34d399
//   next     blue     waiting, up next, planned    dot #2563eb / #60a5fa, text #1d4ed8 / #60a5fa
//   done     gray     finished or idle             icon #71717a / #a1a1aa, dark text
// Shades meet 4.5:1 text and 3:1 icon contrast on BB's default light and dark themes.

export const CONCEPT_A_VARS: Record<string, string> = {
  "--ca-page": "var(--surface-recessed)",
  "--ca-frame": "var(--border)",
  "--ca-card-line": "color-mix(in srgb, var(--border) 90%, var(--input))",
  "--ca-card-hover": "var(--surface-raised)",
  "--ca-well": "var(--surface-recessed-soft-solid, var(--surface-recessed))",
  "--ca-done-fill": "color-mix(in srgb, var(--secondary) 75%, var(--card))",
  "--ca-done-ink": "color-mix(in srgb, var(--foreground) 85%, var(--background))",
  "--ca-done-icon": "light-dark(#71717a, #a1a1aa)",
  "--ca-you": "light-dark(#c76508, #f59e0b)",
  "--ca-you-fill": "light-dark(color-mix(in srgb, #f59e0b 6%, var(--card)), color-mix(in srgb, #f59e0b 12%, var(--card)))",
  "--ca-you-hover": "light-dark(color-mix(in srgb, #f59e0b 10%, var(--card)), color-mix(in srgb, #f59e0b 18%, var(--card)))",
  "--ca-you-chip": "light-dark(color-mix(in srgb, #f59e0b 10%, var(--card)), color-mix(in srgb, #f59e0b 18%, var(--card)))",
  "--ca-you-text": "light-dark(#b45309, #fbbf24)",
  "--ca-you-line": "color-mix(in srgb, #f59e0b 45%, var(--card))",
  "--ca-stuck": "light-dark(#ef4444, #f87171)",
  "--ca-stuck-fill": "light-dark(color-mix(in srgb, #ef4444 5%, var(--card)), color-mix(in srgb, #ef4444 12%, var(--card)))",
  "--ca-stuck-hover": "light-dark(color-mix(in srgb, #ef4444 9%, var(--card)), color-mix(in srgb, #ef4444 18%, var(--card)))",
  "--ca-stuck-chip": "light-dark(color-mix(in srgb, #ef4444 10%, var(--card)), color-mix(in srgb, #ef4444 18%, var(--card)))",
  "--ca-stuck-line": "color-mix(in srgb, #ef4444 40%, var(--card))",
  "--ca-stuck-text": "light-dark(#b91c1c, #f87171)",
  "--ca-run": "light-dark(#059669, #34d399)",
  "--ca-run-fill": "light-dark(color-mix(in srgb, #10b981 10%, var(--card)), color-mix(in srgb, #10b981 16%, var(--card)))",
  "--ca-run-text": "light-dark(#047857, #34d399)",
  "--ca-next": "light-dark(#2563eb, #60a5fa)",
  "--ca-next-fill": "light-dark(color-mix(in srgb, #2563eb 10%, var(--card)), color-mix(in srgb, #60a5fa 16%, var(--card)))",
  "--ca-next-text": "light-dark(#1d4ed8, #60a5fa)",
  "--ca-slate": "color-mix(in srgb, var(--foreground) 44%, var(--canvas))",
  "--ca-edge": "color-mix(in srgb, var(--subtle-foreground) 88%, var(--background))",
};

export type Tone = "you" | "blocked" | "active" | "next" | "done";

export const TONE: Record<
  Tone,
  { label: string; border: string; fill: string; hover: string; chip: string; pill: string; text: string }
> = {
  you: {
    label: "Needs you",
    border: "border-[var(--ca-you-line)]",
    fill: "bg-[var(--ca-you-fill)]",
    hover: "hover:border-[var(--ca-you)] hover:bg-[var(--ca-you-hover)]",
    chip: "bg-[var(--ca-you-chip)] text-[var(--ca-you-text)] border-[var(--ca-you-line)]",
    pill: "bg-[var(--ca-you-chip)] text-[var(--ca-you-text)]",
    text: "text-[var(--ca-you-text)]",
  },
  blocked: {
    label: "Blocked",
    border: "border-[var(--ca-stuck-line)]",
    fill: "bg-[var(--ca-stuck-fill)]",
    hover: "hover:border-[var(--ca-stuck)] hover:bg-[var(--ca-stuck-hover)]",
    chip: "bg-[var(--ca-stuck-chip)] text-[var(--ca-stuck-text)] border-[var(--ca-stuck-line)]",
    pill: "bg-[var(--ca-stuck-chip)] text-[var(--ca-stuck-text)]",
    text: "text-[var(--ca-stuck-text)]",
  },
  active: {
    label: "Running",
    border: "border-[var(--ca-card-line)]",
    fill: "bg-card",
    hover: "hover:border-[var(--ca-slate)] hover:bg-[var(--ca-card-hover)]",
    chip: "bg-[var(--ca-run-fill)] text-[var(--ca-run-text)] border-transparent",
    pill: "bg-[var(--ca-run-fill)] text-[var(--ca-run-text)]",
    text: "text-[var(--ca-run-text)]",
  },
  next: {
    label: "Up next",
    border: "border-[var(--ca-card-line)]",
    fill: "bg-card",
    hover: "hover:border-[var(--ca-slate)] hover:bg-[var(--ca-card-hover)]",
    chip: "bg-[var(--ca-next-fill)] text-[var(--ca-next-text)] border-transparent",
    pill: "bg-[var(--ca-next-fill)] text-[var(--ca-next-text)]",
    text: "text-[var(--ca-next-text)]",
  },
  done: {
    label: "Finished",
    border: "border-[var(--ca-frame)]",
    fill: "bg-[var(--ca-done-fill)]",
    hover: "hover:border-[var(--ca-slate)]",
    chip: "bg-[var(--ca-done-fill)] text-[var(--ca-done-ink)] border-[var(--ca-frame)]",
    pill: "",
    text: "text-muted-foreground",
  },
};
export const TONE_ORDER: Tone[] = ["you", "blocked", "active", "next", "done"];

export type GlyphKind = "run" | "you" | "next" | "notstarted" | "done" | "stuck" | "hold" | "quiet";

/** Crisp 14px shaped status glyph, colored strictly by BB theme tokens. */
export function StateGlyph({ kind, pulse = false, className }: { kind: GlyphKind; pulse?: boolean; className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 14 14" className={cn("size-[14px] shrink-0", className)}>
      {kind === "run" ? (
        <>
          <circle cx="7" cy="7" r="6" fill="var(--ca-run-fill, color-mix(in srgb, #10b981 10%, var(--card)))" />
          <circle
            cx="7"
            cy="7"
            r="3.3"
            fill="var(--ca-run, #059669)"
            className={pulse ? "animate-pulse" : undefined}
            style={pulse ? { animationDuration: "2.4s" } : undefined}
          />
        </>
      ) : kind === "you" ? (
        <>
          <circle cx="7" cy="7" r="6.3" fill="var(--ca-you, #c76508)" />
          <path d="M7 3.7v4" stroke="var(--card)" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="7" cy="10.2" r="0.95" fill="var(--card)" />
        </>
      ) : kind === "next" ? (
        <circle cx="7" cy="7" r="4.2" fill="var(--ca-next, #2563eb)" />
      ) : kind === "notstarted" ? (
        <circle cx="7" cy="7" r="4.6" fill="none" stroke="var(--ca-next, #2563eb)" strokeWidth="1.6" />
      ) : kind === "done" ? (
        <>
          <circle cx="7" cy="7" r="5.9" fill="none" stroke="var(--ca-done-icon, #71717a)" strokeWidth="1.3" />
          <path
            d="m4.5 7.2 1.7 1.7 3.4-3.5"
            fill="none"
            stroke="var(--ca-done-icon, #71717a)"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : kind === "stuck" ? (
        <>
          <circle cx="7" cy="7" r="6.3" fill="var(--ca-stuck, #ef4444)" />
          <path d="m4.9 4.9 4.2 4.2M9.1 4.9 4.9 9.1" stroke="var(--card)" strokeWidth="1.5" strokeLinecap="round" />
        </>
      ) : kind === "hold" ? (
        <>
          <circle cx="7" cy="7" r="6" fill="none" stroke="var(--subtle-foreground)" strokeWidth="1.3" />
          <path d="M5.6 4.8v4.4M8.4 4.8v4.4" stroke="var(--muted-foreground)" strokeWidth="1.5" strokeLinecap="round" />
        </>
      ) : (
        <circle cx="7" cy="7" r="3.4" fill="var(--subtle-foreground)" />
      )}
    </svg>
  );
}

export function glyphFor(status: TaskStatus, tone: Tone): GlyphKind {
  if (tone === "you") return "you";
  if (tone === "blocked") return "stuck";
  if (tone === "active") return "run";
  if (tone === "done") return "done";
  return status === "ready" ? "next" : "notstarted";
}

/** What the user is being asked about each task right now: pending approvals, flagged concerns, own reviews. */
export type UserQuestion = { text: string; place: AnswerPlace; since?: number };
export type UserAsks = Map<string, UserQuestion[]>;

export function taskTone(t: Pick<Task, "id" | "status" | "reviewMode" | "attention">, asks?: UserAsks): Tone {
  if (asks?.has(t.id) || awaitsUserReview(t)) return "you";
  switch (t.status) {
    case "needs_you":
      return "blocked";
    case "running":
    case "review":
      return "active";
    case "ready":
    case "backlog":
      return "next";
    default:
      return "done";
  }
}

/** The state of a task in plain words, for the board (the server's status names are for agents). */
export const STATE_WORD: Record<TaskStatus, string> = {
  backlog: "Planned",
  ready: "Up next",
  running: "Running",
  needs_you: "Blocked",
  review: "In review",
  done: "Finished",
  cancelled: "Cancelled",
};

const STATUS_TONE: Record<TaskStatus, Tone> = {
  backlog: "next",
  ready: "next",
  running: "active",
  needs_you: "blocked",
  review: "active",
  done: "done",
  cancelled: "done",
};

/** The shared attention picture, provided by the Tasks page so cards and the dialog read one source. */
export const AttentionPicture = createContext<Attention | null>(null);

export { STALLED_TOOLTIP } from "./attention-words";

export interface TaskChip {
  tone: Tone;
  label: string;
  glyph: GlyphKind;
  title?: string;
}

/**
 * One state for a task on every surface (map card, dialog). Goals use the goal's
 * attention words (needs you, failed, stalled, running, waiting on X, idle, finished), never
 * the goal task's raw status; jobs use the job's attention state (failed wins over running),
 * else their stage word (Up next, Checking, Done). Null when nothing certain can be said yet
 * (no attention picture for a goal or a running job): showing nothing beats a wrong word.
 */
export function taskChip(task: Task, asks: UserAsks | undefined, a: Attention | null, now: number): TaskChip | null {
  const tone = taskTone(task, asks);
  if (task.kind === "goal") {
    const g = goalWord(task.goalId, a, now);
    if (g) return { tone: g.chipTone, label: g.label, glyph: g.glyph, title: g.state === "stalled" ? (g.detail || STALLED_TOOLTIP) : undefined };
    if (!a || task.status === "running" || task.status === "review") return null;
  } else {
    const j = jobWord(task, a, tone === "you");
    if (j) {
      const reason = j.state === "stalled" || j.state === "failed" ? stuckReasonFor(a, task.id) : null;
      return { tone: j.chipTone, label: j.label, glyph: j.glyph, title: j.state === "stalled" ? (reason ?? STALLED_TOOLTIP) : (reason ?? undefined) };
    }
    if (!a && (task.status === "running" || task.status === "review")) return null;
  }
  return { tone, label: tone === "you" ? "Needs you" : STATE_WORD[task.status], glyph: glyphFor(task.status, tone) };
}

/** Chip or pill classes for a state: anything waiting (a waiting job or goal, up next, planned) is blue. */
export function chipToneClasses(tone: Tone, glyph: GlyphKind, word: string, kind: "chip" | "pill"): string {
  if (word.startsWith("Waiting on ") || glyph === "next" || glyph === "notstarted") return TONE.next[kind];
  return TONE[tone][kind];
}

export function StateChip({
  status,
  tone,
  label,
  glyph: glyphOverride,
  title,
  compact = false,
  className,
}: {
  status: TaskStatus;
  tone?: Tone;
  label?: string;
  glyph?: GlyphKind;
  title?: string;
  compact?: boolean;
  className?: string;
}) {
  const resolved = tone ?? STATUS_TONE[status];
  const word = label ?? (resolved === "you" ? "Needs you" : STATE_WORD[status]);
  const glyph = glyphOverride ?? glyphFor(status, resolved);
  const chipClasses = chipToneClasses(resolved, glyph, word, "chip");
  return (
    <span
      title={title ?? (word === "Stalled" ? STALLED_TOOLTIP : undefined)}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border font-semibold",
        compact ? "gap-1 px-1.5 py-0 text-[11.5px] leading-[18px]" : "h-[22px] gap-[5px] px-2 text-[12px] leading-4",
        chipClasses,
        className,
      )}
    >
      <StateGlyph kind={glyph} pulse={glyph === "run" && status === "running" && resolved === "active"} className={compact ? "size-3" : "size-[14px]"} />
      <span>{word}</span>
    </span>
  );
}

export function SectionHeading({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">
        <span>{children}</span>
      </h2>
    </div>
  );
}

export function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-[4px] border border-border-hairline bg-surface-recessed px-1.5 py-0.5 text-[12px] leading-4 text-muted-foreground">
      {children}
    </span>
  );
}

/** A native select styled like BB's selects: rounded trigger, theme border, chevron icon. */
export function NativeSelect({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="relative inline-flex items-center">
      <select
        className={cn(
          "h-7 cursor-pointer appearance-none rounded-[6px] border border-border bg-card pl-2.5 pr-7 text-xs font-medium text-foreground transition-colors hover:border-input hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring",
          className,
        )}
        {...props}
      />
      <Icon name="ChevronDown" className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-[5px] border border-dashed border-border bg-surface-recessed/40 px-4 py-4 text-center text-[13px] leading-5 text-muted-foreground"
    >
      {children}
    </div>
  );
}

export function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p
      role="alert"
      className="rounded-[6px] border border-surface-destructive-border bg-surface-destructive px-3 py-2 text-[13px] text-destructive-text"
    >
      {withoutIds(error)}
    </p>
  );
}

/** Finished/total jobs for a goal; pass the board's counts so the dialog matches the Tasks page. */
export function GoalProgress({ task, done = task.childDone, total = task.childCount }: { task: Task; done?: number; total?: number }) {
  if (task.kind !== "goal" || total === 0) return null;
  const pct = Math.round((done / total) * 100);
  const complete = done >= total;
  return (
    <div className="flex items-center gap-2.5">
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", complete ? "bg-success" : "bg-foreground/45")}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="text-[11.5px] tabular-nums text-muted-foreground">
        {done}/{total}
      </span>
    </div>
  );
}
