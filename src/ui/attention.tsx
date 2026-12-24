// The team's attention picture on the surfaces the user already looks at:
//   - a status glyph and a few-word line on the Chief and goal lead rows in the sidebar,
//   - a strip under the Chief and lead thread titles (one chip per goal on the Chief),
//   - the "Now" card on the home page.
// All read one RPC (`attention`). Colors come from bb theme tokens and mean one thing each:
// amber waits on the user, red is failed or stalled, green is running, blue is waiting and gray
// is idle or finished (palette in common.tsx). Times use tabular numerals.
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import {
  useBbNavigate,
  experimental_useSidebarThreads,
  type ExperimentalThreadHeaderRowProps,
  type ExperimentalThreadRowMetadataProps,
  type PluginHomepageSectionProps,
} from "@get-bb/plugin-sdk/app";
import type { Attention, AttentionFinishedGoal, AttentionGoal, AttentionJob } from "../attention";
import {
  DOT_COLOR,
  TONE_COLOR,
  TONE_OF,
  ahead,
  chiefStripIssues,
  clockPT,
  goalDetail,
  goalRow,
  jobFinish,
  jobsTooltip,
  nextFinishWords,
  leadSecondaryRunning,
  longSpan,
  goalPauseDetail,
  pictureTimes,
  rowFor,
  runningPhrase,
  type RowSummary,
  type Tone,
} from "./attention-words";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { CONCEPT_A_VARS, PANEL_PATH, StateGlyph, useAskChief, useBoardRpc, useLive, useViewNow } from "./common";

// ---------------------------------------------------------------- data

export const ATTENTION_POLL_MS = 60_000;

/** The shared attention picture; refetched on board changes, every 60 s, and on window focus. */
export function useAttentionLive() {
  const rpc = useBoardRpc();
  return useLive(() => rpc.call("attention", null), [], { pollMs: ATTENTION_POLL_MS, refetchOnFocus: true });
}

export function useAttention(): Attention | null {
  return useAttentionLive().data;
}

/** An answer can leave the worker active without any board or turn event. */
export function useSidebarAttention(): Attention | null {
  const { data, refetch } = useAttentionLive();
  const pending = data?.sidebar?.extra.some((job) => job.state === "needs you");
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(refetch, 3000);
    return () => window.clearInterval(timer);
  }, [pending, refetch]);
  return data;
}

const toneStyle = (t: Tone): CSSProperties => ({ color: TONE_COLOR[t] });

/** Fixed 10px slot so dots and the finished check keep every status word aligned on the same x. */
const STATE_SLOT = "inline-flex size-2.5 shrink-0 items-center justify-center";

/** A small status dot inside the shared state slot; running pulses slowly. */
export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  const bg = DOT_COLOR[tone];
  return (
    <span aria-hidden className={cn(STATE_SLOT, className)}>
      <span
        className={cn("block size-1.5 rounded-full", tone === "running" && "animate-pulse")}
        style={{ background: bg, animationDuration: tone === "running" ? "2.4s" : undefined }}
      />
    </span>
  );
}

