// Task details show the current run and recent changes. Open a thread for the original instructions and reports.
import { activityLabel, checkTimes, currentRun, foldActivity, isOverdue, plainWait, taskReferences } from "./plain";
import { modelLabel, providerLabel } from "./model-label";
import { RunningJobs, ViewNow, pinLabel } from "./task-card";
import { goalJobCounts, isBoardJob } from "./task-lanes";
import { ahead, clockPT, finishPT, stuckReasonFor } from "./attention-words";
import { useContext, useRef, useState } from "react";
import { Markdown, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Goal, Task } from "../contract";
import { cn } from "@/lib/utils";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import {
  AnswerLink,
  AttentionPicture,
  CONCEPT_A_VARS,
  ErrorLine,
  GoalProgress,
  STATE_WORD,
  StateChip,
  StateGlyph,
  actorLabel,
  glyphFor,
  plainWithGoals,
  pt,
  taskChip,
  taskTone,
  useBoardRpc,
  useLive,
  useViewNow,
  withoutGpuHours,
  withoutIds,
  type UserAsks,
} from "./common";

// Opening one of a task's threads hides its dialog. Kept outside the component because
// opening a thread re-renders the Tasks page, which would otherwise show the dialog again.
let leftTaskId: string | null = null;
/** Call when the user opens a task, so its dialog shows even if it was hidden before. */
export function showTaskDialog() {
  leftTaskId = null;
}

