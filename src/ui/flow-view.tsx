// Messages tab on the bbot dashboard (the drill-down behind "How it works"):
//   1. Efficiency signals vs the prior window (messages/job, pure relay share, user->worker hops, notice churn)
//   2. Directed message flow diagram (who talks with whom, edge thickness = count, relay & notice churn highlighted, click edge for examples)
// The live hierarchy and current waits were dropped: the sidebar and Tasks already show them.
// Follows flat card layout (no colored left-edge bars, no gradients, no added shadows, UI sans, plain words, no internal IDs)
// and adapts cleanly to both light and dark themes via CSS color-mix tokens.
import { useId, useMemo, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type {
  FlowCategory,
  FlowEdge,
  FlowMap,
  FlowRole,
  FlowWindowHours,
} from "../flow-schema";
import { SettingsListMessage } from "@/components/ui/settings-section";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  CONCEPT_A_VARS,
  PANEL_PATH,
  pt,
  useBoardRpc,
  useLive,
} from "./common";

import { BoardHeader, Details, Metric } from "./dashboard";

const ROLE_META: Record<FlowRole, { label: string; x: number; y: number; sub: string }> = {
  user: { label: "You", x: 98, y: 122, sub: "Chats & approvals" },
  automations: { label: "Automations", x: 98, y: 314, sub: "Scheduled runs" },
  chief: { label: "Chief", x: 314, y: 122, sub: "Routes & briefs" },
  leads: { label: "Goal leads", x: 314, y: 314, sub: "One per open goal" },
  desks: { label: "Member desks", x: 548, y: 122, sub: "Specialist roles" },
  workers: { label: "Job workers", x: 548, y: 314, sub: "Active job threads" },
  critic: { label: "@critic", x: 782, y: 122, sub: "Reviews & checks" },
  board: { label: "Board & Watchers", x: 782, y: 314, sub: "Status & wait polls" },
};

const NODE_W = 150;
const NODE_H = 54;
const PRIMARY_EDGE_LIMIT = 7;

/** Adaptive semantic tokens that maintain >= 4.5:1 contrast in both light and dark BB themes. */
const FLOW_VARS: Record<string, string> = {
  ...CONCEPT_A_VARS,
  "--fm-direct": "#2563eb",
  "--fm-direct-text": "light-dark(var(--ca-next-text), var(--foreground))",
  "--fm-direct-fill": "color-mix(in srgb, #2563eb 10%, var(--card))",
  "--fm-direct-line": "color-mix(in srgb, #2563eb 38%, var(--border))",
  "--fm-relay": "#c76508",
  "--fm-relay-text": "color-mix(in srgb, #d97706 72%, var(--foreground))",
  "--fm-relay-fill": "color-mix(in srgb, #f59e0b 12%, var(--card))",
  "--fm-relay-line": "color-mix(in srgb, #f59e0b 45%, var(--border))",
  "--fm-churn": "#dc2626",
  "--fm-churn-text": "color-mix(in srgb, #dc2626 72%, var(--foreground))",
  "--fm-churn-fill": "color-mix(in srgb, #ef4444 10%, var(--card))",
  "--fm-churn-line": "color-mix(in srgb, #ef4444 40%, var(--border))",
  "--fm-oversight": "#059669",
  "--fm-oversight-text": "color-mix(in srgb, #059669 72%, var(--foreground))",
  "--fm-oversight-fill": "color-mix(in srgb, #10b981 11%, var(--card))",
  "--fm-oversight-line": "color-mix(in srgb, #10b981 40%, var(--border))",
};

const CATEGORY_META: Record<
  FlowCategory,
  { label: string; stroke: string; text: string; fill: string; border: string; dashed?: boolean }
> = {
  direct: {
    label: "Direct messages",
    stroke: "var(--fm-direct)",
    text: "var(--fm-direct-text)",
    fill: "var(--fm-direct-fill)",
    border: "var(--fm-direct-line)",
  },
  relay: {
    label: "Relay hops",
    stroke: "var(--fm-relay)",
    text: "var(--fm-relay-text)",
    fill: "var(--fm-relay-fill)",
    border: "var(--fm-relay-line)",
  },
  auto_churn: {
    label: "Automatic notices",
    stroke: "var(--fm-churn)",
    text: "var(--fm-churn-text)",
    fill: "var(--fm-churn-fill)",
    border: "var(--fm-churn-line)",
    dashed: true,
  },
  oversight: {
    label: "Reviews & approvals",
    stroke: "var(--fm-oversight)",
    text: "var(--fm-oversight-text)",
    fill: "var(--fm-oversight-fill)",
    border: "var(--fm-oversight-line)",
  },
};