/** Compact check-circle in the same 10px state slot as Dot so "finished" aligns with every other state. */
function FinishedMark({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn(STATE_SLOT, className)}>
      <svg viewBox="0 0 10 10" className="size-[9px] shrink-0">
        <circle cx="5" cy="5" r="3.9" fill="none" stroke="var(--ca-done-icon, #71717a)" strokeWidth="1.2" />
        <path
          d="M3.1 5.1 4.4 6.4 6.9 3.8"
          fill="none"
          stroke="var(--ca-done-icon, #71717a)"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

// ---------------------------------------------------------------- sidebar rows

/** The metadata line item on every sidebar thread row (`experimental_threadRowMetadata`). */
export function TeamRowLine({ thread, data }: ExperimentalThreadRowMetadataProps<Attention | null>) {
  const row = rowFor(thread.id, data, thread);
  // Reserve the metadata line until the first picture arrives. Keep child rows
  // compact, and never show a cached status that may no longer be true.
  if (!data && !thread.parentThreadId) {
    return <span aria-hidden className="inline-block h-4 w-px" />;
  }
  if (!row?.line) return null;
  const isFinished = row.line === "finished";
  return (
    <span
      title={row.pause}
      style={{ ...CONCEPT_A_VARS, ...toneStyle(row.tone) }}
      className={cn(
        "inline-flex min-w-0 grow items-center gap-1.5 truncate text-[11.5px] leading-4 tabular-nums",
        (row.tone === "you" || row.tone === "late") && "font-medium",
      )}
    >
      {isFinished ? <FinishedMark /> : <Dot tone={row.tone} />}
      <span className="truncate">{row.line}</span>
    </span>
  );
}

// Row glyphs go through the content-script setter, which only a mounted script receives.
type SetRowStatus = (
  threadId: string,
  status: { icon: string; label: string; tone?: "default" | "error" | "running" | "success" } | null,
) => void;
let setRowStatus: SetRowStatus | null = null;
const setterListeners = new Set<() => void>();

/** Content script: keep the host's row-status setter for this window (feature-detected). */
export function mountRowStatus(ctx: { signal: AbortSignal; experimental_setThreadRowStatus?: SetRowStatus }) {
  if (typeof ctx.experimental_setThreadRowStatus !== "function") return;
  setRowStatus = ctx.experimental_setThreadRowStatus;
  for (const l of setterListeners) l();
  return () => {
    // The host clears this generation's statuses itself.
    setRowStatus = null;
    for (const l of setterListeners) l();
  };
}

/** App overlay: set or clear the glyph on Chief and goal lead rows as the board and live threads change. */
export function RowStatusSync() {
  const { threads } = experimental_useSidebarThreads();
  const a = useSidebarAttention();
  const [setter, setSetter] = useState<SetRowStatus | null>(() => setRowStatus);
  useEffect(() => {
    const l = () => setSetter(() => setRowStatus);
    setterListeners.add(l);
    l();
    return () => void setterListeners.delete(l);
  }, []);
  const [shown, setShown] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (!setter || !a) return;
    const want = new Map<string, RowSummary["glyph"]>();
    const team = new Set([a.chief.threadId, ...a.goals.map((g) => g.leadThreadId)]);
    for (const thread of threads) {
      if (team.has(thread.id)) want.set(thread.id, rowFor(thread.id, a, thread)?.glyph ?? null);
    }
    const next = new Map<string, string>();
    for (const [id, glyph] of want) {
      if (!glyph) continue;
      const sig = `${glyph.icon}|${glyph.label}|${glyph.tone}`;
      next.set(id, sig);
      if (shown.get(id) !== sig) safely(() => setter(id, glyph));
    }
    for (const id of shown.keys()) if (!next.has(id)) safely(() => setter(id, null));
    if (next.size !== shown.size || [...next].some(([k, v]) => shown.get(k) !== v)) setShown(next);
  }, [a, setter, shown, threads]);
  return null;
}

function safely(fn: () => void) {
  try {
    fn();
  } catch {
    // An experimental host call must never break the app shell.
  }
}

// ---------------------------------------------------------------- goal strip under the title

const CHIP_HUE: Partial<Record<Tone, [hue: string, line: number, fill: number]>> = {
  you: ["#f59e0b", 44, 10],
  late: ["#ef4444", 38, 8],
  running: ["#10b981", 34, 8],
  waiting: ["#2563eb", 30, 7],
};

function chipStyle(tone: Tone): CSSProperties {
  const hue = CHIP_HUE[tone];
  if (hue)
    return {
      borderColor: `color-mix(in srgb, ${hue[0]} ${hue[1]}%, var(--border))`,
      background: `color-mix(in srgb, ${hue[0]} ${hue[2]}%, var(--card))`,
      color: TONE_COLOR[tone],
    };
  return { borderColor: "var(--border)", background: "var(--surface-recessed-soft-solid, var(--surface-recessed))" };
}

