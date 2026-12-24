// bbot — frontend entry.
//
// Surfaces: Tasks and Dashboard in the sidebar, a home-screen card,
// a thread Info section, and toasts.
import { EARLIER_PAGE, earlierTasksLabel, earlierTasksTooltip, taskReferences } from "./src/ui/plain";
import { RailHeader, SidebarRail } from "./src/ui/sidebar-rail";
import { DesignView } from "./src/ui/design-view";
import { FlowView } from "./src/ui/flow-view";
import { SITE_DASHBOARD_TABS } from "./src/ui/site-tabs";
import { BRAND_NAME } from "./src/site";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_InfoSection as InfoSection,
  experimental_THREAD_INFO_SECTION_GROUPS,
  useBbNavigate,
  type ExperimentalThreadInfoProps,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { type Goal, type Task, type TaskLink } from "./src/contract";
import {
  AnswerLinks,
  CONCEPT_A_VARS,
  Chip,
  Empty,
  ErrorLine,
  PANEL_PATH,
  AttentionPicture,
  StateChip,
  taskChip,
  StateGlyph,
  TaskActivityLine,
  roleLabel,
  taskTone,
  useAskChief,
  useBoardRpc,
  useLive,
  useViewNow,
  withoutIds,
  type UserQuestion,
  type UserAsks,
} from "./src/ui/common";
import { TaskDialog, showTaskDialog } from "./src/ui/task-dialog";
import {
  DoneColumnRow,
  DoneStripRow,
  OtherWorkCard,
  RunningJobs,
  TaskCard,
  ViewNow,
  taskTitle,
} from "./src/ui/task-card";
import { clockPT, goalPauseDetail, goalRow, partitionActiveTasks, pictureTimes, viewNow as viewNowOf } from "./src/ui/attention-words";
import { MapView, mapHeaderInfo } from "./src/ui/map-view";
import { STAGE_OF, taskLanes, type Lane, type Stage } from "./src/ui/task-lanes";
import { OverviewView } from "./src/ui/team-view";
import { QuietLeadTurns, mountQuietLeadTurns } from "./src/ui/quiet-lead-turns";
import {
  GoalStrip,
  NowCard,
  RowStatusSync,
  TeamRowLine,
  mountRowStatus,
  useAttention,
  useAttentionLive,
  useSidebarAttention,
} from "./src/ui/attention";
import type { Attention, AttentionGoal } from "./src/attention";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

type View = "tasks" | "overview";
const VIEWS: { id: View; label: string }[] = [
  { id: "tasks", label: "Tasks" },
  { id: "overview", label: "Overview" },
];

// ---------------------------------------------------------------- page

function DashboardPage() {
  // "How it works" answers how the team is designed to work and whether it does; "Messages" is
  // the message-level drill-down. Optional site tabs follow when configured.
  // Who runs which job, and on which model, is left to the sidebar and Tasks.
  return (
    <Tabs defaultValue="design" style={CONCEPT_A_VARS} className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--ca-page)]">
      <div className="shrink-0 border-b border-border-seam bg-card px-4 py-1.5">
        <TabsList aria-label="Agent dashboard">
          <TabsTrigger value="design">How it works</TabsTrigger>
          <TabsTrigger value="flow">Messages</TabsTrigger>
          {SITE_DASHBOARD_TABS.map((tab) => (
            <TabsTrigger key={tab.value} value={tab.value}>{tab.label}</TabsTrigger>
          ))}
        </TabsList>
      </div>
      {/* Only the visible tab subscribes to its board data. Each has its own scroll area. */}
      <TabsContent value="design" className="mt-0 min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1080px] p-4">
          <DesignView />
        </div>
      </TabsContent>
      <TabsContent value="flow" className="mt-0 min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1080px] p-4">
          <FlowView />
        </div>
      </TabsContent>
      {SITE_DASHBOARD_TABS.map((tab) => {
        const TabComponent = tab.Component;
        return (
          <TabsContent key={tab.value} value={tab.value} className="mt-0 min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto max-w-[1080px] p-4">
              <TabComponent />
            </div>
          </TabsContent>
        );
      })}
    </Tabs>
  );
}

