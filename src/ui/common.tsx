// Shared frontend pieces: data hooks, status presentation, small controls.
import { Fragment, createContext, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, SelectHTMLAttributes } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { CHANGED, awaitsUserReview, type Goal, type RpcContract, type Task, type TaskStatus } from "../contract";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { approvalQuestionText, dependencySummary, plainWait, plainWithGoals, roleLabel, withoutGpuHours, withoutIds } from "./plain";
import type { Attention } from "../attention";
import { goalWord, jobWord, scheduleExpiry, subscribePeriodicRefresh } from "./attention-words";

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
export type AnswerPlace = { key: string; label: string; threadId: string | null };

export function answerPlace(goalId: number | null | undefined, goals: readonly Goal[], chiefThreadId: string | null = null): AnswerPlace {
  const goal = goalId == null ? undefined : goals.find((o) => o.id === goalId && o.status === "open" && o.leadThreadId);
  return goal ? { key: `o${goal.id}`, label: goal.leadTitle, threadId: goal.leadThreadId } : { key: "chief", label: "Chief", threadId: chiefThreadId };
}

/** Links to the conversations where the user answers; several places are named one by one, never merged into one. */
export function AnswerLinks({ places, sentence = false }: { places: AnswerPlace[]; sentence?: boolean }) {
  const navigate = useBbNavigate();
  const askChief = useAskChief();
  const unique = [...new Map(places.map((p) => [p.key, p])).values()].sort((a, b) => (a.key === "chief" ? 1 : 0) - (b.key === "chief" ? 1 : 0) || a.label.localeCompare(b.label));
  if (!unique.length) return null;
  const link = (p: AnswerPlace) => (
    <button
      key={p.key}
      type="button"
      className="inline cursor-pointer rounded-sm text-left font-medium text-warning-text underline decoration-warning/50 underline-offset-2 transition-colors hover:decoration-warning focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      title={`Open the ${p.label} conversation`}
      onClick={(e) => {
        e.stopPropagation();
        if (p.threadId) navigate.toThread(p.threadId, { split: true });
        else askChief();
      }}
    >
      {p.label}
    </button>
  );
  const answer = sentence ? "Answer" : "answer";
  if (unique.length === 1) return <>{answer} in {link(unique[0] as AnswerPlace)}</>;
  return (
    <>
      {answer} in{" "}
      {unique.map((p, i) => (
        <Fragment key={p.key}>
          {i ? ", " : ""}
          {link(p)}
        </Fragment>
      ))}
    </>
  );
}

export { actorLabel, approvalQuestionText, dependencySummary, feedText, plainWithGoals, roleLabel, withoutGpuHours, withoutIds } from "./plain";

export function useBoardRpc() {
  return useRpc<RpcContract>();
}

export interface LiveOptions {
  /** Refetch on every board change (default). Off for costly views that poll instead. */
  realtime?: boolean;
  /** Also refetch on a timer so time-driven states stay fresh without board events. */
  pollMs?: number;
  /** Also refetch when the window regains focus or becomes visible. */
  refetchOnFocus?: boolean;
}

const ignoreChange = () => {};

