// The bbot: specialists with one mission each and scoped memory, run by a Chief thread the user talks to.
import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { CRITIC_SIGNOFF, GOAL_SLUG, LEVELS, toGoalLevel, type Approval, type LinkRel, type MapNode, type Concern, type FeedItem, type Harness, type HarnessRole, type Level, type Goal, type Specialist } from "./contract";
import type { MemberSkill, TeamSkills } from "./skills";
import { capacityDueAt, nextCapacityClock, progressSchedule, type CapacityRow, type ProgressRow } from "./progress";
import { assertReadableText, findInternalIds, sanitizeDerivedSlug, type ReadableLookup } from "./readable-names";
import { clip, dbGeneration } from "./util";

export const TEAM_MIGRATIONS = [
  `ALTER TABLE tasks ADD COLUMN assignee TEXT`,
  `CREATE TABLE IF NOT EXISTS specialists (
    handle TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mission TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    provider_id TEXT,
    model TEXT,
    review_mode TEXT NOT NULL DEFAULT 'agent',
    max_parallel INTEGER NOT NULL DEFAULT 2,
    memory TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Unused since recurring work moved to bb Automations; kept because migrations are append-only.
  `CREATE TABLE IF NOT EXISTS routines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    handle TEXT NOT NULL,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    cron TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER,
    last_task_id TEXT,
    next_run_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS chief_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    task_id TEXT,
    text TEXT NOT NULL
  )`,
];

/** Appended after TEAM_MIGRATIONS (already shipped). Append-only. */
export const AGENT_MIGRATIONS = [
  `ALTER TABLE specialists ADD COLUMN desk_thread_id TEXT`,
  `ALTER TABLE specialists ADD COLUMN harness TEXT`,
  `ALTER TABLE specialists ADD COLUMN desk_stale INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE chief_inbox ADD COLUMN recipient TEXT NOT NULL DEFAULT 'chief'`,
  `CREATE TABLE IF NOT EXISTS harnesses (
    name TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    model TEXT,
    reasoning_level TEXT,
    note TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS role_harness (role TEXT PRIMARY KEY, harness TEXT)`,
  `CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requester TEXT NOT NULL,
    requester_thread_id TEXT,
    task_id TEXT,
    action TEXT NOT NULL,
    details TEXT NOT NULL,
    status TEXT NOT NULL,
    decided_by TEXT,
    decision_note TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS feed (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    task_id TEXT,
    handle TEXT
  )`,
  `ALTER TABLE tasks ADD COLUMN silent_stops INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE tasks ADD COLUMN harness TEXT`,
  `ALTER TABLE watches ADD COLUMN approval_id INTEGER`,
  `CREATE INDEX IF NOT EXISTS feed_by_at ON feed(at)`,
  `CREATE TABLE IF NOT EXISTS standing_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS strings (key TEXT PRIMARY KEY, value TEXT)`,
  `ALTER TABLE specialists ADD COLUMN source TEXT`,
  `ALTER TABLE specialists ADD COLUMN skill_path TEXT`,
  `CREATE TABLE IF NOT EXISTS task_alias (old TEXT PRIMARY KEY, new TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS objectives (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    criteria TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS concerns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    about TEXT NOT NULL,
    task_id TEXT,
    text TEXT NOT NULL,
    serious INTEGER NOT NULL DEFAULT 0,
    for_user INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open',
    resolution TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
];

/** Appended after AGENT_MIGRATIONS. Append-only. */
export const CRITIC_MIGRATIONS = [
  // @critic replaced @reviewer: a built-in (non-skill) reviewer would otherwise stay enabled.
  `UPDATE specialists SET enabled = 0 WHERE handle = 'reviewer'`,
  `ALTER TABLE tasks ADD COLUMN level TEXT`,
  `ALTER TABLE tasks ADD COLUMN step_ups INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE tasks ADD COLUMN worker_provider TEXT`,
  // Priority is now a single urgent flag.
  `UPDATE tasks SET priority = 'normal' WHERE priority NOT IN ('urgent', 'normal')`,
  // The reviewer harness role is gone (critic reviews run at their job's level).
  `DELETE FROM role_harness WHERE role = 'reviewer'`,
  `ALTER TABLE tasks ADD COLUMN user_intro TEXT`,
  `ALTER TABLE tasks ADD COLUMN user_outcome TEXT`,
  `ALTER TABLE tasks ADD COLUMN objective_id INTEGER`,
  `ALTER TABLE objectives ADD COLUMN title TEXT`,
  `CREATE TABLE IF NOT EXISTS task_links (
    a TEXT NOT NULL,
    rel TEXT NOT NULL,
    b TEXT NOT NULL,
    actor TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (a, rel, b)
  )`,
  `CREATE TABLE IF NOT EXISTS map_nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    objective_id INTEGER,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

interface GoalRow {
  id: number;
  title: string | null;
  text: string;
  criteria: string;
  status: Goal["status"];
  note: string | null;
  created_at: number;
  updated_at: number;
  plan_task_id: string | null;
  lead_thread_id: string | null;
  lead_title: string | null;
  office_thread_id: string | null;
  level: string;
  user_hold_reason: string | null;
  user_hold_at: number | null;
}

/** Keep goal and task IDs stable while consolidating the two older representations. */
export const GOAL_MIGRATIONS = [
  `ALTER TABLE objectives RENAME TO goals`,
  `ALTER TABLE tasks RENAME COLUMN objective_id TO goal_id`,
  `ALTER TABLE map_nodes RENAME COLUMN objective_id TO goal_id`,
  `ALTER TABLE goals ADD COLUMN plan_task_id TEXT`,
  `ALTER TABLE goals ADD COLUMN office_thread_id TEXT`,
  `ALTER TABLE goals ADD COLUMN level TEXT NOT NULL DEFAULT 'standard'`,
  `ALTER TABLE tasks ADD COLUMN worker_level TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS goals_by_office ON goals(office_thread_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS goals_by_plan ON goals(plan_task_id)`,
  `UPDATE goals SET plan_task_id = (
     SELECT id FROM tasks WHERE kind = 'goal' AND goal_id = goals.id
       AND status NOT IN ('done', 'cancelled')
     ORDER BY (thread_id IS NOT NULL) DESC, seq LIMIT 1
   ) WHERE status = 'open'`,
  // Historical per-install data updates have fixed slots in the migration ledger.
  /* @site legacyGoal1 */ `SELECT 1`,
  // Older standalone live plans already have an owner and may have running jobs.
  `INSERT INTO goals (title, text, created_at, updated_at, plan_task_id, level)
    SELECT title, COALESCE(NULLIF(brief, ''), title), created_at, updated_at, id,
      CASE WHEN level = 'deep' THEN 'deep' ELSE 'standard' END
    FROM tasks WHERE kind = 'goal' AND goal_id IS NULL AND status NOT IN ('done', 'cancelled')`,
  `UPDATE tasks SET goal_id = (SELECT id FROM goals WHERE plan_task_id = tasks.id)
    WHERE kind = 'goal' AND goal_id IS NULL AND id IN (SELECT plan_task_id FROM goals)`,
  `UPDATE tasks SET goal_id = (SELECT g.id FROM goals g WHERE g.plan_task_id = tasks.parent_id)
    WHERE kind = 'task' AND goal_id IS NULL AND parent_id IN (SELECT plan_task_id FROM goals)`,
  `CREATE TABLE IF NOT EXISTS user_approval_quotes (
    thread_id TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, digest, at)
  )`,
  `UPDATE feed SET kind = 'goal' WHERE kind = 'objective'`,
  `CREATE TABLE IF NOT EXISTS office_redirects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_thread_id TEXT NOT NULL,
    sender_thread_id TEXT,
    queued_message_id TEXT UNIQUE,
    remove_from_queue INTEGER NOT NULL,
    content TEXT NOT NULL,
    delivered_at INTEGER,
    retry_at INTEGER NOT NULL DEFAULT 0
  )`,
];

/** Bind approvals to the request and keep pinned lead titles separate from board titles. */
export const FOLLOWUP_MIGRATIONS = [
  `ALTER TABLE goals ADD COLUMN lead_title TEXT`,
  /* @site legacyGoal2 */ `SELECT 1`,
  /* @site legacyGoal3 */ `SELECT 1`,
  `CREATE TABLE IF NOT EXISTS user_approval_decisions (
    thread_id TEXT NOT NULL,
    approval_id INTEGER NOT NULL,
    decision TEXT NOT NULL,
    action TEXT NOT NULL,
    digest TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, approval_id, decision, digest, at)
  )`,
  `CREATE INDEX IF NOT EXISTS user_approval_decisions_by_id ON user_approval_decisions(approval_id, at)`,
];

/** Preserve existing migration indexes on upgrade. */
export const LEAD_NAME_MIGRATIONS = [
  /* @site legacyGoal4 */ `SELECT 1`,
  /* @site legacyGoal5 */ `SELECT 1`,
];

export const APPROVAL_EVIDENCE_MIGRATIONS = [
  `CREATE TABLE approval_reply_evidence (
    thread_id TEXT NOT NULL,
    question_seq INTEGER NOT NULL,
    reply_seq INTEGER NOT NULL,
    approval_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    question TEXT NOT NULL,
    quote TEXT NOT NULL,
    decision TEXT NOT NULL,
    replied_at INTEGER NOT NULL,
    reviewed_by TEXT,
    reviewed_at INTEGER,
    PRIMARY KEY (thread_id, reply_seq),
    UNIQUE (thread_id, question_seq)
  )`,
];

export const APPROVAL_QUESTION_MIGRATIONS = [
  `ALTER TABLE approval_reply_evidence RENAME TO approval_reply_evidence_v1`,
  `CREATE TABLE approval_reply_evidence (
    thread_id TEXT NOT NULL,
    question_seq INTEGER,
    reply_seq INTEGER NOT NULL,
    approval_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    question TEXT,
    quote TEXT NOT NULL,
    decision TEXT NOT NULL,
    replied_at INTEGER NOT NULL,
    reviewed_by TEXT,
    reviewed_at INTEGER,
    PRIMARY KEY (thread_id, reply_seq)
  )`,
  `INSERT INTO approval_reply_evidence SELECT * FROM approval_reply_evidence_v1`,
  `DROP TABLE approval_reply_evidence_v1`,
  `CREATE INDEX approval_evidence_by_request ON approval_reply_evidence(approval_id, question_seq)`,
  `CREATE TABLE approval_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    approval_id INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    action TEXT NOT NULL,
    question TEXT NOT NULL,
    registered_at INTEGER NOT NULL,
    registered_after_seq INTEGER NOT NULL,
    shown_seq INTEGER,
    shown_at INTEGER,
    answered_seq INTEGER
  )`,
  `CREATE INDEX approval_questions_by_thread ON approval_questions(thread_id, question, registered_after_seq)`,
  `CREATE TABLE approval_reply_reviews (
    approval_id INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    question_seq INTEGER,
    reply_seq INTEGER NOT NULL,
    reply_hash TEXT NOT NULL,
    decision TEXT NOT NULL,
    reviewed_by TEXT NOT NULL,
    reviewed_at INTEGER NOT NULL,
    PRIMARY KEY (approval_id, thread_id, reply_seq)
  )`,
];

export const LEAD_BRIEF_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS lead_brief_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    user_row_id TEXT,
    turn_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS lead_brief_turns_by_thread ON lead_brief_turns(thread_id, id)`,
  // A line a lead or the Chief must hear now (a job done, blocked, failed or stalled; an approval decision).
  `ALTER TABLE chief_inbox ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0`,
];