function Chip({
  tone,
  title,
  onClick,
  children,
}: {
  tone: Tone;
  title?: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const body = (
    <>
      <Dot tone={tone} />
      {children}
    </>
  );
  const cls =
    "inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-[5px] border px-2 text-[12px] leading-4 whitespace-nowrap transition-colors";
  const style = chipStyle(tone);
  return onClick ? (
    <button
      type="button"
      title={title}
      onClick={onClick}
      // Clickable chips read as buttons: a chevron, hover fill and a keyboard focus ring.
      className={cn(
        cls,
        "cursor-pointer hover:border-[var(--ca-slate)] hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--ca-slate)]",
      )}
      style={style}
    >
      {body}
      <Icon name="ChevronRight" aria-hidden className="-mr-0.5 size-3 shrink-0 opacity-60" />
    </button>
  ) : (
    <span title={title} className={cls} style={style}>
      {body}
    </span>
  );
}

const Num = ({ children, strong }: { children: ReactNode; strong?: boolean }) => (
  <span className={cn("tabular-nums", strong && "font-semibold text-foreground")}>{children}</span>
);
const Sep = () => <span aria-hidden className="text-[color:color-mix(in_srgb,var(--foreground)_38%,transparent)]">·</span>;

/** Under a lead's title: standardized state first, then secondary factual context (details in tooltip). */
function LeadStrip({ g, a }: { g: AttentionGoal; a: Attention }) {
  const navigate = useBbNavigate();
  const now = useViewNow(pictureTimes(a), a.now);
  const row = goalRow(g, a, now);
  const liveRunning = leadSecondaryRunning(g);
  const nextUpdateShown = ahead(g.nextUpdateAt, now);
  // The strip shows the state, the running pill and the next update itself.
  const detail = goalDetail(g, a, now, { nextUpdateShown, tasks: !liveRunning.length, shown: row.line }) || undefined;
  const openRunning = () =>
    navigate.toPluginPanel(PANEL_PATH, g.running.length === 1 && g.running[0] ? { subPath: g.running[0].taskId } : undefined);
  const parts: ReactNode[] = [];
  if (g.state === "running" || g.state === "waiting") {
    parts.push(
      <button
        key="state"
        type="button"
        onClick={openRunning}
        className="-mx-1 inline-flex cursor-pointer items-center gap-1.5 rounded-[5px] px-1 py-0.5 transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--ca-slate)]"
        title={detail}
      >
        <Dot tone={row.tone} />
        <span
          className={cn("min-w-0 truncate tabular-nums", g.state === "running" && "font-semibold")}
          style={toneStyle(g.state === "waiting" ? "waiting" : "running")}
        >
          {row.line}
        </span>
        <Icon name="ChevronRight" aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      </button>,
    );
  } else if (g.state === "idle") {
    parts.push(
      <span key="state" className="inline-flex items-center gap-1.5" style={toneStyle("quiet")} title={detail}>
        <Dot tone="quiet" />
        <span>idle</span>
      </span>,
    );
  } else {
    parts.push(
      <span key="state" className="inline-flex items-center gap-1.5 font-semibold" style={toneStyle(row.tone)} title={detail}>
        <Dot tone={row.tone} />
        <span className="tabular-nums">{row.line}</span>
      </span>,
    );
  }
  if (liveRunning.length) {
    const allWait = liveRunning.every((j) => j.waitingOn !== null);
    parts.push(
      <button
        key="run"
        type="button"
        onClick={() =>
          navigate.toPluginPanel(PANEL_PATH, liveRunning.length === 1 && liveRunning[0] ? { subPath: liveRunning[0].taskId } : undefined)
        }
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] hover:underline"
        title={jobsTooltip(liveRunning, now)}
      >
        <Dot tone={allWait ? "waiting" : "running"} />
        <span className={cn("tabular-nums", !allWait && "font-semibold")} style={toneStyle(allWait ? "waiting" : "running")}>
          {runningPhrase(liveRunning, now)}
        </span>
      </button>,
    );
  }
  if (nextUpdateShown) {
    parts.push(
      <span
        key="upd"
        className="text-foreground"
        title={g.lastUpdateAt ? `Last update ${clockPT(g.lastUpdateAt, now)}` : undefined}
      >
        next update by <Num strong>{clockPT(g.nextUpdateAt as number, now)}</Num>
      </span>,
    );
  } else if (g.lastUpdateAt && !g.updateLateMs && g.state !== "running" && g.state !== "waiting") {
    parts.push(
      <span key="upd" style={toneStyle("quiet")}>
        last update <Num>{clockPT(g.lastUpdateAt, now)}</Num>
      </span>,
    );
  }
  return <StripRow>{parts.flatMap((p, i) => (i ? [<Sep key={`s${i}`} />, p] : [p]))}</StripRow>;
}

