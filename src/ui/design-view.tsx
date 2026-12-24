// "How it works" on the bbot dashboard: how the team is designed to work (from the
// agent-team skill and the board's rules) with what the board measured drawn on the same
// picture. Every picture states its question, a one-line takeaway computed on the server
// (src/design.ts) and links each amber or red item to a real job.
// Flat layout: neutral chrome, status color only for meaning, plain words, no internal IDs.
import { useMemo, useState, type ReactNode } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Design, DesignExample, DesignRoute, DesignStatus, FlowRole, FlowWindowHours, JobStage } from "../flow-schema";
import { SettingsListMessage } from "@/components/ui/settings-section";
import { cn } from "@/lib/utils";
import { CONCEPT_A_VARS, PANEL_PATH, useBoardRpc, useLive } from "./common";

import { Icon } from "@/components/ui/icon";
import { BoardHeader, Details, Metric, windows } from "./dashboard";

const STATUS: Record<DesignStatus, { dot: string; text: string; fill: string; word: string }> = {
  ok: { dot: "var(--ca-run)", text: "var(--ca-run-text)", fill: "var(--ca-run-fill)", word: "As designed" },
  warn: { dot: "var(--ca-you)", text: "var(--ca-you-text)", fill: "var(--ca-you-chip)", word: "Drifting" },
  bad: { dot: "var(--ca-stuck)", text: "var(--ca-stuck-text)", fill: "var(--ca-stuck-chip)", word: "Off design" },
  info: { dot: "var(--ca-slate)", text: "var(--muted-foreground)", fill: "var(--ca-well)", word: "Measured" },
};

const DV_VARS: Record<string, string> = {
  ...CONCEPT_A_VARS,
  "--ca-run-text": "light-dark(#047857, #34d399)",
  "--ca-you-text": "light-dark(#b45309, #fbbf24)",
  "--ca-stuck-text": "light-dark(#b91c1c, #f87171)",
};

export const STAGE_META: Record<JobStage, { label: string; short: string; color: string }> = {
  queued: { label: "Waiting to start", short: "Waiting to start", color: "#a1a1aa" },
  working: { label: "Working", short: "Working", color: "#10b981" },
  watch: { label: "Waiting for builds, clusters or jobs", short: "Builds, clusters or jobs", color: "#60a5fa" },
  you: { label: "Waiting on your approval or answer", short: "Waiting on you", color: "#f472b6" },
  review: { label: "In @critic review", short: "In review", color: "#a78bfa" },
  team: { label: "Waiting on a lead or the Chief", short: "Waiting on a lead", color: "#2dd4bf" },
  blocked: { label: "Blocked on a question or decision", short: "Blocked", color: "#f59e0b" },
  stopped: { label: "Stopped or failed, until restarted", short: "Stopped", color: "#ef4444" },
};
const STAGE_ORDER: JobStage[] = ["queued", "working", "watch", "you", "review", "team", "blocked", "stopped"];

function dur(ms: number | null): string {
  if (ms === null || ms < 0) return "—";
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return "<1 min";
  if (mins < 60) return `${mins} min`;
  const hrs = ms / 3_600_000;
  if (hrs < 24) return `${hrs < 10 ? hrs.toFixed(1).replace(/\.0$/, "") : Math.round(hrs)} h`;
  const days = hrs / 24;
  return `${days < 10 ? days.toFixed(1).replace(/\.0$/, "") : Math.round(days)} d`;
}
const lowerFirst = (t: string): string => (/^[A-Z](?:[a-z]|\s)/.test(t) ? t[0]!.toLowerCase() + t.slice(1) : t);
const count = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

function Dot({ status, className }: { status: DesignStatus; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", className)} style={{ backgroundColor: STATUS[status].dot }} />;
}

function StatusChip({ status }: { status: DesignStatus }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-[1px] text-[11px] font-semibold" style={{ backgroundColor: STATUS[status].fill, color: STATUS[status].text }}>
      <Dot status={status} className="size-1.5" />
      {STATUS[status].word}
    </span>
  );
}

function ExampleLink({ example, prefix = "Example" }: { example: DesignExample | null; prefix?: string }) {
  const navigate = useBbNavigate();
  if (!example) return null;
  const linked = Boolean(example.taskId || example.threadId);
  const open = () => {
    if (example.taskId) navigate.toPluginPanel(PANEL_PATH, { subPath: example.taskId });
    else if (example.threadId) navigate.toThread(example.threadId, { split: true });
  };
  const body = (
    <>
      <span className="text-muted-foreground">{prefix}: </span>
      <span className={linked ? "font-medium text-primary group-hover:underline" : "font-medium text-foreground"}>{example.label}</span>
      <span className="text-muted-foreground"> · {example.detail}</span>
      {linked ? <span className="text-primary"> →</span> : null}
    </>
  );
  return linked ? (
    <button type="button" data-design-example="" data-task={example.taskId ?? undefined} data-thread={example.threadId ?? undefined} onClick={open} className="group cursor-pointer text-left text-[11.5px] leading-[16px] [overflow-wrap:anywhere]">
      {body}
    </button>
  ) : (
    <span className="text-[11.5px] leading-[16px] [overflow-wrap:anywhere]">{body}</span>
  );
}

