// Last successful page data, shared across mounts and requests with the same arguments.
export interface LiveSnapshot<T> {
  data: T | null;
  error: string | null;
}

interface Entry {
  snapshot: LiveSnapshot<unknown>;
  listeners: Set<() => void>;
  pending: Promise<void> | null;
  queued: (() => Promise<unknown>) | null;
}

const EMPTY: LiveSnapshot<never> = Object.freeze({ data: null, error: null });

/** While a newly selected argument set loads, keep the previous content on screen. */
export function visibleLiveSnapshot<T>(current: LiveSnapshot<T>, previous: LiveSnapshot<T> | null): LiveSnapshot<T> {
  if (current.data !== null || previous?.data === null || previous?.data === undefined) return current;
  return { data: previous.data, error: current.error };
}

export class LiveStore {
  private entries = new Map<string, Entry>();
  private errorText: (cause: unknown) => string;

  constructor(errorText: (cause: unknown) => string) {
    this.errorText = errorText;
  }

  snapshot<T>(key: string): LiveSnapshot<T> {
    return (this.entries.get(key)?.snapshot ?? EMPTY) as LiveSnapshot<T>;
  }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entry(key);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  /** Mounts join an in-flight request; a change during it can queue one trailing refresh. */
  load<T>(key: string, load: () => Promise<T>, opts?: { queue?: boolean }): Promise<void> {
    const entry = this.entry(key);
    if (entry.pending) {
      if (opts?.queue) entry.queued = load;
      return entry.pending;
    }
    const pending = Promise.resolve()
      .then(load)
      .then(
        (value) => {
          this.set(entry, { data: value, error: null });
        },
        (cause: unknown) => {
          this.set(entry, { data: entry.snapshot.data, error: this.errorText(cause) });
        },
      )
      .finally(() => {
        if (entry.pending !== pending) return;
        entry.pending = null;
        const queued = entry.queued;
        entry.queued = null;
        if (queued) void this.load(key, queued);
      });
    entry.pending = pending;
    return pending;
  }

  private entry(key: string): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { snapshot: EMPTY, listeners: new Set(), pending: null, queued: null };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private set(entry: Entry, snapshot: LiveSnapshot<unknown>): void {
    entry.snapshot = snapshot;
    for (const listener of entry.listeners) listener();
  }
}