/** Under a finished (met) goal lead's title. */
function FinishedLeadStrip({ g, now }: { g: AttentionFinishedGoal; now: number }) {
  return (
    <StripRow>
      <span className="inline-flex items-center gap-1.5" style={toneStyle("quiet")}>
        <FinishedMark />
        <span>finished</span>
      </span>
      {g.finishedAt ? (
        <>
          <Sep />
          <span style={toneStyle("quiet")}>
            <Num>{clockPT(g.finishedAt, now)}</Num>
          </span>
        </>
      ) : null}
    </StripRow>
  );
}

/** Under the Chief's title: one chip per goal, then the Chief's own questions and other work. */
function ChiefStrip({ a }: { a: Attention }) {
  const navigate = useBbNavigate();
  const now = useViewNow(pictureTimes(a), a.now);
  const { chiefAsks: own, chiefErrors, otherStuck } = chiefStripIssues(a);
  const otherAllWait = a.chief.running.length > 0 && a.chief.running.every((j) => j.waitingOn !== null);
  const chiefStep = !a.chief.running.length && (a.chief.jobsState === "running" || a.chief.jobsState === "waiting")
    ? a.chief.jobsState : null;
  const empty = !chiefStep && !own.length && !chiefErrors.length && !a.goals.length && !otherStuck.length && !a.chief.running.length;
  return (
    <StripRow scrollable>
      {own.length ? (
        <Chip tone="you" title={own.map((x) => x.text).join("\n\n")}>
          <span className="font-semibold" style={toneStyle("you")}>
            Chief
          </span>
          <span className="tabular-nums" style={toneStyle("you")}>
            {own.length > 1 ? `needs you · ${own.length}` : "needs you"}
          </span>
        </Chip>
      ) : null}
      {chiefErrors.length ? (
        <Chip tone="late" title={chiefErrors.map((s) => s.text).join("\n")}>
          <span className="font-semibold" style={toneStyle("late")}>
            Chief
          </span>
          <span className="tabular-nums" style={toneStyle("late")}>
            failed
          </span>
        </Chip>
      ) : null}
      {a.goals.map((g) => {
        const row = goalRow(g, a, now);
        return (
          <Chip
            key={g.key}
            tone={row.tone}
            title={row.detail || undefined}
            onClick={g.leadThreadId ? () => navigate.toThread(g.leadThreadId as string) : undefined}
          >
            <span
              className="font-semibold text-foreground"
              style={row.tone === "you" || row.tone === "late" ? toneStyle(row.tone) : undefined}
            >
              {g.leadTitle}
            </span>
            {row.line ? (
              <span className="tabular-nums" style={toneStyle(row.tone)}>
                {row.line}
              </span>
            ) : null}
          </Chip>
        );
      })}
      {otherStuck.length ? (
        <Chip
          tone="late"
          title={otherStuck.map((s) => s.text).join("\n")}
          onClick={() => {
            const taskStuck = otherStuck.filter((s) => s.taskId !== null);
            navigate.toPluginPanel(
              PANEL_PATH,
              taskStuck.length === 1 && taskStuck[0]?.taskId ? { subPath: taskStuck[0].taskId } : undefined,
            );
          }}
        >
          <span className="font-semibold" style={toneStyle("late")}>
            Other work
          </span>
          <span className="tabular-nums" style={toneStyle("late")}>
            {otherStuck.some((s) => s.kind === "errored") ? "failed" : "stalled"}
          </span>
        </Chip>
      ) : a.chief.running.length ? (
        <Chip
          tone={otherAllWait ? "waiting" : "running"}
          title={jobsTooltip(a.chief.running, now)}
          onClick={() => navigate.toPluginPanel(PANEL_PATH)}
        >
          <span className="font-semibold text-foreground">Other work</span>
          <span className="tabular-nums" style={toneStyle(otherAllWait ? "waiting" : "running")}>
            {runningPhrase(a.chief.running, now)}
          </span>
        </Chip>
      ) : null}
      {chiefStep ? (
        <Chip tone={chiefStep}>
          <span className="font-semibold text-foreground">Chief</span>
          <span style={toneStyle(chiefStep)}>{chiefStep}</span>
        </Chip>
      ) : null}
      {empty ? (
        <Chip tone="quiet">
          <span style={toneStyle("quiet")}>idle</span>
        </Chip>
      ) : null}
    </StripRow>
  );
}