function BoardPage({ subPath }: PluginNavPanelProps) {
  const rpc = useBoardRpc();
  const navigate = useBbNavigate();
  const askChief = useAskChief();
  const [view, setView] = useState<View>("tasks");
  const openTaskId = subPath ? decodeURIComponent(subPath.split("/")[0] ?? "") || null : null;
  // Each open remounts the dialog, so a task hidden after opening its thread shows again.
  const [openSeq, setOpenSeq] = useState(0);
  const openTask = (id: string) => {
    showTaskDialog();
    setOpenSeq((n) => n + 1);
    navigate.toPluginPanel(PANEL_PATH, { subPath: id });
  };
  const closeTask = () => navigate.toPluginPanel(PANEL_PATH, { subPath: "", replace: true });

  const board = useLive(() => rpc.call("board", { includeArchived: false, compact: true }), []);
  const attention = useAttentionLive();
  // Finish times expire on the viewer's clock, without waiting for a refetch.
  const viewNow = useViewNow(pictureTimes(attention.data), attention.data?.now ?? 0);
  const jobs = useMemo(
    () =>
      new Map(
        [...(attention.data?.chief.running ?? []), ...(attention.data?.goals.flatMap((g) => g.running) ?? [])].map((j) => [
          j.taskId,
          j.expectedAt !== null && j.expectedAt <= viewNow ? { ...j, expectedAt: null } : j,
        ]),
      ),
    [attention.data, viewNow],
  );
  const { asks, goalAsks, loose } = useMemo(() => {
    const asks: UserAsks = new Map();
    const goalAsks = new Map<string, UserQuestion[]>();
    const loose: UserQuestion[] = [];
    const visible = new Set(board.data?.tasks.filter((t) => t.kind === "task" && t.status !== "cancelled").map((t) => t.id));
    const openGoals = new Set(board.data?.goals.filter((g) => g.status === "open").map((g) => `g${g.id}`));
    const resolve = taskReferences(board.data?.tasks ?? []);
    for (const a of attention.data?.asks ?? []) {
      const q: UserQuestion = {
        text: resolve(a.text),
        place: { key: a.threadId ?? "chief", label: withoutIds(a.place), threadId: a.threadId },
        since: a.since,
      };
      if (a.taskId && visible.has(a.taskId)) asks.set(a.taskId, [...(asks.get(a.taskId) ?? []), q]);
      else if (a.goalKey && openGoals.has(a.goalKey)) goalAsks.set(a.goalKey, [...(goalAsks.get(a.goalKey) ?? []), q]);
      else loose.push(q);
    }
    return { asks, goalAsks, loose };
  }, [attention.data, board.data]);

  return (
    <ViewNow.Provider value={viewNow}>
      <AttentionPicture.Provider value={attention.data}>
      <RunningJobs.Provider value={jobs}>
        <div style={CONCEPT_A_VARS} className="flex h-full min-h-0 flex-1 flex-col bg-card">
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-seam bg-card px-4">
            <nav className="flex h-full items-center gap-[18px]" aria-label="Views">
              {VIEWS.map((v) => {
                const active = view === v.id;
                return (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setView(v.id)}
                    className={cn(
                      "relative flex h-full cursor-pointer items-center text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--ca-slate)]",
                      active ? "font-semibold text-foreground" : "font-medium text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {v.label}
                    {active ? <span className="absolute inset-x-0 bottom-[-1px] h-[2px] bg-foreground" /> : null}
                  </button>
                );
              })}
            </nav>
            <button
              type="button"
              onClick={askChief}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[13px] font-medium text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--ca-slate)]"
            >
              <span>Talk to Chief</span>
              <span aria-hidden>↗</span>
            </button>
          </div>
          <div key={view} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {view === "tasks" ? (
              <TasksView
                data={attention.data || attention.error ? board.data : null}
                attention={attention.data}
                error={board.error ?? attention.error}
                asks={asks}
                goalAsks={goalAsks}
                loose={loose}
                onOpenTask={openTask}
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--ca-page)]">
                <OverviewView board={board} attention={attention.data} onOpenTask={openTask} />
              </div>
            )}
          </div>
          <TaskDialog
            key={openSeq}
            taskId={openTaskId}
            asks={asks}
            allTasks={board.data?.tasks}
            goals={board.data?.goals}
            onClose={closeTask}
            onOpenTask={openTask}
          />
        </div>
      </RunningJobs.Provider>
      </AttentionPicture.Provider>
    </ViewNow.Provider>
  );
}

// ---------------------------------------------------------------- tasks, by goal
//
// Framed white goal cards on a soft off-white canvas. Open goals with work come first,
// then quiet goals in a 2-column summary grid, then Other work in a 3-column outcome grid,
// then a compact Finished goals bar. Questions live once on their task card.

