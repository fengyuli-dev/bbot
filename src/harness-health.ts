// Harness health checks: a tiny real turn through a harness profile jobs are drawn from.
// The agent must end its turn with a codeword; anything else (an error, no reply, a
// different reply, no reply in time) is a failed check. After first-run discovery, checks run when the setup
// changes: a profile's fingerprint (provider, model, reasoning, creation, session options,
// provider CLI version, BB version) has no check yet, which covers a created or edited
// profile, a CLI or BB upgrade and a plugin reload that changes how a profile launches; or a
// profile enters the standard/light pool (again). A job that fails at turn start with a setup-type
// error (not found, auth, budget, unknown model) gets one check of its profile. A profile
// that fails FAIL_THRESHOLD times in a row (two checks, or the job failure and its check)
// is "not working": draws skip it, and it is checked again on the next setup change or
// every unhealthyIntervalMs. The mark survives setup changes until a check passes. After first use, jobs never wait for a check; when every drawn profile is not
// working the job launches anyway. One board line goes to the Chief when a profile stops
// working, one when it recovers, and one while every drawn profile is down. Probe threads
// are hidden and deleted at once.
import { execFile } from "node:child_process";
import { clip } from "./util";

export type HealthStatus = "unknown" | "healthy" | "unhealthy";

export interface HealthRecord {
  status: HealthStatus;
  /** Failed checks in a row. */
  fails: number;
  probes: number;
  lastProbeAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  /** How long the last check took, start of the turn to its end. */
  lastMs: number | null;
  unhealthySince: number | null;
  /** The profile configuration the result belongs to (provider, model, reasoning, creation). */
  config?: string | null;
}

export interface ProbeResult {
  ok: boolean;
  reason: string | null;
  ms: number;
}

export interface HealthTimings {
  /** Failures in a row (checks, or a setup-type job failure and its check) before a profile is unhealthy. */
  failThreshold: number;
  /** An unhealthy profile is checked again after this long even without a setup change. */
  unhealthyIntervalMs: number;
  /** A profile whose one check failed (not yet unhealthy) is checked once more after this long. */
  retryMs: number;
  /** How often the setup fingerprint is compared (local reads only, no checks unless it changed). */
  setupPollMs: number;
  /** How often provider CLI and BB versions are read again. */
  versionsMs: number;
  /** A check with no finished turn after this long fails. */
  timeoutMs: number;
  /** How often a running check reads the thread, in case an event was missed. */
  pollMs: number;
}

export const DEFAULT_TIMINGS: HealthTimings = {
  failThreshold: 2,
  unhealthyIntervalMs: 3 * 60 * 60_000,
  retryMs: 5 * 60_000,
  setupPollMs: 60_000,
  versionsMs: 30 * 60_000,
  timeoutMs: 4 * 60_000,
  pollMs: 10_000,
};

export function timingsFromEnv(env: Record<string, string | undefined>): HealthTimings {
  const n = (key: string, fallback: number) => {
    const v = Number(env[key]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  return {
    failThreshold: n("BB_TEAM_HEALTH_FAILS", DEFAULT_TIMINGS.failThreshold),
    unhealthyIntervalMs: n("BB_TEAM_HEALTH_UNHEALTHY_INTERVAL_MS", DEFAULT_TIMINGS.unhealthyIntervalMs),
    retryMs: n("BB_TEAM_HEALTH_RETRY_MS", DEFAULT_TIMINGS.retryMs),
    setupPollMs: n("BB_TEAM_HEALTH_SETUP_POLL_MS", DEFAULT_TIMINGS.setupPollMs),
    versionsMs: n("BB_TEAM_HEALTH_VERSIONS_MS", DEFAULT_TIMINGS.versionsMs),
    timeoutMs: n("BB_TEAM_HEALTH_TIMEOUT_MS", DEFAULT_TIMINGS.timeoutMs),
    pollMs: n("BB_TEAM_HEALTH_POLL_MS", DEFAULT_TIMINGS.pollMs),
  };
}

/**
 * A turn failure that points at the setup rather than the task: a missing model or function,
 * auth or budget, an unknown model or a configuration mismatch. Rate limits, overloads and
 * dropped connections are transient and do not count.
 */
const SETUP_ERROR =
  /\b(401|402|403|404)\b|not[ _-]?found|does not exist|no such (model|function|deployment)|unknown (model|provider|config)|invalid (model|api[ _-]?key|config)|model .{0,80}(not (available|supported|allowed)|unavailable)|unauthori[sz]ed|forbidden|authenticat|api[ _-]?key|credential|not logged in|log ?in required|sign ?in|session expired|budget|insufficient[ _-](credits?|quota|balance|funds)|out of credits|payment required|config(uration)? mismatch|unsupported (model|config|option|reasoning)/i;
const TRANSIENT_ERROR = /rate[ _-]?limit|\b429\b|overload|\b5\d\d\b|timed? ?out|econnreset|socket hang up|temporar/i;

export function isSetupError(error: string | null | undefined): boolean {
  const e = error ?? "";
  return SETUP_ERROR.test(e) && !TRANSIENT_ERROR.test(e);
}

/** The CLI each provider launches, for the version part of the setup fingerprint. */
const PROVIDER_CLI: Record<string, string> = {
  "claude-code": "claude",
  codex: "codex",
  "acp-opencode": "opencode",
  "acp-devin": "devin",
  "acp-grok": "grok",
};

export interface SetupVersions {
  bb: string | null;
  providers: Record<string, string | null>;
}

function versionOf(cmd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, ["--version"], { timeout: 20_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      const line = String(stdout ?? "").trim().split("\n")[0]?.trim();
      resolve(err || !line ? null : clip(line, 120));
    });
  });
}