function StripRow({ children, scrollable = false }: { children: ReactNode; scrollable?: boolean }) {
  return (
    <div style={CONCEPT_A_VARS} className="relative border-b border-border-hairline bg-card">
      <div
        className={cn(
          "flex min-h-8 items-center gap-1.5 overflow-x-auto px-3.5 py-1 text-[12.5px] leading-4 text-foreground [scrollbar-width:none]",
          scrollable && "pr-7",
        )}
      >
        {children}
      </div>
      {scrollable ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-7 bg-gradient-to-l from-card to-transparent"
        />
      ) : null}
    </div>
  );
}

/** `experimental_threadHeaderRow`: on the Chief's, open goal leads', and finished (met) goal leads' threads. */
export function GoalStrip({ threadId }: ExperimentalThreadHeaderRowProps) {
  const a = useAttention();
  if (!a) return null;
  if (a.chief.threadId === threadId) return <ChiefStrip a={a} />;
  const g = a.goals.find((x) => x.leadThreadId === threadId);
  if (g) return <LeadStrip g={g} a={a} />;
  const done = a.finishedGoals?.find((x) => x.leadThreadId === threadId);
  return done ? <FinishedLeadStrip g={done} now={a.now} /> : null;
}

// ---------------------------------------------------------------- home: Now

function SectionLabel({
  children,
  count,
  tone,
}: {
  children: ReactNode;
  count?: number;
  tone?: "you" | "late" | "run";
}) {
  const badgeCls =
    tone === "you"
      ? "bg-[var(--ca-you-fill)] text-[var(--ca-you-text)] border border-[var(--ca-you-line)]"
      : tone === "late"
        ? "bg-[var(--ca-stuck-fill)] text-[var(--ca-stuck-text)] border border-surface-destructive-border"
        : tone === "run"
          ? "bg-[var(--ca-run-fill)] text-[var(--ca-run-text)]"
          : "bg-secondary text-foreground";
  return (
    <div className="flex items-center gap-1.5 text-[12px] font-semibold tracking-[-0.005em] text-foreground">
      <span>{children}</span>
      {count ? (
        <span className={cn("rounded-full px-1.5 py-0 text-[11px] font-semibold leading-[17px] tabular-nums", badgeCls)}>
          {count}
        </span>
      ) : null}
    </div>
  );
}

