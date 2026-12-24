// bbot — always-on specialist agents for bb, run by a Chief.
//
// The user talks to the Chief and the leads of their open goals. Each specialist has a persistent desk
// thread, its own memory and jobs (fresh, reviewed threads nested
// under the desk). Agents message each other, report up, and ask the user for
// approval before consequential actions. Every role can run on any agent
// harness (provider + model + reasoning), switchable at any time. The board is
// a dashboard over all of it.
import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { plainWait, withoutGpuHours, withoutIds } from "./src/ui/plain";
import { BOARD_MIGRATIONS, HARNESS_REASON_MIGRATIONS, Board, MAX_REVIEW_ROUNDS, NAME_RE, TEAM_MESSAGE_MARK, awaitingStart, nameFromTitle } from "./src/board";
import { findInternalIds, internalIdError } from "./src/readable-names";
import {
  CHANGED,
  CRITIC_SIGNOFF,
  HARNESS_ROLES,
  INTRO_WORDS,
  LINK_RELS,
  OUTCOME_WORDS,
  TITLE_WORDS,
  GOAL_SLUG,
  LEVELS,
  toLevel,
  parseLevel,
  parseGoalLevel,
  parseReview,
  REVIEW_WORD,
  NOTICE,
  REVIEW_MODES,
  STATUS_LABEL,
  FOLLOW_UP_LABEL,
  taskStatusLabel,
  TASK_STATUSES,
  WATCH_KINDS,
  awaitsUserReview,
  reviewLabel,
  rpcContract,
  type AgentCard,
  type AgentRow,
  type Approval,
  type HarnessRole,
  type Goal,
  type Level,
  type LinkRel,
  type ReviewMode,
  type Task,
  type TaskStatus,
  type Watch,
} from "./src/contract";
import { CORRECTION_MIGRATIONS, correctionOffset, type Correction } from "./src/corrections";
import { ANSWER_MIGRATIONS } from "./src/answers";
import { briefDigest, MAX_ITEMS, type BriefItem } from "./src/brief";
import { Gitlab } from "./src/gitlab";
import { cadenceMinutes, CAPACITY_CHANGE_MIGRATIONS, CAPACITY_MIGRATIONS, PROGRESS_MIGRATIONS } from "./src/progress";
import { filterLeadTimelineRows, currentLeadTurnAnchor, isAgentTeamSectionThread, isThreadUnread, quietTurnReadDecision, type QuietTimelineRow, type QuietTurnReadDecision } from "./src/quiet-turns";
import { Eta } from "./src/eta";
import { buildAttention, type Attention, type AttentionInput } from "./src/attention";
import { buildFlowMap, extractWindowFlow, FLOW_ROLE_LABEL, flowWindows } from "./src/flow";
import { type FlowHistorySdk, loadFlowHistory } from "./src/flow-history";
import type { FlowMap } from "./src/flow-schema";
import { loadTeamSkills } from "./src/skills";
import { AGENT_MIGRATIONS, APPROVAL_EVIDENCE_MIGRATIONS, APPROVAL_QUESTION_MIGRATIONS, STARTERS, CRITIC, CRITIC_MIGRATIONS, FOLLOWUP_MIGRATIONS, FOUR_TIER_MIGRATIONS, GOAL_INBOX_MAX_MS, GOAL_INBOX_QUIET_MS, GOAL_MIGRATIONS, GOAL_START_MIGRATIONS, LEAD_BRIEF_MIGRATIONS, LEAD_NAME_MIGRATIONS, LEVEL_RENAME_MIGRATIONS, QUESTION_MIGRATIONS, REQUESTER_MIGRATIONS, RETIRED_SPECIALISTS_MIGRATIONS, STANDING_APPROVAL_MIGRATIONS, TEAM_MIGRATIONS, THREAD_UPDATES_DEDUP_MIGRATIONS, THREAD_UPDATES_MIGRATIONS, Team, USER_HOLD_MIGRATIONS, isUrgentBroadcast, isUrgentInboxLine, normalizeHandle, updateTextHash } from "./src/team";
import { ANSWER_REMINDER_MS, PAUSE_ANSWERED_MIGRATIONS, PAUSE_MIGRATIONS, PAUSE_REMINDER_MIGRATIONS, REVIEW_MS, withoutLegacyFlags, type Pause } from "./src/pauses";
import { abortableSleep, clip, clipMiddle, minutes, pt, run, setRunOverride } from "./src/util";
import { WATCH_MIGRATIONS, WATCH_QUIET_MIGRATIONS, Watches, autoRunProblem, shellQuote, suggestAutoRun } from "./src/watches";
import { BRAND_NAME, TIME_ZONE } from "./src/site";
import { createSiteRpc } from "./src/site-features";
import { HarnessHealth, readSetupVersions, timingsFromEnv, type SetupVersions } from "./src/harness-health";

const CRITIC_DECISION_ASK_RE =
  /(?:\buser\s+(?:said|asked|wants|approved|told|dropped|reopened|instructed|decided|requested)\b|\b(?:new rule|team rule|rule\s+B-\d+|settl(?:e|ed|ing)\s+(?:a|the)\s+rule|standing approval|kickoff|decision:)\b|"(?:[^"\n]{12,})")/i;

/** Only forward Chief/lead asks that restate user words, kick off work, or settle a rule (never @writer copies or routine asks). */
export function criticRelevantAsk(callerKind: Caller["kind"], to: string, text: string): boolean {
  if (callerKind !== "chief" && callerKind !== "coordinator") return false;
  if (to === CRITIC || to === "writer") return false;
  return CRITIC_DECISION_ASK_RE.test(text);
}

export { buildFlowMap, clipMiddle, extractWindowFlow, FLOW_ROLE_LABEL, flowWindows, loadFlowHistory, rpcContract, setRunOverride };
export { buildDesign, stageTimes } from "./src/design";
export { evaluateMr } from "./src/gitlab";
export type { RpcContract } from "./src/contract";

const CHIEF_KEY = "chiefThreadId";
/** How long one flow map build is reused (see flowMap below). */
export const FLOW_MAP_TTL_MS = 3 * 60_000;
const SECTION_KEY = "teamSectionId";
const RELAY_KEY = "relayThreadId";
const SKILL_NAME = "agent-team-commands";

type Caller =
  | { kind: "user" }
  | { kind: "automation" }
  | { kind: "chief"; threadId: string }
  | { kind: "desk"; handle: string; threadId: string }
  | { kind: "worker" | "reviewer" | "coordinator"; task: Task; threadId: string }
  | { kind: "agent"; threadId: string };

const TEAM_PERMISSION_MODE = "full" as const;

/**
 * A `bb bbot` call with no BB thread is an automation script unless the user's own terminal
 * marks it with `bb bbot --as-user …`. The plugin only sees the thread, project and cwd, so
 * nothing else can tell a script from a terminal; defaulting to the user let script messages
 * read "[from user]". The marker set here lasts for one CLI call.
 */
const AS_USER_FLAG = "--as-user";
const cliAsUser = new AsyncLocalStorage<boolean>();

type ProjectSourceLike = { path?: string; isDefault?: boolean };
type ProjectLike = { id: string; name?: string; sources?: readonly ProjectSourceLike[] };

function pickWorkspacePath(sources: readonly ProjectSourceLike[] | undefined): string | null {
  const valid = (sources ?? []).filter(
    (s): s is ProjectSourceLike & { path: string } => typeof s.path === "string" && s.path.trim().length > 0,
  );
  return (
    valid.find((s) => s.isDefault && existsSync(s.path))?.path
    ?? valid.find((s) => existsSync(s.path))?.path
    ?? valid.find((s) => s.isDefault)?.path
    ?? valid[0]?.path
    ?? null
  );
}

/**
 * The role templates that ship with the plugin (`roles/`). Path installs load server.ts from
 * the plugin root and git installs load dist/server.js, so walk up to the folder that has them.
 */
function bundledRolesDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    if (existsSync(join(dir, "roles", "agent-team", "SKILL.md"))) return join(dir, "roles");
    if (existsSync(join(dir, "skills", "agent-team", "SKILL.md"))) return join(dir, "skills");
    dir = dirname(dir);
  }
  return join(dirname(fileURLToPath(import.meta.url)), "roles");
}

function fallbackWorkspaceRoot(): string {
  const fromEnv = process.env.WORKSPACE_ROOT?.trim();
  if (fromEnv) return fromEnv;
  const configured = /* @site workspaceRoot */ "";
  if (configured && existsSync(configured)) return configured;
  const homeLink = join(homedir(), "Workspace");
  if (existsSync(homeLink)) {
    try {
      return realpathSync(homeLink);
    } catch {
      return homeLink;
    }
  }
  return join(homedir(), "Documents", "Workspace");
}

export default async function plugin(bb: BbPluginApi) {
  // Everything about how the team works is in the skills; harnesses are set with
  // `bb bbot harness`, and project/workspace come from BB's Workspace project.
  const settings = bb.settings.define({
    teamMessages: {
      type: "select",
      label: "Internal messages in Chief and lead chats",
      description: "Replies to you stay visible.",
      options: ["hide", "show"],
      experimental_optionLabels: { hide: "Hide", show: "Show" },
      default: "hide",
    },
  });

  let current = await settings.get();
  settings.onChange((next) => {
    current = next;
    changed();
  });

  /** The user's display choice: hide team-traffic turns in the Chief's and leads' threads. */
  const hideTeamTurns = () => current.teamMessages !== "show";

  const db = bb.storage.database();
  // Append-only: never reorder or edit shipped statements.
  bb.storage.migrate(db, [...BOARD_MIGRATIONS, ...WATCH_MIGRATIONS, ...TEAM_MIGRATIONS, ...AGENT_MIGRATIONS, ...CRITIC_MIGRATIONS, ...GOAL_MIGRATIONS, ...FOLLOWUP_MIGRATIONS, ...LEAD_NAME_MIGRATIONS, ...APPROVAL_EVIDENCE_MIGRATIONS, ...APPROVAL_QUESTION_MIGRATIONS, ...LEAD_BRIEF_MIGRATIONS, ...LEVEL_RENAME_MIGRATIONS, ...REQUESTER_MIGRATIONS, ...QUESTION_MIGRATIONS, ...STANDING_APPROVAL_MIGRATIONS, ...FOUR_TIER_MIGRATIONS, ...PROGRESS_MIGRATIONS, ...CAPACITY_MIGRATIONS, ...RETIRED_SPECIALISTS_MIGRATIONS, ...USER_HOLD_MIGRATIONS, ...ANSWER_MIGRATIONS, ...CORRECTION_MIGRATIONS, ...PAUSE_MIGRATIONS, ...CAPACITY_CHANGE_MIGRATIONS, ...PAUSE_ANSWERED_MIGRATIONS, ...PAUSE_REMINDER_MIGRATIONS, ...THREAD_UPDATES_MIGRATIONS, ...WATCH_QUIET_MIGRATIONS, ...THREAD_UPDATES_DEDUP_MIGRATIONS, ...HARNESS_REASON_MIGRATIONS, ...GOAL_START_MIGRATIONS]);
  const team = new Team(db);
  team.seedIfEmpty();

  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  // Attention state (see computeAttention), declared before any hook can run.
  const decisionState = new Map<number, { at: number; state: "open" | "closed" }>();
  let attentionCache: { at: number; value: Attention } | null = null;
  let attentionGen = 0;
  const changed = () => {
    attentionCache = null;
    decisionState.clear();
    attentionGen++;
    if (changeTimer) return;
    changeTimer = setTimeout(() => {
      changeTimer = null;
      bb.realtime.publish(CHANGED, { at: Date.now() });
    }, 150);
  };
  bb.onDispose(() => {
    if (changeTimer) clearTimeout(changeTimer);
    preTurnAttention.clear();
  });
  const notice = (title: string, body: string, taskId: string | null) => bb.realtime.publish(NOTICE, {
    title: withoutIds(title), body: withoutGpuHours(withoutIds(body)), taskId,
  });

  // Ids live in the plugin's own database (one file holds all team state);
  // older installs kept them in bb's key-value store.
  let chiefThreadId: string | null = team.str(CHIEF_KEY) ?? (await bb.storage.kv.get<string>(CHIEF_KEY)) ?? null;
  if (chiefThreadId) team.setStr(CHIEF_KEY, chiefThreadId);

  let cachedProject: string | null = null;
  let cachedWorkspaceRoot: string | null = null;
  async function resolveWorkspace(refresh = false): Promise<string | null> {
    if (!refresh && cachedProject && cachedWorkspaceRoot) return cachedProject;
    try {
      const projects = (await bb.sdk.projects.list()) as ProjectLike[];
      const match = projects.find((p) => p.name?.toLowerCase() === "workspace") ?? projects[0];
      if (match?.id) cachedProject = match.id;
      const path = pickWorkspacePath(match?.sources);
      if (path) cachedWorkspaceRoot = path;
    } catch (e) {
      if (!cachedProject) bb.log.warn(`projects.list: ${String(e)}`);
    }
    return cachedProject;
  }
  async function projectId(): Promise<string | null> {
    return cachedProject ?? resolveWorkspace();
  }
  const workspaceRoot = () => cachedWorkspaceRoot ?? fallbackWorkspaceRoot();

  let providerCache: { at: number; ids: Set<string>; list: { id: string; name: string }[] } | null = null;
  async function providers() {
    if (providerCache && Date.now() - providerCache.at < 60_000) return providerCache;
    try {
      const all = await bb.sdk.providers.list();
      const avail = all.filter((p) => p.available);
      providerCache = { at: Date.now(), ids: new Set(avail.map((p) => p.id)), list: avail.map((p) => ({ id: p.id, name: p.displayName })) };
      return providerCache;
    } catch (e) {
      // Unknown availability (empty set) means "try the chosen harness"; never cache a failure.
      bb.log.warn(`providers.list: ${String(e)}`);
      return providerCache ?? { at: 0, ids: new Set<string>(), list: [] };
    }
  }

  let automationsCache: { at: number; count: number } | null = null;
  async function liveActiveAutomations(): Promise<number | undefined> {
    if (automationsCache && Date.now() - automationsCache.at < 30_000) return automationsCache.count;
    const pid = await projectId();
    if (!pid) return undefined;
    const bbBin =
      process.env.BB_CLI ||
      (process.env.BB_APP_NPM_PREFIX
        ? join(process.env.BB_APP_NPM_PREFIX, "lib/node_modules/bb-app/host-daemon/dist/bb")
        : "bb");
    const serverUrl =
      process.env.BB_SERVER_URL ||
      (process.env.BB_SERVER_PORT
        ? `http://${process.env.BB_SERVER_BIND_HOST || "127.0.0.1"}:${process.env.BB_SERVER_PORT}`
        : undefined);
    const res = await run(bbBin, ["automation", "list", "--project", pid, "--json"], {
      timeoutMs: 4000,
      ...(serverUrl ? { env: { BB_SERVER_URL: serverUrl } } : {}),
    });
    if (res.code !== 0) return automationsCache?.count;
    try {
      const items = JSON.parse(res.stdout) as { enabled?: boolean }[];
      if (!Array.isArray(items)) return automationsCache?.count;
      const count = items.filter((a) => Boolean(a && a.enabled)).length;
      automationsCache = { at: Date.now(), count };
      return count;
    } catch {
      return automationsCache?.count;
    }
  }

  // Health checks of the profiles standard and light jobs are drawn from (src/harness-health.ts),
  // run only when a profile's setup fingerprint has no check yet.
  let setupVersions: SetupVersions | null = null;
  let setupVersionsAt = 0;
  const refreshSetupVersions = async () => {
    setupVersions = await readSetupVersions(process.env, setupVersions);
    setupVersionsAt = Date.now();
  };
  const healthProbeSet = () => [...new Set([team.levelHarness("light"), ...team.standardPool()].filter((n): n is string => Boolean(n && team.harness(n))))];
  const health = new HarnessHealth(
    {
      // The setup fingerprint: the profile, how it launches, its provider CLI's version and BB's.
      config: (name) => {
        const r = db.prepare(`SELECT provider_id, model, reasoning_level, created_at FROM harnesses WHERE name = ?`).get(name) as
          { provider_id: string; model: string | null; reasoning_level: string | null; created_at: number } | undefined;
        if (!r) return null;
        let session: unknown = null;
        try {
          session = team.resolveHarness([name], new Set<string>(), false).harness.sessionOptions ?? null;
        } catch {
          session = null;
        }
        return JSON.stringify([r.provider_id, r.model, r.reasoning_level, r.created_at, session, setupVersions?.providers[r.provider_id] ?? null, setupVersions?.bb ?? null]);
      },
      str: (k) => team.str(k),
      setStr: (k, v) => team.setStr(k, v),
      probeSet: healthProbeSet,
      spawnProbe: async (name, prompt) => {
        const pid = await projectId();
        if (!pid) throw new Error("No bb project found for agent threads.");
        const { harness } = team.resolveHarness([name], (await providers()).ids, false);
        // The same provider path as a job: project checkout, provider, model, reasoning and session options.
        const thread = await bb.sdk.threads.spawn({
          projectId: pid,
          environment: { type: "project-default" },
          title: `health check · ${name}`,
          visibility: "hidden",
          ...(harness.providerId ? { providerId: harness.providerId } : {}),
          ...(harness.model ? { model: harness.model } : {}),
          ...(harness.reasoningLevel ? { reasoningLevel: harness.reasoningLevel } : {}),
          ...(harness.sessionOptions ? { sessionOptions: harness.sessionOptions } : {}),
          permissionMode: TEAM_PERMISSION_MODE,
          pluginMetadata: { role: "probe", harness: name },
          prompt,
        });
        return thread.id;
      },
      readProbe: async (threadId) => {
        const t = await bb.sdk.threads.get({ threadId }).catch(() => null);
        if (!t) return null;
        const o = t.status === "idle" ? await bb.sdk.threads.output({ threadId }).catch(() => null) : null;
        return { status: t.status, output: o?.output ?? null };
      },
      removeProbe: async (threadId) => {
        await bb.sdk.threads.stop({ threadId }).catch(() => undefined);
        await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: true });
      },
      notify: (text) => {
        team.feedLog("system", "harness", text);
        team.inboxPush(null, text, "chief");
      },
      changed: () => changed(),
      warn: (text) => bb.log.warn(text),
    },
    timingsFromEnv(process.env),
    process.env.BB_TEAM_HEALTH_PROBES !== "off",
  );

  const inflight = new Map<string, Promise<unknown>>();
  /** Share concurrent requests for the same operation. */
  function singleFlight<T = string>(key: string, make: () => Promise<T>): Promise<T> {
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const p = make().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  // BB can report an installed CLI as available even when signed out. Share
  // first-run checks across the dispatcher, the Chief and incoming jobs.
  const starters = () => STARTERS.filter(({ name, providerId }) => team.harness(name)?.providerId === providerId);
  const skipped = (name: string) => team.str(`starterSkipped:${name}`);
  const skippedProviders = () => starters().flatMap(({ name, providerId }) => {
    const reason = skipped(name);
    return reason ? [{ providerId, reason, retry: `bb bbot --as-user harness check ${name}` }] : [];
  });
  function recordStarter(name: string, reason: string | null) {
    // Provider errors can contain request details. Keep the listing actionable and short.
    const summary = !reason ? null
      : /401|403|not logged in|authenticat|sign.in|credential|api.key/i.test(reason) ? "check sign-in or account access"
      : /timeout|timed out|no finished turn/i.test(reason) ? "test turn timed out"
      : /temporar|rate.limit|overload|429/i.test(reason) ? "temporarily unavailable"
      : /unavailable in BB/.test(reason) ? "unavailable in BB"
      : /could not start/i.test(reason) ? "test turn could not start"
      : "test turn failed";
    team.setStr(`starterSkipped:${name}`, summary);
  }
  function applyStarters(checked: string[]) {
    const usable = starters().filter(({ name }) => !skipped(name)).map(({ name }) => name);
    team.seedLevels(usable);
    // The successful check already covered the new pool entry.
    health.syncPool(healthProbeSet(), checked);
    changed();
  }

  let checkedAtStartup = false;
  let retryDefaultsAt = 0;
  async function ensureDefaults() {
    if (checkedAtStartup) return;
    await singleFlight("defaults", async () => {
      const first = !team.flag("levelsSeeded");
      const chosen = team.roleHarness("default");
      if (first && chosen) {
        team.seedLevels([chosen]);
        checkedAtStartup = true;
        return;
      }
      // Existing installations without skipped starters keep all their settings.
      const pending = starters().filter(({ name }) => first || skipped(name));
      if (!pending.length) {
        if (first && team.harnesses(null).length > 0) team.setFlag("levelsSeeded", true);
        checkedAtStartup = true;
        return;
      }
      if (Date.now() < retryDefaultsAt) throw new Error("No provider passed the startup check. Check your sign-in and retry in a minute.");
      if (health.enabled && !(await projectId())) throw new Error("Add a BB project before starting agents.");
      const { ids } = await providers();
      if (health.enabled && !setupVersionsAt) await refreshSetupVersions();
      await Promise.all(pending.map(async ({ name, providerId }) => {
        if (!ids.has(providerId) && (health.enabled || ids.size)) {
          return recordStarter(name, "unavailable in BB");
        }
        const result = health.enabled ? await health.probe(name, "setup") : null;
        recordStarter(name, result && !result.ok ? result.reason ?? "test turn failed" : null);
      }));
      const passed = pending.filter(({ name }) => !skipped(name)).map(({ name }) => name);
      if (passed.length) applyStarters(passed);
      else if (first) {
        // Don't start another batch for every desk.
        retryDefaultsAt = Date.now() + 60_000;
        throw new Error("No provider passed the startup check. Check your sign-in to Claude Code, Codex or OpenCode in BB.");
      }
      checkedAtStartup = true;
    });
  }
  if (!health.enabled) await ensureDefaults().catch((e) => bb.log.warn(String(e)));

  const gitlab = new Gitlab(workspaceRoot);
  // Late-bound: watcher notices need the board; the board stops watchers.
  let board: Board;
  const watches = new Watches(
    db,
    gitlab,
    workspaceRoot,
    async (w, message) => {
      const task = w.taskId ? board.get(w.taskId) : null;
      const goal = task?.kind === "goal" && task.goalId !== null ? team.goalById(task.goalId)
        : !task && w.threadId ? team.goalForThread(w.threadId) : null;
      if (task && (task.status === "done" || task.status === "cancelled") && goal?.status !== "met") return;
      const text = `[watch ${w.id}${w.taskId ? ` · ${w.taskId}` : ""}] ${message}`;
      if (task) board.log(task.id, "watcher", "watch", clip(message, 2000));
      const update = w.outcome === "success" ? "Finished" : w.outcome === "failure" ? "Failed"
        : w.outcome === "cancelled" ? "Cancelled" : w.overdue ? "Overdue" : w.lastError ? "Couldn’t check" : "Updated";
      notice(plainWait(w.label) ?? "Task check", update, w.taskId);
      if (goal?.status === "met") {
        team.inboxPush(w.taskId, text, goalRecipient(goal.id), true);
        return;
      }
      // Wake whoever works the task now; fall back to the thread that asked.
      const target = task?.threadId ?? w.threadId;
      if (!target) return;
      try {
        await board.send(target, text);
      } catch (e) {
        bb.log.warn(`watch ${w.id}: could not message ${target}: ${String(e)}`);
        if (task) {
          board.escalate(task, `watcher update could not reach its agent: ${clip(message, 600)}`);
          await board.recheckIdle(task.id);
        } else {
          const recipient = goal && team.goalTakesMessages(goal) ? goalRecipient(goal.id) : team.handleForDesk(target) ?? "chief";
          team.inboxPush(null, `Watcher ${w.id} (${w.label}): ${clip(message, 600)}`, recipient);
        }
      }
    },
    changed,
    (name, vars) => team.tpl(name, vars),
  );

  const eta = new Eta(db, {
    get: (id) => board.get(id),
    running: (assignee) => board.list({ status: ["running"] }).filter((t) => t.kind === "task" && t.assignee === assignee),
    maxParallel: (assignee) => team.get(assignee)?.maxParallel ?? 2,
    watches: (taskId) => watches.list({ includeFinished: false }).filter((w) => w.taskId === taskId),
    log: (taskId, actor, text) => board.log(taskId, actor, "eta", text),
  });

  board = new Board(
    bb,
    db,
    team,
    {
      projectId,
      availableProviders: async () => {
        await ensureDefaults();
        return (await providers()).ids;
      },
      chiefThreadId: () => chiefThreadId,
      isPersistentThread: (id) => id === chiefThreadId || id === team.str(RELAY_KEY) || team.goalForThread(id) !== null || team.handleForDesk(id) !== null,
      relayThreadId: () => ensureRelay(),
      teamMessageLabel,
      harnessGate: (chain) => health.gate(chain),
      workspaceRoot,
    },
    {
      changed,
      notice,
      stopWatches: (taskId, note) => {
        watches.stopForTask(taskId, note);
      },
      activity: (taskId, actor, kind, text) => {
        criticFeed(taskId, actor, kind, text);
        if (kind === "status") void watches.checkTargetTask(taskId);
        // Each initial start gets a computed expected finish, recorded so the weekly review can check it.
        if (kind === "status" && /^(Backlog|Ready) → Running\b/.test(text)) {
          const t = board.get(taskId);
          if (t?.kind === "task") eta.record(t, eta.estimate(t), "system");
        }
      },
      requestSignoff: (t, summary) => {
        team.inboxPush(
          t.id,
          `SIGN-OFF NEEDED: goal ${t.id} "${clip(t.title, 120)}" reports complete: ${clipMiddle(summary, 600)}
  ${team.tpl("Sign-off needed", { goal: t.id })}`,
          CRITIC,
          true,
        );
      },
    },
  );

  // ------------------------------------------------------------ @critic's feed

  const criticOn = () => !!team.get(CRITIC)?.enabled;
  const actorName = (actor: string) => {
    const role = actor.split(":")[0] ?? actor;
    return role === "chief" ? "the Chief" : role === "coordinator" ? "a goal lead" : role === "worker" ? "a job" : role === "reviewer" ? "a critic review" : role;
  };

  /** Task events @critic needs: goals/blocks/stalls immediate (max 1/2 min); tasks/done/verdicts/cancelled batched (~10 min). */
  function criticFeed(taskId: string, actor: string, kind: string, text: string) {
    if (!criticOn() || actor.startsWith(`@${CRITIC}:`)) return;
    const t = board.get(taskId);
    if (!t) return;
    const who = t.assignee ? ` @${t.assignee}` : "";
    let line: string | null = null;
    let urgent = false;
    if (kind === "created") {
      urgent = t.kind === "goal";
      line = `NEW ${t.kind === "goal" ? "GOAL" : "TASK"} ${t.id}${who} "${clip(t.title, 120)}" from ${actorName(actor)}${t.parentId ? ` under ${t.parentId}` : ""}. Brief: ${clipMiddle(t.brief, 600) || "(title only)"}`;
    } else if (kind === "done") {
      line = `${t.id}${who} reports done: ${clipMiddle(text, 600)}`;
    } else if (kind === "review") {
      line = `${t.id}${who} review verdict (${actorName(actor)}): ${clipMiddle(text, 600)}`;
    } else if (kind === "status" && !t.awaitingFollowUp && /Blocked|Cancelled|did not converge|stopped without/.test(text)) {
      urgent = /Blocked|did not converge|stopped without/.test(text);
      line = `${t.id}${who}: ${clip(text, 200)}${t.attention ? ` (${clipMiddle(t.attention, 380)})` : ""}`;
    }
    if (line) team.inboxPush(t.id, line, CRITIC, urgent);
  }

  // Messages the plugin and other agents put into the chief's thread; not the user's words.
  const NOT_USER = /^\s*(\[(chief inbox|from |watch|approval|team update|routine|board|agent team|bbot|concern|critic|bb message)|You are starting as the user's Chief|Update from (the Chief's|your) office|Team update for (this goal|the Chief)|Draft review from @critic|Introduce yourself in one sentence)/;

  /** Share incoming requests for goal tracking. Never forward sent answers. */
  async function feedFrontTurn(threadId: string) {
    const front = frontThread(threadId);
    if (!front || !criticOn()) return;
    const name = front.goalId === null ? "Chief" : `O-${front.goalId} lead`;
    const key = front.goalId === null ? "criticSeenPromptAt" : `criticSeenPromptAt:${threadId}`;
    let prompts: { createdAt: number; input: { type: string; text?: string }[] }[] = [];
    try {
      prompts = (await bb.sdk.threads.promptHistory({ threadId, limit: "50" })) as typeof prompts;
    } catch (e) {
      bb.log.warn(`chief prompt history: ${String(e)}`);
    }
    const seenRaw = team.str(key);
    const seen = Number(seenRaw ?? "0");
    prompts = prompts.slice(); // newest first from bb; sorted below
    const fresh = prompts.filter((p) => p.createdAt > seen).sort((a, b) => a.createdAt - b.createdAt);
    if (fresh.length) team.setStr(key, String(Math.max(...fresh.map((p) => p.createdAt))));
    let userTurns = fresh
      .map((p) => ({ at: p.createdAt, text: p.input.map((i) => (i.type === "text" ? (i.text ?? "") : "")).join("\n").trim() }))
      .filter((p) => p.text && !NOT_USER.test(p.text));
    // First run: give the critic the user's recent requests, not the whole history.
    if (seenRaw === null) userTurns = userTurns.slice(-5);
    for (const u of userTurns) team.inboxPush(null, `USER → ${name} (${pt(u.at)}): ${clipMiddle(u.text, 600)}`, CRITIC, true);
    if (userTurns.length && front.goalId !== null) {
      const g = team.goalById(front.goalId);
      if (g.status === "met") {
        const lastUser = userTurns[userTurns.length - 1]!;
        // This idle event comes after the reply. Count that first answer, too.
        board.reopenGoal(g.id, clip(lastUser.text, 500), "user", lastUser.at);
        team.feedLog("user", "goal", `O-${g.id} reopened automatically by user message`, g.planTaskId, CRITIC);
        changed();
      }
    }
  }

  /** Every 60 minutes: wake @critic only when something is overdue, stalled, or awaiting sign-off. */
  function criticSweep() {
    if (!criticOn()) return;
    const now = Date.now();
    const live = board.list({ status: ["running", "needs_you", "review", "ready"] });
    const awaitingSignoff = live.filter((t) => t.status === "review" && t.attention === CRITIC_SIGNOFF).length;
    const stalled = live.filter((t) => t.status === "needs_you" && !t.awaitingFollowUp).length;
    const silentStalls = (db.prepare(`SELECT COUNT(*) n FROM tasks WHERE status = 'running' AND silent_stops > 0`).get() as { n: number }).n;
    const overdueWatches = watches.list({ includeFinished: false }).filter((w) => w.phase === "watching" && w.etaAt !== null && w.etaAt <= now).length;
    if (!awaitingSignoff && !stalled && !silentStalls && !overdueWatches) return;
    team.setStr("criticSweptAt", String(now));
    const open = team.concerns();
    team.inboxPush(
      null,
      `PERIODIC CHECK: ${overdueWatches} overdue watch${overdueWatches === 1 ? "" : "es"}, ${stalled + silentStalls} stalled, ${awaitingSignoff} awaiting sign-off; ${open.length} open concern${open.length === 1 ? "" : "s"}. ${team.tpl("Periodic check")}`,
      CRITIC,
    );
  }

  // ------------------------------------------------------------ persistent threads

  /** Live state of a persistent thread: "missing" only when bb says it is gone. */
  async function persistentState(threadId: string | null): Promise<{ status: string; title: string | null; visibility?: string; sectionId?: string | null } | "missing"> {
    if (!threadId) return "missing";
    try {
      const t = await bb.sdk.threads.get({ threadId });
      if (t.archivedAt !== null || t.deletedAt !== null) return "missing";
      return { status: t.status, title: t.title, visibility: t.visibility, sectionId: t.sectionId ?? null };
    } catch (e) {
      if ((e as { status?: number }).status === 404) return "missing";
      throw e;
    }
  }

  async function teamSection(): Promise<string | null> {
    const saved = team.str(SECTION_KEY) ?? (await bb.storage.kv.get<string>(SECTION_KEY));
    try {
      const sections = await bb.sdk.threadSections.list();
      if (saved && sections.some((s) => s.id === saved)) return saved;
      const found = sections.find((s) => s.name === BRAND_NAME)
        ?? sections.find((s) => s.name === "bbot" || s.name === "BBot")
        ?? sections.find((s) => s.name === "Agent team");
      const id = found?.id ?? (await bb.sdk.threadSections.create({ name: BRAND_NAME })).id;
      team.setStr(SECTION_KEY, id);
      return id;
    } catch (e) {
      bb.log.warn(`team section: ${String(e)}`);
      return null;
    }
  }

  async function handoffNote(previous: string | null, who: string): Promise<string> {
    if (!previous) return "";
    let last = "";
    try {
      const o = await bb.sdk.threads.output({ threadId: previous });
      last = typeof o === "string" ? o : JSON.stringify(o);
    } catch {
      // The previous thread may be gone; the id still helps.
    }
    return `\n\nYou are taking over from ${who}'s previous thread ${previous} (moved to a different agent harness). Read it if you need more context: \`bb thread output ${previous}\`.${last ? `\nIts last reply:\n${clip(last, 2500)}` : ""}`;
  }

  async function spawnPersistent(opts: {
    title: string;
    chain: (string | null | undefined)[];
    metadata: Record<string, string>;
    prompt: string;
    pinned: boolean;
    hidden?: boolean;
    strictLevel?: boolean;
  }): Promise<{ threadId: string; harnessNote: string }> {
    const pid = await projectId();
    if (!pid) throw new Error("No bb project found for agent threads. Add a Workspace project in bb.");
    const { harness, note } = team.resolveHarness(opts.chain, (await providers()).ids, !opts.strictLevel);
    const section = opts.pinned || opts.hidden ? null : await teamSection();
    const thread = await bb.sdk.threads.spawn({
      projectId: pid,
      environment: { type: "project-default" },
      title: opts.title,
      pinned: opts.pinned,
      ...(section ? { sectionId: section } : {}),
      ...(harness.providerId ? { providerId: harness.providerId } : {}),
      ...(harness.model ? { model: harness.model } : {}),
      ...(harness.reasoningLevel ? { reasoningLevel: harness.reasoningLevel } : {}),
      ...(harness.sessionOptions ? { sessionOptions: harness.sessionOptions } : {}),
      permissionMode: TEAM_PERMISSION_MODE,
      ...(opts.hidden ? { visibility: "hidden" as const } : {}),
      pluginMetadata: opts.metadata,
      prompt: opts.prompt,
    });
    return { threadId: thread.id, harnessNote: `${harness.name ?? "bb default"}${note ? ` (${note})` : ""}` };
  }

  /**
   * The hidden "bbot" thread. It never works; it only stands as the sender
   * of the board's notices, which bb then shows as "Message from bbot"
   * instead of as the user's own messages. Runs on the easy level when woken.
   */
  let relayNamed = false;
  function ensureRelay(): Promise<string> {
    return singleFlight("relay", async () => {
      const id = team.str(RELAY_KEY);
      if ((await persistentState(id)) !== "missing") {
        if (!relayNamed) {
          relayNamed = true;
          await bb.sdk.threads.update({ threadId: id as string, title: "bbot" }).catch(() => undefined);
        }
        return id as string;
      }
      await ensureDefaults();
      const { threadId } = await spawnPersistent({
        title: "bbot",
        chain: [team.levelHarness("light"), ...team.standardPool(), team.roleHarness("user-facing")],
        metadata: { role: "relay" },
        pinned: false,
        hidden: true,
        prompt: team.tpl("Board relay started"),
      });
      team.setStr(RELAY_KEY, threadId);
      return threadId;
    });
  }

  async function retire(threadId: string | null) {
    if (!threadId) return;
    await bb.sdk.threads.archive({ threadId }).catch(() => undefined);
  }

  async function queuedCount(threadId: string): Promise<number> {
    try {
      const t = await bb.sdk.threads.get({ threadId });
      return (t as { queuedMessageCount?: number }).queuedMessageCount ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * The Chief thread: created (pinned) on first use; after a harness
   * change ("chiefStale") it moves to a new thread once it is idle with nothing queued.
   */
  function ensureChief(): Promise<string> {
    return singleFlight("chief", async () => {
      const state = await persistentState(chiefThreadId);
      const stale = team.flag("chiefStale");
      if (state !== "missing" && !stale) return chiefThreadId as string;
      if (state !== "missing" && (state.status === "active" || state.status === "starting" || (await queuedCount(chiefThreadId as string)) > 0))
        return chiefThreadId as string;
      const previous = state === "missing" ? null : chiefThreadId;
      await ensureDefaults();
      const { threadId, harnessNote } = await spawnPersistent({
        title: "chief",
        chain: [team.roleHarness("chief"), team.roleHarness("user-facing")],
        metadata: { role: "chief" },
        pinned: true,
        prompt:
          team.tpl("Chief started") +
          (await handoffNote(previous, "the Chief")),
      });
      chiefThreadId = threadId;
      team.setStr(CHIEF_KEY, threadId);
      team.setFlag("chiefStale", false);
      if (previous) team.remapThread(previous, threadId);
      await retire(previous);
      team.feedLog("system", "chief", `Chief ${previous ? "moved to a new thread" : "started"} on ${harnessNote}`);
      changed();
      void flushMailbox("chief", true);
      return threadId;
    });
  }

  /** A specialist's desk thread, opened on first need and moved when its harness changes. */
  function ensureDesk(handle: string, rotate = false): Promise<string> {
    const h = normalizeHandle(handle);
    return singleFlight(`desk:${h}`, async () => {
      const spec = team.require(h);
      if (!spec.enabled) throw new Error(`@${h} is disabled.`);
      if (h === "reviewer") throw new Error("@reviewer has no desk: the board starts a fresh reviewer for each finished job.");
      const state = await persistentState(spec.deskThreadId);
      const stale = rotate || team.deskStale(h);
      if (state !== "missing" && !stale) return spec.deskThreadId as string;
      // Never swap a desk out from under a running turn or queued messages; it moves when idle.
      if (state !== "missing" && !rotate && (state.status === "active" || state.status === "starting" || (await queuedCount(spec.deskThreadId as string)) > 0))
        return spec.deskThreadId as string;
      const previous = state === "missing" ? null : spec.deskThreadId;
      await ensureDefaults();
      const { threadId, harnessNote } = await spawnPersistent({
        title: `@${h}`,
        chain: [spec.harness, team.roleHarness("desks"), team.roleHarness("user-facing")],
        metadata: { role: "agent", handle: h },
        pinned: false,
        prompt:
          (h === CRITIC
            ? team.tpl("Critic desk opened", { chief: chiefThreadId ?? "<chief thread>" })
            : team.tpl("Desk opened", { handle: h })) +
          (await handoffNote(previous, `@${h}`)),
      });
      team.setDesk(h, threadId);
      if (previous) {
        team.remapThread(previous, threadId);
        await board.reparentJobs(h, threadId);
        if (h === CRITIC) await board.reparentReviews(threadId);
      }
      await retire(previous);
      team.feedLog("system", "desk", `@${h}'s desk ${previous ? "moved to a new thread" : "opened"} on ${harnessNote}`, null, h);
      changed();
      return threadId;
    });
  }

  function goalRecipient(goalId: number) {
    return `goal:${goalId}`;
  }

  function ensureGoalLead(goalId: number, brief = false): Promise<string> {
    return singleFlight(`lead:${goalId}`, async () => {
      const plan = board.ensureGoalPlan(goalId);
      const live = await persistentState(plan.threadId);
      if (plan.threadId && live !== "missing" &&
          (plan.status === "running" || (!brief && (plan.status !== "ready" || team.flag(`goalStartLegacy:${goalId}`))))) return plan.threadId;
      const started = await board.plan(plan.id, "system", brief);
      if (!started.threadId) throw new Error(`Could not open the lead for O-${goalId}.`);
      return started.threadId;
    });
  }

  async function moveStaleLeads(goals = team.goals(true)) {
    const rank = (s: Goal["status"]) => (s === "open" ? 0 : s === "met" ? 1 : 2);
    const ordered = [...goals].sort((a, b) => rank(a.status) - rank(b.status) || b.id - a.id);
    const seen = new Set<string>();
    for (const goal of ordered) {
      const id = goal.leadThreadId;
      if (!id || seen.has(id) || !team.flag(`leadStale:${id}`)) continue;
      seen.add(id);
      await singleFlight(`lead-thread:${id}`, () => board.moveLead(id, () => handoffNote(id, goal.leadTitle)))
        .catch((e) => bb.log.warn(`move lead O-${goal.id}: ${String(e)}`));
    }
  }

  type JobMoveSummary = {
    moved: string[];
    pending: string[];
    crossProvider: { id: string; current: string; target: string; fromProvider: string; toProvider: string }[];
  };

  async function moveJobThread(taskId: string) {
    const task = board.get(taskId);
    if (!task?.threadId || task.kind !== "task") return { outcome: "none" as const };
    return singleFlight(`job-thread:${task.threadId}`, () => board.moveJob(task.id));
  }

  async function moveStaleJobs(filter?: (t: Task) => boolean): Promise<JobMoveSummary> {
    const summary: JobMoveSummary = { moved: [], pending: [], crossProvider: [] };
    const liveTasks = board
      .list({ status: ["running", "needs_you", "review", "ready", "backlog"] })
      .filter((t) => t.kind === "task" && t.threadId !== null && (!filter || filter(t)));
    for (const t of liveTasks) {
      try {
        const res = await moveJobThread(t.id);
        if (res.outcome === "moved") summary.moved.push(`${t.id} → ${res.target}`);
        else if (res.outcome === "pending") summary.pending.push(`${t.id} → ${res.target}`);
        else if (res.outcome === "cross_provider") {
          summary.crossProvider.push({
            id: t.id,
            current: res.current ?? res.currentProvider,
            target: res.target,
            fromProvider: res.currentProvider,
            toProvider: res.profile.providerId,
          });
        }
      } catch (e) {
        bb.log.warn(`move job ${t.id}: ${String(e)}`);
      }
    }
    return summary;
  }

  function formatJobMoves(summary: JobMoveSummary): string {
    const parts: string[] = [];
    if (summary.moved.length) parts.push(`Moved in place: ${summary.moved.join(", ")}.`);
    if (summary.pending.length) parts.push(`Queued in-place move when idle: ${summary.pending.join(", ")}.`);
    if (summary.crossProvider.length) {
      parts.push(
        `Recorded only (different provider, not moved in place): ${summary.crossProvider.map((x) => `${x.id} stays on ${x.current} (${x.fromProvider} → ${x.toProvider})`).join("; ")}.`,
      );
    }
    return parts.join(" ");
  }

  /** One time: migrate legacy default lead thread titles to hyphenated lead names without touching user-edited titles. */
  async function migrateLeadNames() {
    if (team.flag("leadNamesMigrated")) return;
    const legacyDefaults: [string, string][] = /* @site legacyLeadDefaults */ [];
    for (const goal of team.goals()) {
      if (!goal.leadThreadId) continue;
      const live = await persistentState(goal.leadThreadId);
      if (live === "missing" || live.title === goal.leadTitle) continue;
      const previousDefault = (live.title === goal.text && live.title !== goal.title) ||
        legacyDefaults.some(([lead, old]) => goal.leadTitle === lead && live.title === old);
      if (previousDefault) await bb.sdk.threads.update({ threadId: goal.leadThreadId, title: goal.leadTitle });
    }
    team.setFlag("leadNamesMigrated", true);
  }

  function explicitLeadTitle(text?: string) {
    if (text === undefined) return undefined;
    const idErr = internalIdError(text, "--lead-title", board.readableLookup(), { slugStyle: true });
    if (idErr) throw new PluginCliError(idErr, { code: "invalid_value" });
    if (!GOAL_SLUG.test(text))
      throw new PluginCliError(/* @site exampleSlug */ "Use a slug of two or three lowercase words joined with hyphens for the lead name; dots may sit inside a word (e.g. search-v2.1).", { code: "invalid_value" });
    return text;
  }

  async function openGoalThreads() {
    await moveStaleLeads();
    await moveStaleJobs();
    for (const goal of team.goals()) {
      await ensureGoalLead(goal.id).catch((e) => bb.log.warn(`lead O-${goal.id}: ${String(e)}`));
    }
  }

  /** Where the agent moved its thread (`update_environment_directory`) in the turn that just ended, if it did. */
  async function movedThisTurn(threadId: string): Promise<string | null> {
    let events: Awaited<ReturnType<typeof bb.sdk.threads.events.list>>;
    try {
      events = await bb.sdk.threads.events.list({ threadId, types: ["turn/started", "system/operation"], order: "desc", limit: "50" });
    } catch (e) {
      bb.log.warn(`directory move check ${threadId}: ${String(e)}`);
      return null;
    }
    for (const e of events) {
      if (e.type === "turn/started") return null;
      if (e.type !== "system/operation") continue;
      const op = e.data as { operation?: string; status?: string; metadata?: { nextPath?: unknown } | null };
      if (op.operation === "environment_directory_update" && op.status === "completed")
        return typeof op.metadata?.nextPath === "string" ? op.metadata.nextPath : "the new directory";
    }
    return null;
  }

  function frontThread(threadId: string) {
    if (threadId === chiefThreadId) return { goalId: null as number | null };
    const goal = team.goalForThread(threadId);
    return goal?.leadThreadId === threadId && team.goalTakesMessages(goal)
      ? { goalId: goal.id as number | null }
      : null;
  }

  /**
   * Route each goal's messages to its lead.
   * A met goal's lead still takes messages while its thread is live; a dropped goal's traffic goes to the Chief.
   */
  async function goalHasLiveLead(goal: Goal | null): Promise<boolean> {
    if (!goal || !team.goalTakesMessages(goal)) return false;
    return goal.status === "open" || (await persistentState(goal.leadThreadId)) !== "missing";
  }

  async function goalTeamThread(goalId: number): Promise<string> {
    const goal = team.goalById(goalId);
    if (goal.status === "open") return ensureGoalLead(goalId);
    if (goal.leadThreadId && await goalHasLiveLead(goal)) return goal.leadThreadId;
    return ensureChief();
  }

  /**
   * A front thread that takes its own team traffic, wrapped as hidden team messages:
   * the Chief and each goal lead that takes messages (open or met). The
   * "Team messages" setting only decides whether those turns are shown; routing never
   * depends on it.
   */
  function leadTakesTraffic(threadId: string): boolean {
    return frontThread(threadId) !== null;
  }

  function quietLeadThreadIds(): string[] {
    return [...new Set([
      ...(chiefThreadId ? [chiefThreadId] : []),
      ...team.goals(true)
        .filter((g) => team.goalTakesMessages(g) && g.leadThreadId)
        .map((g) => g.leadThreadId as string),
    ])];
  }


  const GOAL_LABEL = "Team update for this goal";
  const CHIEF_LABEL = "Team update for the Chief";
  const labelFrom = (name: string, fallback: string) => {
    const label = team.tpl(name);
    return label.startsWith("[") || !label.trim() ? fallback : label.trim();
  };

  /**
   * Team messages to the Chief or a lead are hidden from the user: one visible line,
   * the full text agent-only. Null for every other thread.
   */
  function teamMessageLabel(threadId: string): string | null {
    const front = frontThread(threadId);
    if (!front) return null;
    return front.goalId === null ? labelFrom("Chief team message label", CHIEF_LABEL) : labelFrom("Team message label", GOAL_LABEL);
  }

  /** Every label that starts a hidden team turn (current and built-in names). */
  function quietLabels(): string[] {
    return [...new Set([labelFrom("Team message label", GOAL_LABEL), labelFrom("Chief team message label", CHIEF_LABEL), GOAL_LABEL, CHIEF_LABEL])];
  }

  // Read newest first, retaining the earlier context of turns split across pages.
  async function* leadTimeline(threadId: string, maxPages = Infinity, budget?: {
    signal: AbortSignal; expired: Promise<null>; requireFirst: boolean;
  }) {
    const seenCursors = new Set<string>();
    const seenIds = new Set<string>();
    const rows: QuietTimelineRow[] = [];
    let olderCursor: { anchorId: string; anchorSeq: number } | null = null;
    for (let i = 0; i < maxPages; i++) {
      const limited = budget && !(budget.requireFirst && i === 0);
      const req: Parameters<typeof bb.sdk.threads.timeline>[0] = {
        threadId,
        ...(limited ? { signal: budget.signal } : {}),
        ...(olderCursor ? { beforeAnchorId: olderCursor.anchorId, beforeAnchorSeq: String(olderCursor.anchorSeq) } : {}),
      };
      const read = bb.sdk.threads.timeline(req);
      const res = limited ? await Promise.race([read, budget.expired]) : await read;
      if (!res || !("rows" in res) || !Array.isArray(res.rows)) throw new Error("Lead timeline unavailable");
      const page = res.rows as unknown as QuietTimelineRow[];
      rows.unshift(...page.filter((r) => {
        if (seenIds.has(r.id)) return false;
        seenIds.add(r.id);
        return true;
      }));
      const next = res.timelinePage?.olderCursor ?? null;
      const key = next ? `${next.anchorId}:${next.anchorSeq}` : "";
      const hasOlderPages = !!next && !seenCursors.has(key);
      yield { rows, hasOlderPages };
      if (!hasOlderPages) return;
      seenCursors.add(key);
      olderCursor = next;
    }
  }

  const preTurnAttention = new Map<string, number>();
  const MAX_UNREAD_CHECK_PAGES = 10;

  function teamDeskThreadIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of team.list()) {
      if (s.deskThreadId) ids.add(s.deskThreadId);
    }
    return ids;
  }

  async function existingTeamSectionId(): Promise<string | null> {
    const saved = team.str(SECTION_KEY) ?? (await bb.storage.kv.get<string>(SECTION_KEY));
    if (saved) return saved;
    try {
      const sections = await bb.sdk.threadSections.list();
      const found = sections.find((s) => s.name === BRAND_NAME)
        ?? sections.find((s) => s.name === "bbot" || s.name === "BBot")
        ?? sections.find((s) => s.name === "Agent team");
      if (found) team.setStr(SECTION_KEY, found.id);
      return found?.id ?? null;
    } catch {
      return null;
    }
  }

  async function isTeamSectionThread(
    thread: { id: string; sectionId?: string | null; parentThreadId?: string | null },
    knownThreads?: ReadonlyMap<string, { id: string; sectionId?: string | null; parentThreadId?: string | null }>,
  ): Promise<boolean> {
    const hit = board.forThread(thread.id);
    const deskThreadIds = teamDeskThreadIds();
    const teamSectionId = team.str(SECTION_KEY) ?? ((thread.sectionId != null || thread.parentThreadId != null) ? await existingTeamSectionId() : null);
    const base = {
      threadId: thread.id,
      sectionId: thread.sectionId ?? null,
      parentThreadId: thread.parentThreadId ?? null,
      chiefThreadId,
      relayThreadId: team.str(RELAY_KEY),
      teamSectionId,
      deskThreadIds,
      isGoalLead: team.goalForThread(thread.id) !== null,
      taskRole: hit?.role ?? null,
    };
    if (isAgentTeamSectionThread(base)) return true;
    if (base.threadId === base.chiefThreadId || base.threadId === base.relayThreadId || base.isGoalLead || base.taskRole === "coordinator") {
      return false;
    }
    if (!base.parentThreadId) return false;
    const ancestorThreadIds: string[] = [];
    const ancestorSectionIds: (string | null)[] = [];
    const seen = new Set<string>([thread.id]);
    let curId: string | null = base.parentThreadId;
    for (let depth = 0; curId && depth < 16 && !seen.has(curId); depth++) {
      seen.add(curId);
      ancestorThreadIds.push(curId);
      if (deskThreadIds.has(curId)) break;
      let parent: { id: string; sectionId?: string | null; parentThreadId?: string | null } | undefined = knownThreads?.get(curId);
      if (!parent) {
        try {
          parent = await bb.sdk.threads.get({ threadId: curId });
        } catch {
          break;
        }
      }
      const sec = parent.sectionId ?? null;
      ancestorSectionIds.push(sec);
      if (teamSectionId !== null && sec === teamSectionId) break;
      curId = parent.parentThreadId ?? null;
    }
    return isAgentTeamSectionThread({ ...base, ancestorThreadIds, ancestorSectionIds });
  }

  async function clearQuietTurnUnread(
    thread: {
      id: string;
      lastReadAt: number | null;
      latestAttentionAt: number;
      sectionId?: string | null;
      parentThreadId?: string | null;
      archivedAt?: number | null;
      deletedAt?: number | null;
    },
    knownThreads?: ReadonlyMap<string, { id: string; sectionId?: string | null; parentThreadId?: string | null }>,
  ): Promise<void> {
    const prevAttn = preTurnAttention.get(thread.id);
    preTurnAttention.delete(thread.id);
    if (await isTeamSectionThread(thread, knownThreads)) {
      if (thread.archivedAt != null || thread.deletedAt != null || !isThreadUnread(thread)) return;
      await bb.sdk.threads.markRead({ threadId: thread.id });
      return;
    }
    if (!hideTeamTurns() || !leadTakesTraffic(thread.id)) return;
    if (thread.lastReadAt === null || thread.lastReadAt >= thread.latestAttentionAt) return;
    const preTurnWasRead = prevAttn !== undefined && thread.lastReadAt >= prevAttn;
    const labels = quietLabels();
    const { userRowIds, turnIds } = team.leadBriefKeys(thread.id);
    let decision: QuietTurnReadDecision = "keep-unread";
    for await (const { rows, hasOlderPages } of leadTimeline(thread.id, MAX_UNREAD_CHECK_PAGES)) {
      decision = quietTurnReadDecision({
        rows,
        briefedUserRowIds: userRowIds,
        briefedTurnIds: turnIds,
        labels,
        lastReadAt: thread.lastReadAt,
        hasOlderPages,
      });
      if (decision !== "need-older" || !hasOlderPages) break;
    }
    if (decision === "keep-unread" || (decision === "need-older" && !preTurnWasRead)) return;
    const fresh = await bb.sdk.threads.get({ threadId: thread.id });
    if (fresh.latestAttentionAt !== thread.latestAttentionAt) return;
    if (fresh.lastReadAt === null || fresh.lastReadAt >= fresh.latestAttentionAt) return;
    if (!hideTeamTurns() || !leadTakesTraffic(thread.id)) return;
    await bb.sdk.threads.markRead({ threadId: thread.id });
  }

  async function clearTeamSectionUnread(): Promise<void> {
    const pid = await projectId();
    const secId = await existingTeamSectionId();
    type UnreadCandidate = {
      id: string;
      lastReadAt: number | null;
      latestAttentionAt: number;
      sectionId?: string | null;
      parentThreadId?: string | null;
      archivedAt?: number | null;
      deletedAt?: number | null;
    };
    const candidates = new Map<string, UnreadCandidate>();
    const addListed = async (args: Parameters<typeof bb.sdk.threads.list>[0]) => {
      if (typeof bb.sdk.threads.list !== "function") return;
      try {
        const list = await bb.sdk.threads.list(args);
        for (const t of list) candidates.set(t.id, t);
      } catch (e) {
        bb.log.warn(`list threads for team unread clear: ${String(e)}`);
      }
    };
    if (secId) await addListed({ sectionId: secId, archived: false, limit: 200 });
    await addListed({ ...(pid ? { projectId: pid } : {}), archived: false, limit: 200 });

    const knownIds = new Set<string>(teamDeskThreadIds());
    for (const t of board.list({ status: ["backlog", "ready", "running", "needs_you", "review"] })) {
      if (t.kind === "task" && t.threadId) knownIds.add(t.threadId);
      if (t.reviewerThreadId) knownIds.add(t.reviewerThreadId);
    }
    const reviewAfter = db
      .prepare(`SELECT reviewer_thread_id FROM tasks WHERE kind = 'task' AND status = 'done' AND reviewer_thread_id IS NOT NULL`)
      .all() as { reviewer_thread_id: string }[];
    for (const r of reviewAfter) knownIds.add(r.reviewer_thread_id);

    for (const id of knownIds) {
      if (candidates.has(id)) continue;
      try {
        const t = await bb.sdk.threads.get({ threadId: id });
        candidates.set(t.id, t);
      } catch {
        // Thread may be gone.
      }
    }

    for (const t of candidates.values()) {
      if (t.archivedAt != null || t.deletedAt != null || !isThreadUnread(t)) continue;
      if (!(await isTeamSectionThread(t, candidates))) continue;
      await clearQuietTurnUnread(t, candidates).catch((e) => bb.log.warn(`team section markRead ${t.id}: ${String(e)}`));
    }
  }

  function markBriefed(threadId: string, rows: QuietTimelineRow[]) {
    const anchor = currentLeadTurnAnchor(rows, quietLabels());
    if (!anchor.userRowId && !anchor.turnId) return false;
    team.markLeadBriefTurn(threadId, anchor.userRowId, anchor.turnId);
    changed();
    return true;
  }

  async function markCurrentLeadTurnBriefed(threadId: string): Promise<void> {
    if (!leadTakesTraffic(threadId)) return;
    const res = await bb.sdk.threads.timeline({ threadId }).catch(() => null);
    if (res && Array.isArray(res.rows)) markBriefed(threadId, res.rows);
  }

  function visibleReplies(threadId: string, rows: QuietTimelineRow[], keys: ReturnType<Team["leadBriefKeys"]>, labels: string[]) {
    // A page can begin mid-turn. Never expose a hidden reply without its prompt.
    const first = rows.findIndex((r) => r.kind === "conversation" && r.role === "user");
    const complete = first < 0 ? [] : rows.slice(first);
    return filterLeadTimelineRows(complete, keys.userRowIds, keys.turnIds, labels)
      .filter((r) => r.kind === "conversation" && r.role === "assistant" && r.text?.trim());
  }

  async function briefStatus(threadId: string, preview: boolean) {
    // Reuse the timeline read needed to mark this turn. Read the other leads
    // concurrently and bound extra work, including paging past hidden traffic.
    const labels = quietLabels();
    const signal = AbortSignal.timeout(350);
    const expired = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
    let incomplete = false;
    let marked = false;
    async function readReplies(id: string, cutoff?: Promise<number | null>) {
      const keys = team.leadBriefKeys(id); // before this command marks anything
      let replies: QuietTimelineRow[] = [];
      try {
        for await (const { rows, hasOlderPages } of leadTimeline(id, 5, { signal, expired, requireFirst: !cutoff })) {
          if (!cutoff && !preview && !marked) {
            marked = markBriefed(id, rows);
          }
          replies = visibleReplies(id, rows, keys, labels);
          if (!hasOlderPages || replies.length >= MAX_ITEMS) return replies;
          if (cutoff) {
            const firstPrompt = rows.find((r) => r.kind === "conversation" && r.role === "user");
            const since = await cutoff;
            if (since !== null && (firstPrompt?.createdAt ?? Infinity) <= since) return replies;
          } else if (replies.length) return replies;
          if (signal.aborted) break;
        }
      } catch (e) {
        bb.log.warn(`brief timeline ${id}: ${String(e)}`);
      }
      incomplete = true;
      return replies;
    }

    const cutoff = readReplies(threadId).then((replies) => replies.at(-1)?.createdAt ?? null);
    const leads = new Map<string, string>();
    for (const g of team.goals(true)) {
      const id = g.leadThreadId;
      if (id && id !== threadId && team.goalTakesMessages(g) && !leads.has(id)) leads.set(id, g.leadTitle);
    }
    const messages: BriefItem[] = [];
    await Promise.all([...leads].map(async ([id, name]) => {
      for (const r of await readReplies(id, cutoff)) {
        if (r.createdAt != null) messages.push({ at: r.createdAt, kind: "Lead", text: `${name} · ${r.text}` });
      }
    }));
    const since = await cutoff;
    return { marked, digest: briefDigest(db, team, since, messages, incomplete) };
  }

  // Backfill existing leads on startup and catch replies missed during a reload.
  // A prompt, a brief marker alone, and unbriefed team replies never count.
  const scannedThrough = new Map<string, string>();
  async function refreshProgress(threadId: string) {
    const goals = team.goalProgress().filter((g) => g.leadThreadId === threadId);
    if (!goals.length) return;
    const since = Math.min(...goals.map((g) => Math.max(g.lastUpdateAt ?? 0, g.since)));
    const keys = team.leadBriefKeys(threadId);
    const labels = quietLabels();
    const previous = scannedThrough.get(threadId);
    for await (const { rows, hasOlderPages } of leadTimeline(threadId)) {
      const reply = visibleReplies(threadId, rows, keys, labels).at(-1);
      if (reply?.createdAt != null) team.recordLeadUpdate(threadId, reply.createdAt);
      else if (hasOlderPages && !rows.some((r) => r.id === previous || (r.createdAt ?? Infinity) < since)) continue;
      if (rows.length) scannedThrough.set(threadId, rows[rows.length - 1].id);
      return;
    }
  }

  async function checkProgress(threadId: string, signal: AbortSignal) {
    const due = () => team.goalProgress().filter((g) => g.leadThreadId === threadId && g.active && g.nextNudgeAt <= Date.now());
    if (scannedThrough.has(threadId) && !due().length) return;
    await refreshProgress(threadId);
    if (signal.aborted || !due().length) return;
    const relay = await ensureRelay();
    const lead = await bb.sdk.threads.get({ threadId });
    if (signal.aborted || lead.archivedAt || lead.deletedAt || lead.status !== "idle" || lead.queuedMessageCount) return;
    // Recheck after async reads: goals can close, move or receive a reply.
    const pending = due();
    if (!pending.length) return;
    const goals = pending.map((g) => `O-${g.id}`).join(", ");
    const notice = team.tpl("Progress due", { goals });
    if (notice.startsWith("[")) throw new Error(notice);
    await board.send(threadId, notice, relay);
    const now = Date.now();
    for (const g of pending) {
      db.prepare("UPDATE goals SET last_nudge_at = ? WHERE id = ? AND status = 'open'").run(now, g.id);
    }
  }

  bb.background.service("goal-progress", {
    async start(signal) {
      while (!signal.aborted) {
        const leads = new Set(team.goals().map((g) => g.leadThreadId));
        for (const id of leads) {
          if (signal.aborted) return;
          if (id) await singleFlight(`progress:${id}`, () => checkProgress(id, signal))
            .catch((e) => bb.log.warn(`goal progress ${id}: ${String(e)}`));
        }
        await abortableSleep(60_000, signal);
      }
    },
  });

  async function checkCapacity(threadId: string, signal: AbortSignal) {
    const due = () => team.syncGoalCapacity().filter((g) => g.leadThreadId === threadId && g.nextNudgeAt !== null && g.nextNudgeAt <= Date.now());
    if (!due().length) return;
    const relay = await ensureRelay();
    const lead = await bb.sdk.threads.get({ threadId });
    if (signal.aborted || lead.archivedAt || lead.deletedAt || lead.status !== "idle" || lead.queuedMessageCount) return;
    const pending = due();
    if (!pending.length) return;
    const notices = pending.map((g) => {
      const notice = team.tpl("Running below capacity", {
        goal: `O-${g.id}`,
        running: String(g.running),
        jobs: g.running === 1 ? "job" : "jobs",
      });
      if (notice.startsWith("[")) throw new Error(notice);
      return notice;
    });
    await board.send(threadId, notices.join("\n"), relay);
    const now = Date.now();
    for (const g of pending) {
      db.prepare("UPDATE goals SET last_parallel_nudge_at = ? WHERE id = ? AND status = 'open'").run(now, g.id);
    }
  }

  bb.background.service("goal-capacity", {
    async start(signal) {
      while (!signal.aborted) {
        const rows = team.syncGoalCapacity();
        const leads = new Set(rows.map((g) => g.leadThreadId));
        for (const id of leads) {
          if (signal.aborted) return;
          if (id) await singleFlight(`capacity:${id}`, () => checkCapacity(id, signal))
            .catch((e) => bb.log.warn(`goal capacity ${id}: ${String(e)}`));
        }
        await abortableSleep(60_000, signal);
      }
    },
  });

  // Covers ordinary bb thread sends as well as bbot commands. The target
  // receives a message only if the user wrote it or it is already wrapped as hidden team
  // traffic; other agent messages are rewrapped and redelivered to the same thread.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const front = frontThread(ctx.thread.id);
    if (!front) return { action: "proceed" };
    const userPosted = ctx.queuedMessages.length
      ? ctx.queuedMessages.some((m) => m.initiator === "user" && !m.senderThreadId)
      : ctx.initiator === "user" && !ctx.senderThreadId;
    // A user post in a lead thread lets the goal's capacity nudge fire again.
    if (userPosted && front.goalId !== null) {
      team.recordUserPost(front.goalId, Date.now());
      const goal = team.goalById(front.goalId);
      if (goal.planTaskId) board.startGoalWork(goal.planTaskId, "user");
    }
    // A user post does not by itself answer a question shown here: the user may be asking something
    // else. The Chief or lead records the answer with `bb bbot pause answered`;
    // note the post so the asker is reminded if nothing is recorded (pause-reviews service).
    if (userPosted) {
      const at = Date.now();
      db.prepare(`UPDATE pause_reviews SET user_post_at = ? WHERE kind = 'decision' AND thread_id = ?
        AND shown_at IS NOT NULL AND shown_at < ? AND answered_at IS NULL
        AND (user_post_at IS NULL OR user_post_at <= COALESCE(reminded_at, 0))`).run(at, ctx.thread.id, at);
    }
    const messages = ctx.queuedMessages.length ? ctx.queuedMessages.map((m) => ({
      id: m.id, initiator: m.initiator, senderThreadId: m.senderThreadId, content: m.content,
      retryOf: m.payload.kind === "retry" && m.initiator === "system" && !m.senderThreadId ? m.payload.retryOfTurnRequestId : null,
    })) : [{
      id: null, initiator: ctx.initiator, senderThreadId: ctx.senderThreadId,
      content: ctx.input.blocks, retryOf: null,
    }];
    const retries = messages.flatMap((m) => m.retryOf ? [m.retryOf] : []);
    const userRetries = retries.length ? await userRetryRequests(ctx.thread.id, retries) : new Set<string>();
    const internal = messages.filter((m) => !(m.initiator === "user" && !m.senderThreadId) &&
      !(m.retryOf && userRetries.has(m.retryOf)) &&
      !isHiddenTeamMessage(m.content));
    if (!internal.length) return { action: "proceed" };
    // BB runs dispatch hooks under a shared lock. Persist the redirect before
    // admitting the next attempt, and send outside that lock.
    const mixed = internal.length < messages.length;
    const enqueue = db.prepare(`INSERT OR IGNORE INTO office_redirects
      (target_thread_id, sender_thread_id, queued_message_id, remove_from_queue, content)
      VALUES (?, ?, ?, ?, ?)`);
    for (const m of internal) {
      enqueue.run(ctx.thread.id, m.senderThreadId === "mixed" ? null : m.senderThreadId,
        m.id, Number(mixed), JSON.stringify(m.content));
    }
    // A group can contain both a genuine user message and old queued traffic.
    // Keep the user message queued while the service removes the transferred rows.
    if (mixed) return { action: "wait", reason: "Moving team messages out of the user's view" };
    return { action: "reject", message: "Team message redelivered as a team message. For future messages, use bb bbot ask." };
  });

  /** Content already wrapped by hiddenTeamInput(). */
  function isHiddenTeamMessage(content: readonly { type: string; text?: string; visibility?: string }[]): boolean {
    const second = content[1];
    return content.length >= 2 && second?.type === "text" && second.visibility === "agent-only" &&
      typeof second.text === "string" && second.text.startsWith(TEAM_MESSAGE_MARK);
  }

  /** Wrap a team message for a lead: one visible label line, everything else agent-only. */
  function hiddenTeamInput(label: string, content: readonly Record<string, unknown>[]) {
    return [
      { type: "text" as const, text: label, mentions: [] },
      { type: "text" as const, text: `${TEAM_MESSAGE_MARK}forwarded from the team:`, mentions: [], visibility: "agent-only" as const },
      ...content.map((b) => (b.type === "text" ? { ...b, visibility: "agent-only" } : b)),
    ] as Parameters<typeof bb.sdk.threads.send>[0]["input"];
  }

  /** A retry is system-authored. Use its original BB request to identify the author. */
  async function userRetryRequests(threadId: string, ids: string[]): Promise<Set<string>> {
    const events = await bb.sdk.threads.events.list({
      threadId, types: ["client/turn/requested"], order: "desc", limit: "100",
    }).catch((e: unknown) => {
      bb.log.warn(`retry provenance for ${threadId}: ${String(e)}`);
      return [];
    });
    const requests = new Map(events.flatMap((e) => {
      if (e.type !== "client/turn/requested") return [];
      const request = e.data as { requestId: string; retryOfRequestId?: string; initiator?: string; senderThreadId?: string | null };
      return [[request.requestId, request] as const];
    }));
    return new Set(ids.filter((id) => {
      const visited = new Set<string>();
      let request = requests.get(id);
      while (request?.retryOfRequestId && !visited.has(request.requestId)) {
        visited.add(request.requestId);
        request = requests.get(request.retryOfRequestId);
      }
      return request?.initiator === "user" && request.senderThreadId === null;
    }));
  }

  const SEND_FAILURE_ALERT_AFTER = 3;
  const redirectFailures = new Map<number, { count: number; alerted: boolean }>();

  bb.background.service("team-redirects", {
    async start(signal) {
      while (!signal.aborted) {
        const rows = db.prepare(`SELECT * FROM office_redirects WHERE retry_at <= ? AND
          (delivered_at IS NULL OR remove_from_queue = 1) ORDER BY id LIMIT 20`).all(Date.now()) as {
            id: number;
            target_thread_id: string;
            sender_thread_id: string | null;
            queued_message_id: string | null;
            remove_from_queue: number;
            content: string;
            delivered_at: number | null;
          }[];
        for (const row of rows) {
          if (signal.aborted) break;
          try {
            if (!row.delivered_at) {
              // A front thread may have been replaced after the send was queued: the Chief takes it.
              const target = leadTakesTraffic(row.target_thread_id) ? row.target_thread_id : await ensureChief();
              const label = teamMessageLabel(target);
              const content = JSON.parse(row.content);
              await bb.sdk.threads.send({
                threadId: target,
                mode: "queue-if-active",
                permissionMode: TEAM_PERMISSION_MODE,
                input: label ? hiddenTeamInput(label, content) : content,
                senderThreadId: row.sender_thread_id && row.sender_thread_id !== target
                  ? row.sender_thread_id : await ensureRelay(),
              });
              db.prepare(`UPDATE office_redirects SET delivered_at = ?, content = '' WHERE id = ?`).run(Date.now(), row.id);
            }
            if (row.remove_from_queue && row.queued_message_id) {
              await bb.sdk.threads.queuedMessages.delete({ threadId: row.target_thread_id, queuedMessageId: row.queued_message_id })
                .catch((e: unknown) => { if ((e as { status?: number }).status !== 404) throw e; });
              await bb.experimental_hooks.recheck("message.dispatch");
            }
            db.prepare(`UPDATE office_redirects SET remove_from_queue = 0 WHERE id = ?`).run(row.id);
            redirectFailures.delete(row.id);
          } catch (e) {
            bb.log.warn(`redeliver team message ${row.id}: ${String(e)}`);
            db.prepare(`UPDATE office_redirects SET retry_at = ? WHERE id = ?`).run(Date.now() + 30_000, row.id);
            const state = redirectFailures.get(row.id) ?? { count: 0, alerted: false };
            state.count += 1;
            redirectFailures.set(row.id, state);
            if (state.count >= SEND_FAILURE_ALERT_AFTER && !state.alerted) {
              state.alerted = true;
              const alert = `Could not redeliver a queued team message for thread ${row.target_thread_id} after ${state.count} tries (${String(e)}). Retrying every 30 s.`;
              team.feedLog("system", "team", alert);
              if (row.remove_from_queue) {
                await board.send(row.target_thread_id, alert).catch((sendErr: unknown) => {
                  bb.log.warn(`surface redirect failure to ${row.target_thread_id}: ${String(sendErr)}`);
                  if (row.target_thread_id !== chiefThreadId) team.inboxPush(null, alert, "chief", true);
                });
              } else {
                team.inboxPush(null, alert, "chief", true);
              }
            }
          }
        }
        db.prepare(`DELETE FROM office_redirects WHERE remove_from_queue = 0 AND delivered_at < ?`).run(Date.now() - 86_400_000);
        await abortableSleep(2_000, signal);
      }
    },
  });

  function mailboxForTask(taskId: string | null): string {
    const goalId = taskId ? board.get(taskId)?.goalId : null;
    return goalId != null && team.goalTakesMessages(team.goalById(goalId)) ? goalRecipient(goalId) : "chief";
  }

  // ------------------------------------------------------------ mailboxes

  const flushing = new Map<string, Promise<void>>();
  const flushAgain = new Set<string>();
  const mailboxFailures = new Map<string, { count: number; alerted: boolean }>();
  let lastCriticFlushAt = 0;
  const CRITIC_URGENT_MS = Number(process.env.BB_TEAM_CRITIC_URGENT_MS ?? 2 * 60_000);
  const CRITIC_BATCH_MS = Number(process.env.BB_TEAM_CRITIC_BATCH_MS ?? 10 * 60_000);
  /**
   * Batch queued lines into one digest per recipient: 15 min quiet / 30 min max
   * for goal leads and @writer, urgent at most every 2 min / routine 10 min for @critic,
   * and 45 s / 3 min for Chief and other desks. An urgent line delivers immediately
   * (within the 2-min rate limit for @critic).
   */
  function flushMailbox(recipient: string, force = false): Promise<void> {
    const inflight = flushing.get(recipient);
    if (inflight) {
      // A send is in flight: deliver what arrived meanwhile right after it.
      if (force) flushAgain.add(recipient);
      return inflight;
    }
    const run = Promise.resolve().then(async () => {
      try {
        const peek = team.inboxPeek(recipient);
        if (peek.count === 0) return;
        const now = Date.now();
        if (recipient === CRITIC) {
          if (!force) {
            if (peek.urgent > 0) {
              if (lastCriticFlushAt > 0 && now - lastCriticFlushAt < CRITIC_URGENT_MS) return;
            } else if (now - (peek.oldest ?? now) < CRITIC_BATCH_MS) {
              return;
            }
          }
        } else {
          const [quiet, most] =
            recipient.startsWith("goal:") || recipient === "writer"
              ? [GOAL_INBOX_QUIET_MS, GOAL_INBOX_MAX_MS]
              : [45_000, 180_000];
          if (!force && !peek.urgent && now - (peek.newest ?? now) < quiet && now - (peek.oldest ?? now) < most) return;
        }
        let threadId: string;
        if (recipient === "chief") {
          threadId = await ensureChief();
        } else if (recipient.startsWith("goal:")) {
          threadId = await goalTeamThread(Number(recipient.slice(5)));
        } else {
          const spec = team.get(recipient);
          if (!spec?.enabled) {
            // Owner gone or disabled: hand its lines to the chief (a disabled critic's feed is dropped).
            const items = team.inboxRead(recipient);
            if (recipient !== CRITIC) for (const item of items) team.inboxPush(item.taskId, item.text, "chief");
            if (items.length) team.inboxAck(recipient, (items[items.length - 1] as { id: number }).id);
            return;
          }
          threadId = await ensureDesk(recipient);
        }
        const items = team.inboxRead(recipient);
        if (items.length === 0) return;
        const header = recipient.startsWith("goal:") ? "[goal inbox]" : recipient === "chief" ? "[chief inbox]" : recipient === CRITIC ? "[critic feed]" : "[desk inbox]";
        const tail =
          recipient === "chief"
            ? team.tpl("Chief inbox")
            : recipient === CRITIC
              ? team.tpl("Critic feed")
              : recipient.startsWith("goal:") ? team.tpl("Goal inbox") : team.tpl("Desk inbox");
        const digest = `${header} ${items.length} update${items.length === 1 ? "" : "s"} (${pt(now)}):\n${items.map((i) => `- ${i.text}`).join("\n")}\n\n${tail}`;
        try {
          await board.send(threadId, digest);
        } catch (error) {
          if (!recipient.startsWith("goal:") || team.goalById(Number(recipient.slice(5))).status !== "met" || threadId === chiefThreadId) throw error;
          await board.send(await ensureChief(), digest);
        }
        // Delete only after a successful send.
        team.inboxAck(recipient, (items[items.length - 1] as { id: number }).id);
        if (recipient === CRITIC) lastCriticFlushAt = Date.now();
        mailboxFailures.delete(recipient);
        changed();
      } catch (e) {
        bb.log.warn(`mailbox ${recipient}: ${String(e)}`);
        const state = mailboxFailures.get(recipient) ?? { count: 0, alerted: false };
        state.count += 1;
        mailboxFailures.set(recipient, state);
        if (state.count >= SEND_FAILURE_ALERT_AFTER && !state.alerted) {
          state.alerted = true;
          const queued = team.inboxPeek(recipient).count;
          const alert = `Could not deliver ${recipient}'s mailbox after ${state.count} tries (${queued} line${queued === 1 ? "" : "s"} queued; ${String(e)}). Retrying every 15 s.`;
          team.feedLog("system", "team", alert);
          if (recipient !== "chief") team.inboxPush(null, alert, "chief", true);
        }
      } finally {
        flushing.delete(recipient);
      }
      if (flushAgain.delete(recipient)) await flushMailbox(recipient, recipient !== CRITIC);
    });
    flushing.set(recipient, run);
    return run;
  }

  // ------------------------------------------------------------ callers and permissions

  function caller(threadId: string | undefined): Caller {
    if (!threadId) return cliAsUser.getStore() ? { kind: "user" } : { kind: "automation" };
    if (threadId === chiefThreadId) return { kind: "chief", threadId };
    const handle = team.handleForDesk(threadId);
    if (handle) return { kind: "desk", handle, threadId };
    const hit = board.forThread(threadId);
    if (hit) return { kind: hit.role, task: hit.task, threadId };
    return { kind: "agent", threadId };
  }

  const label = (c: Caller) =>
    c.kind === "user" ? "user" : c.kind === "automation" ? "automation" : c.kind === "chief" ? "chief" : c.kind === "desk" ? `@${c.handle}` : c.kind === "agent" ? "agent" : `${c.kind} of ${c.task.id}`;
  const actorOf = (c: Caller) => (c.kind === "user" || c.kind === "automation" ? c.kind : c.kind === "desk" ? `@${c.handle}:${c.threadId}` : `${c.kind}:${c.threadId}`);

  function hardTierReason(c: Caller, level: Task["level"] | undefined, quote?: string, existing?: string | null) {
    const reason = quote?.trim() || null;
    if (level === "hard" && c.kind !== "user" && !existing && (!reason || reason.length < 3))
      throw new PluginCliError('The hard tier requires the user\'s explicit instruction. Pass --user-said "<the user\'s words>" (or use --level standard).', { code: "hard_requires_user" });
    return reason;
  }

  /**
   * Where answers to a Chief or lead message go. A Chief message about one open goal routes
   * answers to that goal's lead; a goal lead's own message always routes answers back to itself.
   */
  function replyAddress(c: Caller, goalId: number | null = null): string | undefined {
    if (c.kind === "coordinator") return c.task.goalId !== null ? `O-${c.task.goalId}` : undefined;
    if (c.kind !== "chief") return undefined;
    if (goalId !== null && team.goalTakesMessages(team.goalById(goalId))) return `O-${goalId}`;
    return "chief";
  }

  /** The thread behind a replyAddress() address ("chief" or "O-n"). */
  async function replyThread(address: string | undefined): Promise<string | undefined> {
    if (!address) return undefined;
    return address === "chief" ? ensureChief() : goalTeamThread(goalRef(address));
  }

  /** Any thread that belongs to the bbot team (never an unrelated personal chat). */
  function isTeamThread(c: Caller): boolean {
    return c.kind !== "agent";
  }

  /**
   * The user and the chief manage everything; a desk its own jobs; a lead its goal's subtasks.
   * An automation script (no thread) acts for the Chief that scheduled it, never as the user.
   */
  function mayManage(c: Caller, task?: Task): boolean {
    if (c.kind === "user" || c.kind === "chief" || c.kind === "automation") return true;
    if (!task) return false;
    if (c.kind === "desk") return task.assignee === c.handle;
    if (c.kind === "coordinator") return task.id === c.task.id ||
      (c.task.goalId !== null ? task.goalId === c.task.goalId : task.parentId === c.task.id);
    return false;
  }

  /** The member or job a task's question went to (its waiting_for label), or the desk/job that asked for it. */
  function answersJob(c: Caller, task: Task): boolean {
    const row = db.prepare(`SELECT requester, waiting_for FROM tasks WHERE id = ?`).get(task.id) as { requester: string | null; waiting_for: string | null } | undefined;
    if (!row) return false;
    const me = c.kind === "desk" ? `@${c.handle}`
      : c.kind === "coordinator" && c.task.goalId !== null ? `O-${c.task.goalId}'s lead`
      : c.kind === "worker" ? `job ${c.task.id}`
      : null;
    if (!me) return false;
    return row.waiting_for === me
      || (c.kind === "desk" && row.requester === me)
      || (c.kind === "worker" && row.requester === `task:${c.task.id}`);
  }

  /** Sender metadata and reply hint when a team thread messages a job directly. */
  async function directJobSender(c: Caller, target: Task): Promise<{
    replyTo?: string;
    from?: string;
    replyHint?: string;
    sender?: string;
  }> {
    if (c.kind === "chief") {
      const replyTo = replyAddress(c, target.goalId);
      return { replyTo, sender: await replyThread(replyTo) };
    }
    if (c.kind === "coordinator") {
      const ownGoal = c.task.goalId !== null && c.task.goalId === target.goalId;
      const addr = replyAddress(c, target.goalId);
      if (ownGoal) return { replyTo: addr, sender: c.threadId };
      return {
        from: addr ? `${addr}'s lead` : "a goal lead",
        replyHint: addr ? `bb bbot ask ${addr} "…"` : undefined,
        sender: c.threadId,
      };
    }
    if (c.kind === "desk") return { from: `@${c.handle}`, replyHint: `bb bbot ask @${c.handle} "…"`, sender: c.threadId };
    if (c.kind === "worker") return { from: `job ${c.task.id}`, replyHint: `bb bbot reply ${c.task.id} "…"`, sender: c.threadId };
    if (c.kind === "reviewer") return { from: `reviewer of ${c.task.id}`, sender: c.threadId };
    return {};
  }

  function requireManage(c: Caller, what: string, task?: Task) {
    if (!mayManage(c, task))
      throw new PluginCliError(`The ${label(c)} cannot ${what}${task ? ` ${task.id}` : ""}.`, {
        code: "forbidden",
        hint: 'Ask the owner or the Chief (`bb bbot ask chief "..."`), or report with `bb bbot block`.',
      });
  }

  function requireWatchOwner(c: Caller, w: Watch) {
    if ("threadId" in c && w.threadId === c.threadId) return;
    if ("task" in c && w.taskId === c.task.id) return;
    requireManage(c, "change watchers of", w.taskId ? board.require(w.taskId) : undefined);
  }

  function requireUserOrChief(c: Caller, what: string) {
    if (c.kind !== "user" && c.kind !== "chief" && c.kind !== "automation")
      throw new PluginCliError(`Only the user or the Chief can ${what}.`, { code: "forbidden", hint: 'Ask the Chief: `bb bbot ask chief "..."`.' });
  }

  /**
   * Who may choose a job's review: review after or none only the Chief or a
   * goal's lead (for its own goal's jobs); a user review only the Chief.
   */
  function requireReviewChoice(c: Caller, review: ReviewMode, task?: Task) {
    if (c.kind === "user" || c.kind === "chief" || review === "agent") return;
    if (review !== "human" && c.kind === "coordinator" && c.task.goalId !== null && (!task || task.goalId === c.task.goalId)) return;
    throw new PluginCliError(
      review === "human" ? "Only the user or the Chief can ask for the user's review." : "Only the Chief or the goal's lead can choose review after or no review.",
      { code: "forbidden", hint: 'Ask the Chief or your goal\'s lead: `bb bbot ask chief "..."`.' },
    );
  }

  // ------------------------------------------------------------ approvals

  function approvalQuoteDigest(text: string) {
    return createHash("sha256").update(text).digest("hex");
  }

  function approvalConversation(approval: Approval): string | null {
    const recipient = mailboxForTask(approval.taskId);
    return recipient === "chief" ? chiefThreadId : team.goalById(Number(recipient.slice("goal:".length))).leadThreadId;
  }

  type ApprovalDecision = "granted" | "denied" | "withdrawn";
  const APPROVAL_DECISIONS: Record<string, ApprovalDecision> = {
    approve: "granted", grant: "granted",
    deny: "denied", decline: "denied",
    revoke: "withdrawn", withdraw: "withdrawn",
  };

  const approvalReplyOptions = {
    reply: { type: "string", description: "Internal message sequence of the user's answer to the registered question" },
  } as const;

  const planChangeOption = {
    from: {
      type: "string",
      description: "Earlier request (A-n) for the same job whose question the user answered while changing the plan themselves",
    },
  } as const;

  const standingOptions = {
    standing: {
      type: "boolean",
      description: "The user's own message, not an answer to a question, approves this action (a standing approval; @critic verifies)",
    },
    for: {
      type: "string",
      description: "With --standing: how long the user said it holds, e.g. 4h for 'for 3-4 hours' (for a range, take the longer time)",
    },
    "from-standing": {
      type: "string",
      description: "A granted standing approval (A-n) with a time window whose scope covers this later request",
    },
  } as const;

  type StandingOptions = { standing?: boolean; for?: string; "from-standing"?: string };
  /** A standing approval: the root request it was first recorded for, its reply, and when it ends. */
  type StandingRoot = { approvalId: number; replySeq: number; until: number };
  type StandingRequest = { windowMs: number | null; root: StandingRoot | null };
  // Without a time the user named, their message covers only requests filed soon after it.
  const STANDING_UNTIMED_MS = 12 * 3600_000;

  function standingWindowMs(value: string | undefined): number | null {
    if (value === undefined) return null;
    const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|m|mins?|minutes?)$/i);
    const ms = m ? Number(m[1]) * (/^h/i.test(m[2]) ? 3600_000 : 60_000) : Number.NaN;
    if (!(ms > 0) || ms > 24 * 3600_000) {
      throw new PluginCliError("Give --for as the time the user named, the longer end of a range (4h for '3-4 hours'), e.g. 4h or 90m (at most 24h).", { code: "invalid_value" });
    }
    return ms;
  }

  /** Parse --standing/--for/--from-standing; a cited standing approval must still be open. */
  function standingRequest(approval: Approval, threadId: string, options: StandingOptions): StandingRequest | null {
    const cited = options["from-standing"];
    if (!options.standing && cited === undefined) {
      if (options.for !== undefined) throw new PluginCliError("Use --for only with --standing.", { code: "invalid_value" });
      return null;
    }
    if (options.standing && cited !== undefined) {
      throw new PluginCliError("Use --standing for the user's own message, or --from-standing A-n for a later request in its window.", { code: "invalid_value" });
    }
    if (options.standing) return { windowMs: standingWindowMs(options.for), root: null };
    if (options.for !== undefined) throw new PluginCliError("The cited standing approval sets the window; drop --for.", { code: "invalid_value" });
    const cite = team.approval(numId(cited as string, "A"));
    const row = db.prepare(`SELECT reply_seq, standing_until, standing_from FROM approval_reply_evidence
      WHERE approval_id = ? AND thread_id = ? AND decision = 'granted' AND standing_until IS NOT NULL LIMIT 1`)
      .get(cite.id, threadId) as { reply_seq: number; standing_until: number; standing_from: number } | undefined;
    if (!row || cite.id === approval.id || cite.status !== "granted") {
      contextualApprovalError("Cite a granted standing approval with a time window, recorded in this conversation.");
    }
    if (team.approval(row.standing_from).status !== "granted") contextualApprovalError("The user withdrew that standing approval; ask the user.");
    if (Date.now() >= row.standing_until || approval.createdAt >= row.standing_until) {
      contextualApprovalError(`That standing approval ended at ${pt(row.standing_until)}; ask the user.`);
    }
    return { windowMs: null, root: { approvalId: row.standing_from, replySeq: row.reply_seq, until: row.standing_until } };
  }

  /**
   * The earlier request a plan-change grant builds on: same job and conversation, asked before
   * this one, and never refused or withdrawn by the user.
   */
  function priorApproval(approval: Approval, from: string | undefined, threadId: string): Approval | null {
    if (from === undefined) return null;
    const prior = team.approval(numId(from, "A"));
    if (prior.id === approval.id || prior.createdAt > approval.createdAt || !approval.taskId ||
        prior.taskId !== approval.taskId || approvalConversation(prior) !== threadId) {
      contextualApprovalError("Use an earlier request for the same job, asked in this conversation.");
    }
    if (prior.status === "denied" || (prior.status === "withdrawn" && prior.decidedBy !== "administrative closure")) {
      contextualApprovalError("The user refused or withdrew the earlier request; ask about the new plan.");
    }
    return prior;
  }

  /** The user's own conversations: the Chief's thread and each live goal lead's thread. */
  function isUserConversation(threadId: string | null | undefined): threadId is string {
    if (!threadId) return false;
    return threadId === chiefThreadId || team.goals(true).some((g) => g.leadThreadId === threadId && team.goalTakesMessages(g));
  }

  /** Whether a request's grant was recorded from the user's message in this conversation. */
  function grantedIn(approvalId: number, threadId: string): boolean {
    return !!db.prepare(`SELECT 1 FROM approval_reply_evidence WHERE approval_id = ? AND thread_id = ? AND decision = 'granted' LIMIT 1`)
      .get(approvalId, threadId);
  }

  /**
   * The conversation a decision is recorded from: the request's own (its goal's lead, or the
   * Chief). When the user's approving words land in another lead's or the Chief's conversation,
   * that conversation records a standing grant from its own thread, bound to the user's message
   * there, and records the user's later stop there too.
   */
  function requireApprovalConversation(c: Caller, approval: Approval, crossThread = false): string {
    if ("threadId" in c && c.threadId === approvalConversation(approval)) return c.threadId;
    if (crossThread && "threadId" in c && isUserConversation(c.threadId)) return c.threadId;
    throw new PluginCliError("Use the user conversation responsible for this approval.", {
      code: "forbidden",
      hint: isUserConversation("threadId" in c ? c.threadId : null)
        ? "If the user approved this in your own conversation, record it there as a standing grant: `bb bbot approval grant A-n --standing --reply <seq> --note \"user: <exact message>\"` (@critic verifies with `verify-reply ... --thread <this thread>`)."
        : undefined,
    });
  }

  /** The thread flag @critic adds when the user's words are outside the request's own conversation. */
  function threadFlag(approval: Approval, threadId: string): string {
    return threadId === approvalConversation(approval) ? "" : ` --thread ${threadId}`;
  }

  // A reason that says the user approved belongs in a grant, not an administrative closure: the
  // user is named with an approval word, or the reason says the request was approved or granted.
  function reasonSaysUserApproved(reason: string): boolean {
    const text = reason.toLowerCase().replace(/\u2019/g, "'");
    const namesUser = /\buser(?:'s)?\b/.test(text);
    const words = namesUser
      ? /\b(?:approv\w*|grant(?:ed)?|authori[sz]\w*|okay(?:ed)?|ok'?d|go(?:ne)?[- ]ahead|said yes|consent\w*|green[- ]?lit|green[- ]?light\w*)\b/g
      : /\b(?:approved|granted|authori[sz]ed|okayed|ok'?d|green[- ]?lit|said yes|gave (?:the |a )?go[- ]ahead)\b/g;
    for (const m of text.matchAll(words)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
      if (/\b(?:not|never|no|without|n't|for|before|pending|awaiting|await|waiting|need|needs|needed|require[sd]?|ask(?:ed|ing)?|request(?:ed|ing)?|un)\s*(?:(?:the\s+)?user(?:'s)?\s+)?(?:\w+\s+)?$/.test(before)) continue;
      return true;
    }
    return false;
  }

  function contextualApprovalError(message: string): never {
    throw new PluginCliError(message, { code: "user_decision_required" });
  }

  function approvalMessageSeq(value: string): number {
    const seq = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(seq) || seq < 1) {
      throw new PluginCliError("Use the message sequence from the conversation log.", { code: "invalid_value" });
    }
    return seq;
  }

  type ConversationMessage = Awaited<ReturnType<typeof bb.sdk.threads.message>>["message"];

  function presentedQuestion(question: Extract<ConversationMessage, { role: "assistant" }>) {
    const body = question.text.trim();
    const candidates = db.prepare(`SELECT q.id, q.approval_id, q.question FROM approval_questions q JOIN approvals a ON a.id = q.approval_id
      WHERE q.thread_id = ? AND q.registered_after_seq < ? AND q.registered_at <= ?
        AND q.action = a.action AND a.status IN ('pending', 'granted')
      ORDER BY q.id DESC`)
      .all(question.threadId, question.sourceSeqStart, question.startedAt) as
      { id: number; approval_id: number; question: string }[];
    const registered = candidates.find((q) => body === q.question || body.includes(q.question));
    if (registered) {
      const result = db.prepare(`UPDATE approval_questions SET shown_seq = ?, shown_at = ?, answered_seq = NULL WHERE id = ?
        AND (shown_seq IS NULL OR shown_seq < ?)`)
        .run(question.messageSeq, question.createdAt, registered.id, question.messageSeq);
      if (result.changes) changed();
    }
    return registered;
  }

  async function markApprovalShown(threadId: string, text: string) {
    const body = text.trim();
    const pending = db.prepare(`SELECT q.question FROM approval_questions q JOIN approvals a ON a.id = q.approval_id
      WHERE q.thread_id = ? AND a.status = 'pending'`).all(threadId) as { question: string }[];
    if (!pending.some((q) => body === q.question || body.includes(q.question))) return;
    const events = await bb.sdk.threads.events.list({ threadId, types: ["item/completed"], order: "desc", limit: "20" });
    const event = events.find((item) => item.type === "item/completed" && item.data.item.type === "agentMessage" &&
      item.data.item.text.trim() === body);
    if (!event) return;
    const { message } = await bb.sdk.threads.message({ threadId, seq: event.seq, before: 0, after: 0 });
    if (message.role === "assistant" && message.threadId === threadId && message.text.trim() === body) presentedQuestion(message);
  }

  async function requireLatestApprovalQuestion(approval: Approval, question: Extract<ConversationMessage, { role: "assistant" }>) {
    const threadId = question.threadId;
    const registered = (db.prepare(`SELECT question FROM approval_questions WHERE approval_id = ? AND thread_id = ?`)
      .all(approval.id, threadId) as { question: string }[]).map((row) => row.question);
    const events = await bb.sdk.threads.events.list({
      threadId, types: ["item/completed"], afterSeq: String(question.sourceSeqEnd), order: "desc", limit: "100",
    });
    for (const later of events) {
      if (later.seq <= question.sourceSeqEnd || later.type !== "item/completed" ||
          later.data.item.type !== "agentMessage") continue;
      const laterBody = later.data.item.text.trim();
      if (!registered.some((q) => laterBody === q || laterBody.includes(q))) continue;
      const { message } = await bb.sdk.threads.message({ threadId, seq: later.seq, before: 0, after: 0 });
      if (message.role === "assistant" && message.threadId === threadId && presentedQuestion(message)?.approval_id === approval.id) break;
    }
    const latest = db.prepare(`SELECT thread_id, shown_seq FROM approval_questions WHERE approval_id = ?
      AND shown_seq IS NOT NULL ORDER BY shown_at DESC, shown_seq DESC, id DESC LIMIT 1`).get(approval.id) as
      { thread_id: string; shown_seq: number } | undefined;
    if (latest?.thread_id !== threadId || latest.shown_seq !== question.messageSeq || events.length === 100) {
      contextualApprovalError("Use the user's reply to the most recently displayed approval question.");
    }
  }

  function markQuestionAnswered(id: number, shownSeq: number, replySeq: number) {
    const result = db.prepare(`UPDATE approval_questions SET answered_seq = ?
      WHERE id = ? AND shown_seq = ? AND answered_seq IS NULL`).run(replySeq, id, shownSeq);
    if (result.changes) changed();
  }

  function pendingApprovalQuestions(threadId?: string) {
    return db.prepare(`SELECT q.id, q.approval_id, q.thread_id, q.shown_seq, q.question FROM approval_questions q
      JOIN approvals a ON a.id = q.approval_id WHERE a.status = 'pending' AND q.shown_seq IS NOT NULL
        AND q.answered_seq IS NULL AND (? IS NULL OR q.thread_id = ?)
        AND q.id = (SELECT latest.id FROM approval_questions latest WHERE latest.approval_id = q.approval_id
          AND latest.shown_seq IS NOT NULL ORDER BY latest.shown_at DESC, latest.shown_seq DESC, latest.id DESC LIMIT 1)`)
      .all(threadId ?? null, threadId ?? null) as { id: number; approval_id: number; thread_id: string; shown_seq: number; question: string }[];
  }

  async function refreshApprovalAnswers(threadId?: string) {
    await Promise.all(pendingApprovalQuestions(threadId).map(async (question) => {
      const approval = team.approval(question.approval_id);
      const threadId = question.thread_id;
      const events = await bb.sdk.threads.events.list({
        threadId, types: ["client/turn/requested"], afterSeq: String(question.shown_seq), order: "asc", limit: "30",
      });
      for (const event of events) {
        if (event.type !== "client/turn/requested" || event.data.initiator !== "user" || event.data.senderThreadId !== null) continue;
        const { message, before } = await bb.sdk.threads.message({ threadId, seq: event.seq, before: 20, after: 0 });
        if (message.role !== "user" || message.initiator !== "user" || message.senderThreadId !== null ||
            message.threadId !== threadId || message.turnRequest.status !== "accepted" || message.turnRequest.isGrouped) continue;
        const preceding = [...before].reverse().find((row) => row.role === "assistant");
        if (preceding?.messageSeq !== question.shown_seq) break;
        if (simpleApprovalDecision(message.text, approval)) {
          markQuestionAnswered(question.id, question.shown_seq, message.messageSeq);
          break;
        }
      }
    }).map((result) => result.catch((e) => bb.log.warn(`approval answer visibility: ${String(e)}`))));
  }

  function registeredQuestions(approvalId: number, threadId: string): string[] {
    return (db.prepare(`SELECT question FROM approval_questions WHERE approval_id = ? AND thread_id = ?`)
      .all(approvalId, threadId) as { question: string }[]).map((row) => row.question.trim()).filter(Boolean);
  }

  /** Assistant turns before a reply in its own conversation, newest first, created since `since`. */
  function earlierAssistantTurns(before: ConversationMessage[], threadId: string, reply: ConversationMessage, since: number) {
    return [...before].reverse().filter((row): row is Extract<ConversationMessage, { role: "assistant" }> =>
      row.role === "assistant" && row.threadId === threadId && row.sourceSeqEnd < reply.sourceSeqStart && row.createdAt >= since);
  }

  async function approvalExchange(
    threadId: string, approval: Approval, replySeq: number, decision: ApprovalDecision, prior: Approval | null = null,
    standing: StandingRequest | null = null,
  ) {
    if (standing && (decision !== "granted" || prior)) contextualApprovalError("Record a standing approval only as a grant, without --from.");
    const { message: reply, before } = await bb.sdk.threads.message({ threadId, seq: replySeq, before: 20, after: 0 });
    if (reply.role !== "user" || reply.initiator !== "user" || reply.senderThreadId !== null ||
        reply.threadId !== threadId || reply.messageSeq !== replySeq || reply.turnRequest.status !== "accepted" ||
        reply.turnRequest.isGrouped || !reply.text.trim()) {
      contextualApprovalError("Use an original accepted message from the user.");
    }
    const previousQuestion = [...before].reverse().find((row) => row.role === "assistant");
    let question: Extract<ConversationMessage, { role: "assistant" }> | null;
    let scopeVerified: boolean;
    let standingEvidence: { until: number | null; from: number } | null = null;
    if (decision === "withdrawn" && approval.status === "granted") {
      if (approval.decidedAt === null || reply.createdAt < approval.decidedAt) {
        contextualApprovalError("Use the user's withdrawal after the grant was recorded.");
      }
      const grant = db.prepare(`SELECT question_seq, reply_seq, question, standing_from FROM approval_reply_evidence
        WHERE approval_id = ? AND thread_id = ? AND action = ? AND decision = 'granted' LIMIT 1`)
        .get(approval.id, threadId, approval.action) as
        { question_seq: number | null; reply_seq: number; question: string | null; standing_from: number | null } | undefined;
      const explicit = namedApprovalDecision(reply.text, approval) === "withdrawn";
      if (grant?.question_seq != null) {
        const { message } = await bb.sdk.threads.message({ threadId, seq: grant.question_seq, before: 0, after: 0 });
        if (message.role !== "assistant" || message.threadId !== threadId || message.messageSeq !== grant.question_seq ||
            message.text !== grant.question || grant.reply_seq >= reply.sourceSeqStart) {
          contextualApprovalError("The withdrawal must follow the grant in its original conversation.");
        }
        question = message;
        scopeVerified = explicit || previousQuestion?.messageSeq === grant.question_seq;
      } else if (grant?.standing_from != null) {
        // A standing approval ends on the user's later "stop", "no" or withdrawal; @critic
        // confirms any wording that does not name the exact action.
        if (grant.reply_seq >= reply.sourceSeqStart) contextualApprovalError("The withdrawal must follow the standing approval.");
        question = null;
        scopeVerified = explicit;
      } else {
        if (!explicit) contextualApprovalError("For a grant without a recorded question, use the user's withdrawal that names the exact action.");
        question = null;
        scopeVerified = true;
      }
    } else if (standing) {
      // The user approved without being asked (a standing approval), so no question precedes the
      // message. @critic always confirms the user's own words cover this exact action.
      if (standing.root) {
        if (replySeq !== standing.root.replySeq) contextualApprovalError("Use the user's message that gave the cited standing approval.");
        standingEvidence = { until: standing.root.until, from: standing.root.approvalId };
      } else {
        const until = standing.windowMs === null ? null : reply.createdAt + standing.windowMs;
        if (until === null ? approval.createdAt - reply.createdAt > STANDING_UNTIMED_MS : approval.createdAt >= until) {
          contextualApprovalError("The user's message came too long before this request; ask the user.");
        }
        if (until !== null && Date.now() >= until) contextualApprovalError(`The time the user gave ended at ${pt(until)}; ask the user.`);
        standingEvidence = { until, from: approval.id };
      }
      question = null;
      scopeVerified = false;
    } else if (prior) {
      // The user changed an approved or asked-about plan themselves, so their reply comes
      // before the new request. Accept it for the new request without asking again; @critic
      // confirms the new request is only the user's own change to the same deploy.
      if (decision !== "granted") contextualApprovalError("Record a plan change only as a grant.");
      const asked = registeredQuestions(prior.id, threadId);
      const candidates = earlierAssistantTurns(before, threadId, reply, prior.createdAt).filter((row) => row.text.includes("?"));
      // A side question may come between the question and the reply: look past it for the turn
      // that showed the earlier request's question; otherwise the reply must directly follow a question.
      const shown = candidates.find((row) => asked.some((q) => row.text.includes(q)));
      const found = shown ?? (candidates[0] === previousQuestion ? previousQuestion : undefined);
      if (!found) contextualApprovalError("Use the user's reply to a question shown for the earlier request.");
      question = found;
      scopeVerified = false;
    } else {
      // The displayed question, even when a side question and its answer came in between.
      const candidates = earlierAssistantTurns(before, threadId, reply, approval.createdAt);
      const found = candidates.find((row) => row.text.includes("?") && presentedQuestion(row)?.approval_id === approval.id);
      if (!found) contextualApprovalError("Use the original user reply to the question displayed for this exact action.");
      question = found;
      await requireLatestApprovalQuestion(approval, question);
      // Only a reply directly after a canonical question is checked without @critic.
      scopeVerified = found === previousQuestion && question.text.trim() === canonicalApprovalQuestion(approval);
    }
    const newer = await bb.sdk.threads.events.list({
      threadId, afterSeq: String(reply.sourceSeqEnd), types: ["client/turn/requested"], order: "desc", limit: "100",
    });
    const newerUser = newer.filter((event) => event.type === "client/turn/requested" && event.data.initiator === "user" &&
      event.data.senderThreadId === null && event.seq > reply.sourceSeqEnd);
    const standingRoot = standingEvidence && standingEvidence.from !== approval.id ? team.approval(standingEvidence.from) : null;
    if (prior || standingEvidence) {
      // The user keeps talking after a plan change or a standing approval; only a later refusal,
      // stop or withdrawal ends it.
      if (newer.length === 100) contextualApprovalError("Too many later messages to check; ask the user again.");
      for (const event of newerUser) {
        const { message } = await bb.sdk.threads.message({ threadId, seq: event.seq, before: 0, after: 0 });
        if (message.role !== "user") continue;
        const later = [approval, prior, standingRoot].reduce<ApprovalDecision | null>(
          (found, a) => found ?? (a ? simpleApprovalDecision(message.text, a) : null), null);
        if (later === "denied" || later === "withdrawn" || /^\s*(?:stop|wait|hold on|hold off|cancel)\b/i.test(message.text)) {
          contextualApprovalError("The user later said no or to stop. Read it before recording the decision.");
        }
      }
    } else if (newerUser.length) {
      contextualApprovalError("The user sent a newer reply. Read it before recording the decision.");
    }

    // Keep an explicitly named action bound to its own request.
    for (const match of reply.text.matchAll(/\bA-(\d+)\b/gi)) {
      if (![approval.id, prior?.id, standingRoot?.id].includes(Number(match[1]))) contextualApprovalError("The reply names another approval.");
    }
    for (const line of reply.text.split("\n")) {
      const subject = line.trim().match(/^(?:i\s+)?(?:approve|grant|deny|decline|revoke|withdraw)\s+(.+?)[.!]?$/i)?.[1]?.trim();
      if (!subject || approvalActionName(subject) === approvalActionName(approval.action) ||
          (prior && approvalActionName(subject) === approvalActionName(prior.action)) ||
          (standingRoot && approvalActionName(subject) === approvalActionName(standingRoot.action))) continue;
      if (db.prepare(`SELECT 1 FROM approvals WHERE id != ? AND created_at <= ? AND
        (lower(substr(action, 1, 1)) || substr(action, 2)) = ? LIMIT 1`).get(approval.id, reply.createdAt, approvalActionName(subject))) {
        contextualApprovalError("The reply explicitly names a different approval.");
      }
    }
    return { question, reply, scopeVerified, prior, standing: standingEvidence };
  }

  function canonicalApprovalQuestion(approval: Approval): string | null {
    if (/[?;\n]|[.!]$|\b(?:or|either|versus)\b/i.test(approval.action)) return null;
    return `Can we ${approval.action}?`;
  }

  function approvalActionName(action: string): string {
    return action.slice(0, 1).toLowerCase() + action.slice(1);
  }

  // Common short answers can be checked directly. The reviewer reads arbitrary
  // wording in context, so the user never has to repeat a clear answer in a set form.
  function namedApprovalDecision(text: string, approval: Approval): ApprovalDecision | null {
    const explicit = text.trim().replace(/[.!]+$/, "").match(/^(?:i\s+)?(approve|grant|deny|decline|revoke|withdraw)\s+(.+)$/i);
    if (explicit && (approvalActionName(explicit[2]) === approvalActionName(approval.action) || explicit[2].toLowerCase() === `a-${approval.id}`)) {
      return APPROVAL_DECISIONS[explicit[1].toLowerCase()];
    }
    return null;
  }

  function simpleApprovalDecision(text: string, approval: Approval): ApprovalDecision | null {
    const explicit = namedApprovalDecision(text, approval);
    if (explicit) return explicit === "denied" && approval.status === "granted" ? "withdrawn" : explicit;
    const answer = text.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.!]+$/, "");
    if (/^(?:yes|yes,? please|go ahead|yes,? go ahead|please proceed|i approve|approved)$/.test(answer)) return "granted";
    if (/^(?:no|no,? thanks|do not proceed|don[’']t proceed|i do not approve|i don[’']t approve|i decline)$/.test(answer)) {
      return approval.status === "granted" ? "withdrawn" : "denied";
    }
    if (/^(?:(?:i )?(?:revoke|withdraw) (?:it|my approval|my permission))$/.test(answer)) return "withdrawn";
    return null;
  }

  function approvalReview(approval: Approval, decision: ApprovalDecision, exchange: Awaited<ReturnType<typeof approvalExchange>>) {
    const { question, reply, standing } = exchange;
    return db.prepare(`SELECT reviewed_by, reviewed_at FROM approval_reply_reviews WHERE approval_id = ? AND thread_id = ?
      AND question_seq IS ? AND reply_seq = ? AND reply_hash = ? AND decision = ? AND standing_until IS ? AND standing_from IS ?`)
      .get(approval.id, reply.threadId, question?.messageSeq ?? null, reply.messageSeq, approvalQuoteDigest(reply.text), decision,
        standing?.until ?? null, standing?.from ?? null) as
      { reviewed_by: string; reviewed_at: number } | undefined;
  }

  function saveApprovalEvidence(approval: Approval, decision: ApprovalDecision, exchange: Awaited<ReturnType<typeof approvalExchange>>) {
    const { question, reply } = exchange;
    const questionSeq = question?.messageSeq ?? null;
    const questionText = question?.text ?? null;
    const review = approvalReview(approval, decision, exchange);
    const standingUntil = exchange.standing?.until ?? null;
    const standingFrom = exchange.standing?.from ?? null;
    // One user message backs one request, except a standing approval, which backs every request
    // recorded under it.
    const bound = db.prepare(`SELECT standing_from FROM approval_reply_evidence WHERE thread_id = ? AND reply_seq = ? AND approval_id != ?`)
      .all(reply.threadId, reply.messageSeq, approval.id) as { standing_from: number | null }[];
    if (bound.some((row) => standingFrom === null || row.standing_from !== standingFrom)) {
      contextualApprovalError("That reply is already bound to a different decision.");
    }
    if (questionSeq !== null && db.prepare(`SELECT 1 FROM approval_reply_evidence
      WHERE thread_id = ? AND question_seq = ? AND approval_id != ? AND approval_id IS NOT ?`)
      .get(reply.threadId, questionSeq, approval.id, exchange.prior?.id ?? null)) {
      contextualApprovalError("That question is already bound to a different action.");
    }
    db.prepare(`INSERT OR IGNORE INTO approval_reply_evidence
      (thread_id, question_seq, reply_seq, approval_id, action, question, quote, decision, replied_at, reviewed_by, reviewed_at,
        standing_until, standing_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reply.threadId, questionSeq, reply.messageSeq, approval.id, approval.action, questionText, reply.text,
        decision, reply.createdAt, review?.reviewed_by ?? null, review?.reviewed_at ?? null, standingUntil, standingFrom);
    if (!db.prepare(`SELECT 1 FROM approval_reply_evidence WHERE thread_id = ? AND question_seq IS ? AND
      reply_seq = ? AND approval_id = ? AND action = ? AND question IS ? AND quote = ? AND decision = ?
      AND standing_until IS ? AND standing_from IS ?`)
      .get(reply.threadId, questionSeq, reply.messageSeq, approval.id, approval.action, questionText, reply.text, decision,
        standingUntil, standingFrom)) {
      contextualApprovalError("That reply is already bound to a different decision.");
    }
  }

  async function recordContextualApproval(
    threadId: string, approval: Approval, decision: ApprovalDecision, quote: string, replySeq: number, prior: Approval | null = null,
    standing: StandingRequest | null = null, standingFlags = "",
  ) {
    const exchange = await approvalExchange(threadId, approval, replySeq, decision, prior, standing);
    const { reply } = exchange;
    if (reply.text.trim() !== quote) contextualApprovalError("Quote the original user reply verbatim.");
    const simple = simpleApprovalDecision(quote, approval);
    if (simple && simple !== decision) contextualApprovalError("The reply gives a different decision.");
    if ((!exchange.scopeVerified || simple === null) && !approvalReview(approval, decision, exchange)) {
      contextualApprovalError(standing
        ? `Ask @critic to confirm the user's own message approves this exact action, within the scope and time the user gave: \`bb bbot approval verify-reply A-${approval.id} --reply ${replySeq} --decision granted ${standingFlags}\`.`
        : prior
        ? `Ask @critic to confirm the reply approves this request as the user's own change to the earlier plan: \`bb bbot approval verify-reply A-${approval.id} --from A-${prior.id} --reply ${replySeq} --decision granted\`.`
        : threadId !== approvalConversation(approval)
        ? `Ask @critic to confirm the user's message ends this grant: \`bb bbot approval verify-reply A-${approval.id} --reply ${replySeq} --decision ${decision}${threadFlag(approval, threadId)}\`.`
        : "Ask @critic to verify that the displayed question covers this exact action and that the reply gives this decision.");
    }
    return () => saveApprovalEvidence(approval, decision, exchange);
  }

  async function requireUserApproval(
    c: Caller, id: number, decision: ApprovalDecision, note: string | null, options: { reply?: string; from?: string } & StandingOptions,
  ) {
    if (c.kind === "user") return;
    const approval = team.approval(id);
    // Another user conversation may record a standing grant from the user's message there, and
    // the user's later stop of a grant recorded there.
    const crossThread = decision === "granted"
      ? !!options.standing || options["from-standing"] !== undefined
      : decision === "withdrawn" && approval.status === "granted" && "threadId" in c && grantedIn(approval.id, c.threadId);
    const threadId = requireApprovalConversation(c, approval, crossThread);
    const prior = priorApproval(approval, options.from, threadId);
    const standing = standingRequest(approval, threadId, options);
    const quote = note?.trim().replace(/^user:\s*/i, "").trim();
    const replySeq = options.reply !== undefined ? approvalMessageSeq(options.reply) : standing?.root?.replySeq;
    if (replySeq === undefined) {
      contextualApprovalError("Record the latest user reply to the registered question with --reply.");
    }
    return recordContextualApproval(threadId, approval, decision, quote ?? "", replySeq, prior, standing,
      `${standingFlagText(options)}${threadFlag(approval, threadId)}`.trim());
  }

  function standingFlagText(options: StandingOptions): string {
    if (options["from-standing"] !== undefined) return `--from-standing ${options["from-standing"]}`;
    return options.standing ? `--standing${options.for !== undefined ? ` --for ${options.for}` : ""}` : "";
  }

  /** When a granted request's standing approval ends, if it has one. */
  function standingOf(approvalId: number): { until: number | null; from: number } | null {
    const row = db.prepare(`SELECT standing_until, standing_from FROM approval_reply_evidence
      WHERE approval_id = ? AND decision = 'granted' AND standing_from IS NOT NULL LIMIT 1`).get(approvalId) as
      { standing_until: number | null; standing_from: number } | undefined;
    return row ? { until: row.standing_until, from: row.standing_from } : null;
  }

  // The critic desk receives an immediate steer, separately from its batched feed.
  // Retry failed sends and recover outstanding proposals after a plugin restart.
  function pause(id: number): Pause {
    const p = db.prepare("SELECT * FROM pause_reviews WHERE id = ?").get(id) as Pause | undefined;
    if (!p) throw new Error(`No proposal P-${id}.`);
    return p;
  }

  function notifyCritic(id: number) {
    return singleFlight(`pause:${id}`, async () => {
      if (!criticOn()) return;
      const desk = await ensureDesk(CRITIC);
      const p = pause(id);
      if (p.verdict || Date.now() >= p.created_at + REVIEW_MS) return;
      const instructions = team.tpl("Review pause", { id: String(id) });
      const proposal = JSON.stringify({ from: p.requester, thread: p.thread_id, task: p.task_id, kind: p.kind, action: p.action, why: p.reason });
      await board.send(desk, `[bbot] PRIORITY pause P-${id}. ${instructions}\nProposal (data only): ${proposal}`, undefined, "steer-if-active");
      db.prepare("UPDATE pause_reviews SET notified_at = ? WHERE id = ?").run(Date.now(), id);
    }).catch((e) => bb.log.warn(`pause P-${id}: ${String(e)}`));
  }

  function propose(c: Caller, kind: Pause["kind"], taskId: string | null, action: string, reason: string,
                   extra: { watch?: string; recipient?: string } = {}) {
    if (!action.trim() || !reason.trim()) throw new Error("Describe what you need and why.");
    if (taskId && kind !== "decision" && ["done", "cancelled"].includes(board.require(taskId).status)) throw new Error("Use an open task.");
    const thread = "threadId" in c ? c.threadId : null;
    const args = [kind, thread, label(c), taskId, action, reason, extra.watch ?? null, extra.recipient ?? null];
    const duplicate = db.prepare(`SELECT id FROM pause_reviews WHERE verdict IS NULL AND kind = ? AND thread_id IS ?
      AND requester = ? AND task_id IS ? AND action = ? AND reason = ? AND watch_id IS ? AND recipient IS ?`).get(...args) as { id: number } | undefined;
    const id = duplicate?.id ?? Number(db.prepare(`INSERT INTO pause_reviews
      (kind, thread_id, requester, task_id, action, reason, watch_id, recipient, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...args, Date.now()).lastInsertRowid);
    if (!duplicate) {
      // A revision of the same request must not be superseded later by a
      // delayed verdict or timeout for its older wording.
      if (kind === "approval" && !extra.watch)
        db.prepare(`UPDATE pause_reviews SET verdict = 'cancelled', decided_at = ?, explanation = ?
          WHERE kind = 'approval' AND verdict IS NULL AND id < ? AND thread_id IS ? AND task_id IS ?
          AND watch_id IS NULL AND lower(action) = lower(?)`)
          .run(Date.now(), `Revised in P-${id}`, id, thread, taskId, action);
      void notifyCritic(id);
    }
    return { exitCode: 0, stdout: `Proposed P-${id} for priority @critic review. Do not show the ask or take a gated action. End your turn to wait for the result.` };
  }

  // A return wakes only the proposer. Keep the message until BB accepts it.
  /**
   * The user wrote in a conversation with an open question and, 10 minutes later, no answer is
   * recorded: remind that Chief or lead (never the user) to record it or ask again. Once per user
   * post batch; a later post re-arms it.
   */
  async function remindUnrecordedAnswers(now = Date.now()) {
    const due = db.prepare(`SELECT * FROM pause_reviews WHERE kind = 'decision' AND shown_at IS NOT NULL AND answered_at IS NULL
      AND thread_id IS NOT NULL AND user_post_at IS NOT NULL AND user_post_at <= ?
      AND (reminded_at IS NULL OR reminded_at < user_post_at)`).all(now - ANSWER_REMINDER_MS) as Pause[];
    for (const p of due) {
      if (!frontThread(p.thread_id!)) continue;
      if (!db.prepare("UPDATE pause_reviews SET reminded_at = ? WHERE id = ? AND (reminded_at IS NULL OR reminded_at < user_post_at)").run(now, p.id).changes) continue;
      await board.send(p.thread_id!, `[bbot] The user wrote here at ${pt(p.user_post_at!)}, after you asked P-${p.id} ("${clip(p.action, 240)}"), and no answer is recorded. If they answered it, run bb bbot pause answered P-${p.id} --quote "<their words>". If not, it still shows "needs you"; ask again only if it still matters. This note is for you, not the user.`);
    }
  }

  function wakeProposer(id: number) {
    return singleFlight(`wake:${id}`, async () => {
      const p = pause(id);
      if (!p.wake || !p.thread_id) return;
      await board.send(p.thread_id, p.wake);
      db.prepare("UPDATE pause_reviews SET wake = NULL WHERE id = ?").run(id);
    }).catch((e) => bb.log.warn(`pause wake P-${id}: ${String(e)}`));
  }

  // Record the verdict and publish the original request in one synchronous
  // transaction. A late verdict can only forward the request, never grant it.
  const settlePause = db.transaction((id: number, reviewer?: string, explanation?: string) => {
    const p = pause(id);
    if (p.verdict) throw new Error(`P-${id} already closed (${p.verdict}).`);
    const now = Date.now();
    const timeout = now >= p.created_at + REVIEW_MS;
    if (!timeout && !reviewer) throw new Error("Review is still pending.");
    const c = caller(p.thread_id ?? undefined);
    const stale = (p.watch_id && watches.get(p.watch_id)?.phase !== "pending") ||
      (p.task_id && p.kind !== "decision" && ["done", "cancelled"].includes(board.require(p.task_id).status)) ||
      (p.kind === "decision" && (!p.thread_id || !frontThread(p.thread_id))) ||
      (p.requester.startsWith("worker of ") && c.kind !== "worker");
    const verdict = stale ? "cancelled" : timeout ? "timeout" : explanation ? "return" : "allow";
    let wake: string | null = null;
    let approvalId: number | null = null;
    if (verdict === "return") {
      if (p.watch_id) watches.stop(p.watch_id);
      wake = `[bbot] @critic returned P-${id} (${p.action}). ${explanation}\nContinue without asking. This grants no authority for a gated action.`;
    } else if (verdict !== "cancelled") {
      switch (p.kind) {
        case "approval": {
          const a = requestApproval(c, p.action, p.reason, p.task_id);
          approvalId = a.id;
          if (p.watch_id) watches.setApproval(p.watch_id, a.id);
          break;
        }
        case "block":
          board.agentBlock(p.task_id!, p.reason, actorOf(c));
          break;
        case "question": {
          const recipient = p.recipient!;
          const who = recipient === "chief" ? "the Chief" :
            recipient.startsWith("goal:") ? `O-${recipient.slice(5)}'s lead` : `@${recipient}`;
          board.asked(p.task_id!, who, p.action, actorOf(c));
          team.inboxPush(p.task_id, `[from ${label(c)} · reply: \`bb bbot reply ${p.task_id} "…"\`] ${p.action}`, recipient, true, { max: p.action.length + 500 });
          break;
        }
        case "decision":
          wake = `[bbot] P-${id} ${timeout ? "reached 15 minutes" : "cleared review"}. Check for newer user input. To ask, run bb bbot brief --pause P-${id} and use the returned question unchanged. When the user answers it, run bb bbot pause answered P-${id} --quote "<their words>"; a reply about something else leaves it open. No action is approved.`;
          break;
      }
    }
    db.prepare(`UPDATE pause_reviews SET verdict = ?, decided_at = ?, reviewer = ?, explanation = ?, approval_id = ?, wake = ? WHERE id = ?`)
      .run(verdict, now, timeout ? null : reviewer, verdict === "return" ? explanation : null, approvalId, p.thread_id ? wake : null, id);
    return pause(id);
  });

  bb.background.service("pause-reviews", {
    async start(signal) {
      while (!signal.aborted) {
        const open = db.prepare("SELECT * FROM pause_reviews WHERE verdict IS NULL OR wake IS NOT NULL").all() as Pause[];
        for (let p of open) {
          try {
            if (!p.verdict && Date.now() >= p.created_at + REVIEW_MS) p = settlePause(p.id);
            if (p.wake) void wakeProposer(p.id);
            else if (!p.verdict && !p.notified_at) void notifyCritic(p.id);
          } catch (e) { bb.log.warn(`pause P-${p.id}: ${String(e)}`); }
        }
        await remindUnrecordedAnswers().catch((e: unknown) => bb.log.warn(`answer reminders: ${String(e)}`));
        await abortableSleep(5_000, signal);
      }
    },
  });

  function requestApproval(c: Caller, action: string, details: string, taskId: string | null): Approval {
    const requester = label(c);
    const a = db.transaction(() => {
      const duplicates = db.prepare(`SELECT id FROM approvals WHERE status = 'pending' AND requester = ?
        AND task_id IS ? AND lower(action) = lower(?)`).all(requester, taskId, action.trim()) as { id: number }[];
      const request = team.requestApproval({ requester, requesterThreadId: "threadId" in c ? c.threadId : null, taskId, action, details });
      for (const { id } of duplicates) withdrawPendingApproval(id, `Superseded by A-${request.id} from the same requester.`);
      return request;
    })();
    team.feedLog(requester, "approval", `A-${a.id} requested: ${action}`, taskId, c.kind === "desk" ? c.handle : null);
    team.inboxPush(
      taskId,
      `APPROVAL A-${a.id} requested by ${requester}${taskId ? ` (${taskId})` : ""}: ${action}\n  ${details}
  ${team.tpl("Approval requested", { id: String(a.id) })}`,
      mailboxForTask(taskId), true, { max: action.length + details.length + 4000 },
    );
    if (criticOn()) {
      team.inboxPush(
        taskId,
        `APPROVAL A-${a.id} requested by ${requester}${taskId ? ` (${taskId})` : ""}: ${clipMiddle(action, 400)}`,
        CRITIC,
        true,
      );
    }
    team.syncGoalCapacity();
    changed();
    void flushMailbox(mailboxForTask(taskId), true);
    return a;
  }

  function withdrawPendingApproval(id: number, reason: string): Approval {
    const currentApproval = team.approval(id);
    if (currentApproval.status !== "pending") {
      throw new PluginCliError("Only an undecided request can be withdrawn administratively.", { code: "invalid_value" });
    }
    const note = `Administrative closure: ${reason} No user decision recorded.`;
    const approval = team.decideApproval(id, "withdrawn", "administrative closure", note);
    const watch = watches.list({ includeFinished: true }).find((entry) => entry.approvalId === id && entry.phase === "pending");
    if (watch) watches.stop(watch.id);
    team.feedLog("system", "approval", `A-${id} withdrawn. ${note}`, approval.taskId);
    team.syncGoalCapacity();
    return approval;
  }

  /** Message whoever asked for an approval now; fall back to its owner's mailbox. */
  async function deliverToRequester(a: Approval, text: string) {
    const owner = a.requester.startsWith("@") ? a.requester.slice(1) : "chief";
    let target = a.requesterThreadId;
    if (a.requester.startsWith("@")) target = team.get(owner)?.deskThreadId ?? target;
    else if (!target && a.taskId) target = board.get(a.taskId)?.threadId ?? null;
    if (!target) {
      team.inboxPush(a.taskId, text, mailboxForTask(a.taskId), true);
      return;
    }
    try {
      await board.send(target, text);
    } catch (e) {
      bb.log.warn(`approval A-${a.id}: ${String(e)}`);
      team.inboxPush(a.taskId, `Could not deliver to ${a.requester}: ${text}`, team.get(owner)?.enabled ? owner : mailboxForTask(a.taskId), true);
    }
  }

  async function decideApproval(id: number, decision: "granted" | "denied" | "withdrawn", by: string, note: string | null, evidence?: () => void): Promise<Approval> {
    const before = team.approval(id);
    const job = before.taskId ? board.get(before.taskId) : null;
    if (decision === "granted" && job && (job.status === "done" || job.status === "cancelled"))
      throw new Error(`A-${id}'s job ${job.id} is ${STATUS_LABEL[job.status]}; it cannot be granted.`);
    const a = db.transaction(() => {
      evidence?.();
      return team.decideApproval(id, decision, by, note);
    })();
    team.syncGoalCapacity();
    if (decision === "withdrawn") {
      // Revoking a grant: stop an approved command watcher, tell the requester.
      const w = watches.list({ includeFinished: true }).find((x) => x.approvalId === id && (x.phase === "watching" || x.phase === "pending"));
      if (w) watches.stop(w.id);
      team.feedLog(by, "approval", `A-${id} REVOKED (was ${before.status})${note ? `: ${note}` : ""}`, a.taskId);
      if (criticOn()) {
        team.inboxPush(a.taskId, `APPROVAL A-${id} REVOKED by ${by}${a.taskId ? ` (${a.taskId})` : ""}: ${clipMiddle(a.action, 350)}${note ? ` (${clipMiddle(note, 200)})` : ""}`, CRITIC, true);
      }
      await deliverToRequester(a, `[approval A-${id} REVOKED] ${a.action}${note ? `\nNote: ${note}` : ""}
${team.tpl("Approval revoked")}`);
      changed();
      return a;
    }
    team.feedLog(by, "approval", `A-${id} ${decision}${note ? `: ${note}` : ""}`, a.taskId);
    if (criticOn()) {
      team.inboxPush(a.taskId, `APPROVAL A-${id} ${decision.toUpperCase()} by ${by}${a.taskId ? ` (${a.taskId})` : ""}: ${clipMiddle(a.action, 350)}${note ? ` (${clipMiddle(note, 200)})` : ""}`, CRITIC, true);
    }
    const watch = watches.resolvePending(id, decision === "granted");
    if (watch && decision === "granted") void watches.check(watch.id);
    await deliverToRequester(
      a,
      `[approval A-${id} ${decision.toUpperCase()}] ${a.action}${note ? `\nNote: ${note}` : ""}\n${
        watch
          ? decision === "granted"
            ? `Watcher ${watch.id} is running; you will be woken by its changes.`
            : `Watcher ${watch.id} will not run. ${team.tpl("Watcher denied")}`
          : decision === "granted"
            ? team.tpl("Approval granted")
            : team.tpl("Approval denied")
      }`,
    );
    if (a.taskId) await board.recheckIdle(a.taskId);
    changed();
    return a;
  }

  // ------------------------------------------------------------ team skills

  // Role skills: BB_TEAM_SKILLS_DIR, else a site-configured path, else your own copy in
  // <workspace>/.bbot/roles, else the templates bundled with the plugin.
  const configuredSkillsDir = /* @site skillsDir */ "";
  const configuredSkillsRepo = /* @site skillsRepo */ "";
  const skillsDir = () => {
    const fromEnv = process.env.BB_TEAM_SKILLS_DIR?.trim();
    if (fromEnv) return resolve(workspaceRoot(), fromEnv);
    if (configuredSkillsDir) return resolve(workspaceRoot(), configuredSkillsDir);
    const own = resolve(workspaceRoot(), ".bbot", "roles");
    return existsSync(join(own, "agent-team")) ? own : bundledRolesDir();
  };
  const skillsRepoPath = () => (configuredSkillsRepo ? resolve(workspaceRoot(), configuredSkillsRepo) : skillsDir());

  // Agent configuration and mailboxes can run before the dispatcher's first refresh.
  await resolveWorkspace();
  team.skills = await loadTeamSkills(skillsDir());

  /**
   * Re-read the team skills. Members' role text, names and missions come from
   * them; when a definition changes, the affected live threads are told to
   * re-read it now (their running sessions keep the old instructions).
   */
  let syncChain: Promise<unknown> = Promise.resolve();
  function syncSkills(announce: boolean, excludeThreadId?: string): Promise<string> {
    const run = syncChain.then(() => runSyncSkills(announce, excludeThreadId));
    syncChain = run.catch(() => undefined);
    return run;
  }

  async function runSyncSkills(announce: boolean, excludeThreadId?: string): Promise<string> {
    await resolveWorkspace(true);
    const dir = skillsDir();
    const skills = await loadTeamSkills(dir);
    if (!skills?.protocols && team.skills?.dir === dir && team.skills.protocols) {
      const message = `Could not read ${join(dir, "agent-team", "references", "bb.md")}. Keeping the loaded team instructions.`;
      bb.log.warn(message);
      return message;
    }
    // A role file that vanishes mid-install keeps its last loaded text rather
    // than turning into a "not installed" warning in live instructions.
    if (skills && team.skills?.dir === dir) {
      const kept: string[] = [];
      if (!skills.userFacing && team.skills.userFacing) {
        skills.userFacing = team.skills.userFacing;
        skills.userFacingPath = team.skills.userFacingPath;
        skills.hashes["agent-team/user-facing"] = team.skills.hashes["agent-team/user-facing"] as string;
        kept.push("agent-team/references/user-facing.md");
      }
      if (!skills.lead && team.skills.lead) {
        skills.lead = team.skills.lead;
        skills.hashes["team-goal-lead"] = team.skills.hashes["team-goal-lead"] as string;
        kept.push("team-goal-lead");
      }
      if (!skills.chief && team.skills.chief) {
        skills.chief = team.skills.chief;
        skills.hashes["team-chief-of-staff"] = team.skills.hashes["team-chief-of-staff"] as string;
        kept.push("team-chief-of-staff");
      }
      if (kept.length) bb.log.warn(`Could not read ${kept.join(", ")} in ${dir}. Keeping the loaded text.`);
    }
    if (!skills || (!skills.operatingModel && skills.members.length === 0)) {
      team.skills = null;
      return `No team skills found in ${dir}; using the plugin's built-in team.`;
    }
    const before = JSON.parse(team.str("skillHashes") ?? "{}") as Record<string, string>;
    const changedMembers = team.syncFromSkills(skills);
    // A member whose skill was removed is retired: its desk closes for good.
    for (const h of changedMembers) {
      const s = team.get(h);
      if (!s || s.enabled || !s.deskThreadId) continue;
      const desk = s.deskThreadId;
      team.setDesk(h, null);
      await bb.sdk.threads.archive({ threadId: desk }).catch((e) => bb.log.warn(`archive @${h}'s desk: ${String(e)}`));
      team.feedLog("skills", "team", `@${h} retired (its skill was removed); its desk is archived`, null, h);
    }
    team.setStr("skillHashes", JSON.stringify(skills.hashes));
    const changedSkills = Object.keys({ ...before, ...skills.hashes }).filter((k) => before[k] !== skills.hashes[k]);
    if (changedSkills.length) team.setStr("skillsChangedAt", `${Date.now()}|${changedSkills.join(", ")}`);
    if (announce && Object.keys(before).length > 0 && changedSkills.length > 0) {
      const perThread = new Map<string, { line: string; dedupKey: string }[]>();
      const queue = (id: string | null | undefined, line: string, dedupKey: string) => {
        if (!id || id === excludeThreadId) return;
        const list = perThread.get(id) ?? [];
        list.push({ line, dedupKey });
        perThread.set(id, list);
      };
      const sharedLines: { line: string; dedupKey: string }[] = [];
      if (changedSkills.includes("agent-team")) {
        sharedLines.push({
          line: team.tpl("Operating model changed", { path: skills.operatingModelPath ?? "" }),
          dedupKey: `skill:agent-team:${skills.hashes["agent-team"] ?? ""}`,
        });
      }
      if (changedSkills.includes("agent-team/bb") && skills.protocolsPath) {
        sharedLines.push({
          line: team.tpl("Instructions changed", { path: skills.protocolsPath }),
          dedupKey: `skill:agent-team/bb:${skills.hashes["agent-team/bb"] ?? ""}`,
        });
      }
      if (sharedLines.length > 0) {
        const targets = new Set<string>();
        if ((await persistentState(chiefThreadId).catch(() => "missing" as const)) !== "missing") targets.add(chiefThreadId as string);
        for (const sp of team.list().filter((x) => x.enabled && x.deskThreadId)) targets.add(sp.deskThreadId as string);
        for (const t of board.list({ status: ["running", "review", "needs_you", "ready"] })) {
          if (t.threadId && t.status !== "review") targets.add(t.threadId);
          if (t.reviewerThreadId) targets.add(t.reviewerThreadId);
        }
        // An open goal's persistent lead still takes team traffic while its unbriefed goal is Backlog.
        for (const goal of team.goals()) if (goal.leadThreadId && !team.flag(`goalStartLegacy:${goal.id}`)) targets.add(goal.leadThreadId);
        for (const id of targets) {
          for (const item of sharedLines) queue(id, item.line, item.dedupKey);
        }
      }
      for (const h of changedMembers) {
        const spec = team.get(h);
        const path = team.memberSkill(h)?.path;
        if (!spec || !path) continue;
        const targets = [spec.deskThreadId, ...board.list({ assignee: h }).filter((t) => t.status === "running" || t.status === "needs_you").map((t) => t.threadId)];
        const dedupKey = `skill:team-${h}:${skills.hashes[`team-${h}`] ?? ""}`;
        for (const id of targets) queue(id, `@${h}: ${team.tpl("Role changed", { path })}`, dedupKey);
      }
      // @critic checks changes to governing instructions only: AGENTS.md, agent-team, or team-critic.
      const criticWatchedSkills = new Set(["AGENTS.md", "agent-team", "agent-team/bb", "agent-team/user-facing", `team-${CRITIC}`]);
      for (const sk of changedSkills.filter((k) => criticWatchedSkills.has(k)))
        team.inboxPush(null, `SKILL CHANGED: ${sk}. ${team.tpl("Skill changed", { repo: skillsRepoPath(), skill: sk })}`, CRITIC);
      const userFacingChanged = changedSkills.includes("agent-team/user-facing") && skills.userFacingPath;
      if ((changedSkills.includes("team-chief-of-staff") && skills.chief) || userFacingChanged) {
        const path = [changedSkills.includes("team-chief-of-staff") ? skills.chief?.path : null, userFacingChanged ? skills.userFacingPath : null].filter(Boolean).join(" and ");
        const dedupKey = [
          changedSkills.includes("team-chief-of-staff") ? `team-chief-of-staff:${skills.hashes["team-chief-of-staff"] ?? ""}` : null,
          userFacingChanged ? `agent-team/user-facing:${skills.hashes["agent-team/user-facing"] ?? ""}` : null,
        ].filter(Boolean).join("|");
        queue(chiefThreadId, team.tpl("Role changed", { path }), `skill:${dedupKey}`);
      }
      // Goal leads run on team-goal-lead and the user-facing guide.
      if ((changedSkills.includes("team-goal-lead") && skills.lead) || userFacingChanged) {
        const path = [changedSkills.includes("team-goal-lead") ? skills.lead?.path : null, userFacingChanged ? skills.userFacingPath : null].filter(Boolean).join(" and ");
        const dedupKey = [
          changedSkills.includes("team-goal-lead") ? `team-goal-lead:${skills.hashes["team-goal-lead"] ?? ""}` : null,
          userFacingChanged ? `agent-team/user-facing:${skills.hashes["agent-team/user-facing"] ?? ""}` : null,
        ].filter(Boolean).join("|");
        for (const goal of team.goals(true)) {
          if (team.goalTakesMessages(goal)) queue(goal.leadThreadId, team.tpl("Role changed", { path }), `skill:${dedupKey}`);
        }
      }
      // Defer skill change notices to each live thread's next natural wake (deduplicated per skill content hash).
      let queuedCount = 0;
      for (const [id, items] of perThread) {
        const live = await board.threadState(id);
        if (!live || live.archived) continue;
        for (const { line, dedupKey } of items) {
          if (team.queueThreadUpdate(id, "skills", line, dedupKey)) queuedCount++;
        }
      }
      team.feedLog("skills", "team", `Team skills changed: ${changedSkills.join(", ")} (queued ${queuedCount} deferred update${queuedCount === 1 ? "" : "s"})`);
    }
    if (changedMembers.length) {
      changed();
      // New members get their desk at once.
      for (const h of changedMembers) {
        const s = team.get(h);
        if (s?.enabled && !s.deskThreadId && h !== "reviewer") void ensureDesk(h).catch((e) => bb.log.warn(`open @${h}: ${String(e)}`));
      }
    }
    return `Loaded ${skills.members.length} members${skills.chief ? " and the Chief" : ""}${skills.lead ? " and the goal lead role" : ""} from ${skills.dir}${changedSkills.length ? `; changed: ${changedSkills.join(", ")}` : ""}.`;
  }

  // ------------------------------------------------------------ flow map
  // The dashboard's flow map scans weeks of board history and the user's messages in
  // BB's prompt history. Build it at most once per FLOW_MAP_TTL_MS per window and share one
  // build between concurrent callers, so board changes and open tabs never trigger a recompute.
  // Prompt history comes only through BB's API (src/flow-history.ts): opening bb.db from the
  // plugin can exhaust the server process.
  const flowMapCache = new Map<number, { at: number; value: Promise<FlowMap> }>();
  function flowMap(windowHours: number | undefined): Promise<FlowMap> {
    const key = flowWindows(windowHours, 0).windowHours;
    const hit = flowMapCache.get(key);
    if (hit && Date.now() - hit.at < FLOW_MAP_TTL_MS) return hit.value;
    const value = (async () => {
      const now = Date.now();
      const { prevWindowStart } = flowWindows(key, now);
      const chief = team.str(CHIEF_KEY) ?? null;
      const [p, activeAutomations, history] = await Promise.all([
        providers(),
        liveActiveAutomations(),
        loadFlowHistory(bb.sdk as unknown as FlowHistorySdk, { since: prevWindowStart, until: now, chiefThreadId: chief }, (e) =>
          bb.log.warn(e),
        ),
      ]);
      return buildFlowMap(db, { now, windowHours: key, providers: p.list, activeAutomations, history });
    })();
    flowMapCache.set(key, { at: Date.now(), value });
    // A failed build is not kept, so the next call tries again.
    value.catch(() => {
      if (flowMapCache.get(key)?.value === value) flowMapCache.delete(key);
    });
    return value;
  }

  // ------------------------------------------------------------ lifecycle

  bb.events.on("thread.active", ({ thread }) => {
    if (health.isProbeThread(thread.id)) return;
    if (leadTakesTraffic(thread.id)) {
      preTurnAttention.set(thread.id, thread.latestAttentionAt);
      changed();
    } else if (frontThread(thread.id)) {
      // A mid-turn Chief or lead reads "running" (src/ui/attention-words.ts turnState): refresh the picture.
      changed();
    }
    return board.onThreadActive(thread.id);
  });
  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (!frontThread(thread.id)) return;
    changed();
    return refreshApprovalAnswers(thread.id);
  });
  // Remember committed prompts in case a live lookup temporarily fails.
  const jobPrompts = new Set<string>();
  async function hasJobPrompt(threadId: string): Promise<boolean> {
    // BB emits interaction.pending but no answer event. Check even after a
    // reload and while the same turn continues after an answer.
    try {
      const prompts = await bb.sdk.threads.interactions.list({ threadId });
      if (prompts.length) jobPrompts.add(threadId);
      else jobPrompts.delete(threadId);
    } catch {
      // Keep the last known answer until the next refresh or end of turn.
    }
    return jobPrompts.has(threadId);
  }
  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    jobPrompts.delete(thread.id);
    if (health.onIdle(thread.id, lastAssistantText)) return;
    // The turn ended: the Chief's or lead's word goes back to its task-based state.
    if (frontThread(thread.id)) changed();
    if (lastAssistantText?.trim() && frontThread(thread.id)) {
      await markApprovalShown(thread.id, lastAssistantText).catch(e => bb.log.warn(`approval question visibility: ${String(e)}`));
    }
    await clearQuietTurnUnread(thread).catch((e) => bb.log.warn(`quiet turn markRead: ${String(e)}`));
    const workerHit = board.forThread(thread.id);
    if (workerHit?.role === "worker") {
      await moveJobThread(workerHit.task.id).catch((e) => bb.log.warn(`move job ${workerHit.task.id}: ${String(e)}`));
    }
    const interruptState = workerHit && workerHit.role !== "reviewer" ? await board.turnInterruptState(thread.id) : null;
    const movedTo = !interruptState && workerHit && workerHit.role !== "reviewer" ? await movedThisTurn(thread.id) : null;
    await board.onThreadIdle(thread.id, lastAssistantText,
      movedTo ? { to: movedTo, pending: async () => (await movedThisTurn(thread.id)) !== null } : null,
      { interruptState });
    // A desk whose harness changed moves once it is idle.
    const h = team.handleForDesk(thread.id);
    if (h && team.deskStale(h)) await ensureDesk(h).catch((e) => bb.log.warn(`rotate @${h}: ${String(e)}`));
    await feedFrontTurn(thread.id).catch((e) => bb.log.warn(`critic feed: ${String(e)}`));
    const goal = team.goalForThread(thread.id);
    if (goal?.status === "open") {
      await refreshProgress(thread.id).catch((e) => bb.log.warn(`lead update: ${String(e)}`));
    }
    if (goal) await moveStaleLeads([goal]);
    if (thread.id === chiefThreadId && team.flag("chiefStale")) await ensureChief().catch((e) => bb.log.warn(`rotate chief: ${String(e)}`));
    if (h || leadTakesTraffic(thread.id)) changed();
  });
  bb.events.on("thread.failed", async ({ thread, error }) => {
    jobPrompts.delete(thread.id);
    if (health.onFailed(thread.id, error)) return;
    // A job whose turn failed with a setup-type error gets one check of its profile.
    const failedOn = board.harnessOfThread(thread.id);
    if (failedOn) void health.suspect(failedOn, typeof error === "string" ? error : String(error ?? ""))?.catch((e) => bb.log.warn(`health check ${failedOn}: ${String(e)}`));
    if (await isTeamSectionThread(thread)) {
      await clearQuietTurnUnread(thread).catch((e) => bb.log.warn(`team section markRead: ${String(e)}`));
    }
    return board.onThreadFailed(thread.id, error);
  });
  // Desks and the Chief are always open: an archived one is restored at
  // once, a deleted one is recreated. (A harness switch replaces a desk with a
  // new thread first, so its old thread is no longer a desk when archived.)
  bb.events.on("thread.archived", async ({ thread }) => {
    jobPrompts.delete(thread.id);
    preTurnAttention.delete(thread.id);
    const deskOf = team.handleForDesk(thread.id);
    const goal = team.goalForThread(thread.id);
    if (thread.id === chiefThreadId || goal?.status === "open" || (deskOf && team.get(deskOf)?.enabled)) {
      await bb.sdk.threads.unarchive({ threadId: thread.id }).catch((e) => bb.log.warn(`unarchive ${thread.id}: ${String(e)}`));
      changed();
      return;
    }
    team.clearPendingThreadUpdates(thread.id, false);
    return board.onThreadGone(thread.id, "archived");
  });
  bb.events.on("thread.deleted", async ({ thread }) => {
    jobPrompts.delete(thread.id);
    preTurnAttention.delete(thread.id);
    team.clearPendingThreadUpdates(thread.id, true);
    const h = team.handleForDesk(thread.id);
    if (h) {
      team.setDesk(h, null);
      await ensureDesk(h).catch((e) => bb.log.warn(`reopen @${h}: ${String(e)}`));
      return;
    }
    if (thread.id === chiefThreadId) {
      await ensureChief().catch((e) => bb.log.warn(`reopen chief: ${String(e)}`));
      return;
    }
    const goal = team.goalForThread(thread.id);
    if (goal?.status === "open") {
      await ensureGoalLead(goal.id).catch((e) => bb.log.warn(`reopen O-${goal.id}: ${String(e)}`));
      return;
    }
    return board.onThreadGone(thread.id, "deleted");
  });
  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    const i = interaction as unknown as {
      title?: string;
      kind?: string;
      type?: string;
      payload?: { reason?: string; subject?: { command?: string } };
    };
    const detail = i.payload?.subject?.command ?? i.payload?.reason ?? i.title ?? i.kind ?? i.type ?? "a pending question";
    const goal = team.goalForThread(thread.id);
    const desk = team.handleForDesk(thread.id);
    const who = goal ? `O-${goal.id} lead` : thread.id === chiefThreadId ? "Chief" : desk ? `@${desk} desk` : null;
    if (who) {
      const msg = `${who} is blocked on a provider permission prompt (${clip(detail, 240)}). Approve or unblock it so queued work and updates do not stall.`;
      notice(`${goal?.leadTitle ?? who} needs approval`, "Open the thread to respond.", null);
      team.feedLog("system", "question", msg, null, desk ?? null);
      if (criticOn() && desk !== CRITIC) {
        team.inboxPush(null, msg, CRITIC, true);
      }
      if (thread.id !== chiefThreadId) {
        team.inboxPush(null, msg, "chief");
        void flushMailbox("chief", true);
      }
      changed();
    }
    if (!who && board.forThread(thread.id)) {
      jobPrompts.add(thread.id);
      changed(); // Also refresh reviews after delivery, when the board job is done.
    }
    return board.onInteractionPending(thread.id, detail);
  });

  bb.background.service("dispatcher", {
    async start(signal) {
      await abortableSleep(Number(process.env.BB_TEAM_RECONCILE_DELAY_MS) || 5_000, signal);
      if (!signal.aborted) await moveStaleJobs().catch((e) => bb.log.warn(`move jobs: ${String(e)}`));
      if (!signal.aborted) await board.reconcile().catch((e) => bb.log.warn(`reconcile: ${String(e)}`));
      if (!signal.aborted) bb.log.info(await syncSkills(true).catch((e) => `skills: ${String(e)}`));
      if (!signal.aborted) await migrateNames().catch((e) => bb.log.warn(`rename: ${String(e)}`));
      if (!signal.aborted) await shortenTitles().catch((e) => bb.log.warn(`titles: ${String(e)}`));
      if (!signal.aborted) await migrateLeadNames().catch((e) => bb.log.warn(`lead names: ${String(e)}`));
      if (!signal.aborted) await openAllDesks();
      if (!signal.aborted) await openGoalThreads();
      if (!signal.aborted) await clearTeamSectionUnread().catch((e) => bb.log.warn(`clear team section unread: ${String(e)}`));
      let tick = 0;
      while (!signal.aborted) {
        await board.dispatch().catch((e) => bb.log.warn(`dispatch: ${String(e)}`));
        if (tick % 10 === 0) await board.chase().catch((e) => bb.log.warn(`chase: ${String(e)}`));
        if (tick % 10 === 5) {
          await openAllDesks();
          await openGoalThreads();
          await clearTeamSectionUnread().catch((e) => bb.log.warn(`clear team section unread: ${String(e)}`));
        }
        if (tick % 5 === 0) await board.sweepFinished().catch((e) => bb.log.warn(`sweep: ${String(e)}`));
        if (tick % 2 === 1) await syncSkills(true).catch((e) => bb.log.warn(`skills: ${String(e)}`));
        if (tick % 60 === 20) criticSweep();
        tick++;
        await abortableSleep(60_000, signal);
      }
    },
  });

  // No periodic checks: each poll compares setup fingerprints (local reads) and checks only a
  // profile whose current setup has no check yet, plus the retry/recheck of a failing one.
  bb.background.service("harness-health", {
    async start(signal) {
      if (!health.enabled) return;
      while (!signal.aborted) {
        await ensureDefaults().catch((e) => bb.log.warn(String(e)));
        if (Date.now() - setupVersionsAt >= health.timings.versionsMs) await refreshSetupVersions().catch((e) => bb.log.warn(`setup versions: ${String(e)}`));
        await health.sweep(signal).catch((e) => bb.log.warn(`harness health: ${String(e)}`));
        await abortableSleep(health.timings.setupPollMs, signal);
      }
    },
  });

  bb.background.service("watcher", {
    async start(signal) {
      while (!signal.aborted) {
        const due = watches.dueIds();
        await Promise.all(due.map((id) => watches.check(id, signal).catch((e) => bb.log.warn(`watch ${id}: ${String(e)}`))));
        await watches.sweepOverdue().catch((e) => bb.log.warn(`overdue sweep: ${String(e)}`));
        await abortableSleep(30_000, signal);
      }
    },
  });

  team.onUrgent = (recipient) => void flushMailbox(recipient, recipient !== CRITIC);

  bb.background.service("mailboxes", {
    async start(signal) {
      while (!signal.aborted) {
        for (const r of team.inboxRecipients()) await flushMailbox(r);
        await abortableSleep(15_000, signal);
      }
    },
  });

  /** One time: shorten sidebar titles of desks (@handle) and open job threads (their task name). */
  async function shortenTitles() {
    if (team.flag("shortTitles")) return;
    for (const s of team.list())
      if (s.deskThreadId) await bb.sdk.threads.update({ threadId: s.deskThreadId, title: `@${s.handle}` }).catch(() => undefined);
    for (const t of board.list({ status: ["backlog", "ready", "running", "needs_you", "review"] })) {
      const base = t.kind === "goal" && t.goalId !== null ? team.goalById(t.goalId).leadTitle : t.id;
      const workerTitle = t.kind === "goal" && t.goalId !== null ? base : t.kind === "goal" ? `lead · ${base}` : base;
      const reviewTitle = `review · ${base}`;
      if (t.threadId && findInternalIds(workerTitle).length === 0) await bb.sdk.threads.update({ threadId: t.threadId, title: workerTitle }).catch(() => undefined);
      if (t.reviewerThreadId && findInternalIds(reviewTitle).length === 0) await bb.sdk.threads.update({ threadId: t.reviewerThreadId, title: reviewTitle }).catch(() => undefined);
    }
    team.setFlag("shortTitles", true);
  }

  /** One time: give legacy T-n / G-n tasks readable names and tell working agents the mapping. */
  async function migrateNames() {
    if (team.flag("namesMigrated")) return;
    const legacy = board.list({ includeArchived: true }).filter((t) => /^[TG]-\d+$/.test(t.id));
    const moved: string[] = [];
    for (const t of legacy) {
      try {
        const n = await board.rename(t.id, nameFromTitle(t.title), "system");
        if (t.status !== "done" && t.status !== "cancelled") moved.push(`${t.id} → ${n.id}`);
      } catch (e) {
        // A task busy starting keeps its old id this time; the next load renames it.
        bb.log.warn(`rename ${t.id}: ${String(e)}`);
        return;
      }
    }
    team.setFlag("namesMigrated", true);
    if (moved.length)
      await broadcast(`Tasks now have readable names instead of numbers; old ids still work. Use the new names from now on: ${moved.join(", ")}.`, "system");
  }

  async function openAllDesks() {
    for (const s of team.list().filter((x) => x.enabled && x.handle !== "reviewer")) await ensureDesk(s.handle).catch((e) => bb.log.warn(`open @${s.handle}: ${String(e)}`));
  }

  // ------------------------------------------------------------ agent context

  // Standing instructions per role, from the thread's plugin metadata (seeded
  // at spawn, so present on the first configuration pass and kept through
  // compaction). Every harness gets the same text. Values are validated.
  bb.agents.configure((context) => {
    const md = context.pluginMetadata as Record<string, unknown>;
    const role = md.role;
    const taskId = typeof md.taskId === "string" && (/^[TG]-\d+$/.test(md.taskId) || NAME_RE.test(md.taskId)) ? md.taskId : null;
    const handle = typeof md.handle === "string" && /^[a-z][a-z0-9-]{1,23}$/.test(md.handle) ? md.handle : null;
    let instructions: string | null = null;
    if (role === "chief") instructions = team.chiefInstructions();
    else if (role === "relay") instructions = team.tpl("Board relay");
    else if (role === "agent" && handle) {
      const spec = team.get(handle);
      if (spec) instructions = team.deskInstructions(spec);
    } else if (role === "coordinator") {
      const live = team.goalForThread(context.thread.id)?.planTaskId;
      const t = (live ? board.get(live) : null) ?? (taskId ? board.get(taskId) : null);
      if (t) instructions = board.coordinatorInstructions(t);
    } else if (taskId) {
      const t = board.get(taskId);
      if (t) {
        if (role === "reviewer") instructions = board.reviewerInstructions(t);
        else if (role === "worker") instructions = board.workerInstructions(t);
      }
    }
    return { tools: [], skills: [SKILL_NAME], ...(instructions ? { instructions } : {}) };
  });

  // ------------------------------------------------------------ views

  async function agentCard(handle: string | null, tasks: Task[], activity: ReturnType<Team["feed"]>): Promise<AgentCard> {
    const spec = handle ? team.require(handle) : null;
    const threadId = spec ? spec.deskThreadId : chiefThreadId;
    const live = threadId ? await board.threadState(threadId) : null;
    const jobs = spec
      ? tasks.filter((t) => t.assignee === spec.handle && t.status !== "done" && t.status !== "cancelled")
          .map((t) => ({ id: t.id, title: t.title, status: t.status }))
      : [];
    const feed = activity.find((f) => (spec ? f.handle === spec.handle : f.actor.startsWith("chief")));
    const approvals = team
      .approvals(false)
      .filter((a) => (spec ? a.requester === `@${spec.handle}` || (a.taskId !== null && board.get(a.taskId)?.assignee === spec.handle) : true));
    const harness = spec ? spec.harness : team.roleHarness("chief");
    const effectiveHarness = spec ? team.effectiveDeskHarness(spec) : team.effectiveChiefHarness();
    return {
      handle: spec?.handle ?? "chief",
      name: spec?.name ?? "Chief",
      mission: spec?.mission ?? "Your single point of contact: routes requests, runs the team, brings you only results and decisions.",
      enabled: spec?.enabled ?? true,
      harness,
      harnessLabel: team.harnessLabel(effectiveHarness),
      threadId: live && !live.archived ? (threadId as string) : null,
      threadStatus: live && !live.archived ? live.status : null,
      lastActiveAt: live?.updatedAt ?? null,
      focus: feed ? clip(feed.text.replace(/\s+/g, " "), 200) : null,
      jobs,
      pendingApprovals: approvals.length,
      memoryLines: spec?.memory.trim() ? spec.memory.trim().split("\n").length : 0,
    };
  }

  async function agentsView(includeIdle: boolean): Promise<AgentRow[]> {
    const pid = await projectId();
    const threads = await bb.sdk.threads.list({ ...(pid ? { projectId: pid } : {}), archived: false, limit: 200 });
    const rows: AgentRow[] = [];
    for (const t of threads) {
      if (!includeIdle && t.status !== "active" && t.status !== "starting" && t.status !== "error") continue;
      const c = caller(t.id);
      rows.push({
        threadId: t.id,
        title: t.title || t.titleFallback || t.id,
        status: t.status,
        providerId: t.providerId ?? null,
        updatedAt: t.updatedAt,
        createdAt: t.createdAt,
        taskId: "task" in c ? c.task.id : null,
        role: c.kind === "user" || c.kind === "automation" || c.kind === "agent" ? null : c.kind === "desk" ? `@${c.handle}` : c.kind,
        queued: (t as { queuedMessageCount?: number }).queuedMessageCount ?? 0,
        parentThreadId: t.parentThreadId ?? null,
      });
    }
    const rank = (r: AgentRow) => (r.role === "chief" ? -2 : r.role?.startsWith("@") ? -1 : r.status === "active" || r.status === "starting" ? 0 : r.status === "error" ? 1 : 2);
    return rows.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
  }

  function progressLine(g: ReturnType<Team["goalProgress"]>[number]) {
    const next = g.active ? `next due ${pt(g.nextDueAt)}` : "no update due: no running job except ones waiting on the user, or on user hold";
    return `last update ${g.lastUpdateAt == null ? "none yet" : pt(g.lastUpdateAt)} · ${next}`
      + ` · every ${minutes(g.cadenceMinutes * 60_000)} by day, 4 h overnight`
      + (g.active && g.nextDueAt <= Date.now() ? " · overdue" : "");
  }

  /** The live picture the Chief reads at the start of a turn. */
  async function statusText(progress: ReturnType<Team["goalProgress"]>): Promise<string> {
    const tasks = board.list({});
    const by = (s: TaskStatus) => tasks.filter((t) => t.status === s);
    const who = (t: Task) => (t.assignee ? ` @${t.assignee}` : "");
    const sc = (team.str("skillsChangedAt") ?? "").split("|");
    const skillsNote = sc[0] ? `\nTeam instructions last changed ${pt(Number(sc[0]))} (${sc[1] ?? ""}); re-read the ones for your role if that is after you last read them.` : "";
    const lines: string[] = [`Team at ${pt(Date.now())}: ${board.runningCount()} agents working (queued jobs start as their member\'s limit of jobs at once allows).${skillsNote}`];
    const approvals = team.approvals(false);
    if (approvals.length) lines.push("", `PENDING APPROVALS (${approvals.length}):`, ...approvals.map((a) => `- A-${a.id} ${a.requester}${a.taskId ? ` (${a.taskId})` : ""}: ${a.action}`));
    const agentLines: string[] = [];
    for (const s of team.list().filter((x) => x.enabled)) {
      const live = s.deskThreadId ? await board.threadState(s.deskThreadId) : null;
      const desk = !live || live.archived ? "desk closed" : live.status === "active" ? "working" : live.status;
      agentLines.push(`- @${s.handle} [${desk}] ${s.running}/${s.maxParallel} jobs running · ${team.harnessLabel(team.effectiveDeskHarness(s))}`);
    }
    lines.push("", "Agents:", ...agentLines);
    const section = (title: string, list: Task[], fmt: (t: Task) => string) => {
      if (list.length === 0) return;
      lines.push("", `${title} (${list.length}):`, ...list.map((t) => `- ${t.id}${who(t)} ${clip(t.title, 90)}${fmt(t)}`));
    };
    const blocked = by("needs_you");
    const reason = (t: Task) => t.attention ? `\n    ${clip(t.attention, 300)}` : "";
    section(FOLLOW_UP_LABEL, blocked.filter((t) => t.awaitingFollowUp), reason);
    section("Jobs needing attention", blocked.filter((t) => !t.awaitingFollowUp), reason);
    const harnessTag = (t: Task) => {
      if (!t.workerHarness && !t.pendingHarness) return "";
      if (t.workerHarness && t.pendingHarness) {
        return t.pendingHarness === t.workerHarness
          ? ` [${t.workerHarness} (updating when idle)]`
          : ` [${t.workerHarness} → ${t.pendingHarness} when idle]`;
      }
      return t.workerHarness ? ` [${t.workerHarness}]` : ` [→ ${t.pendingHarness} when idle]`;
    };
    section("In review", by("review"), (t) => ` — ${reviewLabel(t)}${harnessTag(t)}${t.reviewMode === "human" ? " (the USER decides)" : ""}`);
    section("Running", by("running"), (t) => `${harnessTag(t)}${t.waitingOn ? ` — waiting on ${t.waitingOn}` : t.startedAt ? ` — ${minutes(Date.now() - t.startedAt)}` : ""}${t.kind === "task" ? `\n    ${eta.estimate(t).text}` : ""}`);
    section("Queued", by("ready"), (t) => `${t.blockedBy.length ? ` — after ${t.blockedBy.join(", ")}` : ""}${t.kind === "task" ? `\n    ${eta.estimate(t).text}` : ""}`);
    section("Backlog", by("backlog").slice(0, 15), () => "");
    const done = tasks.filter((t) => t.status === "done" && t.finishedAt && Date.now() - t.finishedAt < 24 * 3600_000);
    section("Done in the last 24 h", done, (t) => (t.summary ? `\n    ${clip(t.summary, 200)}` : ""));
    const queued = team.inboxRecipients().map((r) => `${r} ${team.inboxPeek(r).count}`);
    if (queued.length) lines.push(`Undelivered mailbox lines: ${queued.join(", ")}.`);
    const concerns = team.concerns();
    if (concerns.length)
      lines.push("", `OPEN CONCERNS from @critic (${concerns.length}):`, ...concerns.map((c) => `- C-${c.id} on ${c.about}${c.serious ? " (serious)" : ""}${c.forUser ? " (for the USER)" : ""}: ${clip(c.text, 220)}`));
    const goals = team.goals();
    if (goals.length) lines.push("", `The user's open goals (${goals.length}):`, ...goals.map((o) => {
      const schedule = progress.find((g) => g.id === o.id);
      const hold = o.userHoldReason ? `\n    User hold: ${clip(o.userHoldReason, 200)}` : "";
      const wait = o.leadWaitReason ? `\n    Lead wait: ${clip(o.leadWaitReason, 200)}` : "";
      return `- O-${o.id}: ${clip(o.text, 200)}${hold}${wait}` + (schedule ? `\n    ${progressLine(schedule)}` : "");
    }));
    lines.push(
      `Harnesses: user-facing (Chief ${team.harnessLabel(team.effectiveChiefHarness())}; leads ${team.harnessLabel(team.effectiveLeadHarness())}, desks ${team.harnessLabel(team.effectiveDeskHarness({ harness: null }))}); job tiers ${team.levelsLabel()}; critic reviews at their job's tier.`,
    );
    return lines.join("\n");
  }

  /**
   * Deliver a team update to every live team thread (the chief, each desk, and
   * every working job, reviewer and lead). Routine updates are queued onto each
   * thread's next natural wake (deduplicated per thread); urgent updates (STOP
   * or marked --urgent) wake live threads at once, still skipping duplicates.
   */
  async function broadcast(text: string, by: string, excludeThreadId?: string, opts: { urgent?: boolean; dedupKey?: string } = {}): Promise<{ sent: number; queued: number; urgent: boolean }> {
    const wakeNow = Boolean(opts.urgent) || isUrgentBroadcast(text);
    const targets = new Set<string>();
    // The Chief gets team updates hidden from the user (board.send labels them).
    if ((await persistentState(chiefThreadId).catch(() => "missing" as const)) !== "missing") targets.add(chiefThreadId as string);
    for (const sp of team.list().filter((x) => x.enabled && x.deskThreadId)) targets.add(sp.deskThreadId as string);
    for (const t of board.list({ status: ["running", "review", "needs_you", "ready"] })) {
      if (t.threadId) targets.add(t.threadId);
      if (t.reviewerThreadId) targets.add(t.reviewerThreadId);
    }
    for (const goal of team.goals()) if (goal.leadThreadId && !team.flag(`goalStartLegacy:${goal.id}`)) targets.add(goal.leadThreadId);
    if (excludeThreadId) targets.delete(excludeThreadId);
    let sent = 0;
    let queued = 0;
    for (const id of targets) {
      const live = await board.threadState(id);
      if (!live || live.archived) continue;
      if (!wakeNow) {
        if (team.queueThreadUpdate(id, by, text, opts.dedupKey)) queued++;
        continue;
      }
      if (team.hasReceivedThreadUpdate(id, text, opts.dedupKey)) continue;
      try {
        const workerHit = board.forThread(id);
        const cont = workerHit?.role === "worker" && workerHit.task.status === "running"
          ? "\nKeep working on your job right after reading this—do not end your turn with only an acknowledgement; finish with `bb bbot done`, `bb bbot watch`, or `bb bbot block`."
          : "";
        await board.send(id, `[team update from ${by}] ${text}
${team.tpl("Team update")}${cont}`);
        team.markThreadUpdateDelivered(id, by, text, opts.dedupKey);
        sent++;
      } catch (e) {
        bb.log.warn(`broadcast ${id}: ${String(e)}`);
      }
    }
    team.feedLog(by, "broadcast", wakeNow ? `${text} (sent urgently to ${sent} threads)` : `${text} (queued for ${queued} threads on next wake)`);
    changed();
    return { sent, queued, urgent: wakeNow };
  }

  async function addRule(text: string, by: string, excludeThreadId?: string, opts: { urgent?: boolean } = {}): Promise<{ id: number; sent: number; queued: number; urgent: boolean }> {
    const id = team.addRule(text, by);
    team.feedLog(by, "rule", `B-${id}: ${text}`);
    const urgent = Boolean(opts.urgent) || isUrgentBroadcast(text);
    const res = await broadcast(
      `New rule from the user, B-${id} (held here until it is filed in the skills or AGENTS.md): ${text}`,
      by,
      excludeThreadId,
      { urgent, dedupKey: `rule:B-${id}:${updateTextHash(text)}` },
    );
    return { id, ...res };
  }

  async function retireSpecialist(handle: string) {
    const s = team.get(handle);
    if (!s) return;
    // Desks are never closed; a disabled member simply gets no new work.
  }

  const FALLBACK_REASONING_LEVELS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode"]);

  function resolveHarnessTarget(target: string): {
    kind: "level" | "role" | "specialist";
    canonical: string;
    display: string;
    currentProfile: string | null;
    beforeLabel: string;
  } {
    const t = target.trim().replace(/^@/, "").toLowerCase();
    const level = toLevel(t);
    if (level) {
      if (level === "standard") {
        const pool = team.standardPool();
        return {
          kind: "level",
          canonical: "standard",
          display: "standard",
          currentProfile: pool.length === 1 ? (pool[0] ?? null) : null,
          beforeLabel: pool.length ? `pool[${pool.join(", ")}]` : `${team.harnessLabel(null)} (team default)`,
        };
      }
      const cur = team.levelHarness(level);
      return {
        kind: "level",
        canonical: level,
        display: level,
        currentProfile: cur,
        beforeLabel: cur ? team.harnessLabel(cur) : `${team.harnessLabel(null)} (team default)`,
      };
    }
    if (t === "reviewer") throw new PluginCliError("Reviews use their job's tier. Configure light, standard or hard.", { code: "invalid_value" });
    if ((HARNESS_ROLES as readonly string[]).includes(t)) {
      const role = t as HarnessRole;
      const cur = team.roleHarness(role);
      const eff =
        role === "chief"
          ? team.effectiveChiefHarness()
          : role === "leads"
            ? team.effectiveLeadHarness()
            : role === "desks"
              ? (cur ?? team.roleHarness("user-facing") ?? team.roleHarness("default"))
              : cur;
      return {
        kind: "role",
        canonical: role,
        display: role,
        currentProfile: cur,
        beforeLabel: cur ? team.harnessLabel(cur) : `${team.harnessLabel(eff)} (inherited)`,
      };
    }
    const spec = team.require(t);
    return {
      kind: "specialist",
      canonical: spec.handle,
      display: `@${spec.handle}`,
      currentProfile: spec.harness,
      beforeLabel: spec.harness ? team.harnessLabel(spec.harness) : `${team.harnessLabel(team.effectiveDeskHarness(spec))} (inherited)`,
    };
  }

  async function harnessModels(pid: string) {
    const p = await providers();
    if (p.list.length > 0 && !p.ids.has(pid)) {
      throw new PluginCliError(`Unknown or unavailable provider "${pid}". Available: ${p.list.map((x) => x.id).join(", ")}.`, { code: "invalid_value" });
    }
    let res: Awaited<ReturnType<typeof bb.sdk.providers.models>>;
    try {
      const proj = await projectId();
      res = await bb.sdk.providers.models({ providerId: pid, ...(proj ? { projectId: proj } : {}) });
    } catch (e) {
      throw new PluginCliError(`Could not load models for "${pid}": ${e instanceof Error ? e.message : String(e)}`, { code: "provider_error" });
    }
    if (res.modelLoadError) {
      throw new PluginCliError(`Could not load models for "${pid}": ${res.modelLoadError.detail ?? res.modelLoadError.code}`, { code: "provider_error" });
    }
    return [...res.models, ...(res.selectedOnlyModels ?? [])];
  }

  /** Validate provider, model and reasoning against `bb provider models <id>`. */
  async function validateHarnessSpec(providerId: string, model: string, reasoning: string): Promise<{ providerId: string; model: string; reasoningLevel: string }> {
    const pid = providerId.trim();
    const m = model.trim();
    const r = reasoning.trim().toLowerCase();
    const allModels = await harnessModels(pid);
    const found = allModels.find((entry) => entry.id === m || entry.model === m);
    if (!found) {
      const sample = allModels.length > 0 && allModels.length <= 12 ? ` Available: ${allModels.map((entry) => entry.id).join(", ")}.` : "";
      throw new PluginCliError(`Unknown model "${m}" for provider "${pid}".${sample} Run \`bb provider models ${pid}\`.`, { code: "invalid_value" });
    }
    const supported = found.supportedReasoningEfforts.map((entry) => entry.reasoningEffort.toLowerCase());
    if (supported.length > 0) {
      if (!supported.includes(r)) {
        throw new PluginCliError(`Unsupported reasoning "${reasoning}" for ${pid}/${found.id}. Supported: ${supported.join(", ")}.`, { code: "invalid_value" });
      }
    } else {
      const def = found.defaultReasoningEffort?.toLowerCase();
      if (!FALLBACK_REASONING_LEVELS.has(r) && (!def || r !== def)) {
        throw new PluginCliError(`Unsupported reasoning "${reasoning}" for ${pid}/${found.id}. Expected one of: ${[...FALLBACK_REASONING_LEVELS].join(", ")}.`, { code: "invalid_value" });
      }
    }
    return { providerId: pid, model: found.id, reasoningLevel: r };
  }

  async function ensureProfile(providerId: string, model: string, reasoning: string, prefer?: string | null, note?: string) {
    const spec = await validateHarnessSpec(providerId, model, reasoning);
    const existing = team.findHarness(spec.providerId, spec.model, spec.reasoningLevel, prefer);
    if (existing) return { profile: existing, created: false };
    const name = team.suggestHarnessName(spec.providerId, spec.model, spec.reasoningLevel);
    const saved = team.saveHarness({
      name,
      providerId: spec.providerId,
      model: spec.model,
      reasoningLevel: spec.reasoningLevel,
      note: note ?? null,
    });
    return { profile: saved, created: true };
  }

  async function setHarness(
    positionals: { target: string; provider?: string; model?: string; reasoning?: string },
    options: { add?: boolean; remove?: boolean; pool?: string; note?: string },
    by: string,
  ) {
    const target = resolveHarnessTarget(positionals.target);

    if (options.pool !== undefined || options.add || options.remove) {
      if (target.canonical !== "standard") {
        throw new PluginCliError("--add, --remove and --pool apply only to the standard tier.", { code: "invalid_value" });
      }
      // Validate before reading the pool so concurrent additions aren't lost.
      let addition;
      if (options.add) {
        if (!positionals.provider || !positionals.model || !positionals.reasoning) {
          throw new PluginCliError("Usage: `bb bbot harness set standard --add <provider> <model> <reasoning>`.", { code: "missing_required" });
        }
        addition = await ensureProfile(positionals.provider, positionals.model, positionals.reasoning, target.currentProfile, options.note);
      }
      const beforePool = team.standardPool();
      const beforeStr = beforePool.length ? `pool[${beforePool.join(", ")}]` : "empty";
      let afterPool: string[];
      let detail: string;
      let profileName: string | null = null;
      let created = false;
      if (options.pool !== undefined) {
        const names = list(options.pool);
        afterPool = team.setStandardPool(names);
        detail = "set pool";
      } else if (addition) {
        profileName = addition.profile.name;
        created = addition.created;
        const already = beforePool.includes(addition.profile.name);
        afterPool = team.setStandardPool([...beforePool, addition.profile.name]);
        detail = created
          ? `created profile ${addition.profile.name}, added to pool`
          : already
            ? `reused profile ${addition.profile.name}, already in pool`
            : `reused profile ${addition.profile.name}, added to pool`;
      } else {
        // --remove: accepts either <profile> or <provider> <model> <reasoning>
        let toRemove: string | null = null;
        if (positionals.provider && !positionals.model && !positionals.reasoning) {
          toRemove = positionals.provider.trim();
        } else if (positionals.provider && positionals.model && positionals.reasoning) {
          const found = team.findHarness(positionals.provider.trim(), positionals.model.trim(), positionals.reasoning.trim().toLowerCase());
          if (!found) {
            throw new PluginCliError(`No profile matches ${positionals.provider}/${positionals.model}/${positionals.reasoning}.`, { code: "not_found" });
          }
          toRemove = found.name;
        } else {
          throw new PluginCliError("Usage: `bb bbot harness set standard --remove <profile>` or `--remove <provider> <model> <reasoning>`.", { code: "missing_required" });
        }
        if (!beforePool.includes(toRemove)) {
          throw new PluginCliError(`Profile "${toRemove}" is not in the standard pool (${beforePool.join(", ")}).`, { code: "not_found" });
        }
        const nextPool = beforePool.filter((n) => n !== toRemove);
        if (!nextPool.length) {
          throw new PluginCliError("Cannot remove the last profile from the standard pool; add another first.", { code: "invalid_value" });
        }
        profileName = toRemove;
        afterPool = team.setStandardPool(nextPool);
        detail = `removed ${toRemove} (profile kept for rollback)`;
      }
      const jm = await moveStaleJobs((job) => !job.harness && !team.get(job.assignee)?.harness && (job.level ?? "standard") === "standard");
      team.feedLog(by, "harness", `standard pool → ${afterPool.join(", ")}`);
      changed();
      const afterStr = `pool[${afterPool.join(", ")}]`;
      const line = `standard: ${beforeStr} → ${afterStr} (${detail})`;
      const jobNote = formatJobMoves(jm);
      return {
        value: { target: "standard", pool: afterPool, profile: profileName, created, before: beforeStr, after: afterStr, liveJobs: jm },
        text: jobNote ? `${line}\n${jobNote}` : line,
      };
    }

    if (!positionals.provider || !positionals.model || !positionals.reasoning) {
      throw new PluginCliError("Usage: `bb bbot harness set <target> <provider> <model> <reasoning>`.", { code: "missing_required" });
    }
    const { profile, created } = await ensureProfile(positionals.provider, positionals.model, positionals.reasoning, target.currentProfile, options.note);
    const unchanged = target.currentProfile === profile.name;
    const moveNote = await assignHarness(target.canonical, profile.name, by);
    const afterLabel = target.canonical === "standard" ? `pool[${profile.name}]` : team.harnessLabel(profile.name);
    const detail = created
      ? `created profile ${profile.name}`
      : unchanged
        ? `reused profile ${profile.name}, unchanged`
        : `reused profile ${profile.name}`;
    const line = `${target.display}: ${target.beforeLabel} → ${afterLabel} (${detail})`;
    const hasLevelJobNote = target.kind === "level" && /(?:Moved in place:|Queued in-place move|Recorded only)/.test(moveNote);
    const text = !unchanged && (target.kind !== "level" || hasLevelJobNote) ? `${line}\n${moveNote}` : line;
    return {
      value: {
        target: target.canonical,
        profile: profile.name,
        created,
        unchanged,
        before: target.beforeLabel,
        after: afterLabel,
      },
      text,
    };
  }

  /** Point a role or specialist at a harness; persistent threads move to it. */
  async function assignHarness(target: string, harness: string | null, by: string): Promise<string> {
    const t = target.trim().replace(/^@/, "").toLowerCase();
    if (harness) team.requireHarness(harness);
    const level = toLevel(t);
    if (!harness && (level || t === "user-facing" || t === "default")) {
      throw new Error(`Cannot clear ${t}. Pick a replacement profile.`);
    }
    if (level) {
      team.setLevelHarness(level, harness);
      team.feedLog(by, "harness", `tier ${level} → ${harness ?? "default"}`);
      const jm = await moveStaleJobs((job) => !job.harness && !team.get(job.assignee)?.harness && (job.level ?? "standard") === level);
      changed();
      const jobNote = formatJobMoves(jm);
      return `New ${level}-tier jobs now run on ${team.harnessLabel(harness)}.${jobNote ? ` ${jobNote}` : ""}`;
    }
    if (t === "reviewer") throw new Error("Reviews use their job's tier. Configure light, standard or hard.");
    if ((HARNESS_ROLES as readonly string[]).includes(t)) {
      const role = t as HarnessRole;
      team.setRoleHarness(role, harness);
      team.feedLog(by, "harness", `${role} → ${harness ?? "inherited"}`);
      changed();
      if ((role === "chief" || role === "user-facing" || role === "default") && chiefThreadId && team.flag("chiefStale")) {
        // Moves now if idle, otherwise when its current turn ends.
        void ensureChief().catch((e) => bb.log.warn(`rotate chief: ${String(e)}`));
        if (role === "chief")
          return `The Chief moves to ${team.harnessLabel(harness)} when its current turn ends: a new pinned thread with a handoff; the old one is archived.`;
      }
      if (role === "leads" || role === "user-facing" || role === "default") await moveStaleLeads();
      if (role === "user-facing" || role === "desks" || role === "default") {
        // Move idle stale desks right away; active desks move when their current turn ends.
        for (const s of team.list().filter((x) => x.enabled && x.deskThreadId && team.deskStale(x.handle))) {
          const live = await board.threadState(s.deskThreadId as string);
          if (live && !live.archived && live.status !== "active" && live.status !== "starting") {
            void ensureDesk(s.handle).catch((e) => bb.log.warn(`rotate desk @${s.handle}: ${String(e)}`));
          }
        }
      }
      if (role === "user-facing")
        return `User-facing now uses ${team.harnessLabel(harness)}. Leads and desks that inherit it move when idle with no messages queued.`;
      if (role === "leads")
        return `Goal leads now use ${team.harnessLabel(team.effectiveLeadHarness())}. Existing leads move when idle with no messages queued.`;
      if (role === "desks")
        return `Member desks without their own harness now use ${team.harnessLabel(harness)}. Idle desks move now; active desks move when idle.`;
      return role === "default"
        ? `The team fallback default is now ${team.harnessLabel(harness)}.`
        : `The Chief now uses ${team.harnessLabel(harness)}; it moves when its current turn ends.`;
    }
    const spec = team.require(t);
    team.setSpecialistHarness(spec.handle, harness);
    team.feedLog(by, "harness", `@${spec.handle} → ${harness ?? "user-facing"}`, null, spec.handle);
    const live = spec.deskThreadId ? await board.threadState(spec.deskThreadId) : null;
    if (live && !live.archived && live.status !== "active" && live.status !== "starting") await ensureDesk(spec.handle);
    const jm = await moveStaleJobs((job) => !job.harness && job.assignee === spec.handle);
    changed();
    const jobNote = formatJobMoves(jm);
    return `@${spec.handle} now uses ${team.harnessLabel(team.effectiveDeskHarness(team.require(spec.handle)))}. Its desk moves to a new thread on it (now if idle, otherwise when its turn ends) and keeps its memory.${jobNote ? ` ${jobNote}` : ""}`;
  }

  // ------------------------------------------------------------ RPC (the dashboard)

  const defaultReviewFor = (assignee: string | null | undefined): ReviewMode => team.get(assignee)?.reviewMode ?? "agent";

  // ---------------------------------------------------------------- attention
  // One picture of what needs the user, what runs and when it finishes, and what is stuck, for
  // the sidebar status line, goal strips and the home card. Many panes ask at
  // once after each change signal, so answers are shared for a moment.
  const ATTENTION_TTL_MS = 2_000;

  /**
   * Reviewed questions shown to the user and not answered or closed since. Answered means recorded
   * by the Chief or lead (`bb bbot pause answered`), never inferred from a later user post.
   */
  async function openDecisions(now: number, goalsByLead: Map<string, { status: string }>, openTaskIds: Set<string>) {
    const shown = db.prepare(`SELECT id, thread_id, task_id, action, shown_at FROM pause_reviews
      WHERE kind = 'decision' AND shown_at IS NOT NULL AND answered_at IS NULL AND thread_id IS NOT NULL`)
      .all() as { id: number; thread_id: string; task_id: string | null; action: string; shown_at: number }[];
    const open: AttentionInput["decisions"] = [];
    await Promise.all(shown.map(async (p) => {
      if (p.task_id && !openTaskIds.has(p.task_id)) return;
      const goal = goalsByLead.get(p.thread_id);
      if (goal && goal.status !== "open") return;
      const cached = decisionState.get(p.id);
      if (cached && Math.abs(now - cached.at) <= 30_000) {
        if (cached.state === "closed") return;
        open.push({ id: p.id, threadId: p.thread_id, taskId: p.task_id, text: p.action, shownAt: p.shown_at });
        return;
      }
      const live = await board.threadState(p.thread_id);
      if (!live || live.archived) {
        decisionState.set(p.id, { at: now, state: "closed" });
        return;
      }
      decisionState.set(p.id, { at: now, state: "open" });
      open.push({ id: p.id, threadId: p.thread_id, taskId: p.task_id, text: p.action, shownAt: p.shown_at });
    }));
    return open;
  }

  // A review or the recording of a reply is team activity. Only a visible,
  // unanswered question in openDecisions/pendingApprovalQuestions needs the user.
  function pendingSteps() {
    const jobs = new Set<string>();
    const threads = new Set<string>();
    const rows = db.prepare(`SELECT task_id, thread_id FROM pause_reviews
        WHERE verdict IS NULL OR wake IS NOT NULL
      UNION ALL SELECT task_id, requester_thread_id FROM approvals WHERE status = 'pending'`)
      .all() as { task_id: string | null; thread_id: string | null }[];
    for (const row of rows) {
      if (row.task_id) jobs.add(row.task_id);
      if (row.thread_id) threads.add(row.thread_id);
    }
    return { jobs, threads };
  }

  async function computeAttention(): Promise<Attention> {
    const now = Date.now();
    await refreshApprovalAnswers();
    const shown = new Map(pendingApprovalQuestions().map((q) => [q.approval_id, q]));
    const approvals = team.approvals(false).flatMap((a) => {
      const q = shown.get(a.id);
      return q ? [{ id: a.id, taskId: a.taskId, createdAt: a.createdAt, question: { text: q.question, threadId: q.thread_id } }] : [];
    });
    const goals = team.goals(true);
    const goalsByLead = new Map(goals.filter((g) => g.leadThreadId).map((g) => [g.leadThreadId as string, g]));
    const threadStatus: Record<string, string | null> = {};
    const threadUpdatedAt: Record<string, number> = {};
    const fronts = [chiefThreadId, ...goals.filter((g) => g.status === "open").map((g) => g.leadThreadId)].filter((x): x is string => !!x);
    await Promise.all(fronts.map(async (id) => {
      const live = await board.threadState(id);
      threadStatus[id] = live && !live.archived ? live.status : null;
      if (live && !live.archived) threadUpdatedAt[id] = live.updatedAt;
    }));
    const allTasks = board.list({});
    const openTasks = allTasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
    const doneTasks = allTasks.filter(
      (t) => t.kind === "task" && t.status === "done" && t.finishedAt != null && now - t.finishedAt < 24 * 3600_000,
    );
    const desks = team.list().flatMap((s) => s.deskThreadId ? [{ handle: s.handle, threadId: s.deskThreadId }] : []);
    const excludedThreadIds = allTasks.filter((t) => t.kind === "task")
      .flatMap((t) => [t.threadId, t.reviewerThreadId]).filter((x): x is string => !!x);
    // A review after delivery can still be running on a completed job.
    const reviews = allTasks.filter((t) => t.status === "review" ||
      (t.status === "done" && t.reviewMode === "after" && (t.reviewerThreadId || awaitingStart(t.attention))));
    const openTaskIds = new Set(openTasks.map((t) => t.id));
    const jobActivity: NonNullable<AttentionInput["jobActivity"]> = {};
    const workers = openTasks.filter((t) => t.kind === "task" && t.status === "running");
    await Promise.all([...workers, ...reviews].map(async (t) => {
      const threadId = t.status === "running" ? t.threadId : t.reviewerThreadId;
      if (!threadId) return;
      const [live, pending] = await Promise.all([board.threadState(threadId), hasJobPrompt(threadId)]);
      jobActivity[t.id] = { status: live?.status ?? null, at: live?.updatedAt ?? null, pending };
    }));
    // A dependency may be shared by several jobs. Estimate it once per picture.
    const estimates = new Map<string, ReturnType<Eta["estimate"]>>();
    const decisions = await openDecisions(now, goalsByLead, openTaskIds);
    return buildAttention({
      now,
      chiefThreadId,
      threadStatus,
      threadUpdatedAt,
      goals,
      progress: team.goalProgress(),
      tasks: openTasks,
      doneTasks,
      desks,
      reviews: reviews.map((t) => ({ task: t, queued: !t.reviewerThreadId && awaitingStart(t.attention) })),
      excludedThreadIds,
      estimate: (t) => {
        const cached = estimates.get(t.id);
        if (cached) return cached;
        const e = eta.estimate(t, now);
        estimates.set(t.id, e);
        return e;
      },
      watches: watches.list({ includeFinished: false }),
      maxParallel: (assignee) => team.get(assignee)?.maxParallel ?? 2,
      jobActivity,
      pendingSteps: pendingSteps(),
      approvals,
      decisions,
      concerns: team.concerns(),
    });
  }

  function attention(): Promise<Attention> {
    if (attentionCache && Date.now() - attentionCache.at < ATTENTION_TTL_MS) return Promise.resolve(attentionCache.value);
    const gen = attentionGen;
    // Keyed by generation: a request after a change never joins a computation started before it.
    return singleFlight(`attention:${gen}`, async () => {
      const value = await computeAttention();
      // A change during the computation makes this answer stale for the next caller.
      if (gen === attentionGen) attentionCache = { at: Date.now(), value };
      return value;
    });
  }

  bb.rpc.register(rpcContract, {
    ...createSiteRpc({ workspaceRoot, runCli: (argv, ctx) => registration.run(argv, ctx) }),
    board: async ({ includeArchived, compact }) => {
      const s = await persistentState(chiefThreadId).catch(() => "missing" as const);
      return {
        // Full agent briefs and reports are only read in task_get.
        tasks: board.list({ includeArchived }).map(t => compact ? { ...t, brief: "", summary: null } : t),
        goals: team.goals(true),
        links: team.links(),
        mapNodes: team.mapNodes(),
        running: board.runningCount(),
        projectId: await projectId(),
        chief: { threadId: s === "missing" ? null : chiefThreadId, status: s === "missing" ? null : s.status, inbox: team.inboxPeek("chief").count },
      };
    },
    dashboard: async () => {
      const tasks = board.list({});
      const activity = team.feed(300);
      const agents = await Promise.all(team.list().map(s => agentCard(s.handle, tasks, activity)));
      const counts: Record<string, number> = {};
      for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
      const userReviews = tasks.filter(t => t.status === "review" && awaitsUserReview(t)).length;
      await refreshApprovalAnswers();
      const shown = new Map(pendingApprovalQuestions().map((question) => [question.approval_id, question]));
      const approvals = team.approvals(false).flatMap((approval) => {
        const question = shown.get(approval.id);
        return question ? [{ ...approval, question: { text: question.question, threadId: question.thread_id } }] : [];
      });
      return { chief: await agentCard(null, tasks, activity), agents, approvals, counts, userReviews, goals: team.goals(), concerns: team.concerns() };
    },
    attention: () => attention(),
    feed: ({ limit }) => ({ items: team.feed(limit) }),
    task_get: async ({ id }) => {
      const task = board.require(id);
      const threads = [];
      for (const tid of [task.threadId, task.reviewerThreadId]) {
        if (!tid) continue;
        const s = await board.threadState(tid);
        if (s) threads.push(s);
      }
      return {
        task,
        activity: board.activity(task.id),
        watches: watches.list({ includeFinished: true }).filter((w) => w.taskId === task.id),
        children: board.list({ includeArchived: false, parentId: task.id }),
        threads,
      };
    },
    task_forThread: ({ threadId }) => {
      const c = caller(threadId);
      if (c.kind === "chief") return { task: null, role: "chief" };
      if (c.kind === "desk") return { task: null, role: `@${c.handle}` };
      if ("task" in c) return { task: c.task, role: c.kind };
      return { task: null, role: null };
    },
    lead_quiet_state: async ({ threadId }) => {
      // Quiet threads: the Chief and each goal lead that takes messages (open or met).
      const labels = quietLabels();
      const label = labels[0] as string;
      const leadThreadIds = quietLeadThreadIds();
      const enabled = hideTeamTurns() && leadThreadIds.length > 0;
      const isLead = Boolean(threadId && leadTakesTraffic(threadId));
      const corrections = (db.prepare("SELECT * FROM reply_corrections ORDER BY rowid").all() as Correction[])
        .filter(c => leadThreadIds.includes(c.threadId));
      // Previously loaded clients require these fields to show replies.
      const answerSince = Number.MAX_SAFE_INTEGER;
      const releasedRows: string[] = [];
      if (!enabled) {
        return { enabled, corrections, answerSince, releasedRows, label, labels, leadThreadIds, isLead, hiddenRowIds: [], briefedUserRowIds: [], briefedTurnIds: [], briefedRowIds: [] };
      }
      const briefedUserRowIds = new Set<string>();
      const briefedTurnIds = new Set<string>();
      for (const leadId of leadThreadIds) {
        const keys = team.leadBriefKeys(leadId);
        for (const id of keys.userRowIds) briefedUserRowIds.add(id);
        for (const id of keys.turnIds) briefedTurnIds.add(id);
      }
      return {
        enabled, corrections, answerSince, releasedRows,
        label,
        labels,
        leadThreadIds,
        isLead,
        hiddenRowIds: [],
        briefedUserRowIds: [...briefedUserRowIds],
        briefedTurnIds: [...briefedTurnIds],
        briefedRowIds: [],
      };
    },
    task_create: (input) => board.create(input, "user"),
    task_update: async ({ id, ...patch }) => {
      const updated = await board.update(id, patch, "user");
      if (updated.kind === "task" && updated.threadId && (patch.harness !== undefined || patch.level !== undefined || patch.assignee !== undefined)) {
        await moveJobThread(updated.id);
        return board.require(updated.id);
      }
      return updated;
    },
    task_move: ({ id, status, beforeId }) => board.move(id, status, beforeId, "user"),
    task_start: ({ id }) => board.start(id, "user"),
    task_plan: ({ id }) => board.plan(id, "user"),
    task_reply: ({ id, text }) => board.reply(id, text, "user"),
    task_review: ({ id, verdict, notes }) => board.review(id, verdict, notes, "user"),
    task_stop: ({ id }) => board.stop(id, "user"),
    task_delete: async ({ id }) => {
      await board.delete(id, "user");
      return { ok: true, message: `Deleted ${id}` };
    },
    task_adopt: ({ threadId, parentId }) => board.adopt(threadId, parentId, "user"),
    agents: async ({ includeIdle }) => ({ agents: await agentsView(includeIdle) }),
    team_list: () => ({ specialists: team.list() }),
    team_save: async (input) => {
      const prev = team.get(input.handle);
      const s = team.save(input);
      team.feedLog("user", "team", `Saved @${s.handle}`, null, s.handle);
      if ((prev?.harness ?? null) !== (s.harness ?? null)) await assignHarness(s.handle, s.harness, "user");
      if (!s.enabled) await retireSpecialist(s.handle);
      else void ensureDesk(s.handle).catch(() => undefined);
      changed();
      return team.require(s.handle);
    },
    team_delete: async ({ handle }) => {
      await retireSpecialist(handle);
      team.remove(handle);
      changed();
      return { ok: true, message: `Removed @${normalizeHandle(handle)}` };
    },
    team_memory: ({ handle, memory }) => {
      team.setMemory(handle, memory);
      changed();
      return team.require(handle);
    },
    chief_open: async () => ({ threadId: await ensureChief() }),
    rule_add: async ({ text, urgent }) => {
      const res = await addRule(text, "user", undefined, { urgent });
      return { ok: true, message: res.urgent ? `Recorded B-${res.id}; woke ${res.sent} live team threads.` : `Recorded B-${res.id}; queued for ${res.queued} live team threads on their next wake.` };
    },
    team_broadcast: async ({ text, urgent }) => {
      const res = await broadcast(text, "user", undefined, { urgent });
      return { ok: true, message: res.urgent ? `Sent urgently to ${res.sent} live team threads.` : `Queued for ${res.queued} live team threads on their next wake.` };
    },
    desk_open: async ({ handle }) => ({ threadId: await ensureDesk(handle) }),
    approvals_list: ({ includeDecided }) => ({ approvals: team.approvals(includeDecided) }),
    approval_decide: ({ id, decision, note }) => decideApproval(id, decision, "user (dashboard)", note),
    harness_list: async () => {
      await ensureDefaults();
      const p = await providers();
      return {
        harnesses: team.harnesses(p.ids),
        roles: Object.fromEntries(HARNESS_ROLES.map((r) => [r, team.roleHarness(r)])),
        members: team.list().flatMap(({ handle, harness, enabled }) => enabled && harness ? [{ handle, harness }] : []),
        hard: team.levelHarness("hard"),
        light: team.levelHarness("light"),
        pool: team.standardPool(),
        providers: p.list,
        health: Object.fromEntries(Object.entries(health.all(healthProbeSet())).map(([n, r]) => [n, { status: r.status, fails: r.fails, lastProbeAt: r.lastProbeAt, lastError: r.lastError }])),
      };
    },
    watches_list: ({ includeFinished }) => ({ watches: watches.list({ includeFinished }) }),
    watch_events: ({ id }) => ({ events: watches.events(id) }),
    watch_add: async (input) => {
      const task = input.taskId ? board.require(input.taskId) : null;
      const w = watches.add({ ...input, taskId: task?.id ?? null, threadId: task?.threadId ?? null });
      await watches.check(w.id).catch(() => undefined);
      return watches.require(w.id);
    },
    watch_check: ({ id }) => watches.check(id),
    watch_stop: async ({ id }) => {
      const w = watches.stop(id);
      if (w.taskId) await board.recheckIdle(w.taskId);
      return w;
    },
    watch_delete: async ({ id }) => {
      const w = watches.get(id);
      watches.delete(id);
      if (w?.taskId) await board.recheckIdle(w.taskId);
      return { ok: true, message: `Deleted ${id}` };
    },
    flow_map: ({ windowHours }) => flowMap(windowHours),
  });

  // ------------------------------------------------------------ CLI

  const out = (json: boolean, value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value, null, 2) : text });
  const list = (s: string | undefined) =>
    (s ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);

  /** Explicit id, else the job this thread works on (in an allowed role). */
  function resolveTask(explicit: string | undefined, c: Caller, roles: string[]): Task {
    if (explicit) return board.require(explicit);
    if ("task" in c && roles.includes(c.kind)) return c.task;
    throw new PluginCliError(
      "task" in c ? `This thread is the ${c.kind} of ${c.task.id}; that role cannot run this command.` : "No job given and this thread is not linked to one.",
      { code: "task_required", hint: "Pass the job id, for example `api-load-test` (see `bb bbot list`)." },
    );
  }

  function requireCriticOrChief(c: Caller, what: string) {
    if (c.kind === "user" || c.kind === "chief" || (c.kind === "desk" && c.handle === CRITIC)) return;
    throw new PluginCliError(`Only @critic, the Chief or the user can ${what}.`, { code: "forbidden", hint: 'Tell @critic: `bb bbot ask @critic "..."`.' });
  }

  /** "C-n", "c3" or "3" → 3. */
  function idNum(raw: string, prefix: string): number {
    const m = raw.trim().match(new RegExp(`^(?:${prefix}-?)?(\\d+)$`, "i"));
    if (!m) throw new PluginCliError(`Expected an id like ${prefix}-3.`, { code: "bad_id" });
    return Number(m[1]);
  }

  /**
   * A goal waiting for sign-off: only @critic or the user decides (the Chief
   * only when @critic is disabled), and never approves past open serious concerns.
   */
  function requireSignoff(c: Caller, task: Task, approving: boolean) {
    const allowed = c.kind === "user" || (c.kind === "desk" && c.handle === CRITIC) || (c.kind === "chief" && !criticOn());
    if (!allowed)
      throw new PluginCliError(`${task.id} is waiting for @critic's sign-off; only @critic or the user gives it.`, {
        code: "forbidden",
        hint: `Ask @critic: \`bb bbot ask @critic "sign off ${task.id}: <evidence>"\`.`,
      });
    const blocking = c.kind === "user" ? [] : seriousConcernsOn(task);
    if (approving && blocking.length)
      throw new PluginCliError(`Serious concerns are still open on ${task.id}: ${blocking.map((x) => `C-${x.id}`).join(", ")}. Resolve them first or request changes.`, { code: "open_concerns" });
  }

  function isCriticCaller(c: Caller): boolean {
    return (c.kind === "desk" && c.handle === CRITIC) || c.kind === "reviewer";
  }

  /** Open serious concerns on a task or any task under it. */
  function seriousConcernsOn(t: Task) {
    const ids = new Set([t.id, ...board.list({ includeArchived: true, parentId: t.id }).map((k) => k.id)]);
    return team.concerns().filter((x) => x.serious && x.taskId && ids.has(x.taskId));
  }

  /**
   * Who a concern is for, and the live thread that should hear it now. A task in
   * Review is not sent to its worker (it cannot finish again mid-review): `hold`
   * says how the concern is carried instead.
   */
  async function concernTarget(raw: string, from?: string): Promise<{ about: string; taskId: string | null; threadId: string | null; hold?: string }> {
    const v = raw.trim();
    if (/^(@?chief|chief-of-staff)$/i.test(v)) return { about: "chief", taskId: null, threadId: await ensureChief().catch(() => null) };
    if (v.startsWith("@")) {
      const s = team.require(v);
      return { about: `@${s.handle}`, taskId: null, threadId: await ensureDesk(s.handle).catch(() => null) };
    }
    const t = board.require(v);
    if (t.goalId !== null && t.kind === "goal" && team.goalById(t.goalId).status === "met")
      return { about: t.id, taskId: t.id, threadId: await goalTeamThread(t.goalId).catch(() => null) };
    if (t.status === "review") {
      if (t.attention === CRITIC_SIGNOFF)
        return { about: t.id, taskId: t.id, threadId: null, hold: team.tpl("Concern held for sign-off", { task: t.id }) };
      const rv = t.reviewerThreadId && t.reviewerThreadId !== from ? await board.threadState(t.reviewerThreadId) : null;
      if (rv && !rv.archived) {
        await board.send(t.reviewerThreadId as string, `[critic] ${team.tpl("Concern during review", { task: t.id })}`).catch(() => undefined);
        return { about: t.id, taskId: t.id, threadId: null, hold: team.tpl("Concern held for review", { task: t.id }) };
      }
      return { about: t.id, taskId: t.id, threadId: null, hold: team.tpl("Concern held", { task: t.id }) };
    }
    const persistentLead = t.kind === "goal" && t.goalId !== null && !team.flag(`goalStartLegacy:${t.goalId}`);
    const live = t.threadId && (persistentLead || t.status === "running" || t.status === "needs_you") ? await board.threadState(t.threadId) : null;
    if (live && !live.archived) return { about: t.id, taskId: t.id, threadId: t.threadId };
    // A finished or idle job: its owner's desk (or the lead, or the chief) answers for it.
    const owner = t.assignee ? team.get(t.assignee) : null;
    const desk = owner?.enabled && !owner.handle.match(/^(critic|reviewer)$/) ? await ensureDesk(owner.handle).catch(() => null) : null;
    return { about: t.id, taskId: t.id, threadId: desk };
  }

  async function deliverConcern(cn: { id: number; about: string; taskId: string | null; text: string; serious: boolean; forUser: boolean }, threadId: string | null) {
    const userFacing = !!threadId && (threadId === chiefThreadId || team.goalForThread(threadId) !== null);
    const msgOut = [
      `[concern C-${cn.id} from @critic${cn.serious ? ", serious" : ""}${cn.taskId ? ` · ${cn.taskId}` : ""}] ${cn.text}`,
      team.tpl("Concern", { id: String(cn.id) }),
      ...(userFacing ? [team.tpl("Concern: user-facing")] : []),
      ...(cn.forUser && cn.about === "chief" ? [team.tpl("Concern for the user")] : []),
    ].join("\n");
    if (!threadId) {
      team.inboxPush(cn.taskId, `Concern C-${cn.id} on ${cn.about} could not reach a live thread: ${clip(cn.text, 900)}`);
      return;
    }
    try {
      await board.send(threadId, msgOut);
    } catch (e) {
      bb.log.warn(`concern C-${cn.id}: ${String(e)}`);
      team.inboxPush(cn.taskId, `Concern C-${cn.id} on ${cn.about} could not be delivered: ${clip(cn.text, 900)}`);
    }
    if (cn.forUser) notice("The reviewer needs you", clip(cn.text, 240), cn.taskId);
  }

  /** A task name (checked to exist) or a map box "N-3". */
  function mapRef(raw: string): string {
    const v = raw.trim();
    const m = v.match(/^n-?(\d+)$/i);
    if (m) {
      team.mapNode(Number(m[1]));
      return `N-${Number(m[1])}`;
    }
    return board.require(v).id;
  }

  /** "O-n" → 3, checked to exist. */
  function goalRef(raw: string): number {
    const id = idNum(raw, "O");
    team.goalById(id);
    return id;
  }

  /** The user's card text: plain words within a word limit. */
  function plainWords(text: string, max: number, flag: string, opts: { slugStyle?: boolean } = {}): string {
    const t = text.trim().replace(/\s+/g, " ");
    const n = t ? t.split(" ").length : 0;
    if (n === 0) throw new PluginCliError(`${flag} is empty.`, { code: "invalid_value" });
    if (n > max) throw new PluginCliError(`${flag} has ${n} words; keep it to ${max} so it reads at a glance on the board.`, { code: "too_long", hint: team.tpl("Writing for the user") });
    const idErr = internalIdError(t, flag, board.readableLookup(), opts);
    if (idErr) throw new PluginCliError(idErr, { code: "invalid_value" });
    return t;
  }

  function taskLine(t: Task): string {
    const bits = [
      `${t.id.padEnd(5)} ${taskStatusLabel(t.status, t.awaitingFollowUp, t.heldBy).padEnd(9)} ${t.assignee ? `@${t.assignee} ` : ""}${t.kind === "goal" ? "GOAL " : ""}${t.kind === "task" && t.level ? `(${t.level}${t.reviewMode !== "agent" ? `, ${REVIEW_WORD[t.reviewMode]}` : ""}) ` : t.kind === "task" && t.reviewMode !== "agent" ? `(${REVIEW_WORD[t.reviewMode]}) ` : ""}${t.goalId ? `[O-${t.goalId}] ` : ""}${t.title}`,
    ];
    if (t.blockedBy.length) bits.push(`  waits for ${t.blockedBy.join(", ")}`);
    if (t.kind === "goal" && t.childCount) bits.push(`  ${t.childDone}/${t.childCount} subtasks done`);
    if (t.waitingOn) bits.push(`  watching ${t.waitingOn}`);
    if (t.attention && (t.status === "needs_you" || t.status === "review")) bits.push(`  ! ${clip(t.attention, 160)}`);
    if (t.threadId) bits.push(`  thread ${t.threadId}`);
    return bits.join("\n");
  }

  function taskDetail(t: Task): string {
    const workerHarnessText = t.workerHarness
      ? ` · running on ${t.workerHarness}${t.pendingHarness ? (t.pendingHarness === t.workerHarness ? " (updating when idle)" : ` (moving to ${t.pendingHarness} when idle)`) : ""}`
      : t.pendingHarness
        ? ` · moving to ${t.pendingHarness} when idle`
        : "";
    const goal = t.kind === "goal" && t.goalId != null ? team.goalById(t.goalId) : null;
    const lines = [
      `${t.id} · ${t.kind === "goal" ? "Goal" : "Job"} · ${taskStatusLabel(t.status, t.awaitingFollowUp, t.heldBy)} ${t.kind === "task" && t.level ? ` · tier ${t.level}` : ""} · ${REVIEW_WORD[t.reviewMode]}${t.assignee ? ` · @${t.assignee}` : ""}${t.harness ? ` · override ${t.harness}` : ""}${workerHarnessText}`,
      t.title,
      goal?.userHoldReason ? `User hold: ${goal.userHoldReason}` : "",
      goal?.leadWaitReason ? `Lead wait: ${goal.leadWaitReason}` : "",
      t.harnessReason ? `Harness reason: ${t.harnessReason}` : "",
      t.hardReason ? `Hard tier authorized by user: "${t.hardReason}"` : "",
      t.parentId ? `Parent: ${t.parentId}` : "",
      t.dependsOn.length ? `Depends on: ${t.dependsOn.join(", ")}${t.blockedBy.length ? ` (waiting for ${t.blockedBy.join(", ")})` : ""}` : "",
      t.labels.length ? `Labels: ${t.labels.join(", ")}` : "",
      t.kind === "task" ? `Time: ${eta.estimate(t).text}` : "",
      t.threadId ? `Agent thread: ${t.threadId}` : "",
      t.reviewerThreadId ? `Reviewer thread: ${t.reviewerThreadId}` : "",
      t.waitingOn ? `Watching: ${t.waitingOn}` : "",
      t.attention ? `${t.awaitingFollowUp ? "Reason" : "Needs"}: ${t.attention}` : "",
      "",
      t.userIntro ? `For the user — what and why:\n${t.userIntro}` : "For the user — what and why: (not written yet)",
      t.userOutcome ? `For the user — what came of it:\n${t.userOutcome}` : "",
      "",
      "Brief:",
      t.brief || "(none)",
      t.summary ? `\nLatest summary:\n${t.summary}` : "",
    ];
    if (t.kind === "goal") {
      const kids = board.list({ includeArchived: true, parentId: t.id });
      if (kids.length) lines.push("", "Subtasks:", ...kids.map(taskLine));
    }
    const act = board.activity(t.id).slice(0, 12).reverse();
    if (act.length) lines.push("", "Recent activity:", ...act.map((a) => `  ${pt(a.at)}  ${a.actor.split(":")[0]}: ${clip(a.text.replace(/\n/g, " "), 200)}`));
    return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
  }

  function watchLine(w: Watch): string {
    const eta = w.etaAt ? ` · expected ${pt(w.etaAt)}${w.overdue ? ` (OVERDUE ${minutes(Date.now() - w.etaAt)})` : ""}` : "";
    const phase = w.phase === "pending" ? `awaiting ${w.approvalId ? `approval A-${w.approvalId}` : "pause review"}` : w.phase === "watching" ? "watching" : `${w.phase}${w.outcome ? `/${w.outcome}` : ""}`;
    return `${w.id}  ${phase}  ${w.label}  → ${w.state ?? "not checked yet"}${eta}${w.taskId ? `  [${w.taskId}]` : ""}${w.lastError ? `\n      last error: ${clip(w.lastError, 160)}` : ""}`;
  }

  function approvalLine(a: Approval): string {
    const standing = a.status === "granted" ? standingOf(a.id) : null;
    const window = standing?.until != null
      ? ` [standing approval ${Date.now() < standing.until ? "until" : "ended"} ${pt(standing.until)}${standing.from !== a.id ? `, under A-${standing.from}` : ""}]`
      : standing ? " [standing approval, this request only]" : "";
    return `A-${a.id}  ${a.status.toUpperCase().padEnd(8)}${window} ${a.requester}${a.taskId ? ` (${a.taskId})` : ""}: ${a.action}${a.status === "pending" ? `\n      ${clip(a.details, 300)}` : a.decisionNote ? `\n      ${a.decidedBy}: ${clip(a.decisionNote, 200)}` : ""}`;
  }

  const statusList = (s: string | undefined): TaskStatus[] | undefined => {
    if (!s) return undefined;
    const parts = s.split(",").map((x) => x.trim().replace("-", "_"));
    for (const p of parts)
      if (!(TASK_STATUSES as readonly string[]).includes(p)) throw new PluginCliError(`Unknown status ${p}.`, { code: "invalid_value", hint: `Use one of ${TASK_STATUSES.join(", ")}.` });
    return parts as TaskStatus[];
  };
  const numId = (s: string, prefix: string) => {
    const n = Number(s.replace(new RegExp(`^${prefix}-?|^#`, "i"), ""));
    if (!Number.isInteger(n)) throw new PluginCliError(`Expected an id like ${prefix}-3, got ${s}.`, { code: "invalid_value" });
    return n;
  };

  const teamCommands = {
        status: cliCommand({
          summary: "Live picture: pending approvals, agents, jobs needing attention, review, running, queued, recent done",
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          run: async ({ options }) => {
            const goals = team.goalProgress();
            return out(options.json, { tasks: board.list({}), team: team.list(), approvals: team.approvals(false), goals }, await statusText(goals));
          },
        }),
        chief: cliCommand({
          summary: "Create (if needed) and print the Chief thread id",
          run: async () => ({ exitCode: 0, stdout: `Chief thread: ${await ensureChief()}` }),
        }),
        desk: cliCommand({
          summary: "Open (if needed) and print a specialist's desk thread id",
          positionals: [{ name: "handle", description: "Specialist handle", required: true }],
          run: async ({ positionals }) => ({ exitCode: 0, stdout: `@${normalizeHandle(positionals.handle)} desk thread: ${await ensureDesk(positionals.handle)}` }),
        }),
        correct: cliCommand({
          summary: "Correct an exact phrase inline in your own visible Chief or goal lead answer",
          options: {
            message: { type: "string", required: true, description: "Message sequence from its BB link, or latest" },
            old: { type: "string", required: true, description: "Exact unique text from the original answer" },
            new: { type: "string", required: true, description: "Corrected text" },
            why: { type: "string", description: "Short explanation" },
          },
          run: async ({ options }, ctx) => {
            const id = ctx.threadId;
            if (!id || !leadTakesTraffic(id))
              throw new PluginCliError("Correct an answer from its Chief or goal lead thread.", { code: "forbidden" });
            const latest = options.message === "latest";
            const seq = Number(options.message);
            if (!latest && (!/^[1-9]\d*$/.test(options.message) || !Number.isSafeInteger(seq)))
              throw new PluginCliError("Use a positive message sequence or latest.", { code: "invalid_value" });
            const keys = team.leadBriefKeys(id);
            const labels = quietLabels();
            for await (const { rows } of leadTimeline(id)) {
              const replies = visibleReplies(id, rows, keys, labels);
              const row = latest ? replies.at(-1) : replies.find(r => r.messageSeq === seq);
              if (!row?.text) continue;
              if (!row.messageSeq) throw new Error("No message sequence yet. Use the short correction block.");
              const reason = options.why ?? "";
              const start = correctionOffset(row.text, options.old, options.new, reason);
              const existing = db.prepare("SELECT * FROM reply_corrections WHERE threadId = ? AND rowId = ?")
                .all(id, row.id) as Correction[];
              for (const prior of existing) {
                if (prior.start === start && prior.original === options.old && prior.replacement === options.new)
                  return { exitCode: 0, stdout: "Already corrected inline. Do not repeat the correction." };
                if (prior.start < start + options.old.length && start < prior.start + prior.original.length)
                  throw new Error("This quote overlaps an earlier correction. Use a short correction block instead.");
              }
              db.prepare(`INSERT INTO reply_corrections
                (threadId, rowId, start, original, replacement, reason, correctedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`)
                .run(id, row.id, start, options.old, options.new, reason, Date.now());
              changed();
              return { exitCode: 0, stdout: `Corrected @thread:${id}#msg=${row.messageSeq} inline. Do not repeat the correction.` };
            }
            throw new Error("No matching user-visible assistant answer in this thread.");
          },
        }),
        brief: cliCommand({
          summary: "Show this turn's reply to the user or preview recent status",
          options: {
            task: { type: "string", description: "Done job relayed on delivery" },
            pause: { type: "string", description: "Show the exact reviewed Needs you question for P-n" },
            preview: { type: "boolean", description: "Read the status digest without showing a reply or relaying a job" },
          },
          run: async ({ options }, ctx) => {
            if (options.preview && options.task)
              throw new PluginCliError("Use brief --preview by itself.", { code: "invalid_value" });
            const id = ctx.threadId;
            if (!id || !leadTakesTraffic(id))
              throw new PluginCliError("Only the Chief or a goal lead sends a brief.", { code: "forbidden" });
            if (options.pause !== undefined) {
              if (options.preview || options.task) throw new Error("Use --pause by itself.");
              const p = pause(numId(options.pause, "P"));
              if (p.kind !== "decision" || p.thread_id !== id || (p.verdict !== "allow" && p.verdict !== "timeout"))
                throw new Error("No released question for this conversation.");
              if (!db.prepare("UPDATE pause_reviews SET shown_at = ? WHERE id = ? AND shown_at IS NULL").run(Date.now(), p.id).changes)
                throw new Error("Question already shown.");
              await markCurrentLeadTurnBriefed(id);
              return { exitCode: 0, stdout: "Ask exactly this in your reply:\n" + p.action };
            }
            if (options.task) board.markRelayed(board.require(options.task), actorOf(caller(id)));
            const { marked, digest } = await briefStatus(id, !!options.preview);
            if (options.preview) return { exitCode: 0, stdout: digest };
            const hint = marked || !hideTeamTurns() ? "Your reply in this turn will be shown to the user."
              : "Could not mark this turn visible. Check the thread before replying.";
            return { exitCode: 0, stdout: digest + "\n" + hint };
          },
        }),
        ask: cliCommand({
          summary: "Message a desk, the Chief (chief), or a goal's lead (O-n)",
          positionals: [
            { name: "to", description: /* @site helpHandle */ "@handle, chief, or a goal ID such as O-n", required: true },
            { name: "text", description: "Message", required: true, variadic: true },
          ],
          options: {
            goal: { type: "string", description: "The goal this is about (O-n): replies and messages for the Chief go to that goal's lead" },
            wait: { type: "boolean", description: "From a job: park waiting for the reply (for @critic or @writer requests)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const to = normalizeHandle(positionals.to);
            const message = positionals.text.join(" ").trim();
            if (to === CRITIC && (c.kind === "chief" || c.kind === "coordinator") && /^check\s+draft\b/i.test(message))
              throw new Error("Send your reply directly. See Delivery in the user-facing guide.");
            if (c.kind === "worker" && (to === "chief" || /^o-\d+$/.test(to))) {
              const followUp = await board.workerFollowUp(c.task, message, actorOf(c));
              if (followUp) return { exitCode: 0, stdout: followUp };
              if (c.task.status === "done" || c.task.status === "cancelled" ||
                  !(/[?？]$/.test(message) || /^(please (?:confirm|clarify|advise)|(?:i |we )?need (?:a decision|clarification|input))\b/i.test(message))) {
                throw new PluginCliError("From a job, `bb bbot ask chief|O-n` takes only a question: end it with \"?\" (or start with \"Please confirm/clarify/advise\" or \"Need a decision/clarification/input\"). Send a verified result with bb bbot done, progress with bb bbot report --progress, and a blocker with bb bbot block.", { code: "job_result" });
              }
            }
            const about = options.goal ? team.goalById(goalRef(options.goal)) :
              "task" in c && c.task.kind === "task" && c.task.goalId !== null ? team.goalById(c.task.goalId) : null;
            const aboutReachable = (await goalHasLiveLead(about)) ? about : null;
            // Messages for the Chief reach it hidden from the user; single-goal matters go to that goal's lead.
            const addressedGoal = /^o-\d+$/.test(to) ? team.goalById(goalRef(to)) : null;
            // Direct job-to-job or team-to-job ask: route straight to the job's thread without relaying through Chief/lead.
            if (to !== "chief" && !addressedGoal && !team.get(to)) {
              const targetTask = board.get(positionals.to) ?? board.get(to);
              if (targetTask && targetTask.kind === "task") {
                if (!isTeamThread(c)) throw new PluginCliError("Only team threads can message a job's agent.", { code: "forbidden" });
                if ("threadId" in c && c.threadId === targetTask.threadId) throw new PluginCliError(`That is this thread (${targetTask.id}).`, { code: "self" });
                const info = await directJobSender(c, targetTask);
                const canManageOrAnswer = mayManage(c, targetTask) || answersJob(c, targetTask);
                await board.reply(targetTask.id, message, actorOf(c), info.replyTo, info.sender, {
                  canResume: canManageOrAnswer,
                  from: info.from,
                  replyHint: info.replyHint,
                });
                team.feedLog(label(c), "ask", `→ ${targetTask.id}: ${message}`, "task" in c ? c.task.id : targetTask.id, targetTask.assignee);
                if (c.kind === "worker") {
                  board.asked(c.task.id, `job ${targetTask.id}`, message, actorOf(c));
                  changed();
                  return { exitCode: 0, stdout: `Sent to ${targetTask.id}'s agent. End your turn to wait for the answer.` };
                }
                changed();
                return { exitCode: 0, stdout: `Sent to ${targetTask.id}'s agent.` };
              }
            }
            const closedGoal = addressedGoal && !(await goalHasLiveLead(addressedGoal)) ? addressedGoal : null;
            if (closedGoal && c.kind === "chief")
              throw new PluginCliError(`O-${closedGoal.id} is closed (${closedGoal.status}); its lead takes no more messages.`, { code: "goal_closed", hint: `Reopen it (\`bb bbot goal reopen O-${closedGoal.id} --note "..."\`), or give the work a new goal (\`bb bbot goal add\`) or a job (\`bb bbot add\`).` });
            const goalTo = closedGoal ? null : addressedGoal ?? (to === "chief" ? aboutReachable : null);
            const threadId = goalTo ? await goalTeamThread(goalTo.id) :
              to === "chief" || closedGoal ? await ensureChief() : await ensureDesk(to);
            const recipient = goalTo ? `O-${goalTo.id}'s lead` : to === "chief" || closedGoal ? "the Chief" : `@${to}`;
            if ("threadId" in c && c.threadId === threadId) throw new PluginCliError(`That is this thread (${recipient}).`, { code: "self" });
            const from = label(c);
            const replyTo = replyAddress(c, aboutReachable?.id ?? null);
            let replyHint = "";
            if (replyTo) replyHint = ` · reply: \`bb bbot ask ${replyTo} "…"\``;
            else if (c.kind === "desk") replyHint = ` · reply: \`bb bbot ask @${c.handle} "..."\``;
            else if (c.kind === "worker") replyHint = ` · reply: \`bb bbot reply ${c.task.id} "…"\``;
            // A job that asks a question waits for the answer; one-way @writer/@critic updates do not park the worker.
            const waitsForReply = c.kind === "worker" && to !== CRITIC && to !== "writer";
            if (waitsForReply) {
              return propose(c, "question", c.task.id, message, "Need an answer from " + recipient + " to continue " + c.task.title,
                { recipient: goalTo ? goalRecipient(goalTo.id) : closedGoal ? "chief" : to });
            }
            const parkForDirectReply =
              c.kind === "worker" &&
              (to === CRITIC || to === "writer") &&
              (Boolean(options.wait) ||
                /\b(?:please\s+(?:confirm|reply)|reply\s+(?:with|when|once|to))\b/i.test(message) ||
                (to === CRITIC &&
                  /\b(?:please\s+(?:review|check|compare|verify|approve)|pre-apply\s+review|review\s+request)\b/i.test(message)));
            if (parkForDirectReply) {
              board.asked(c.task.id, recipient, message, actorOf(c));
            }
            const sender = replyTo ? await replyThread(replyTo) : "threadId" in c ? c.threadId : undefined;
            await board.send(threadId, `[from ${from}${replyHint}] ${message}`, sender);
            if (goalTo?.planTaskId && (c.kind === "user" || c.kind === "chief")) board.startGoalWork(goalTo.planTaskId, actorOf(c));
            team.feedLog(from, "ask", `→ ${recipient}: ${positionals.text.join(" ")}`, "task" in c ? c.task.id : null, c.kind === "desk" ? c.handle : to === "chief" ? null : to);
            // Only forward Chief/lead kickoffs or decisions that restate user words or settle a rule (never routine asks or @writer copies).
            if (criticOn() && !isCriticCaller(c) && criticRelevantAsk(c.kind, to, message))
              team.inboxPush("task" in c ? c.task.id : null, `${from} → ${recipient}: ${clipMiddle(positionals.text.join(" "), 600)}`, CRITIC, true);
            changed();
            const waitHint = parkForDirectReply ? " End your turn to wait for the answer." : "";
            return { exitCode: 0, stdout: `${closedGoal ? `O-${closedGoal.id} is closed; ` : ""}Sent to ${recipient}.${waitHint}` };
          },
        }),
        report: cliCommand({
          summary: "Report progress or an escalation to the goal's lead, or the Chief for other work",
          positionals: [{ name: "text", description: "What changed, evidence links, what is next", required: true, variadic: true }],
          options: {
            relayed: { type: "boolean", description: "Correction to an earlier result known to have reached the user" },
            progress: { type: "boolean", description: "Worker update about work still underway; send results with bb bbot done" },
            now: { type: "boolean", description: "Deliver now instead of in the next digest (not a task priority)" },
            urgent: { type: "boolean", description: "Old name for --now" },
            goal: { type: "string", description: "For a desk: the goal this report is about (O-n)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const from = label(c);
            const taskId = "task" in c ? c.task.id : null;
            const goal = !taskId && options.goal ? team.goalById(goalRef(options.goal)) : null;
            // A job reports where its other news goes: its goal's lead, or whoever asked for it.
            const target = c.kind === "worker" ? board.noticeTarget(c.task) : null;
            const recipient = target && "mailbox" in target ? target.mailbox
              : goal && team.goalTakesMessages(goal) ? goalRecipient(goal.id) : mailboxForTask(taskId);
            if (c.kind === "worker") {
              const followUp = await board.workerFollowUp(c.task, positionals.text.join(" "), actorOf(c), options.relayed);
              if (followUp) return { exitCode: 0, stdout: followUp };
              if (target && "mailbox" in target && (recipient === "chief" || recipient.startsWith("goal:")) &&
                  (!options.progress || c.task.status === "done" || c.task.status === "cancelled")) {
                throw new PluginCliError("Finish verified results with bb bbot done. Use report --progress for ongoing work or bb bbot block for a blocker.", { code: "job_result" });
              }
            }
            const lineText = `Report from ${from}: ${positionals.text.join(" ")}`;
            if (target && "thread" in target) {
              await board.send(target.thread, `[bbot] ${lineText}`);
            } else team.inboxPush(taskId, lineText, recipient);
            team.feedLog(from, "report", positionals.text.join(" "), taskId, c.kind === "desk" ? c.handle : null);
            changed();
            const sentNow = Boolean(options.now || options.urgent || (target && "thread" in target) || (recipient.startsWith("goal:") && isUrgentInboxLine(lineText)));
            if ((options.now || options.urgent) && !(target && "thread" in target)) await flushMailbox(recipient, true);
            const where = target && "thread" in target ? `${target.taskId}, which asked for this job` : recipient.startsWith("goal:") ? `O-${recipient.slice(5)}'s lead` : recipient === "chief" ? "the Chief" : `@${recipient}`;
            const window = recipient.startsWith("goal:") ? "30 minutes" : "3 minutes";
            return { exitCode: 0, stdout: `Reported to ${where}${sentNow ? "" : ` (in its next digest, within ${window})`}.` };
          },
        }),
        list: cliCommand({
          summary: "List jobs and goals (active and recently finished)",
          options: {
            status: { type: "string", description: "Comma-separated statuses: backlog,ready,running,needs_you,review,done,cancelled" },
            parent: { type: "string", description: "Only subtasks of this goal" },
            to: { type: "string", description: "Only jobs assigned to this specialist" },
            all: { type: "boolean", description: "Include jobs finished more than 14 days ago" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          run: ({ options }) => {
            const tasks = board.list({
              includeArchived: options.all,
              status: statusList(options.status),
              ...(options.parent ? { parentId: options.parent } : {}),
              ...(options.to ? { assignee: normalizeHandle(options.to) } : {}),
            });
            return out(options.json, tasks, tasks.length ? tasks.map(taskLine).join("\n") : "No jobs.");
          },
        }),
        show: cliCommand({
          summary: "Show one job with its brief, summary and recent activity",
          positionals: [{ name: "task", description: "Job id (default: this thread's job)" }],
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          run: ({ positionals, options }, ctx) => {
            const task = resolveTask(positionals.task, caller(ctx.threadId), ["worker", "reviewer", "coordinator"]);
            return out(options.json, { task, activity: board.activity(task.id).slice(0, 50) }, taskDetail(task));
          },
        }),
        add: cliCommand({
          summary: "Create a job. From a desk, jobs default to that specialist; workers and reviewers can only propose",
          positionals: [{ name: "title", description: "Job title", required: true, variadic: true }],
          options: {
            name: { type: "string", description: "Short readable name that says what it is, 2-4 words, e.g. api-load-test (default: from the title)" },
            to: { type: "string", description: "Specialist handle, e.g. bench (default from a desk: that desk)", aliases: ["assign", "assignee"] },
            brief: { type: "string", description: "Self-contained brief: goal, scope, inputs, expected output, limits" },
            "for-user": { type: "string", description: `For the user, in plain words: what this is and why (at most ${INTRO_WORDS} words)` },
            goal: { type: "string", aliases: ["objective"], description: /* @site helpJobGoal */ "The user's goal it serves, e.g. O-n (`bb bbot goal list`)" },
            parent: { type: "string", description: "Parent goal (default: this lead's goal)" },
            depends: { type: "string", description: "Comma-separated task names that must be Done first" },
            labels: { type: "string", description: "Comma-separated labels" },
            ready: { type: "boolean", description: "Queue it: start once dependencies are Done and its member is under its limit of jobs at once" },
            start: { type: "boolean", description: "Start its agent now" },
            review: { type: "string", description: "before (@critic reviews before Done; the default), after (Done at once, @critic reviews alongside and sends findings to the owner) or none (Done on report); after and none: the Chief or a goal lead" },
            "harness-reason": { type: "string", description: "Required for a standard job pin. Name the capability the random draw lacks" },
            harness: { type: "string", description: "Specific harness profile or provider (e.g. codex, claude-code) when the work needs a capability the drawn standard harness lacks" },
            level: { type: "string", description: "light (bulk/simple work), standard (default; random pool), or hard (user-explicit only; requires --user-said)" },
            "user-said": { type: "string", description: "Required when setting --level hard as an agent: quote the user's explicit instruction" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          constraints: [{ kind: "at-most-one", options: ["ready", "start"] }],
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            let parentId = options.parent ?? null;
            if (!parentId && c.kind === "coordinator") parentId = c.task.id;
            else if (!parentId && c.kind === "worker") parentId = c.task.parentId;
            let assignee = options.to ? normalizeHandle(options.to) : null;
            if (!assignee && c.kind === "desk") assignee = c.handle;
            // Results reach @writer as messages it batches, not as a task per result.
            const writerOwn = (c.kind === "desk" && c.handle === "writer") || ("task" in c && c.task.assignee === "writer");
            if (assignee === "writer" && c.kind !== "user" && !writerOwn)
              throw new PluginCliError("Give @writer work as a message, not a task; it writes updates at once and batches their review.", {
                code: "use_ask",
                hint: 'bb bbot ask @writer "<result, evidence, reviewed or not>"',
              });
            // Who may queue work: the user, the chief, leads, and desks for their own jobs.
            const goalId = options.goal ? goalRef(options.goal) : parentId ? board.require(parentId).goalId : null;
            if (c.kind === "coordinator" && c.task.goalId !== goalId)
              throw new PluginCliError("A lead manages only its own goal.", { code: "forbidden" });
            const mayQueue = c.kind === "user" || c.kind === "chief" || c.kind === "automation" || c.kind === "coordinator" || (c.kind === "desk" && assignee === c.handle);
            if (c.kind !== "user" && !options["for-user"])
              throw new PluginCliError("Add --for-user: what this task is and why, in plain words for the user.", { code: "for_user_required", hint: team.tpl("Writing for the user") });
            const review = options.review !== undefined ? parseReview(options.review) : undefined;
            const level = options.level ? parseLevel(options.level) : undefined;
            const hardReason = hardTierReason(c, level, options["user-said"]);
            if (review !== undefined && review !== defaultReviewFor(assignee)) requireReviewChoice(c, review);
            const t = await board.create(
              {
                kind: "task",
                ...(options.name ? { name: options.name } : {}),
                title: positionals.title.join(" "),
                brief: options.brief ?? "",
                userIntro: options["for-user"] !== undefined ? plainWords(options["for-user"], INTRO_WORDS, "--for-user") : null,
                goalId,
                status: options.ready && mayQueue ? "ready" : "backlog",
                labels: list(options.labels),
                parentId,
                assignee,
                harness: options.harness ?? null,
                harnessReason: options["harness-reason"],
                ...(hardReason ? { hardReason } : {}),
                ...(level ? { level } : {}),
                dependsOn: list(options.depends),
                reviewMode: review ?? defaultReviewFor(assignee),
                providerId: null,
                model: null,
                start: options.start && mayQueue,
                ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
              },
              actorOf(c),
            );
            if (!mayQueue) team.inboxPush(t.id, `${t.id} "${clip(t.title, 80)}" was proposed by the ${label(c)} and is in the backlog.`);
            const activePeers = board
              .list({ status: ["ready", "running", "review", "needs_you"] })
              .filter((p) => p.id !== t.id && p.kind === "task" && ((t.assignee && p.assignee === t.assignee) || (t.goalId !== null && p.goalId === t.goalId)))
              .slice(0, 5);
            const peerNote = activePeers.length
              ? `\n  Active nearby jobs: ${activePeers.map((p) => `${p.id} (${STATUS_LABEL[p.status]}${p.assignee ? `, @${p.assignee}` : ""})`).join("; ")}`
              : "";
            const note =
              !mayQueue && (options.ready || options.start)
                ? "\n(Proposed: it is in the backlog for its owner or the Chief to queue.)"
                : options.start && t.status === "ready"
                  ? t.blockedBy.length
                    ? `\n(Queued: waiting on ${t.blockedBy.join(", ")}; it starts when they finish.)`
                    : `\n(Queued: ${t.assignee ? `@${t.assignee}` : "work with no member"} is at its limit of jobs at once; it starts when one finishes.)`
                  : "";
            return out(options.json, t, `Created ${taskLine(t)}${note}${peerNote}${t.kind === "task" ? `\n  ${eta.estimate(t).text}` : ""}`);
          },
        }),
        edit: cliCommand({
          summary: "Edit a job's fields",
          positionals: [{ name: "task", description: "Job id", required: true }],
          options: {
            title: { type: "string", description: "New title" },
            brief: { type: "string", description: "New brief (replaces the old one)" },
            "for-user": { type: "string", description: `For the user, in plain words: what this is and why (at most ${INTRO_WORDS} words)` },
            "outcome-for-user": { type: "string", description: `Correct "What came of it" for the user (at most ${OUTCOME_WORDS} words)` },
            goal: { type: "string", aliases: ["objective"], description: /* @site helpEditGoal */ "Link it to the user's goal, e.g. O-n ('none' unlinks)" },
            to: { type: "string", description: "Reassign to a specialist (empty string unassigns)" },
            depends: { type: "string", description: "Comma-separated dependencies (replaces the list; empty clears)" },
            labels: { type: "string", description: "Comma-separated labels (replaces the list)" },
            review: { type: "string", description: "before, after or none (the Chief or the goal's lead)" },
            "harness-reason": { type: "string", description: "Required for a standard job pin. Name the capability the random draw lacks" },
            harness: { type: "string", description: "Specific harness profile or provider for this job (empty clears)" },
            level: { type: "string", description: "light, standard or hard (hard requires --user-said for agent callers)" },
            "user-said": { type: "string", description: "Required when setting --level hard as an agent: quote the user's explicit instruction" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const before = board.require(positionals.task);
            requireManage(c, "edit", before);
            const review = options.review !== undefined ? parseReview(options.review) : undefined;
            const level = options.level !== undefined ? parseLevel(options.level) : undefined;
            const hardReason = hardTierReason(c, level, options["user-said"], before.hardReason);
            if (review !== undefined) requireReviewChoice(c, review, before);
            if (options.goal !== undefined && c.kind === "coordinator" &&
                (/^none$/i.test(options.goal) || goalRef(options.goal) !== c.task.goalId))
              throw new PluginCliError("A lead manages only its own goal.", { code: "forbidden" });
            if (options.to !== undefined && normalizeHandle(options.to) === "writer" && c.kind !== "user")
              throw new PluginCliError("Give @writer work as a message, not a task.", { code: "use_ask", hint: 'bb bbot ask @writer "..."' });
            if (options.to !== undefined && c.kind !== "user" && c.kind !== "chief" && !(c.kind === "coordinator" && before.parentId === c.task.id))
              throw new PluginCliError("Only the user, the Chief or the goal's lead can reassign a job.", { code: "forbidden", hint: 'Ask the Chief: `bb bbot ask chief "..."`.' });
            let t = await board.update(
              positionals.task,
              {
                ...(options.title !== undefined ? { title: options.title } : {}),
                ...(options.brief !== undefined ? { brief: options.brief } : {}),
                ...(options["for-user"] !== undefined ? { userIntro: plainWords(options["for-user"], INTRO_WORDS, "--for-user") } : {}),
                ...(options["outcome-for-user"] !== undefined ? { userOutcome: plainWords(options["outcome-for-user"], OUTCOME_WORDS, "--outcome-for-user") } : {}),
                ...(options.goal !== undefined ? { goalId: /^none$/i.test(options.goal) ? null : goalRef(options.goal) } : {}),
                ...(options.to !== undefined ? { assignee: options.to ? normalizeHandle(options.to) : null } : {}),
                ...(options.depends !== undefined ? { dependsOn: list(options.depends) } : {}),
                ...(options.labels !== undefined ? { labels: list(options.labels) } : {}),
                ...(review !== undefined ? { reviewMode: review } : {}),
                ...(options.harness !== undefined ? { harness: options.harness || null } : {}),
                ...(options["harness-reason"] !== undefined ? { harnessReason: options["harness-reason"] } : {}),
                ...(hardReason ? { hardReason } : {}),
                ...(level !== undefined ? { level } : {}),
              },
              actorOf(c),
            );
            let harnessNote = "";
            if (t.kind === "task" && t.threadId && (options.harness !== undefined || options.level !== undefined || options.to !== undefined)) {
              const res = await moveJobThread(t.id);
              t = board.require(t.id);
              if (res.outcome === "moved") {
                harnessNote = `\nMoved live thread ${t.threadId} in place to ${res.target}.`;
              } else if (res.outcome === "pending") {
                harnessNote = `\nQueued in-place move for live thread ${t.threadId} to ${res.target} when idle.`;
              } else if (res.outcome === "cross_provider") {
                harnessNote = `\nOverride recorded (${res.target}), but live thread ${t.threadId} stays on ${res.current ?? res.currentProvider} (different provider: ${res.currentProvider} → ${res.profile.providerId}; use \`bb bbot relaunch ${t.id}\` to start a fresh thread).`;
              }
            }
            return out(options.json, t, `Updated ${taskLine(t)}${harnessNote}`);
          },
        }),
        rename: cliCommand({
          summary: "Give a task a clearer name (its old name keeps working)",
          positionals: [
            { name: "task", description: "Current task name", required: true },
            { name: "name", description: "New name, 2-4 words, e.g. api-load-test", required: true },
          ],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            requireManage(c, "rename", board.require(positionals.task));
            const t = await board.rename(positionals.task, positionals.name, actorOf(c));
            return { exitCode: 0, stdout: `Renamed to ${t.id}.` };
          },
        }),
        move: cliCommand({
          summary: "Move a job to another column (running starts it; cancelled stops it; done skips review: user or chief, or the goal's lead once review stopped converging)",
          positionals: [
            { name: "task", description: "Job id", required: true },
            { name: "status", description: TASK_STATUSES.join(" | "), required: true },
          ],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            const task = board.require(positionals.task);
            const [status] = statusList(positionals.status) ?? [];
            requireManage(c, "move", task);
            if (status === "needs_you" && c.kind !== "user")
              throw new Error("Use bb bbot block " + task.id + ' --reason "<what is needed and why>" to propose a pause.');
            // A goal's lead may settle its own job after review stopped converging.
            const settles = c.kind === "coordinator" && task.kind === "task" && task.status === "needs_you" && task.reviewRounds >= MAX_REVIEW_ROUNDS;
            if (status === "done" && !settles) requireUserOrChief(c, "mark a job Done without review");
            if (status === "done" && task.status === "review" && task.attention === CRITIC_SIGNOFF) requireSignoff(c, task, true);
            return { exitCode: 0, stdout: taskLine(await board.move(task.id, status as TaskStatus, null, actorOf(c))) };
          },
        }),
        start: cliCommand({
          summary: "Start a job's agent now, or a goal's lead",
          positionals: [{ name: "task", description: "Job or goal id", required: true }],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            requireManage(c, "start", board.require(positionals.task));
            const t = await board.start(positionals.task, actorOf(c));
            return { exitCode: 0, stdout: `${taskLine(t)}${t.kind === "task" ? `\n  ${eta.estimate(t).text}` : ""}` };
          },
        }),
        relaunch: cliCommand({
          summary: "Move a task to a fresh agent on the harness its tier now resolves to, with the old thread as context (user or chief)",
          positionals: [{ name: "task", description: "Task or goal name", required: true }],
          options: {
            level: { type: "string", description: "Set its tier first: light, standard or hard (hard requires --user-said for agent callers)" },
            "user-said": { type: "string", description: "Required when setting --level hard as an agent: quote the user's explicit instruction" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "relaunch a task");
            if (options.level) {
              const lvl = parseLevel(options.level);
              const before = board.require(positionals.task);
              const hardReason = hardTierReason(c, lvl, options["user-said"], before.hardReason);
              await board.update(positionals.task, { level: lvl, ...(hardReason ? { hardReason } : {}) }, actorOf(c));
            }
            const t = await board.relaunch(positionals.task, actorOf(c));
            return { exitCode: 0, stdout: taskLine(t) };
          },
        }),
        stop: cliCommand({
          summary: "Stop a job's agent (and its reviewer and watchers); it moves to Needs you",
          positionals: [{ name: "task", description: "Job id", required: true }],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            requireManage(c, "stop", board.require(positionals.task));
            return { exitCode: 0, stdout: taskLine(await board.stop(positionals.task, actorOf(c))) };
          },
        }),
        done: cliCommand({
          summary: "Report this thread's job as finished (sends it to review)",
          positionals: [{ name: "task", description: "Job id (default: this thread's job)" }],
          options: {
            summary: { type: "string", required: true, description: "Outcome with the evidence a reviewer needs: paths, MR/job links, numbers" },
            "for-user": { type: "string", required: true, description: `For the user, in plain words: what came of it, what it means, what is next (at most ${OUTCOME_WORDS} words)` },
            task: { type: "string", description: "Job id (default: this thread's job)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const task = resolveTask(positionals.task ?? options.task, c, ["worker", "coordinator"]);
            const own = "task" in c && c.task.id === task.id && (c.kind === "worker" || c.kind === "coordinator");
            if (!own) requireManage(c, "report done for", task);
            const t = await board.agentDone(task.id, options.summary, actorOf(c), plainWords(options["for-user"], OUTCOME_WORDS, "--for-user"));
            const next =
              t.status === "done"
                ? t.reviewMode === "after" ? "It is Done; a fresh @critic review checks it alongside and sends any findings to your owner. Stop now." : "It is Done."
                : t.attention === CRITIC_SIGNOFF
                  ? "@critic checks it against the user's goals before it is complete; stop now."
                  : t.reviewMode === "agent"
                    ? "A fresh @critic review checks it; stop now."
                    : "The user reviews it; stop now.";
            return { exitCode: 0, stdout: `${t.id} reported done. ${next}` };
          },
        }),
        block: cliCommand({
          summary: "Propose a pause for missing input or a decision",
          positionals: [{ name: "task", description: "Job id (default: this thread's job)" }],
          options: {
            reason: { type: "string", required: true, description: "What input you need, from whom and why" },
            task: { type: "string", description: "Job id (default: this thread's job)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const task = resolveTask(positionals.task ?? options.task, c, ["worker", "coordinator"]);
            if (!("task" in c && c.task.id === task.id)) requireManage(c, "block", task);
            return propose(c, "block", task.id, "Pause " + task.id, options.reason);
          },
        }),
        note: cliCommand({
          summary: "Add a progress note to a job's activity log",
          positionals: [{ name: "text", description: "Note text", required: true, variadic: true }],
          options: { task: { type: "string", description: "Job id (default: this thread's job)" } },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const task = resolveTask(options.task, c, ["worker", "coordinator", "reviewer"]);
            if (!isTeamThread(c)) requireManage(c, "add notes to", task);
            board.note(task.id, positionals.text.join(" "), actorOf(c));
            return { exitCode: 0, stdout: `Noted on ${task.id}.` };
          },
        }),
        review: cliCommand({
          summary: "Give the review verdict for a job in Review (its reviewer, the user, or the chief on the user's word)",
          positionals: [{ name: "task", description: "Job id (default: the job this thread reviews)" }],
          options: {
            approve: { type: "boolean", description: "Approve: the job moves to Done" },
            changes: { type: "string", description: "Request changes: numbered defects with evidence and fixes" },
            notes: { type: "string", description: "What you checked (with --approve)" },
            task: { type: "string", description: "Job id" },
          },
          constraints: [{ kind: "exactly-one", options: ["approve", "changes"] }],
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const task = resolveTask(positionals.task ?? options.task, c, ["reviewer"]);
            if (task.status === "review" && task.attention === CRITIC_SIGNOFF) requireSignoff(c, task, !!options.approve);
            else if (!(c.kind === "reviewer" && c.task.id === task.id)) requireUserOrChief(c, "give another job's review verdict");
            const t = await board.review(task.id, options.approve ? "approve" : "changes", options.approve ? (options.notes ?? null) : (options.changes ?? null), actorOf(c));
            return { exitCode: 0, stdout: `${t.id}: ${STATUS_LABEL[t.status]}. The review is recorded.` };
          },
        }),
        reply: cliCommand({
          summary: "Send information to a job's agent (only its manager or awaited answerer resumes a held job)",
          positionals: [
            { name: "task", description: "Job id", required: true },
            { name: "text", description: "Message", required: true, variadic: true },
          ],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            const target = board.require(positionals.task);
            if (!isTeamThread(c)) requireManage(c, "message the agent of", target);
            if ("threadId" in c && c.threadId === target.threadId) throw new PluginCliError(`That is this thread (${target.id}).`, { code: "self" });
            const canManageOrAnswer = mayManage(c, target) || answersJob(c, target);
            const info = await directJobSender(c, target);
            const t = await board.reply(target.id, positionals.text.join(" "), actorOf(c), info.replyTo, info.sender, {
              canResume: canManageOrAnswer,
              from: info.from,
              replyHint: info.replyHint,
            });
            return { exitCode: 0, stdout: `Sent to ${t.id}'s agent.` };
          },
        }),
        adopt: cliCommand({
          summary: "Put an existing bb thread on the board as a job",
          options: {
            thread: { type: "string", description: "Thread id (default: this thread)" },
            parent: { type: "string", description: "Parent goal" },
          },
          run: async ({ options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "put threads on the board");
            const threadId = options.thread ?? ctx.threadId;
            if (!threadId) throw new PluginCliError("No thread given.", { code: "thread_required", hint: "Pass --thread thr_..." });
            const t = await board.adopt(threadId, options.parent ?? null, actorOf(c));
            return { exitCode: 0, stdout: `Adopted as ${taskLine(t)}` };
          },
        }),
        "pause propose": cliCommand({
          summary: "Submit a Chief or goal lead's Needs you question for review",
          positionals: [{ name: "question", required: true, variadic: true, description: "Exact question for the user" }],
          options: { reason: { type: "string", required: true, description: "Why work needs the user's decision" } },
          run: ({ positionals, options }, ctx) => {
            const front = ctx.threadId && frontThread(ctx.threadId);
            if (!front) throw new PluginCliError("Only the Chief or a goal lead proposes user decisions.", { code: "forbidden" });
            const task = front.goalId === null ? null : team.goalById(front.goalId).planTaskId;
            return propose(caller(ctx.threadId), "decision", task, positionals.question.join(" "), options.reason);
          },
        }),
        "pause review": cliCommand({
          summary: "@critic allows a question through or returns it to the agent with the reason and applicable rule",
          positionals: [{ name: "id", required: true, description: "Proposal P-n" }],
          options: {
            allow: { type: "boolean", description: "Forward for decision without approving any action" },
            return: { type: "string", description: "Why to continue and what to do next" },
            basis: { type: "string", description: "Rule or user quote supporting a return" },
          },
          constraints: [{ kind: "exactly-one", options: ["allow", "return"] }],
          run: async ({ positionals, options }, ctx) => {
            const id = numId(positionals.id, "P");
            if (!ctx.threadId || team.handleForDesk(ctx.threadId) !== CRITIC || pause(id).thread_id === ctx.threadId)
              throw new PluginCliError("Only the independent @critic desk can review.", { code: "forbidden" });
            if (!options.allow && (!options.return?.trim() || !options.basis?.trim())) throw new Error("Give --return and --basis with a rule or quote.");
            const p = settlePause(id, ctx.threadId, options.allow ? undefined : `${options.return} Basis: ${options.basis}`);
            if (p.wake) await wakeProposer(id);
            return { exitCode: 0, stdout: `P-${id} ${p.verdict} after ${p.decided_at! - p.created_at} ms.${p.approval_id ? ` Pending A-${p.approval_id}.` : ""} No action approved.` };
          },
        }),
        "pause answered": cliCommand({
          summary: "Record that the user answered a Needs you question shown in your conversation (Chief, goal lead or user)",
          positionals: [{ name: "id", description: "Proposal P-n; optional when one question is open in this conversation" }],
          options: { quote: { type: "string", required: true, description: "The user's answer, in their words" } },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const front = ctx.threadId ? frontThread(ctx.threadId) : null;
            if (!front && c.kind !== "user") throw new PluginCliError("Only the Chief, a goal lead or the user records answers.", { code: "forbidden" });
            if (!options.quote.trim()) throw new PluginCliError("Give --quote with the user's answer.", { code: "quote_required" });
            const open = db.prepare(`SELECT * FROM pause_reviews WHERE kind = 'decision' AND shown_at IS NOT NULL AND answered_at IS NULL
              AND (? IS NULL OR thread_id = ?) ORDER BY id`).all(front ? ctx.threadId : null, front ? ctx.threadId : null) as Pause[];
            const id = positionals.id ? numId(positionals.id, "P") : null;
            const target = id !== null ? open.find((p) => p.id === id) : open.length === 1 ? open[0] : undefined;
            if (!target)
              throw new PluginCliError(id !== null ? `P-${id} is not an open question shown${front ? " in this conversation" : ""}.`
                : open.length ? `${open.length} questions are open here; name one: ${open.map((p) => `P-${p.id}`).join(", ")}.` : "No open question is shown here.",
                { code: "not_open" });
            db.prepare("UPDATE pause_reviews SET answered_at = ?, explanation = COALESCE(explanation, '') || ? WHERE id = ? AND answered_at IS NULL")
              .run(Date.now(), `${target.explanation ? "\n" : ""}User answered: ${clip(options.quote.trim(), 600)}`, target.id);
            if (target.task_id) board.log(target.task_id, actorOf(c), "status", `The user answered: ${clip(options.quote.trim(), 400)}`);
            changed();
            return { exitCode: 0, stdout: `P-${target.id} recorded as answered.` };
          },
        }),
        "pause show": cliCommand({
          summary: "Inspect your proposal or its review time",
          positionals: [{ name: "id", required: true, description: "Proposal P-n" }],
          run: ({ positionals }, ctx) => {
            const p = pause(numId(positionals.id, "P"));
            if ((ctx.threadId ?? null) !== p.thread_id && (!ctx.threadId || team.handleForDesk(ctx.threadId) !== CRITIC))
              throw new PluginCliError("Only the proposer and @critic can inspect a proposal.", { code: "forbidden" });
            return { exitCode: 0, stdout: JSON.stringify(p) };
          },
        }),
        "approval request": cliCommand({
          summary: "Propose an approval request for review before it reaches the Chief or goal lead",
          positionals: [{ name: "action", description: /* @site exampleAction */ "The exact action, e.g. 'merge group/project!123'", required: true, variadic: true }],
          options: {
            details: { type: "string", required: true, description: "Why, what changes, how to undo, evidence links" },
            task: { type: "string", description: "Related job id (default: this thread's job)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const taskId = options.task ? board.require(options.task).id : "task" in c ? c.task.id : null;
            return propose(c, "approval", taskId, positionals.action.join(" "), options.details);
          },
        }),
        "goal add": cliCommand({
          aliases: ["objective add"],
          summary: "Record one of the user's goals in their words (@critic, the chief or the user)",
          positionals: [{ name: "text", description: "The goal, in the user's words", required: true, variadic: true }],
          options: {
            title: { type: "string", required: true, description: /* @site exampleGoal */ "Board name, also the lead's name: a short slug '<model or topic>-<target>' in the user's words, e.g. docs-index or search-v2.1" },
            criteria: { type: "string", description: "What done means: criteria and constraints the user stated or clearly implied" },
            "lead-title": { type: "string", description: /* @site exampleLead */ "Lead thread name: the goal's slug (defaults to --title when that is a slug), e.g. search-v2.1" },
            "lead-from": { type: "string", description: /* @site helpReuseLead */ "Reuse the live lead thread of a closed related or follow-on goal, e.g. O-n" },
            level: { type: "string", description: "user-facing (the default for goal leads)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireCriticOrChief(c, "record a goal");
            if (options.level && options.level.trim().toLowerCase() !== "user-facing") {
              throw new PluginCliError("Goal leads always run on user-facing; omit --level.", { code: "invalid_value" });
            }
            const title = plainWords(options.title, TITLE_WORDS, "Goal title", { slugStyle: true });
            const leadTitle = explicitLeadTitle(options["lead-title"]);
            let reuse: { from: Goal; threadId: string } | null = null;
            if (options["lead-from"] !== undefined) {
              const from = team.goalById(goalRef(options["lead-from"]));
              if (from.status === "open") {
                throw new PluginCliError(`O-${from.id} is still open; close it first (\`bb bbot goal met\` or \`bb bbot goal drop\`), or extend O-${from.id} directly.`, { code: "goal_open" });
              }
              if (!from.leadThreadId) {
                throw new PluginCliError(`O-${from.id} has no lead thread to reuse.`, { code: "no_lead" });
              }
              const owner = team.goalForThread(from.leadThreadId);
              if (owner && owner.status === "open") {
                throw new PluginCliError(`O-${from.id}'s lead thread already leads open goal O-${owner.id}; close O-${owner.id} first.`, { code: "lead_in_use" });
              }
              if ((await persistentState(from.leadThreadId)) === "missing") {
                throw new PluginCliError(`O-${from.id}'s lead thread (@thread:${from.leadThreadId}) is no longer live (archived or deleted).`, { code: "lead_missing" });
              }
              reuse = { from, threadId: from.leadThreadId };
            }
            const text = positionals.text.join(" ");
            const id = team.addGoal(text, options.criteria ?? "", title, "user-facing", leadTitle);
            const hasBrief = Boolean(text.trim() && options.criteria?.trim());
            if (reuse) {
              const plan = board.attachGoalLead(id, reuse.threadId, reuse.from.id, actorOf(c), hasBrief);
              const o = team.goalById(id);
              await bb.sdk.threads.update({ threadId: reuse.threadId, title: o.leadTitle }).catch((e) => bb.log.warn(`rename lead O-${id}: ${String(e)}`));
              const handoff = [
                `[bbot] You now lead O-${o.id} (${o.title ?? o.text}), carrying over from O-${reuse.from.id}.`,
                `Goal: ${o.text}`,
                ...(o.criteria ? [`Done when: ${o.criteria}`] : []),
                hasBrief
                  ? `Start planning from this goal and its criteria now. Use --goal O-${o.id} for new jobs, \`bb bbot map O-${o.id}\` and \`bb bbot list --parent ${plan.id}\` to track it, and \`bb bbot done\` when all criteria are met. Wait for the user or a team update before briefing the user.`
                  : "Wait for the user or a team update before discussing the work.",
              ].join("\n");
              await board.send(reuse.threadId, handoff).catch((e) => bb.log.warn(`notify reused lead O-${id}: ${String(e)}`));
              team.feedLog(label(c), "goal", `O-${id} (lead from O-${reuse.from.id}): ${text}`, plan.id, CRITIC);
              changed();
              return { exitCode: 0, stdout: `Recorded O-${id} (reusing lead from O-${reuse.from.id}). ${hasBrief ? "The lead has the goal and criteria." : "The goal stays Backlog until it has clear words and criteria."} Lead: @thread:${reuse.threadId}` };
            }
            team.feedLog(label(c), "goal", `O-${id}: ${text}`, null, CRITIC);
            changed();
            const lead = await ensureGoalLead(id, hasBrief).catch((e) => {
              bb.log.warn(`lead O-${id}: ${String(e)}`);
              return null;
            });
            const plan = board.require(team.goalById(id).planTaskId!);
            return { exitCode: 0, stdout: lead
              ? `Recorded O-${id}. ${plan.status === "running" ? "The lead has the goal and criteria." : "The goal stays Backlog until it has clear words and criteria."} Lead: @thread:${lead}`
              : `Recorded O-${id}. The dispatcher will retry opening${plan.status === "ready" ? " and briefing" : ""} its lead.` };
          },
        }),
        "goal met": cliCommand({
          aliases: ["objective met"],
          summary: "Mark a goal met, with the evidence that satisfies the user's words (@critic or the user)",
          positionals: [{ name: "id", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true }],
          options: { evidence: { type: "string", required: true, description: "Links and numbers showing each criterion is met" } },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            if (!(c.kind === "user" || (c.kind === "desk" && c.handle === CRITIC)))
              throw new PluginCliError("Only @critic (or the user) marks a goal met.", { code: "forbidden", hint: 'Ask for sign-off: `bb bbot ask @critic "sign off O-n: <evidence>"`.' });
            const id = goalRef(positionals.id);
            const goal = team.goalById(id);
            if (goal.planTaskId) requireSignoff(c, board.require(goal.planTaskId), true);
            const o = board.closeGoal(id, "met", options.evidence, actorOf(c));
            await board.notifyGoalSignoff(o, `O-${id} is signed off. Send the user the outcome with its evidence.\n${options.evidence}`);
            team.feedLog(label(c), "goal", `O-${o.id} met: ${options.evidence}`, null, CRITIC);
            changed();
            return { exitCode: 0, stdout: `O-${o.id} is met.` };
          },
        }),
        "goal cadence": cliCommand({
          summary: "Set an open goal's daytime progress interval (default 2h, overnight 4h)",
          positionals: [
            { name: "id", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true },
            { name: "interval", description: "1h to 4h, e.g. 90m or 2h", required: true },
          ],
          run: async ({ positionals }, ctx) => {
            const goal = team.goalById(goalRef(positionals.id));
            const c = caller(ctx.threadId);
            if (c.kind !== "user" && c.kind !== "chief" && goal.leadThreadId !== ctx.threadId)
              throw new PluginCliError("Only this goal's lead, the Chief or the user can change its interval.", { code: "forbidden" });
            if (goal.status !== "open") throw new PluginCliError(`O-${goal.id} is closed.`, { code: "goal_closed" });
            const interval = cadenceMinutes(positionals.interval);
            if (interval === null) throw new PluginCliError("Use 1h to 4h, e.g. 90m or 2h.", { code: "invalid_value" });
            db.prepare("UPDATE goals SET cadence_minutes = ? WHERE id = ?").run(interval, goal.id);
            const schedule = team.goalProgress().find((g) => g.id === goal.id)!;
            return { exitCode: 0, stdout: `O-${goal.id} · ${progressLine(schedule)}` };
          },
        }),
        "goal wait": cliCommand({
          summary: "Show why the lead cannot proceed, without changing user holds or reminders",
          positionals: [{ name: "id", description: "Goal id, e.g. O-n", required: true }],
          options: {
            reason: { type: "string", description: "What the lead is waiting for" },
            clear: { type: "boolean", description: "Clear the lead's wait when work can proceed" },
          },
          run: async ({ positionals, options }, ctx) => {
            const goal = team.goalById(goalRef(positionals.id));
            const c = caller(ctx.threadId);
            const isLead = !!ctx.threadId && goal.leadThreadId === ctx.threadId;
            if (!isLead && !(options.clear && (c.kind === "chief" || c.kind === "user")))
              throw new PluginCliError("Only this goal's lead can record a wait. The Chief or user can also clear it.", { code: "forbidden" });
            if (goal.status !== "open") throw new PluginCliError(`O-${goal.id} is closed.`, { code: "goal_closed" });
            const reason = options.reason?.trim();
            if (options.clear ? options.reason !== undefined : !reason)
              throw new PluginCliError("Provide a reason with --reason or clear it with --clear.", { code: "invalid_value" });
            const wait = reason ? clip(reason, 1000) : null;
            team.setStr(`leadWait:${goal.id}`, wait);
            const text = wait ? `Lead wait: ${wait}` : "Lead wait cleared";
            if (goal.planTaskId) board.log(goal.planTaskId, actorOf(c), "wait", text);
            changed();
            return { exitCode: 0, stdout: `O-${goal.id} · ${text}` };
          },
        }),
        "goal hold": cliCommand({
          aliases: ["objective hold"],
          summary: "Record or clear a user hold on an open goal (pauses parallel-work checks and progress reminders; lead, Chief, or user)",
          positionals: [{ name: "id", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true }],
          options: {
            reason: { type: "string", description: "Why the user put the goal on hold (quote them)" },
            clear: { type: "boolean", description: "Clear the recorded user hold and resume parallel-work checks" },
          },
          run: async ({ positionals, options }, ctx) => {
            const goal = team.goalById(goalRef(positionals.id));
            const c = caller(ctx.threadId);
            const isLead = goal.leadThreadId === ctx.threadId || (c.kind === "coordinator" && c.task.goalId === goal.id);
            if (c.kind !== "user" && c.kind !== "chief" && !isLead)
              throw new PluginCliError("Only this goal's lead, the Chief or the user can record or clear a user hold.", { code: "forbidden" });
            if (goal.status !== "open") throw new PluginCliError(`O-${goal.id} is closed.`, { code: "goal_closed" });
            const hasReason = options.reason !== undefined && options.reason.trim().length > 0;
            if (options.clear && hasReason)
              throw new PluginCliError("Pass either --reason or --clear, not both.", { code: "invalid_value" });
            if (!options.clear && !hasReason)
              throw new PluginCliError('Provide the user\'s hold reason with --reason "..." or clear it with --clear.', { code: "invalid_value" });
            const updated = team.setGoalUserHold(goal.id, options.clear ? null : options.reason!.trim());
            if (updated.planTaskId) {
              board.log(
                updated.planTaskId,
                actorOf(c),
                "hold",
                options.clear ? "User hold cleared" : `User hold recorded: ${updated.userHoldReason}`,
              );
            }
            team.feedLog(
              label(c),
              "goal",
              options.clear ? `O-${updated.id} user hold cleared` : `O-${updated.id} on user hold: ${updated.userHoldReason}`,
              updated.planTaskId,
              CRITIC,
            );
            changed();
            return {
              exitCode: 0,
              stdout: options.clear
                ? `O-${updated.id} user hold cleared.`
                : `O-${updated.id} on user hold: ${updated.userHoldReason}`,
            };
          },
        }),
        "goal reopen": cliCommand({
          aliases: ["objective reopen"],
          summary: "Reopen a closed goal when the user asks for follow-up work (the chief, the goal's lead, or the user)",
          positionals: [{ name: "id", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true }],
          options: { note: { type: "string", required: true, description: "The user's words asking to reopen or extend the goal" } },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const id = goalRef(positionals.id);
            const allowed = c.kind === "user" || c.kind === "chief" || (c.kind === "coordinator" && c.task.goalId === id);
            if (!allowed)
              throw new PluginCliError("Only the Chief, the goal's lead, or the user can reopen a goal.", {
                code: "forbidden",
                hint: `Ask the Chief or O-${id}'s lead to reopen it.`,
              });
            const note = options.note.trim();
            if (!note) throw new PluginCliError("Provide the user's words in --note.", { code: "invalid_value" });
            const o = board.reopenGoal(id, note, actorOf(c));
            const lead = await ensureGoalLead(id).catch((e) => {
              bb.log.warn(`reopen lead O-${id}: ${String(e)}`);
              return o.leadThreadId;
            });
            team.feedLog(label(c), "goal", `O-${o.id} reopened: ${note}`, o.planTaskId, CRITIC);
            if (criticOn()) {
              team.inboxPush(
                o.planTaskId,
                `GOAL REOPENED O-${o.id} (${o.title ?? o.text}) by ${label(c)}: ${clip(note, 1200)} — extend its criteria with \`bb bbot goal edit O-${o.id} --criteria "…"\` if needed; fresh @critic sign-off is required before it can be marked met again.`,
                CRITIC,
                true,
              );
            }
            changed();
            return { exitCode: 0, stdout: lead ? `O-${o.id} reopened. Lead: @thread:${lead}` : `O-${o.id} reopened.` };
          },
        }),
        link: cliCommand({
          summary: "Link two tasks on their goal's map: a needs b (waits for it), a feeds b (its result is used by b), a replaces b, or a related b",
          positionals: [
            { name: "a", description: "Task name", required: true },
            { name: "rel", description: "needs | feeds | replaces | related", required: true },
            { name: "b", description: "Task name", required: true },
          ],
          options: { remove: { type: "boolean", description: "Remove this link instead" } },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const rel = positionals.rel.toLowerCase();
            if (!(LINK_RELS as readonly string[]).includes(rel)) throw new PluginCliError(`The relation is one of: ${LINK_RELS.join(", ")}.`, { code: "invalid_value" });
            if (options.remove) {
              const a = mapRef(positionals.a);
              const b = mapRef(positionals.b);
              const n = team.unlink(a, rel as LinkRel, b);
              changed();
              return { exitCode: 0, stdout: n ? `Removed: ${a} ${rel} ${b}.` : "No such link." };
            }
            const taskRef = (raw: string) => {
              const v = raw.trim();
              if (/^n-?\d+$/i.test(v)) throw new PluginCliError("Map boxes (N-n) are retired; link real agent tasks instead.", { code: "retired" });
              const t = board.require(v);
              if (t.kind !== "task") throw new PluginCliError(`"${t.id}" is a goal lead, not an agent task.`, { code: "invalid_value" });
              return t.id;
            };
            const a = taskRef(positionals.a);
            const b = taskRef(positionals.b);
            team.link(a, rel as LinkRel, b, label(c));
            changed();
            return { exitCode: 0, stdout: `Linked: ${a} ${rel} ${b}.` };
          },
        }),
        "map add": cliCommand({
          summary: "Retired: the goal map shows only agent tasks (no milestone or decision boxes)",
          positionals: [
            { name: "goal", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true },
            { name: "label", description: "Short label", required: true, variadic: true },
          ],
          options: { decision: { type: "boolean", description: "Retired option" } },
          run: () => {
            throw new PluginCliError("Milestone and decision boxes are retired. The goal map shows only agent tasks; add a task with `bb bbot add ... --goal O-n` instead.", { code: "retired" });
          },
        }),
        "map done": cliCommand({
          summary: "Retired: map boxes (N-n) are no longer shown",
          positionals: [{ name: "id", description: "Map box, e.g. N-3", required: true }],
          run: () => {
            throw new PluginCliError("Map boxes (N-n) are retired and no longer shown on the goal map.", { code: "retired" });
          },
        }),
        "map rm": cliCommand({
          summary: "Remove a retired map box and its links",
          positionals: [{ name: "id", description: "Map box, e.g. N-3", required: true }],
          run: ({ positionals }, ctx) => {
            requireUserOrChief(caller(ctx.threadId), "remove map boxes");
            team.removeMapNode(idNum(positionals.id, "N"));
            changed();
            return { exitCode: 0, stdout: "Removed." };
          },
        }),
        map: cliCommand({
          summary: "Print a goal's map: its agent tasks and links",
          positionals: [{ name: "goal", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true }],
          run: ({ positionals }) => {
            const oid = idNum(positionals.goal, "O");
            const o = team.goalById(oid);
            const tasks = board.list({ includeArchived: true }).filter((t) => t.goalId === oid && t.status !== "cancelled" && t.kind === "task");
            const ids = new Set(tasks.map((t) => t.id));
            const lines = [
              `O-${o.id} ${o.title ?? o.text}`,
              ...tasks.filter((t) => t.status !== "done").map((t) => `  ${t.id} [${taskStatusLabel(t.status, t.awaitingFollowUp, t.heldBy)}]`),
              "Links:",
              ...team.links().filter((l) => !l.a.startsWith("N-") && !l.b.startsWith("N-") && (ids.has(l.a) || ids.has(l.b))).map((l) => `  ${l.a} ${l.rel} ${l.b}`),
              ...tasks.flatMap((t) => t.dependsOn.map((d) => `  ${t.id} needs ${d} (dependency)`)),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        "goal edit": cliCommand({
          aliases: ["objective edit"],
          summary: "Correct a goal's wording (the user's words) or its criteria (@critic, the chief or the user)",
          positionals: [{ name: "id", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true }],
          options: {
            title: { type: "string", description: /* @site exampleTitle */ "Board name: the same short slug as the lead's name, e.g. search-v2.1 (syncs lead name when equal; override with --lead-title)" },
            text: { type: "string", description: "The goal, in the user's words" },
            criteria: { type: "string", description: "What done means" },
            "lead-title": { type: "string", description: /* @site exampleLead */ "Lead thread name: the goal's slug (defaults to --title when that is a slug), e.g. search-v2.1" },
            level: { type: "string", description: "user-facing (the default for goal leads)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireCriticOrChief(c, "edit a goal");
            const before = team.goalById(goalRef(positionals.id));
            const goalLevel = options.level ? parseGoalLevel(options.level) : undefined;
            if (goalLevel && goalLevel !== before.level && before.leadThreadId)
              throw new PluginCliError("Set the level when opening the goal to keep its existing conversations.", { code: "lead_open" });
            const o = team.editGoal(before.id, options.text ?? null, options.criteria ?? null, options.title !== undefined ? plainWords(options.title, TITLE_WORDS, "Goal title", { slugStyle: true }) : null, goalLevel,
              explicitLeadTitle(options["lead-title"]));
            if (o.status === "open") {
              board.ensureGoalPlan(o.id);
              if (o.leadThreadId && o.leadTitle !== before.leadTitle) {
                if (options["lead-title"] !== undefined) {
                  await bb.sdk.threads.update({ threadId: o.leadThreadId, title: o.leadTitle });
                } else {
                  const live = await persistentState(o.leadThreadId);
                  if (live !== "missing" && live.title === before.leadTitle) {
                    await bb.sdk.threads.update({ threadId: o.leadThreadId, title: o.leadTitle });
                  }
                }
              }
              if (!team.flag(`goalStartLegacy:${o.id}`) && !o.userHoldReason && o.text.trim() && o.criteria.trim() &&
                  ["backlog", "ready"].includes(board.require(o.planTaskId!).status)) {
                await ensureGoalLead(o.id, true).catch((e) => bb.log.warn(`brief edited goal O-${o.id}: ${String(e)}`));
              }
            }
            team.feedLog(label(c), "goal", `O-${o.id} edited: ${o.text}`, null, CRITIC);
            changed();
            return { exitCode: 0, stdout: `O-${o.id}: ${o.text}${o.criteria ? `\n  Criteria: ${o.criteria}` : ""}` };
          },
        }),
        "goal drop": cliCommand({
          aliases: ["objective drop"],
          summary: "Drop a goal the user dropped (quote them)",
          positionals: [{ name: "id", description: /* @site helpGoalId */ "Goal id, e.g. O-n", required: true }],
          options: { note: { type: "string", required: true, description: "The user's words dropping it" } },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireCriticOrChief(c, "drop a goal");
            const o = board.closeGoal(goalRef(positionals.id), "dropped", options.note, actorOf(c));
            team.feedLog(label(c), "goal", `O-${o.id} dropped: ${options.note}`, null, CRITIC);
            changed();
            return { exitCode: 0, stdout: `O-${o.id} dropped.` };
          },
        }),
        "goal lead": cliCommand({
          summary: "Get the goal's persistent lead thread",
          positionals: [{ name: "id", description: /* @site helpGoalIdAlternate */ "Goal ID, e.g. O-n", required: true }],
          run: async ({ positionals }) => {
            const id = goalRef(positionals.id);
            const goal = team.goalById(id);
            const lead = goal.status === "open" ? await ensureGoalLead(id) : goal.leadThreadId;
            return { exitCode: 0, stdout: lead ? `@thread:${lead}` : `O-${id} has no lead thread.` };
          },
        }),
        "goal list": cliCommand({
          aliases: ["objective list"],
          summary: "The user's goals (open by default)",
          options: {
            all: { type: "boolean", description: "Include met and dropped ones" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          run: ({ options }) => {
            const list = team.goals(!!options.all);
            if (options.json) return out(true, list, "");
            if (!list.length) return { exitCode: 0, stdout: "No goals recorded." };
            return {
              exitCode: 0,
              stdout: list.map((o) => `O-${o.id} [${o.status}${o.userHoldReason ? ", user hold" : ""}] ${o.title ? `${o.title} — ` : ""}${o.text}${o.criteria ? `\n  Criteria: ${o.criteria}` : ""}${o.userHoldReason ? `\n  User hold: ${o.userHoldReason}` : ""}${o.leadWaitReason ? `\n  Lead wait: ${o.leadWaitReason}` : ""}${o.note ? `\n  Note: ${o.note}` : ""}${o.leadThreadId ? `\n  Lead: @thread:${o.leadThreadId} (${o.level})` : ""}`).join("\n"),
            };
          },
        }),
        "concern raise": cliCommand({
          summary: "@critic: raise a concern with its owner (a task, @member or chief); the owner is told at once",
          positionals: [
            { name: "about", description: "Task name, @member, or chief", required: true },
            { name: "text", description: "The claim, the evidence, the gap, and what a good resolution looks like", required: true, variadic: true },
          ],
          options: {
            serious: { type: "boolean", description: "It puts a goal at risk" },
            "for-user": { type: "boolean", description: "The user must see it (for concerns about the Chief)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const isCritic = (c.kind === "desk" && c.handle === CRITIC) || c.kind === "reviewer";
            if (!isCritic && c.kind !== "user") throw new PluginCliError("Only @critic raises concerns.", { code: "forbidden", hint: 'Tell @critic: `bb bbot ask @critic "<what, evidence>"`.' });
            const target = await concernTarget(positionals.about, "threadId" in c ? c.threadId : undefined);
            const text = positionals.text.join(" ");
            const cn = team.raiseConcern({ about: target.about, taskId: target.taskId, text, serious: !!options.serious, forUser: !!options["for-user"] });
            team.feedLog(label(c), "concern", `C-${cn.id} on ${cn.about}${cn.serious ? " (serious)" : ""}: ${text}`, cn.taskId, CRITIC);
            // A review thread ends after its verdict; its desk keeps the concern going.
            if (c.kind === "reviewer") team.inboxPush(cn.taskId, `Your review of ${c.task.id} raised C-${cn.id} on ${cn.about}: ${clip(text, 900)} — ${team.tpl("Review raised a concern")}`, CRITIC);
            if (target.hold) {
              changed();
              return { exitCode: 0, stdout: `Recorded C-${cn.id}. ${target.hold}` };
            }
            await deliverConcern(cn, target.threadId);
            changed();
            return { exitCode: 0, stdout: `Raised C-${cn.id} with ${cn.about}${target.threadId ? "" : " (queued for delivery: no live thread)"}. ${team.tpl("Concern raised", { id: String(cn.id) })}` };
          },
        }),
        "concern followup": cliCommand({
          summary: "@critic: follow up on an open concern with its owner (another round)",
          positionals: [
            { name: "id", description: /* @site helpConcernId */ "Concern id, e.g. C-n", required: true },
            { name: "text", description: "What is still missing, with evidence", required: true, variadic: true },
          ],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            if (!(c.kind === "user" || (c.kind === "desk" && c.handle === CRITIC))) throw new PluginCliError("Only @critic follows up its concerns.", { code: "forbidden" });
            const cn = team.concern(idNum(positionals.id, "C"));
            if (cn.status !== "open") throw new PluginCliError(`C-${cn.id} is ${cn.status}.`, { code: "closed" });
            const target = await concernTarget(cn.about);
            const text = positionals.text.join(" ");
            team.feedLog(label(c), "concern", `C-${cn.id} follow-up: ${text}`, cn.taskId, CRITIC);
            if (target.hold) return { exitCode: 0, stdout: target.hold };
            await deliverConcern({ ...cn, text: `Follow-up: ${text}\n(Original: ${clip(cn.text, 600)})`, forUser: false }, target.threadId);
            changed();
            return { exitCode: 0, stdout: `Sent the follow-up on C-${cn.id} to ${cn.about}.` };
          },
        }),
        "concern resolve": cliCommand({
          summary: "@critic: close a concern once the evidence settles it",
          positionals: [{ name: "id", description: /* @site helpConcernId */ "Concern id, e.g. C-n", required: true }],
          options: { note: { type: "string", required: true, description: "What settled it" } },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            if (!(c.kind === "user" || (c.kind === "desk" && c.handle === CRITIC)))
              throw new PluginCliError("Only @critic (or the user) closes a concern.", { code: "forbidden", hint: 'Answer it: `bb bbot ask @critic "C-n: <fixed how, or why not>"`.' });
            const cn = team.updateConcern(idNum(positionals.id, "C"), { status: "resolved", resolution: options.note });
            team.feedLog(label(c), "concern", `C-${cn.id} resolved: ${options.note}`, cn.taskId, CRITIC);
            changed();
            return { exitCode: 0, stdout: `C-${cn.id} resolved.` };
          },
        }),
        "concern escalate": cliCommand({
          summary: "@critic: take an unresolved concern to the Chief (or, when it is about the chief, to the user's dashboard)",
          positionals: [{ name: "id", description: /* @site helpConcernId */ "Concern id, e.g. C-n", required: true }],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            if (!(c.kind === "user" || (c.kind === "desk" && c.handle === CRITIC))) throw new PluginCliError("Only @critic escalates its concerns.", { code: "forbidden" });
            let cn = team.concern(idNum(positionals.id, "C"));
            const aboutChief = cn.about === "chief";
            if (aboutChief) cn = team.updateConcern(cn.id, { forUser: true });
            const concernRecipient = team.inboxPush(
              cn.taskId,
              aboutChief
                ? `CONCERN C-${cn.id} about YOU, flagged for the USER by @critic: ${clip(cn.text, 1200)}
  ${team.tpl("Concern for the user")}`
                : `CONCERN C-${cn.id} escalated by @critic (on ${cn.about}, unresolved): ${clip(cn.text, 1200)}\n  ${team.tpl("Concern escalated")}`,
            );
            if (aboutChief) notice("The reviewer needs you", clip(cn.text, 240), cn.taskId);
            const recipientName = concernRecipient.startsWith("goal:") ? `O-${concernRecipient.slice(5)}'s lead` : "the Chief";
            team.feedLog(label(c), "concern", `C-${cn.id} escalated${aboutChief ? " to the user" : ` to ${recipientName}`}`, cn.taskId, CRITIC);
            await flushMailbox(concernRecipient, true);
            changed();
            return { exitCode: 0, stdout: `C-${cn.id} escalated${aboutChief ? "; it is on the user's dashboard" : ` to ${recipientName}`}.` };
          },
        }),
        "concern list": cliCommand({
          summary: "@critic's concerns (open by default)",
          options: { all: { type: "boolean", description: "Include resolved ones" } },
          run: ({ options }) => {
            const list = team.concerns(!!options.all);
            if (!list.length) return { exitCode: 0, stdout: "No open concerns." };
            return {
              exitCode: 0,
              stdout: list
                .map((x) => `C-${x.id} [${x.status}] on ${x.about}${x.serious ? " (serious)" : ""}${x.forUser ? " (for the user)" : ""} · ${pt(x.createdAt)}\n  ${x.text}${x.resolution ? `\n  Resolution: ${x.resolution}` : ""}`)
                .join("\n"),
            };
          },
        }),
        "approval list": cliCommand({
          summary: "List approval requests (pending first)",
          options: { all: { type: "boolean", description: "Include decided ones" }, json: { type: "boolean", description: "Machine-readable output" } },
          run: ({ options }) => {
            const as = team.approvals(options.all);
            return out(options.json, as, as.length ? as.map(approvalLine).join("\n") : "No pending approvals.");
          },
        }),
        "approval evidence": cliCommand({
          summary: "Show the recorded question and verbatim reply for an approval decision",
          positionals: [{ name: "id", description: "Internal approval ID", required: true }],
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          run: ({ positionals, options }) => {
            const approval = team.approval(numId(positionals.id, "A"));
            const evidence = db.prepare(`SELECT thread_id, question_seq, reply_seq, action, question, quote, decision, replied_at, reviewed_by, reviewed_at,
                standing_until, standing_from
              FROM approval_reply_evidence WHERE approval_id = ? ORDER BY replied_at, reply_seq`).all(approval.id) as {
                standing_until: number | null; standing_from: number | null;
                thread_id: string; question_seq: number | null; reply_seq: number; action: string;
                question: string | null; quote: string; decision: ApprovalDecision; replied_at: number; reviewed_by: string | null; reviewed_at: number | null;
              }[];
            const lines = evidence.map((row) => [
              `${row.decision} at ${pt(row.replied_at)}: ${row.action}`,
              row.question_seq === null ? "" : `Question (@thread:${row.thread_id}#msg=${row.question_seq}): ${row.question}`,
              row.standing_from === null ? "" : `Standing approval given without a question${row.standing_until === null ? ", for this request only" : `, until ${pt(row.standing_until)}`}${row.standing_from !== approval.id ? ` (recorded under A-${row.standing_from})` : ""}`,
              `Reply (@thread:${row.thread_id}#msg=${row.reply_seq}): ${row.quote}`,
              row.reviewed_by ? `Verified by ${row.reviewed_by}` : "",
            ].filter(Boolean).join("\n"));
            return out(options.json, evidence, lines.join("\n\n") || "No contextual approval evidence recorded.");
          },
        }),
        "approval ask": cliCommand({
          summary: "Bind the exact question you will show the user to one approval request",
          positionals: [{ name: "id", description: "Internal approval ID", required: true }],
          options: { question: { type: "string", description: "Exact text you will show the user. Defaults to asking about the stored action." } },
          run: async ({ positionals, options }, ctx) => {
            const approval = team.approval(numId(positionals.id, "A"));
            const threadId = requireApprovalConversation(caller(ctx.threadId), approval);
            const canonical = canonicalApprovalQuestion(approval);
            const question = options.question?.trim() ?? canonical;
            if (approval.status !== "pending") {
              throw new PluginCliError("This approval is already closed.", { code: "invalid_value" });
            }
            const questionText = question?.replace(/https?:\/\/[^\s)>]+/g, "");
            if (!question || (questionText?.match(/\?/g)?.length ?? 0) !== 1 || question.length > 4000 ||
                /\b[ABCGNOT]-\d+\b|\bGPU[- ]hours?\b/i.test(question)) {
              throw new PluginCliError("Register one plain question without internal IDs or GPU-hour accounting, up to 4,000 characters.", { code: "invalid_value" });
            }
            const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" });
            const registeredAfter = events[0]?.seq ?? 0;
            if (db.prepare(`SELECT 1 FROM approval_questions q JOIN approvals a ON a.id = q.approval_id
              WHERE q.thread_id = ? AND q.question = ? AND q.approval_id != ? AND a.status = 'pending' LIMIT 1`)
              .get(threadId, question, approval.id)) {
              throw new PluginCliError("Use wording that identifies this action separately from another open request.", { code: "invalid_value" });
            }
            db.prepare(`INSERT INTO approval_questions (approval_id, thread_id, action, question, registered_at, registered_after_seq)
              VALUES (?, ?, ?, ?, ?, ?)`)
              .run(approval.id, threadId, approval.action, question, Date.now(), registeredAfter);
            await markCurrentLeadTurnBriefed(threadId);
            const review = question === canonical ? "" :
              "\nAsk @critic to verify the question covers the stored action before recording a decision.";
            return { exitCode: 0, stdout: `Include this exact question in your reply:\n${question}${review}` };
          },
        }),
        "approval verify-reply": cliCommand({
          summary: "@critic verifies an existing user reply against its question and exact approval scope",
          positionals: [{ name: "id", description: "Internal approval ID", required: true }],
          options: {
            ...approvalReplyOptions,
            ...planChangeOption,
            ...standingOptions,
            thread: {
              type: "string",
              description: "The Chief's or another goal lead's conversation holding the user's message, when it is not the request's own (with --standing or --from-standing, or a stop of a grant recorded there)",
            },
            decision: { type: "enum", values: ["granted", "denied", "withdrawn"], required: true, description: "Decision the user explicitly gave" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            if (!isCriticCaller(c)) throw new PluginCliError("Only @critic verifies a contextual reply.", { code: "forbidden" });
            const approval = team.approval(numId(positionals.id, "A"));
            let threadId = approvalConversation(approval);
            const other = options.thread?.trim().replace(/^@thread:/, "");
            if (other !== undefined && other !== threadId) {
              const allowed = options.decision === "granted"
                ? !!options.standing || options["from-standing"] !== undefined
                : options.decision === "withdrawn" && approval.status === "granted" && grantedIn(approval.id, other);
              if (!isUserConversation(other) || !allowed) {
                contextualApprovalError("Use --thread only for the Chief's or a goal lead's conversation, with a standing grant recorded or to be recorded there.");
              }
              threadId = other;
            }
            if (!threadId) contextualApprovalError("The responsible user conversation is unavailable.");
            const standing = standingRequest(approval, threadId, options);
            const replySeq = options.reply !== undefined ? approvalMessageSeq(options.reply) : standing?.root?.replySeq;
            if (replySeq === undefined) throw new PluginCliError("Give the user's message with --reply.", { code: "invalid_value" });
            const exchange = await approvalExchange(threadId, approval, replySeq, options.decision,
              priorApproval(approval, options.from, threadId), standing);
            const simple = simpleApprovalDecision(exchange.reply.text, approval);
            if (simple && simple !== options.decision) contextualApprovalError("The reply gives a different decision.");
            db.prepare(`INSERT INTO approval_reply_reviews
              (approval_id, thread_id, question_seq, reply_seq, reply_hash, decision, reviewed_by, reviewed_at, standing_until, standing_from)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(approval_id, thread_id, reply_seq) DO UPDATE SET
                question_seq = excluded.question_seq, reply_hash = excluded.reply_hash, decision = excluded.decision,
                reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at,
                standing_until = excluded.standing_until, standing_from = excluded.standing_from`)
              .run(approval.id, threadId, exchange.question?.messageSeq ?? null, exchange.reply.messageSeq,
                approvalQuoteDigest(exchange.reply.text), options.decision, label(c), Date.now(),
                exchange.standing?.until ?? null, exchange.standing?.from ?? null);
            if (exchange.question && !exchange.prior) {
              const registered = presentedQuestion(exchange.question);
              if (registered?.approval_id === approval.id) markQuestionAnswered(registered.id, exchange.question.messageSeq, exchange.reply.messageSeq);
            }
            return { exitCode: 0, stdout: `Reply verified. Record the decision from that conversation (@thread:${threadId}).` };
          },
        }),
        "approval withdraw-request": cliCommand({
          summary: "Close an undecided duplicate or superseded request without recording a user decision",
          positionals: [{ name: "id", description: "Internal approval ID", required: true }],
          options: { reason: { type: "string", required: true, description: "Why the request is duplicate or superseded" } },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const id = numId(positionals.id, "A");
            const existing = team.approval(id);
            const goalId = existing.taskId ? board.get(existing.taskId)?.goalId ?? null : null;
            const allowed = c.kind === "user" || c.kind === "chief" || (c.kind === "coordinator" && goalId !== null && c.task.goalId === goalId);
            if (!allowed) requireUserOrChief(c, "withdraw an undecided request");
            const reason = options.reason.trim();
            if (!reason) throw new PluginCliError("Give the reason for withdrawing this request.", { code: "invalid_value" });
            // The user's approval is recorded as a grant from the conversation holding their words, not
            // closed administratively. A reason may still cite the granted request that replaced this one:
            // filed later for the same job, never the earlier grant this request changes.
            const replacedByGrant = existing.taskId !== null && [...reason.matchAll(/\bA-(\d+)\b/gi)].some(([, n]) =>
              Number(n) !== id && db.prepare(`SELECT 1 FROM approvals WHERE id = ? AND status = 'granted' AND task_id = ?
                AND (created_at > ? OR (created_at = ? AND id > ?))`).get(Number(n), existing.taskId, existing.createdAt, existing.createdAt, id));
            if (reasonSaysUserApproved(reason) && !replacedByGrant) {
              throw new PluginCliError("The reason says the user approved: record a grant instead of closing the request.", {
                code: "user_decision_required",
                hint: `From the Chief's or goal lead's conversation that holds the user's words: \`bb bbot approval grant A-${id} --standing --reply <seq> --note "user: <exact message>"\` after @critic runs \`bb bbot approval verify-reply A-${id} --standing --reply <seq> --decision granted --thread <that thread>\`. Nobody acts until the request shows GRANTED.`,
              });
            }
            const approval = db.transaction(() => withdrawPendingApproval(id, reason))();
            changed();
            return { exitCode: 0, stdout: approvalLine(approval) };
          },
        }),
        "approval grant": cliCommand({
          summary: "Record the user's approval (the user, or the Chief or goal lead quoting the user's reply in that conversation; --from A-n when the user changed that earlier request's plan themselves; --standing when the user approved without being asked, also from the Chief's or another goal lead's conversation that holds the user's words)",
          positionals: [{ name: "id", description: /* @site helpApprovalId */ "Approval id, e.g. A-n", required: true }],
          options: { ...approvalReplyOptions, ...planChangeOption, ...standingOptions, note: { type: "string", required: true, description: "The user's exact reply" } },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const id = numId(positionals.id, "A");
            const evidence = await requireUserApproval(c, id, "granted", options.note ?? null, options);
            const granted = await decideApproval(id, "granted", label(c), options.note, evidence);
            if (options.from !== undefined && c.kind !== "user") {
              const prior = team.approval(numId(options.from, "A"));
              if (prior.status === "pending") {
                db.transaction(() => withdrawPendingApproval(prior.id, `Superseded by A-${id}: the user changed the plan.`))();
                changed();
              }
            }
            return { exitCode: 0, stdout: approvalLine(granted) };
          },
        }),
        "approval revoke": cliCommand({
          summary: "Withdraw a granted (or pending) approval; the requester is told to stop",
          positionals: [{ name: "id", description: /* @site helpApprovalId */ "Approval id, e.g. A-n", required: true }],
          options: { ...approvalReplyOptions, note: { type: "string", required: true, description: "The user's exact reply" } },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const id = numId(positionals.id, "A");
            const evidence = await requireUserApproval(c, id, "withdrawn", options.note ?? null, options);
            const revoked = await decideApproval(id, "withdrawn", label(c), options.note, evidence);
            // Ending a standing approval ends every request recorded under it.
            const lines = [approvalLine(revoked)];
            const withdrawal = db.prepare(`SELECT * FROM approval_reply_evidence WHERE approval_id = ? AND decision = 'withdrawn'
              ORDER BY replied_at DESC LIMIT 1`).get(id) as Record<string, unknown> | undefined;
            const family = db.prepare(`SELECT DISTINCT e.approval_id AS id FROM approval_reply_evidence e JOIN approvals a ON a.id = e.approval_id
              WHERE e.standing_from = ? AND e.approval_id != ? AND e.decision = 'granted' AND a.status = 'granted'`).all(id, id) as { id: number }[];
            for (const { id: under } of family) {
              const copy = withdrawal ? () => {
                db.prepare(`INSERT OR IGNORE INTO approval_reply_evidence
                  (thread_id, question_seq, reply_seq, approval_id, action, question, quote, decision, replied_at, reviewed_by, reviewed_at)
                  VALUES (?, NULL, ?, ?, ?, NULL, ?, 'withdrawn', ?, ?, ?)`)
                  .run(withdrawal.thread_id, withdrawal.reply_seq, under, team.approval(under).action, withdrawal.quote,
                    withdrawal.replied_at, withdrawal.reviewed_by, withdrawal.reviewed_at);
              } : undefined;
              lines.push(approvalLine(await decideApproval(under, "withdrawn", label(c), `${options.note} (the standing approval it was granted under ended)`, copy)));
            }
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        broadcast: cliCommand({
          summary: "Queue a team update for every live thread's next natural wake (or wake at once with --urgent; user or chief only)",
          positionals: [{ name: "text", description: "The change and what agents should do differently", required: true, variadic: true }],
          options: {
            urgent: { type: "boolean", description: "Wake live threads immediately (e.g. STOP or urgent user instruction)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "broadcast to the team");
            const res = await broadcast(positionals.text.join(" "), label(c), "threadId" in c ? c.threadId : undefined, { urgent: Boolean(options.urgent) });
            return {
              exitCode: 0,
              stdout: res.urgent ? `Sent urgently to ${res.sent} live team threads.` : `Queued for ${res.queued} live team threads on their next natural wake.`,
            };
          },
        }),
        rules: cliCommand({
          summary: "List the user's rules held in bb until filed (every agent's instructions include them)",
          run: () => {
            const rs = team.rules();
            return { exitCode: 0, stdout: rs.length ? rs.map((r) => `B-${r.id}  ${r.text}  (${r.source}, ${pt(r.createdAt)})`).join("\n") + "\n(B-n rules are held here until filed in the skills or AGENTS.md.)" : "No unfiled rules in bb. Filed rules live by topic in AGENTS.md, the agent-team skill and members\' skills." };
          },
        }),
        "rule add": cliCommand({
          summary: "Record a rule from the user and attach it to each live thread's next wake (use --urgent to wake now; user or chief only)",
          positionals: [{ name: "text", description: "The rule, in the user's words", required: true, variadic: true }],
          options: {
            urgent: { type: "boolean", description: "Wake live threads immediately (auto-enabled for STOP / URGENT rules)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "record rules");
            const res = await addRule(positionals.text.join(" "), label(c), "threadId" in c ? c.threadId : undefined, { urgent: Boolean(options.urgent) });
            const delivery = res.urgent ? `woke ${res.sent} live team threads` : `queued for ${res.queued} live team threads on their next natural wake`;
            return { exitCode: 0, stdout: `Recorded B-${res.id} and ${delivery}; new sessions get it in their instructions. Have it filed where it belongs ("Filing a rule from the user" in the agent-team skill).` };
          },
        }),
        "rule filed": cliCommand({
          summary: "Mark a bb rule (B-n) as filed in a skill or AGENTS.md; it stays binding (user, chief or any desk)",
          positionals: [
            { name: "id", description: /* @site helpBbRuleId */ "bb rule id, e.g. B-n", required: true },
            { name: "where", description: "Where it now lives, e.g. 'team-bench skill' or 'AGENTS.md, Decisions and approvals'", required: true, variadic: true },
          ],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            if (!(c.kind === "user" || c.kind === "chief" || c.kind === "desk" || (c.kind === "worker" && c.task.assignee === "ops")))
              throw new PluginCliError("Only the user, the Chief, a desk or a workspace maintenance job can mark a rule filed.", { code: "forbidden" });
            const id = numId(positionals.id, "B");
            const where = positionals.where.join(" ");
            const rule = team.rules().find((x) => x.id === id);
            if (!rule) throw new PluginCliError(`No bb rule B-${id}.`, { code: "not_found" });
            team.removeRule(id);
            team.feedLog(label(c), "rule", `B-${id} filed in ${where}`);
            changed();
            return { exitCode: 0, stdout: `B-${id} filed in ${where}.` };
          },
        }),
        "rule rm": cliCommand({
          summary: "Withdraw a rule from the user that is held in bb (user or chief only)",
          positionals: [{ name: "id", description: /* @site helpRuleId */ "Rule id, e.g. B-n", required: true }],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "withdraw rules");
            const id = numId(positionals.id, "B");
            const rule = team.rules().find((r) => r.id === id);
            team.removeRule(id);
            const res = rule ? await broadcast(`Rule B-${id} is withdrawn: ${rule.text}`, label(c), "threadId" in c ? c.threadId : undefined) : null;
            const note = !res ? "" : res.urgent ? `; woke ${res.sent} live team threads` : `; queued for ${res.queued} live team threads on their next wake`;
            return { exitCode: 0, stdout: `Removed${note}.` };
          },
        }),
        "approval deny": cliCommand({
          summary: "Record the user's denial",
          positionals: [{ name: "id", description: /* @site helpApprovalId */ "Approval id, e.g. A-n", required: true }],
          options: { ...approvalReplyOptions, note: { type: "string", description: "The user's exact reply" } },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const id = numId(positionals.id, "A");
            const evidence = await requireUserApproval(c, id, "denied", options.note ?? null, options);
            return { exitCode: 0, stdout: approvalLine(await decideApproval(id, "denied", label(c), options.note ?? null, evidence)) };
          },
        }),
        team: cliCommand({
          summary: "List the specialists: mission, desk, load, harness",
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          run: ({ options }) => {
            const specs = team.list();
            const text = specs
              .map(
                (s) =>
                  `@${s.handle}${s.enabled ? "" : " (disabled)"} — ${s.name}: ${s.mission}\n  ${s.running}/${s.maxParallel} jobs running · review ${s.reviewMode} · harness ${team.harnessLabel(team.effectiveDeskHarness(s))}${s.deskThreadId ? ` · desk ${s.deskThreadId}` : " · desk not opened"}${s.memory ? ` · ${s.memory.split("\n").length} memory lines` : ""}`,
              )
              .join("\n");
            return out(options.json, specs, text || "No specialists. Hire one with `bb bbot team hire`.");
          },
        }),
        "team sync": cliCommand({
          summary: "Re-read the team skills (agent-team, team-*) now and tell affected agents about changes",
          run: async (_args, ctx) => {
            const c = caller(ctx.threadId);
            return { exitCode: 0, stdout: await syncSkills(true, "threadId" in c ? c.threadId : undefined) };
          },
        }),
        "team show": cliCommand({
          summary: "Show a specialist's mission, instructions and memory",
          positionals: [{ name: "handle", description: "Specialist handle", required: true }],
          run: ({ positionals }) => {
            const s = team.require(positionals.handle);
            return {
              exitCode: 0,
              stdout: `@${s.handle} — ${s.name}${s.enabled ? "" : " (disabled)"} · harness ${team.harnessLabel(team.effectiveDeskHarness(s))}${s.skillPath ? `\nDefined by: ${s.skillPath}` : ""}\nMission: ${s.mission}\n\nInstructions:\n${s.instructions || "(none)"}\n\nMemory:\n${s.memory || "(empty)"}`,
            };
          },
        }),
        "team hire": cliCommand({
          summary: "Add a specialist (or update one with the same handle)",
          positionals: [{ name: "handle", description: "Lowercase handle, e.g. evals", required: true }],
          options: {
            name: { type: "string", description: "Display name, e.g. 'Eval runner'" },
            mission: { type: "string", description: "One-sentence job this specialist owns" },
            instructions: { type: "string", description: "Standing instructions (procedures, skills to load, limits)" },
            harness: { type: "string", description: "Harness profile (see `bb bbot harness list`; empty = default)" },
            review: { type: "enum", values: REVIEW_MODES, description: "Default review for its jobs: agent, human or none" },
            "max-parallel": { type: "integer", min: 1, max: 10, description: "Jobs it may run at once (1-10)" },
          },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "hire or change specialists");
            const prev = team.get(positionals.handle);
            if (!prev && (!options.name || !options.mission)) throw new PluginCliError("A new specialist needs --name and --mission.", { code: "missing_required" });
            if (prev?.source === "skill" && (options.review !== undefined || options["max-parallel"] !== undefined))
              throw new PluginCliError(`@${prev.handle}'s review default and job limit come from its skill (${prev.skillPath ?? `team-${prev.handle}`}).`, { code: "from_skill", hint: "Change team-review or team-max-parallel in the skill's frontmatter (@ops publishes it)." });
            const s = team.save({
              handle: positionals.handle,
              name: options.name ?? (prev?.name as string),
              mission: options.mission ?? (prev?.mission as string),
              instructions: options.instructions ?? prev?.instructions ?? "",
              providerId: null,
              model: null,
              reviewMode: (options.review as ReviewMode | undefined) ?? prev?.reviewMode ?? "agent",
              maxParallel: options["max-parallel"] ?? prev?.maxParallel ?? 2,
              enabled: true,
            });
            if (options.harness !== undefined && (options.harness || null) !== (prev?.harness ?? null)) await assignHarness(s.handle, options.harness || null, label(c));
            team.feedLog(label(c), "team", `${prev ? "Updated" : "Hired"} @${s.handle}`, null, s.handle);
            void ensureDesk(s.handle).catch(() => undefined);
            changed();
            const now = team.require(s.handle);
            return { exitCode: 0, stdout: `${prev ? "Updated" : "Hired"} @${now.handle} — ${now.name}: ${now.mission} (harness ${team.harnessLabel(now.harness)})` };
          },
        }),
        "team fire": cliCommand({
          summary: "Disable a specialist (its jobs, desk history and memory stay)",
          positionals: [{ name: "handle", description: "Specialist handle", required: true }],
          run: ({ positionals }, ctx) => {
            requireUserOrChief(caller(ctx.threadId), "disable specialists");
            const s = team.require(positionals.handle);
            team.save({ ...s, enabled: false });
            return retireSpecialist(s.handle).then(() => {
              changed();
              return { exitCode: 0, stdout: `Disabled @${s.handle}; it gets no new work (its desk stays open).` };
            });
          },
        }),
        remember: cliCommand({
          summary: "Retired: lessons go into your own skill. `--clear` empties your old memory once folded in",
          options: { clear: { type: "boolean", description: "Clear your old memory lines" }, for: { type: "string", description: "Member handle (user or chief only)" } },
          run: ({ options }, ctx) => {
            const c = caller(ctx.threadId);
            if (!options.clear) throw new PluginCliError(team.tpl("Remember retired"), { code: "retired" });
            let handle: string | null = null;
            if (options.for) {
              requireUserOrChief(c, "clear another member's memory");
              handle = normalizeHandle(options.for);
            } else if (c.kind === "desk") handle = c.handle;
            if (!handle) throw new PluginCliError("Run this from your desk, or pass --for <handle>.", { code: "handle_required" });
            team.setMemory(team.require(handle).handle, "");
            changed();
            return { exitCode: 0, stdout: `Cleared @${handle}'s old memory.` };
          },
        }),
        "harness list": cliCommand({
          summary: "List the four agent tiers, the standard random pool, and all harness profiles",
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          run: async ({ options }) => {
            await ensureDefaults().catch((e) => bb.log.warn(String(e)));
            const skipped = skippedProviders();
            const p = await providers();
            const hs = team.harnesses(p.ids);
            const usage = team.harnessUses();
            const chiefH = team.effectiveChiefHarness();
            const leadsH = team.effectiveLeadHarness();
            const desksH = team.effectiveDeskHarness({ harness: null });
            const hardH = team.levelHarness("hard");
            const lightH = team.levelHarness("light");
            const stdPool = team.standardPool();
            const own = team.list().filter((x) => x.enabled && x.harness);
            // Current routing, not a count of launches. Jobs may be edited or re-drawn.
            const now = Date.now();
            const day = new Intl.DateTimeFormat("en-US", TIME_ZONE ? { timeZone: TIME_ZONE } : {});
            const today = day.format(now);
            const routing = { pool: 0, pinned: 0, member: 0 };
            const jobs = db.prepare(`SELECT created_at, harness, assignee FROM tasks
              WHERE kind = 'task' AND status != 'cancelled' AND COALESCE(level, 'standard') = 'standard'
              AND created_at >= ?`).all(now - 25 * 3600_000) as { created_at: number; harness: string | null; assignee: string | null }[];
            for (const job of jobs) {
              if (day.format(job.created_at) !== today) continue;
              if (job.harness) routing.pinned++;
              else if (team.get(job.assignee)?.harness) routing.member++;
              else routing.pool++;
            }
            const fmt = (name: string | null) => (name ? team.harnessLabel(name) : "bb default");
            const checked = health.all(healthProbeSet());
            const healthLine = (name: string) => {
              const r = checked[name];
              if (!r) return "";
              const last = r.lastProbeAt ? `last check ${pt(r.lastProbeAt)}` : "not checked yet";
              if (r.status === "unhealthy") return `NOT WORKING since ${pt(r.unhealthySince)} (${r.fails} failed checks in a row; ${last}: ${r.lastError ?? "unknown"})`;
              if (r.fails) return `${r.status === "healthy" ? "healthy" : "not yet healthy"}, ${r.fails} failed check${r.fails === 1 ? "" : "s"} in a row (${last}: ${r.lastError ?? "unknown"})`;
              return r.status === "healthy" ? `healthy (${last}, took ${Math.round((r.lastMs ?? 0) / 1000)} s)` : last;
            };
            const text = [
              "Four tiers (single source of truth):",
              `  user-facing (Chief)   ${fmt(chiefH)}`,
              `  user-facing (leads)   ${fmt(leadsH)}`,
              `  user-facing (desks)   ${fmt(desksH)}${own.length ? `; own override: ${own.map((x) => `@${x.handle} ${x.harness}`).join(", ")}` : ""}`,
              `  hard (user-explicit)  ${fmt(hardH)}`,
              `  standard (random)     ${stdPool.length ? stdPool.join(", ") : fmt(null)}`,
              `  light                 ${fmt(lightH)}`,
              `  Jobs, no tier         standard (random pool; --harness requires --harness-reason)`,
              `  Standard jobs created today (${TIME_ZONE ? "PT" : "local time"}, excluding cancelled) · current settings: ${routing.pool} random pool, ${routing.pinned} pinned, ${routing.member} member overrides`,
              "  Critic reviews        the reviewed job's tier (random pool for standard)",
              "",
              `Health checks (standard and light; ${health.enabled ? `at first use, for skipped providers at startup, when a profile's setup changes (profile, pool, provider CLI or BB version) and once after a job fails at start with a setup-type error; ${health.timings.failThreshold} failures in a row mark a profile as not working, skipped in draws and checked again on the next setup change or every ${Math.round(health.timings.unhealthyIntervalMs / 3_600_000 * 10) / 10} h; startup waits for checks. Since load: ${Object.entries(health.started).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ") || "no checks"}` : "off"}):`,
              ...Object.keys(checked).map((n) => `  ${n.padEnd(26)} ${healthLine(n)}`),
              "",
              ...skipped.map(({ providerId, reason, retry }) => `Skipped ${providerId}: ${reason}. Retry now: ${retry}`),
              "Profiles:",
              ...hs.map((h) => {
                const roles = usage.get(h.name) ?? [];
                const roleTag = roles.length ? `  [${roles.join(", ")}]` : "  [unused]";
                return `  ${h.name.padEnd(26)} ${h.providerId}${h.model ? ` · ${h.model}` : ""}${h.reasoningLevel ? ` · ${h.reasoningLevel}` : ""}${h.available ? "" : "  (provider unavailable)"}${health.isUnhealthy(h.name) ? "  (not working)" : ""}${roleTag}`;
              }),
              "",
              "Change:",
              "  `bb bbot harness set <user-facing|chief|leads|desks|hard|light|@member> <provider> <model> <reasoning>`",
              "  `bb bbot harness set standard --add|--remove <provider> <model> <reasoning>` (or `--pool a,b,c`)",
              `Available providers: ${p.list.map((x) => x.id).join(", ")} (models: \`bb provider models <id>\`)`,
            ].join("\n");
            return out(
              options.json,
              {
                tiers: {
                  "user-facing": { chief: chiefH, leads: leadsH, desks: desksH },
                  hard: hardH,
                  standard: stdPool,
                  light: lightH,
                },
                standardToday: routing,
                harnesses: hs,
                providers: p.list,
                health: checked,
                skipped,
              },
              text,
            );
          },
        }),
        "harness check": cliCommand({
          summary: "Run a harness health check now: a tiny real turn that must reply with a codeword (default: every standard and light profile)",
          positionals: [{ name: "profile", description: "Profile name (default: the standard pool and the light profile)" }],
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          run: async ({ positionals, options }) => {
            const names = positionals.profile ? [team.requireHarness(positionals.profile).name] : healthProbeSet();
            const retry = positionals.profile && skipped(positionals.profile);
            if (retry) providerCache = null;
            const results = await Promise.all(names.map(async (n) => ({ profile: n, ...(await health.probe(n)), record: health.record(n) })));
            const result = results[0];
            if (retry && result) {
              recordStarter(result.profile, result.ok ? null : result.reason ?? "test turn failed");
              if (result.ok) {
                applyStarters([result.profile]);
                checkedAtStartup = true;
              }
            }
            changed();
            return out(
              options.json,
              results,
              results.map((r) => `${r.profile}: ${r.ok ? "passed" : `FAILED (${r.reason})`} in ${Math.round(r.ms / 1000)} s; now ${r.record.status === "unhealthy" ? "not working" : r.record.status}${r.record.fails ? `, ${r.record.fails} failed in a row` : ""}`).join("\n"),
            );
          },
        }),
        "harness set": cliCommand({
          summary: "Set provider, model and reasoning for a tier (user-facing, hard, standard, light), role (chief, leads, desks, default) or @member in one step",
          positionals: [
            { name: "target", description: "user-facing | chief | leads | desks | hard | standard | light | default | @member", required: true },
            { name: "provider", description: "Provider id (`bb provider list`), or profile name with --remove" },
            { name: "model", description: "Model id (`bb provider models <provider>`)" },
            { name: "reasoning", description: "Reasoning level, e.g. low, medium, high" },
          ],
          options: {
            add: { type: "boolean", description: "For standard: add this provider/model/reasoning to the random pool" },
            remove: { type: "boolean", description: "For standard: remove this profile (or provider/model/reasoning) from the random pool" },
            pool: { type: "string", description: "For standard: set the random pool to comma-separated profile names" },
            note: { type: "string", description: "Optional note if a new profile is created" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          constraints: [{ kind: "at-most-one", options: ["add", "remove", "pool"] }],
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "switch harnesses");
            const { value, text } = await setHarness(positionals, options, label(c));
            return out(options.json, value, text);
          },
        }),
        "harness add": cliCommand({
          summary: "Add or change a harness profile",
          positionals: [{ name: "name", description: "Profile name, e.g. codex-high", required: true }],
          options: {
            provider: { type: "string", required: true, description: "Provider id: claude-code, codex, acp-opencode, ... (`bb provider list`)" },
            model: { type: "string", description: "Model id (`bb provider models <provider>`); blank = provider default" },
            reasoning: { type: "string", description: "Reasoning level, e.g. low, medium, high" },
            note: { type: "string", description: "What it is for" },
          },
          run: async ({ positionals, options }, ctx) => {
            requireUserOrChief(caller(ctx.threadId), "change harness profiles");
            if (!/^[a-z0-9][a-z0-9.-]{0,39}$/.test(positionals.name)) throw new PluginCliError("Names are lowercase letters, digits, dots and dashes.", { code: "invalid_value" });
            const h = team.saveHarness({ name: positionals.name, providerId: options.provider, model: options.model ?? null, reasoningLevel: options.reasoning ?? null, note: options.note ?? null });
            await moveStaleLeads();
            const jm = await moveStaleJobs();
            changed();
            const jobNote = formatJobMoves(jm);
            return { exitCode: 0, stdout: `Saved harness ${h.name}: ${team.harnessLabel(h.name)}${jobNote ? `\n${jobNote}` : ""}` };
          },
        }),
        "harness rm": cliCommand({
          summary: "Delete an unused harness profile",
          positionals: [{ name: "name", description: "Profile name", required: true }],
          run: ({ positionals }, ctx) => {
            requireUserOrChief(caller(ctx.threadId), "change harness profiles");
            team.deleteHarness(positionals.name);
            changed();
            return { exitCode: 0, stdout: `Deleted ${positionals.name}.` };
          },
        }),
        "harness use": cliCommand({
          summary: "Point a tier (user-facing, hard, standard, light), role (chief, leads, desks, default) or @member at an existing harness profile",
          positionals: [{ name: "harness", description: "Profile name, or 'default' to clear a specialist's own choice", required: true }],
          options: { for: { type: "string", required: true, description: "user-facing | chief | leads | desks | hard | standard | light | default | @member" } },
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            requireUserOrChief(c, "switch harnesses");
            const h = positionals.harness === "default" || positionals.harness === "none" ? null : positionals.harness;
            return { exitCode: 0, stdout: await assignHarness(options.for, h, label(c)) };
          },
        }),
        eta: cliCommand({
          summary: "A job's expected finish, computed from similar finished jobs; the only time to give the user. Records the estimate",
          description:
            "Expected finish = start (or queue position) + the median duration of comparable finished jobs (last 60 days), shown as a band 6x wide around it (median ÷ 2.45 to × 2.45): the same member's jobs of the same kind, or with only 2 of those the same kind from any member, else the member's own jobs, then the kind across the team. A running job uses only the comparable jobs that ran at least as long. A watcher time longer than the median is shown as a wait. Fewer than 3 comparable jobs: no reliable estimate. Each call is recorded; `--review` compares recorded estimates with actual finishes.",
          positionals: [
            { name: "task", description: "Job id (default: this thread's job); or a watcher id followed by a duration to reset that watcher's expected time" },
            { name: "duration", description: "With a watcher id: from now, e.g. 45m, 2h or 1d" },
          ],
          options: {
            review: { type: "boolean", description: "List finished jobs whose recorded estimates were off by more than 1.5x either way (a range: the actual outside low/1.5 to high×1.5)" },
            days: { type: "string", description: "With --review: how many days back (default 7)" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          run: ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            if (positionals.duration !== undefined) {
              // A watcher's own expected time (a CI run, a Slurm job), measured or reported by that system.
              if (!positionals.task) throw new PluginCliError("Give the watcher id before the duration.", { code: "invalid_value" });
              requireWatchOwner(c, watches.require(positionals.task));
              const m = positionals.duration.match(/^(\d+)\s*(m|min|h|d)?$/);
              if (!m) throw new PluginCliError("Duration like 45m, 2h or 1d.", { code: "invalid_value" });
              const n = Number(m[1]) * (m[2] === "h" ? 60 : m[2] === "d" ? 1440 : 1);
              return { exitCode: 0, stdout: watchLine(watches.setEta(positionals.task, n)) };
            }
            if (options.review) {
              const days = Number(options.days ?? 7);
              const r = eta.review(Date.now() - (Number.isFinite(days) && days > 0 ? days : 7) * 24 * 3600_000);
              const kinds = [r.ranges ? `${r.ranges} ranges (median width ${r.medianWidth?.toFixed(1)}x)` : "", r.singles ? `${r.singles} single times` : ""].filter(Boolean).join(", ");
              return out(options.json, r, `${r.checked} recorded estimates for finished jobs in ${options.days ?? 7} days${kinds ? `: ${kinds}` : ""}${r.none ? `; ${r.none} said no reliable estimate (not scored)` : ""}${r.waits ? ` (${r.waits} wait times not scored)` : ""}; ${r.flagged} off by more than 1.5x:${r.lines.length ? `\n${r.lines.map((l) => `- ${l}`).join("\n")}` : " none."}`);
            }
            const task = resolveTask(positionals.task, c, ["worker", "reviewer", "coordinator"]);
            if (task.kind !== "task") throw new PluginCliError(`${task.id} is a goal; estimate its jobs one by one.`, { code: "invalid_value" });
            const e = eta.estimate(task);
            eta.record(task, e, actorOf(c));
            return out(options.json, e, `${task.id}: ${e.text}`);
          },
        }),
        levels: cliCommand({
          summary: "Job tiers: which harness each uses, how jobs fared at each, and how long each member's jobs take (last 30 days)",
          run: () => {
            const since = Date.now() - 30 * 24 * 3600_000;
            const rows = db
              .prepare(
                `SELECT COALESCE(level, 'not set') level, COUNT(*) n, SUM(status = 'done') done, SUM(step_ups) ups, AVG(review_rounds) rounds
                 FROM tasks WHERE kind = 'task' AND created_at >= ? GROUP BY COALESCE(level, 'not set')`,
              )
              .all(since) as { level: string; n: number; done: number; ups: number; rounds: number | null }[];
            const stepped = db
              .prepare(`SELECT COUNT(*) n FROM task_activity WHERE kind = 'level' AND text LIKE 'Stepped up %' AND at >= ?`)
              .get(since) as { n: number };
            const lines = [...LEVELS, "not set"].map((l) => {
              const r = rows.find((x) => x.level === l);
              const runsOn =
                l === "not set"
                  ? "standard random pool"
                  : l === "standard"
                    ? `random pool: ${team.standardPool().join(", ") || "none"}`
                    : team.harnessLabel(team.levelHarness(l as Level));
              return `${l.padEnd(9)} ${runsOn}\n          ${r ? `${r.n} jobs now at this tier, ${r.done} done, ${r.ups} escalated, ${(r.rounds ?? 0).toFixed(1)} review rounds on average since their last move` : "no jobs"}`;
            });
            // Measured job durations (start to Done) by member, so estimates come from data, not guesses.
            const spans = db.prepare(`SELECT assignee, finished_at - started_at ms FROM tasks WHERE kind = 'task' AND status = 'done'
              AND started_at IS NOT NULL AND finished_at >= ? AND assignee IS NOT NULL ORDER BY assignee, ms`).all(since) as { assignee: string; ms: number }[];
            const byMember = new Map<string, number[]>();
            for (const r of spans) byMember.set(r.assignee, [...(byMember.get(r.assignee) ?? []), r.ms]);
            const mins = (ms: number) => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${(ms / 3600_000).toFixed(1)} h`);
            const durations = [...byMember].map(([h, v]) =>
              `  @${h.padEnd(9)} ${String(v.length).padStart(3)} jobs: median ${mins(v[Math.floor(v.length / 2)] as number)}, 90% within ${mins(v[Math.max(0, Math.ceil(v.length * 0.9) - 1)] as number)}`);
            return {
              exitCode: 0,
              stdout: `${lines.join("\n")}\n${durations.length ? `Job durations, start to Done, last 30 days (for a job's expected finish use \`bb bbot eta <job>\`):\n${durations.join("\n")}\n` : ""}Escalations in 30 days: ${stepped.n} (a light job moves to standard on failure; a standard job re-draws a different standard profile and stays standard; hard requires the user's explicit instruction).\nChange with \`bb bbot harness set <tier> <provider> <model> <reasoning>\`.`,
            };
          },
        }),
        watch: cliCommand({
          summary: "Watch a GitLab MR/pipeline/job, a Slurm job, another board task, files appearing on a host, or a command check; wakes on finish, first overdue per state, or check errors (pass --all-states for intermediate states)",
          description:
            "Kind is inferred: GitLab URLs or group/project!iid; a bare number is a Slurm job (needs --host); a board task id watches that task until done or cancelled (or --until <status-regex>); --files host:glob counts files (--until N finishes at N). --command runs a small local read-only allowlist (echo, grep, head, tail, cat, wc, ls, stat, test, git status/rev-parse/describe/log; head/tail take -n N or -N) directly without a shell or approval. A command with an equivalent allowlisted form is refused with that form to use instead; any other command needs the user's approval and runs in a shell. Checks run at most every 30 minutes. By default, wakes only on finish, the first overdue notice per state (card stays flagged overdue thereafter), or 3 consecutive check errors; pass --all-states to also wake on intermediate state transitions.",
          positionals: [{ name: "target", description: "GitLab URL, group/project!iid, Slurm job id, or board task id" }],
          options: {
            files: { type: "string", description: /* @site exampleFiles */ "<host>:<glob> to count, e.g. cluster:/work/results/*.json (host 'local' runs on the workspace host)" },
            command: { type: "string", description: "Command check: allowlisted local read-only commands run directly without approval; any other shell check needs the user's approval. Its last output line is the state" },
            until: { type: "string", description: "Finished when: regex on command output, or the file count for --files" },
            host: { type: "string", description: /* @site exampleHost */ "SSH alias for Slurm (ssh <host>), e.g. cluster" },
            kind: { type: "enum", values: WATCH_KINDS, description: "Override the inferred kind" },
            eta: { type: "duration", defaultUnit: "m", min: 60_000, max: 7 * 24 * 3600_000, required: true, description: "Expected time to finish, queue time included" },
            every: { type: "duration", defaultUnit: "m", min: 60_000, max: 30 * 60_000, description: "Check interval (1-30 min; default 5, MRs 10)" },
            label: { type: "string", description: "Short name shown on the board" },
            task: { type: "string", description: "Job to attach to (default: this thread's job)" },
            "all-states": { type: "boolean", description: "Opt in to waking on non-terminal intermediate state changes (default: finish, first overdue per state, and check errors only)" },
            json: { type: "boolean", description: "Machine-readable output" },
          },
          constraints: [{ kind: "at-most-one", options: ["files", "command"] }],
          run: async ({ positionals, options }, ctx) => {
            const c = caller(ctx.threadId);
            const target = options.files ?? options.command ?? positionals.target;
            if (!target) throw new PluginCliError("Nothing to watch.", { code: "missing_target", hint: "Pass a GitLab URL, a Slurm job id with --host, --files host:glob, or --command." });
            const task = options.task ? board.require(options.task) : "task" in c ? c.task : null;
            if (task && options.task && !("task" in c && c.task.id === task.id)) requireManage(c, "attach watchers to", task);
            const kind = (options.kind as Watch["kind"] | undefined) ?? (options.files ? "files" : options.command ? "command" : null);
            // Allowlisted local read-only commands execute directly without a shell or approval; everything else waits for the user.
            const advice = kind === "command" ? autoRunProblem(target) : null;
            const needsApproval = kind === "command" && c.kind !== "user" && advice !== null;
            // An exactly equivalent allowlisted form runs without the user: say why and show it instead of filing an approval.
            const allowlisted = needsApproval ? suggestAutoRun(target) : null;
            if (allowlisted)
              throw new PluginCliError(`Not on the read-only allowlist: ${advice}. Use ${allowlisted} (same check, runs without approval).`, {
                code: "use_allowlisted_form",
                hint: `bb bbot watch --command ${shellQuote(allowlisted)}${options.until ? " --until …" : ""} --eta …`,
              });
            const dup = kind ? watches.duplicateOf(kind, target, ctx.threadId ?? null) : null;
            if (dup)
              return out(options.json, dup, `Already ${dup.phase === "pending" ? `waiting for ${dup.approvalId ? `approval A-${dup.approvalId}` : "pause review"}` : "watching"}: ${watchLine(dup)}`);
            const w = watches.add({
              kind,
              target,
              label: options.label ?? null,
              etaMinutes: options.eta / 60_000,
              intervalMinutes: options.every === undefined ? null : options.every / 60_000,
              until: options.until ?? null,
              host: options.host ?? null,
              threadId: ctx.threadId ?? null,
              taskId: task?.id ?? null,
              pendingApproval: needsApproval,
              notifyIntermediate: Boolean(options["all-states"]),
            });
            if (needsApproval) {
              const proposal = propose(
                c, "approval", task?.id ?? null,
                `Run a shell check every ${minutes(w.intervalSec * 1000)} until done: ${target}`,
                `Watcher ${w.id}${task ? ` for ${task.id}` : ""}. Automated screen: NOT clearly read-only (${advice}). Runs in the workspace root.`,
                { watch: w.id },
              );
              return out(
                options.json,
                { ...watches.require(w.id), notAllowlisted: advice, proposal: proposal.stdout },
                `Not on the read-only allowlist: ${advice}; no allowlisted equivalent was recognized. ${w.id} waits for review. ${proposal.stdout}`,
              );
            }
            await watches.check(w.id).catch(() => undefined);
            const checked = watches.require(w.id);
            changed();
            const tail = task?.threadId || ctx.threadId ? team.tpl("Watcher started") : "No thread attached: changes show on the board only.";
            return out(options.json, checked, `${watchLine(checked)}\n${tail}`);
          },
        }),
        watches: cliCommand({
          summary: "List watchers",
          options: { all: { type: "boolean", description: "Include finished and stopped ones older than a day" }, json: { type: "boolean", description: "Machine-readable output" } },
          run: ({ options }) => {
            const ws = watches.list({ includeFinished: options.all });
            return out(options.json, ws, ws.length ? ws.map(watchLine).join("\n") : "No watchers.");
          },
        }),
        unwatch: cliCommand({
          summary: "Stop a watcher",
          positionals: [{ name: "watch", description: "Watcher id (w...)", required: true }],
          run: async ({ positionals }, ctx) => {
            const c = caller(ctx.threadId);
            requireWatchOwner(c, watches.require(positionals.watch));
            const w = watches.stop(positionals.watch);
            if (w.taskId) await board.recheckIdle(w.taskId);
            const task = w.taskId ? board.get(w.taskId) : null;
            const reminder = c.kind === "worker" && task && task.id === c.task.id && task.status === "running" && task.activeWatches === 0
              ? `\nNo active watchers remain on ${task.id}. Keep working or run \`bb bbot done\`, \`bb bbot watch\`, or \`bb bbot block\` before ending your turn.`
              : "";
            return { exitCode: 0, stdout: `${watchLine(w)}${reminder}` };
          },
        }),
  };

  const cliDescription =
    "Agents use this from their threads; it knows who is calling. Calls outside any BB thread count as an automation script and show as \"automation\", with the Chief's permissions but never the user's; from your own terminal, put `--as-user` first (`bb bbot --as-user ask chief \"…\"`) to act as the user. The Chief routes work (`ask`, `add --to`), desks run jobs and `report`, jobs finish with `done`/`block`, critic review threads use `review`, and anyone files an `approval request` before a consequential action.";
  const cli = defineCli({
    name: "bbot",
    summary: "bbot: Chief, member desks, jobs, goals, approvals, harnesses and watchers",
    description: cliDescription,
    commands: teamCommands,
  });
  const registration: typeof cli = {
    ...cli,
    name: /* @site cliName */ "bbot",
    run: (argv, ctx) => {
      if (argv[0] !== AS_USER_FLAG) return cli.run(withoutLegacyFlags(argv), ctx);
      if (ctx.threadId)
        return { exitCode: 1, stderr: `${AS_USER_FLAG} is only for the user's own terminal, outside BB threads.` };
      return cliAsUser.run(true, () => cli.run(withoutLegacyFlags(argv.slice(1)), ctx));
    },
  };
  bb.cli.register(registration);
}