/**
 * Levels renamed: light -> easy, standard -> normal, deep -> hard.
 * Appended after LEAD_BRIEF_MIGRATIONS. Append-only.
 */
export const LEVEL_RENAME_MIGRATIONS = [
  `UPDATE tasks SET level = CASE level WHEN 'light' THEN 'easy' WHEN 'standard' THEN 'normal' WHEN 'deep' THEN 'hard' ELSE level END WHERE level IN ('light', 'standard', 'deep')`,
  `UPDATE tasks SET worker_level = CASE worker_level WHEN 'light' THEN 'easy' WHEN 'standard' THEN 'normal' WHEN 'deep' THEN 'hard' ELSE worker_level END WHERE worker_level IN ('light', 'standard', 'deep')`,
  `UPDATE goals SET level = CASE level WHEN 'light' THEN 'easy' WHEN 'standard' THEN 'normal' WHEN 'deep' THEN 'hard' ELSE level END WHERE level IN ('light', 'standard', 'deep')`,
  `INSERT OR IGNORE INTO strings (key, value) SELECT CASE key
     WHEN 'level:light' THEN 'level:easy' WHEN 'level:standard' THEN 'level:normal' ELSE 'level:hard' END, value
     FROM strings WHERE key IN ('level:light', 'level:standard', 'level:deep')`,
  `DELETE FROM strings WHERE key IN ('level:light', 'level:standard', 'level:deep')`,
  `UPDATE harnesses SET note = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(note,
     'deep jobs', 'hard jobs'), 'light:', 'easy:'), 'standard:', 'normal:'), 'default and standard', 'default and normal'), 'deep:', 'hard:')
     WHERE note IS NOT NULL`,
];

/**
 * Who asked for a job: "chief",
 * "goal:<id>", "@<desk>" or "task:<job>". Old rows stay NULL and route to the Chief.
 * Appended after LEVEL_RENAME_MIGRATIONS. Append-only.
 */
export const REQUESTER_MIGRATIONS = [`ALTER TABLE tasks ADD COLUMN requester TEXT`];

/**
 * A job's agent that asked a question with `bb bbot ask` and ended its turn is waiting for the
 * answer, not stalled. Cleared by the answer
 * (`bb bbot reply`) or any status change. Appended after REQUESTER_MIGRATIONS. Append-only.
 */
export const QUESTION_MIGRATIONS = [
  `ALTER TABLE tasks ADD COLUMN waiting_for TEXT`,
  `ALTER TABLE tasks ADD COLUMN waiting_since INTEGER`,
];

/**
 * Standing approvals can cover multiple requests during a limited period.
 * One message may back several requests within its
 * window, so evidence is keyed per request. Appended after QUESTION_MIGRATIONS. Append-only.
 */
export const STANDING_APPROVAL_MIGRATIONS = [
  `ALTER TABLE approval_reply_evidence RENAME TO approval_reply_evidence_v2`,
  `CREATE TABLE approval_reply_evidence (
    thread_id TEXT NOT NULL,
    question_seq INTEGER,
    reply_seq INTEGER NOT NULL,
    approval_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    question TEXT,
    quote TEXT NOT NULL,
    decision TEXT NOT NULL,
    replied_at INTEGER NOT NULL,
    reviewed_by TEXT,
    reviewed_at INTEGER,
    standing_until INTEGER,
    standing_from INTEGER,
    PRIMARY KEY (thread_id, reply_seq, approval_id)
  )`,
  `INSERT INTO approval_reply_evidence (thread_id, question_seq, reply_seq, approval_id, action, question, quote, decision,
    replied_at, reviewed_by, reviewed_at)
    SELECT thread_id, question_seq, reply_seq, approval_id, action, question, quote, decision, replied_at, reviewed_by, reviewed_at
    FROM approval_reply_evidence_v2`,
  `DROP TABLE approval_reply_evidence_v2`,
  `CREATE INDEX approval_evidence_by_request ON approval_reply_evidence(approval_id, question_seq)`,
  `ALTER TABLE approval_reply_reviews ADD COLUMN standing_until INTEGER`,
  `ALTER TABLE approval_reply_reviews ADD COLUMN standing_from INTEGER`,
];

/**
 * Four agent tiers: user-facing (Chief, leads, desks), hard (user-explicit only),
 * standard (random pool), light. Records drawn profile and hard authorization on tasks.
 * Appended after STANDING_APPROVAL_MIGRATIONS. Append-only.
 */
export const FOUR_TIER_MIGRATIONS = [
  `ALTER TABLE tasks ADD COLUMN worker_harness TEXT`,
  `ALTER TABLE tasks ADD COLUMN hard_reason TEXT`,
  `UPDATE tasks SET level = CASE level WHEN 'easy' THEN 'light' WHEN 'normal' THEN 'standard' ELSE level END WHERE level IN ('easy', 'normal')`,
  `UPDATE tasks SET worker_level = CASE worker_level WHEN 'easy' THEN 'light' WHEN 'normal' THEN 'standard' ELSE worker_level END WHERE worker_level IN ('easy', 'normal')`,
  `UPDATE goals SET level = 'standard' WHERE level = 'normal'`,
  `INSERT OR REPLACE INTO strings (key, value)
   SELECT CASE key WHEN 'level:easy' THEN 'level:light' WHEN 'level:normal' THEN 'level:standard' ELSE key END, value
   FROM strings WHERE key IN ('level:easy', 'level:normal')`,
  `DELETE FROM strings WHERE key IN ('level:easy', 'level:normal')`,
];

/** Remove disabled retired @fleet and @reviewer definitions when nothing active references them. Append-only. */
export const RETIRED_SPECIALISTS_MIGRATIONS = [
  `DELETE FROM specialists
   WHERE handle IN ('fleet', 'reviewer')
     AND enabled = 0
     AND desk_thread_id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM tasks WHERE assignee = specialists.handle AND status NOT IN ('done', 'cancelled')
     )
     AND NOT EXISTS (
       SELECT 1 FROM routines WHERE handle = specialists.handle AND enabled = 1
     )`,
];

/** Record explicit user holds on open goals so capacity nudges skip them. Append-only. */
export const USER_HOLD_MIGRATIONS = [
  `ALTER TABLE goals ADD COLUMN user_hold_reason TEXT`,
  `ALTER TABLE goals ADD COLUMN user_hold_at INTEGER`,
];

/** Goals present before automatic first briefs keep their original behavior. Append-only. */
export const GOAL_START_MIGRATIONS = [
  `INSERT OR IGNORE INTO meta (key, value) SELECT 'goalStartLegacy:' || id, 1 FROM goals`,
];

function leadNameFromTitle(title: string): string {
  const trimmed = title.trim();
  if (GOAL_SLUG.test(trimmed) && findInternalIds(trimmed).length === 0) return trimmed;
  const words = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const filler = new Set(["a", "an", "and", "for", "in", "of", "on", "the", "to", "with"]);
  const name = words.filter((word) => !filler.has(word)).slice(0, 3);
  const raw = name.length > 1 ? name.join("-") : `${name[0] ?? "goal"}-lead`;
  const clean = sanitizeDerivedSlug(raw);
  return findInternalIds(clean).length === 0 ? clean : "goal-lead";
}

export const GOAL_INBOX_QUIET_MS = 15 * 60_000;
export const GOAL_INBOX_MAX_MS = 30 * 60_000;
export const UPDATE_DEDUP_WINDOW_MS = 24 * 60 * 60_000;

export const THREAD_UPDATES_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    source TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    UNIQUE(thread_id, text_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS thread_updates_pending ON thread_updates (thread_id, delivered_at, id)`,
];

export const THREAD_UPDATES_DEDUP_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_updates_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    source TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  )`,
  `INSERT INTO thread_updates_v2 (id, thread_id, dedup_key, text_hash, source, text, created_at, delivered_at)
   SELECT id, thread_id, 'legacy:' || id, text_hash, source, text, created_at, delivered_at FROM thread_updates`,
  `DROP TABLE thread_updates`,
  `ALTER TABLE thread_updates_v2 RENAME TO thread_updates`,
  `CREATE INDEX IF NOT EXISTS thread_updates_pending ON thread_updates (thread_id, delivered_at, id)`,
  `CREATE INDEX IF NOT EXISTS thread_updates_dedup ON thread_updates (thread_id, dedup_key, delivered_at)`,
  `CREATE INDEX IF NOT EXISTS thread_updates_text ON thread_updates (thread_id, text_hash, delivered_at)`,
];

const URL_RE = /https?:\/\/\S+/g;
const NEGATED_FAILURE_RE = /\b(?:0|no|zero|without)\s+(?:fail(?:ed|ures?)|block(?:ed|ers?))\b/gi;

export function updateTextHash(text: string): string {
  return createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex");
}

/** True when a broadcast or rule must wake live threads immediately rather than waiting for their next natural wake. */
export function isUrgentBroadcast(text: string): boolean {
  return /\bSTOP\b|\bURGENT\b|\bHOLD ALL\b|\bDO NOT (?:MERGE|DEPLOY|PUSH|RUN|START|PROCEED)\b/.test(text);
}

