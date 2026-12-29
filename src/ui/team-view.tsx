// Overview: current work, recent results and a filterable activity feed.
import { useContext, useMemo, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Concern, Goal, Task } from "../contract";
import type { Attention, AttentionGoal } from "../attention";
import { RunningJobs, ViewNow, shortWait, taskTitle } from "./task-card";
import { STALLED_TOOLTIP, ahead, clockPT, finishPT, partitionActiveTasks, stuckReasonFor } from "./attention-words";
import { activityLabel, previewText, foldActivity, taskReferences } from "./plain";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  Empty,
  ErrorLine,
  NativeSelect,
  StateGlyph,
  actorLabel,
  plainWithGoals,
  pt,
  useBoardRpc,
  useLive,
  withoutGpuHours,
  withoutIds,
} from "./common";

const INITIAL_DONE_ROWS = 8;
const INITIAL_FEED_ROWS = 16;

export function OverviewView({
  board,
  attention,
  onOpenTask,
}: {
  board: { data: { tasks: Task[]; goals: Goal[] } | null; error: string | null };
  attention: Attention | null;
  onOpenTask: (id: string) => void;
}) {
  const rpc = useBoardRpc();
  const navigate = useBbNavigate();
  const jobs = useContext(RunningJobs);
  const now = useContext(ViewNow);
  const dash = useLive(() => rpc.call("dashboard", null), [], { cacheKey: "dashboard" });
  const feed = useLive(() => rpc.call("feed", { limit: 200 }), [], { cacheKey: "feed:200" });
  const [who, setWho] = useState("");
  const [showAllResults, setShowAllResults] = useState(false);
  const [showAllFeed, setShowAllFeed] = useState(false);

  const attentionByGoal = useMemo(() => {
    const m = new Map<string, AttentionGoal>();
    for (const g of attention?.goals ?? []) m.set(g.key, g);
    return m;
  }, [attention]);

  if (!dash.data || !board.data) {
    return (
      <div className="mx-auto w-full max-w-5xl px-4 py-6">
        {dash.error || board.error ? <ErrorLine error={dash.error ?? board.error} /> : <Empty>Loading overview…</Empty>}
      </div>
    );
  }

  const { goals, tasks } = board.data;
  const resolve = taskReferences(tasks);
  const openGoals = goals.filter((g) => g.status === "open");
  const asks = attention?.asks ?? [];
  const askTaskIds = new Set(asks.map((a) => a.taskId).filter((id): id is string => Boolean(id)));
  const { running, waiting, checking, nextFinishAt, nextFinishText } = partitionActiveTasks(tasks, attention, "all", now, askTaskIds);
  const queued = tasks.filter((t) => t.kind === "task" && !jobs.has(t.id) && (t.status === "ready" || t.status === "backlog"));
  const onlyBacklog = queued.length > 0 && queued.every((t) => t.status === "backlog");
  const doneToday = tasks
    .filter((t) => t.kind === "task" && t.status === "done" && t.finishedAt && now - t.finishedAt < 24 * 3600_000)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  const internalConcerns = dash.data.concerns.filter((c) => !c.forUser);

  // Proven next finish across all non-waiting running jobs (never past, never waiting).
  const nextJob = (() => {
    if (nextFinishAt === null) return null;
    for (const t of running) {
      const j = jobs.get(t.id);
      if (j && j.waitingOn === null && j.expectedAt === nextFinishAt) return { expectedAt: nextFinishAt, task: t };
    }
    return null;
  })();

  const goalName = (id: number | null) =>
    id === null ? "Other work" : withoutIds(goals.find((g) => g.id === id)?.title ?? goals.find((g) => g.id === id)?.leadTitle ?? "Other work");

  const taskName = (taskId: string) => {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return "View task";
    return t.kind === "goal"
      ? (goals.find((o) => o.planTaskId === t.id)?.title ?? goals.find((o) => o.planTaskId === t.id)?.leadTitle ?? t.title)
      : t.title;
  };

  const resolveAbout = (about: string): string => {
    const task = tasks.find((t) => t.id === about);
    if (task) return withoutIds(task.title);
    return plainWithGoals(resolve(about), goals);
  };

  // Deduplicated recent activity feed (collapses rapid Running->Review->Approved->Done bursts).
  const allFeed = (feed.data?.items ?? []).flatMap(item => {
    const text = activityLabel(item.kind, item.text);
    return text ? [{ ...item, text, author: actorLabel(item.actor, item.handle) }] : [];
  });
  // A task’s assignee can differ from the person who posted the update.
  const authors = [...new Set(allFeed.map((item) => item.author))].sort();
  const selected = authors.includes(who) ? who : "";
  const filteredFeed = selected ? allFeed.filter((item) => item.author === selected) : allFeed;
  const foldedFeed = foldActivity(filteredFeed);
  const shownFeed = showAllFeed ? foldedFeed : foldedFeed.slice(0, INITIAL_FEED_ROWS);

  return (
    <div className="@container/overview mx-auto flex w-full flex-col gap-2.5 px-4 py-3">
      <ErrorLine error={dash.error ?? board.error} />
      <div className="grid grid-cols-2 gap-2 @[520px]/overview:grid-cols-3 @[980px]/overview:grid-cols-[repeat(6,minmax(0,1fr))_1.6fr]">
        <div
          className={cn(
            "rounded-[8px] border px-3 py-2.5",
            asks.length > 0
              ? "border-[var(--ca-you-line)] bg-[var(--ca-you-fill)]"
              : "border-[var(--ca-frame)] bg-card",
          )}
        >
          <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            {/* Warning and error marks only when there is something to act on. */}
            <StateGlyph kind={asks.length > 0 ? "you" : "quiet"} />
            <span>Needs you</span>
          </div>
          <div className={cn("mt-1 text-[20px] font-semibold leading-6 tabular-nums", asks.length > 0 ? "text-[var(--ca-you-text)]" : "text-foreground")}>
            {asks.length}
          </div>
        </div>

        <div className="rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <StateGlyph kind="run" pulse={running.length > 0} />
            <span>Running</span>
          </div>
          <div className={cn("mt-1 text-[20px] font-semibold leading-6 tabular-nums", running.length > 0 ? "text-[var(--ca-run-text)]" : "text-foreground")}>
            {running.length}
          </div>
        </div>

        <div className="rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <StateGlyph kind="quiet" />
            <span>Being checked</span>
          </div>
          <div className="mt-1 text-[20px] font-semibold leading-6 tabular-nums text-foreground">{checking.length}</div>
        </div>

        <div className="rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <StateGlyph kind={onlyBacklog ? "notstarted" : "next"} />
            <span>{onlyBacklog ? "Planned" : "Up next"}</span>
          </div>
          <div className="mt-1 text-[20px] font-semibold leading-6 tabular-nums text-foreground">
            {queued.length}
          </div>
        </div>

        <div className="rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2.5">
          <div className="flex items-center gap-1.5 whitespace-nowrap text-[12px] text-muted-foreground">
            <StateGlyph kind="done" />
            <span>Finished · 24h</span>
          </div>
          <div className="mt-1 text-[20px] font-semibold leading-6 tabular-nums text-foreground">{doneToday.length}</div>
        </div>

        <div className="rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <StateGlyph kind={internalConcerns.length > 0 ? "stuck" : "quiet"} />
            <span>Open concerns</span>
          </div>
          <div
            className={cn(
              "mt-1 text-[20px] font-semibold leading-6 tabular-nums",
              internalConcerns.length > 0 ? "text-[var(--ca-stuck-text)]" : "text-foreground",
            )}
          >
            {internalConcerns.length}
          </div>
        </div>

        <div className="col-span-2 rounded-[8px] border border-[var(--ca-frame)] bg-card px-3 py-2.5 @[520px]/overview:col-span-3 @[980px]/overview:col-span-1">
          {nextJob ? (
            <>
              <div className="text-[12px] text-muted-foreground">Next result</div>
              <div className="mt-1 text-[17px] font-semibold leading-6 tabular-nums text-foreground">
                {nextFinishText}
              </div>
              <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                {taskTitle(nextJob.task)}
              </div>
            </>
          ) : (
            <>
              <div className="text-[12px] text-muted-foreground">Open goals</div>
              <div className="mt-1 text-[17px] font-semibold leading-6 tabular-nums text-foreground">
                {openGoals.length}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Let the results wrap across the page independently of the number of running tasks. */}
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className="flex min-w-0 flex-col gap-2.5">
          {asks.length > 0 ? (
            <section className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
              <header className="flex min-h-[38px] items-center gap-2 border-b border-border-hairline px-3">
                <StateGlyph kind="you" />
                <h2 className="text-[13.5px] font-semibold text-foreground">Needs you</h2>
                <span className="text-[12px] tabular-nums text-muted-foreground">{asks.length}</span>
              </header>
              <div className="flex flex-col gap-2 p-2.5">
                {asks.map((a) => (
                  <div
                    key={a.key}
                    className="flex flex-wrap items-start justify-between gap-2.5 rounded-[6px] border border-[var(--ca-you-line)] bg-[var(--ca-you-fill)] px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] leading-[18.5px] text-foreground [overflow-wrap:anywhere]">
                        {resolve(a.text)}
                      </p>
                      <p className="mt-0.5 text-[12px] tabular-nums text-[var(--ca-you-text)]">
                        Since {clockPT(a.since, now)}
                      </p>
                    </div>
                    {a.threadId ? (
                      <button
                        type="button"
                        onClick={() => navigate.toThread(a.threadId as string)}
                        className="shrink-0 cursor-pointer rounded-[6px] border border-[var(--ca-you-line)] bg-card px-2.5 py-1 text-[12px] font-semibold text-[var(--ca-you-text)] transition-colors hover:border-[var(--ca-you)]"
                      >
                        Answer in {withoutIds(a.place)}
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {[
            { label: "Running", group: running, active: true },
            { label: "Waiting", group: waiting, active: false },
          ].map(({ label, group, active }) => !active && !group.length ? null : (
            <section key={label} className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
              <header className="flex min-h-[38px] items-center gap-2 border-b border-border-hairline px-3">
                <StateGlyph kind={active ? "run" : "next"} pulse={active && group.length > 0} />
                <h2 className="text-[13.5px] font-semibold text-foreground">{label}</h2>
                <span className="text-[12px] tabular-nums text-muted-foreground">{group.length}</span>
              </header>
              {!group.length ? (
                <p className="px-3 py-3 text-[12.5px] text-muted-foreground">Nothing running.</p>
              ) : (
                <div>
                  {[...new Set(group.map((t) => t.goalId))].map((id, grpIdx) => {
                    const gAtt = id !== null ? attentionByGoal.get(`g${id}`) : null;
                    return (
                      <div key={id ?? "other"} className={cn(grpIdx > 0 && "border-t border-border-hairline")}>
                        <div className="flex items-center justify-between gap-2 bg-[var(--ca-well)] px-3 py-1.5 text-[12px]">
                          <span className="font-semibold text-foreground">{goalName(id)}</span>
                          {gAtt && ahead(gAtt.nextUpdateAt, now) ? (
                            <span className="tabular-nums text-muted-foreground">
                              next update by {clockPT(gAtt.nextUpdateAt as number, now)}
                            </span>
                          ) : null}
                        </div>
                        <div className="divide-y divide-border-hairline/60">
                          {group
                            .filter((t) => t.goalId === id)
                            .map((t) => {
                              const j = jobs.get(t.id);
                              const wait = shortWait(j ? j.waitingOn : t.waitingOn);
                              const hasEta =
                                t.status === "running" && Boolean(j && j.waitingOn === null && ahead(j.expectedAt, now));
                              const sub = wait
                                ? null
                                : t.userIntro
                                  ? previewText(t.userIntro)
                                  : null;
                              return (
                                <button
                                  key={t.id}
                                  type="button"
                                  onClick={() => onOpenTask(t.id)}
                                  className="grid w-full cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 px-3 py-1.5 text-left transition-colors hover:bg-state-hover @[520px]/overview:grid-cols-[16px_minmax(0,1fr)_72px_112px]"
                                >
                                  <span className="pt-[3px]">
                                    <StateGlyph kind={j?.overdue ? "stuck" : wait ? "next" : "run"} pulse={!wait && !j?.overdue} />
                                  </span>
                                  <span className="min-w-0">
                                    <span className="line-clamp-2 text-[13px] font-[550] leading-[18px] text-foreground [overflow-wrap:anywhere]">
                                      {taskTitle(t)}
                                    </span>
                                    {j?.overdue ? (
                                      <span className="mt-0.5 line-clamp-2 text-[12px] leading-4 text-[var(--ca-stuck-text)] [overflow-wrap:anywhere]">
                                        {stuckReasonFor(attention, t.id) ?? STALLED_TOOLTIP}
                                      </span>
                                    ) : wait ? (
                                      <span className="mt-0.5 flex items-start gap-1 text-[12px] leading-4 text-muted-foreground">
                                        <Icon name="Clock" className="mt-[2px] size-3 shrink-0" />
                                        <span className="line-clamp-2 [overflow-wrap:anywhere]">Waiting on {wait}</span>
                                      </span>
                                    ) : sub ? (
                                      <span className="mt-0.5 line-clamp-2 text-[12px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                                        {sub}
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className="hidden pt-[1px] text-[12px] text-muted-foreground @[520px]/overview:block">
                                    {t.assignee ? `@${t.assignee}` : ""}
                                  </span>
                                  <span className="text-right tabular-nums">
                                    {j?.overdue ? (
                                      <span
                                        className="block text-[12px] font-medium text-[var(--ca-stuck-text)]"
                                        title={stuckReasonFor(attention, t.id) ?? STALLED_TOOLTIP}
                                      >
                                        stalled
                                      </span>
                                    ) : hasEta && j?.expectedAt ? (
                                      <span className="block text-[12.5px] font-semibold text-foreground">
                                        {finishPT(j, now)}
                                      </span>
                                    ) : null}
                                    {t.startedAt ? (
                                      <span className="block text-[11.5px] text-muted-foreground" title={pt(t.startedAt)}>
                                        started {clockPT(t.startedAt, now)}
                                      </span>
                                    ) : null}
                                  </span>
                                </button>
                              );
                            })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ))}

          {checking.length > 0 ? (
            <section className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
              <header className="flex min-h-[38px] items-center gap-2 border-b border-border-hairline px-3">
                <StateGlyph kind="quiet" />
                <h2 className="text-[13.5px] font-semibold text-foreground">Being checked</h2>
                <span className="text-[12px] tabular-nums text-muted-foreground">{checking.length}</span>
              </header>
              <div className="divide-y divide-border-hairline/60">
                {checking.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onOpenTask(t.id)}
                    className="grid w-full cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 px-3 py-1.5 text-left transition-colors hover:bg-state-hover @[520px]/overview:grid-cols-[16px_minmax(0,1fr)_72px_112px]"
                  >
                    <span className="pt-[3px]">
                      <StateGlyph kind="quiet" />
                    </span>
                    <span className="min-w-0">
                      <span className="line-clamp-2 text-[13px] font-[550] leading-[18px] text-foreground [overflow-wrap:anywhere]">
                        {taskTitle(t)}
                      </span>
                      <span className="mt-0.5 line-clamp-2 text-[12px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                        {goalName(t.goalId)}
                      </span>
                    </span>
                    <span className="hidden pt-[1px] text-[12px] text-muted-foreground @[520px]/overview:block">
                      {t.assignee ? `@${t.assignee}` : ""}
                    </span>
                    <span className="text-right tabular-nums">
                      {t.updatedAt ? (
                        <span className="block text-[11.5px] text-muted-foreground" title={pt(t.updatedAt)}>
                          updated {clockPT(t.updatedAt, now)}
                        </span>
                      ) : null}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          {internalConcerns.length > 0 ? (
            <section className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
              <header className="flex min-h-[38px] items-center gap-2 border-b border-border-hairline px-3">
                <StateGlyph kind="stuck" />
                <h2 className="text-[13.5px] font-semibold text-foreground">Open concerns</h2>
                <span className="text-[12px] tabular-nums text-muted-foreground">{internalConcerns.length}</span>
              </header>
              <ul className="divide-y divide-border-hairline">
                {internalConcerns.map((c) => (
                  <ConcernRow
                    key={`c${c.id}`}
                    concern={c}
                    aboutLabel={resolveAbout(c.about)}
                    goals={goals}
                    tasks={tasks}
                    now={now}
                    onOpenTask={onOpenTask}
                  />
                ))}
              </ul>
            </section>
          ) : null}
        </div>

        {/* Finished in the last 24 hours */}
        <section className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
          <header className="flex min-h-[38px] items-center gap-2 border-b border-border-hairline px-3">
            <StateGlyph kind="done" />
            <h2 className="text-[13.5px] font-semibold text-foreground">Finished · 24h</h2>
            <span className="text-[12px] tabular-nums text-muted-foreground">{doneToday.length}</span>
            {doneToday.length > INITIAL_DONE_ROWS ? (
              <button
                type="button"
                aria-expanded={showAllResults}
                onClick={() => setShowAllResults((v) => !v)}
                className="ml-auto cursor-pointer text-[12px] font-medium text-foreground hover:underline"
              >
                {showAllResults ? "Show fewer" : `Show ${doneToday.length - INITIAL_DONE_ROWS} more ›`}
              </button>
            ) : null}
          </header>
          {doneToday.length === 0 ? (
            <p className="px-3 py-3 text-[12.5px] text-muted-foreground">No results in the last 24 hours.</p>
          ) : (
            <ul className="grid gap-px bg-border-hairline @[860px]/overview:grid-cols-2">
              {(showAllResults ? doneToday : doneToday.slice(0, INITIAL_DONE_ROWS)).map((t) => (
                <DoneRow key={t.id} task={t} goalLabel={goalName(t.goalId)} goals={goals} now={now} onOpen={() => onOpenTask(t.id)} />
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Bottom full-width panel: Recent activity (deduplicated) */}
      <section className="overflow-hidden rounded-[8px] border border-[var(--ca-frame)] bg-card">
        <header className="flex min-h-[38px] items-center gap-2 border-b border-border-hairline px-3">
          <h2 className="text-[13.5px] font-semibold text-foreground">Recent activity</h2>
          <div className="ml-auto">
            <NativeSelect
              value={selected}
              onChange={(e) => setWho(e.target.value)}
              aria-label="Filter activity by member"
              className="h-6 text-[12px]"
            >
              <option value="">Everyone</option>
              {authors.map((author) => (
                <option key={author} value={author}>
                  {author}
                </option>
              ))}
            </NativeSelect>
          </div>
        </header>
        <ErrorLine error={feed.error} />
        {feed.data === null ? (
          <div className="p-3">
            <Empty>Loading activity…</Empty>
          </div>
        ) : foldedFeed.length === 0 ? (
          <p className="px-3 py-3 text-[12.5px] text-muted-foreground">No recent activity.</p>
        ) : (
          <>
            <ol className="divide-y divide-border-hairline/60">
              {shownFeed.map((item, n) => {
                return (
                  <li
                    key={`${item.at}-${n}`}
                    className="grid grid-cols-[108px_1fr] @[520px]/overview:grid-cols-[108px_80px_minmax(0,1fr)] items-baseline gap-x-2.5 px-3 py-1.5 text-[12.5px] leading-[18px]"
                  >
                    <span className="tabular-nums text-[12px] text-muted-foreground" title={pt(item.at)}>
                      {clockPT(item.at, now)}
                    </span>
                    <span className="truncate text-[12px] font-medium text-muted-foreground">
                      {item.author}
                    </span>
                    <span className="col-span-full min-w-0 text-muted-foreground [overflow-wrap:anywhere] @[520px]/overview:col-auto">
                      {item.taskId ? (
                        <>
                          <button
                            type="button"
                            onClick={() => onOpenTask(item.taskId as string)}
                            className="cursor-pointer font-semibold text-foreground hover:underline"
                          >
                            {withoutIds(resolve(item.taskTitle ?? taskName(item.taskId)))}
                          </button>{" "}
                        </>
                      ) : null}
                      <span>{item.taskId ? " · " : ""}{item.text}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
            {foldedFeed.length > INITIAL_FEED_ROWS ? (
              <div className="border-t border-border-hairline bg-[var(--ca-well)] px-3 py-1.5 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllFeed((v) => !v)}
                  className="cursor-pointer text-[12px] font-medium text-foreground hover:underline"
                >
                  {showAllFeed ? "Show fewer" : `Show ${foldedFeed.length - INITIAL_FEED_ROWS} earlier updates`}
                </button>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

function DoneRow({
  task,
  goalLabel,
  goals,
  now,
  onOpen,
}: {
  task: Task;
  goalLabel: string;
  goals: readonly Goal[];
  now: number;
  onOpen: () => void;
}) {
  const outcome = task.userOutcome;
  const cleanOutcome = outcome ? previewText(plainWithGoals(outcome, goals)) : null;
  const at = task.finishedAt ?? task.updatedAt;
  return (
    <li className="min-w-0 bg-card @[860px]/overview:last:odd:col-span-2">
      <button
        type="button"
        onClick={onOpen}
        className="grid h-full w-full cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 px-3 py-1.5 text-left transition-colors hover:bg-state-hover"
      >
        <span className="pt-[2px]">
          <StateGlyph kind="done" />
        </span>
        <span className="min-w-0">
          <span className="line-clamp-2 text-[13px] font-[550] leading-[18px] text-foreground [overflow-wrap:anywhere]">{taskTitle(task)}</span>
          {cleanOutcome ? (
            <span className="line-clamp-2 text-[12px] leading-4 text-[var(--ca-done-ink)] [overflow-wrap:anywhere]">{cleanOutcome}</span>
          ) : null}
        </span>
        <span className="text-right tabular-nums">
          <span className="block text-[12px] text-muted-foreground" title={pt(at)}>
            {task.assignee ? `@${task.assignee} · ` : ""}
            {clockPT(at, now)}
          </span>
          <span className="block text-[11.5px] text-muted-foreground">{goalLabel}</span>
        </span>
      </button>
    </li>
  );
}

function ConcernRow({
  concern: c,
  aboutLabel,
  goals,
  tasks,
  now,
  onOpenTask,
}: {
  concern: Concern;
  aboutLabel: string;
  goals: readonly Goal[];
  tasks: readonly Task[];
  now: number;
  onOpenTask: (id: string) => void;
}) {
  const task = c.taskId ? tasks.find((t) => t.id === c.taskId) : null;
  const goal = task?.goalId ? goals.find((g) => g.id === task.goalId) : null;
  return (
    <li className="px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        {c.serious ? (
          <span className="rounded-[4px] border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-1.5 py-0 text-[11px] font-semibold leading-[18px] text-[var(--ca-stuck-text)]">
            Serious
          </span>
        ) : null}
        <span className="font-semibold text-foreground">{aboutLabel}</span>
        {goal ? <span className="text-muted-foreground">{withoutIds(goal.title ?? goal.leadTitle)}</span> : null}
        <span className="ml-auto tabular-nums text-muted-foreground" title={pt(c.createdAt)}>
          raised {clockPT(c.createdAt, now)} by @critic
        </span>
      </div>
      <p className="mt-1 text-[12.5px] leading-[18px] text-foreground [overflow-wrap:anywhere]">
        {withoutGpuHours(plainWithGoals(c.text, goals))}
      </p>
      {c.taskId ? (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => onOpenTask(c.taskId as string)}
            className="cursor-pointer text-[12px] font-semibold text-foreground hover:underline"
          >
            Open task ›
          </button>
        </div>
      ) : null}
    </li>
  );
}