function Picture({ question, takeaway, design, children, id }: { question: string; takeaway: string; design?: ReactNode; children: ReactNode; id: string }) {
  return (
    <section data-design-picture={id} aria-label={question} className="min-w-0 rounded-[8px] border border-border bg-card">
      <div className="border-b border-border-hairline px-3 py-2">
        <h3 className="text-[13.5px] font-semibold leading-5 text-foreground">{question}</h3>
        <p data-takeaway="" className="mt-0.5 text-[12.5px] leading-[18px] text-foreground">
          {takeaway}
        </p>
        {design ? <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground">{design}</p> : null}
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

const panels = {
  routes: "Message routes", handoffs: "Requests and results", time: "Time by stage and member",
  reviews: "Review rounds", stops: "Stops and errors", decisions: "Questions and approvals", rules: "All checks",
};
type Panel = keyof typeof panels;

const related: Record<Exclude<Panel, "rules">, string[]> = {
  routes: ["voice", "forwarded"], handoffs: ["goals"], time: ["start", "repeat-wakes"],
  reviews: ["first-pass", "three-rounds"], stops: ["stops", "start"], decisions: ["pause-check"],
};

// Match the board's one-decimal rate. A window with no runs has no comparable rate.
function stopsPerTen(stops: number, runs: number): number | null {
  return runs > 0 ? Math.round((stops / runs) * 100) / 10 : null;
}

export function DesignView() {
  const rpc = useBoardRpc();
  const [windowHours, setWindowHours] = useState<FlowWindowHours>(168);
  const [panel, setPanel] = useState<Panel | null>(null);
  const { data, error } = useLive(() => rpc.call("flow_map", { windowHours }), [windowHours], {
    realtime: false,
  });
  if (error) return <SettingsListMessage tone="error">{error}</SettingsListMessage>;
  if (!data) return <SettingsListMessage>Loading how the team works…</SettingsListMessage>;
  const d = data.design;
  const { handoffs: h, reviews, stops, decisions } = d;
  const hours = data.windowHours;
  const label = windows.find((w) => w.hours === hours)?.label ?? "7 days";
  const check = (id: string) => d.checks.find((c) => c.id === id)?.status ?? "info";
  const flagged = d.checks.filter((c) => c.status === "warn" || c.status === "bad");
  const goals = data.hierarchy.goals.length;
  const requests = h.requests.chief + h.requests.leads;
  const updates = h.updatesToYou.chief + h.updatesToYou.leads;
  const jobs = h.jobsCreated.reduce((sum, j) => sum + j.count, 0);
  const userRoutes = d.routes.items.filter((r) => r.from === "user" && r.designed && r.total > 0);
  const scheduled = d.routes.items.filter((r) => r.from === "automations" && r.total > 0);
  // Match design.ts: compare the same non-working stage across equal windows.
  const sink = d.time.stages.filter((s) => s.key !== "working" && s.totalMs > 0).sort((a, b) => b.totalMs - a.totalMs)[0];
  const steps: StepSpec[] = [
    { title: "You ask", icon: "MessageSquare", sub: `${requests} messages`, target: "routes",
      status: worst(...userRoutes.map((r) => r.status)), why: "Messages you sent to the Chief or a goal lead" },
    { title: "Chief & leads", icon: "Users", sub: `${goals} open goals · max 3`, target: "handoffs",
      status: check("goals"), why: "The Chief and leads assign jobs. Up to three goals can be open." },
    { title: "Specialist jobs", icon: "Briefcase", sub: stops.stops ? `${stops.stops} silent stops` : `${jobs} created`,
      target: stops.stops ? "stops" : "time",
      status: jobs || stops.runs || stops.stops ? worst(check("stops"), check("start")) : "info", why: "Jobs start when free and report before stopping" },
    { title: "@critic", icon: "ClipboardCheck", sub: reviews.sentBack ? `${reviews.sentBack} needed fixes` : `${reviews.reviewedJobs} reviewed`,
      target: "reviews", status: reviews.reviewedJobs ? worst(check("first-pass"), check("three-rounds")) : "info",
      why: "Aim for one review. The owner decides after three failed rounds." },
    { title: "Back to you", icon: "Inbox", sub: `${updates} updates`, target: "routes",
      status: updates || check("voice") === "bad" ? check("voice") : "info", why: "Only the Chief or a lead updates you" },
  ];
  const support: StepSpec[] = [
    { title: "Automations", icon: "CalendarClock", sub: `${scheduled.reduce((sum, r) => sum + r.total, 0)} messages`, target: "routes",
      status: worst(...scheduled.map((r) => r.status)), why: "Scheduled messages follow the designed routes" },
    { title: "Board & watches", icon: "Bell", sub: check("repeat-wakes") === "ok" ? "Wake on change" : "Repeat wake-ups",
      target: "rules", status: check("repeat-wakes"), why: "The board delivers results and wakes jobs when something changes" },
    { title: "Approval checks", icon: "ShieldCheck", sub: `${decisions.pauses} pauses`, target: "decisions",
      status: check("pause-check"), why: "@critic checks pauses within 15 minutes before a question reaches you" },
  ];
  return (
    <div style={DV_VARS} data-design-view="" className="@container/dv flex flex-col gap-5 text-foreground">
      <BoardHeader title="How does work move?" now={data.now} hours={hours} pending={hours !== windowHours} select={setWindowHours} />
      <section className="rounded-xl border border-border bg-card p-5 @[900px]/dv:p-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-4 text-[13px]">
            {(["ok", "warn", "bad"] as const).map((s) => (
              <span key={s} className="inline-flex items-center gap-2"><Dot status={s} className="size-2.5" />{STATUS[s].word}</span>
            ))}
          </div>
          <button type="button" onClick={() => setPanel("rules")} className="flex cursor-pointer items-center gap-1 rounded-md border border-border px-3 py-1.5 text-[13px] hover:bg-state-hover">
            All checks · {flagged.length} flagged <Icon name="ChevronRight" className="size-3.5" />
          </button>
        </div>
        <div className="mt-5 flex flex-col gap-2 @[840px]/dv:grid @[840px]/dv:grid-cols-5 @[840px]/dv:gap-x-9 @[840px]/dv:gap-y-0">
          <div className="relative col-start-3 col-end-5 mx-[21%] mb-1 hidden h-10 rounded-t-xl border-x-2 border-t-2 border-border @[840px]/dv:block">
            <span className="absolute inset-x-0 -top-3 text-center"><span className="bg-card px-3 text-[13px] text-muted-foreground">Request fixes</span></span>
            <Icon name="ChevronDown" className="absolute -bottom-1 -left-[10px] size-[18px] text-muted-foreground" />
          </div>
          {steps.map((step, i) => (
            <div key={step.title} className="relative row-start-2 flex flex-col items-center">
              {i > 0 && <Icon name="ArrowRight" aria-hidden className="size-6 rotate-90 text-muted-foreground @[840px]/dv:absolute @[840px]/dv:-left-[30px] @[840px]/dv:top-[calc(50%-12px)] @[840px]/dv:rotate-0" />}
              <FlowStep step={step} open={setPanel} />
            </div>
          ))}
          {support.map((step, i) => (
            <div key={step.title} className="row-start-3 flex flex-col items-center" style={{ gridColumn: i + 2 }}>
              <div aria-hidden className="hidden h-12 border-l-2 border-dashed border-border @[840px]/dv:block" />
              <FlowStep step={step} open={setPanel} small />
            </div>
          ))}
        </div>
        <div data-copy="" className="mt-7 text-center text-[15px] text-muted-foreground">
          {h.finished} jobs finished. The Chief or a lead brings results back to you.
        </div>
      </section>
      <div className="grid gap-4 @[790px]/dv:grid-cols-3">
        <Metric label="Biggest time sink" value={sink?.sharePct ?? null} previous={sink?.prevSharePct ?? null} hours={hours} suffix="%"
          note={sink ? STAGE_META[sink.key].label : "No waiting time recorded"} open={() => setPanel("time")} />
        <Metric label="Passed on first review" value={reviews.firstPassPct} previous={reviews.prevFirstPassPct} hours={hours} suffix="%"
          note={`${reviews.rounds.passed} of ${reviews.reviewedJobs} reviewed jobs`} open={() => setPanel("reviews")} />
        <Metric label="Silent stops per 10 runs" hours={hours}
          value={stopsPerTen(stops.stops, stops.runs)} previous={stopsPerTen(stops.prevStops, stops.prevRuns)}
          note={`${stops.stops} stops without reporting in ${stops.runs} runs`} open={() => setPanel("stops")} />
      </div>
      {panel && (
        <Details title={panels[panel]} close={() => setPanel(null)}>
          <div style={DV_VARS} className="@container/dv flex flex-col gap-3 text-foreground">
            <div className="flex flex-wrap gap-2">
              {(Object.keys(panels) as Panel[]).map((id) => (
                <button key={id} type="button" aria-pressed={panel === id} onClick={() => setPanel(id)}
                  className="cursor-pointer rounded-md border border-border px-2 py-1 text-[12px] hover:bg-state-hover aria-pressed:bg-surface-recessed">{panels[id]}</button>
              ))}
            </div>
            <DesignDetails d={d} panel={panel} label={label} />
            {panel !== "rules" && flagged.filter((c) => related[panel].includes(c.id)).map((c) => (
              <div key={c.id} className="flex flex-wrap items-center gap-2 text-[13px]">
                <StatusChip status={c.status} />{c.actual}
                <ExampleLink example={c.example} />
              </div>
            ))}
          </div>
        </Details>
      )}
    </div>
  );
}

// Draw the same symbols in BB clients with different icon libraries.
const symbols = {
  MessageSquare: "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 3V7a3 3 0 0 1 3-3Z M7 9h10M7 13h6",
  Users: "M12 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM1 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1M16 4a4 4 0 0 1 0 8m2 2a5 5 0 0 1 4 5v1",
  Briefcase: "M4 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M2 12q10 4 20 0M12 13v3",
  ClipboardCheck: "M8 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 3h8v4H8ZM8 14l3 3 5-6",
  Inbox: "M3 13l3-9h12l3 9v7H3ZM3 13h5l2 3h4l2-3h5M12 7v5m-2-2 2 2 2-2",
  CalendarClock: "M20 9V5H3v15h7M7 3v4m9-4v4M3 10h9M22 17a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM17 14v3l2 1",
  Bell: "M5 10a7 7 0 1 1 14 0v4l2 4H3l2-4ZM10 21q2 2 4 0M12 2v1",
  ShieldCheck: "M12 2 3 6v5q0 7 9 11 9-4 9-11V6ZM8 12l3 3 5-6",
};

interface StepSpec {
  title: string; icon: keyof typeof symbols; sub: string; target: Panel; status: DesignStatus; why: string;
}

function worst(...statuses: DesignStatus[]): DesignStatus {
  return statuses.includes("bad") ? "bad" : statuses.includes("warn") ? "warn" : statuses.includes("ok") ? "ok" : "info";
}

function FlowStep({ step, open, small }: { step: StepSpec; open: (panel: Panel) => void; small?: boolean }) {
  const tone = STATUS[step.status];
  return (
    <button type="button" data-step={step.title} data-status={step.status} aria-haspopup="dialog" aria-label={`${step.title} · ${step.sub} · ${tone.word}`}
      title={`${tone.word} · ${step.why}`} onClick={() => open(step.target)}
      className={cn("flex w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border px-1 py-3 hover:ring-2 hover:ring-current",
        small ? "min-h-[108px]" : "min-h-[152px]")}
      style={{ color: tone.text, borderColor: `color-mix(in srgb, ${tone.dot} 44%, var(--card))`, backgroundColor: small ? "var(--card)" : tone.fill }}>
      <svg aria-hidden viewBox="0 0 24 24" className={small ? "size-6" : "mb-1 size-8"} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d={symbols[step.icon]} />
      </svg>
      <span className={cn("font-semibold text-foreground", small ? "text-[14px]" : "text-[17px]")}>{step.title}</span>
      <span className="text-[13px] font-medium tabular-nums">{step.sub}</span>
    </button>
  );
}

function DesignDetails({ d, panel, label }: { d: Design; panel: Panel; label: string }) {
  switch (panel) {
    case "routes": return (
      <Picture
        id="routes"
        question="Who talks to whom, and do messages stay on the designed routes?"
        takeaway={d.routes.takeaway}
        design="Design: you talk only to the Chief (new requests, work across goals) and each goal's lead. Specialists never write to you. A job's result goes straight to whoever asked; the board delivers it and wakes waiting jobs."
      >
        <TeamRoutes routes={d.routes.items} />
      </Picture>
    );
    case "handoffs": return (
      <Picture
        id="handoffs"
        question="How does a request become jobs, and how do results come back?"
        takeaway={d.handoffs.takeaway}
        design="The Chief opens a goal with a lead. Leads, desks and the Chief assign jobs. Results return to whoever asked, then the lead or Chief updates you. For reports, only the job sends material to @writer. The board sends confirmation after review."
      >
        <Handoffs h={d.handoffs} />
      </Picture>
    );
    case "time": return (
      <Picture
        id="time"
        question="Where does a finished job's time go?"
        takeaway={d.time.takeaway}
        design={`Design: a job starts when it is free to, works, waits on watches instead of polling, gets one fresh @critic review and is done. Box borders turn amber or red at display thresholds chosen for this page. ${d.time.finishedJobs} jobs finished; median ${dur(d.time.medianJobMs)} from creation to done.`}
      >
        <JobPath time={d.time} reviews={d.reviews} />
      </Picture>
    );
    case "reviews": return (
        <Picture
          id="reviews"
          question="Do reviews pass the first time?"
          takeaway={d.reviews.takeaway}
          design="@critic starts fresh, then checks earlier findings first. A second rejection moves the job to a new worker. After three, the owner decides."
        >
          <Reviews reviews={d.reviews} />
        </Picture>
    );
    case "stops": return (
        <Picture
          id="stops"
          question="Which harnesses stop without reporting, or fail?"
          takeaway={d.stops.takeaway}
          design="A silent stop ends a turn without a result, question or watch. The board nudges the worker, tries a replacement or nudges again on the second stop, then holds the job for its owner on the third. An agent error means the harness or its thread failed."
        >
          <Stops stops={d.stops} />
        </Picture>
    );
    case "decisions": return (
      <Picture
        id="decisions"
        question="How do pauses and approvals reach you, and how long do they wait?"
        takeaway={d.decisions.takeaway}
        design="@critic checks whether a job really needs you. Only the lead or Chief asks you and records your answer. Times run from the question to the recorded answer or approval decision."
      >
        <Decisions decisions={d.decisions} />
      </Picture>
    );
    case "rules": return <><Summary design={d} /><RuleTable design={d} windowLabel={label} /></>;
  }
}

// ---------------------------------------------------------------- one-minute summary

function Summary({ design }: { design: Design }) {
  const off = design.checks.filter((c) => c.status === "bad");
  const drift = design.checks.filter((c) => c.status === "warn");
  const rows: { label: string; body: ReactNode; status: DesignStatus }[] = [
    { label: "Biggest time sink", body: design.summary.timeSink, status: "info" },
    {
      label: "Where it deviates now",
      status: off.length ? "bad" : drift.length ? "warn" : "ok",
      body: off.length || drift.length ? (
        <span className="flex flex-wrap gap-1.5">
          {[...off, ...drift].map((c) => (
            <SummaryChip key={c.id} check={c} />
          ))}
        </span>
      ) : (
        "Every rule with a target is being met."
      ),
    },
    {
      label: "Compared with before",
      status: "info",
      body:
        design.summary.better.length || design.summary.worse.length ? (
          <span className="flex flex-col gap-0.5">
            {([["Better", design.summary.better, "var(--ca-run-text)"], ["Worse", design.summary.worse, "var(--ca-stuck-text)"]] as const).map(([word, list, color]) =>
              list.length ? (
                <span key={word}>
                  <span className="font-semibold" style={{ color }}>{word}: </span>
                  {list.map((c, i) => (
                    <span key={c.rule}>
                      {i > 0 ? "; " : ""}
                      {lowerFirst(c.rule)} <span className="text-muted-foreground">({c.actual}{c.before ? `, was ${c.before}` : ""})</span>
                    </span>
                  ))}
                </span>
              ) : null,
            )}
          </span>
        ) : (
          "No change from the window before."
        ),
    },
  ];
  return (
    <section data-design-summary="" aria-label="In one minute" className="rounded-[8px] border border-border bg-card">
      {rows.map((r, i) => (
        <div key={r.label} className={cn("grid grid-cols-1 gap-1 px-3 py-2 @[640px]/dv:grid-cols-[170px_1fr] @[640px]/dv:gap-3", i > 0 && "border-t border-border-hairline")}>
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
            <Dot status={r.status} />
            {r.label}
          </div>
          <div className="text-[12.5px] leading-[18px] text-foreground">{r.body}</div>
        </div>
      ))}
    </section>
  );
}

function SummaryChip({ check: c }: { check: Design["checks"][number] }) {
  const navigate = useBbNavigate();
  const ex = c.example;
  const open = ex?.taskId
    ? () => navigate.toPluginPanel(PANEL_PATH, { subPath: ex.taskId as string })
    : ex?.threadId
      ? () => navigate.toThread(ex.threadId as string, { split: true })
      : null;
  const body = (
    <>
      <Dot status={c.status} className="size-1.5" />
      <span className="font-medium" style={{ color: STATUS[c.status].text }}>{c.rule}</span>
      <span className="text-muted-foreground">· {c.actual}</span>
      {open ? <span className="text-primary">→</span> : null}
    </>
  );
  const cls = "inline-flex items-center gap-1 rounded-[5px] px-1.5 py-[1px] text-left text-[12px]";
  return open ? (
    <button type="button" data-design-example="" data-task={ex?.taskId ?? undefined} data-thread={ex?.threadId ?? undefined} title={ex ? `${ex.label} · ${ex.detail}` : undefined} onClick={open} className={cn(cls, "cursor-pointer hover:underline")} style={{ backgroundColor: STATUS[c.status].fill }}>
      {body}
    </button>
  ) : (
    <span className={cls} style={{ backgroundColor: STATUS[c.status].fill }}>{body}</span>
  );
}

// ---------------------------------------------------------------- who talks to whom

const NODE_W = 172;
const NODE_H = 56;
const NODES: Record<FlowRole, { x: number; y: number; label: string; sub: string }> = {
  user: { x: 550, y: 40, label: "You", sub: "Talk to the Chief or a lead" },
  chief: { x: 190, y: 180, label: "Chief", sub: "New requests, cross-goal work" },
  critic: { x: 550, y: 180, label: "@critic", sub: "Reviews jobs, signs off goals" },
  leads: { x: 910, y: 180, label: "Goal leads", sub: "One voice per goal" },
  automations: { x: 190, y: 330, label: "Automations", sub: "Scheduled reminders" },
  workers: { x: 550, y: 330, label: "Jobs", sub: "Do the work, report once" },
  desks: { x: 910, y: 330, label: "Member desks", sub: "Specialists; start jobs" },
  board: { x: 550, y: 460, label: "Board & watchers", sub: "Delivers results, wakes jobs" },
};
/** Bends that keep a line off the boxes it passes (checked by sampling each curve). Keyed by the sorted pair. */
const BEND: Record<string, number> = {
  "chief|leads": -130,
  "board|critic": 200,
  "automations|desks": 100,
  "automations|leads": 260,
  "critic|desks": 50,
  "board|chief": -60,
};
const LABEL_TS = [0.5, 0.44, 0.56, 0.38, 0.62, 0.32, 0.68, 0.26, 0.74, 0.2, 0.8, 0.15, 0.85];

interface Pair {
  key: string;
  a: FlowRole;
  b: FlowRole;
  total: number;
  forwarded: number;
  designed: boolean;
  status: DesignStatus;
  routes: DesignRoute[];
}

const RANK: Record<DesignStatus, number> = { bad: 3, warn: 2, info: 1, ok: 0 };

function pairsOf(routes: readonly DesignRoute[]): Pair[] {
  const map = new Map<string, Pair>();
  for (const r of routes) {
    if (r.from === r.to) continue;
    const [a, b] = [r.from, r.to].sort() as [FlowRole, FlowRole];
    const key = `${a}|${b}`;
    const p = map.get(key) ?? { key, a, b, total: 0, forwarded: 0, designed: false, status: "ok" as DesignStatus, routes: [] };
    p.total += r.total;
    p.forwarded += r.forwarded;
    p.designed ||= r.designed;
    if (r.total > 0 || r.designed) p.routes.push(r);
    if (RANK[r.status] > RANK[p.status]) p.status = r.status;
    map.set(key, p);
  }
  // The map labels both directions together. Keep individual warnings in the list below.
  for (const p of map.values()) {
    if (p.designed && p.status !== "bad" && p.total) p.status = p.forwarded >= 5 && p.forwarded * 5 >= p.total ? "warn" : "ok";
  }
  // You may start a job yourself; that is your choice, not a team deviation, so it is not drawn.
  return [...map.values()].filter((p) => (p.total > 0 || p.designed) && (p.designed || p.status !== "info"));
}

function geometry(p: Pair) {
  const A = NODES[p.a];
  const B = NODES[p.b];
  const bend = BEND[p.key] ?? 0;
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len = Math.hypot(dx, dy) || 1;
  const cx = (A.x + B.x) / 2 + (-dy / len) * bend;
  const cy = (A.y + B.y) / 2 + (dx / len) * bend;
  const clip = (x: number, y: number, tx: number, ty: number) => {
    const ddx = tx - x;
    const ddy = ty - y;
    const s = Math.min(Math.abs(ddx) > 0.01 ? (NODE_W / 2 + 3) / Math.abs(ddx) : Infinity, Math.abs(ddy) > 0.01 ? (NODE_H / 2 + 3) / Math.abs(ddy) : Infinity);
    return { x: x + ddx * s, y: y + ddy * s };
  };
  const s = clip(A.x, A.y, cx, cy);
  const e = clip(B.x, B.y, cx, cy);
  const at = (t: number) => ({ x: (1 - t) ** 2 * s.x + 2 * (1 - t) * t * cx + t * t * e.x, y: (1 - t) ** 2 * s.y + 2 * (1 - t) * t * cy + t * t * e.y });
  return { d: `M ${s.x.toFixed(1)} ${s.y.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${e.x.toFixed(1)} ${e.y.toFixed(1)}`, at };
}

interface Placed {
  pair: Pair;
  d: string;
  /** Empty when the route is too small to label; its line and tooltip still show. */
  lines: string[];
  h: number;
  x: number;
  y: number;
  w: number;
}

const SHORT: Record<FlowRole, string> = { user: "You", chief: "Chief", leads: "Leads", critic: "@critic", desks: "Desks", workers: "Jobs", board: "Board", automations: "Automations" };
const ORDER: FlowRole[] = ["user", "chief", "leads", "critic", "desks", "workers", "board", "automations"];

/**
 * Line 1 names the route and its messages both ways, so a label reads right even where lines
 * cross. Line 2, when it matters: the share only passed along.
 */
const labelLines = (p: Pair): string[] => {
  const [a, b] = [p.a, p.b].sort((x, y) => ORDER.indexOf(x) - ORDER.indexOf(y)) as [FlowRole, FlowRole];
  const name = `${SHORT[a]} ↔ ${SHORT[b]}`;
  const fwdPct = p.total ? Math.round((p.forwarded / p.total) * 100) : 0;
  if (!p.total) return [`${name}: unused`];
  return fwdPct >= 5 ? [`${name}: ${count(p.total)}`, `${fwdPct}% only passed along`] : [`${name}: ${count(p.total)}`];
};

/**
 * Put each count on its own line where it covers no box, no other count and no other line, so
 * it is clear which line it belongs to. Busiest routes first; if no spot is clear, the spot that
 * crosses the fewest other lines.
 */
function placeLabels(pairs: readonly Pair[]): Placed[] {
  const boxes = (Object.values(NODES) as { x: number; y: number }[]).map((n) => ({ x: n.x - NODE_W / 2 - 3, y: n.y - NODE_H / 2 - 3, w: NODE_W + 6, h: NODE_H + 6 }));
  const hit = (b: { x: number; y: number; w: number; h: number }) => boxes.some((o) => b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h);
  const samples = new Map(pairs.map((p) => {
    const g = geometry(p);
    return [p.key, Array.from({ length: 61 }, (_, i) => g.at(i / 60))];
  }));
  const crossings = (key: string, b: { x: number; y: number; w: number; h: number }) => {
    let n = 0;
    for (const [other, pts] of samples) {
      if (other !== key && pts.some((q) => q.x > b.x - 6 && q.x < b.x + b.w + 6 && q.y > b.y - 6 && q.y < b.y + b.h + 6)) n++;
    }
    return n;
  };
  const all = pairs.reduce((n, p) => n + p.total, 0);
  return [...pairs]
    .sort((a, b) => RANK[b.status] - RANK[a.status] || b.total - a.total)
    .map((pair) => {
      const g = geometry(pair);
      // Label flagged routes and those carrying at least 5% of messages; the rest stay unlabeled
      // lines with a tooltip and the click-through detail.
      if (pair.status === "ok" && pair.total < all * 0.05) return { pair, d: g.d, lines: [], x: 0, y: 0, w: 0, h: 0 };
      const lines = labelLines(pair);
      const w = Math.max(...lines.map((l) => l.length)) * 6.2 + 16;
      const h = lines.length > 1 ? 32 : 19;
      let best = g.at(0.5);
      let bestScore = Infinity;
      for (const t of LABEL_TS) {
        const pt0 = g.at(t);
        const box = { x: pt0.x - w / 2, y: pt0.y - h / 2, w, h };
        if (hit(box)) continue;
        const score = crossings(pair.key, box);
        if (score < bestScore) {
          best = pt0;
          bestScore = score;
          if (score === 0) break;
        }
      }
      boxes.push({ x: best.x - w / 2, y: best.y - h / 2, w, h });
      return { pair, d: g.d, lines, x: best.x, y: best.y, w, h };
    });
}

function TeamRoutes({ routes }: { routes: readonly DesignRoute[] }) {
  const pairs = useMemo(() => pairsOf(routes), [routes]);
  const placed = useMemo(() => placeLabels(pairs), [pairs]);
  const [selected, setSelected] = useState<string | null>(null);
  const max = Math.max(1, ...pairs.map((p) => p.total));
  const flagged = routes.filter((p) => p.from !== p.to && (p.status === "warn" || p.status === "bad")).sort((a, b) => RANK[b.status] - RANK[a.status] || b.forwarded - a.forwarded);
  const sel = pairs.find((p) => p.key === selected) ?? null;
  const colorOf = (p: Pair) => (p.status === "bad" ? "var(--ca-stuck)" : p.status === "warn" ? "var(--ca-you)" : p.total ? "var(--ca-edge)" : "var(--border)");
  return (
    <div className="flex flex-col gap-2.5">
      <div className="overflow-x-auto">
        <svg viewBox="0 0 1100 500" className="block h-auto w-full min-w-[640px]" role="img" aria-label="Designed message routes with live counts">
          {placed.map(({ pair: p, d }) => {
            const w = p.total ? 1.4 + 6 * Math.sqrt(p.total / max) : 1;
            const active = selected === p.key;
            return (
              <g key={p.key} data-design-route={p.key} data-status={p.status} className="cursor-pointer" onClick={() => setSelected(active ? null : p.key)}>
                <title>{routeTitle(p)}</title>
                <path d={d} fill="none" stroke="transparent" strokeWidth={14} />
                <path d={d} fill="none" stroke={colorOf(p)} strokeWidth={active ? w + 1.5 : w} strokeDasharray={!p.designed ? "6 4" : p.total ? undefined : "3 4"} strokeLinecap="round" opacity={p.total ? 0.9 : 0.7} />
              </g>
            );
          })}
          {placed.filter((l) => l.lines.length).map(({ pair: p, lines, x, y, w: labelW, h: labelH }) => (
            <g key={`label-${p.key}`} data-route-label={p.key} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`} className="cursor-pointer" onClick={() => setSelected(selected === p.key ? null : p.key)}>
              <rect x={-labelW / 2} y={-labelH / 2} width={labelW} height={labelH} rx={8} fill="var(--card)" stroke={p.status === "ok" || p.status === "info" ? "var(--border)" : colorOf(p)} />
              {lines.map((line, i) => (
                <text key={line} textAnchor="middle" y={lines.length > 1 ? (i ? 11 : -2) : 4} fontSize={i ? 10.5 : 11.5} fontWeight={i ? 500 : 650} fill={p.status === "bad" ? "var(--ca-stuck-text)" : p.status === "warn" ? "var(--ca-you-text)" : i ? "var(--muted-foreground)" : "var(--foreground)"}>
                  {line}
                </text>
              ))}
            </g>
          ))}
          {(Object.keys(NODES) as FlowRole[]).map((role) => {
            const n = NODES[role];
            const you = role === "user";
            return (
              <g key={role} data-design-node={role} transform={`translate(${n.x - NODE_W / 2} ${n.y - NODE_H / 2})`}>
                <rect width={NODE_W} height={NODE_H} rx={9} fill={you ? "var(--ca-next-fill)" : "var(--card)"} stroke={you ? "var(--ca-next)" : "var(--ca-frame)"} strokeWidth={1.2} />
                <text x={NODE_W / 2} y={23} textAnchor="middle" fontSize={13.5} fontWeight={650} fill="var(--foreground)">
                  {n.label}
                </text>
                <text x={NODE_W / 2} y={40} textAnchor="middle" fontSize={11} fill="var(--muted-foreground)">
                  {n.sub}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-muted-foreground">
        <Legend line="var(--ca-edge)" label="Designed route: messages both ways, thicker = more" />
        <Legend line="var(--ca-you)" label="At least 20% passed along (5+ messages, both ways combined)" />
        <Legend line="var(--ca-stuck)" dash="6 4" label="Not in the design" />
        <Legend line="var(--border)" dash="3 4" label="Designed, unused in this window" />
        <span>Click a line for counts by direction.</span>
      </div>
      {sel ? <RouteDetail pair={sel} onClose={() => setSelected(null)} /> : null}
      {flagged.length ? (
        <div className="flex flex-col gap-1 rounded-[6px] bg-surface-recessed px-2.5 py-2">
          <span className="text-[11.5px] font-semibold">Warnings by direction · one way can exceed the threshold even when the combined route does not</span>
          {flagged.map((r) => (
            <div key={`${r.from}-${r.to}`} data-flagged-route={`${r.from}-${r.to}`} data-status={r.status} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]">
              <Dot status={r.status} className="translate-y-[-1px]" />
              <span className="font-medium">{NODES[r.from].label} → {NODES[r.to].label}</span>
              <span className="text-muted-foreground">
                {r.designed ? `${r.forwarded} of ${r.total} only passed along` : `${r.total} messages off the design`}
              </span>
              <ExampleLink example={r.example} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function routeTitle(p: Pair): string {
  return p.routes
    .map((r) => `${NODES[r.from].label} → ${NODES[r.to].label}: ${r.total} messages${r.forwarded ? `, ${r.forwarded} only passed along` : ""}${r.designed ? "" : " (not in the design)"}`)
    .join("\n");
}

function RouteDetail({ pair, onClose }: { pair: Pair; onClose: () => void }) {
  return (
    <div data-route-detail={pair.key} className="rounded-[6px] border border-border-hairline bg-surface-recessed px-2.5 py-2 text-[12px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{NODES[pair.a].label} and {NODES[pair.b].label}</span>
        <button type="button" onClick={onClose} className="cursor-pointer text-[11.5px] text-muted-foreground hover:text-foreground">Close</button>
      </div>
      {pair.routes.map((r) => (
        <div key={`${r.from}-${r.to}`} className="mt-1 flex flex-wrap items-baseline gap-x-2">
          <Dot status={r.status} />
          <span>{NODES[r.from].label} → {NODES[r.to].label}</span>
          <span className="tabular-nums text-muted-foreground">
            {r.total} messages{r.forwarded ? `, ${r.forwarded} only passed along` : ""}{r.designed ? "" : " · not in the design"}
          </span>
          <ExampleLink example={r.example} />
        </div>
      ))}
    </div>
  );
}

function Legend({ line, dash, label }: { line: string; dash?: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="22" height="6" aria-hidden>
        <line x1="1" y1="3" x2="21" y2="3" stroke={line} strokeWidth="2.5" strokeDasharray={dash} strokeLinecap="round" />
      </svg>
      {label}
    </span>
  );
}

// ---------------------------------------------------------------- request to result

function Handoffs({ h }: { h: Design["handoffs"] }) {
  const list = (rows: { who: string; count: number }[]) => rows.map((r) => `${r.who} ${r.count}`).join(" · ") || "none";
  const created = h.jobsCreated.reduce((n, r) => n + r.count, 0);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1.5 @[700px]/dv:flex-row @[700px]/dv:items-stretch">
        <Step title="You ask" value={String(h.requests.chief + h.requests.leads)} sub={`${h.requests.chief} to the Chief, ${h.requests.leads} to goal leads`} />
        <Arrow />
        <Step title="Goals opened" value={String(h.goalsOpened)} sub="each with its own lead, your contact for it" />
        <Arrow />
        <Step title="Jobs started" value={String(created)} sub={`by ${list(h.jobsCreated)}`} />
        <Arrow label="review" />
        <Step title="Finished, back to who asked" value={String(h.finished)} sub={`to ${list(h.resultsTo)} · ${h.reviewed} after @critic review`} />
        <Arrow />
        <Step title="Updates to you" value={String(h.updatesToYou.chief + h.updatesToYou.leads)} sub={`${h.updatesToYou.leads} from goal leads, ${h.updatesToYou.chief} from the Chief`} />
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 rounded-[6px] bg-surface-recessed px-2.5 py-1.5 text-[11.5px] leading-[16px]">
        <span className="font-semibold">Reports</span>
        <span>{h.writer.jobsSent} jobs sent material to @writer → {h.writer.noticesAfterReview} automatic review notices expected.</span>
        <span className="text-muted-foreground">@writer also received {h.writer.otherSenders} other requests.</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- where time goes

function StageBox({ stage, extra, off }: { stage: Design["time"]["stages"][number]; extra?: ReactNode; off?: boolean }) {
  const meta = STAGE_META[stage.key];
  const flagged = stage.status === "warn" || stage.status === "bad";
  return (
    <div
      data-stage={stage.key}
      data-status={stage.status}
      className={cn("flex min-w-0 flex-1 flex-col gap-0.5 rounded-[7px] border bg-card px-2.5 py-2", off ? "border-dashed" : "")}
      style={{ borderColor: flagged ? STATUS[stage.status].dot : "var(--ca-card-line)" }}
    >
      <div className="flex items-start gap-1.5 text-[11.5px] font-semibold leading-4">
        <span aria-hidden className="mt-[3px] inline-block size-2.5 shrink-0 rounded-[3px]" style={{ backgroundColor: meta.color }} />
        <span className="min-w-0">{meta.label}</span>
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className="text-[19px] font-semibold tabular-nums leading-6" style={flagged ? { color: STATUS[stage.status].text } : undefined}>
          {Math.round(stage.sharePct)}%
        </span>
        <span className="text-[11px] text-muted-foreground">of time</span>
      </div>
      <div className="text-[11px] leading-[15px] text-muted-foreground tabular-nums">
        {stage.jobs ? `${stage.jobs} jobs · median ${dur(stage.medianMs)} each` : "No jobs"}
        {stage.prevSharePct !== null ? ` · ${Math.round(stage.prevSharePct)}% before` : ""}
      </div>
      {extra}
      {flagged ? <ExampleLink example={stage.example} prefix="Longest" /> : null}
    </div>
  );
}

function Arrow({ label }: { label?: string }) {
  return (
    <div aria-hidden className="flex shrink-0 flex-col items-center justify-center px-0.5 text-[10.5px] text-muted-foreground">
      <span className="text-[15px] leading-none">→</span>
      {label ? <span className="max-w-[64px] text-center leading-[12px]">{label}</span> : null}
    </div>
  );
}

function JobPath({ time, reviews }: { time: Design["time"]; reviews: Design["reviews"] }) {
  const by = new Map(time.stages.map((s) => [s.key, s]));
  const st = (k: JobStage) => by.get(k) as Design["time"]["stages"][number];
  const sentBack = reviews.sentBack;
  const prevTotal = time.stages.reduce((n, s) => n + (s.prevSharePct ?? 0), 0);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5 @[700px]/dv:flex-row @[700px]/dv:items-stretch">
        <StageBox stage={st("queued")} />
        <Arrow />
        <StageBox stage={st("working")} />
        <Arrow label="waits" />
        <StageBox stage={st("watch")} />
        <Arrow label="reports" />
        <StageBox
          stage={st("review")}
          extra={
            reviews.reviewedJobs ? (
              <div className="text-[11px] leading-[15px] tabular-nums" style={{ color: sentBack ? "var(--ca-you-text)" : undefined }}>
                {sentBack} of {reviews.reviewedJobs} got at least one request for fixes
              </div>
            ) : null
          }
        />
        <Arrow />
        <div className="flex shrink-0 items-center justify-center rounded-[7px] border border-border bg-surface-recessed px-3 py-2 text-[12px] font-semibold">Done</div>
      </div>
      <div className="flex flex-col gap-1">
        <div className="text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">Waiting on people, and stops (dashed: off the designed path)</div>
        <div className="flex flex-col gap-1.5 @[700px]/dv:flex-row">
          <StageBox stage={st("you")} />
          <StageBox stage={st("team")} />
          <StageBox stage={st("blocked")} off />
          <StageBox stage={st("stopped")} off />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <ShareBar label="This window" shares={time.stages.map((s) => ({ key: s.key, pct: s.sharePct }))} />
        {prevTotal > 0 ? <ShareBar label="Window before" shares={time.stages.map((s) => ({ key: s.key, pct: s.prevSharePct ?? 0 }))} /> : null}
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 pt-0.5 text-[11px] text-muted-foreground">
          {STAGE_ORDER.map((k) => (
            <span key={k} className="inline-flex items-center gap-1">
              <span aria-hidden className="inline-block size-2 rounded-[2px]" style={{ backgroundColor: STAGE_META[k].color }} />
              {STAGE_META[k].short}
            </span>
          ))}
        </div>
      </div>
      {time.members.length ? <MemberTimes members={time.members} /> : null}
    </div>
  );
}

function ShareBar({ label, shares }: { label: string; shares: { key: JobStage; pct: number }[] }) {
  return (
    <div className="grid grid-cols-[96px_1fr] items-center gap-2 text-[11.5px]">
      <span className="text-muted-foreground">{label}</span>
      <div className="flex h-4 overflow-hidden rounded-[4px] bg-surface-recessed" role="img" aria-label={`${label}: ${shares.filter((s) => s.pct >= 1).map((s) => `${STAGE_META[s.key].short} ${Math.round(s.pct)}%`).join(", ")}`}>
        {STAGE_ORDER.map((k) => {
          const pct = shares.find((s) => s.key === k)?.pct ?? 0;
          return pct > 0 ? (
            <div key={k} title={`${STAGE_META[k].label}: ${Math.round(pct)}%`} className="flex items-center justify-center overflow-hidden text-[10px] font-semibold text-white" style={{ width: `${pct}%`, backgroundColor: STAGE_META[k].color }}>
              {pct >= 7 ? `${Math.round(pct)}%` : ""}
            </div>
          ) : null;
        })}
      </div>
    </div>
  );
}

function MemberTimes({ members }: { members: Design["time"]["members"] }) {
  const max = Math.max(1, ...members.map((m) => m.avgTotalMs));
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-[12px] font-semibold">Average finished job by member</span>
        <span className="text-[11px] text-muted-foreground">all bars on one time scale; the longest is {dur(max)}</span>
      </div>
      {members.map((m) => (
        <div key={m.member} data-member-time={m.member} className="grid grid-cols-[96px_1fr_auto] items-center gap-2 text-[11.5px]">
          <span className="truncate font-medium">{m.member}</span>
          <div className="flex h-3 overflow-hidden rounded-[3px]" style={{ width: `${Math.max(2, (m.avgTotalMs / max) * 100)}%` }}>
            {STAGE_ORDER.map((k) => {
              const ms = m.avgMs[k] ?? 0;
              return ms > 0 ? <div key={k} title={`${STAGE_META[k].label}: ${dur(ms)}`} style={{ width: `${(ms / m.avgTotalMs) * 100}%`, backgroundColor: STAGE_META[k].color }} /> : null;
            })}
          </div>
          <span className="tabular-nums text-muted-foreground">
            {dur(m.avgTotalMs)} · {m.jobs} jobs
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- reviews

function Reviews({ reviews }: { reviews: Design["reviews"] }) {
  const total = Math.max(1, reviews.reviewedJobs);
  const parts = [
    { label: "Passed in one round", n: reviews.rounds.passed, color: "var(--ca-run)" },
    { label: "Fixes requested, no second review", n: reviews.rounds.sentBackOnce, color: "var(--ca-slate)" },
    { label: "2 rounds", n: reviews.rounds.two, color: "#f59e0b" },
    { label: "3 rounds", n: reviews.rounds.three, color: "#ea580c" },
    { label: "More than 3", n: reviews.rounds.more, color: "var(--ca-stuck)" },
  ];
  return (
    <div className="flex flex-col gap-2.5">
      <div>
        <div className="flex h-5 overflow-hidden rounded-[4px] bg-surface-recessed" role="img" aria-label={parts.map((p) => `${p.label}: ${p.n}`).join(", ")}>
          {parts.map((p) =>
            p.n ? (
              <div key={p.label} title={`${p.label}: ${p.n} jobs`} className="flex items-center justify-center text-[10.5px] font-semibold text-white" style={{ width: `${(p.n / total) * 100}%`, backgroundColor: p.color }}>
                {p.n / total >= 0.08 ? p.n : ""}
              </div>
            ) : null,
          )}
        </div>
        <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
          {parts.map((p) => (
            <span key={p.label} className="inline-flex items-center gap-1 tabular-nums">
              <span aria-hidden className="inline-block size-2 rounded-[2px]" style={{ backgroundColor: p.color }} />
              {p.label} {p.n}
            </span>
          ))}
        </div>
      </div>
      {reviews.members.length ? (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <span className="text-[12px] font-semibold">Pass the first time, by member</span>
            <span className="text-[11px] text-muted-foreground">green 70% or more · amber 50–69% · red under 50% (display thresholds)</span>
          </div>
          {reviews.members.map((m) => (
            <div key={m.member} data-review-member={m.member} data-status={m.firstPassPct >= 70 ? "ok" : m.firstPassPct >= 50 ? "warn" : "bad"} className="flex flex-col gap-0.5">
            <div className="grid grid-cols-[84px_1fr_auto] items-center gap-2 text-[11.5px]">
              <span className="truncate font-medium">{m.member}</span>
              <div className="h-2.5 overflow-hidden rounded-[3px] bg-surface-recessed">
                <div className="h-full" style={{ width: `${m.firstPassPct}%`, backgroundColor: m.firstPassPct >= 70 ? "var(--ca-run)" : m.firstPassPct >= 50 ? "var(--ca-you)" : "var(--ca-stuck)" }} />
              </div>
              <span className="tabular-nums text-muted-foreground">
                {Math.round(m.firstPassPct)}% of {m.jobs} · {m.sentBack} sent back · {m.avgRounds} rounds avg
              </span>
            </div>
            {m.firstPassPct < 70 ? <ExampleLink example={m.example} prefix="Most rounds" /> : null}
            </div>
          ))}
        </div>
      ) : null}
      {reviews.stepUps.length ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
          <span className="font-semibold">Moved to a new worker:</span>
          {reviews.stepUps.map((s) => (
            <span key={s.reason} className="rounded-[4px] border border-border-hairline bg-surface-recessed px-1.5 py-[1px] tabular-nums">
              {s.reason} <strong>{s.count}</strong>
            </span>
          ))}
        </div>
      ) : null}
      <ExampleLink example={reviews.worst} prefix="Most rounds" />
    </div>
  );
}

// ---------------------------------------------------------------- harnesses

function Stops({ stops }: { stops: Design["stops"] }) {
  const ranked = stops.harnesses.filter((h) => h.runs >= 5);
  const small = stops.harnesses.filter((h) => h.runs < 5);
  const max = Math.max(3, ...ranked.map((h) => h.per10 ?? 0));
  return (
    <div className="flex flex-col gap-2.5">
      <div className="overflow-hidden rounded-[6px] border border-border-hairline">
        {stops.tiers.map((t, i) => (
          <div key={t.tier} className={cn("grid grid-cols-[104px_1fr] gap-2 px-2 py-1 text-[11.5px]", i > 0 && "border-t border-border-hairline")}>
            <span className="font-semibold">{t.tier}</span>
            <span className="min-w-0">
              <span className="text-muted-foreground">{t.who}: </span>
              {t.harnesses.length ? t.harnesses.join(", ") : "not set"}
            </span>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="text-[12px] font-semibold">Silent stops per 10 job runs · at least 5 runs</div>
        <div className="text-[11px] text-muted-foreground">Red at 1 or more per 10. Amber for fewer stops or an error alone. These are display thresholds. Errors include reviews and are counted separately.</div>
        {ranked.map((h) => (
          <div key={h.label} data-harness-stops={h.label} data-status={h.status} className="flex flex-col gap-0.5">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2 text-[11.5px]">
              <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                <Dot status={h.status} />
                <span className="min-w-0 font-medium">{h.label}</span>
                {h.tiers.length ? <span className="shrink-0 text-muted-foreground">({h.tiers.join(", ")})</span> : <span className="shrink-0 text-muted-foreground">(no longer drawn)</span>}
              </span>
              <span className="tabular-nums text-muted-foreground">
                <strong className="text-foreground">{h.per10 ?? "—"} per 10</strong> · {h.stops} {h.stops === 1 ? "stop" : "stops"}, {h.failures} {h.failures === 1 ? "error" : "errors"} · {h.runs} job {h.runs === 1 ? "run" : "runs"}, {h.reviews} {h.reviews === 1 ? "review" : "reviews"}
              </span>
            </div>
            <div className="h-2.5 overflow-hidden rounded-[3px] bg-surface-recessed">
              <div className="h-full" style={{ width: `${Math.min(100, ((h.per10 ?? 0) / max) * 100)}%`, backgroundColor: STATUS[h.status].dot }} title={`${h.per10 ?? "—"} per 10 job runs`} />
            </div>
            {h.status === "warn" || h.status === "bad" ? <ExampleLink example={h.example} prefix={h.stops ? "Latest stop" : "Latest error"} /> : null}
          </div>
        ))}
        {small.length ? <div className="mt-1 text-[12px] font-semibold">Too few runs to compare · stops and errors only</div> : null}
        {small.map((h) => (
          <div key={h.label} data-harness-stops={h.label} data-status={h.status} className="text-[11.5px] text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-1.5">
              <Dot status={h.status} />
              <span className="font-medium">{h.label}</span>
              <span>{h.stops} {h.stops === 1 ? "stop" : "stops"}, {h.failures} {h.failures === 1 ? "error" : "errors"} · {h.runs} job {h.runs === 1 ? "run" : "runs"}, {h.reviews} {h.reviews === 1 ? "review" : "reviews"}</span>
            </div>
            <ExampleLink example={h.example} prefix={h.stops ? "Latest stop" : "Latest error"} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- decisions

function Step({ title, value, sub, tone }: { title: string; value: string; sub: string; tone?: DesignStatus }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-[7px] border bg-card px-2.5 py-2" style={{ borderColor: tone && tone !== "ok" && tone !== "info" ? STATUS[tone].dot : "var(--ca-card-line)" }}>
      <div className="text-[11.5px] font-semibold leading-4">{title}</div>
      <div className="text-[18px] font-semibold tabular-nums leading-6">{value}</div>
      <div className="text-[11px] leading-[15px] text-muted-foreground">{sub}</div>
    </div>
  );
}

function Decisions({ decisions: d }: { decisions: Design["decisions"] }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1.5 @[700px]/dv:flex-row @[700px]/dv:items-stretch">
        <Step title="@critic checks a pause" value={String(d.pauses)} sub={`a job's question, blocker or approval need · median ${dur(d.medianCheckMs)} to check (design: under 15 min)`} />
        <Arrow />
        <Step title="Sent back to the job" value={String(d.pausesReturned)} sub="settled by the rules; you were not asked" tone="ok" />
        <Arrow label="or" />
        <Step title="Shown to you" value={String(d.questionsToYou)} sub="questions and approval questions in a lead's or the Chief's chat" />
        <Arrow />
        <Step title="Time to record your answer" value={dur(d.medianAnswerMs)} sub={`median of ${d.answered} answers · ${d.open} open now`} tone={d.open ? "warn" : "info"} />
      </div>
      <div className="text-[11.5px] leading-[16px] text-muted-foreground">
        {d.closedByPost > 0 ? <div>{d.closedByPost} questions closed by a later message of yours, with no answer recorded. They are excluded from answer times.</div> : null}
        {d.closedUnanswered > 0 ? <div>{d.closedUnanswered} approval questions closed without a recorded reply.</div> : null}
        Jobs requested {d.approvalsRequested} approvals. The lead or Chief decided {d.approvalsSettledByTeam} without asking you (your earlier
        consent or their own call). {d.approvalsWithdrawn} were withdrawn. {d.approvalsPending} remain open.
      </div>
      <ExampleLink example={d.longest} prefix="Longest recorded or open wait" />
    </div>
  );
}

// ---------------------------------------------------------------- rule table

function RuleTable({ design, windowLabel }: { design: Design; windowLabel: string }) {
  const order: Record<DesignStatus, number> = { bad: 0, warn: 1, ok: 2, info: 3 };
  const rows = [...design.checks].sort((a, b) => order[a.status] - order[b.status]);
  return (
    <section data-design-rules="" aria-label="Rule by rule" className="rounded-[8px] border border-border bg-card">
      <div className="border-b border-border-hairline px-3 py-2">
        <h3 className="text-[13.5px] font-semibold">Rule by rule: what the design expects and what happened</h3>
        <p className="mt-0.5 text-[12px] text-muted-foreground">
          Last {windowLabel}, compared with the {windowLabel} before. Each amber or red row links to a real job or chat. Limits marked * are display thresholds chosen for this page, not team rules.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] border-collapse text-left text-[12px]">
          <thead>
            <tr className="text-[11px] text-muted-foreground">
              <th className="px-3 py-1.5 font-medium">Rule</th>
              <th className="px-2 py-1.5 font-medium">Design expects</th>
              <th className="px-2 py-1.5 font-medium">Actual</th>
              <th className="px-2 py-1.5 font-medium">Before</th>
              <th className="px-3 py-1.5 font-medium">Example</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id} data-design-check={c.id} data-status={c.status} className="border-t border-border-hairline align-top">
                <td className="px-3 py-1.5">
                  <div className="flex items-start gap-1.5">
                    <Dot status={c.status} className="mt-[5px]" />
                    <span className="font-medium">{c.rule}</span>
                  </div>
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">{c.expected}</td>
                <td className="px-2 py-1.5">
                  <span className="flex flex-col items-start gap-0.5">
                    <span style={c.status === "warn" || c.status === "bad" ? { color: STATUS[c.status].text, fontWeight: 600 } : undefined}>{c.actual}</span>
                    {c.status !== "info" ? <StatusChip status={c.status} /> : null}
                  </span>
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">
                  {c.prevActual ?? "—"}
                  {c.trend && c.trend !== "same" ? (
                    <span className="ml-1 font-semibold" style={{ color: c.trend === "better" ? "var(--ca-run-text)" : "var(--ca-stuck-text)" }}>
                      {c.trend === "better" ? "better" : "worse"}
                    </span>
                  ) : null}
                </td>
                <td className="px-3 py-1.5">
                  <ExampleLink example={c.example} prefix="See" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
