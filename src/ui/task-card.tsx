import { createContext, useContext, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Task } from "../contract";
import type { AttentionJob } from "../attention";
import { Icon } from "@/components/ui/icon";
import { ahead, clockPT, finishPT } from "./attention-words";
import {
  AttentionPicture,
  STALLED_TOOLTIP,
  STATE_WORD,
  StateGlyph,
  TONE,
  chipToneClasses,
  glyphFor,
  pt,
  taskChip,
  taskTone,
  withoutIds,
  type UserAsks,
} from "./common";
import { cn } from "@/lib/utils";
import { previewText, plainWait, shortDayPT } from "./plain";

export const RunningJobs = createContext<ReadonlyMap<string, AttentionJob>>(new Map());
export const ViewNow = createContext<number>(Date.now());

export function taskTitle(task: Pick<Task, "id" | "title">): string {
  return withoutIds(task.title === task.id ? task.title.replace(/-/g, " ") : task.title);
}

/** What a job waits on in a few plain words ("rack9"), the same words as the sidebar. */
export function shortWait(waitingOn: string | null | undefined): string | null {
  return plainWait(waitingOn);
}

export function pinLabel(task: Task): string | undefined {
  return task.harness && task.harnessReason ? `Pinned to ${task.harness} · ${previewText(task.harnessReason)}` : undefined;
}