function TasksView({
  data,
  attention,
  error,
  asks,
  goalAsks,
  loose,
  onOpenTask,
}: {
  data: { tasks: Task[]; goals: Goal[]; links: TaskLink[]; chief: { threadId: string | null } } | null;
  attention: Attention | null;
  error: string | null;
  asks: UserAsks;
  goalAsks: ReadonlyMap<string, UserQuestion[]>;
  loose: UserQuestion[];
  onOpenTask: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [showFinished, setShowFinished] = useState(false);
  const [expandedQuiet, setExpandedQuiet] = useState<ReadonlySet<string>>(() => new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const now = useContext(ViewNow);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const { current, finished } = useMemo(
    () =>
      data
        ? taskLanes(data, query, (t) => taskTone(t, asks) === "you" || Boolean(t.goalId && goalAsks.has(`g${t.goalId}`)))
        : { current: [], finished: [] },
    [data, query, asks, goalAsks],
  );

  const attentionByGoal = useMemo(() => {
    const m = new Map<string, AttentionGoal>();
    for (const g of attention?.goals ?? []) m.set(g.key, g);
    return m;
  }, [attention]);

  const searching = Boolean(query.trim());

  const { activeGoals, quietGoals, doneOther } = useMemo(() => {
    const activeGoals: Lane[] = [];
    const quietGoals: Lane[] = [];
    let doneOther: Lane | null = null;
    for (const l of current) {
      if (!l.goal && !l.tasks.length) continue;
      const hasOpen = l.tasks.some((t) => t.status !== "done");
      const hasAsk = l.tasks.some((t) => asks.has(t.id)) || Boolean(l.goal && goalAsks.has(`g${l.goal.id}`));
      if (!l.goal) {
        if (hasOpen || hasAsk || searching) activeGoals.push(l);
        else doneOther = l;
      } else if (hasOpen || hasAsk || searching || expandedQuiet.has(l.key)) {
        activeGoals.push(l);
      } else {
        quietGoals.push(l);
      }
    }
    // Sort goals needing the user above other active goals.
    activeGoals.sort((a, b) => {
      const aYou = Number(a.tasks.some((t) => asks.has(t.id)) || Boolean(a.goal && goalAsks.has(`g${a.goal.id}`)));
      const bYou = Number(b.tasks.some((t) => asks.has(t.id)) || Boolean(b.goal && goalAsks.has(`g${b.goal.id}`)));
      return bYou - aYou;
    });
    return { activeGoals, quietGoals, doneOther };
  }, [current, asks, goalAsks, searching, expandedQuiet]);

  const askIds = useMemo(() => new Set(asks.keys()), [asks]);
  const fleet = useMemo(
    () => (data ? partitionActiveTasks(data.tasks, attention, "all", now, askIds) : null),
    [data, attention, now, askIds],
  );

  if (!data) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--ca-page)] px-4 py-6">
        {error ? <ErrorLine error={error} /> : <Empty>Loading tasks…</Empty>}
      </div>
    );
  }

  const totalAsks = attention?.asks.length ?? 0;
  const failedCount = (attention?.stuck ?? []).filter((s) => s.kind === "errored").length;
  const stalledCount = (attention?.stuck ?? []).filter((s) => s.kind !== "errored").length;
  const runningCount = attention ? attention.runningCount : (fleet?.running.length ?? 0);
  const checkingCount = fleet?.checking.length ?? 0;
  const nextResultAt = fleet?.nextFinishAt ?? null;

  const toggleQuiet = (key: string) =>
    setExpandedQuiet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const renderLane = (l: Lane, opts?: { fromQuiet?: boolean }) => (
    <LaneCard
      key={l.key}
      lane={l}
      attention={attention}
      attentionGoal={l.goal ? attentionByGoal.get(`g${l.goal.id}`) ?? null : null}
      goalQuestions={l.goal ? goalAsks.get(`g${l.goal.id}`) ?? [] : []}
      searching={searching}
      links={data.links}
      asks={asks}
      allTasks={data.tasks}
      goals={data.goals}
      onOpenTask={onOpenTask}
      onCollapseQuiet={opts?.fromQuiet ? () => toggleQuiet(l.key) : undefined}
    />
  );

  return (
    <div className="@container/board group/board flex min-h-0 flex-1 flex-col">
      {/* Utility bar: search, live fleet counts, and key for the lines drawn on open maps */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border-seam bg-card px-4 py-2">
        <div className="relative flex min-w-[160px] max-w-[260px] flex-1 items-center">
          <Icon
            name="Search"
            className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={searchRef}
            className="h-7 rounded-[6px] border-[var(--ca-card-line)] bg-card pl-7 pr-7 text-[12.5px] text-foreground placeholder:text-muted-foreground focus-visible:border-[var(--ca-slate)] focus-visible:ring-0"
            aria-label="Filter tasks"
            placeholder="Find a task, goal or owner"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                searchRef.current?.blur();
              }
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => setQuery("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer rounded-[4px] p-0.5 text-muted-foreground hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          ) : (
            <kbd
              aria-hidden
              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-[3px] border border-border bg-surface-recessed px-[5px] text-[11px] leading-[15px] text-muted-foreground"
            >
              /
            </kbd>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12.5px] tabular-nums text-muted-foreground">
          {totalAsks > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--ca-you-line)] bg-[var(--ca-you-fill)] px-2.5 py-[2px] text-[12px] font-semibold text-[var(--ca-you-text)]">
              <StateGlyph kind="you" />
              {totalAsks} needs you
            </span>
          ) : null}
          {failedCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-2.5 py-[2px] text-[12px] font-semibold text-[var(--ca-stuck-text)]">
              <StateGlyph kind="stuck" />
              {failedCount} failed
            </span>
          ) : null}
          {stalledCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-2.5 py-[2px] text-[12px] font-semibold text-[var(--ca-stuck-text)]">
              <StateGlyph kind="stuck" />
              {stalledCount} stalled
            </span>
          ) : null}
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-[2px] text-[12px]",
              runningCount > 0
                ? "bg-[var(--ca-run-fill)] font-semibold text-[var(--ca-run-text)]"
                : "bg-surface-recessed font-medium text-muted-foreground",
            )}
          >
            <StateGlyph kind={runningCount > 0 ? "run" : "quiet"} pulse={runningCount > 0} />
            {runningCount} running
          </span>
          {attention && attention.waitingCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-recessed px-2.5 py-[2px] text-[12px] font-medium">
              <StateGlyph kind="next" />
              {attention.waitingCount} waiting
            </span>
          ) : null}
          {checkingCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-recessed px-2.5 py-[2px] text-[12px] font-medium text-foreground">
              <StateGlyph kind="quiet" />
              {checkingCount} in review
            </span>
          ) : null}
          {nextResultAt !== null ? (
            <span className="hidden items-center gap-1 whitespace-nowrap @[480px]/board:inline-flex">
              Next result <strong className="font-semibold text-foreground">{fleet?.nextFinishText}</strong>
            </span>
          ) : null}
        </div>

        <div
          aria-label="Map line legend"
          className="ml-auto hidden items-center gap-3.5 text-[12px] text-muted-foreground @[820px]/board:group-has-[[data-map-line]]/board:flex"
        >
          <span className="hidden group-has-[[data-map-line=needs]]/board:inline-flex items-center gap-1.5">
            <svg width="20" height="8" aria-hidden>
              <line x1="0" y1="4" x2="14" y2="4" stroke="var(--ca-edge)" strokeWidth="1.4" />
              <polygon points="14,1.5 19.5,4 14,6.5" fill="var(--ca-edge)" />
            </svg>
            needed by
          </span>
          <span className="hidden group-has-[[data-map-line=feeds]]/board:inline-flex items-center gap-1.5">
            <svg width="20" height="8" aria-hidden>
              <line x1="0" y1="4" x2="14" y2="4" stroke="var(--ca-edge)" strokeWidth="1.4" strokeDasharray="4 2.5" />
              <polygon points="14,1.5 19.5,4 14,6.5" fill="var(--ca-edge)" />
            </svg>
            used or replaced by
          </span>
          <span className="hidden group-has-[[data-map-line=related]]/board:inline-flex items-center gap-1.5">
            <svg width="18" height="8" aria-hidden>
              <line x1="0" y1="4" x2="17" y2="4" stroke="var(--ca-edge)" strokeWidth="1.4" strokeDasharray="1.8 2.8" />
            </svg>
            related
          </span>
        </div>
      </div>

      {/* Scrollable board canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--ca-page)] px-4 py-3">
        <div className="mx-auto flex w-full flex-col gap-2.5">
          <ErrorLine error={error} />
          {loose.length > 0 ? <Questions items={loose} onOpenTask={onOpenTask} /> : null}
          {!activeGoals.length && !quietGoals.length && !doneOther && !finished.length ? (
            <Empty>{query ? "No matches. Try another name." : "Ask the Chief to add a task."}</Empty>
          ) : null}

          {activeGoals.map((l) => renderLane(l, { fromQuiet: Boolean(l.goal && expandedQuiet.has(l.key)) }))}

          {/* Quiet open goals sit above Other work in a 2-column summary grid */}
          {quietGoals.length > 0 ? (
            <div className="grid grid-cols-1 gap-2.5 @[680px]/board:grid-cols-2" data-quiet-goals="">
              {quietGoals.map((l) => (
                <QuietGoalTile
                  key={l.key}
                  lane={l}
                  attention={attention}
                  attentionGoal={l.goal ? attentionByGoal.get(`g${l.goal.id}`) ?? null : null}
                  onExpand={() => toggleQuiet(l.key)}
                />
              ))}
            </div>
          ) : null}

          {/* Done-only Other work: 3-column readable outcome cards */}
          {doneOther ? (
            <OtherWorkDoneCard lane={doneOther} onOpenTask={onOpenTask} />
          ) : null}

          {/* Compact Finished goals bar with inline summary */}
          {finished.length > 0 ? (
            <section className="flex flex-col gap-2">
              <button
                type="button"
                aria-expanded={showFinished || searching}
                disabled={searching}
                onClick={() => setShowFinished((v) => !v)}
                className="flex min-h-[40px] w-full cursor-pointer flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2 text-left text-[12.5px] text-muted-foreground transition-colors hover:border-[var(--ca-slate)] focus-visible:outline-none focus-visible:border-[var(--ca-slate)] disabled:cursor-default"
              >
                <Icon
                  name={showFinished || searching ? "ChevronDown" : "ChevronRight"}
                  fallback="ChevronRight"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="text-[13.5px] font-semibold text-foreground">Finished goals</span>
                <span className="rounded-full bg-surface-recessed px-2 py-0 text-[11.5px] font-semibold leading-[18px] tabular-nums text-muted-foreground">
                  {finished.length}
                </span>
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] text-muted-foreground">
                  {finished.map((l, idx) => {
                    const g = l.goal!;
                    const name = withoutIds(g.title ?? g.text);
                    const how = g.status === "met" ? "finished" : "dropped";
                    const latest = l.tasks.reduce((max, t) => Math.max(max, t.finishedAt ?? t.updatedAt), g.updatedAt ?? 0);
                    return (
                      <span key={l.key} className="inline-flex items-baseline gap-1">
                        {idx > 0 ? <span aria-hidden>·</span> : null}
                        <strong className="font-semibold text-[var(--ca-done-ink)]">{name}</strong>
                        <span>
                          {how}
                          {latest ? ` ${clockPT(latest, now)}` : ""}
                        </span>
                      </span>
                    );
                  })}
                </span>
              </button>
              {showFinished || searching ? (
                <div className="flex flex-col gap-2.5">{finished.map((l) => renderLane(l))}</div>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const DEFAULT_DONE_LIMIT = 6;

function GoalStatePill({ state, title }: { state: "failed" | "stalled" | "idle" | "running" | "waiting"; title?: string }) {
  if (state === "failed" || state === "stalled") {
    return (
      <span
        title={title}
        className="inline-flex items-center gap-1 rounded-full border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-2 py-0 text-[11.5px] font-semibold leading-[18px] text-[var(--ca-stuck-text)]"
      >
        <StateGlyph kind="stuck" className="size-3" />
        {state}
      </span>
    );
  }
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-full bg-surface-recessed px-2 py-0 text-[11.5px] font-medium leading-[18px] text-muted-foreground"
    >
      <StateGlyph kind={state === "running" ? "run" : state === "waiting" ? "next" : "quiet"} className="size-3" />
      {state}
    </span>
  );
}

function QuietGoalTile({
  lane,
  attention,
  attentionGoal,
  onExpand,
}: {
  lane: Lane;
  attention: Attention | null;
  attentionGoal: AttentionGoal | null;
  onExpand: () => void;
}) {
  const now = useContext(ViewNow);
  const g = lane.goal!;
  const name = withoutIds(g.title ?? g.text);
  const done = lane.tasks.filter((t) => t.status === "done").sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));
  const last = done[0] ?? null;
  const state = attentionGoal?.state;
  const pillState = state === "failed" || state === "stalled" || state === "running" || state === "waiting"
    ? state : g.leadWaitReason && !g.userHoldReason ? "waiting" : "idle";
  const pillTitle = attentionGoal && attention
    ? goalRow(attentionGoal, attention, now).detail
    : goalPauseDetail({
        hold: g.userHoldReason && withoutIds(g.userHoldReason),
        leadWaitReason: g.leadWaitReason && withoutIds(g.leadWaitReason),
      });

  return (
    <button
      type="button"
      onClick={onExpand}
      className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2 text-left transition-colors hover:border-[var(--ca-slate)] focus-visible:outline-none focus-visible:border-[var(--ca-slate)]"
    >
      <Icon name="ChevronRight" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px]">
          <span className="text-[13.5px] font-semibold text-foreground">{name}</span>
          <GoalStatePill state={pillState} title={pillTitle} />
          <span className="inline-flex items-center gap-1 tabular-nums text-muted-foreground">
            <span className="size-1.5 rounded-full bg-[var(--ca-done-icon)]" />
            <strong className="font-semibold text-foreground">{done.length}</strong> finished
          </span>
        </div>
        {last ? (
          <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[12px] leading-[17px] text-muted-foreground">
            <span className="shrink-0 tabular-nums">Last result {clockPT(last.finishedAt ?? last.updatedAt, now)}</span>
            <span className="min-w-0 flex-1 truncate text-[var(--ca-done-ink)]">{taskTitle(last)}</span>
          </div>
        ) : (
          <div className="mt-0.5 text-[12px] leading-[17px] text-muted-foreground">No tasks yet</div>
        )}
      </div>
    </button>
  );
}

