// Pure layout decisions for a goal's map: which tasks are cards, whether the
// map fits side by side or stacks into a list, and what the Finished-earlier
// strip lists. Kept free of React so the decision is a function of its inputs
// only (no feedback from the rendered result), and so it can be tested.
import type { Task, TaskLink } from "../contract";

export const MIN_W = 248;
export const MAX_W = 336;

export interface Box {
  ref: string;
  task: Task;
  layer: number;
  row: number;
  /** Links to tasks in other goals, in words. */
  outside: string[];
}
export interface Edge {
  from: string;
  to: string;
  rel: TaskLink["rel"];
}

/** Each relation as an arrow from upstream to downstream. "Related" has no direction. */
export function toEdge(l: TaskLink): Edge {
  switch (l.rel) {
    case "needs":
      return { from: l.b, to: l.a, rel: l.rel };
    case "replaces":
      return { from: l.b, to: l.a, rel: l.rel };
    default:
      return { from: l.a, to: l.b, rel: l.rel };
  }
}

const finishedOrder = (a: Task, b: Task) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt);

export function visibleGraph(tasks: readonly Task[], links: readonly TaskLink[], showAll: boolean) {
  const byRef = new Map<string, Box>();
  const agentTasks = tasks.filter((t) => t.kind === "task" && t.status !== "cancelled");
  for (const t of agentTasks) byRef.set(t.id, { ref: t.id, task: t, layer: 0, row: 0, outside: [] });
  const edges: Edge[] = [];
  for (const l of links) if (byRef.has(l.a) && byRef.has(l.b)) edges.push(toEdge(l));
  for (const t of agentTasks)
    for (const d of t.dependsOn)
      if (byRef.has(d) && !edges.some((e) => e.from === d && e.to === t.id && e.rel === "needs"))
        edges.push({ from: d, to: t.id, rel: "needs" });

  // Show the open work and what it directly builds on; older finished work lives in the
  // Finished-earlier strip unless expanded.
  const isOpen = (b: Box) => b.task.status !== "done";
  const keep = new Set([...byRef.values()].filter(isOpen).map((b) => b.ref));
  const finishedAt = (ref: string) => byRef.get(ref)?.task.finishedAt ?? 0;
  for (const ref of [...keep]) {
    const inputs = edges
      .filter((e) => e.rel !== "related" && e.to === ref && byRef.has(e.from) && !isOpen(byRef.get(e.from) as Box))
      .map((e) => e.from)
      .sort((x, y) => finishedAt(y) - finishedAt(x));
    for (const r of inputs.slice(0, 2)) keep.add(r);
  }
  if (keep.size === 0)
    [...byRef.values()]
      .sort((x, y) => (y.task.finishedAt ?? 0) - (x.task.finishedAt ?? 0))
      .slice(0, 2)
      .forEach((b) => keep.add(b.ref));
  const hiddenTasks: Task[] = [];
  for (const [ref, box] of [...byRef.entries()]) {
    if (!showAll && !keep.has(ref)) {
      hiddenTasks.push(box.task);
      byRef.delete(ref);
    }
  }
  hiddenTasks.sort(finishedOrder);
  const live = edges.filter((e) => byRef.has(e.from) && byRef.has(e.to));
  return { byRef, edges, live, hiddenCount: hiddenTasks.length, hiddenTasks };
}

/** Longest path from the start along directed edges (cycles are cut); sets each box's layer. */
function assignLayers(byRef: Map<string, Box>, directed: readonly Edge[]) {
  for (let pass = 0; pass < byRef.size; pass++) {
    let moved = false;
    for (const e of directed) {
      const a = byRef.get(e.from) as Box;
      const b = byRef.get(e.to) as Box;
      if (b.layer < a.layer + 1 && a.layer + 1 < byRef.size) {
        b.layer = a.layer + 1;
        moved = true;
      }
    }
    if (!moved) break;
  }
}

/** Column count, card width, gaps and total width for a graph laid out in `avail` pixels. */
function fit(byRef: Map<string, Box>, live: readonly Edge[], avail: number) {
  const directed = live.filter((e) => e.rel !== "related");
  assignLayers(byRef, directed);
  const cols = new Set([...byRef.values()].map((b) => b.layer)).size;
  const GX = avail < 780 || cols >= 4 ? 36 : 44;
  const gutter = live.some((e) => e.rel === "related") ? 24 : 0;
  const rawW = Math.floor((avail - gutter - GX * Math.max(0, cols - 1)) / Math.max(1, cols));
  const W = Math.min(MAX_W, Math.max(MIN_W, rawW));
  const width = cols * (W + GX) - GX + gutter;
  const stacked = live.length > 0 && width > avail;
  return { directed, cols, GX, W, width, stacked };
}

/**
 * Decide the map layout. When "Show all" makes the map too wide, the map stays
 * on the default set of cards as a stacked list and every other finished task
 * goes to the Finished-earlier strip. The decision depends only on the inputs,
 * so expanding can never flip the layout back and forth.
 */
export function planMap(tasks: readonly Task[], links: readonly TaskLink[], showAll: boolean, avail: number) {
  let graph = visibleGraph(tasks, links, showAll);
  let size = fit(graph.byRef, graph.live, avail);
  let effectiveShowAll = showAll;
  if (showAll && size.stacked) {
    graph = visibleGraph(tasks, links, false);
    size = { ...fit(graph.byRef, graph.live, avail), stacked: true };
    effectiveShowAll = false;
  }
  return { ...graph, ...size, showAll: effectiveShowAll };
}

/**
 * What a goal's map shows: the cards in the map and the Finished-earlier strip.
 * In stacked mode the list shows open work (or, with none open, the default
 * finished cards) and finished cards fold into the strip. No task is in both.
 */
export function mapSurfaces(
  plan: Pick<ReturnType<typeof planMap>, "byRef" | "stacked" | "hiddenTasks">,
  isDone: (t: Task) => boolean,
): { cards: Task[]; strip: Task[] } {
  const boxes = [...plan.byRef.values()].map((b) => b.task);
  if (!plan.stacked) return { cards: boxes, strip: plan.hiddenTasks };
  const open = boxes.filter((t) => !isDone(t));
  const done = boxes.filter(isDone);
  const cards = open.length ? open : done;
  const shown = new Set(cards.map((t) => t.id));
  const seen = new Set<string>();
  const strip: Task[] = [];
  for (const t of [...(open.length ? done : []), ...plan.hiddenTasks]) {
    if (shown.has(t.id) || seen.has(t.id)) continue;
    seen.add(t.id);
    strip.push(t);
  }
  strip.sort(finishedOrder);
  return { cards, strip };
}