/** Title, optional live cue and pin reason, then a single-line footer. */
export function TaskCard({
  task,
  asks,
  outside,
  replaced,
  afterLabel,
  onOpen,
}: {
  task: Task;
  asks: UserAsks;
  outside?: string[];
  replaced?: boolean;
  /** Compact deduplicated upstream label used in narrow stacked mode ("after Design audit"). */
  afterLabel?: string | null;
  onOpen: () => void;
}) {
  const navigate = useBbNavigate();
  const job = useContext(RunningJobs).get(task.id);
  const now = useContext(ViewNow);
  // One state source with the dialog, Tasks and Overview: a failed job reads Failed, not Running.
  const chip = taskChip(task, asks, useContext(AttentionPicture), now);
  const tone = chip?.tone ?? taskTone(task, asks);
  const detail = task.status === "done" ? task.userOutcome : task.userIntro;
  const title = taskTitle(task);
  const pin = pinLabel(task);
  const taskAsks = asks.get(task.id) ?? [];
  const primaryAsk = taskAsks[0] ?? null;
  const isStalled = chip?.label === "Stalled" || Boolean(task.status === "running" && job?.overdue);
  const hasOverdueWatch = task.status === "running" && (task.overdueWatches ?? 0) > 0 && !isStalled && tone !== "blocked" && tone !== "you";
  const waiting = task.status === "running" && tone !== "blocked" && tone !== "you" ? (job ? job.waitingOn : task.waitingOn ?? null) : null;
  const waitLabel = shortWait(waiting);
  const glyph = chip?.glyph ?? (waitLabel ? "next" : glyphFor(task.status, tone));
  const waitWord = waitLabel ? `Waiting on ${waitLabel}` : null;
  const chipWord = chip?.label.startsWith("Waiting on ") && waitWord ? waitWord : chip?.label;
  const stateWord = replaced ? "Replaced" : (chipWord ?? waitWord ?? (tone === "you" ? "Needs you" : STATE_WORD[task.status]));
  const isDone = tone === "done";
  const blockCue =
    tone === "blocked" && task.attention ? previewText(task.attention) : null;
  const approvalGateCue =
    !isDone &&
    tone === "next" &&
    task.status === "backlog" &&
    /\bapproval\b/i.test(title) &&
    task.userIntro
      ? previewText(task.userIntro)
      : null;

  // The card's tooltip adds only what the card does not show: never the title, the visible cue,
  // the state word or the update time the card's own clock already shows.
  const visibleCue = tone === "you" && primaryAsk ? primaryAsk.text : (blockCue ?? approvalGateCue);
  const detailPreview = detail && detail !== title ? previewText(detail) : null;
  const shownAt =
    tone === "you"
      ? (primaryAsk?.since ?? task.updatedAt)
      : tone === "done"
        ? (task.finishedAt ?? task.updatedAt)
        : task.status === "running" || task.status === "backlog" || task.status === "ready"
          ? null
          : task.updatedAt;
  const updateShown = shownAt !== null && Math.floor(shownAt / 60000) === Math.floor(task.updatedAt / 60000);
  const tooltip = [
    detailPreview !== visibleCue && detailPreview,
    isStalled && STALLED_TOOLTIP,
    hasOverdueWatch && "Check overdue",
    waitLabel && stateWord !== `Waiting on ${waitLabel}` && `Waiting on ${waitLabel}`,
    !updateShown && `Updated ${pt(task.updatedAt)}`,
    ...(outside ?? []),
  ]
    .filter(Boolean)
    .join("\n");

  const rightTime = (() => {
    if (tone === "you") {
      const at = primaryAsk?.since ?? task.updatedAt;
      return (
        <span className="text-muted-foreground" title={pt(at)}>
          since {clockPT(at, now)}
        </span>
      );
    }
    if (tone === "done") {
      const at = task.finishedAt ?? task.updatedAt;
      return (
        <span className="text-muted-foreground" title={pt(at)}>
          {clockPT(at, now)}
        </span>
      );
    }
    if (task.status === "running") {
      if (!job || job.overdue || job.waitingOn !== null || !ahead(job.expectedAt, now)) return null;
      return (
        <span className="font-medium text-foreground">
          {finishPT(job, now)}
        </span>
      );
    }
    if (task.status === "backlog" || task.status === "ready") {
      const at = task.createdAt || task.updatedAt;
      return (
        <span className="text-muted-foreground" title={pt(at)}>
          created {shortDayPT(at, now)}
        </span>
      );
    }
    return (
      <span className="text-muted-foreground" title={pt(task.updatedAt)}>
        {clockPT(task.updatedAt, now)}
      </span>
    );
  })();

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      title={tooltip}
      data-task-card={tone}
      className={cn(
        "group relative flex w-full min-w-0 cursor-pointer flex-col justify-start overflow-hidden rounded-[6px] border px-2.5 py-[7px] text-left transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring",
        TONE[tone].fill,
        TONE[tone].border,
        TONE[tone].hover,
      )}
    >
      <div
        className={cn(
          "line-clamp-2 [overflow-wrap:anywhere]",
          isDone
            ? "text-[12.5px] font-medium leading-[17px] text-[var(--ca-done-ink)]"
            : "text-[13px] font-[550] leading-[17.5px] tracking-[-0.005em] text-foreground",
          replaced && "line-through text-muted-foreground",
        )}
      >
        {title}
      </div>

      {tone === "you" && primaryAsk ? (
        <div className="mt-1 text-[12px] leading-[16px] text-[color:color-mix(in_srgb,var(--ca-you-text)_55%,var(--foreground))]">
          <span className="[overflow-wrap:anywhere]">
            {primaryAsk.text}
            {primaryAsk.place.threadId ? (
              <>
                {" "}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (primaryAsk.place.threadId) navigate.toThread(primaryAsk.place.threadId);
                  }}
                  className="inline cursor-pointer font-semibold text-[var(--ca-you-text)] underline-offset-2 hover:underline focus-visible:underline"
                >
                  Answer in {primaryAsk.place.label} →
                </button>
              </>
            ) : null}
          </span>
        </div>
      ) : blockCue ? (
        <div className="mt-1 line-clamp-2 text-[12px] leading-[16px] text-[color:color-mix(in_srgb,var(--ca-stuck-text)_55%,var(--foreground))]">
          {blockCue}
        </div>
      ) : approvalGateCue ? (
        <div className="mt-1 flex items-start gap-1 text-[12px] leading-[16px] text-muted-foreground">
          <Icon name="Lock" className="mt-[2px] size-3 shrink-0 text-muted-foreground" />
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{approvalGateCue}</span>
        </div>
      ) : null}

      {pin ? (
        <div className="mt-1 line-clamp-2 text-[12px] leading-[16px] text-muted-foreground [overflow-wrap:anywhere]" title={pin}>
          {pin}
        </div>
      ) : null}

      <div className="mt-[5px] flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] leading-[16px]">
        <span
          title={isStalled ? STALLED_TOOLTIP : undefined}
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-[5px]",
            isDone && glyph !== "next"
              ? "font-medium text-muted-foreground"
              : cn(
                  "rounded-[4px] py-0 pl-[3px] pr-[5px] font-semibold leading-4",
                  chipToneClasses(tone, glyph, tone === "active" && waitWord ? waitWord : stateWord, "pill"),
                ),
          )}
        >
          <StateGlyph kind={glyph} pulse={glyph === "run" && task.status === "running" && tone === "active"} />
          <span className="truncate">{stateWord}</span>
        </span>
        {hasOverdueWatch ? (
          <span
            data-watch-overdue="true"
            className="rounded-[4px] border border-surface-destructive-border bg-[var(--ca-stuck-fill)] px-1.5 py-0 text-[11px] font-semibold leading-4 text-[var(--ca-stuck-text)]"
          >
            overdue
          </span>
        ) : null}
        {task.assignee ? (
          <span className="shrink-0 text-[color:color-mix(in_srgb,var(--foreground)_72%,var(--background))]">
            @{task.assignee}
          </span>
        ) : null}
        {afterLabel ? (
          <span className="min-w-0 truncate text-[11.5px] text-muted-foreground" title={`After ${afterLabel}`}>
            › after {afterLabel}
          </span>
        ) : null}
        {rightTime ? <span className="ml-auto shrink-0 tabular-nums">{rightTime}</span> : null}
      </div>
    </div>
  );
}