function OtherWorkDoneCard({ lane, onOpenTask }: { lane: Lane; onOpenTask: (id: string) => void }) {
  const [expanded, setExpanded] = useState(true);
  const [limit, setLimit] = useState(DEFAULT_DONE_LIMIT);
  const done = useMemo(
    () => lane.tasks.filter((t) => t.status === "done").sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt)),
    [lane.tasks],
  );
  const remaining = Math.max(0, done.length - limit);

  return (
    <section className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
      <header className="flex min-h-[40px] flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border-hairline px-3 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex cursor-pointer items-center gap-1.5 text-left text-[14px] font-semibold tracking-[-0.01em] text-foreground focus-visible:outline-none focus-visible:underline"
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0 text-muted-foreground" />
          <span>Other work</span>
        </button>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] tabular-nums text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-[var(--ca-done-icon)]" />
            <strong className="font-semibold text-foreground">{done.length}</strong> finished
          </span>
        </div>
        {expanded && done.length > DEFAULT_DONE_LIMIT ? (
          <div className="ml-auto flex items-center gap-2 text-[12px] tabular-nums">
            {limit > DEFAULT_DONE_LIMIT ? (
              <button
                type="button"
                onClick={() => setLimit(DEFAULT_DONE_LIMIT)}
                className="cursor-pointer font-medium text-muted-foreground hover:text-foreground"
              >
                Show fewer
              </button>
            ) : null}
            {remaining > 0 ? (
              <button
                type="button"
                title={earlierTasksTooltip(remaining, EARLIER_PAGE)}
                onClick={() => setLimit(n => n + EARLIER_PAGE)}
                className="cursor-pointer font-medium text-foreground hover:underline"
              >
                {earlierTasksLabel(remaining)} ›
              </button>
            ) : null}
          </div>
        ) : null}
      </header>
      {expanded ? (
        <div className="grid grid-cols-1 gap-2 p-3 @[560px]/board:grid-cols-2 @[820px]/board:grid-cols-3">
          {done.slice(0, limit).map((t) => (
            <OtherWorkCard key={t.id} task={t} onOpen={() => onOpenTask(t.id)} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function LaneCard({
  lane,
  attention,
  attentionGoal,
  goalQuestions,
  links,
  asks,
  allTasks,
  goals,
  onOpenTask,
  searching,
  onCollapseQuiet,
}: {
  lane: Lane;
  attention: Attention | null;
  attentionGoal: AttentionGoal | null;
  goalQuestions: UserQuestion[];
  links: TaskLink[];
  asks: UserAsks;
  allTasks: Task[];
  goals: Goal[];
  onOpenTask: (id: string) => void;
  searching: boolean;
  onCollapseQuiet?: () => void;
}) {
  const o = lane.goal;
  const [tab, setTab] = useState<"map" | "columns">(o ? "map" : "columns");
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [showAllMap, setShowAllMap] = useState(false);
  const [limit, setLimit] = useState(DEFAULT_DONE_LIMIT);
  const [stackedInfo, setStackedInfo] = useState<{ stacked: boolean; strip: Task[] }>({
    stacked: false,
    strip: [],
  });
  const viewNow = useContext(ViewNow);

  const handleStackedChange = useCallback((stacked: boolean, strip: Task[]) => {
    setStackedInfo((prev) =>
      prev.stacked === stacked &&
      prev.strip.length === strip.length &&
      prev.strip.every((t, i) => t.id === strip[i]?.id)
        ? prev
        : { stacked, strip },
    );
  }, []);

  const waiting = lane.tasks.filter((t) => asks.has(t.id));
  const askIds = useMemo(() => new Set(asks.keys()), [asks]);
  const {
    running,
    waiting: longWaits,
    checking,
    blocked,
    nextFinishAt,
    nextFinishText,
    waitPhrase,
  } = useMemo(
    () => partitionActiveTasks(lane.tasks, attention, o ? o.id : null, viewNow, askIds),
    [lane.tasks, attention, o, viewNow, askIds],
  );
  const stages = useMemo(() => {
    const active = new Set([...running, ...longWaits].map((t) => t.id));
    const stage = (s: Stage) => lane.tasks.filter((t) => (active.has(t.id) ? "now" : STAGE_OF[t.status]) === s);
    return {
      now: stage("now").sort((a, b) => Number(asks.has(b.id)) - Number(asks.has(a.id)) || b.updatedAt - a.updatedAt),
      next: stage("next").sort((a, b) => Number(b.status === "ready") - Number(a.status === "ready") || a.createdAt - b.createdAt),
      done: stage("done").sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)),
    };
  }, [lane, asks, running, longWaits]);
  const { now, next, done } = stages;
  const activeCount = running.length + checking.length;

  const total = lane.tasks.length;
  const needsYouCount = waiting.length + goalQuestions.length;
  const open = needsYouCount > 0 || searching || (expanded ?? true);
  const name = o ? withoutIds(o.title ?? o.text) : "Other work";
  const hasYou = needsYouCount > 0 || (attentionGoal?.askCount ?? 0) > 0;
  const onlyBacklog = next.length > 0 && next.every((t) => t.status === "backlog");

  const mapShowAll = stackedInfo.stacked ? false : showAllMap;
  const mapInfo = useMemo(
    () => (open && tab === "map" && o ? mapHeaderInfo(lane.tasks, links, mapShowAll) : null),
    [open, tab, o, lane.tasks, links, mapShowAll],
  );

  // In stacked mode the map reports the full strip (folded finished cards plus hidden earlier ones).
  // The map's own layout never depends on this value, so expanding cannot oscillate.
  const stripTasks = useMemo(() => {
    if (!mapInfo) return [];
    return stackedInfo.stacked ? stackedInfo.strip : mapInfo.hiddenTasks;
  }, [mapInfo, stackedInfo]);

  const totalForBar = Math.max(1, total);
  const segYou = (Math.min(total, needsYouCount) / totalForBar) * 100;
  const segStuck = (blocked.length / totalForBar) * 100;
  const segRun = (activeCount / totalForBar) * 100;
  const segNext = ((next.length + longWaits.length) / totalForBar) * 100;
  const segDone = (done.length / totalForBar) * 100;

  return (
    <section
      data-goal-frame={lane.key}
      className={cn(
        "@container/goal min-w-0 overflow-hidden rounded-[8px] border bg-card",
        hasYou
          ? "border-[var(--ca-you-line)]"
          : "border-[var(--ca-frame)]",
      )}
    >
      <header className="flex min-h-[40px] flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border-hairline px-3 py-1.5">
        <button
          type="button"
          disabled={needsYouCount > 0 || searching}
          aria-expanded={open}
          onClick={() => {
            if (onCollapseQuiet && open) onCollapseQuiet();
            else setExpanded(!open);
          }}
          className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left text-[14px] font-semibold tracking-[-0.01em] text-foreground focus-visible:outline-none focus-visible:underline disabled:cursor-default"
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{name}</span>
        </button>

        {o && o.status !== "open" ? <Chip>{o.status === "met" ? "finished" : "dropped"}</Chip> : null}
        {o &&
        o.status === "open" &&
        attentionGoal &&
        (attentionGoal.state === "failed" ||
          attentionGoal.state === "stalled" ||
          (!attentionGoal.running.length && (attentionGoal.state === "running" || attentionGoal.state === "waiting")) ||
          attentionGoal.state === "idle") ? (
          <GoalStatePill
            state={attentionGoal.state}
            title={
              attention
                ? goalRow(attentionGoal, attention, viewNow).detail
                : goalPauseDetail(attentionGoal)
            }
          />
        ) : null}

        {total > 0 ? (
          <div
            aria-hidden
            className="hidden h-[6px] w-[72px] shrink-0 overflow-hidden rounded-[3px] bg-surface-recessed @[680px]/goal:flex"
          >
            {/* Open work never rounds away: each non-empty open segment is at least 4 px; finished work gives way. */}
            {segYou > 0 ? <span className="shrink-0" style={{ width: `${segYou}%`, minWidth: 4, background: "var(--ca-you)" }} /> : null}
            {segStuck > 0 ? <span className="shrink-0" style={{ width: `${segStuck}%`, minWidth: 4, background: "var(--ca-stuck)" }} /> : null}
            {segRun > 0 ? <span className="shrink-0" style={{ width: `${segRun}%`, minWidth: 4, background: "var(--ca-run)" }} /> : null}
            {segNext > 0 ? <span className="shrink-0" style={{ width: `${segNext}%`, minWidth: 4, background: "var(--ca-next)" }} /> : null}
            {segDone > 0 ? (
              <span className="min-w-0" style={{ width: `${segDone}%`, background: "color-mix(in srgb, var(--subtle-foreground) 45%, var(--border))" }} />
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12.5px] tabular-nums text-muted-foreground">
          {needsYouCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-[var(--ca-you-text)]">
              <span className="size-1.5 rounded-full bg-[var(--ca-you)]" />
              <strong className="font-semibold">{needsYouCount}</strong> needs you
            </span>
          ) : null}
          {blocked.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-[var(--ca-stuck-text)]">
              <span className="size-1.5 rounded-full bg-[var(--ca-stuck)]" />
              <strong className="font-semibold">{blocked.length}</strong> blocked
            </span>
          ) : null}
          {running.length > 0 ? (
            <span className="inline-flex items-center gap-1">
              <span className="size-1.5 rounded-full bg-[var(--ca-run)]" />
              <strong className="font-semibold text-foreground">{running.length}</strong> running
            </span>
          ) : null}
          {longWaits.length > 0 ? (
            <span className="inline-flex items-center gap-1">
              <span className="size-1.5 rounded-full bg-[var(--ca-next)]" />
              <strong className="font-semibold text-foreground">{longWaits.length}</strong> waiting
            </span>
          ) : null}
          {checking.length > 0 ? (
            <span className="inline-flex items-center gap-1">
              <span className="size-1.5 rounded-full bg-subtle-foreground" />
              <strong className="font-semibold text-foreground">{checking.length}</strong> in review
            </span>
          ) : null}
          {next.length > 0 ? (
            <span className="inline-flex items-center gap-1">
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  onlyBacklog ? "border border-[var(--ca-next)] bg-transparent" : "bg-[var(--ca-next)]",
                )}
              />
              <strong className="font-semibold text-foreground">{next.length}</strong>{" "}
              {onlyBacklog ? "planned" : "up next"}
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-[var(--ca-done-icon)]" />
            <strong className="font-semibold text-foreground">{done.length}</strong> finished
          </span>
          {nextFinishAt !== null ? (
            <span className="hidden items-center gap-2 @[680px]/goal:inline-flex">
              <span aria-hidden className="text-border">
                |
              </span>
              <span>
                Next result <strong className="font-semibold text-foreground">{nextFinishText}</strong>
              </span>
            </span>
          ) : waitPhrase?.startsWith("waiting on ") ? (
            <span className="hidden items-center gap-2 @[680px]/goal:inline-flex">
              <span aria-hidden className="text-border">
                |
              </span>
              <span>{waitPhrase}</span>
            </span>
          ) : null}
        </div>

        {open && total > 0 && o ? (
          <div
            role="group"
            aria-label="View mode"
            className="ml-auto inline-flex shrink-0 rounded-[6px] bg-surface-recessed p-[2px]"
          >
            {(["map", "columns"] as const).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={tab === k}
                onClick={() => setTab(k)}
                className={cn(
                  "flex cursor-pointer items-center gap-1 rounded-[5px] border px-2 py-[2px] text-[12px] leading-4 transition-colors focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring",
                  tab === k
                    ? "border-[var(--ca-frame)] bg-card font-semibold text-foreground"
                    : "border-transparent font-medium text-muted-foreground hover:text-foreground",
                )}
              >
                {k === "map" ? (
                  <Icon name="Workflow" className="size-3" />
                ) : (
                  <svg aria-hidden width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                    <rect x="1.5" y="2" width="13" height="12" rx="2" />
                    <path d="M6 2v12m4-12v12" />
                  </svg>
                )}
                <span>{k === "map" ? "Map" : "Columns"}</span>
              </button>
            ))}
          </div>
        ) : null}
      </header>

      {open ? (
        <>
          {goalQuestions.length > 0 ? (
            <div className="border-b border-[var(--ca-you-line)] bg-[var(--ca-you-fill)] px-3 py-2">
              <Questions items={goalQuestions} compact onOpenTask={onOpenTask} />
            </div>
          ) : null}
          <div className="p-3">
            {!total ? (
              <p className="text-[12.5px] text-muted-foreground">No tasks yet.</p>
            ) : tab === "map" && o ? (
              <MapView
                tasks={lane.tasks}
                links={links}
                asks={asks}
                allTasks={allTasks}
                goals={goals}
                showAll={showAllMap}
                onOpenTask={onOpenTask}
                onStackedChange={handleStackedChange}
              />
            ) : (
              <div
                // Empty Up next and Now columns collapse, and wells hug their cards (no tall blank wells).
                className={cn(
                  "grid grid-cols-1 items-start gap-2.5",
                  next.length > 0 && now.length > 0
                    ? "@[780px]/goal:grid-cols-[1fr_1fr_1.15fr]"
                    : next.length > 0 || now.length > 0
                      ? "@[680px]/goal:grid-cols-[1fr_1.15fr]"
                      : null,
                )}
                data-columns={[next.length > 0, now.length > 0, true].filter(Boolean).length}
              >
                {next.length > 0 ? (
                  <div className="flex min-w-0 flex-col gap-1.5 rounded-[7px] border border-border-hairline bg-[var(--ca-well)] p-1.5">
                    <div className="flex items-center gap-1.5 px-1 pt-0.5 text-[12px] font-semibold text-foreground">
                      <StateGlyph kind={onlyBacklog ? "notstarted" : "next"} />
                      <span>{onlyBacklog ? "Planned" : "Up next"}</span>
                      <span className="font-normal tabular-nums text-muted-foreground">{next.length}</span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {next.map((t) => (
                        <TaskCard key={t.id} task={t} asks={asks} onOpen={() => onOpenTask(t.id)} />
                      ))}
                    </div>
                  </div>
                ) : null}

                {now.length > 0 ? (
                  <div className="flex min-w-0 flex-col gap-1.5 rounded-[7px] border border-border-hairline bg-[var(--ca-well)] p-1.5">
                    <div className="flex items-center gap-1.5 px-1 pt-0.5 text-[12px] font-semibold text-foreground">
                      <StateGlyph kind="run" pulse={running.length > 0} />
                      <span>Now</span>
                      <span className="font-normal tabular-nums text-muted-foreground">{now.length}</span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {now.map((t) => (
                        <TaskCard key={t.id} task={t} asks={asks} onOpen={() => onOpenTask(t.id)} />
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="flex min-w-0 flex-col gap-1.5 rounded-[7px] border border-border-hairline bg-[var(--ca-well)] p-1.5">
                  <div className="flex items-center gap-1.5 px-1 pt-0.5 text-[12px] font-semibold text-foreground">
                    <StateGlyph kind="done" />
                    <span>Finished</span>
                    <span className="font-normal tabular-nums text-muted-foreground">{done.length}</span>
                  </div>
                  {done.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {done.slice(0, limit).map((t) => (
                        <DoneColumnRow key={t.id} task={t} onOpen={() => onOpenTask(t.id)} />
                      ))}
                      {done.length > DEFAULT_DONE_LIMIT ? (
                        <div className="flex items-center justify-between px-1 pt-0.5 text-[12px] tabular-nums">
                          {limit < done.length ? (
                            <button
                              type="button"
                              title={earlierTasksTooltip(done.length - limit, EARLIER_PAGE)}
                              onClick={() => setLimit(n => n + EARLIER_PAGE)}
                              className="cursor-pointer font-medium text-foreground hover:underline"
                            >
                              {earlierTasksLabel(done.length - limit)} ›
                            </button>
                          ) : (
                            <span />
                          )}
                          {limit > DEFAULT_DONE_LIMIT ? (
                            <button
                              type="button"
                              onClick={() => setLimit(DEFAULT_DONE_LIMIT)}
                              className="cursor-pointer font-medium text-muted-foreground hover:text-foreground"
                            >
                              Show fewer
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p className="px-1 py-2 text-[12px] text-muted-foreground">No results yet</p>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Finished-earlier strip at the bottom of Map-view goal frames */}
          {tab === "map" && o && (stripTasks.length > 0 || showAllMap) ? (
            <div
              data-finished-earlier=""
              className="flex flex-col gap-1.5 border-t border-border-hairline bg-[var(--ca-well)] px-3 py-2 @[680px]/goal:flex-row @[680px]/goal:items-start @[680px]/goal:gap-3"
            >
              <div className="flex shrink-0 items-center gap-1.5 pt-[3px] text-[12.5px] whitespace-nowrap">
                <span className="font-semibold text-foreground">Finished</span>
                <span className="tabular-nums text-muted-foreground">{stripTasks.length || done.length}</span>
                <button
                  type="button"
                  aria-expanded={showAllMap}
                  title={showAllMap ? "Hide earlier tasks" : earlierTasksTooltip(stripTasks.length)}
                  onClick={() => setShowAllMap((v) => !v)}
                  className="ml-auto cursor-pointer text-[12px] font-medium text-foreground hover:underline @[680px]/goal:hidden"
                >
                  {showAllMap ? "Hide earlier" : `Show all ${stripTasks.length} ›`}
                </button>
              </div>
              {!showAllMap ? (
                <div className="grid min-w-0 flex-1 grid-cols-1 gap-x-3 gap-y-0.5 @[680px]/goal:grid-cols-2">
                  {stripTasks.slice(0, 4).map((t, idx) => (
                    <div key={t.id} className={idx === 3 ? "hidden @[680px]/goal:block" : undefined}>
                      <DoneStripRow task={t} onOpen={() => onOpenTask(t.id)} />
                    </div>
                  ))}
                </div>
              ) : stackedInfo.stacked ? (
                <div className="grid min-w-0 flex-1 grid-cols-1 gap-y-0.5" data-done-strip-expanded="">
                  {stripTasks.map((t) => (
                    <DoneStripRow key={t.id} task={t} onOpen={() => onOpenTask(t.id)} />
                  ))}
                </div>
              ) : (
                <div className="min-w-0 flex-1 pt-[3px] text-[12px] text-muted-foreground">
                  All finished tasks are on the map.
                </div>
              )}
              <button
                type="button"
                aria-expanded={showAllMap}
                title={showAllMap ? "Hide earlier tasks" : earlierTasksTooltip(stripTasks.length)}
                onClick={() => setShowAllMap((v) => !v)}
                className="hidden shrink-0 cursor-pointer pt-[3px] text-[12px] font-medium text-foreground hover:underline @[680px]/goal:inline-flex"
              >
                {showAllMap ? "Hide earlier" : `Show all ${stripTasks.length} ›`}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function Questions({
  items,
  task,
  compact = false,
  onOpenTask,
}: {
  items: UserQuestion[];
  task?: Task;
  compact?: boolean;
  onOpenTask: (id: string) => void;
}) {
  const navigate = useBbNavigate();
  const now = useContext(ViewNow);
  if (compact) {
    return (
      <div className="[[aria-hidden=true]_&]:invisible flex flex-col gap-1.5">
        {items.map(({ text, place, since }, i) => (
          <div key={i} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <span className="pt-[2px]">
                <StateGlyph kind="you" />
              </span>
              <p className="min-w-0 flex-1 text-[12.5px] leading-[17.5px] text-foreground [overflow-wrap:anywhere]">
                {text}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2 pt-[1px]">
              {since ? (
                <span className="text-[11.5px] tabular-nums text-[var(--ca-you-text)]">
                  since {clockPT(since, now)}
                </span>
              ) : null}
              {place.threadId ? (
                <button
                  type="button"
                  onClick={() => navigate.toThread(place.threadId as string)}
                  className="cursor-pointer rounded-[5px] border border-[var(--ca-you-line)] bg-card px-2.5 py-0.5 text-[12px] font-semibold text-[var(--ca-you-text)] transition-colors hover:border-[var(--ca-you)]"
                >
                  Answer in {place.label}
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="[[aria-hidden=true]_&]:invisible rounded-[8px] border border-[var(--ca-you-line)] bg-[var(--ca-you-fill)] px-3 py-2 text-[13px] leading-[19px]">
      {task ? (
        <button
          type="button"
          onClick={() => onOpenTask(task.id)}
          className="cursor-pointer text-left font-semibold text-foreground hover:underline"
        >
          {withoutIds(task.title)}
        </button>
      ) : null}
      {items.map(({ text, place }, i) => (
        <div key={i} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className="min-w-0 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{text}</p>
          <span className="shrink-0 text-[12.5px] font-semibold text-[var(--ca-you-text)]">
            <AnswerLinks sentence places={[place]} />
          </span>
        </div>
      ))}
    </div>
  );
}

function ThreadTaskSection({ threadId }: ExperimentalThreadInfoProps) {
  const rpc = useBoardRpc();
  const navigate = useBbNavigate();
  const { data } = useLive(() => rpc.call("task_forThread", { threadId }), [threadId]);
  const attention = useAttention();
  if (!data?.role) return null;
  const cleanRole = roleLabel(data.role);
  if (!data.task) {
    return (
      <InfoSection label={BRAND_NAME}>
        <button
          type="button"
          style={CONCEPT_A_VARS}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] border border-border-hairline bg-surface-recessed/40 px-2.5 py-2 text-left text-[13px] transition-colors hover:border-[var(--ca-slate)] hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring"
          onClick={() => navigate.toPluginPanel(PANEL_PATH)}
        >
          <span className="font-medium text-foreground">{data.role === "chief" ? "Chief" : `${cleanRole}'s desk`}</span>
          <span className="text-[12px] font-medium text-foreground">Open Tasks →</span>
        </button>
      </InfoSection>
    );
  }
  const t = data.task;
  // Same state source as the goal strip, sidebar row, board and dialog.
  const asked: UserAsks = new Map(attention?.asks.some((x) => x.taskId === t.id) ? [[t.id, []]] : []);
  const chip = taskChip(t, asked, attention, viewNowOf(attention));
  return (
    <InfoSection label={BRAND_NAME}>
      <button
        type="button"
        style={CONCEPT_A_VARS}
        className="flex w-full cursor-pointer flex-col gap-1.5 rounded-[6px] border border-border-hairline bg-surface-recessed/40 px-2.5 py-2 text-left transition-colors hover:border-[var(--ca-slate)] hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring"
        onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: t.id })}
      >
        <span className="flex items-start gap-2">
          <span className="min-w-0 flex-1 line-clamp-2 text-[13px] font-medium leading-[18px] text-foreground">
            {withoutIds(t.title)}
          </span>
        </span>
        <span className="flex items-center justify-between gap-2 text-[12px] text-muted-foreground">
          <span>{cleanRole}</span>
          {chip ? <StateChip compact status={t.status} tone={chip.tone} label={chip.label} glyph={chip.glyph} title={chip.title} /> : null}
        </span>
        {(t.kind === "goal" ||
          (chip?.glyph !== "run" &&
            ((t.status === "needs_you" && Boolean(t.heldBy || t.attention)) ||
              (t.status !== "running" && t.blockedBy.length > 0)))) && (
          <TaskActivityLine task={t} running={chip?.glyph === "run"} />
        )}
        <span className="text-[12px] font-medium text-foreground">View details →</span>
      </button>
    </InfoSection>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_sidebarNavigation({
    id: "rail",
    title: "Roomier rail",
    description: "BB icons with larger click targets",
    placement: "rail",
    component: SidebarRail,
    headerComponent: RailHeader,
  });
  app.slots.navPanel({
    id: "board",
    title: "Tasks",
    icon: "LayoutList",
    path: PANEL_PATH,
    component: BoardPage,
  });
  app.slots.navPanel({
    id: "dashboard",
    title: "Dashboard",
    icon: "ChartColumn",
    path: "dashboard",
    component: DashboardPage,
  });
  // What needs the user, what runs and when it finishes, what is stuck (src/ui/attention.tsx).
  app.slots.homepageSection({ id: "agent-team-commands", title: "Now", component: NowCard });
  app.slots.experimental_threadHeaderRow({ id: "goal-strip", order: 0, component: GoalStrip });
  app.slots.experimental_threadRowMetadata<Attention | null>({
    id: "team-status",
    order: 0,
    useData: useSidebarAttention,
    component: TeamRowLine,
  });
  app.contentScripts.register({ id: "team-row-status", mount: mountRowStatus });
  app.slots.experimental_appOverlay({ id: "team-row-status", component: RowStatusSync });
  app.slots.experimental_threadInfoSection({
    id: "board-task",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 5,
    component: ThreadTaskSection,
  });
  app.contentScripts.register({
    id: "quiet-lead-turns",
    mount: mountQuietLeadTurns,
  });
  app.slots.experimental_appOverlay({
    id: "quiet-lead-turns",
    component: QuietLeadTurns,
  });
});
