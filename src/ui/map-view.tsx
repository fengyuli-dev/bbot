// A goal's map: its agent tasks laid out left to right by how they
// relate (needs, feeds, replaces, related), so each task's role in the work
// reads at a glance. Layout measures each card's real height so nothing clips
// or overlaps, and all cards share one unified card family.
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Goal, Task, TaskLink } from "../contract";
import { withoutIds, TONE_ORDER, taskTone, type UserAsks } from "./common";
import { RunningJobs, TaskCard, taskTitle } from "./task-card";
import { shortTaskName } from "./plain";
import { mapSurfaces, planMap, toEdge, visibleGraph, type Box, type Edge } from "./map-layout";

const GY = 12;
const EST_1L_H = 58;
const EST_2L_H = 74;
const EST_CUE_EXTRA = 22;

/** Estimate wrapped lines for a 13 px UI sans title inside a card of `px` inner width. */
function wrapLines(text: string, px: number): number {
  const cpl = Math.max(12, Math.floor(px / 6.9));
  let lines = 1;
  let used = 0;
  for (const w of text.split(/\s+/)) {
    const len = w.length;
    if (used === 0) used = len;
    else if (used + 1 + len <= cpl) used += 1 + len;
    else {
      lines++;
      used = len;
    }
    while (used > cpl) {
      lines++;
      used -= cpl;
    }
  }
  return lines;
}

function stateRank(b: Box, asks: UserAsks): number {
  return TONE_ORDER.indexOf(taskTone(b.task, asks));
}

/** Header metadata for MapView: hidden earlier tasks and which link styles are drawn. */
/** Lines take the state of the task they lead into: green into running work, blue into waiting or planned work, gray otherwise. */
const EDGE_COLOR = {
  run: "var(--ca-run, #059669)",
  next: "var(--ca-next, #2563eb)",
} as const;
function edgeHue(task: Task | undefined, asks: UserAsks, jobs: React.ContextType<typeof RunningJobs>): keyof typeof EDGE_COLOR | null {
  if (!task) return null;
  const tone = taskTone(task, asks);
  const job = jobs.get(task.id);
  if (job && tone !== "you") return job.waitingOn ? "next" : "run";
  if (tone === "active" && task.status === "running") return task.waitingOn ? "next" : "run";
  if (tone === "next") return "next";
  return null;
}

export function mapHeaderInfo(tasks: readonly Task[], links: readonly TaskLink[], showAll: boolean) {
  const { live, hiddenCount, hiddenTasks } = visibleGraph(tasks, links, showAll);
  return {
    hiddenCount,
    hiddenTasks,
    hasNeeds: live.some((e) => e.rel === "needs"),
    hasFeeds: live.some((e) => e.rel === "feeds" || e.rel === "replaces"),
    hasRelated: live.some((e) => e.rel === "related"),
    hasEdges: live.length > 0,
  };
}

