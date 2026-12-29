import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("..", import.meta.url);
const read = (f) => readFileSync(new URL(f, root), "utf8");

test("task dialog: keyboard focus enters the dialog and Close is at least 24 px", () => {
  const dialog = read("src/ui/task-dialog.tsx");
  assert.doesNotMatch(dialog, /onOpenAutoFocus=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(dialog, /onOpenAutoFocus=\{\(e\) => \{\s*e\.preventDefault\(\);\s*content\.current\?\.focus\(\);/);
  assert.match(dialog, /hideCloseButton/);
  assert.match(dialog, /<DialogClose[\s\S]*?className="[^"]*\bsize-7\b/, "28 px Close target");
});

test("map without links fills the width; Next result stays visible on narrow pages", () => {
  const map = read("src/ui/map-view.tsx");
  assert.match(map, /grid-cols-\[repeat\(auto-fill,minmax\(min\(100%,248px\),1fr\)\)\] items-start/);
  assert.doesNotMatch(map, /minmax\(min\(100%,248px\),336px\)/);
  const app = read("app.tsx");
  assert.match(app, /@\[480px\]\/board:inline-flex">\s*Next result/);
  assert.match(read("src/ui/task-card.tsx"), /flex-col justify-start overflow-hidden/);
});

test("Columns view: empty Now column collapses and wells hug their cards", () => {
  const app = read("app.tsx");
  assert.doesNotMatch(app, /Nothing running<\/p>/);
  assert.match(app, /\{now\.length > 0 \? \(\s*<div className="flex min-w-0 flex-col gap-1\.5 rounded-\[7px\]/);
  assert.match(app, /"grid grid-cols-1 items-start gap-2\.5"/);
});

test("Overview: zero counts show no warning marks, previews wrap, BB-styled select, balanced columns", () => {
  const ov = read("src/ui/team-view.tsx");
  assert.match(ov, /<StateGlyph kind=\{asks\.length > 0 \? "you" : "quiet"\} \/>/);
  assert.match(ov, /<StateGlyph kind=\{internalConcerns\.length > 0 \? "stuck" : "quiet"\} \/>/);
  assert.doesNotMatch(ov, /queued\.length > 0 \? "text-\[var\(--ca-next-text\)\]"/);
  assert.doesNotMatch(ov, /block truncate text-\[1[23]px\]/, "task previews are not clipped to one line");
  assert.match(ov, /const INITIAL_DONE_ROWS = 8;/);
  const common = read("src/ui/common.tsx");
  assert.match(common, /appearance-none rounded-\[6px\][\s\S]*?ChevronDown/);
});

test("Dashboard: How it works has one question and one takeaway per picture, and no model list", () => {
  const s = read("src/ui/design-view.tsx");
  const pictures = [...s.matchAll(/<Picture\s+id="(\w+)"\s+question="([^"]+)"\s+takeaway=\{d\.\w+\.takeaway\}/g)];
  assert.deepEqual(pictures.map((m) => m[1]), ["routes", "handoffs", "time", "reviews", "stops", "decisions"]);
  for (const [, , q] of pictures) assert.match(q, /\?$/, "each picture title is the question it answers");
  assert.doesNotMatch(s, /Team desks|ModelsAndDesks|harness_list/);
  assert.doesNotMatch(s, /\b(?:amber|emerald|red|blue|zinc)-\d{2,3}\b/);
  assert.doesNotMatch(s, /\b(?:P[SD]?T|California|Pacific)\b|\bpp\b/);
});

test("Show earlier looks clickable and open work never vanishes from the bar", () => {
  const d = read("src/ui/task-dialog.tsx");
  assert.match(d, /aria-expanded=\{expanded\}[\s\S]*?border border-\[var\(--ca-frame\)\][\s\S]*?ChevronDown/);
  const app = read("app.tsx");
  for (const seg of ["segYou", "segStuck", "segRun", "segNext"])
    assert.match(app, new RegExp(`width: \`\\$\\{${seg}\\}%\`, minWidth: 4`));
});

test("Tasks page has one global Columns/Map switch defaulting to Columns and no per-goal switch", () => {
  const app = read("app.tsx");
  assert.match(app, /const \[goalView, setGoalView\] = useState<"columns" \| "map">\("columns"\);/);
  assert.equal((app.match(/aria-label="View mode"/g) ?? []).length, 1, "one global View mode switch");
  assert.match(app, /\(\["columns", "map"\] as const\)\.map/);
  assert.match(app, /view=\{l\.goal \? goalView : "columns"\}/, "Other work stays in columns");
  assert.doesNotMatch(app, /useState<"map" \| "columns">/);
});

test("finished results wrap independently and multi-column map cards stay compact", () => {
  const overview = read("src/ui/team-view.tsx");
  assert.match(overview, /@\[860px\]\/overview:grid-cols-2">\s*\{\(showAllResults/);
  assert.match(overview, /@\[860px\]\/overview:last:odd:col-span-2/);
  const map = read("src/ui/map-view.tsx");
  assert.match(map, /gap-2\.5 @max-\[764px\]\/map:max-w-\[690px\]/);
  assert.doesNotMatch(map, /\[&>\*\]:max-w-/, "cap the grid so the gutter stays 10 px");
});

test("Flat layout: no left-edge accent bars or card shadows, inline status pills, neutral gray planned/waiting tokens", () => {
  const uiFiles = [
    "app.tsx",
    "src/ui/common.tsx",
    "src/ui/task-card.tsx",
    "src/ui/task-dialog.tsx",
    "src/ui/team-view.tsx",
  ];
  for (const file of uiFiles) {
    const src = read(file);
    assert.doesNotMatch(src, /shadow-\[inset_3px_0_0/, `${file} has no 3px left-edge inset bar`);
    assert.doesNotMatch(src, /inset-y-0 left-0 w-\[3px\]/, `${file} has no 3px left-edge stripe`);
    assert.doesNotMatch(src, /shadow-\[0_1px_2px_/, `${file} stays flat with no in-page drop shadow`);
    assert.doesNotMatch(src, /shadow-\[0_0_0_1px_/, `${file} uses 1px borders without 2px hover ring shadows`);
  }
  const card = read("src/ui/task-card.tsx");
  assert.match(card, /chipToneClasses\(tone, glyph, tone === "active" && waitWord \? waitWord : stateWord, "pill"\)/);
});

test("status palette: running green, needs you amber, failed red, waiting blue, finished and idle gray; map lines follow the task they lead into", () => {
  const common = read("src/ui/common.tsx");
  assert.match(common, /"--ca-run": "light-dark\(#059669, #34d399\)"/);
  assert.match(common, /"--ca-run-text": "light-dark\(#047857, #34d399\)"/);
  assert.match(common, /"--ca-next": "light-dark\(#2563eb, #60a5fa\)"/);
  assert.match(common, /"--ca-next-text": "light-dark\(#1d4ed8, #60a5fa\)"/);
  assert.doesNotMatch(common, /--ca-accent-ink/);
  assert.doesNotMatch(read("app.tsx"), /--ca-accent-ink/);
  for (const f of ["src/ui/common.tsx", "src/ui/map-view.tsx", "src/ui/flow-view.tsx"])
    assert.doesNotMatch(read(f), /#3b82f6/i, `${f}: single blue family (#2563eb / #1d4ed8)`);
  assert.match(common, /"--ca-you-text": "light-dark\(#b45309, #fbbf24\)"/);
  assert.match(common, /"--ca-stuck-text": "light-dark\(#b91c1c, #f87171\)"/);
  assert.match(common, /"--ca-done-icon": "light-dark\(#71717a, #a1a1aa\)"/);
  assert.match(common, /if \(word\.startsWith\("Waiting on "\) \|\| glyph === "next" \|\| glyph === "notstarted"\) return TONE\.next\[kind\];/);
  const words = read("src/ui/attention-words.ts");
  assert.match(words, /waiting: \{ chipTone: "done", glyph: "next" \}/);
  const map = read("src/ui/map-view.tsx");
  assert.match(map, /const hue = edgeHue\(graph\.byRef\.get\(e\.to\)\?\.task, asks, jobs\);/);
  assert.match(map, /return job\.waitingOn \? "next" : "run";/);
  assert.match(map, /return task\.waitingOn \? "next" : "run";/);
  for (const f of ["app.tsx", "src/ui/common.tsx", "src/ui/task-card.tsx", "src/ui/map-view.tsx"])
    assert.doesNotMatch(read(f), /var\(--primary\) (?:6|10|82|85)%/, `${f}: running is never blue`);
});

test("Dashboard keeps comparisons on the main tabs and defers examples and notes to details", () => {
  const design = read("src/ui/design-view.tsx");
  const messages = read("src/ui/flow-view.tsx");
  const shared = read("src/ui/dashboard.tsx");
  for (const view of [design, messages, shared]) {
    assert.doesNotMatch(view, /setInterval|setTimeout|pollMs|refetchOnFocus|sqlite/i);
  }
  for (const view of [design, messages]) {
    const summary = view.split("<Details ")[0];
    assert.equal(summary.match(/<Metric /g)?.length, 3);
    assert.doesNotMatch(summary, /<RuleTable |<EdgeInspector |<KpiCard |<Picture\s/);
  }
  assert.match(design, /panel && \(\s*<Details[\s\S]*?<DesignDetails /);
  assert.match(messages, /details \|\| selectedEdge[\s\S]*?<Details[\s\S]*?<EdgeInspector /);
  // Volume can rise while the rate falls. Keep both sides of each arrow on the same basis.
  assert.match(design, /value=\{sink\?\.sharePct \?\? null\} previous=\{sink\?\.prevSharePct \?\? null\}/);
  assert.match(design, /value=\{reviews\.firstPassPct\} previous=\{reviews\.prevFirstPassPct\}/);
  assert.match(design, /value=\{stopsPerTen\(stops\.stops, stops\.runs\)\} previous=\{stopsPerTen\(stops\.prevStops, stops\.prevRuns\)\}/);
  assert.match(shared, /previous !== null && value !== null/);
});