/** Home "Now" card: tinted header, accurate live counts, For you / Stuck / Running / on-hold footer. */
export function NowCard(_: PluginHomepageSectionProps) {
  const a = useAttention();
  const navigate = useBbNavigate();
  const askChief = useAskChief();
  const openTask = (taskId: string) => navigate.toPluginPanel(PANEL_PATH, { subPath: taskId });
  const now = useViewNow(pictureTimes(a), a?.now ?? 0);
  if (!a) return null;
  const groups = [
    ...a.goals
      .filter((g) => g.running.length)
      .map((g) => ({
        key: g.key,
        name: g.leadTitle,
        threadId: g.leadThreadId,
        jobs: g.running,
        goal: g as AttentionGoal | null,
      })),
    ...(a.chief.running.length
      ? [
          {
            key: "other",
            name: "Other work",
            threadId: null as string | null,
            jobs: a.chief.running,
            goal: null as AttentionGoal | null,
          },
        ]
      : []),
  ];
  const asked = new Set(a.asks.map((ask) => ask.taskId));
  const sections = [
    { title: "Running", count: a.runningCount, waiting: false },
    { title: "Waiting", count: a.waitingCount, waiting: true },
  ].filter((s) => s.count > 0);
  const failedItems = a.stuck.filter((s) => s.kind === "errored");
  const stalledItems = a.stuck.filter((s) => s.kind !== "errored");
  const otherGoals = a.goals.filter((g) => !g.running.length && ["idle", "waiting", "running"].includes(g.state));
  const recentDone = a.recentDone ?? [];
  const doneLast24hCount = a.doneLast24hCount ?? recentDone.length;
  const noJobsOrIssues = !a.asks.length && !a.stuck.length && !sections.length;
  const leadState = a.chief.state === "running" || otherGoals.some((g) => g.state === "running") ? "running"
    : a.chief.state === "waiting" || otherGoals.some((g) => g.state === "waiting") ? "waiting" : "idle";
  const nextResult = ahead(a.nextResultAt, now) ? a.nextResultAt : null;

  return (
    <section
      data-team-now=""
      style={CONCEPT_A_VARS}
      className="@container/now overflow-hidden rounded-[10px] border border-[var(--ca-frame)] bg-card text-[12.5px] leading-[18px] text-foreground"
    >
      {/* Tinted top bar with standardized state headline */}
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-hairline bg-[var(--ca-well)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] tabular-nums text-muted-foreground">
          {noJobsOrIssues ? (
            <strong className="font-semibold text-foreground">{leadState}</strong>
          ) : (
            <>
              {a.asks.length > 0 ? (
                <strong className="font-semibold text-[var(--ca-you-text)]">{a.asks.length} needs you</strong>
              ) : null}
              {failedItems.length > 0 ? (
                <>
                  {a.asks.length > 0 ? <Sep /> : null}
                  <strong className="font-semibold text-[var(--ca-stuck-text)]">{failedItems.length} failed</strong>
                </>
              ) : null}
              {stalledItems.length > 0 ? (
                <>
                  {a.asks.length > 0 || failedItems.length > 0 ? <Sep /> : null}
                  <strong className="font-semibold text-[var(--ca-stuck-text)]">{stalledItems.length} stalled</strong>
                </>
              ) : null}
              {a.runningCount > 0 ? (
                <>
                  {a.asks.length || a.stuck.length ? <Sep /> : null}
                  <strong className="font-semibold text-[var(--ca-run-text)]">{a.runningCount} running</strong>
                </>
              ) : null}
              {a.waitingCount > 0 ? (
                <>
                  {a.runningCount || a.asks.length || a.stuck.length ? <Sep /> : null}
                  <strong className="font-semibold text-foreground">{a.waitingCount} waiting</strong>
                </>
              ) : null}
              {nextResult ? (
                <>
                  <Sep />
                  <span>
                    next result <strong className="font-semibold text-foreground">{nextFinishWords([...a.chief.running, ...a.goals.flatMap((g) => g.running)], nextResult, now)}</strong>
                  </span>
                </>
              ) : null}
            </>
          )}
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            className="h-6 cursor-pointer rounded-[5px] border border-[var(--ca-card-line)] bg-card px-2 text-[12px] font-medium text-foreground transition-colors hover:border-[var(--ca-slate)]"
            onClick={() => navigate.toPluginPanel(PANEL_PATH)}
          >
            Tasks
          </button>
          <button
            type="button"
            className="h-6 cursor-pointer rounded-[5px] border border-[var(--ca-card-line)] bg-card px-2 text-[12px] font-medium text-foreground transition-colors hover:border-[var(--ca-slate)]"
            onClick={askChief}
          >
            Chief
          </button>
        </div>
      </header>

      {/* Needs you */}
      {a.asks.length ? (
        <div className="flex flex-col gap-2 border-b border-border-hairline px-3 py-2.5">
          <SectionLabel count={a.asks.length} tone="you">
            Needs you
          </SectionLabel>
          <ul className="flex flex-col gap-1.5">
            {a.asks.map((ask) => (
              <li
                key={ask.key}
                className="flex flex-wrap items-start justify-between gap-2 rounded-[6px] border border-[var(--ca-you-line)] bg-[var(--ca-you-fill)] px-2.5 py-2"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <span className="pt-[2px]">
                    <StateGlyph kind="you" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="whitespace-pre-wrap text-[12.5px] leading-[18px] text-foreground [overflow-wrap:anywhere]">
                      {ask.text}
                    </p>
                    <span className="mt-0.5 block text-[11.5px] tabular-nums text-[var(--ca-you-text)]">
                      {ask.place} · since {clockPT(ask.since, now)}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => (ask.threadId ? navigate.toThread(ask.threadId) : askChief())}
                  title={`Open the ${ask.place} conversation`}
                  className="shrink-0 cursor-pointer rounded-[5px] border border-[var(--ca-you-line)] bg-card px-2.5 py-1 text-[12px] font-semibold text-[var(--ca-you-text)] transition-colors hover:border-[var(--ca-you)]"
                >
                  Answer
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Failed */}
      {failedItems.length ? (
        <div className="flex flex-col gap-1.5 border-b border-border-hairline px-3 py-2.5">
          <SectionLabel count={failedItems.length} tone="late">
            Failed
          </SectionLabel>
          <ul className="flex flex-col gap-1">
            {failedItems.map((s) => (
              <li key={s.key} className="flex items-start gap-2">
                <span className="pt-[2px]">
                  <StateGlyph kind="stuck" />
                </span>
                <button
                  type="button"
                  className="min-w-0 flex-1 cursor-pointer text-left text-[12.5px] font-medium text-[var(--ca-stuck-text)] hover:underline"
                  onClick={() => (s.taskId ? openTask(s.taskId) : s.threadId ? navigate.toThread(s.threadId) : undefined)}
                >
                  {s.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Stalled */}
      {stalledItems.length ? (
        <div className="flex flex-col gap-1.5 border-b border-border-hairline px-3 py-2.5">
          <SectionLabel count={stalledItems.length} tone="late">
            Stalled
          </SectionLabel>
          <ul className="flex flex-col gap-1">
            {stalledItems.map((s) => (
              <li key={s.key} className="flex items-start gap-2">
                <span className="pt-[2px]">
                  <StateGlyph kind="stuck" />
                </span>
                <button
                  type="button"
                  className="min-w-0 flex-1 cursor-pointer text-left text-[12.5px] font-medium text-[var(--ca-stuck-text)] hover:underline"
                  onClick={() => (s.taskId ? openTask(s.taskId) : s.threadId ? navigate.toThread(s.threadId) : undefined)}
                >
                  {s.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {sections.map(({ title, count, waiting }) => (
        <div
          key={title}
          className={cn(
            "flex flex-col gap-2 px-3 py-2.5",
            recentDone.length > 0 && "border-b border-border-hairline",
          )}
        >
          <SectionLabel count={count} tone={waiting ? undefined : "run"}>
            {title}
          </SectionLabel>
          <div className="flex flex-col gap-2">
            {groups.map((grp) => {
              const jobs = grp.jobs.filter((j) => !j.overdue && !asked.has(j.taskId) && (j.waitingOn !== null) === waiting);
              return jobs.length ? <RunningGroup
                key={grp.key}
                name={grp.name}
                goal={grp.goal}
                jobs={jobs}
                now={now}
                onOpenLead={
                  grp.threadId ? () => navigate.toThread(grp.threadId as string) : () => navigate.toPluginPanel(PANEL_PATH)
                }
                onOpenTask={openTask}
              /> : null;
            })}
          </div>
        </div>
      ))}

      {/* Finished */}
      {recentDone.length > 0 ? (
        <div data-now-done-recently="" className="flex flex-col gap-1.5 px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold tracking-[-0.005em] text-foreground">
            <span>Finished · 24h</span>
            <span className="rounded-full bg-secondary px-1.5 py-0 text-[11px] font-medium leading-[17px] tabular-nums text-muted-foreground">
              {doneLast24hCount}
            </span>
          </div>
          <ul className="flex flex-col">
            {recentDone.slice(0, 2).map((d) => (
              <li key={d.taskId}>
                <button
                  type="button"
                  onClick={() => openTask(d.taskId)}
                  className="-mx-1.5 grid w-[calc(100%+0.75rem)] cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-[5px] px-1.5 py-[3px] text-left transition-colors hover:bg-state-hover @[460px]/now:grid-cols-[16px_minmax(0,1fr)_70px_10rem]"
                >
                  <StateGlyph kind="done" className="size-[13px]" />
                  <span className="min-w-0 truncate text-[12.5px] font-normal text-foreground">{d.title}</span>
                  <span className="hidden truncate text-[12px] text-muted-foreground @[460px]/now:block">
                    {d.member ? `@${d.member}` : ""}
                  </span>
                  <span className="shrink-0 text-right text-[12px] font-normal tabular-nums text-muted-foreground">
                    {clockPT(d.finishedAt, now)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Open goals with no jobs to list, including lead turns and pauses. */}
      {otherGoals.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border-hairline bg-[var(--ca-well)] px-3 py-1.5 text-[12px] text-muted-foreground">
          {otherGoals.map((g) => (
            <button
              key={g.key}
              type="button"
              onClick={() => (g.leadThreadId ? navigate.toThread(g.leadThreadId) : navigate.toPluginPanel(PANEL_PATH))}
              title={goalPauseDetail(g)}
              className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground"
            >
              <Dot tone={TONE_OF[g.state]} />
              <strong className="font-semibold text-foreground">{g.leadTitle}</strong>
              <span>{g.state}</span>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

const MAX_JOBS = 6;

function RunningGroup({
  name,
  goal,
  jobs,
  now,
  onOpenLead,
  onOpenTask,
}: {
  name: string;
  goal: AttentionGoal | null;
  jobs: AttentionJob[];
  now: number;
  onOpenLead: () => void;
  onOpenTask: (taskId: string) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? jobs : jobs.slice(0, MAX_JOBS);
  return (
    <div className="flex flex-col">
      <div className="flex items-baseline justify-between gap-2 pb-0.5">
        <button
          type="button"
          className="cursor-pointer text-[12.5px] font-semibold leading-4 text-foreground hover:underline"
          onClick={onOpenLead}
        >
          {name}
        </button>
        {goal?.updateLateMs ? (
          <span
            className="text-[11.5px] font-semibold tabular-nums text-[var(--ca-stuck-text)]"
            title={`Update ${longSpan(goal.updateLateMs)} late`}
          >
            stalled
          </span>
        ) : goal && ahead(goal.nextUpdateAt, now) ? (
          <span className="text-[11.5px] tabular-nums text-muted-foreground">
            next update by <Num strong>{clockPT(goal.nextUpdateAt, now)}</Num>
          </span>
        ) : null}
      </div>
      <ul className="flex flex-col">
        {shown.map((j) => {
          const finishText = jobFinish(j, now) || "running";
          const displayTitle = j.title || j.text;
          return (
            <li key={j.taskId}>
              <button
                type="button"
                onClick={() => onOpenTask(j.taskId)}
                // The longer description only; the title is on the row.
                title={j.text !== displayTitle ? j.text : undefined}
                className="-mx-1.5 grid w-[calc(100%+0.75rem)] cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-[5px] px-1.5 py-[3px] text-left transition-colors hover:bg-state-hover @[460px]/now:grid-cols-[16px_minmax(0,1fr)_70px_10rem]"
              >
                <StateGlyph
                  kind={j.overdue ? "stuck" : j.waitingOn !== null ? "next" : "run"}
                  pulse={!j.overdue && j.waitingOn === null}
                />
                <span className="min-w-0 truncate text-[12.5px] font-medium text-foreground">{displayTitle}</span>
                <span className="hidden truncate text-[12px] text-muted-foreground @[460px]/now:block">
                  {j.member ? `@${j.member}` : ""}
                </span>
                <span
                  // One column template for Running and Finished rows keeps @owner aligned; one line, never wrapped.
                  className={cn(
                    "shrink-0 truncate text-right text-[12px] tabular-nums",
                    j.overdue
                      ? "font-medium text-[var(--ca-stuck-text)]"
                      : j.waitingOn !== null
                        ? "text-muted-foreground"
                        : "font-semibold text-foreground",
                  )}
                >
                  {finishText}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {jobs.length > MAX_JOBS ? (
        <button
          type="button"
          className="mt-0.5 self-start cursor-pointer pl-5 text-[11.5px] font-medium text-muted-foreground hover:text-foreground hover:underline"
          onClick={() => setAll((v) => !v)}
        >
          {all ? "Show fewer" : `${jobs.length - MAX_JOBS} more`}
        </button>
      ) : null}
    </div>
  );
}