export function MapView({
  tasks,
  links,
  asks,
  allTasks,
  goals,
  showAll,
  onOpenTask,
  onStackedChange,
}: {
  tasks: Task[];
  links: TaskLink[];
  asks: UserAsks;
  /** Every task on the board, to name links that leave this goal. */
  allTasks: Task[];
  goals: Goal[];
  showAll: boolean;
  onOpenTask: (id: string) => void;
  /** Notifies the parent of stacked mode and the full Finished-earlier list it implies. */
  onStackedChange?: (stacked: boolean, strip: Task[]) => void;
}) {
  const jobs = useContext(RunningJobs);
  const uid = useId().replace(/:/g, "");
  const arrowId = `map-arrow-${uid}`;
  const arrowHiId = `map-arrow-hi-${uid}`;
  const [hoveredRef, setHoveredRef] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const [avail, setAvail] = useState(960);
  const [measured, setMeasured] = useState<Record<string, number>>({});

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setAvail(Math.max(240, el.clientWidth - 2)));
    ro.observe(el);
    setAvail(Math.max(240, el.clientWidth - 2));
    return () => ro.disconnect();
  }, []);

  const graph = useMemo(() => {
    const plan = planMap(tasks, links, showAll, avail);
    const { byRef, edges, live, hiddenCount, hiddenTasks, directed, cols, GX, W, width, stacked } = plan;

    // Links that leave this goal: name the other end on the box, so nothing reads as unconnected.
    const objTitle = (id: number | null) => {
      const o = goals.find((x) => x.id === id);
      return o ? `“${o.title ?? o.text}”` : "other work";
    };
    const describe = (ref: string): string | null => {
      const t = allTasks.find((x) => x.id === ref && x.kind === "task" && x.status !== "cancelled");
      return t ? withoutIds(`${t.title}, in ${objTitle(t.goalId)}`) : null;
    };
    for (const l of links) {
      const inA = byRef.has(l.a);
      const inB = byRef.has(l.b);
      if (inA === inB) continue;
      const e = toEdge(l);
      const here = inA ? l.a : l.b;
      const there = describe(inA ? l.b : l.a);
      if (!there) continue;
      const incoming = e.to === here;
      const word = l.rel === "related" ? "Related to"
        : l.rel === "replaces" ? (incoming ? "Replaces" : "Replaced by")
        : l.rel === "needs" ? (incoming ? "Needs" : "Required by")
        : (incoming ? "Uses" : "Used by");
      byRef.get(here)?.outside.push(`${word} ${there}`);
    }

    const replaced = new Set(edges.filter((e) => e.rel === "replaces").map((e) => e.from));

    // Group into layers, pack indices, and sort rows within each layer.
    const rawLayers = new Map<number, Box[]>();
    for (const b of byRef.values()) rawLayers.set(b.layer, [...(rawLayers.get(b.layer) ?? []), b]);
    const order = [...rawLayers.keys()].sort((x, y) => x - y);
    const layers = new Map<number, Box[]>();
    order.forEach((k, i) => {
      const col = rawLayers.get(k) as Box[];
      const bary = (b: Box) => {
        const ups = directed.filter((e) => e.to === b.ref).map((e) => byRef.get(e.from)?.row ?? 0);
        return ups.length ? ups.reduce((s, x) => s + x, 0) / ups.length : 1e6;
      };
      col.sort((x, y) => bary(x) - bary(y) || stateRank(x, asks) - stateRank(y, asks) || y.task.updatedAt - x.task.updatedAt);
      col.forEach((b, r) => {
        b.layer = i;
        b.row = r;
      });
      layers.set(i, col);
    });

    // For narrow stacked mode, compute one short deduplicated "after <title>" label per open card.
    const afterByRef = new Map<string, string>();
    for (const b of byRef.values()) {
      const ups = directed
        .filter((e) => e.to === b.ref)
        .map((e) => byRef.get(e.from))
        .filter((x): x is Box => Boolean(x));
      if (!ups.length) continue;
      // Prefer an open upstream if one exists, else the most recent finished upstream.
      ups.sort((x, y) => (x.task.status === "done" ? 1 : 0) - (y.task.status === "done" ? 1 : 0) || y.task.updatedAt - x.task.updatedAt);
      const first = shortTaskName(taskTitle(ups[0].task), 26);
      afterByRef.set(b.ref, ups.length > 1 ? `${first} +${ups.length - 1}` : first);
    }

    return {
      byRef,
      boxes: [...byRef.values()],
      layers,
      cols,
      edges: live,
      directed,
      replaced,
      hiddenCount,
      hiddenTasks,
      W,
      GX,
      width,
      stacked,
      afterByRef,
      plan,
    };
  }, [tasks, links, showAll, avail, asks, allTasks, goals]);

  // Tell the parent what the Finished-earlier strip lists in stacked mode (folded finished cards plus
  // hidden earlier ones, never a task that is also a card). Layout before paint so the strip and
  // the map never disagree on screen.
  const strip = useMemo(
    () => (graph.stacked ? mapSurfaces(graph.plan, (t) => taskTone(t, asks) === "done").strip : []),
    [graph.stacked, graph.plan, asks],
  );

  useLayoutEffect(() => {
    onStackedChange?.(graph.stacked, strip);
  }, [graph.stacked, strip, onStackedChange]);

  // Measure real card heights after render so cards with cue lines or 2-line titles never clip.
  useLayoutEffect(() => {
    if (graph.stacked || graph.edges.length === 0) return;
    const next: Record<string, number> = {};
    let changed = false;
    for (const b of graph.boxes) {
      const el = cardRefs.current.get(b.ref);
      const h = el ? Math.ceil(el.offsetHeight) : 0;
      if (h > 0) {
        next[b.ref] = h;
        if (measured[b.ref] !== h) changed = true;
      }
    }
    if (changed || Object.keys(next).length !== Object.keys(measured).length) {
      setMeasured(next);
    }
  });

  // Compute exact row-grid coordinates using measured heights (falling back to estimates on first paint).
  const geometry = useMemo(() => {
    const { boxes, layers, edges, byRef, W, GX } = graph;
    const estH = (b: Box) => {
      if (measured[b.ref]) return measured[b.ref];
      const tone = taskTone(b.task, asks);
      const lines = wrapLines(taskTitle(b.task), W - 26);
      const hasCue =
        tone === "you" ||
        (tone === "blocked" && Boolean(b.task.attention));
      return (lines > 1 ? EST_2L_H : EST_1L_H) + (hasCue ? EST_CUE_EXTRA : 0);
    };

    // Align nodes cleanly on shared rows when columns have multiple rows, or vertically center single-node columns
    // on their upstream's row (matching the crisp left-to-right row grid).
    const maxRows = Math.max(1, ...[...layers.values()].map((c) => c.length));
    const rowH = new Array<number>(maxRows).fill(0);
    for (const b of boxes) {
      const h = estH(b);
      if (h > rowH[b.row]) rowH[b.row] = h;
    }
    const rowY = new Array<number>(maxRows).fill(0);
    for (let r = 1; r < maxRows; r++) {
      rowY[r] = rowY[r - 1] + rowH[r - 1] + GY;
    }
    const totalGridH = maxRows > 0 ? rowY[maxRows - 1] + rowH[maxRows - 1] : EST_1L_H;

    // For a column with fewer rows than maxRows, align each box to its row's slot when it has
    // an upstream on that row; if it's a single-card downstream fed by multiple rows, center it vertically!
    const positions = new Map<string, { x: number; y: number; h: number; layer: number; row: number }>();
    for (const col of layers.values()) {
      const layer = col[0]?.layer ?? 0;
      if (col.length === 1 && maxRows > 1) {
        const b = col[0];
        const h = estH(b);
        const ups = edges.filter((e) => e.rel !== "related" && e.to === b.ref).map((e) => byRef.get(e.from));
        const upRows = ups.filter((u): u is Box => Boolean(u)).map((u) => u.row);
        const spanCenter =
          upRows.length > 1
            ? (rowY[Math.min(...upRows)] + rowY[Math.max(...upRows)] + rowH[Math.max(...upRows)]) / 2
            : upRows.length === 1
              ? rowY[upRows[0]] + rowH[upRows[0]] / 2
              : totalGridH / 2;
        const y = Math.max(0, Math.min(totalGridH - h, Math.round(spanCenter - h / 2)));
        positions.set(b.ref, { x: layer * (W + GX), y, h, layer, row: b.row });
      } else {
        for (const b of col) {
          const h = estH(b);
          const y = Math.round(rowY[b.row] + (rowH[b.row] - h) / 2);
          positions.set(b.ref, { x: layer * (W + GX), y, h, layer, row: b.row });
        }
      }
    }

    // Check whether any skip-layer edge needs the lower gutter (when no intermediate upper row is clear).
    const slotClear = (fromLayer: number, toLayer: number, yBandTop: number, yBandBot: number) => {
      for (const p of positions.values()) {
        if (p.layer > fromLayer && p.layer < toLayer) {
          if (p.y < yBandBot + 6 && p.y + p.h > yBandTop - 6) return false;
        }
      }
      return true;
    };
    let needsBottomGutter = false;
    for (const e of edges) {
      const a = positions.get(e.from);
      const b = positions.get(e.to);
      if (a && b && b.layer - a.layer > 1) {
        const topChannelY = Math.max(10, Math.min(a.y, b.y) - 10);
        const row0Clear = slotClear(a.layer, b.layer, rowY[0], rowY[0] + rowH[0]);
        if (!row0Clear && !slotClear(a.layer, b.layer, topChannelY - 6, topChannelY + 6)) {
          needsBottomGutter = true;
        }
      }
    }
    const height = totalGridH + (needsBottomGutter ? 18 : 4);
    return { positions, height, rowY, rowH, slotClear };
  }, [graph, measured, asks]);

  const { W, GX } = graph;
  const hasEdges = graph.edges.length > 0;
  const openBoxes = graph.boxes
    .filter((b) => taskTone(b.task, asks) !== "done")
    .sort((a, b) => stateRank(a, asks) - stateRank(b, asks) || a.layer - b.layer || a.row - b.row);
  const doneBoxes = graph.boxes.filter((b) => taskTone(b.task, asks) === "done");

  // Compute staggered target entry y-offsets when multiple directed edges enter the same node,
  // so arrowheads never stack on top of each other.
  const incomingOrder = useMemo(() => {
    const byTarget = new Map<string, Edge[]>();
    for (const e of graph.edges) {
      if (e.rel === "related") continue;
      byTarget.set(e.to, [...(byTarget.get(e.to) ?? []), e]);
    }
    const offset = new Map<Edge, number>();
    for (const list of byTarget.values()) {
      if (list.length <= 1) continue;
      list.sort((x, y) => {
        const px = geometry.positions.get(x.from);
        const py = geometry.positions.get(y.from);
        return (px?.y ?? 0) - (py?.y ?? 0) || (px?.layer ?? 0) - (py?.layer ?? 0);
      });
      const spread = Math.min(14, 7 * (list.length - 1));
      list.forEach((edge, idx) => {
        const frac = list.length === 1 ? 0 : idx / (list.length - 1) - 0.5;
        offset.set(edge, Math.round(frac * spread * 2));
      });
    }
    return offset;
  }, [graph.edges, geometry.positions]);

  return (
    <div ref={wrap} className="@container/map w-full overflow-x-auto">
      {!graph.boxes.length ? (
        <p className="text-[12.5px] text-muted-foreground">No tasks yet.</p>
      ) : !hasEdges ? (
        // Limit two tracks to 340px + 10px + 340px until three 248px tracks fit at 764px.
        // A fixed maximum inside auto-fill would reduce the number of columns on wider maps.
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,248px),1fr))] items-start gap-2.5 @max-[764px]/map:max-w-[690px]">
          {[...openBoxes, ...doneBoxes].map((b) => (
            <TaskCard
              key={b.ref}
              task={b.task}
              asks={asks}
              outside={b.outside}
              replaced={graph.replaced.has(b.ref)}
              onOpen={() => onOpenTask(b.ref)}
            />
          ))}
        </div>
      ) : graph.stacked ? (
        <ol className="flex flex-col gap-2" data-map-stacked="">
          {(openBoxes.length > 0 ? openBoxes : doneBoxes).map((b) => (
            <li key={b.ref}>
              <TaskCard
                task={b.task}
                asks={asks}
                outside={b.outside}
                replaced={graph.replaced.has(b.ref)}
                afterLabel={graph.afterByRef.get(b.ref) ?? null}
                onOpen={() => onOpenTask(b.ref)}
              />
            </li>
          ))}
        </ol>
      ) : (
        <div className="relative" style={{ width: graph.width, height: geometry.height }}>
          <svg
            className="pointer-events-none absolute inset-0 overflow-visible"
            width={graph.width}
            height={geometry.height}
          >
            <defs>
              <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
                <path d="M0.5,1 L7.2,4 L0.5,7 Z" fill="var(--ca-edge, var(--subtle-foreground))" />
              </marker>
              <marker id={arrowHiId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
                <path d="M0.5,1 L7.2,4 L0.5,7 Z" fill="var(--foreground)" />
              </marker>
              {(["run", "next"] as const).map((k) => (
                <marker key={k} id={`${arrowId}-${k}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
                  <path d="M0.5,1 L7.2,4 L0.5,7 Z" fill={EDGE_COLOR[k]} />
                </marker>
              ))}
            </defs>
            {graph.edges.map((e, i) => {
              const a = geometry.positions.get(e.from);
              const b = geometry.positions.get(e.to);
              if (!a || !b) return null;
              const y1 = Math.round(a.y + a.h / 2);
              const dy = incomingOrder.get(e) ?? 0;
              const y2 = Math.round(b.y + b.h / 2 + dy);
              let d: string;
              if (a.layer === b.layer) {
                const x = a.x + W;
                d = `M${x},${y1} C${x + 24},${y1} ${x + 24},${y2} ${x},${y2}`;
              } else if (b.layer - a.layer === 1) {
                const x1 = a.x + W;
                const x2 = b.x - 1;
                const mx = Math.round((x1 + x2) / 2);
                d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
              } else {
                // Skip over intermediate columns through an open upper channel if clear, else lower gutter.
                const x1 = a.x + W;
                const x2 = b.x - 1;
                const row0Clear = geometry.slotClear(a.layer, b.layer, geometry.rowY[0], geometry.rowY[0] + geometry.rowH[0]);
                const yc = row0Clear
                  ? Math.round(geometry.rowY[0] + geometry.rowH[0] / 2)
                  : geometry.height - 6;
                const h = Math.round(GX * 0.55);
                d = `M${x1},${y1} C${x1 + h},${y1} ${x1 + h},${yc} ${x1 + GX},${yc} L${x2 - GX},${yc} C${x2 - h},${yc} ${x2 - h},${y2} ${x2},${y2}`;
              }
              const connected = hoveredRef !== null && (e.from === hoveredRef || e.to === hoveredRef);
              const dimmed = hoveredRef !== null && !connected;
              const hue = edgeHue(graph.byRef.get(e.to)?.task, asks, jobs);
              return (
                <path
                  key={i}
                  data-map-line={e.rel === "replaces" ? "feeds" : e.rel}
                  d={d}
                  fill="none"
                  data-map-line-state={hue ?? "neutral"}
                  stroke={connected ? "var(--foreground)" : hue ? EDGE_COLOR[hue] : "var(--ca-edge, var(--subtle-foreground))"}
                  strokeOpacity={connected ? 0.95 : dimmed ? 0.22 : e.rel === "related" ? 0.65 : 0.85}
                  strokeWidth={connected ? 1.8 : 1.4}
                  strokeDasharray={e.rel === "needs" ? undefined : e.rel === "related" ? "2 3.5" : "5 3.5"}
                  markerEnd={e.rel === "related" ? undefined : `url(#${connected ? arrowHiId : hue ? `${arrowId}-${hue}` : arrowId})`}
                />
              );
            })}
          </svg>
          {graph.boxes.map((b) => {
            const p = geometry.positions.get(b.ref);
            if (!p) return null;
            return (
              <div
                key={b.ref}
                ref={(el) => {
                  if (el) cardRefs.current.set(b.ref, el);
                  else cardRefs.current.delete(b.ref);
                }}
                className="absolute"
                style={{ left: p.x, top: p.y, width: W }}
                onFocus={() => setHoveredRef(b.ref)}
                onBlur={() => setHoveredRef(null)}
                onMouseEnter={() => setHoveredRef(b.ref)}
                onMouseLeave={() => setHoveredRef((cur) => (cur === b.ref ? null : cur))}
              >
                <TaskCard
                  task={b.task}
                  asks={asks}
                  outside={b.outside}
                  replaced={graph.replaced.has(b.ref)}
                  onOpen={() => onOpenTask(b.task.id)}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
