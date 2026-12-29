// Small server-side helpers: bounded process execution and time formatting.
import type { Database, Statement } from "better-sqlite3";
import { experimental_execHostFile as execHostFile } from "@get-bb/plugin-sdk/process";
import { TIME_ZONE } from "./site";

/** Optional relative path to a workspace command wrapper (empty runs `glab`/`ssh` directly). */
export const WORKSPACE_WRAPPER: string = /* @site workspaceWrapper */ "";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_BUFFER = 16 * 1024 * 1024;

export type Runner = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string | undefined> },
) => Promise<ExecResult>;

let runnerOverride: Runner | null = null;

/** Override `run` in unit tests so commands can be asserted without spawning host processes. */
export function setRunOverride(fn: Runner | null): void {
  runnerOverride = fn;
}

/**
 * Run a program without a shell. Never throws for a non-zero exit; the caller
 * reads `code`. Output is capped by `maxBuffer`, and the child is killed at
 * `timeoutMs`.
 */
export async function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string | undefined> } = {},
): Promise<ExecResult> {
  if (runnerOverride) return runnerOverride(command, args, options);
  try {
    const { stdout, stderr } = await execHostFile(command, args, {
      encoding: "utf8",
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: MAX_BUFFER,
      signal: options.signal,
      env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", NO_COLOR: "1" },
    });
    return { code: 0, stdout, stderr, timedOut: false };
  } catch (error) {
    const e = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string;
      message?: string;
    };
    return {
      code: typeof e.code === "number" ? e.code : 127,
      stdout: e.stdout ?? "",
      stderr: e.stderr || e.message || String(error),
      timedOut: e.killed === true || e.signal === "SIGTERM",
    };
  }
}

export function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** Truncate the middle so constraints/limits at the end stay intact. */
export function clipMiddle(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  if (max < 12) return clip(t, max);
  const sep = " … ";
  const budget = max - sep.length;
  const head = Math.floor(budget * 0.55);
  const tail = budget - head;
  return `${t.slice(0, head).trimEnd()}${sep}${t.slice(t.length - tail).trimStart()}`;
}

const PT = new Intl.DateTimeFormat("en-US", {
  ...(TIME_ZONE ? { timeZone: TIME_ZONE } : {}),
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

/** "Dec 1, 5:41 PM PST" — formatted in the configured or local time zone. */
export function pt(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? "—" : PT.format(new Date(ms));
}

export function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (Math.abs(m) < 60) return `${m} min`;
  const h = Math.floor(Math.abs(m) / 60);
  const r = Math.abs(m) % 60;
  return `${m < 0 ? "-" : ""}${h} h${r ? ` ${r} min` : ""}`;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function shortId(): string {
  return Math.random().toString(36).slice(2, 8);
}

const DB_GEN_STMTS = new WeakMap<Database, Statement>();
let txSeq = 0;

export function dbGeneration(db: Database): string {
  if (db.inTransaction) return `tx:${++txSeq}`;
  let stmt = DB_GEN_STMTS.get(db);
  if (!stmt) {
    stmt = db.prepare(`SELECT total_changes() AS c, (SELECT * FROM pragma_data_version) AS v`);
    DB_GEN_STMTS.set(db, stmt);
  }
  const r = stmt.get() as { c: number; v: number };
  return `${r.c}:${r.v}`;
}