const KIND_LABEL: Record<string, string> = {
  ask: "Ask",
  reply: "Reply",
  report: "Report",
  relay: "Relay hop",
  review: "Review",
  approval: "Approval",
  notice: "Board notice",
  watch: "Watch / wait",
  brief: "Update to you",
  automation: "Automation",
  concern: "Concern",
  create: "Job start",
};

function fmtCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

function trendBadge(
  current: number | null,
  previous: number | null,
  opts: { unit: "pct" | "points" | "raw"; lowerIsBetter?: boolean; windowShort: string },
): { text: string; tone: "good" | "bad" | "neutral" } | null {
  if (current === null || previous === null) return null;
  const diff = current - previous;
  const lowerGood = opts.lowerIsBetter ?? true;
  if (opts.unit === "points") {
    const rounded = Math.round(diff * 10) / 10;
    if (Math.abs(rounded) < 0.2) return { text: `flat vs prior ${opts.windowShort}`, tone: "neutral" };
    const improved = lowerGood ? rounded < 0 : rounded > 0;
    const abs = Math.abs(rounded).toFixed(1);
    return {
      text: `${rounded < 0 ? "down" : "up"} ${abs} percentage points vs prior ${opts.windowShort}`,
      tone: improved ? "good" : "bad",
    };
  }
  if (opts.unit === "raw") {
    const rounded = Math.round(diff * 100) / 100;
    if (Math.abs(rounded) < 0.05) return { text: `flat vs prior ${opts.windowShort}`, tone: "neutral" };
    const improved = lowerGood ? rounded < 0 : rounded > 0;
    return {
      text: `${rounded > 0 ? "+" : ""}${rounded.toFixed(2)} vs prior ${opts.windowShort}`,
      tone: improved ? "good" : "bad",
    };
  }
  if (previous === 0) return null;
  const pctChange = Math.round((diff / previous) * 100);
  if (Math.abs(pctChange) < 2) return { text: `flat vs prior ${opts.windowShort}`, tone: "neutral" };
  const improved = lowerGood ? pctChange < 0 : pctChange > 0;
  return {
    text: `${pctChange > 0 ? "+" : ""}${pctChange}% vs prior ${opts.windowShort}`,
    tone: improved ? "good" : "bad",
  };
}

/** Clip an endpoint from box center (x1, y1) toward (x2, y2) so arrows start and land cleanly on node borders. */
function boxEdgePoint(cx: number, cy: number, tx: number, ty: number, pad = 4): { x: number; y: number } {
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const hw = NODE_W / 2 + pad;
  const hh = NODE_H / 2 + pad;
  const sx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const sy = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}

function edgeGeometry(from: FlowRole, to: FlowRole, hasReverse: boolean) {
  const a = ROLE_META[from];
  const b = ROLE_META[to];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy) || 1;
  // Normal perpendicular vector; reverse pair curves in the opposite direction so edges never stack.
  const nx = -dy / dist;
  const ny = dx / dist;
  // Keep same-row arcs curving neatly within the 436px viewport (never clipping top/bottom)
  const sameRow = Math.abs(dy) < 10;
  const spansGap = sameRow && Math.abs(dx) > 260;
  let curve = 0;
  if (spansGap) {
    // Arc outward away from the center lane (up for top row, down for bottom row)
    const dir = a.y < 200 ? -1 : 1;
    const sign = dx >= 0 ? dir : -dir;
    curve = sign * (hasReverse && dx < 0 ? 118 : 86);
  } else if (hasReverse) {
    curve = Math.min(34, Math.max(20, dist * 0.12));
  }
  const mx = (a.x + b.x) / 2 + nx * curve;
  const my = (a.y + b.y) / 2 + ny * curve;

  const start = boxEdgePoint(a.x, a.y, mx, my, 3);
  const end = boxEdgePoint(b.x, b.y, mx, my, 7);
  const pointAt = (t: number) => {
    const u = 1 - t;
    return {
      x: u * u * start.x + 2 * u * t * mx + t * t * end.x,
      y: u * u * start.y + 2 * u * t * my + t * t * end.y,
    };
  };
  return {
    d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    pointAt,
  };
}