export function TaskDialog({
  taskId,
  asks,
  allTasks,
  goals,
  onClose,
  onOpenTask,
}: {
  taskId: string | null;
  asks?: UserAsks;
  allTasks?: readonly Task[];
  goals?: readonly Goal[];
  onClose: () => void;
  onOpenTask: (id: string) => void;
}) {
  const [, rerender] = useState(0);
  const content = useRef<HTMLDivElement>(null);
  const leave = () => {
    leftTaskId = taskId;
    rerender((n) => n + 1);
  };
  return (
    <Dialog open={taskId !== null && leftTaskId !== taskId} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        ref={content}
        style={CONCEPT_A_VARS}
        hideCloseButton
        // Keyboard users start inside the dialog (Tab reaches its controls, Esc closes, focus stays
        // trapped); focusing the dialog itself shows no ring after a mouse click.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          content.current?.focus();
        }}
        className="flex max-h-[86vh] max-w-[720px] flex-col gap-0 overflow-hidden rounded-[10px] border border-[var(--ca-frame)] p-0 focus:outline-none [overflow-wrap:anywhere]"
      >
        {taskId ? (
          <TaskDetail
            key={taskId}
            taskId={taskId}
            asks={asks}
            allTasks={allTasks}
            goals={goals}
            onOpenTask={onOpenTask}
            onLeave={leave}
          />
        ) : null}
        <DialogClose
          aria-label="Close"
          className="absolute right-2 top-2 inline-flex size-7 cursor-pointer items-center justify-center rounded-[6px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon name="X" className="size-4" />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-[12.5px] font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function TaskDetail({
  taskId,
  asks,
  allTasks,
  goals,
  onOpenTask,
  onLeave,
}: {
  taskId: string;
  asks?: UserAsks;
  allTasks?: readonly Task[];
  goals?: readonly Goal[];
  onOpenTask: (id: string) => void;
  onLeave: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const rpc = useBoardRpc();
  const navigate = useBbNavigate();
  const runningJob = useContext(RunningJobs).get(taskId);
  const pictureNow = useContext(ViewNow);
  const attention = useContext(AttentionPicture);
  const profiles = useLive(() => rpc.call("harness_list", null), [], { cacheKey: "harness_list" });
  const { data, error } = useLive(() => rpc.call("task_get", { id: taskId }), [taskId], { cacheKey: `task_get:${taskId}` });
  // Tick on the same local timer as other surfaces: when a check falls due or its next check
  // passes, the open dialog updates at that moment instead of at the next refetch.
  const now = useViewNow(checkTimes(data?.watches ?? []), pictureNow);

  if (!data) {
    return (
      <DialogHeader className="p-6">
        <DialogTitle className="text-[16px] font-semibold text-foreground">Task details</DialogTitle>
        {error ? <ErrorLine error={error} /> : <DialogDescription>Loading…</DialogDescription>}
      </DialogHeader>
    );
  }
  const { task, activity, watches, threads } = data;
  // Count and list a goal's tasks exactly as the Tasks board does (no archived or cancelled ones).
  const goalCounts = task.kind === "goal" ? goalJobCounts(allTasks ?? [], task.goalId) : null;
  const children = goalCounts ? goalCounts.jobs : data.children.filter(isBoardJob);
  // One state source with Tasks and Dashboard.
  const chip = taskChip(task, asks, attention, now);
  const worker = threads.find((t) => t.id === task.threadId) ?? null;
  const reviewer = threads.find((t) => t.id === task.reviewerThreadId) ?? null;
  const questions = asks?.get(task.id) ?? [];

  const goalObj = goals?.find(g => g.id === task.goalId)
    ?? (task.parentId ? goals?.find(g => g.planTaskId === task.parentId || `o-${g.id}` === task.parentId) : null);
  const goalLabel = goalObj ? withoutIds(goalObj.title ?? goalObj.leadTitle) : null;

  const resolve = taskReferences(allTasks ?? [task]);
  const titleOf = (id: string, fallback: string) => {
    const found = allTasks?.find((x) => x.id === id);
    if (found) {
      if (found.kind === "goal") {
        const g = goals?.find((o) => o.planTaskId === found.id);
        return withoutIds(g?.title ?? g?.leadTitle ?? found.title);
      }
      return withoutIds(found.title);
    }
    const goalFromPlan = goals?.find((o) => o.planTaskId === id || `o-${o.id}` === id);
    if (goalFromPlan) return withoutIds(goalFromPlan.title ?? goalFromPlan.leadTitle);
    return fallback;
  };

  const { startedAt, checks } = currentRun(task, watches);
  const startAt = startedAt ?? task.createdAt;
  const startTime = clockPT(startAt, now);
  const finishTime = task.finishedAt ? clockPT(task.finishedAt, now) : null;
  const updatedTime = clockPT(task.updatedAt, now);
  const isStalled = chip?.label === "Stalled" || Boolean(task.status === "running" && runningJob?.overdue);
  const stuckReason = isStalled || chip?.tone === "blocked" ? stuckReasonFor(attention, task.id) : null;
  const waitLabel = task.status === "running" && chip?.tone !== "blocked" && chip?.tone !== "you"
    ? plainWait(runningJob ? runningJob.waitingOn : task.waitingOn)
    : null;
  const pin = pinLabel(task);
  const profile = profiles.data?.harnesses.find(h => h.name === task.workerHarness);
  const provider = profile && profiles.data ? providerLabel(profile.providerId, profile.model, profiles.data.providers) : null;
  const timing: { label: string; value: string; title?: string } | null = finishTime
    ? { label: task.status === "cancelled" ? "Cancelled" : "Finished", value: finishTime }
    : task.status === "running" && !isStalled && !waitLabel && ahead(runningJob?.expectedAt, now)
      ? { label: "Finish", value: finishPT(runningJob!, now) }
      : null;
  const history = foldActivity(activity.flatMap(a => {
    const text = activityLabel(a.kind, a.text);
    return text ? [{ ...a, text }] : [];
  }));
  const previewCount = task.status === "backlog" ? 1 : 4;
  const result = task.status === "done" || task.status === "review" ? task.userOutcome : null;

  return (
    <>
      {/* Tinted header */}
      <DialogHeader className="shrink-0 gap-0 border-b border-border-hairline bg-[var(--ca-well)] px-4 py-3 pr-11 text-left">
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
          {chip ? <StateChip status={task.status} tone={chip.tone} label={chip.label} glyph={chip.glyph} title={chip.title} /> : null}
          {task.assignee ? <span className="font-medium text-foreground">@{task.assignee}</span> : null}
          {task.parentId ? (
            <span className="inline-flex items-center gap-1">
              <span>in</span>
              <button
                type="button"
                className="cursor-pointer font-semibold text-foreground hover:underline focus-visible:outline-none focus-visible:underline"
                onClick={() => onOpenTask(task.parentId as string)}
              >
                {goalLabel ?? titleOf(task.parentId, "parent goal")}
              </button>
            </span>
          ) : null}
          {updatedTime !== startTime && updatedTime !== finishTime ? (
            <span className="ml-auto tabular-nums" title={pt(task.updatedAt)}>
              Updated {updatedTime}
            </span>
          ) : null}
        </div>
        <DialogTitle className="mt-2 text-[16px] font-semibold leading-[22px] tracking-[-0.015em] text-foreground">
          {task.kind === "goal" && goalLabel ? goalLabel : withoutIds(resolve(task.title))}
        </DialogTitle>
        {task.userIntro && !result && task.userIntro !== task.title ? (
          <DialogDescription className="mt-1 text-[13px] leading-[19px] text-foreground/90">
            {withoutGpuHours(plainWithGoals(resolve(task.userIntro), goals))}
          </DialogDescription>
        ) : (
          <DialogDescription className="sr-only">Task details</DialogDescription>
        )}
        {pin ? <p className="mt-1 text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{pin}</p> : null}
      </DialogHeader>

      <dl className="flex shrink-0 flex-wrap gap-x-7 gap-y-2 border-b border-border-hairline bg-card px-4 py-2 text-[12.5px]">
        <div>
          <dt className="text-muted-foreground">{startedAt ? "Started" : "Created"}</dt>
          <dd className="font-semibold tabular-nums" title={pt(startAt)}>{startTime}</dd>
        </div>
        {timing ? (
          <div className="min-w-0">
            <dt className="text-muted-foreground">{timing.label}</dt>
            <dd
              className="font-semibold tabular-nums [overflow-wrap:anywhere]"
              title={timing.title}
            >
              {timing.value}
            </dd>
          </div>
        ) : null}
        {startedAt && profile?.model ? (
          <div>
            <dt className="text-muted-foreground">Model</dt>
            <dd className="font-semibold">{modelLabel(profile.model)}{provider && <span className="font-normal text-muted-foreground"> · {provider}</span>}</dd>
          </div>
        ) : null}
      </dl>

      {/* Scrollable body */}
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3.5">
        <ErrorLine error={error} />
        {questions.length > 0 ? (
          <div className="flex flex-col gap-1.5 rounded-[7px] border border-[var(--ca-you-line)] bg-[var(--ca-you-fill)] px-3 py-2.5">
            <span className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--ca-you-text)]">
              <StateGlyph kind="you" />
              Needs you
            </span>
            <ul className="flex flex-col gap-1.5">
              {questions.map(({ text, place }, index) => (
                <li key={index} className="min-w-0 text-[13px] leading-[18.5px] text-foreground [overflow-wrap:anywhere]">
                  <p className="whitespace-pre-wrap">{text}</p>
                  <p className="mt-0.5 text-[12px] font-semibold text-[var(--ca-you-text)]">
                    <AnswerLink sentence place={place} />
                  </p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {task.attention && task.status === "needs_you" && questions.length === 0 ? (
          <div className="rounded-[7px] border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-3 py-2.5 text-[13px] leading-[18.5px]">
            <p className="whitespace-pre-wrap break-words text-foreground [overflow-wrap:anywhere]">
              {withoutGpuHours(plainWithGoals(resolve(task.attention), goals))}
            </p>
          </div>
        ) : stuckReason && questions.length === 0 ? (
          <div className="rounded-[7px] border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-3 py-2.5 text-[13px] leading-[18.5px]">
            <p className="whitespace-pre-wrap break-words text-foreground [overflow-wrap:anywhere]">{stuckReason}</p>
          </div>
        ) : null}

        {result ? (
          <Section title={task.status === "done" ? "Result" : "Proposed result"}>
            <Markdown className="text-[13px] leading-[19px] text-foreground" content={withoutGpuHours(plainWithGoals(resolve(result), goals))} />
          </Section>
        ) : null}

        {goalCounts ? <GoalProgress task={task} done={goalCounts.done} total={goalCounts.total} /> : null}

        {checks.length ? (
          <Section title="Checks">
            <ul className="divide-y divide-border-hairline overflow-hidden rounded-[7px] border border-[var(--ca-frame)] bg-card text-[12.5px]">
              {checks.map((w) => (
                <li key={w.id} className="flex items-start gap-2.5 px-3 py-2">
                  <Icon
                    name="Clock"
                    className={cn("mt-0.5 size-3.5 shrink-0", isOverdue(w, now) && isStalled ? "text-[var(--ca-stuck)]" : "text-muted-foreground")}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {w.url ? (
                        <button
                          type="button"
                          className="cursor-pointer font-semibold text-foreground hover:underline"
                          onClick={() => navigate.openUrl(w.url as string)}
                        >
                          {plainWait(w.label) ?? withoutIds(w.label)}
                        </button>
                      ) : (
                        <span className="font-semibold text-foreground">{plainWait(w.label) ?? withoutIds(w.label)}</span>
                      )}
                    </div>
                    {w.phase === "pending" ? (
                      <p className="mt-0.5 text-[12px] text-muted-foreground">
                        {w.approvalId ? "Waiting on approval" : "In review"}
                      </p>
                    ) : null}
                  </div>
                  {isOverdue(w, now) ? (
                    <span
                      className={cn(
                        "shrink-0 rounded-[4px] px-1.5 py-0 text-[11.5px] font-medium",
                        isStalled
                          ? "border border-surface-destructive-border bg-[var(--ca-stuck-fill)] text-[var(--ca-stuck-text)]"
                          : "bg-surface-recessed text-muted-foreground",
                      )}
                    >
                      {isStalled ? "overdue" : "past estimate"}
                    </span>
                  ) : w.nextCheckAt && w.nextCheckAt > now && w.phase === "watching" ? (
                    <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground" title={pt(w.nextCheckAt)}>
                      next check {clockPT(w.nextCheckAt, now)}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {task.dependsOn.length ? (
          <Section title="Required tasks">
            <div className="flex flex-wrap gap-1.5">
              {task.dependsOn.map((d) => {
                const isOpen = task.blockedBy.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[5px] border border-[var(--ca-frame)] bg-[var(--ca-well)] px-2 py-1 text-left text-[12px] text-foreground transition-colors hover:border-[var(--ca-slate)]"
                    onClick={() => onOpenTask(d)}
                  >
                    <StateGlyph kind={isOpen ? "next" : "done"} className="size-3.5" />
                    <span className="truncate font-medium">{titleOf(d, "Earlier task")}</span>
                    <span className="shrink-0 text-[11.5px] text-muted-foreground">{isOpen ? "unfinished" : "finished"}</span>
                  </button>
                );
              })}
            </div>
          </Section>
        ) : null}

        {children.length ? (
          <Section title={`Tasks in this goal · ${children.length}`}>
            <ul className="divide-y divide-border-hairline overflow-hidden rounded-[7px] border border-[var(--ca-frame)] bg-card">
              {children.map((c) => {
                const cc = taskChip(c, asks, attention, now) ?? { tone: taskTone(c, asks), label: STATE_WORD[c.status], glyph: glyphFor(c.status, taskTone(c, asks)) };
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12.5px] transition-colors hover:bg-state-hover"
                      onClick={() => onOpenTask(c.id)}
                    >
                      <StateGlyph kind={cc.glyph} />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{withoutIds(c.title)}</span>
                      {c.assignee ? <span className="shrink-0 text-[12px] text-muted-foreground">@{c.assignee}</span> : null}
                      <span className="shrink-0 text-[12px] text-muted-foreground" title={cc.title}>{cc.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Section>
        ) : null}

        {history.length > 0 ? (
          <Section title="Recent changes">
            <ol className="flex flex-col gap-1.5 text-[12.5px]">
              {(expanded ? history : history.slice(0, previewCount)).map(a => (
                <li key={a.id} className="flex flex-wrap items-baseline gap-x-3">
                  <span className="min-w-[108px] text-[12px] tabular-nums text-muted-foreground" title={pt(a.at)}>
                    {clockPT(a.at, now)}
                  </span>
                  <span className="min-w-[80px] text-muted-foreground">{actorLabel(a.actor)}</span>
                  <span>{a.text}</span>
                </li>
              ))}
            </ol>
            {history.length > previewCount ? (
              <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
                className="inline-flex cursor-pointer items-center gap-1 self-start rounded-[5px] border border-[var(--ca-frame)] bg-card px-2 py-0.5 text-[12px] font-medium text-foreground transition-colors hover:border-[var(--ca-slate)] hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring">
                <Icon name={expanded ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-3.5 text-muted-foreground" />
                {expanded ? "Show fewer" : "Show earlier activity"}
              </button>
            ) : null}
          </Section>
        ) : null}
      </div>

      {/* Sticky action footer */}
      {worker || reviewer || goalObj?.leadThreadId ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border-hairline bg-card px-4 py-2.5">
          {worker ? (
            <button
              type="button"
              onClick={() => {
                onLeave();
                navigate.toThread(worker.id, { split: true });
              }}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[6px] bg-primary px-3 text-[12.5px] font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring"
            >
              <span>{task.kind === "goal" ? "Lead thread" : "Agent thread"}</span>
            </button>
          ) : null}
          {task.kind !== "goal" && goalObj?.leadThreadId && goalObj.leadThreadId !== worker?.id ? (
            <button
              type="button"
              onClick={() => {
                onLeave();
                navigate.toThread(goalObj.leadThreadId as string, { split: true });
              }}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[6px] border border-[var(--ca-card-line)] bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-[var(--ca-slate)]"
            >
              <span>Lead thread</span>
            </button>
          ) : null}
          {reviewer ? (
            <button
              type="button"
              onClick={() => {
                onLeave();
                navigate.toThread(reviewer.id, { split: true });
              }}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[6px] border border-[var(--ca-card-line)] bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-[var(--ca-slate)]"
            >
              <span>Reviewer thread</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