/** Fetch with `load`, refetch on every server change signal (and optional timer/focus). */
export function useLive<T>(load: () => Promise<T>, deps: readonly unknown[], opts?: LiveOptions) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const seq = useRef(0);
  const refetch = useCallback(() => {
    // Only the newest request may update state, so a slow, older response
    // never overwrites fresher data.
    const mine = ++seq.current;
    loadRef.current().then(
      (value) => {
        if (mine !== seq.current) return;
        setData(value);
        setError(null);
      },
      (cause: unknown) => {
        if (mine === seq.current) setError(errorText(cause));
      },
    );
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(refetch, deps);
  useRealtime(CHANGED, opts?.realtime === false ? ignoreChange : refetch);
  useEffect(() => {
    if (!opts?.pollMs && !opts?.refetchOnFocus) return;
    return subscribePeriodicRefresh(refetch, opts);
  }, [refetch, opts?.pollMs, opts?.refetchOnFocus]);
  return { data, error, refetch };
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

// ---------------------------------------------------------------- status color only for meaning
//
// Use one palette across surfaces. Each status
// chip is a light tint with dark same-hue text; cards never take a status color.
//   you      amber    needs you                    dot #c76508, text #b45309
//   blocked  red      failed or stalled            dot #ef4444, text #b91c1c
//   active   green    running                      dot #059669, text #047857
//   next     blue     waiting, up next, planned    dot #2563eb, text #1d4ed8
//   done     gray     finished or idle             icon #71717a, dark text
// Shades are one step darker than before only where needed for 4.5:1 text and 3:1 icons.

export const CONCEPT_A_VARS: Record<string, string> = {
  "--ca-page": "var(--surface-recessed)",
  "--ca-frame": "var(--border)",
  "--ca-card-line": "color-mix(in srgb, var(--border) 90%, var(--input))",
  "--ca-card-hover": "var(--surface-raised)",
  "--ca-well": "var(--surface-recessed-soft-solid, var(--surface-recessed))",
  "--ca-done-fill": "color-mix(in srgb, var(--secondary) 75%, var(--card))",
  "--ca-done-ink": "color-mix(in srgb, var(--foreground) 85%, var(--background))",
  "--ca-done-icon": "#71717a",
  "--ca-you": "#c76508",
  "--ca-you-fill": "color-mix(in srgb, #f59e0b 6%, var(--card))",
  "--ca-you-hover": "color-mix(in srgb, #f59e0b 10%, var(--card))",
  "--ca-you-chip": "color-mix(in srgb, #f59e0b 10%, var(--card))",
  "--ca-you-text": "#b45309",
  "--ca-you-line": "color-mix(in srgb, #f59e0b 45%, var(--card))",
  "--ca-stuck": "#ef4444",
  "--ca-stuck-fill": "color-mix(in srgb, #ef4444 5%, var(--card))",
  "--ca-stuck-hover": "color-mix(in srgb, #ef4444 9%, var(--card))",
  "--ca-stuck-chip": "color-mix(in srgb, #ef4444 10%, var(--card))",
  "--ca-stuck-line": "color-mix(in srgb, #ef4444 40%, var(--card))",
  "--ca-stuck-text": "#b91c1c",
  "--ca-run": "#059669",
  "--ca-run-fill": "color-mix(in srgb, #10b981 10%, var(--card))",
  "--ca-run-text": "#047857",
  "--ca-next": "#2563eb",
  "--ca-next-fill": "color-mix(in srgb, #2563eb 10%, var(--card))",
  "--ca-next-text": "#1d4ed8",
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

export const STALLED_TOOLTIP = "Taking longer than usual with no recent activity";

export interface TaskChip {
  tone: Tone;
  label: string;
  glyph: GlyphKind;
  title?: string;
}

/**
 * One state for a task on every surface (map card, dialog, thread Info). Goals use the goal's
 * attention words (needs you, failed, stalled, running, waiting on X, idle, finished), never
 * the goal task's raw status; jobs use the job's attention state (failed wins over running),
 * else their stage word (Up next, Checking, Done). Null when nothing certain can be said yet
 * (no attention picture for a goal or a running job): showing nothing beats a wrong word.
 */
export function taskChip(task: Task, asks: UserAsks | undefined, a: Attention | null, now: number): TaskChip | null {
  const tone = taskTone(task, asks);
  if (task.kind === "goal") {
    const g = goalWord(task.goalId, a, now);
    if (g) return { tone: g.chipTone, label: g.label, glyph: g.glyph, title: g.state === "stalled" ? STALLED_TOOLTIP : undefined };
    if (!a || task.status === "running" || task.status === "review") return null;
  } else {
    const j = jobWord(task, a, tone === "you");
    if (j) return { tone: j.chipTone, label: j.label, glyph: j.glyph, title: j.state === "stalled" ? STALLED_TOOLTIP : undefined };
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

export function SectionHeading({
  children,
  count,
  action,
  className,
}: {
  children: ReactNode;
  count?: number;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">
        <span>{children}</span>
        {count !== undefined && count > 0 ? (
          <span className="rounded-[4px] bg-surface-recessed px-1.5 py-0 text-[11px] font-medium leading-4 tabular-nums text-muted-foreground">
            {count}
          </span>
        ) : null}
      </h2>
      {action ? <div className="ml-auto flex items-center gap-2">{action}</div> : null}
    </div>
  );
}

export function LinkLegend({ dash, label }: { dash: string | undefined; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[11.5px] text-foreground">
      <svg width="16" height="8" aria-hidden>
        <line x1="0" y1="4" x2="16" y2="4" stroke="var(--subtle-foreground)" strokeWidth="1.25" strokeDasharray={dash} />
      </svg>
      {label}
    </span>
  );
}

export function Chip({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded-[4px] border border-border-hairline bg-surface-recessed px-1.5 py-0.5 text-[12px] leading-4 text-muted-foreground",
        className,
      )}
    >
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

export function Empty({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="status"
      className={cn(
        "rounded-[5px] border border-dashed border-border bg-surface-recessed/40 px-4 py-4 text-center text-[13px] leading-5 text-muted-foreground",
        className,
      )}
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

/** Describe the task's current activity or name where the user can review it, never showing raw internal IDs. */
export function TaskActivityLine({
  task,
  running,
  goals,
  allTasks,
}: {
  task: Task;
  running?: boolean;
  goals?: readonly Goal[];
  allTasks?: readonly Task[];
}) {
  let icon = "";
  let text = "";
  let tone = "text-muted-foreground";
  if (task.status === "running") {
    if (task.waitingOn) {
      icon = "Clock";
      text = `Waiting on ${plainWait(task.waitingOn) ?? "a check"}`;
    } else if (task.kind === "goal") {
      // Open tasks can be waiting. Only use the running mark when the goal chip agrees.
      const open = task.childCount - task.childDone;
      return (
        <div className="flex min-w-0 items-start gap-1.5 text-[12px] leading-[17px] text-muted-foreground">
          {running && open > 0 ? (
            <StateGlyph kind="run" className="mt-[2px] size-3" />
          ) : (
            <Icon name="LayoutList" fallback="Circle" className="mt-[2px] size-3 shrink-0" />
          )}
          <span className="min-w-0">{task.childCount ? `${open} open task${open === 1 ? "" : "s"}` : "No tasks yet"}</span>
        </div>
      );
    } else {
      icon = "Loading";
      text = "Running";
    }
    tone = TONE.active.text;
  } else if (task.status === "needs_you") {
    icon = "AlertCircle";
    const held = task.heldBy ? `Waiting on ${plainWithGoals(task.heldBy, goals)}` : "Blocked";
    const reason = task.attention ? withoutGpuHours(plainWithGoals(task.attention, goals)) : "";
    text = [held, reason].filter(Boolean).join(" · ");
    tone = TONE.blocked.text;
  } else if (task.status === "ready") {
    icon = "Clock";
    text = task.blockedBy.length ? dependencySummary(task.blockedBy, allTasks, "Waiting on") : "Queued to start";
  } else if (task.status === "review") {
    icon = "CircleQuestion";
    text = task.reviewerThreadId ? "Being checked" : "Waiting for review";
    tone = TONE.active.text;
  } else if (task.status === "done" && task.userOutcome) {
    icon = "CircleCheck";
    text = withoutGpuHours(plainWithGoals(task.userOutcome, goals));
  } else if (task.status === "backlog" && task.blockedBy.length) {
    icon = "Clock";
    text = dependencySummary(task.blockedBy, allTasks, "After");
  }
  if (awaitsUserReview(task)) {
    icon = "AlertCircle";
    text = "Review the result" + (goals ? ` · answer in ${answerPlace(task.goalId, goals).label}` : "");
    tone = TONE.you.text;
  }
  if (!text) return null;
  return (
    <div className={cn("flex min-w-0 items-start gap-1.5 text-[12px] leading-[17px]", tone)}>
      <Icon
        name={icon}
        fallback="Circle"
        className={cn("mt-[2px] size-3 shrink-0", icon === "Loading" && "animate-spin")}
      />
      <span className="line-clamp-2 min-w-0 break-words [overflow-wrap:anywhere]" title={text}>
        {text}
      </span>
    </div>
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