/** Single row in the 2x2 Finished-earlier strip at the bottom of a Map goal frame. */
export function DoneStripRow({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const now = useContext(ViewNow);
  const title = taskTitle(task);
  const at = task.finishedAt ?? task.updatedAt;
  // The title repeats in the tooltip only when the one-line row cuts it off; the time keeps its own
  // date tooltip.
  const [cut, setCut] = useState(false);
  return (
    <button
      type="button"
      onClick={onOpen}
      onPointerEnter={(e) => {
        const name = e.currentTarget.querySelector<HTMLElement>("[data-strip-title]");
        setCut(Boolean(name && name.scrollWidth > name.clientWidth));
      }}
      data-done-strip-row=""
      title={[cut && title, pinLabel(task), task.userOutcome && previewText(task.userOutcome)].filter(Boolean).join("\n") || undefined}
      className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-[5px] px-1.5 py-[3px] text-left transition-colors hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring"
    >
      <StateGlyph kind="done" className="size-[13px] shrink-0" />
      <span data-strip-title="" className="min-w-0 flex-1 truncate text-[12.5px] leading-[17px] text-[var(--ca-done-ink)]">{title}</span>
      <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground" title={pt(at)}>
        {clockPT(at, now)}
      </span>
    </button>
  );
}

/** Two-line readable Done item inside the Columns view's Done well. */
export function DoneColumnRow({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const now = useContext(ViewNow);
  const title = taskTitle(task);
  const at = task.finishedAt ?? task.updatedAt;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-task-card="done"
      // The time keeps its own date tooltip.
      title={[pinLabel(task), task.userOutcome && previewText(task.userOutcome)].filter(Boolean).join("\n") || undefined}
      className="flex w-full min-w-0 cursor-pointer items-start gap-[7px] rounded-[5px] border border-[var(--ca-frame)] bg-[var(--ca-done-fill)] px-[9px] py-1.5 text-left transition-colors hover:border-[var(--ca-slate)] focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring"
    >
      <StateGlyph kind="done" className="mt-[2px] size-[14px] shrink-0" />
      <span className="min-w-0 flex-1 line-clamp-2 text-[12.5px] font-medium leading-[17px] text-[var(--ca-done-ink)] [overflow-wrap:anywhere]">
        {title}
      </span>
      <span className="shrink-0 whitespace-nowrap pt-[1px] text-[12px] tabular-nums text-muted-foreground" title={pt(at)}>
        {task.assignee ? `@${task.assignee} · ` : ""}
        {clockPT(at, now)}
      </span>
    </button>
  );
}

/** Compact outcome card for the 3-column Other work grid. */
export function OtherWorkCard({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const now = useContext(ViewNow);
  const title = taskTitle(task);
  const outcome = task.userOutcome ? previewText(task.userOutcome) : null;
  const at = task.finishedAt ?? task.updatedAt;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-task-card="done"
      title={pinLabel(task)}
      className="flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-[6px] border border-[var(--ca-frame)] bg-[var(--ca-done-fill)] px-2.5 py-[7px] text-left transition-colors hover:border-[var(--ca-slate)] focus-visible:outline-2 focus-visible:outline-offset-[1px] focus-visible:outline-ring"
    >
      <div className="flex items-start gap-1.5">
        <StateGlyph kind="done" className="mt-[2px] size-[14px] shrink-0" />
        <span className="min-w-0 flex-1 line-clamp-2 text-[12.5px] font-[550] leading-[17px] text-[var(--ca-done-ink)] [overflow-wrap:anywhere]">
          {title}
        </span>
      </div>
      {outcome ? (
        <p className="line-clamp-2 text-[12px] leading-[16px] text-muted-foreground [overflow-wrap:anywhere]">{outcome}</p>
      ) : null}
      <div className="mt-auto flex items-center justify-between gap-2 pt-0.5 text-[12px] leading-4 text-muted-foreground">
        <span>{task.assignee ? `@${task.assignee}` : ""}</span>
        <span className="tabular-nums" title={pt(at)}>
          {clockPT(at, now)}
        </span>
      </div>
    </button>
  );
}
