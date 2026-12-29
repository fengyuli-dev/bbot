import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";

export function SettingsListMessage({
  children,
  tone = "muted",
  className,
}: {
  children: ReactNode;
  tone?: "muted" | "error";
  className?: string;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "rounded-md border border-border-hairline px-3.5 py-2.5 text-sm",
        tone === "error" ? "border-destructive/30 text-destructive" : "text-muted-foreground",
        className,
      )}
    >
      {children}
    </div>
  );
}