/**
 * BB's version and each provider CLI's version (`--version`, local and free). A CLI that cannot
 * be read keeps its previous value so a slow or missing binary does not look like an upgrade.
 * BB_TEAM_SETUP_VERSIONS (JSON) replaces the reads, for tests.
 */
export async function readSetupVersions(env: Record<string, string | undefined>, previous: SetupVersions | null): Promise<SetupVersions> {
  if (env.BB_TEAM_SETUP_VERSIONS) {
    try {
      return JSON.parse(env.BB_TEAM_SETUP_VERSIONS) as SetupVersions;
    } catch {
      return previous ?? { bb: null, providers: {} };
    }
  }
  const entries = await Promise.all(Object.entries(PROVIDER_CLI).map(async ([id, cmd]) => [id, (await versionOf(cmd)) ?? previous?.providers[id] ?? null] as const));
  const bb = (await versionOf(env.BB_CLI || "bb")) ?? previous?.bb ?? null;
  return { bb, providers: Object.fromEntries(entries) };
}

export function probePrompt(codeword: string): string {
  return `Harness health check. Do not use any tools, read any files or load any skills. Reply with exactly this word and nothing else: ${codeword}`;
}

/** The turn passes when its final text ends with the codeword (quotes, backticks or a full stop around it are fine). */
export function judgeReply(text: string | null | undefined, codeword: string): string | null {
  const t = (text ?? "").trim();
  if (!t) return "the turn ended with no reply";
  const tail = t.replace(/[\s`*_"'.!]+$/g, "");
  if (tail.endsWith(codeword)) return null;
  return `replied without the codeword: "${clip(t.replace(/\s+/g, " "), 160)}"`;
}

interface Deps {
  /** The profile's current setup fingerprint, or null when there is no such profile. */
  config(name: string): string | null;
  str(key: string): string | null;
  setStr(key: string, value: string | null): void;
  /** Profiles that standard and light jobs are drawn from, in order. */
  probeSet(): string[];
  /** Start a hidden probe thread on the profile with this prompt; returns its id. */
  spawnProbe(name: string, prompt: string): Promise<string>;
  /** The probe thread's status and final text, for the read-back when an event was missed. */
  readProbe(threadId: string): Promise<{ status: string; output: string | null } | null>;
  /** Stop and delete a probe thread. */
  removeProbe(threadId: string): Promise<void>;
  /** One board line for the Chief. */
  notify(text: string): void;
  changed(): void;
  warn(text: string): void;
}

type Settle = (r: { kind: "idle"; text: string | null } | { kind: "failed"; error: string }) => void;

const KEY = (name: string) => `harnessHealth:${name}`;
// Set while the Chief has been told a profile is not working; cleared with the recovery line.
const DOWN = (name: string) => `harnessHealthDown:${name}`;
// Set while the Chief has been told every drawn profile is not working; cleared when a check passes.
const ALL_DOWN = "harnessHealthAllDown";
// The standard/light pool as last seen, and profiles that entered it and still need a check.
const POOL = "harnessHealthPool";
const JOINED = "harnessHealthJoined";
const EMPTY: HealthRecord = { status: "unknown", fails: 0, probes: 0, lastProbeAt: null, lastOkAt: null, lastError: null, lastMs: null, unhealthySince: null };

export class HarnessHealth {
  private readonly waiters = new Map<string, Settle>();
  private readonly running = new Map<string, Promise<ProbeResult>>();
  /** Profiles whose job just failed with a setup-type error: skipped in draws while their check runs. */
  private readonly suspects = new Set<string>();
  /** Checks started, by reason, since the plugin loaded (for `bb bbot harness list`). */
  readonly started = { setup: 0, join: 0, retry: 0, recheck: 0, jobFailure: 0, manual: 0 };

  constructor(
    private readonly deps: Deps,
    readonly timings: HealthTimings = DEFAULT_TIMINGS,
    readonly enabled = true,
  ) {}

  /**
   * The record for the profile's current setup; a changed setup starts unchecked. A profile
   * marked not working stays marked (and skipped in draws) across setup changes until a check
   * of its current setup passes.
   */
  record(name: string): HealthRecord {
    const config = this.deps.config(name);
    const raw = this.deps.str(KEY(name));
    if (!raw) return { ...EMPTY, config };
    try {
      const r = { ...EMPTY, ...(JSON.parse(raw) as Partial<HealthRecord>) };
      if (r.config === config) return r;
      return r.status === "unhealthy" && config !== null
        ? { ...EMPTY, config, status: "unhealthy", fails: r.fails, lastError: r.lastError, unhealthySince: r.unhealthySince }
        : { ...EMPTY, config };
    } catch {
      return { ...EMPTY, config };
    }
  }

  private save(name: string, r: HealthRecord) {
    this.deps.setStr(KEY(name), JSON.stringify(r));
  }

  isUnhealthy(name: string | null | undefined): boolean {
    return Boolean(name) && this.record(name as string).status === "unhealthy";
  }

  /** Every checked profile's record, for the harness views. */
  all(names: string[]): Record<string, HealthRecord> {
    return Object.fromEntries(names.map((n) => [n, this.record(n)]));
  }

  isProbeThread(threadId: string): boolean {
    return this.waiters.has(threadId);
  }

  onIdle(threadId: string, text: string | null | undefined): boolean {
    return this.settle(threadId, { kind: "idle", text: text ?? null });
  }

  onFailed(threadId: string, error: unknown): boolean {
    return this.settle(threadId, { kind: "failed", error: errorText(error) });
  }

  private settle(threadId: string, r: Parameters<Settle>[0]): boolean {
    const w = this.waiters.get(threadId);
    if (!w) return false;
    this.waiters.delete(threadId);
    w(r);
    return true;
  }

  /** Check one profile now (one check per profile setup at a time). */
  probe(name: string, why: keyof HarnessHealth["started"] = "manual"): Promise<ProbeResult> {
    const config = this.deps.config(name);
    const key = `${name}\u0000${config ?? ""}`;
    const live = this.running.get(key);
    if (live) return live;
    this.started[why] += 1;
    const p = this.runProbe(name, config).finally(() => this.running.delete(key));
    this.running.set(key, p);
    return p;
  }

  private async runProbe(name: string, config: string | null): Promise<ProbeResult> {
    if (config === null) return { ok: false, reason: `no harness profile named ${name}`, ms: 0 };
    const codeword = `HEALTH-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const started = Date.now();
    let threadId: string | null = null;
    let result: ProbeResult;
    try {
      threadId = await this.deps.spawnProbe(name, probePrompt(codeword));
      const outcome = await this.wait(threadId);
      const ms = Date.now() - started;
      if (outcome.kind === "failed") result = { ok: false, reason: `the turn failed: ${clip(outcome.error, 300)}`, ms };
      else if (outcome.kind === "timeout") result = { ok: false, reason: `no finished turn after ${Math.round(this.timings.timeoutMs / 1000)} s`, ms };
      else {
        const why = judgeReply(outcome.text, codeword);
        result = { ok: why === null, reason: why, ms };
      }
    } catch (e) {
      result = { ok: false, reason: `could not start: ${clip(errorText(e), 300)}`, ms: Date.now() - started };
    } finally {
      if (threadId) {
        this.waiters.delete(threadId);
        const id = threadId;
        await this.deps.removeProbe(id).catch((e) => this.deps.warn(`remove probe ${id}: ${errorText(e)}`));
      }
    }
    // A result for a setup that changed while it ran says nothing about the new one.
    if (this.deps.config(name) === config) this.apply(name, config, result);
    else result = { ok: false, reason: `the profile changed during the check (${result.ok ? "passed" : result.reason})`, ms: result.ms };
    return result;
  }

  private wait(threadId: string): Promise<{ kind: "idle"; text: string | null } | { kind: "failed"; error: string } | { kind: "timeout" }> {
    return new Promise((resolve) => {
      let done = false;
      let idleWithoutText = 0;
      const finish = (r: { kind: "idle"; text: string | null } | { kind: "failed"; error: string } | { kind: "timeout" }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        this.waiters.delete(threadId);
        resolve(r);
      };
      this.waiters.set(threadId, finish);
      const timer = setTimeout(() => finish({ kind: "timeout" }), this.timings.timeoutMs);
      // Read the thread now and then in case its end event was missed.
      const poll = setInterval(() => {
        void this.deps.readProbe(threadId).then((s) => {
          if (!s || done) return;
          if (s.status === "error") finish({ kind: "failed", error: "the thread is in an error state" });
          else if (s.status === "idle") {
            if (s.output?.trim()) finish({ kind: "idle", text: s.output });
            else if (++idleWithoutText >= 2) finish({ kind: "idle", text: null });
          } else idleWithoutText = 0;
        }).catch(() => undefined);
      }, this.timings.pollMs);
    });
  }

  private apply(name: string, config: string | null, r: ProbeResult) {
    const rec = this.record(name);
    rec.config = config;
    const now = Date.now();
    rec.probes += 1;
    rec.lastProbeAt = now;
    rec.lastMs = r.ms;
    this.setJoined(this.joined().filter((n) => n !== name));
    if (r.ok) {
      rec.fails = 0;
      rec.lastOkAt = now;
      rec.lastError = null;
      rec.status = "healthy";
      rec.unhealthySince = null;
      this.save(name, rec);
      if (this.deps.str(DOWN(name))) {
        this.deps.setStr(DOWN(name), null);
        this.deps.notify(`Harness ${name} passed its health check again and is back in use for new jobs.`);
      }
      this.deps.setStr(ALL_DOWN, null);
    } else this.fail(name, rec, r.reason, now);
    this.deps.changed();
  }

  /** Count one failure against the profile's current setup; the threshold marks it not working. */
  private fail(name: string, rec: HealthRecord, reason: string | null, now: number) {
    rec.fails += 1;
    rec.lastError = reason;
    const turning = rec.status !== "unhealthy" && rec.fails >= this.timings.failThreshold;
    if (turning) {
      rec.status = "unhealthy";
      rec.unhealthySince = now;
    }
    this.save(name, rec);
    // Only profiles jobs are drawn from reach the Chief, once until a check passes again;
    // a manual check of an unused one does not.
    if (turning && this.inUse(name) && !this.deps.str(DOWN(name))) {
      this.deps.setStr(DOWN(name), "1");
      this.deps.notify(
        `Harness ${name} is not working: ${rec.fails} failures in a row (last: ${clip(reason ?? "unknown", 240)}). New standard and light jobs skip it until a check passes; it is checked again after the next setup change or every ${hours(this.timings.unhealthyIntervalMs)}.`,
      );
    }
  }

  private inUse(name: string): boolean {
    return this.deps.probeSet().includes(name);
  }

  /**
   * A job on this profile failed at turn start with a setup-type error: count it as one failure
   * and check the profile once. If the check fails too, the profile is not working. Draws skip
   * it while the check runs. Returns the check, or null when none was started.
   */
  suspect(name: string, error: string): Promise<ProbeResult> | null {
    if (!this.enabled || !this.inUse(name) || !isSetupError(error)) return null;
    const rec = this.record(name);
    if (rec.config === null || rec.status === "unhealthy" || this.suspects.has(name)) return null;
    this.suspects.add(name);
    this.fail(name, rec, `a job failed at turn start: ${clip(error, 280)}`, Date.now());
    this.deps.changed();
    return this.probe(name, "jobFailure").finally(() => this.suspects.delete(name));
  }

  /**
   * Profiles that need a check: no check of the current setup yet (a setup change), one failed
   * check retried after retryMs, or not working and unchecked for unhealthyIntervalMs. A profile
   * with a passing check of its current setup is never checked again until the setup changes.
   */
  due(now = Date.now()): { name: string; why: "setup" | "join" | "retry" | "recheck" }[] {
    const out: { name: string; why: "setup" | "join" | "retry" | "recheck"; at: number }[] = [];
    const set = this.deps.probeSet();
    this.syncPool(set);
    const joined = this.joined();
    for (const name of set) {
      const rec = this.record(name);
      if (rec.config === null) continue;
      if (rec.lastProbeAt === null) out.push({ name, why: "setup", at: 0 });
      else if (joined.includes(name)) out.push({ name, why: "join", at: 0 });
      else if (rec.status === "unhealthy") {
        if (now - rec.lastProbeAt >= this.timings.unhealthyIntervalMs) out.push({ name, why: "recheck", at: rec.lastProbeAt });
      } else if (rec.fails > 0 && now - rec.lastProbeAt >= this.timings.retryMs) out.push({ name, why: "retry", at: rec.lastProbeAt });
    }
    return out.sort((a, b) => a.at - b.at).map(({ name, why }) => ({ name, why }));
  }

  private joined(): string[] {
    try {
      const v = JSON.parse(this.deps.str(JOINED) ?? "[]");
      return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : [];
    } catch {
      return [];
    }
  }

  private setJoined(names: string[]) {
    const next = names.length ? JSON.stringify([...new Set(names)].sort()) : null;
    if (next !== this.deps.str(JOINED)) this.deps.setStr(JOINED, next);
  }

  /**
   * Compare the pool with the one last seen (stored, so an unchanged reload adds nothing). A
   * profile that enters it with an earlier check of its current setup gets one more check; one
   * with no check yet is already due. The first look only records the pool.
   */
  syncPool(set: string[], justChecked: string[] = []) {
    const key = JSON.stringify([...set].sort());
    const raw = this.deps.str(POOL);
    if (raw === key) return;
    let prev: string[] | null = null;
    try {
      const v = raw ? JSON.parse(raw) : null;
      prev = Array.isArray(v) ? v : null;
    } catch {
      prev = null;
    }
    if (prev) {
      const was = prev;
      const entered = set.filter((n) => !was.includes(n) && !justChecked.includes(n) && this.record(n).lastProbeAt !== null);
      this.setJoined([...this.joined(), ...entered].filter((n) => set.includes(n)));
    }
    this.deps.setStr(POOL, key);
  }

  /** Run every due check, one at a time. */
  async sweep(signal?: AbortSignal): Promise<void> {
    if (!this.enabled) return;
    for (const { name, why } of this.due()) {
      if (signal?.aborted) return;
      await this.probe(name, why).catch((e) => this.deps.warn(`health check ${name}: ${errorText(e)}`));
    }
  }

  /**
   * Filter a standard/light draw: profiles that are not working (or whose job just failed with a
   * setup-type error) are skipped. Nothing is checked here and the job never waits: when every
   * drawn profile is not working it launches on the draw as it was, and the Chief gets one line
   * until a check passes. An unchanged draw comes back as the same array.
   */
  async gate(chain: (string | null)[]): Promise<{ chain: (string | null)[]; note: string | null }> {
    if (!this.enabled) return { chain, note: null };
    const names = [...new Set(chain.filter((n): n is string => Boolean(n)))];
    const down = names.filter((n) => this.isUnhealthy(n) || this.suspects.has(n));
    if (!down.length) return { chain, note: null };
    const label = (n: string) => `${n} (${this.suspects.has(n) ? "being checked after a job failed" : "not working"})`;
    const kept = chain.filter((n) => !n || !down.includes(n));
    if (kept.some(Boolean)) return { chain: kept, note: `Health check: skipped ${down.map(label).join("; ")}.` };
    if (!this.deps.str(ALL_DOWN)) {
      this.deps.setStr(ALL_DOWN, "1");
      this.deps.notify(`Every harness a job can be drawn from is marked not working (${names.join(", ")}). Jobs launch on them anyway rather than wait; fix the setup or run \`bb bbot harness check\`.`);
    }
    return { chain, note: `Health check: every drawn harness is marked not working (${down.join(", ")}); launching anyway.` };
  }
}

function hours(ms: number): string {
  return ms >= 3_600_000 ? `${Math.round((ms / 3_600_000) * 10) / 10} h` : `${Math.round(ms / 60_000)} min`;
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
