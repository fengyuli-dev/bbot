import { useEffect } from "react";
import { useBbContext } from "@get-bb/plugin-sdk/app";
import {
  announcedTimelineSeqs,
  fillFilteredTimeline,
  staleTimelinePlan,
  type CatchUpState,
  quietRealtimeMessage,
  timelineRequestMode,
  type QuietTimelineRow,
  type TimelineCursor,
  type TimelinePageLike,
} from "../quiet-turns";
import { correctedRows, type Correction } from "../corrections";
import { correctionSchema } from "../contract";
import { useBoardRpc, useLive } from "./common";

/**
 * Quiet threads: the Chief and each goal lead. They take the team's
 * traffic themselves. `enabled` is false when the user chose "Show" in the
 * "Team messages" setting: the threads stay listed, so switching refetches their
 * timelines (filtered or not) without a page reload.
 */
interface QuietLeadConfig {
  enabled: boolean;
  corrections: Correction[];
  labels: readonly string[];
  leadThreadIds: ReadonlySet<string>;
  briefedUserRowIds: ReadonlySet<string>;
  briefedTurnIds: ReadonlySet<string>;
}

const DEFAULT_LABELS = ["Team update for this goal", "Team update for the Chief"];

const EMPTY_CONFIG: QuietLeadConfig = {
  enabled: false,
  corrections: [],
  labels: DEFAULT_LABELS,
  leadThreadIds: new Set(),
  briefedUserRowIds: new Set(),
  briefedTurnIds: new Set(),
};

let currentConfig: QuietLeadConfig = EMPTY_CONFIG;
// Even in Show, a raw socket snapshot would replace an inline correction.
let refetchThreads = new Set<string>();
/** Set while mounted: ask BB to refetch the quiet threads' timelines through the filter. */
let requestQuietRefetch: (() => void) | null = null;
let currentConfigKey = "";
let hasLoadedConfig = false;
let inflightBootstrap: Promise<void> | null = null;

interface QuietPayload {
  enabled: boolean;
  corrections: Correction[];
  labels: string[];
  leadThreadIds: string[];
  briefedUserRowIds: string[];
  briefedTurnIds: string[];
}

function applyConfig(data: QuietPayload) {
  const nextKey = JSON.stringify([
    data.enabled,
    data.corrections,
    [...data.labels].sort(),
    [...data.leadThreadIds].sort(),
    [...data.briefedUserRowIds].sort(),
    [...data.briefedTurnIds].sort(),
  ]);
  const changed = nextKey !== currentConfigKey;
  currentConfigKey = nextKey;
  currentConfig = {
    enabled: data.enabled,
    corrections: data.corrections,
    labels: data.labels.length ? data.labels : DEFAULT_LABELS,
    leadThreadIds: new Set(data.leadThreadIds),
    briefedUserRowIds: new Set(data.briefedUserRowIds),
    briefedTurnIds: new Set(data.briefedTurnIds),
  };
  refetchThreads = new Set(data.enabled ? data.leadThreadIds : data.corrections.map(c => c.threadId));
  for (const id of data.leadThreadIds) frontThreads.add(id);
  hasLoadedConfig = true;
  if (changed && typeof window !== "undefined") {
    // BB may have loaded a quiet thread before this script mounted, or before a new
    // brief: have it refetch those timelines now, through the filter.
    requestQuietRefetch?.();
    window.dispatchEvent(new Event("focus"));
  }
}

function parseRpcPayload(json: unknown): QuietPayload | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const body = (obj.result ?? obj.data ?? obj) as Record<string, unknown> | null;
  if (!body || typeof body.enabled !== "boolean" || !Array.isArray(body.leadThreadIds)) return null;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const labels = strings(body.labels);
  if (!labels.length && typeof body.label === "string") labels.push(body.label);
  return {
    enabled: body.enabled,
    corrections: correctionSchema.array().safeParse(body.corrections).data ?? [],
    labels,
    leadThreadIds: strings(body.leadThreadIds),
    briefedUserRowIds: strings(body.briefedUserRowIds),
    briefedTurnIds: strings(body.briefedTurnIds),
  };
}

/**
 * Front threads whose cached timeline may differ from the server's (filtered now or
 * earlier on this page). Their requests always ask for a full snapshot, since an
 * index-based delta against a filtered cache would misplace rows.
 */
const frontThreads = new Set<string>();

/**
 * Newest event number BB's socket announced per quiet thread. BB keeps showing
 * "Loading latest messages…" until its cached timeline reaches that number. Pushed
 * rows of a quiet thread become refetch signals here, and BB folds a refetch signal
 * into a fetch already in flight; a slow filtered fetch that started before the
 * thread's last event therefore lands one event short, and on an idle thread
 * nothing ever fetches again. The content script compares each filtered response
 * with this number and follows `staleTimelinePlan` (quiet-turns.ts).
 */
