import type { ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { pt } from "./common";
import type { FlowWindowHours } from "../flow-schema";

export const windows = [
  { hours: 24, label: "24 hours" },
  { hours: 168, label: "7 days" },
  { hours: 720, label: "30 days" },
] as const;

export const fmtCount = (n: number): string =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);

export function BoardHeader({ title, now, hours, pending, select }: {
  title: string; now: number; hours: number; pending: boolean; select: (hours: FlowWindowHours) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-[22px] font-semibold tracking-tight">{title}</h2>
        <span className="text-[13px] text-muted-foreground">{pending ? "Updating…" : pt(now)}</span>
      </div>
      <div role="group" aria-label="Time window" className="inline-flex rounded-lg border border-border bg-surface-recessed p-0.5">
        {windows.map((w) => (
          <button key={w.hours} type="button" aria-pressed={hours === w.hours} onClick={() => select(w.hours)}
            className={cn("cursor-pointer rounded-md border px-3 py-1 text-[13px] font-medium",
              hours === w.hours ? "border-border bg-card text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
            {w.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Details({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent aria-describedby={undefined} className="max-h-[90vh] max-w-[min(1060px,94vw)] overflow-y-auto">
        <DialogTitle>{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function Metric({ label, value, previous, hours, suffix = "", note, open }: {
  label: string; value: number | null; previous: number | null; hours: number; suffix?: string;
  note: string; open: () => void;
}) {
  const comparison = hours === 168 ? "last week" : hours === 24 ? "prior day" : "prior 30 days";
  return (
    <button type="button" data-metric={label} onClick={open} aria-haspopup="dialog"
      className="group flex min-w-0 cursor-pointer flex-col items-start gap-3 rounded-xl border border-border bg-card p-5 text-left hover:border-foreground/40">
      <span className="flex w-full items-center justify-between gap-2 text-[15px] font-medium">
        {label}<Icon aria-hidden name="ChevronRight" className="size-4 text-muted-foreground group-hover:text-foreground" />
      </span>
      <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums">
        <strong className="text-[38px] font-semibold leading-tight tracking-tight">{value === null ? "—" : value + suffix}</strong>
        {previous !== null && value !== null && (
          <span className="text-[12px] text-muted-foreground" data-trend="">
            <span className="text-[17px] text-foreground">{value === previous ? "→" : value > previous ? "↑" : "↓"}</span>
            {" "}from {previous}{suffix} {comparison}
          </span>
        )}
      </span>
      <span data-copy="" className="text-[13px] text-muted-foreground">{note}</span>
    </button>
  );
}
