// The user's typed messages for the flow map, read through BB's own API.
//
// Never open BB's database (bb.db) from the plugin: not with node:sqlite inside the server,
// and not from a child process either. BB holds bb.db with its own SQLite copy; POSIX locks
// belong to the whole process, so a second SQLite copy in the server cannot see BB's locks and
// closing it drops them. A later reader then resets bb.db-shm while BB has it mapped, which
// kills the server child with SIGBUS and no log line.
// See https://sqlite.org/howtocorrupt.html section 2.2.1.
//
// BB's prompt history API pages newest first through the same rows (thread prompts, with
// thread and scope) using BB's own connection, so nothing else ever opens bb.db.

/** One stored prompt, as the flow map reads it. `input` is the JSON array of prompt parts. */
export interface FlowHistoryPrompt {
  thread_id: string;
  created_at: number;
  input: string;
}

/** An archived bbot thread in the Chief's project, for recovering former roles. */
export interface FlowHistoryArchive {
  id: string;
  title: string | null;
  archived_at: number;
}

/** Rows the flow map needs for `[since, until)`. */
export interface FlowHistory {
  since: number;
  until: number;
  archives: FlowHistoryArchive[];
  prompts: FlowHistoryPrompt[];
  /** True when the row cap cut the read short. */
  truncated: boolean;
}

/** The parts of BB's SDK this reads (structural, so tests can pass a fake). */
export interface FlowHistorySdk {
  experimental_promptHistory: {
    list(args?: { cursor?: string; limit?: string }): Promise<{
      entries: readonly { createdAt: number; input: readonly unknown[]; scope: string; threadId: string }[];
      nextCursor: string | null;
    }>;
  };
  threads: {
    get(args: { threadId: string }): Promise<{ projectId: string }>;
    list(args?: { threadIds?: readonly string[]; archived?: boolean; includeHidden?: boolean; limit?: number }): Promise<
      readonly { id: string; title: string | null; projectId: string; originPluginId: string | null; archivedAt: number | null; deletedAt: number | null }[]
    >;
  };
}

/** Page size (BB's maximum) and caps. */
export const FLOW_HISTORY_PAGE = 1000;
export const FLOW_HISTORY_PROMPT_LIMIT = 20_000;
const THREAD_IDS_PER_CALL = 200;
export const FLOW_PLUGIN_ID = /* @site pluginId */ "bbot";

/**
 * Read the flow map's prompt rows and archived team threads for `[since, until)` through BB's
 * API. Resolves null when the API is unavailable or fails, so the map still renders from the
 * board alone.
 */
export async function loadFlowHistory(
  sdk: FlowHistorySdk | null | undefined,
  req: { since: number; until: number; chiefThreadId: string | null },
  onError?: (e: string) => void,
): Promise<FlowHistory | null> {
  if (!sdk?.experimental_promptHistory?.list) return null;
  try {
    const prompts: FlowHistoryPrompt[] = [];
    let cursor: string | undefined;
    let truncated = false;
    let scanned = 0;
    for (;;) {
      const page = await sdk.experimental_promptHistory.list({ cursor, limit: String(FLOW_HISTORY_PAGE) });
      let older = false;
      for (const e of page.entries) {
        scanned++;
        if (e.createdAt < req.since) {
          older = true;
          break;
        }
        if (e.scope !== "thread" || e.createdAt >= req.until) continue;
        prompts.push({ thread_id: e.threadId, created_at: e.createdAt, input: JSON.stringify(e.input) });
      }
      if (older || !page.nextCursor) break;
      if (scanned >= FLOW_HISTORY_PROMPT_LIMIT) {
        truncated = true;
        break;
      }
      cursor = page.nextCursor;
    }
    // Oldest first, like the board's own reads.
    prompts.reverse();

    // Former Chief, lead and desk threads are archived bbot threads in the Chief's
    // project. Only threads with prompts in the window matter, so look up just those.
    const archives: FlowHistoryArchive[] = [];
    if (req.chiefThreadId) {
      const { projectId } = await sdk.threads.get({ threadId: req.chiefThreadId });
      const ids = [...new Set(prompts.map((p) => p.thread_id))];
      for (let i = 0; i < ids.length; i += THREAD_IDS_PER_CALL) {
        const threadIds = ids.slice(i, i + THREAD_IDS_PER_CALL);
        const rows = await sdk.threads.list({ threadIds, archived: true, includeHidden: true, limit: threadIds.length });
        for (const t of rows) {
          if (t.originPluginId !== FLOW_PLUGIN_ID || t.projectId !== projectId) continue;
          if (t.archivedAt == null || t.deletedAt != null || t.archivedAt < req.since) continue;
          archives.push({ id: t.id, title: t.title, archived_at: t.archivedAt });
        }
      }
      archives.sort((a, b) => a.archived_at - b.archived_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return { since: req.since, until: req.until, archives, prompts, truncated };
  } catch (e) {
    onError?.(`flow history: ${String(e)}`);
    return null;
  }
}