const announcedSeq = new Map<string, number>();
/** Catch-up refetches per thread for its newest announced event, capped so a server lag cannot loop. */
const catchUpState = new Map<string, CatchUpState>();
const MAX_CATCH_UP_ATTEMPTS = 8;
/** Highest event number of a timeline this script handed BB, per quiet thread. */
const handedSeq = new Map<string, number>();
const CATCH_UP_DELAY_MS = 300;

/**
 * Trusted content script that keeps unbriefed team-traffic rows of quiet threads
 * out of BB's timeline:
 * - filters `/api/v1/threads/<id>/timeline` responses before BB's virtualizer sees
 *   them, pulling in older pages when a page would show too few messages (so a run
 *   of team turns never blanks the thread);
 * - turns BB's realtime timeline pushes for those threads into "refetch" signals,
 *   since pushed rows go straight into BB's cache unfiltered.
 * Never touches other threads, and restores everything on dispose.
 */
export function mountQuietLeadTurns({ pluginId }: { pluginId: string }) {
  const origFetch = window.fetch.bind(window);

  const ensureConfigLoaded = async () => {
    if (hasLoadedConfig) return;
    if (!inflightBootstrap) {
      inflightBootstrap = (async () => {
        try {
          const res = await origFetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/lead_quiet_state`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ threadId: null }),
          });
          if (!res.ok) return;
          const parsed = parseRpcPayload(await res.json());
          if (parsed) applyConfig(parsed);
        } catch {
          // Non-fatal: QuietLeadTurns overlay will populate via useRpc.
        } finally {
          inflightBootstrap = null;
        }
      })();
    }
    await inflightBootstrap;
  };

  const wrappedFetch: typeof window.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, window.location.origin);
    } catch {
      return origFetch(input, init);
    }

    const match = parsedUrl.pathname.match(/^\/api\/v1\/threads\/([^/]+)\/timeline$/);
    if (!match) return origFetch(input, init);

    const targetThreadId = decodeURIComponent(match[1]!);
    if (!hasLoadedConfig) await ensureConfigLoaded();
    const mode = timelineRequestMode(currentConfig, frontThreads, targetThreadId);
    if (mode === "pass") return origFetch(input, init);

    // Request a full timeline snapshot instead of an index-based `rowOrder` delta
    // so filtering rows never shifts delta indices. With the filter off ("Show"),
    // the snapshot also replaces a cache that was filtered earlier on this page.
    parsedUrl.searchParams.delete("afterTag");
    const nextInput = input instanceof Request ? new Request(parsedUrl.toString(), input) : parsedUrl.toString();
    const res = await origFetch(nextInput, init);
    if (!res.ok || (mode !== "filter" && !currentConfig.corrections.some(c => c.threadId === targetThreadId))) return res;

    let json: TimelinePageLike<QuietTimelineRow>;
    try {
      json = (await res.clone().json()) as TimelinePageLike<QuietTimelineRow>;
    } catch {
      return res;
    }
    if (!Array.isArray(json.rows)) return res;

    const fetchOlder = async (cursor: TimelineCursor) => {
      const olderUrl = new URL(parsedUrl.toString());
      olderUrl.searchParams.set("beforeAnchorId", cursor.anchorId);
      olderUrl.searchParams.set("beforeAnchorSeq", String(cursor.anchorSeq));
      // Same method, headers and credentials as BB's own request.
      const older = input instanceof Request
        ? await origFetch(new Request(olderUrl.toString(), input), init)
        : await origFetch(olderUrl.toString(), init);
      if (!older.ok) return null;
      return (await older.json()) as TimelinePageLike<QuietTimelineRow>;
    };

    const out = mode === "snapshot" ? json : await fillFilteredTimeline(
      json,
      fetchOlder,
      currentConfig.briefedUserRowIds,
      currentConfig.briefedTurnIds,
      currentConfig.labels,
    );

    out.rows = correctedRows(out.rows, targetThreadId, currentConfig.corrections);

    const plan = staleTimelinePlan({
      announced: announcedSeq.get(targetThreadId),
      returnedSeq: typeof json.maxSeq === "number" ? json.maxSeq : null,
      handedSeq: handedSeq.get(targetThreadId),
      state: catchUpState.get(targetThreadId),
      maxAttempts: MAX_CATCH_UP_ATTEMPTS,
    });
    if (plan.state) catchUpState.set(targetThreadId, plan.state);
    else catchUpState.delete(targetThreadId);
    if (plan.reportSeq !== null) (out as { maxSeq?: number }).maxSeq = plan.reportSeq;
    // Let BB store this response and finish its fetch first, so the signal starts a
    // new fetch instead of joining this one.
    const attempt = plan.retryAttempt;
    if (attempt !== null) setTimeout(() => signalThreadRefetch(targetThreadId), CATCH_UP_DELAY_MS * attempt);
    const handed = (out as { maxSeq?: unknown }).maxSeq;
    if (typeof handed === "number") handedSeq.set(targetThreadId, Math.max(handedSeq.get(targetThreadId) ?? 0, handed));

    const headers = new Headers(res.headers);
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.delete("Content-Length");
    return new Response(JSON.stringify(out), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };

  window.fetch = wrappedFetch;

  // BB's realtime client reads `event.data` of each socket message; rewrite
  // timeline pushes for quiet threads at that point (existing listeners included).
  const dataDescriptor = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data");
  const rewritten = new WeakMap<MessageEvent, unknown>();
  let patched = false;
  if (dataDescriptor?.get && dataDescriptor.configurable) {
    const getData = dataDescriptor.get;
    Object.defineProperty(MessageEvent.prototype, "data", {
      configurable: true,
      enumerable: dataDescriptor.enumerable ?? false,
      get(this: MessageEvent) {
        const raw = getData.call(this) as unknown;
        if (this.target instanceof WebSocket) rememberSocket(this.target);
        if (typeof raw !== "string" || !refetchThreads.size || !(this.target instanceof WebSocket)) return raw;
        if (rewritten.has(this)) return rewritten.get(this);
        let value: unknown = raw;
        try {
          for (const [threadId, seq] of announcedTimelineSeqs(raw, refetchThreads))
            announcedSeq.set(threadId, Math.max(announcedSeq.get(threadId) ?? 0, seq));
        } catch {
          // Non-fatal: only the catch-up refetch depends on it.
        }
        try {
          value = quietRealtimeMessage(raw, refetchThreads) ?? raw;
        } catch {
          value = raw;
        }
        rewritten.set(this, value);
        return value;
      },
    });
    patched = true;
  }

  // BB refetches a thread's timeline over HTTP when its realtime socket delivers a
  // timeline signal with no rows. Remember BB's sockets (from what they send or
  // deliver) so the script can deliver that signal for every quiet thread.
  const sockets = new Set<WebSocket>();
  let refetchPending = false;
  const timelineSignals = (threadId: string) =>
    // Desktop subscriptions use no segment limit; narrow screens use 8.
    [null, 8].map((segmentLimit) =>
      JSON.stringify({ type: "thread-timeline", target: { kind: "thread-timeline", threadId, segmentLimit, deferContent: true }, timeline: null }),
    );
  const dispatchSignals = (socket: WebSocket, threadId: string) => {
    for (const data of timelineSignals(threadId)) {
      try {
        socket.dispatchEvent(new MessageEvent("message", { data }));
      } catch {
        // Non-fatal: the next realtime push or navigation refetches anyway.
      }
    }
  };
  /** Ask BB to refetch one quiet thread's timeline (the catch-up after a stale response). */
  function signalThreadRefetch(threadId: string) {
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) dispatchSignals(socket, threadId);
  }
  const signalRefetch = () => {
    const open = [...sockets].filter((s) => s.readyState === WebSocket.OPEN);
    if (!open.length) {
      refetchPending = true;
      return;
    }
    refetchPending = false;
    // Every front thread, filtered or not: switching between Hide and Show must
    // replace what BB already shows, both ways.
    for (const socket of open) {
      for (const threadId of frontThreads) dispatchSignals(socket, threadId);
    }
  };
  const origSend = WebSocket.prototype.send;
  // BB's sockets may have sent their subscriptions before this script mounted and
  // then stay silent for minutes, so also learn them from the messages they deliver.
  function rememberSocket(socket: WebSocket) {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    socket.addEventListener("close", () => sockets.delete(socket));
    if (refetchPending) queueMicrotask(signalRefetch);
  }
  WebSocket.prototype.send = function (this: WebSocket, ...args: Parameters<WebSocket["send"]>) {
    rememberSocket(this);
    return origSend.apply(this, args);
  };
  requestQuietRefetch = signalRefetch;
  if (hasLoadedConfig) signalRefetch();
  else void ensureConfigLoaded();

  return () => {
    if (window.fetch === wrappedFetch) {
      window.fetch = origFetch;
    }
    if (patched && dataDescriptor) Object.defineProperty(MessageEvent.prototype, "data", dataDescriptor);
    if (WebSocket.prototype.send !== origSend) WebSocket.prototype.send = origSend;
    requestQuietRefetch = null;
    frontThreads.clear();
    announcedSeq.clear();
    catchUpState.clear();
    handedSeq.clear();
    currentConfig = EMPTY_CONFIG;
    refetchThreads.clear();
    currentConfigKey = "";
    hasLoadedConfig = false;
  };
}

/**
 * Zero-UI overlay that keeps the content script's quiet-turn config in sync
 * with `lead_quiet_state` RPC and realtime `changed` signals.
 */
export function QuietLeadTurns() {
  const { threadId } = useBbContext();
  const rpc = useBoardRpc();
  const { data } = useLive(
    () => rpc.call("lead_quiet_state", { threadId: threadId ?? null }),
    [threadId],
  );

  useEffect(() => {
    if (!data) return;
    const parsed = parseRpcPayload(data);
    if (parsed) applyConfig(parsed);
  }, [data]);

  return null;
}