export function FlowView() {
  const rpc = useBoardRpc();
  const navigate = useBbNavigate();
  const [windowHours, setWindowHours] = useState<FlowWindowHours>(168);
  const [categoryFilter, setCategoryFilter] = useState<"all" | FlowCategory>("all");
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  const [showAllPaths, setShowAllPaths] = useState(false);

  // The server rebuilds the map at most every 3 minutes, so board changes do not refetch it.
  const { data, error } = useLive(() => rpc.call("flow_map", { windowHours }), [windowHours], {
    realtime: false,
  });

  const openTask = (taskId: string) => navigate.toPluginPanel(PANEL_PATH, { subPath: taskId });

  const filteredEdges = useMemo(() => {
    if (!data) return [];
    const count = (edge: FlowEdge) => edgeCountForFilter(edge, categoryFilter);
    return data.edges.filter((edge) => count(edge) > 0).sort((a, b) => count(b) - count(a));
  }, [data, categoryFilter]);

  const selectedEdge = filteredEdges.find((edge) => edge.id === selectedEdgeId);

  if (error) return <SettingsListMessage tone="error">{error}</SettingsListMessage>;
  if (!data) return <SettingsListMessage>Loading live team flow…</SettingsListMessage>;

  // A different window can take a moment to load. Keep labels tied to the visible snapshot.
  const windowShort = data.windowHours === 24 ? "24h" : `${data.windowHours / 24}d`;
  const { efficiency, hierarchy, coordination } = data;

  const msgPerJobTrend = trendBadge(efficiency.messagesPerFinishedJob, efficiency.prevMessagesPerFinishedJob, {
    unit: "pct",
    lowerIsBetter: true,
    windowShort,
  });
  const relayTrend = trendBadge(efficiency.relaySharePct, efficiency.prevRelaySharePct, {
    unit: "points",
    lowerIsBetter: true,
    windowShort,
  });
  const hopsTrend = trendBadge(efficiency.avgHopsUserToWorker, efficiency.prevAvgHopsUserToWorker, {
    unit: "raw",
    lowerIsBetter: true,
    windowShort,
  });
  const churnTrend = trendBadge(efficiency.autoChurnSharePct, efficiency.prevAutoChurnSharePct, {
    unit: "points",
    lowerIsBetter: true,
    windowShort,
  });

  const hours = data.windowHours;
  const busiest = filteredEdges[0];
  const showDetails = () => setDetails(true);

  return (
    <div style={FLOW_VARS} className="@container/flow flex flex-col gap-4 text-foreground" data-team-flow="">
      <BoardHeader title="Who talks to whom?" now={data.now} hours={hours} pending={hours !== windowHours} select={setWindowHours} />
      <section className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-4">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter flow category">
            {(
              [
                { id: "all", label: "All types", color: undefined },
                { id: "direct", label: "Direct", color: "var(--fm-direct)" },
                { id: "relay", label: "Forwarded", color: "var(--fm-relay)" },
                { id: "auto_churn", label: "Automatic notices", color: "var(--fm-churn)" },
                { id: "oversight", label: "Reviews & approvals", color: "var(--fm-oversight)" },
              ] as const
            ).map((f) => {
              const active = categoryFilter === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => { setCategoryFilter(f.id); setSelectedEdgeId(null); }}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-[5px] border px-2 py-0.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active
                      ? "border-border bg-surface-recessed font-semibold text-foreground"
                      : "border-transparent font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  )}
                >
                  {f.color ? <span className="size-2 rounded-full" style={{ backgroundColor: f.color }} aria-hidden /> : null}
                  <span>{f.label}</span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-3 text-[13px]">
            {categoryFilter === "all" && filteredEdges.length > PRIMARY_EDGE_LIMIT && (
              <button type="button" aria-pressed={showAllPaths} onClick={() => setShowAllPaths(!showAllPaths)}
                className="cursor-pointer text-muted-foreground hover:text-foreground">
                {showAllPaths ? "Key paths" : `Show all ${filteredEdges.length} paths`}
              </button>
            )}
            <button type="button" onClick={showDetails} className="flex cursor-pointer items-center gap-1 rounded-md border border-border px-3 py-1.5 hover:bg-state-hover">
              Details <Icon name="ChevronRight" className="size-3.5" />
            </button>
          </div>
        </div>
        <div className="px-4">
          <FlowDiagram
            edges={filteredEdges}
            categoryFilter={categoryFilter}
            hierarchy={hierarchy}
            selectedEdgeId={selectedEdge?.id ?? null}
            showAllPaths={showAllPaths}
            onSelectEdge={setSelectedEdgeId}
          />

          <div className="pb-5 text-center text-[15px] text-muted-foreground" data-copy="">
            {busiest ? <>Busiest path · <strong className="font-medium text-foreground">{ROLE_META[busiest.from].label} → {ROLE_META[busiest.to].label}</strong> · {edgeCountForFilter(busiest, categoryFilter).toLocaleString()} messages</> : "No matching paths"}
          </div>
        </div>
      </section>
      <div className="grid gap-4 @[790px]/flow:grid-cols-3">
        <Metric label="Messages per finished job" hours={hours} value={efficiency.messagesPerFinishedJob} previous={efficiency.prevMessagesPerFinishedJob}
          note={`${fmtCount(efficiency.agentMessages)} messages · ${efficiency.finishedJobs} finished jobs`} open={showDetails} />
        <Metric label="Messages only forwarded" hours={hours} value={efficiency.agentMessages ? efficiency.relaySharePct : null} previous={efficiency.prevRelaySharePct} suffix="%"
          note={`${fmtCount(efficiency.relayMessages)} forwarded messages`} open={showDetails} />
        <Metric label="Steps from you to worker" hours={hours} value={efficiency.avgHopsUserToWorker} previous={efficiency.prevAvgHopsUserToWorker}
          note="Estimated average" open={showDetails} />
      </div>
      {(details || selectedEdge) && (
        <Details title="Message details" close={() => { setDetails(false); setSelectedEdgeId(null); }}>
          <div style={FLOW_VARS} className="@container/flow flex flex-col gap-3 text-foreground">
            {selectedEdge ? (
              <>
                <EdgeInspector edge={selectedEdge} onClose={() => setSelectedEdgeId(null)} onOpenTask={openTask} />
                <button type="button" className="cursor-pointer self-start text-[13px] hover:underline" onClick={() => { setDetails(true); setSelectedEdgeId(null); }}>
                  All matching paths →
                </button>
              </>
            ) : (
              <>
                <span className="text-[13px] text-muted-foreground">
                  {efficiency.hiddenTeamTurns} hidden team turns across {efficiency.hiddenTeamThreads} threads · Thicker paths carry more messages.
                </span>
                <section aria-label="Efficiency signals" className="grid grid-cols-1 gap-2 @[480px]/flow:grid-cols-2 @[760px]/flow:grid-cols-4">
                  <KpiCard
                    label="Messages per finished job"
                    value={efficiency.messagesPerFinishedJob !== null ? efficiency.messagesPerFinishedJob.toFixed(1) : "—"}
                    detail={`${fmtCount(efficiency.agentMessages)} messages · ${efficiency.finishedJobs} finished`}
                    trend={msgPerJobTrend}
                  />
                  <KpiCard
                    label="Messages only forwarded"
                    value={`${efficiency.relaySharePct.toFixed(1)}%`}
                    detail={`${fmtCount(efficiency.relayMessages)} forwarded messages`}
                    trend={relayTrend}
                    accent={efficiency.relaySharePct >= 15 ? "relay" : undefined}
                  />
                  <KpiCard
                    label="Estimated steps from you to worker"
                    tooltip="Estimated from who created each job, when the goal opened and whether the Chief contacted its lead in the preceding 30 minutes."
                    value={efficiency.avgHopsUserToWorker !== null ? efficiency.avgHopsUserToWorker.toFixed(2) : "—"}
                    detail={
                      efficiency.medianHopsUserToWorker !== null
                        ? `Median ${efficiency.medianHopsUserToWorker} · ${efficiency.hopBreakdown.oneHop} in 1 step, ${efficiency.hopBreakdown.twoHops} in 2, ${efficiency.hopBreakdown.threePlusHops} in 3+`
                        : "No jobs created in window"
                    }
                    trend={hopsTrend}
                  />
                  <KpiCard
                    label="Share of automatic notices"
                    value={`${efficiency.autoChurnSharePct.toFixed(0)}%`}
                    detail={`${fmtCount(efficiency.autoChurnEvents)} watch & status notices`}
                    trend={churnTrend}
                    accent={efficiency.autoChurnSharePct >= 50 ? "churn" : undefined}
                  />
                </section>

                {coordination.topRelayChains.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-[6px] border border-[var(--fm-relay-line)] bg-[var(--fm-relay-fill)] px-2.5 py-1.5 text-[12px]">
                    <span className="font-semibold" style={{ color: "var(--fm-relay-text)" }}>
                      Forwarding paths
                    </span>
                    {coordination.topRelayChains.map((c) => (
                      <span
                        key={c.label}
                        className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--fm-relay-line)] bg-card px-1.5 py-0.5 text-[11.5px] text-foreground tabular-nums"
                      >
                        <span>{c.label}</span>
                        <strong className="font-semibold" style={{ color: "var(--fm-relay-text)" }}>
                          {c.count}
                        </strong>
                      </span>
                    ))}
                  </div>
                ) : null}

                {/* Ranked clickable edge table (works effortlessly on narrow screens too) */}
                {filteredEdges.length > 0 ? (
                  <div className="mt-2.5 grid grid-cols-1 gap-1.5 @[600px]/flow:grid-cols-2">
                    {filteredEdges.map((edge) => {
                      const count = edgeCountForFilter(edge, categoryFilter);
                      const cat = categoryFilter === "all" ? edge.dominantCategory : categoryFilter;
                      const meta = CATEGORY_META[cat];
                      return (
                        <button
                          key={edge.id}
                          type="button"
                          onClick={() => setSelectedEdgeId(edge.id)}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-[6px] border border-border-hairline bg-card px-2.5 py-1.5 text-left text-[12px] hover:border-border hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: meta.stroke }} aria-hidden />
                            <span className="truncate font-medium text-foreground">
                              {ROLE_META[edge.from].label} → {ROLE_META[edge.to].label}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                            {edge.relayCount > 0 && categoryFilter === "all" ? (
                              <span
                                className="rounded-[4px] px-1.5 py-[1px] text-[11px] font-medium"
                                style={{ backgroundColor: "var(--fm-relay-fill)", color: "var(--fm-relay-text)" }}
                              >
                                {edge.relayCount} relay
                              </span>
                            ) : null}
                            {edge.autoChurnCount > 0 && categoryFilter === "all" && edge.dominantCategory === "auto_churn" ? (
                              <span
                                className="rounded-[4px] px-1.5 py-[1px] text-[11px] font-medium"
                                style={{ backgroundColor: "var(--fm-churn-fill)", color: "var(--fm-churn-text)" }}
                              >
                                auto
                              </span>
                            ) : null}
                            <strong className="font-semibold text-foreground">{fmtCount(count)}</strong>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="mt-2 text-[12.5px] text-muted-foreground">No matching message paths in this window.</p>
                )}

              </>
            )}
          </div>
        </Details>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- subcomponents

function edgeCountForFilter(edge: FlowEdge, filter: "all" | FlowCategory): number {
  if (filter === "relay") return edge.relayCount;
  if (filter === "auto_churn") return edge.autoChurnCount;
  if (filter === "oversight") return edge.oversightCount;
  if (filter === "direct") return edge.directCount;
  return edge.total;
}

function KpiCard({
  tooltip,
  label,
  value,
  detail,
  trend,
  accent,
}: {
  label: string;
  value: string;
  detail: string;
  trend: { text: string; tone: "good" | "bad" | "neutral" } | null;
  tooltip?: string;
  accent?: "relay" | "churn";
}) {
  const valueStyle =
    accent === "relay"
      ? { color: "var(--fm-relay-text)" }
      : accent === "churn"
        ? { color: "var(--fm-churn-text)" }
        : undefined;
  const trendStyle =
    trend?.tone === "good"
      ? { color: "var(--fm-oversight-text)" }
      : trend?.tone === "bad"
        ? { color: "var(--fm-churn-text)" }
        : undefined;

  return (
    <div title={tooltip} className="flex flex-col rounded-[8px] border border-border bg-card px-3 py-2.5">
      <div className="text-[12px] font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-[20px] font-semibold leading-6 tabular-nums text-foreground" style={valueStyle}>
        {value}
      </div>
      <div className="mt-1 flex-1 text-[11.5px] leading-[15px] text-muted-foreground">{detail}</div>
      {trend ? (
        <div className="mt-1 text-[11px] font-medium leading-[14px] text-muted-foreground" style={trendStyle}>
          {trend.text}
        </div>
      ) : null}
    </div>
  );
}

function FlowDiagram({
  edges,
  categoryFilter,
  hierarchy,
  selectedEdgeId,
  showAllPaths,
  onSelectEdge,
}: {
  edges: FlowEdge[];
  categoryFilter: "all" | FlowCategory;
  hierarchy: FlowMap["hierarchy"];
  selectedEdgeId: string | null;
  showAllPaths: boolean;
  onSelectEdge: (id: string) => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  const pairSet = useMemo(() => new Set(edges.map((e) => `${e.from}->${e.to}`)), [edges]);
  const activeJobCount = hierarchy.desks.reduce((s, d) => s + d.runningJobs.length, 0);

  const dynamicSub: Record<FlowRole, string> = {
    user: "Chats & approvals",
    automations: `${hierarchy.automations.activeCount} active`,
    chief:
      hierarchy.chief.runningDirectJobs > 0
        ? `${hierarchy.chief.runningDirectJobs} direct ${hierarchy.chief.runningDirectJobs === 1 ? "job" : "jobs"}`
        : "Routes & briefs",
    leads: `${hierarchy.goals.length} open ${hierarchy.goals.length === 1 ? "goal" : "goals"}`,
    desks: `${hierarchy.desks.length} specialist desks`,
    workers: `${activeJobCount} active ${activeJobCount === 1 ? "job" : "jobs"}`,
    critic: "Independent review",
    board: "Status & watch polls",
  };

  // Precompute edge layouts and non-overlapping badge placements so count pills never collide.
  const layout = useMemo(() => {
    const sorted = edges.map((edge) => ({ edge, count: edgeCountForFilter(edge, categoryFilter) }));

    const primarySet = new Set(
      (categoryFilter !== "all" || showAllPaths ? sorted : sorted.slice(0, PRIMARY_EDGE_LIMIT)).map((e) => e.edge.id),
    );
    if (categoryFilter === "all" && !showAllPaths) {
      primarySet.add("user->chief");
      primarySet.add("user->leads");
      // Guarantee every active role (especially You, Chief, and Automations) has visible connecting paths at a glance.
      const ensureRoles: FlowRole[] = ["user", "chief", "automations", "leads", "desks", "workers", "critic", "board"];
      for (const role of ensureRoles) {
        const hasVisible = sorted.some((e) => primarySet.has(e.edge.id) && (e.edge.from === role || e.edge.to === role));
        if (!hasVisible || role === "user" || role === "chief") {
          if (!sorted.some((e) => primarySet.has(e.edge.id) && e.edge.from === role)) {
            const topOut = sorted.find((e) => e.edge.from === role);
            if (topOut) primarySet.add(topOut.edge.id);
          }
          if (!sorted.some((e) => primarySet.has(e.edge.id) && e.edge.to === role)) {
            const topIn = sorted.find((e) => e.edge.to === role);
            if (topIn) primarySet.add(topIn.edge.id);
          }
        }
      }
    }
    if (selectedEdgeId) primarySet.add(selectedEdgeId);

    const nodeBoxes = (Object.values(ROLE_META)).map((n) => ({
      x1: n.x - NODE_W / 2 - 6,
      y1: n.y - NODE_H / 2 - 6,
      x2: n.x + NODE_W / 2 + 6,
      y2: n.y + NODE_H / 2 + 6,
    }));
    const placedPills: { x1: number; y1: number; x2: number; y2: number }[] = [];
    const overlaps = (
      x: number,
      y: number,
      w: number,
      h: number,
      boxes: { x1: number; y1: number; x2: number; y2: number }[],
    ) => {
      const ax1 = x - w / 2 - 3;
      const ay1 = y - h / 2 - 3;
      const ax2 = x + w / 2 + 3;
      const ay2 = y + h / 2 + 3;
      return boxes.some((b) => ax1 < b.x2 && ax2 > b.x1 && ay1 < b.y2 && ay2 > b.y1);
    };

    const candidates = [0.5, 0.36, 0.64, 0.28, 0.72, 0.43, 0.57, 0.22, 0.78];

    return sorted.map(({ edge, count }) => {
      const hasReverse = pairSet.has(`${edge.to}->${edge.from}`);
      const geom = edgeGeometry(edge.from, edge.to, hasReverse);
      const cat = categoryFilter === "all" ? edge.dominantCategory : categoryFilter;
      const isPrimary = primarySet.has(edge.id);
      const pillText = fmtCount(count);
      const pillW = Math.max(30, pillText.length * 7 + 12);
      const pillH = 19;

      let chosen = geom.pointAt(0.5);
      if (isPrimary) {
        for (const t of candidates) {
          const ptPos = geom.pointAt(t);
          if (!overlaps(ptPos.x, ptPos.y, pillW, pillH, nodeBoxes) && !overlaps(ptPos.x, ptPos.y, pillW, pillH, placedPills)) {
            chosen = ptPos;
            break;
          }
        }
        placedPills.push({
          x1: chosen.x - pillW / 2,
          y1: chosen.y - pillH / 2,
          x2: chosen.x + pillW / 2,
          y2: chosen.y + pillH / 2,
        });
      }

      return {
        edge,
        count,
        cat,
        isPrimary,
        d: geom.d,
        lx: chosen.x,
        ly: chosen.y,
        pillText,
        pillW,
        pillH,
      };
    });
  }, [edges, categoryFilter, pairSet, showAllPaths, selectedEdgeId]);

  return (
    <div className="w-full overflow-x-auto">
      <svg
        viewBox="0 18 880 400"
        role="img"
        aria-label="Directed message flow map between team roles"
        className="mx-auto h-auto max-h-[470px] min-w-[640px] w-full select-none"
      >
        <defs>
          {(["direct", "relay", "auto_churn", "oversight"] as const).map((cat) => (
            <marker
              key={cat}
              id={`arrow-${uid}-${cat}`}
              viewBox="0 0 10 10"
              refX="8.2"
              refY="5"
              markerWidth="4"
              markerHeight="4"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.6 L 9 5 L 1 8.4 z" fill={CATEGORY_META[cat].stroke} />
            </marker>
          ))}
        </defs>

        {/* Layer 1: Directed Edge Paths (minor edges first, then primary/active edges) */}
        {[...layout]
          .sort((a, b) => Number(a.isPrimary) - Number(b.isPrimary) || Number(a.edge.id === selectedEdgeId) - Number(b.edge.id === selectedEdgeId))
          .map((item) => {
            const { edge, count, cat, isPrimary, d } = item;
            const meta = CATEGORY_META[cat];
            const selected = selectedEdgeId === edge.id;
            const hovered = hoveredEdgeId === edge.id;
            const hasFocus = Boolean(selectedEdgeId || hoveredEdgeId);
            const active = selected || hovered;
            if (!isPrimary && !active) return null;
            const strokeWidth = Math.min(5.5, 1.5 + Math.log10(count + 1) * 1.25);
            const opacity = active ? 1 : hasFocus ? 0.14 : 0.88;

            return (
              <g
                key={edge.id}
                data-flow-edge={edge.id}
                data-flow-category={cat}
                role="button"
                tabIndex={0}
                aria-label={`${ROLE_META[edge.from].label} to ${ROLE_META[edge.to].label}: ${count} messages`}
                onClick={() => onSelectEdge(edge.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectEdge(edge.id);
                  }
                }}
                onMouseEnter={() => setHoveredEdgeId(edge.id)}
                onMouseLeave={() => setHoveredEdgeId(null)}
                style={{ cursor: "pointer", opacity, transition: "opacity 120ms ease" }}
              >
                <path d={d} fill="none" stroke="transparent" strokeWidth="14" />
                <path
                  d={d}
                  fill="none"
                  stroke={meta.stroke}
                  strokeWidth={active ? strokeWidth + 1.1 : strokeWidth}
                  strokeDasharray={meta.dashed ? "5.5 3.5" : undefined}
                  strokeLinecap="round"
                  markerEnd={`url(#arrow-${uid}-${cat})`}
                />
              </g>
            );
          })}

        {/* Layer 2: Role Nodes */}
        {(Object.keys(ROLE_META) as FlowRole[]).map((role) => {
          const n = ROLE_META[role];
          const x = n.x - NODE_W / 2;
          const y = n.y - NODE_H / 2;
          const isActive =
            (role === "workers" && activeJobCount > 0) ||
            (role === "leads" && hierarchy.goals.some((g) => g.status === "running"));
          return (
            <g key={role} data-flow-node={role}>
              <rect
                x={x}
                y={y}
                width={NODE_W}
                height={NODE_H}
                rx="8"
                fill="var(--card)"
                stroke="var(--border)"
                strokeWidth="1.2"
              />
              {isActive ? (
                <circle cx={x + 13} cy={y + 20} r="3.5" fill="var(--ca-run, #059669)" />
              ) : null}
              <text
                x={isActive ? x + 22 : n.x}
                y={y + 24}
                textAnchor={isActive ? "start" : "middle"}
                fill="var(--foreground)"
                fontSize="12.5"
                fontWeight="600"
              >
                {n.label}
              </text>
              <text
                x={n.x}
                y={y + 41}
                textAnchor="middle"
                fill="var(--muted-foreground)"
                fontSize="11"
              >
                {dynamicSub[role]}
              </text>
            </g>
          );
        })}

        {/* Layer 3: Non-overlapping Count Pills (on top of edges for crisp readability) */}
        {layout.map((item) => {
          const { edge, cat, isPrimary, lx, ly, pillText, pillW, pillH } = item;
          const selected = selectedEdgeId === edge.id;
          const hovered = hoveredEdgeId === edge.id;
          const active = selected || hovered;
          if (!isPrimary && !active) return null;
          const hasFocus = Boolean(selectedEdgeId || hoveredEdgeId);
          const meta = CATEGORY_META[cat];
          const opacity = active ? 1 : hasFocus ? 0.2 : 1;

          return (
            <g
              key={`pill-${edge.id}`}
              onClick={() => onSelectEdge(edge.id)}
              onMouseEnter={() => setHoveredEdgeId(edge.id)}
              onMouseLeave={() => setHoveredEdgeId(null)}
              style={{ cursor: "pointer", opacity, transition: "opacity 120ms ease" }}
            >
              <rect
                x={lx - pillW / 2}
                y={ly - pillH / 2}
                width={pillW}
                height={pillH}
                rx={pillH / 2}
                fill="var(--card)"
                stroke={active ? meta.stroke : "var(--border)"}
                strokeWidth={active ? "1.6" : "1"}
              />
              <text
                x={lx}
                y={ly + 3.8}
                textAnchor="middle"
                fill={meta.text}
                fontSize="10.5"
                fontWeight="600"
              >
                {pillText}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function EdgeInspector({
  edge,
  onClose,
  onOpenTask,
}: {
  edge: FlowEdge;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
}) {
  const kindEntries = Object.entries(edge.kinds).sort((a, b) => b[1] - a[1]);

  return (
    <div
      data-edge-inspector={edge.id}
      className="mt-3 rounded-[7px] border border-border bg-surface-recessed p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-foreground">
            {ROLE_META[edge.from].label} → {ROLE_META[edge.to].label}
          </span>
          <span className="text-[12px] tabular-nums text-muted-foreground">
            {edge.total} {edge.total === 1 ? "message" : "messages"}
          </span>
          {edge.relayCount > 0 ? (
            <span
              className="rounded-full px-2 py-[1px] text-[11px] font-semibold tabular-nums"
              style={{ backgroundColor: "var(--fm-relay-fill)", color: "var(--fm-relay-text)" }}
            >
              {edge.relayCount} relay {edge.relayCount === 1 ? "hop" : "hops"}
            </span>
          ) : null}
          {edge.autoChurnCount > 0 ? (
            <span
              className="rounded-full px-2 py-[1px] text-[11px] font-semibold tabular-nums"
              style={{ backgroundColor: "var(--fm-churn-fill)", color: "var(--fm-churn-text)" }}
            >
              {edge.autoChurnCount} automatic
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close example messages"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Icon name="X" className="size-3.5" />
        </button>
      </div>

      {/* Breakdown by message kind */}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {kindEntries.map(([kind, cnt]) => (
          <span
            key={kind}
            className="rounded-[4px] border border-border-hairline bg-card px-1.5 py-[1px] text-[11px] tabular-nums text-muted-foreground"
          >
            {KIND_LABEL[kind] ?? kind}: <strong className="font-semibold text-foreground">{cnt}</strong>
          </span>
        ))}
      </div>

      {/* Example messages */}
      <div className="mt-2.5 flex max-h-[260px] flex-col gap-1.5 overflow-y-auto pr-0.5">
        {edge.examples.map((ex, idx) => {
          const catMeta = CATEGORY_META[ex.category];
          return (
            <div
              key={`${ex.at}-${idx}`}
              className="flex flex-col gap-0.5 rounded-[6px] border border-border-hairline bg-card px-2.5 py-1.5 text-[12px]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span
                    className="rounded-[4px] px-1.5 py-[1px] text-[10.5px] font-semibold"
                    style={{ backgroundColor: catMeta.fill, color: catMeta.text }}
                  >
                    {ex.isRelay ? "Relay hop" : KIND_LABEL[ex.kind] ?? ex.kind}
                  </span>
                  <span className="font-medium text-foreground">
                    {ex.actorLabel} → {ex.targetLabel}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{pt(ex.at)}</span>
              </div>
              <p className="text-[12px] leading-[17px] text-foreground [overflow-wrap:anywhere]">{ex.text}</p>
              {ex.taskId && ex.taskTitle ? (
                <div className="pt-0.5">
                  <button
                    type="button"
                    onClick={() => onOpenTask(ex.taskId as string)}
                    className="cursor-pointer text-[11.5px] font-medium text-primary hover:underline"
                  >
                    Task: {ex.taskTitle} →
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