/** True when a goal-inbox line carries urgent news (done, blocked, question, failure, review verdict, approval, user words) that must deliver at once. */
export function isUrgentInboxLine(text: string): boolean {
  if (
    /\b(is DONE|reports? done|is BLOCKED|Needs you|SIGN-OFF|APPROVAL A-\d+|did not converge|permission prompt)\b/i.test(text) ||
    /\[approval A-\d+\b/i.test(text) ||
    /\b(stalled|cancelled|stepped up|Could not|Review of .+ requested changes|Review after Done|review verdict)\b/i.test(text) ||
    /^\s*USER\b|\bUSER →\b|\bfrom the user\b/i.test(text)
  ) return true;
  const cleaned = text.replace(URL_RE, "").replace(NEGATED_FAILURE_RE, "");
  if (/\b(failed|failure|blocked)\b/i.test(cleaned)) return true;
  return cleaned.includes("?");
}

/** The member that reviews finished jobs and oversees the team; never assigned work. */
export const CRITIC = "critic";
/** Handles that are never given work (the critic, and the retired reviewer). */
export const UNASSIGNABLE = new Set([CRITIC, "reviewer"]);

// Leave model and reasoning unset so the provider uses its configured default.
export const STARTERS = [
  { name: "claude-default", providerId: "claude-code" },
  { name: "codex-default", providerId: "codex" },
  { name: "opencode-default", providerId: "acp-opencode" },
];

const DEFAULT_SESSION_OPTIONS: Record<string, Record<string, string | boolean>> = {
  "acp-devin": { mode: "bypass" },
};

export interface ResolvedHarness {
  name: string | null;
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  sessionOptions?: Record<string, string | boolean>;
}

export const MEMORY_MAX = 6000;

/** Starting team before the team skills load; names, missions and instructions then come from the team-<member> skills. */
const SEED: Pick<Specialist, "handle" | "name" | "mission" | "reviewMode" | "maxParallel">[] = [
  {
    handle: "rollout",
    name: /* @site rolloutName */ "Release engineer",
    mission:
      /* @site rolloutMission */ "Coordinate staged releases and verify deployments.",
    reviewMode: "agent",
    maxParallel: 2,
  },
  {
    handle: "bench",
    name: "Benchmarker",
    mission:
      /* @site benchMission */ "Run reproducible benchmarks and compare performance.",
    reviewMode: "agent",
    maxParallel: 2,
  },
  {
    handle: "writer",
    name: "Report writer",
    mission: /* @site writerMission */ "Keep project reports current and link the evidence.",
    reviewMode: "agent",
    maxParallel: 1,
  },
  {
    handle: "critic",
    name: "Critic",
    mission: "Reviews every finished task and oversees the whole team, the Chief included, against the user's goals.",
    reviewMode: "none",
    maxParallel: 3,
  },
  {
    handle: "ops",
    name: "Workspace operator",
    mission: "Workspace upkeep: worktree cleanup, root-checkout sync, skills and instruction maintenance, local tooling.",
    reviewMode: "agent",
    maxParallel: 3,
  },
];

interface SpecRow {
  handle: string;
  name: string;
  mission: string;
  instructions: string;
  provider_id: string | null;
  model: string | null;
  review_mode: Specialist["reviewMode"];
  max_parallel: number;
  memory: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  desk_thread_id: string | null;
  harness: string | null;
  desk_stale: number;
  source: string | null;
  skill_path: string | null;
}
export function normalizeHandle(h: string): string {
  return h.trim().replace(/^@/, "").toLowerCase();
}

export class Team {
  /** The team as defined in the skills repo; null when the skills are not installed. */
  skills: TeamSkills | null = null;
  private specCache: { key: string; list: Specialist[]; byHandle: Map<string, Specialist> } | null = null;
  private harnessCache: { key: string; list: Harness[]; byName: Map<string, Harness> } | null = null;
  private poolCache: { key: string; pool: string[] } | null = null;

  constructor(private readonly db: Database) {}

  /**
   * Make the specialists match the `team-<role>` skills: create or update
   * each, and disable skill-defined ones whose skill disappeared. The skill's review default and
   * job limit apply; runtime state (memory, desk, harness, enabled) is kept.
   * Returns the handles whose definitions changed.
   */
  syncFromSkills(skills: TeamSkills): string[] {
    this.skills = skills;
    const changed: string[] = [];
    const now = Date.now();
    const seen = new Set<string>();
    for (const m of skills.members) {
      seen.add(m.handle);
      const prev = this.db.prepare(`SELECT * FROM specialists WHERE handle = ?`).get(m.handle) as SpecRow | undefined;
      if (!prev) {
        this.db
          .prepare(
            `INSERT INTO specialists (handle, name, mission, instructions, review_mode, max_parallel, memory, enabled, created_at, updated_at, source, skill_path)
             VALUES (?, ?, ?, ?, ?, ?, '', 1, ?, ?, 'skill', ?)`,
          )
          .run(m.handle, m.name, m.mission, m.body, m.review ?? "agent", m.maxParallel ?? 2, now, now, m.path);
        changed.push(m.handle);
        continue;
      }
      // The skill is the source of a member's definition, its review default and job limit included.
      const differs = prev.name !== m.name || prev.mission !== m.mission || prev.instructions !== m.body || prev.source !== "skill" || prev.skill_path !== m.path ||
        (m.review !== undefined && m.review !== null && prev.review_mode !== m.review) || (m.maxParallel !== undefined && m.maxParallel !== null && prev.max_parallel !== m.maxParallel);
      if (!differs) continue;
      this.db
        .prepare(
          `UPDATE specialists SET name = ?, mission = ?, instructions = ?, source = 'skill', skill_path = ?,
             review_mode = COALESCE(?, review_mode), max_parallel = COALESCE(?, max_parallel), updated_at = ? WHERE handle = ?`,
        )
        .run(m.name, m.mission, m.body, m.path, m.review ?? null, m.maxParallel ?? null, now, m.handle);
      changed.push(m.handle);
    }
    for (const r of this.db.prepare(`SELECT handle FROM specialists WHERE source = 'skill' AND enabled = 1`).all() as { handle: string }[]) {
      if (seen.has(r.handle)) continue;
      this.db.prepare(`UPDATE specialists SET enabled = 0, updated_at = ? WHERE handle = ?`).run(now, r.handle);
      changed.push(r.handle);
    }
    return changed;
  }

  /** Remember which settings we own. Even explicitly picking the current value pins it. */
  seedLevels(usable: string[]): void {
    const primary = usable[0];
    if (!primary) return;
    const first = !this.flag("levelsSeeded");
    const automatic = (slot: string, empty: boolean) => first ? empty : this.flag(`autoHarness:${slot}`);
    if (automatic("standard", this.str("level:standard") === null && this.str("level:standard:pool") === null)) {
      const pool = usable.filter((name) => name !== "opencode-default");
      this.setStandardPool(pool.length ? pool : [primary], true);
    }
    if (automatic("light", this.str("level:light") === null)) {
      this.setLevelHarness("light", usable.includes("opencode-default") ? "opencode-default" : primary, true);
    }
    if (automatic("hard", this.str("level:hard") === null)) this.setLevelHarness("hard", primary, true);
    for (const role of ["user-facing", "chief", "default"] as const) {
      if (automatic(role, !this.roleHarness(role)) && this.roleHarness(role) !== primary) this.setRoleHarness(role, primary, true);
    }
    this.setFlag("levelsSeeded", true);
  }

  levelHarness(level: Level): string | null {
    return this.str(`level:${level}`) || null;
  }

  setLevelHarness(level: Level, harness: string | null, automatic = false): void {
    if (harness) this.requireHarness(harness);
    this.setFlag(`autoHarness:${level}`, automatic);
    this.setStr(`level:${level}`, harness ?? "");
    if (level === "standard") {
      this.setStr("level:standard:pool", harness ? JSON.stringify([harness]) : "");
    }
  }

  standardPool(): string[] {
    const key = dbGeneration(this.db);
    if (this.poolCache?.key === key) return this.poolCache.pool.slice();
    let pool: string[] = [];
    const raw = this.str("level:standard:pool");
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const valid = parsed.filter((x): x is string => typeof x === "string" && Boolean(this.harness(x)));
          if (valid.length) pool = [...new Set(valid)];
        }
      } catch {}
    }
    if (!pool.length) {
      const single = this.levelHarness("standard");
      pool = single && this.harness(single) ? [single] : [];
    }
    this.poolCache = { key, pool };
    return pool.slice();
  }

  setStandardPool(names: string[], automatic = false): string[] {
    const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
    if (!unique.length) throw new Error("The standard pool must contain at least one harness profile.");
    for (const n of unique) this.requireHarness(n);
    this.setFlag("autoHarness:standard", automatic);
    this.setStr("level:standard:pool", JSON.stringify(unique));
    this.setStr("level:standard", unique[0] ?? "");
    return unique;
  }

  /** Shuffle the standard pool (untried profiles first) for random assignment. */
  drawStandardHarness(available: Set<string>, exclude: string[] = []): string[] {
    const pool = this.standardPool();
    const avail = available.size > 0
      ? pool.filter((n) => {
          const h = this.harness(n);
          return h !== null && available.has(h.providerId);
        })
      : pool;
    const candidates = avail.length ? avail : pool;
    const excluded = new Set(exclude.filter(Boolean));
    const shuffle = (arr: string[]) => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j] as string, a[i] as string];
      }
      return a;
    };
    const fresh = shuffle(candidates.filter((n) => !excluded.has(n)));
    const rest = shuffle(candidates.filter((n) => excluded.has(n)));
    return [...fresh, ...rest];
  }

  /** Resolve a job --harness value: accepts an exact profile name or a provider id/alias. */
  resolveHarnessOverride(value: string): Harness {
    const raw = value.trim();
    const direct = this.harness(raw);
    if (direct) return direct;
    const lower = raw.toLowerCase();
    const providerAliases: Record<string, string> = {
      claude: "claude-code",
      "claude-code": "claude-code",
      codex: "codex",
      devin: "acp-devin",
      "acp-devin": "acp-devin",
      opencode: "acp-opencode",
      "acp-opencode": "acp-opencode",
    };
    const pid = providerAliases[lower] ?? lower;
    const poolMatch = this.standardPool()
      .map((n) => this.harness(n))
      .find((h): h is Harness => h !== null && h.providerId === pid);
    if (poolMatch) return poolMatch;
    const anyMatch = this.harnesses(null).find((h) => h.providerId === pid);
    if (anyMatch) return anyMatch;
    throw new Error(`No harness profile or provider "${raw}". Run \`bb bbot harness list\`.`);
  }

  effectiveDeskHarness(spec: Pick<Specialist, "harness">): string | null {
    return spec.harness ?? this.roleHarness("desks") ?? this.roleHarness("user-facing") ?? this.roleHarness("default");
  }

  effectiveChiefHarness(): string | null {
    return this.roleHarness("chief") ?? this.roleHarness("user-facing") ?? this.roleHarness("default");
  }

  effectiveLeadHarness(): string | null {
    return this.roleHarness("leads") ?? this.roleHarness("user-facing") ?? this.roleHarness("default");
  }

  levelsLabel(): string {
    return LEVELS.map((l) => {
      if (l === "standard") {
        const pool = this.standardPool();
        return `standard: ${pool.length ? `pool[${pool.join(", ")}]` : "default"}`;
      }
      return `${l}: ${this.levelHarness(l) ?? "default"}`;
    }).join(" · ");
  }

  memberSkill(handle: string): MemberSkill | null {
    return this.skills?.members.find((m) => m.handle === handle) ?? null;
  }

  seedIfEmpty(): void {
    if ((this.db.prepare(`SELECT COUNT(*) n FROM harnesses`).get() as { n: number }).n === 0) {
      for (const h of STARTERS)
        this.db
          .prepare(`INSERT INTO harnesses (name, provider_id, model, reasoning_level, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(h.name, h.providerId, null, null, null, Date.now());
    }
    // Seed the starting team once; removing every specialist later is respected.
    const seeded = this.db.prepare(`SELECT value FROM meta WHERE key = 'seeded'`).get() as { value: number } | undefined;
    const n = (this.db.prepare(`SELECT COUNT(*) n FROM specialists`).get() as { n: number }).n;
    this.db.prepare(`INSERT INTO meta (key, value) VALUES ('seeded', 1) ON CONFLICT(key) DO UPDATE SET value = 1`).run();
    if (seeded || n > 0) return;
    const now = Date.now();
    for (const s of SEED) {
      this.db
        .prepare(
          `INSERT INTO specialists (handle, name, mission, instructions, provider_id, model, review_mode, max_parallel, memory, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 1, ?, ?)`,
        )
        .run(s.handle, s.name, s.mission, "", null, null, s.reviewMode, s.maxParallel, now, now);
    }
  }

  private toSpec(r: SpecRow, running: number): Specialist {
    return {
      handle: r.handle,
      name: r.name,
      mission: r.mission,
      instructions: r.instructions,
      providerId: r.provider_id,
      model: r.model,
      reviewMode: r.review_mode,
      maxParallel: r.max_parallel,
      memory: r.memory,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      running,
      harness: r.harness,
      deskThreadId: r.desk_thread_id,
      source: r.source,
      skillPath: r.skill_path,
    };
  }

  private loadSpecs() {
    const key = dbGeneration(this.db);
    if (this.specCache?.key === key) return this.specCache;
    // Jobs holding a slot: running and not parked on a watcher.
    const counts = new Map<string, number>();
    for (const row of this.db
      .prepare(
        `SELECT t.assignee, COUNT(*) n FROM tasks t WHERE t.status = 'running' AND t.kind = 'task' AND t.assignee IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM watches w WHERE w.task_id = t.id AND w.phase = 'watching') GROUP BY t.assignee`,
      )
      .all() as { assignee: string; n: number }[]) counts.set(row.assignee, row.n);
    const list = (this.db.prepare(`SELECT * FROM specialists ORDER BY handle`).all() as SpecRow[]).map((r) =>
      this.toSpec(r, counts.get(r.handle) ?? 0),
    );
    const byHandle = new Map(list.map((s) => [s.handle, s]));
    this.specCache = { key, list, byHandle };
    return this.specCache;
  }

  list(): Specialist[] {
    return this.loadSpecs().list.slice();
  }

  get(handle: string | null | undefined): Specialist | null {
    if (!handle) return null;
    return this.loadSpecs().byHandle.get(normalizeHandle(handle)) ?? null;
  }

  require(handle: string): Specialist {
    const s = this.get(handle);
    if (!s) throw new Error(`No specialist @${normalizeHandle(handle)}. Run \`bb bbot team\` to see the team.`);
    return s;
  }

  save(input: {
    handle: string;
    name: string;
    mission: string;
    instructions: string;
    providerId: string | null;
    model: string | null;
    reviewMode: Specialist["reviewMode"];
    maxParallel: number;
    enabled: boolean;
    harness?: string | null;
  }): Specialist {
    const handle = normalizeHandle(input.handle);
    if (!/^[a-z][a-z0-9-]{1,23}$/.test(handle)) throw new Error("Handles are 2-24 lowercase letters, digits or dashes, starting with a letter.");
    if (handle === "chief") throw new Error("@chief is reserved for the Chief.");
    if (input.harness) this.requireHarness(input.harness);
    const prev = this.get(handle);
    if (prev?.source === "skill") {
      // Name, mission and instructions come from the team-<role> skill.
      input = { ...input, name: prev.name, mission: prev.mission, instructions: prev.instructions };
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO specialists (handle, name, mission, instructions, provider_id, model, review_mode, max_parallel, memory, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET name = excluded.name, mission = excluded.mission, instructions = excluded.instructions,
           provider_id = excluded.provider_id, model = excluded.model, review_mode = excluded.review_mode,
           max_parallel = excluded.max_parallel, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(
        handle,
        input.name.trim(),
        input.mission.trim(),
        input.instructions,
        input.providerId || null,
        input.model || null,
        input.reviewMode,
        Math.max(1, Math.min(10, Math.round(input.maxParallel))),
        input.enabled ? 1 : 0,
        now,
        now,
      );
    if (input.harness !== undefined && (input.harness || null) !== (prev?.harness ?? null)) this.setSpecialistHarness(handle, input.harness || null);
    return this.require(handle);
  }

  // ---------------------------------------------------------- flags

  flag(key: string): boolean {
    const r = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: number } | undefined;
    return r?.value === 1;
  }

  setFlag(key: string, on: boolean): void {
    this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, on ? 1 : 0);
  }

  str(key: string): string | null {
    const r = this.db.prepare(`SELECT value FROM strings WHERE key = ?`).get(key) as { value: string | null } | undefined;
    return r?.value ?? null;
  }

  setStr(key: string, value: string | null): void {
    this.db.prepare(`INSERT INTO strings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }

  /** A persistent thread moved: point watchers and approvals at the new one. */
  remapThread(from: string, to: string): void {
    this.db.prepare(`UPDATE watches SET thread_id = ? WHERE thread_id = ?`).run(to, from);
    this.db.prepare("UPDATE pause_reviews SET thread_id = ? WHERE thread_id = ?").run(to, from);
    this.db.prepare(`UPDATE approvals SET requester_thread_id = ? WHERE requester_thread_id = ?`).run(to, from);
  }

  /** Withdraw a closed job's pending approvals. */
  withdrawForTask(taskId: string, note: string): { id: number; action: string }[] {
    this.db.prepare("UPDATE pause_reviews SET verdict = 'cancelled', decided_at = ?, explanation = ? WHERE task_id = ? AND verdict IS NULL")
      .run(Date.now(), note, taskId);
    this.db.prepare("UPDATE pause_reviews SET wake = NULL WHERE task_id = ? AND wake IS NOT NULL").run(taskId);
    const rows = this.db
      .prepare(`SELECT id, action FROM approvals WHERE task_id = ? AND status = 'pending'`)
      .all(taskId) as { id: number; action: string }[];
    // Reopening the job must not revive what the user granted before it closed.
    this.db.prepare(`INSERT OR IGNORE INTO approval_ends (approval_id, ended_at)
      SELECT id, ? FROM approvals WHERE task_id = ? AND status = 'granted'`).run(Date.now(), taskId);
    if (!rows.length) return [];
    this.db
      .prepare(`UPDATE approvals SET status = 'withdrawn', decided_by = 'system', decision_note = ?, decided_at = ? WHERE task_id = ? AND status = 'pending'`)
      .run(note, Date.now(), taskId);
    return rows;
  }

  hasPendingApproval(taskId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM approvals WHERE task_id = ? AND status = 'pending' LIMIT 1`).get(taskId);
  }

  // ---------------------------------------------------------- desks

  setDesk(handle: string, threadId: string | null): void {
    this.db.prepare(`UPDATE specialists SET desk_thread_id = ?, desk_stale = 0 WHERE handle = ?`).run(threadId, normalizeHandle(handle));
  }

  /** True when the desk's harness changed and its thread must be rotated. */
  deskStale(handle: string): boolean {
    const r = this.db.prepare(`SELECT desk_stale FROM specialists WHERE handle = ?`).get(normalizeHandle(handle)) as { desk_stale: number } | undefined;
    return r?.desk_stale === 1;
  }

  handleForDesk(threadId: string): string | null {
    const r = this.db.prepare(`SELECT handle FROM specialists WHERE desk_thread_id = ?`).get(threadId) as { handle: string } | undefined;
    return r?.handle ?? null;
  }

  setSpecialistHarness(handle: string, harness: string | null): void {
    if (harness) this.requireHarness(harness);
    const h = normalizeHandle(handle);
    const spec = this.get(h);
    const before = spec ? this.effectiveDeskHarness(spec) : null;
    const after = this.effectiveDeskHarness({ harness });
    // The desk moves to a new thread only when its effective harness actually changes.
    const stale = before !== after;
    this.db
      .prepare(`UPDATE specialists SET harness = ?, desk_stale = CASE WHEN desk_thread_id IS NULL OR ? = 0 THEN desk_stale ELSE 1 END WHERE handle = ?`)
      .run(harness, stale ? 1 : 0, h);
  }

  // ---------------------------------------------------------- harnesses

  private loadHarnesses() {
    const key = dbGeneration(this.db);
    if (this.harnessCache?.key === key) return this.harnessCache;
    const list = (
      this.db.prepare(`SELECT * FROM harnesses ORDER BY name`).all() as {
        name: string;
        provider_id: string;
        model: string | null;
        reasoning_level: string | null;
        note: string | null;
      }[]
    ).map((h) => ({
      name: h.name,
      providerId: h.provider_id,
      model: h.model,
      reasoningLevel: h.reasoning_level,
      note: h.note,
      available: true,
    }));
    const byName = new Map(list.map((h) => [h.name, h]));
    this.harnessCache = { key, list, byName };
    return this.harnessCache;
  }

  harnesses(available: Set<string> | null): Harness[] {
    const { list } = this.loadHarnesses();
    return available === null ? list.slice() : list.map((h) => ({ ...h, available: available.has(h.providerId) }));
  }

  harness(name: string | null | undefined): Harness | null {
    if (!name) return null;
    return this.loadHarnesses().byName.get(name) ?? null;
  }

  /** Find an existing profile with the exact provider, model and reasoning level. */
  findHarness(providerId: string, model: string | null, reasoningLevel: string | null, prefer?: string | null): Harness | null {
    const m = model || null;
    const r = reasoningLevel || null;
    const matches = this.harnesses(null).filter(
      (h) => h.providerId === providerId && (h.model ?? null) === m && (h.reasoningLevel ?? null) === r,
    );
    if (!matches.length) return null;
    return (prefer ? matches.find((h) => h.name === prefer) : null) ?? matches[0] ?? null;
  }

  /** Build a unique, readable profile name matching /^[a-z0-9][a-z0-9.-]{0,39}$/. */
  suggestHarnessName(providerId: string, model: string | null, reasoningLevel: string | null): string {
    const clean = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9.-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "");
    const prefix =
      providerId === "claude-code"
        ? "claude"
        : providerId === "codex"
          ? "codex"
          : providerId === "acp-devin"
            ? "devin"
            : providerId === "acp-opencode"
              ? model?.startsWith(/* @site modelPrefix */ "openrouter/")
                ? /* @site profilePrefix */ "opencode"
                : "opencode"
              : clean(providerId.replace(/^acp-/, "")) || "harness";
    const rSlug = reasoningLevel ? clean(reasoningLevel) : "";
    let mSlug = "";
    if (model) {
      mSlug = clean(model.split("/").pop() ?? model);
      if (mSlug.startsWith(`${prefix}-`)) mSlug = mSlug.slice(prefix.length + 1);
      if (rSlug) mSlug = mSlug.replace(/-(?:none|minimal|low|medium|high|xhigh|max|ultra|ultracode)$/, "");
      mSlug = mSlug.replace(/^[-.]+|[-.]+$/g, "");
    }
    const fixedLen = prefix.length + (rSlug ? rSlug.length + 1 : 0);
    if (mSlug && fixedLen + 1 + mSlug.length > 40) {
      const avail = Math.max(1, 40 - fixedLen - 1);
      mSlug = mSlug.slice(0, avail).replace(/[-.]+$/g, "");
    }
    let base = [prefix, mSlug, rSlug].filter(Boolean).join("-").slice(0, 40).replace(/[-.]+$/g, "");
    if (!/^[a-z0-9]/.test(base)) base = `h-${base}`.slice(0, 40);
    const taken = new Set(this.harnesses(null).map((h) => h.name));
    if (!taken.has(base)) return base;
    for (let n = 2; n < 1000; n++) {
      const suffix = `-${n}`;
      const candidate = `${base.slice(0, 40 - suffix.length).replace(/[-.]+$/g, "")}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base.slice(0, 32)}-${Date.now().toString(36).slice(-7)}`;
  }

  requireHarness(name: string): Harness {
    const h = this.harness(name);
    if (!h) throw new Error(`No harness "${name}". Run \`bb bbot harness list\`.`);
    return h;
  }

  saveHarness(h: { name: string; providerId: string; model: string | null; reasoningLevel: string | null; note: string | null }): Harness {
    const prev = this.harness(h.name);
    const substantive = !prev || prev.providerId !== h.providerId || (prev.model ?? null) !== (h.model || null) || (prev.reasoningLevel ?? null) !== (h.reasoningLevel || null);
    this.db
      .prepare(
        `INSERT INTO harnesses (name, provider_id, model, reasoning_level, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model,
           reasoning_level = excluded.reasoning_level, note = excluded.note`,
      )
      .run(h.name, h.providerId, h.model || null, h.reasoningLevel || null, h.note || null, Date.now());
    if (substantive && prev) {
      // Editing a profile in place is also an explicit model choice.
      for (const slot of ["user-facing", "chief", "default"] as const) {
        if (this.roleHarness(slot) === h.name) this.setFlag(`autoHarness:${slot}`, false);
      }
      for (const level of LEVELS) {
        if (level === "standard" ? this.standardPool().includes(h.name) : this.levelHarness(level) === h.name) {
          this.setFlag(`autoHarness:${level}`, false);
        }
      }
      // Persistent threads on this harness move to it at their next idle moment.
      for (const s of this.list()) {
        if (s.deskThreadId && this.effectiveDeskHarness(s) === h.name) {
          this.db.prepare(`UPDATE specialists SET desk_stale = 1 WHERE handle = ?`).run(s.handle);
        }
      }
      if (this.effectiveLeadHarness() === h.name) this.markLeadsStale();
      if (this.effectiveChiefHarness() === h.name) this.setFlag("chiefStale", true);
      const liveJobs = this.db
        .prepare(`SELECT id FROM tasks WHERE kind = 'task' AND thread_id IS NOT NULL AND status NOT IN ('done', 'cancelled') AND worker_harness = ?`)
        .all(h.name) as { id: string }[];
      for (const j of liveJobs) this.setFlag(`jobStale:${j.id}`, true);
    }
    return this.requireHarness(h.name);
  }

  /** Keep the CLI and deletion guard in agreement, including explicit job overrides. */
  harnessUses(): Map<string, string[]> {
    const uses = new Map<string, string[]>();
    const add = (name: string | null, label: string) => {
      if (name) uses.set(name, [...(uses.get(name) ?? []), label]);
    };
    for (const { harness, handle } of this.db.prepare("SELECT harness, handle FROM specialists WHERE harness IS NOT NULL").all() as { harness: string; handle: string }[]) {
      add(harness, `@${handle}`);
    }
    for (const { harness, role } of this.db.prepare("SELECT harness, role FROM role_harness WHERE harness IS NOT NULL").all() as { harness: string; role: string }[]) {
      add(harness, role);
    }
    for (const level of LEVELS) {
      const names = level === "standard" ? this.standardPool() : [this.levelHarness(level)];
      for (const name of names) add(name, `tier ${level}`);
    }
    const jobs = this.db.prepare("SELECT harness, title FROM tasks WHERE harness IS NOT NULL AND status NOT IN ('done', 'cancelled')").all() as { harness: string; title: string }[];
    for (const job of jobs) add(job.harness, `job ${job.title}`);
    return uses;
  }

  deleteHarness(name: string): void {
    const uses = this.harnessUses().get(name) ?? [];
    if (uses.length) throw new Error(`Harness "${name}" is in use by ${uses.join(", ")}.`);
    this.db.prepare(`DELETE FROM harnesses WHERE name = ?`).run(name);
  }

  roleHarness(role: HarnessRole): string | null {
    const r = this.db.prepare(`SELECT harness FROM role_harness WHERE role = ?`).get(role) as { harness: string | null } | undefined;
    return r?.harness ?? null;
  }

  // Persist pending changes across restarts. A replacement thread starts on the new profile.
  private markLeadsStale() {
    for (const goal of this.goals(true)) {
      if (goal.leadThreadId && this.goalTakesMessages(goal)) this.setFlag(`leadStale:${goal.leadThreadId}`, true);
    }
  }

  setRoleHarness(role: HarnessRole, harness: string | null, automatic = false): void {
    if (harness) this.requireHarness(harness);
    this.setFlag(`autoHarness:${role}`, automatic);
    // Threads move only when their effective harness actually changes.
    const chiefBefore = this.effectiveChiefHarness();
    const leadBefore = this.effectiveLeadHarness();
    const specsBefore = this.list().map((s) => ({ handle: s.handle, desk: s.deskThreadId, eff: this.effectiveDeskHarness(s) }));
    this.db.prepare(`INSERT INTO role_harness (role, harness) VALUES (?, ?) ON CONFLICT(role) DO UPDATE SET harness = excluded.harness`).run(role, harness);
    for (const s of specsBefore) {
      const updated = this.get(s.handle);
      if (s.desk && updated && this.effectiveDeskHarness(updated) !== s.eff) {
        this.db.prepare(`UPDATE specialists SET desk_stale = 1 WHERE handle = ?`).run(s.handle);
      }
    }
    if (leadBefore !== this.effectiveLeadHarness()) this.markLeadsStale();
    const chiefAfter = this.effectiveChiefHarness();
    if (chiefBefore !== chiefAfter) this.setFlag("chiefStale", true);
  }

  /**
   * Pick the harness for a new thread: the most specific choice wins (job,
   * then specialist, then role, then default), and an unavailable provider
   * falls back down the chain to bb's own default.
   */
  resolveHarness(chain: (string | null | undefined)[], available: Set<string>, useDefault = true): { harness: ResolvedHarness; note: string | null } {
    const skipped: string[] = [];
    for (const name of useDefault ? [...chain, this.roleHarness("default")] : chain) {
      if (!name) continue;
      const h = this.harness(name);
      if (!h) {
        skipped.push(`${name} (unknown)`);
        continue;
      }
      if (available.size > 0 && !available.has(h.providerId)) {
        skipped.push(`${name} (provider ${h.providerId} unavailable)`);
        continue;
      }
      const defaultOpts = DEFAULT_SESSION_OPTIONS[h.providerId];
      return {
        harness: {
          name: h.name,
          providerId: h.providerId,
          model: h.model,
          reasoningLevel: h.reasoningLevel,
          ...(defaultOpts ? { sessionOptions: { ...defaultOpts } } : {}),
        },
        note: skipped.length ? `Skipped ${skipped.join(", ")}; using ${h.name}.` : null,
      };
    }
    // Never fall back to an unapproved model: refuse instead.
    throw new Error(
      `No approved harness can run this${skipped.length ? `: ${skipped.join(", ")}` : ": none is set"}. Set one with \`bb bbot harness set <easy|light|normal|hard|chief|default|@member> <provider> <model> <reasoning>\`.`,
    );
  }

  harnessLabel(name: string | null): string {
    const h = this.harness(name ?? this.roleHarness("default"));
    if (!h) return "bb default";
    return `${h.name} · ${h.providerId}${h.model ? ` · ${h.model}` : ""}${h.reasoningLevel ? ` · ${h.reasoningLevel}` : ""}`;
  }

  setMemory(handle: string, memory: string): void {
    this.db.prepare(`UPDATE specialists SET memory = ?, updated_at = ? WHERE handle = ?`).run(clip(memory, MEMORY_MAX), Date.now(), normalizeHandle(handle));
  }

  // ---------------------------------------------------------- chief inbox

  /** Set by the server: deliver a mailbox now, without waiting for its batching window. */
  onUrgent: ((recipient: string) => void) | null = null;

  goalMailboxForTask(taskId: string): string | null {
    const goal = this.db.prepare(`SELECT g.id FROM tasks t JOIN goals g ON g.id = t.goal_id
      WHERE t.id = ? AND g.status IN ('open', 'met')`).get(taskId) as { id: number } | undefined;
    return goal ? `goal:${goal.id}` : null;
  }

  /**
   * Queue a line for a mailbox: "chief", "goal:<id>" or a member's desk. A line for the Chief
   * about a job of an open or met goal goes to that goal's lead instead, so the user hears about
   * single-goal work from one conversation only. An urgent line (a job's news for whoever asked,
   * an approval request or decision) delivers the whole mailbox at once; routine lines
   * (`bb bbot report`) wait for its batching window.
   */
  inboxPush(taskId: string | null, text: string, recipient = "chief", urgent = false, opts: { max?: number } = {}): string {
    if (recipient === "chief" && taskId) recipient = this.goalMailboxForTask(taskId) ?? recipient;
    const effectiveUrgent = urgent || (recipient.startsWith("goal:") && isUrgentInboxLine(text));
    this.db.prepare(`INSERT INTO chief_inbox (at, task_id, text, recipient, urgent) VALUES (?, ?, ?, ?, ?)`)
      .run(Date.now(), taskId, clip(text, opts.max ?? 1500), recipient, Number(effectiveUrgent));
    if (effectiveUrgent) this.onUrgent?.(recipient);
    return recipient;
  }

  // ---------------------------------------------------------- deferred per-thread updates

  /**
   * Queue a team/skill/rule update for a thread's next natural wake.
   * - When `dedupKey` is given (e.g. skill content hash or rule id), skips only if that exact change
   *   was already queued/delivered; if an identical line is still pending, updates its key in place
   *   so later legitimate skill edits still reach long-lived threads once prior ones were delivered.
   * - Without `dedupKey`, deduplicates against pending rows and rows delivered within the last 24 h.
   */
  queueThreadUpdate(threadId: string, source: string, text: string, dedupKey?: string): boolean {
    const trimmed = clip(text.trim(), 2000);
    if (!trimmed) return false;
    const textHash = updateTextHash(trimmed);
    const key = dedupKey ? updateTextHash(dedupKey) : textHash;
    const now = Date.now();
    if (dedupKey) {
      if (this.db.prepare(`SELECT 1 FROM thread_updates WHERE thread_id = ? AND dedup_key = ?`).get(threadId, key)) return false;
      const pending = this.db
        .prepare(`SELECT id FROM thread_updates WHERE thread_id = ? AND text_hash = ? AND delivered_at IS NULL LIMIT 1`)
        .get(threadId, textHash) as { id: number } | undefined;
      if (pending) {
        this.db.prepare(`UPDATE thread_updates SET dedup_key = ?, created_at = ? WHERE id = ?`).run(key, now, pending.id);
        return false;
      }
    } else {
      if (
        this.db
          .prepare(`SELECT 1 FROM thread_updates WHERE thread_id = ? AND text_hash = ? AND (delivered_at IS NULL OR delivered_at >= ?)`)
          .get(threadId, textHash, now - UPDATE_DEDUP_WINDOW_MS)
      ) {
        return false;
      }
    }
    this.db
      .prepare(`INSERT INTO thread_updates (thread_id, dedup_key, text_hash, source, text, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, NULL)`)
      .run(threadId, key, textHash, source, trimmed, now);
    return true;
  }

  /** True if this thread has already received (or has pending) this exact change or, for unkeyed broadcasts, this text within 24 h. */
  hasReceivedThreadUpdate(threadId: string, text: string, dedupKey?: string): boolean {
    const trimmed = clip(text.trim(), 2000);
    if (!trimmed) return true;
    const textHash = updateTextHash(trimmed);
    if (dedupKey) {
      const key = updateTextHash(dedupKey);
      return Boolean(this.db.prepare(`SELECT 1 FROM thread_updates WHERE thread_id = ? AND dedup_key = ?`).get(threadId, key));
    }
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM thread_updates WHERE thread_id = ? AND text_hash = ? AND (delivered_at IS NULL OR delivered_at >= ?)`)
        .get(threadId, textHash, Date.now() - UPDATE_DEDUP_WINDOW_MS),
    );
  }

  /** Record an urgent broadcast as already delivered to a thread so it is not repeated. */
  markThreadUpdateDelivered(threadId: string, source: string, text: string, dedupKey?: string): void {
    const trimmed = clip(text.trim(), 2000);
    if (!trimmed) return;
    const textHash = updateTextHash(trimmed);
    const key = dedupKey ? updateTextHash(dedupKey) : textHash;
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO thread_updates (thread_id, dedup_key, text_hash, source, text, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(threadId, key, textHash, source, trimmed, now, now);
  }

  peekPendingThreadUpdates(threadId: string): { id: number; source: string; text: string }[] {
    return this.db
      .prepare(`SELECT id, source, text FROM thread_updates WHERE thread_id = ? AND delivered_at IS NULL ORDER BY id LIMIT 40`)
      .all(threadId) as { id: number; source: string; text: string }[];
  }

  ackThreadUpdates(threadId: string, ids: number[]): void {
    if (!ids.length) return;
    const now = Date.now();
    const mark = this.db.prepare(`UPDATE thread_updates SET delivered_at = ? WHERE thread_id = ? AND id = ? AND delivered_at IS NULL`);
    for (const id of ids) mark.run(now, threadId, id);
  }

  clearPendingThreadUpdates(threadId: string, deleteDelivered = false): void {
    if (deleteDelivered) {
      this.db.prepare(`DELETE FROM thread_updates WHERE thread_id = ?`).run(threadId);
    } else {
      this.db.prepare(`DELETE FROM thread_updates WHERE thread_id = ? AND delivered_at IS NULL`).run(threadId);
    }
  }

  inboxPeek(recipient?: string): { oldest: number | null; newest: number | null; count: number; urgent: number } {
    const row = (
      recipient
        ? this.db.prepare(`SELECT MIN(at) oldest, MAX(at) newest, COUNT(*) count, SUM(urgent) urgent FROM chief_inbox WHERE recipient = ?`).get(recipient)
        : this.db.prepare(`SELECT MIN(at) oldest, MAX(at) newest, COUNT(*) count, SUM(urgent) urgent FROM chief_inbox`).get()
    ) as { oldest: number | null; newest: number | null; count: number; urgent: number | null };
    return { ...row, urgent: row.urgent ?? 0 };
  }

  inboxRecipients(): string[] {
    return (this.db.prepare(`SELECT DISTINCT recipient FROM chief_inbox`).all() as { recipient: string }[]).map((r) => r.recipient);
  }

  /** Read without deleting; delete with inboxAck after a successful send. */
  inboxRead(recipient: string): { id: number; taskId: string | null; text: string }[] {
    return (
      this.db.prepare(`SELECT id, task_id, text FROM chief_inbox WHERE recipient = ? ORDER BY id LIMIT 60`).all(recipient) as {
        id: number;
        task_id: string | null;
        text: string;
      }[]
    ).map((r) => ({ id: r.id, taskId: r.task_id, text: r.text }));
  }

  inboxAck(recipient: string, upToId: number): void {
    this.db.prepare(`DELETE FROM chief_inbox WHERE recipient = ? AND id <= ?`).run(recipient, upToId);
  }

  // ---------------------------------------------------------- approvals

  private toApproval(r: Record<string, unknown>): Approval {
    return {
      id: r.id as number,
      requester: r.requester as string,
      requesterThreadId: (r.requester_thread_id as string | null) ?? null,
      taskId: (r.task_id as string | null) ?? null,
      action: r.action as string,
      details: r.details as string,
      status: r.status as Approval["status"],
      decidedBy: (r.decided_by as string | null) ?? null,
      decisionNote: (r.decision_note as string | null) ?? null,
      createdAt: r.created_at as number,
      decidedAt: (r.decided_at as number | null) ?? null,
    };
  }

  requestApproval(a: { requester: string; requesterThreadId: string | null; taskId: string | null; action: string; details: string }): Approval {
    const res = this.db
      .prepare(`INSERT INTO approvals (requester, requester_thread_id, task_id, action, details, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
      .run(a.requester, a.requesterThreadId, a.taskId, a.action.trim(), a.details.trim(), Date.now());
    return this.approval(Number(res.lastInsertRowid));
  }

  approval(id: number): Approval {
    const r = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!r) throw new Error(`No approval A-${id}. Run \`bb bbot approval list\`.`);
    return this.toApproval(r);
  }

  approvals(includeDecided: boolean): Approval[] {
    return (
      this.db
        .prepare(`SELECT * FROM approvals ${includeDecided ? "" : "WHERE status = 'pending'"} ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC LIMIT 200`)
        .all() as Record<string, unknown>[]
    ).map((r) => this.toApproval(r));
  }

  /** Whether a grant may still be used: its job is open, it was not ended or replaced, and its standing window still runs. */
  liveGrant(id: number, now = Date.now()): boolean {
    return !!this.db.prepare(`SELECT 1 FROM approvals a LEFT JOIN tasks t ON t.id = a.task_id
      LEFT JOIN approval_reply_evidence e ON e.approval_id = a.id AND e.action = a.action AND e.decision = 'granted'
      LEFT JOIN approvals root ON root.id = e.standing_from
      WHERE a.id = ? AND a.status = 'granted' AND (a.task_id IS NULL OR t.status NOT IN ('done', 'cancelled'))
        AND a.id NOT IN (SELECT approval_id FROM approval_ends)
        AND (e.approval_id IS NOT NULL OR a.decided_by IN ('user', 'user (dashboard)'))
        AND (e.standing_from IS NULL OR (e.reviewed_by IS NOT NULL AND root.status = 'granted'
          AND CASE WHEN e.standing_until IS NULL THEN root.id = a.id ELSE e.standing_until > ? END))`).get(id, now);
  }

  decideApproval(id: number, status: "granted" | "denied" | "withdrawn", by: string, note: string | null): Approval {
    const a = this.approval(id);
    // A grant can be revoked (withdrawn) later; anything else decides once.
    const revoking = status === "withdrawn" && a.status === "granted";
    if (a.status !== "pending" && !revoking) throw new Error(`A-${id} is already ${a.status}.`);
    this.db.prepare(`UPDATE approvals SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ?`).run(status, by, note, Date.now(), id);
    if (status === "granted") {
      this.db.prepare("INSERT OR IGNORE INTO approval_authority_records (approval_id, recorded_at) VALUES (?, ?)").run(id, Date.now());
      if (!this.liveGrant(id)) throw new Error("That reply is already bound to a different decision.");
    }
    return this.approval(id);
  }

  // ---------------------------------------------------------- feed

  feedLog(actor: string, kind: string, text: string, taskId: string | null = null, handle: string | null = null): void {
    this.db.prepare(`INSERT INTO feed (at, actor, kind, text, task_id, handle) VALUES (?, ?, ?, ?, ?, ?)`).run(Date.now(), actor, kind, clip(text, 4000), taskId, handle);
  }

  /** Team-level events plus every task's activity, newest first. */
  feed(limit: number): FeedItem[] {
    return (
      this.db
        .prepare(
          `SELECT f.at, f.actor, f.kind, f.text, f.task_id, t.title, f.handle FROM feed f LEFT JOIN tasks t ON t.id = f.task_id
           UNION ALL
           SELECT a.at, a.actor, a.kind, a.text, a.task_id, t.title, t.assignee FROM task_activity a LEFT JOIN tasks t ON t.id = a.task_id
           ORDER BY at DESC LIMIT ?`,
        )
        .all(limit) as { at: number; actor: string; kind: string; text: string; task_id: string | null; title: string | null; handle: string | null }[]
    ).map((r) => ({ at: r.at, actor: r.actor, kind: r.kind, text: r.text, taskId: r.task_id, taskTitle: r.title, handle: r.handle }));
  }

  // ---------------------------------------------------------- user rules held until filed

  rules(): { id: number; text: string; source: string; createdAt: number }[] {
    return (this.db.prepare(`SELECT id, text, source, created_at FROM standing_rules ORDER BY id`).all() as { id: number; text: string; source: string; created_at: number }[]).map(
      (r) => ({ id: r.id, text: r.text, source: r.source, createdAt: r.created_at }),
    );
  }

  addRule(text: string, source: string): number {
    const res = this.db.prepare(`INSERT INTO standing_rules (text, source, created_at) VALUES (?, ?, ?)`).run(clip(text.trim(), 1000), source, Date.now());
    return Number(res.lastInsertRowid);
  }

  removeRule(id: number): void {
    this.db.prepare(`DELETE FROM standing_rules WHERE id = ?`).run(id);
  }



  // ---------------------------------------------------------- critic: goals and concerns

  private goalRecord(row: GoalRow): Goal {
    return {
      id: row.id, title: row.title, text: row.text, criteria: row.criteria, status: row.status,
      note: row.note, createdAt: row.created_at, updatedAt: row.updated_at,
      planTaskId: row.plan_task_id, leadThreadId: row.lead_thread_id,
      leadTitle: row.lead_title ?? leadNameFromTitle(row.title ?? row.text),
      level: toGoalLevel(row.level) ?? "user-facing",
      userHoldReason: row.user_hold_reason ?? null,
      userHoldAt: row.user_hold_at ?? null,
      // A lead's explanation is display-only. It never stops reminders or capacity checks.
      leadWaitReason: row.status === "open" ? this.str(`leadWait:${row.id}`) : null,
    };
  }

  goals(includeClosed = false): Goal[] {
    const rows = this.db.prepare(`SELECT g.*, t.thread_id AS lead_thread_id
      FROM goals g LEFT JOIN tasks t ON t.id = g.plan_task_id
      ${includeClosed ? "" : "WHERE g.status = 'open'"} ORDER BY g.id DESC`).all() as GoalRow[];
    return rows.map((row) => this.goalRecord(row));
  }

  readableLookup(): ReadableLookup {
    return {
      goalSlug: (id) => {
        const row = this.db.prepare(`SELECT title, lead_title FROM goals WHERE id = ?`).get(id) as
          | { title: string | null; lead_title: string | null }
          | undefined;
        if (!row) return null;
        return row.lead_title ?? row.title ?? null;
      },
      hasId: (id) => {
        const lower = id.toLowerCase();
        if (!lower.startsWith("thr_")) return false;
        const row = this.db.prepare(
          `SELECT 1 FROM tasks WHERE thread_id = ? OR reviewer_thread_id = ?
           UNION SELECT 1 FROM specialists WHERE desk_thread_id = ?
           UNION SELECT 1 FROM strings WHERE value = ?
           LIMIT 1`,
        ).get(lower, lower, lower, lower);
        return Boolean(row);
      },
    };
  }

  addGoal(text: string, criteria: string, title: string | null = null, level: Goal["level"] = "user-facing", leadTitle: string | null = null): number {
    const lookup = this.readableLookup();
    if (title?.trim()) assertReadableText(title, "Goal title", lookup, { slugStyle: true });
    if (leadTitle?.trim()) assertReadableText(leadTitle, "Lead title", lookup, { slugStyle: true });
    const now = Date.now();
    return Number(
      this.db
        .prepare(`INSERT INTO goals (text, criteria, title, level, lead_title, created_at, updated_at, low_parallel_since, zero_jobs_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(text.trim(), criteria.trim(), title?.trim() || null, level, leadTitle ?? leadNameFromTitle(title ?? text), now, now, now, now).lastInsertRowid,
    );
  }

  editGoal(id: number, text: string | null, criteria: string | null, title: string | null = null, level?: Goal["level"], leadTitle?: string): Goal {
    const o = this.goalById(id);
    const lookup = this.readableLookup();
    if (title !== null && title.trim()) assertReadableText(title, "Goal title", lookup, { slugStyle: true });
    if (leadTitle !== undefined && leadTitle.trim()) assertReadableText(leadTitle, "Lead title", lookup, { slugStyle: true });
    const nextTitle = title !== null ? title.trim() || null : o.title;
    const syncedLeadTitle = title !== null && leadTitle === undefined && nextTitle !== null && o.title === o.leadTitle && GOAL_SLUG.test(nextTitle)
      ? nextTitle
      : undefined;
    this.db
      .prepare(`UPDATE goals SET text = ?, criteria = ?, title = ?, level = ?, lead_title = ?, updated_at = ? WHERE id = ?`)
      .run(text?.trim() || o.text, criteria !== null ? criteria.trim() : o.criteria,
        nextTitle, level ?? o.level, leadTitle ?? syncedLeadTitle ?? o.leadTitle, Date.now(), id);
    return this.goalById(id);
  }

  setGoal(id: number, status: Goal["status"], note: string | null, requestedAt = Date.now()): Goal {
    const goal = this.goalById(id);
    if (goal.leadWaitReason) this.setStr(`leadWait:${id}`, null);
    const now = Date.now();
    this.db.prepare(`UPDATE goals SET status = ?, note = ?, user_hold_reason = NULL, user_hold_at = NULL, updated_at = ? WHERE id = ?`).run(status, note, now, id);
    if (status === "open") {
      // Reopening starts a new observation window, but the send limit is per goal.
      this.db.prepare(`UPDATE goals SET progress_since = ?, last_nudge_at = NULL, low_parallel_since = ?, zero_jobs_since = ? WHERE id = ?`)
        .run(requestedAt, requestedAt, requestedAt, id);
    }
    return this.goalById(id);
  }

  setGoalUserHold(id: number, reason: string | null, now = Date.now()): Goal {
    const o = this.goalById(id);
    if (o.status !== "open") throw new Error(`O-${id} is closed.`);
    if (reason === null) {
      this.db.prepare(`UPDATE goals SET user_hold_reason = NULL, user_hold_at = NULL, updated_at = ? WHERE id = ?`).run(now, id);
    } else {
      const trimmed = clip(reason.trim(), 1000);
      if (!trimmed) throw new Error("Provide the user's hold reason.");
      this.db.prepare(`UPDATE goals SET user_hold_reason = ?, user_hold_at = ?, updated_at = ? WHERE id = ?`).run(trimmed, now, now, id);
    }
    this.syncGoalCapacity(id, now);
    return this.goalById(id);
  }

  goalProgress() {
    const rows = this.db.prepare(`SELECT g.id, t.thread_id AS leadThreadId,
      COALESCE(g.progress_since, g.created_at) AS since, g.cadence_minutes AS cadenceMinutes,
      g.last_update_at AS lastUpdateAt, g.last_nudge_at AS lastNudgeAt,
      (g.user_hold_at IS NULL AND EXISTS (SELECT 1 FROM tasks j
        WHERE j.kind = 'task' AND j.goal_id = g.id AND j.status = 'running'
          AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.task_id = j.id AND a.status = 'pending')
          AND NOT EXISTS (SELECT 1 FROM pause_reviews r WHERE r.task_id = j.id AND r.verdict IS NULL)
          AND NOT EXISTS (SELECT 1 FROM concerns c WHERE c.task_id = j.id AND c.status = 'open' AND c.for_user = 1))) AS active
      FROM goals g LEFT JOIN tasks t ON t.id = g.plan_task_id WHERE g.status = 'open' ORDER BY g.id DESC`).all() as ProgressRow[];
    return rows.map(progressSchedule);
  }

  syncGoalCapacity(goalId?: number, now = Date.now()) {
    const sql = `SELECT
      g.id,
      p.thread_id AS leadThreadId,
      p.status AS planStatus,
      g.low_parallel_since AS lowParallelSince,
      g.zero_jobs_since AS zeroJobsSince,
      g.last_parallel_nudge_at AS lastNudgeAt,
      g.user_hold_at AS userHoldAt,
      MAX(
        COALESCE(g.last_user_post_at, 0),
        COALESCE((SELECT MAX(ta.at) FROM tasks t JOIN task_activity ta ON ta.task_id = t.id
          WHERE ta.kind = 'status' AND ((t.kind = 'task' AND t.goal_id = g.id) OR t.id = g.plan_task_id)), 0),
        COALESCE((SELECT MAX(MAX(a.created_at, COALESCE(a.decided_at, 0))) FROM approvals a
          LEFT JOIN tasks t ON t.id = a.task_id
          WHERE t.goal_id = g.id
            OR (g.plan_task_id IS NOT NULL AND a.task_id = g.plan_task_id)
            OR (p.thread_id IS NOT NULL AND a.requester_thread_id = p.thread_id)), 0),
        COALESCE((SELECT MAX(MAX(r.created_at, COALESCE(r.decided_at, 0))) FROM pause_reviews r
          LEFT JOIN tasks t ON t.id = r.task_id
          WHERE t.goal_id = g.id
            OR (g.plan_task_id IS NOT NULL AND r.task_id = g.plan_task_id)
            OR (p.thread_id IS NOT NULL AND r.thread_id = p.thread_id)), 0),
        COALESCE((SELECT MAX(MAX(c.created_at, COALESCE(c.resolved_at, 0))) FROM concerns c
          JOIN tasks t ON t.id = c.task_id
          WHERE c.for_user = 1 AND (t.goal_id = g.id OR t.id = g.plan_task_id)), 0)
      ) AS lastChangeAt,
      (SELECT COUNT(*) FROM tasks t WHERE t.kind = 'task' AND t.goal_id = g.id AND t.status = 'running') AS running,
      EXISTS (
        SELECT 1 FROM approvals a
        LEFT JOIN tasks t ON t.id = a.task_id
        WHERE a.status = 'pending'
          AND (
            t.goal_id = g.id
            OR (g.plan_task_id IS NOT NULL AND a.task_id = g.plan_task_id)
            OR (p.thread_id IS NOT NULL AND a.requester_thread_id = p.thread_id)
            OR (p.thread_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM approval_questions q WHERE q.approval_id = a.id AND q.thread_id = p.thread_id
            ))
          )
      ) AS hasPendingApproval,
      EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.kind = 'task' AND t.goal_id = g.id
          AND t.status IN ('running', 'ready', 'backlog')
          AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.task_id = t.id AND a.status = 'pending')
          AND NOT EXISTS (SELECT 1 FROM concerns c WHERE c.task_id = t.id AND c.status = 'open' AND c.for_user = 1)
          AND NOT EXISTS (
            SELECT 1 FROM task_deps d LEFT JOIN tasks prerequisite ON prerequisite.id = d.depends_on
            WHERE d.task_id = t.id AND prerequisite.status IS NOT 'done'
          )
      ) AS hasIndependentWork,
      EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.goal_id = g.id AND t.status = 'review' AND t.review_mode = 'human' AND COALESCE(t.attention, '') != ?
      ) AS hasUserReview,
      EXISTS (
        SELECT 1 FROM concerns c
        JOIN tasks t ON t.id = c.task_id
        WHERE c.status = 'open' AND c.for_user = 1 AND t.goal_id = g.id
      ) AS hasUserConcern
    FROM goals g
    LEFT JOIN tasks p ON p.id = g.plan_task_id
    WHERE g.status = 'open'
      ${goalId !== undefined ? "AND g.id = ?" : ""}
    ORDER BY g.id DESC`;
    const params = goalId !== undefined ? [CRITIC_SIGNOFF, goalId] : [CRITIC_SIGNOFF];
    const rows = this.db.prepare(sql).all(...params) as {
      id: number;
      leadThreadId: string | null;
      planStatus: string | null;
      lowParallelSince: number | null;
      zeroJobsSince: number | null;
      lastNudgeAt: number | null;
      userHoldAt: number | null;
      lastChangeAt: number;
      running: number;
      hasPendingApproval: number;
      hasIndependentWork: number;
      hasUserReview: number;
      hasUserConcern: number;
    }[];
    const update = this.db.prepare(`UPDATE goals SET low_parallel_since = ?, zero_jobs_since = ? WHERE id = ?`);
    return rows.map((r) => {
      const hasWait = r.planStatus === "review" || r.planStatus === "needs_you" ||
        r.hasPendingApproval === 1 || r.hasUserReview === 1 || r.hasUserConcern === 1;
      const waitingOnly = r.userHoldAt !== null || (hasWait && !r.hasIndependentWork);
      const clock = nextCapacityClock(
        { running: r.running, waitingOnly, lowParallelSince: r.lowParallelSince, zeroJobsSince: r.zeroJobsSince },
        now,
      );
      if (clock.lowParallelSince !== r.lowParallelSince || clock.zeroJobsSince !== r.zeroJobsSince) {
        update.run(clock.lowParallelSince, clock.zeroJobsSince, r.id);
      }
      const row: CapacityRow = {
        id: r.id,
        leadThreadId: r.leadThreadId,
        running: r.running,
        waitingOnly,
        lowParallelSince: clock.lowParallelSince,
        zeroJobsSince: clock.zeroJobsSince,
        lastNudgeAt: r.lastNudgeAt,
        lastChangeAt: r.lastChangeAt || null,
      };
      return { ...row, nextNudgeAt: capacityDueAt(row) };
    });
  }

  /** The user posted in a goal's lead thread: a change that lets a capacity nudge fire again. */
  recordUserPost(goalId: number, at: number) {
    this.db.prepare(`UPDATE goals SET last_user_post_at = ? WHERE id = ? AND COALESCE(last_user_post_at, 0) < ?`).run(at, goalId, at);
  }

  recordLeadUpdate(threadId: string, at: number) {
    this.db.prepare(`UPDATE goals SET last_update_at = ? WHERE status = 'open'
      AND plan_task_id IN (SELECT id FROM tasks WHERE thread_id = ?)
      AND COALESCE(progress_since, created_at) <= ? AND COALESCE(last_update_at, 0) < ?`).run(at, threadId, at, at);
  }

  goalById(id: number): Goal {
    const row = this.db.prepare(`SELECT g.*, t.thread_id AS lead_thread_id
      FROM goals g LEFT JOIN tasks t ON t.id = g.plan_task_id WHERE g.id = ?`).get(id) as GoalRow | undefined;
    if (!row) throw new Error(`No goal O-${id}. Run \`bb bbot goal list\`.`);
    return this.goalRecord(row);
  }

  goalTakesMessages(goal: Goal): boolean {
    return goal.status === "open" || (goal.status === "met" && goal.leadThreadId !== null);
  }

  goalForThread(threadId: string): Goal | null {
    const row = this.db.prepare(`SELECT g.*, t.thread_id AS lead_thread_id FROM goals g
      LEFT JOIN tasks t ON t.id = g.plan_task_id
      WHERE t.thread_id = ?
      ORDER BY CASE g.status WHEN 'open' THEN 0 WHEN 'met' THEN 1 ELSE 2 END, g.id DESC
      LIMIT 1`).get(threadId) as GoalRow | undefined;
    return row ? this.goalRecord(row) : null;
  }

  markLeadBriefTurn(threadId: string, userRowId: string | null, turnId: string | null): void {
    if (!userRowId && !turnId) return;
    this.db.prepare(`INSERT INTO lead_brief_turns (thread_id, user_row_id, turn_id, created_at) VALUES (?, ?, ?, ?)`)
      .run(threadId, userRowId, turnId, Date.now());
  }

  leadBriefKeys(threadId: string): { userRowIds: Set<string>; turnIds: Set<string> } {
    const rows = this.db.prepare(`SELECT user_row_id, turn_id FROM lead_brief_turns WHERE thread_id = ?`)
      .all(threadId) as { user_row_id: string | null; turn_id: string | null }[];
    const userRowIds = new Set<string>();
    const turnIds = new Set<string>();
    for (const r of rows) {
      if (r.user_row_id) userRowIds.add(r.user_row_id);
      if (r.turn_id) turnIds.add(r.turn_id);
    }
    return { userRowIds, turnIds };
  }

  concerns(includeResolved = false, id?: number): Concern[] {
    return (
      (id !== undefined
        ? this.db.prepare(`SELECT * FROM concerns WHERE id = ?`).all(id)
        : this.db.prepare(`SELECT * FROM concerns ${includeResolved ? "" : "WHERE status = 'open'"} ORDER BY id DESC ${includeResolved ? "LIMIT 100" : ""}`).all()) as {
        id: number;
        about: string;
        task_id: string | null;
        text: string;
        serious: number;
        for_user: number;
        status: Concern["status"];
        resolution: string | null;
        created_at: number;
        resolved_at: number | null;
      }[]
    ).map((r) => ({
      id: r.id,
      about: r.about,
      taskId: r.task_id,
      text: r.text,
      serious: r.serious === 1,
      forUser: r.for_user === 1,
      status: r.status,
      resolution: r.resolution,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
    }));
  }

  concern(id: number): Concern {
    const c = this.concerns(true, id)[0];
    if (!c) throw new Error(`No concern C-${id}. Run \`bb bbot concern list\`.`);
    return c;
  }

  raiseConcern(c: { about: string; taskId: string | null; text: string; serious: boolean; forUser: boolean }): Concern {
    const id = Number(
      this.db
        .prepare(`INSERT INTO concerns (about, task_id, text, serious, for_user, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(c.about, c.taskId, clip(c.text.trim(), 4000), c.serious ? 1 : 0, c.forUser ? 1 : 0, Date.now()).lastInsertRowid,
    );
    return this.concern(id);
  }

  updateConcern(id: number, fields: { status?: Concern["status"]; resolution?: string | null; forUser?: boolean }): Concern {
    const c = this.concern(id);
    this.db
      .prepare(`UPDATE concerns SET status = ?, resolution = ?, for_user = ?, resolved_at = ? WHERE id = ?`)
      .run(
        fields.status ?? c.status,
        fields.resolution !== undefined ? fields.resolution : c.resolution,
        (fields.forUser ?? c.forUser) ? 1 : 0,
        (fields.status ?? c.status) === "resolved" ? Date.now() : null,
        id,
      );
    return this.concern(id);
  }

  // ---------------------------------------------------------- goal map: links and boxes

  links(): { a: string; rel: LinkRel; b: string }[] {
    return this.db.prepare(`SELECT a, rel, b FROM task_links ORDER BY created_at`).all() as { a: string; rel: LinkRel; b: string }[];
  }

  link(a: string, rel: LinkRel, b: string, actor: string): void {
    if (a === b) throw new Error("A task cannot link to itself.");
    this.db.prepare(`INSERT OR IGNORE INTO task_links (a, rel, b, actor, created_at) VALUES (?, ?, ?, ?, ?)`).run(a, rel, b, actor, Date.now());
  }

  unlink(a: string, rel: LinkRel, b: string): number {
    return this.db.prepare(`DELETE FROM task_links WHERE a = ? AND rel = ? AND b = ?`).run(a, rel, b).changes;
  }

  renameInLinks(from: string, to: string): void {
    this.db.prepare(`UPDATE OR IGNORE task_links SET a = ? WHERE a = ?`).run(to, from);
    this.db.prepare(`UPDATE OR IGNORE task_links SET b = ? WHERE b = ?`).run(to, from);
  }

  mapNodes(): MapNode[] {
    return (
      this.db.prepare(`SELECT * FROM map_nodes ORDER BY id`).all() as {
        id: number;
        goal_id: number | null;
        kind: MapNode["kind"];
        label: string;
        status: MapNode["status"];
        updated_at: number;
      }[]
    ).map((r) => ({ id: r.id, goalId: r.goal_id, kind: r.kind, label: r.label, status: r.status, updatedAt: r.updated_at }));
  }

  mapNode(id: number): MapNode {
    const n = this.mapNodes().find((x) => x.id === id);
    if (!n) throw new Error(`No map box N-${id}. Run \`bb bbot map\`.`);
    return n;
  }

  removeMapNode(id: number): void {
    this.mapNode(id);
    this.db.prepare(`DELETE FROM map_nodes WHERE id = ?`).run(id);
    this.db.prepare(`DELETE FROM task_links WHERE a = ? OR b = ?`).run(`N-${id}`, `N-${id}`);
  }

  /**
   * One goal in the user's words, for the kickoff and review of a job under it. Reviews and jobs
   * receive only their own goal, keeping unrelated goal details separate across runs and
   * providers. A one-off job gets "".
   */
  goalBlock(goalId: number | null): string {
    if (goalId === null) return "";
    let o: Goal;
    try {
      o = this.goalById(goalId);
    } catch {
      return "";
    }
    return `## The user's goal for this job (recorded by @critic, in the user's words)\n- O-${o.id}${o.title ? ` ${o.title}` : ""}: ${o.text}${o.criteria ? `\n  Criteria: ${o.criteria}` : ""}`;
  }

  /** Every open goal, for @critic's desk only: it oversees the whole team against all of them. */
  goalsBlock(): string {
    const open = this.goals();
    if (!open.length) return "";
    return `## The user's open goals (recorded by @critic, in the user's words)\n${open
      .map((o) => `- O-${o.id}: ${o.text}${o.criteria ? `\n  Criteria: ${o.criteria}` : ""}`)
      .join("\n")}`;
  }

  // ---------------------------------------------------------- prompts
  //
  // Each role gets only what it needs, most important first:
  //   job:      brief (first prompt) · job protocol · member skill · memory · rules pointer
  //   desk:     desk protocol · member skill · memory · peers · "How work flows"
  //   reviewer: brief + verdict commands (first prompt) · reviewer skill
  //   lead:     lead protocol · members · "How work flows" · rules pointer
  //   chief:    chief skill · Members + "How work flows" · bb commands · rules pointer
  // Every instruction comes from Markdown in the configured skills directory: the member skills, the
  // agent-team skill, and agent-team/references/bb.md for bb protocols and messages.

  /**
   * One `### <name>` section of agent-team/references/bb.md with `{var}` filled in.
   * Every instruction the plugin gives lives there, not in this code.
   */
  tpl(name: string, vars: Record<string, string> = {}): string {
    const body = this.skills?.protocols;
    const where = this.skills?.protocolsPath ?? "skills/agent-team/references/bb.md";
    if (!body) return `[Could not load team instructions from ${where}. Ask @ops to check workspace setup.]`;
    const lines = body.split("\n");
    const start = lines.findIndex((l) => l.trim() === `### ${name}`);
    if (start < 0) return `[Instruction "${name}" is missing from ${where}.]`;
    const out: string[] = [];
    for (const l of lines.slice(start + 1)) {
      if (/^#{2,3} /.test(l)) break;
      out.push(l);
    }
    return out
      .join("\n")
      .replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? (vars[k] as string) : m))
      .trim();
  }

  /** One `## ` section of the agent-team skill, or "" when skills are absent. */
  section(name: string): string {
    const body = this.skills?.operatingModel;
    if (!body) return "";
    const m = body.match(new RegExp(`(^|\\n)## ${name}\\n([\\s\\S]*?)(?=\\n## |$)`));
    return m ? `## ${name} (from the agent-team skill)\n${(m[2] as string).trim()}` : "";
  }

  /** A role skill's text, or a visible pointer to the missing file. */
  private roleBlock(skill: { path: string; body: string } | null | undefined, name: string): string {
    if (skill) return `## Your role (from ${skill.path})\n${skill.body}`;
    return `[Your role skill ${name} is not installed in ${this.skills?.dir ?? "the skills folder"}. Ask @ops to run workspace setup.]`;
  }

  /** The Chief's role. */
  chiefRole(): string {
    return this.roleBlock(this.skills?.chief, "team-chief-of-staff");
  }

  /** The goal lead's role. */
  leadRole(): string {
    return this.roleBlock(this.skills?.lead, "team-goal-lead");
  }

  /** How the Chief and goal leads talk with the user. */
  userFacingGuide(): string {
    const s = this.skills;
    if (s?.userFacing) return `## The user-facing guide (from ${s.userFacingPath})\n${s.userFacing.replace(/^# .*\n+/, "")}`;
    return `[The user-facing guide agent-team/references/user-facing.md is not installed in ${s?.dir ?? "the skills folder"}. Ask @ops to run workspace setup.]`;
  }

  /** Where the rules live, plus the user's rules recorded in bb but not yet filed. */
  rulesPointer(forChief = false): string {
    const pending = this.rules();
    return [
      this.tpl(forChief ? "Rules: Chief" : "Rules"),
      pending.length ? `Rules from the user not yet filed in the skills or AGENTS.md (they bind you too):\n${pending.map((r) => `- B-${r.id}: ${r.text}`).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  memberBody(s: Specialist): string {
    if (s.source === "skill") return s.instructions.trim();
    return [`Mission: ${s.mission}`, s.instructions.trim() ? `\n${s.instructions.trim()}` : ""].join("\n");
  }

  /** Where lessons go: the member's own skill (desk), or the desk (job). Old memory lines still show until folded in. */
  memoryBlock(s: Specialist, role: "desk" | "job"): string {
    return [
      s.memory.trim() ? `## Lessons in the plugin's old memory\n${s.memory.trim()}\n${role === "desk" ? this.tpl("Old memory") : ""}` : "",
      role === "desk" ? this.tpl("Your skill", { path: s.skillPath ?? `team-${s.handle}` }) : this.tpl("Job: lessons", { handle: s.handle }),
    ]
      .filter(Boolean)
      .join("\n");
  }

  /** Members who can be given work (the reviewer is assigned by the board, not by people). */
  roster(except?: string): string {
    return this.list()
      .filter((p) => p.enabled && !UNASSIGNABLE.has(p.handle) && p.handle !== except)
      .map((p) => `- @${p.handle} (${p.name}): ${p.mission}`)
      .join("\n");
  }

  deskInstructions(s: Specialist): string {
    if (s.handle === CRITIC) return this.criticDeskInstructions(s);
    return [
      this.tpl("Desk", { handle: s.handle, name: s.name }),
      `#### Board notices\n${this.tpl("Board notices")}`,
      `#### Goals on the board\n${this.tpl("Goals on the board")}`,
      `#### Writing for the user\n${this.tpl("Writing for the user")}`,
      this.rulesPointer(),
      "",
      `## Your role (from ${s.skillPath ?? "the team definition"})`,
      this.memberBody(s),
      "",
      this.memoryBlock(s, "desk"),
      "",
      `## Teammates\n${this.roster(s.handle) || "(none)"}`,
      "",
      this.section("How work flows"),
    ]
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
  }

  /** @critic's desk: it oversees, never runs jobs; its review threads get reviewerInstructions. */
  criticDeskInstructions(s: Specialist): string {
    const open = this.concerns();
    return [
      this.tpl("Critic desk"),
      `#### Board notices\n${this.tpl("Board notices")}`,
      `#### Goals on the board\n${this.tpl("Goals on the board")}`,
      this.rulesPointer(),
      "",
      `## Your role (from ${s.skillPath ?? "the team definition"})`,
      this.memberBody(s),
      "",
      this.memoryBlock(s, "desk"),
      "",
      this.goalsBlock() || `## The user's open goals\n${this.tpl("No goals yet")}`,
      open.length ? `## Your open concerns\n${open.map((c) => `- C-${c.id} about ${c.about}${c.serious ? " (serious)" : ""}: ${clip(c.text, 300)}`).join("\n")}` : "",
      "",
      `## Members\n${this.roster() || "(none)"}`,
      "",
      this.section("How work flows"),
    ]
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
  }

  chiefInstructions(): string {
    const chief = this.skills?.chief;
    return [
      this.tpl("Chief: front"),
      "",
      this.chiefRole(),
      "",
      this.userFacingGuide(),
      "",
      this.section("Members") || `## Team\n${this.roster()}`,
      "",
      this.section("How work flows"),
      "",
      this.tpl("Chief"),
      `#### Board notices\n${this.tpl("Board notices")}`,
      `#### Goals on the board\n${this.tpl("Goals on the board")}`,
      `#### Writing for the user\n${this.tpl("Writing for the user")}`,
      chief ? this.tpl("Your skill", { path: chief.path }) : "",
      this.rulesPointer(true),
    ]
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
  }
}
