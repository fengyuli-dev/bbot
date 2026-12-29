// A proposal has no board effect until review. Store it apart from approvals so
// even a direct grant, a status digest or a restart cannot skip review.
export const PAUSE_MIGRATIONS = [
  `CREATE TABLE pause_reviews (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, thread_id TEXT, requester TEXT NOT NULL,
    task_id TEXT, action TEXT NOT NULL, reason TEXT NOT NULL, watch_id TEXT, recipient TEXT,
    created_at INTEGER NOT NULL, notified_at INTEGER, verdict TEXT, decided_at INTEGER,
    reviewer TEXT, explanation TEXT, approval_id INTEGER, wake TEXT, shown_at INTEGER
  )`,
  `CREATE INDEX pause_open ON pause_reviews(created_at) WHERE verdict IS NULL OR wake IS NOT NULL`,
];

export const PAUSE_ANSWERED_MIGRATIONS = [
  `ALTER TABLE pause_reviews ADD COLUMN answered_at INTEGER`,
];

/** Appended after PAUSE_ANSWERED_MIGRATIONS. Append-only. */
export const PAUSE_REMINDER_MIGRATIONS = [
  `ALTER TABLE pause_reviews ADD COLUMN user_post_at INTEGER`,
  `ALTER TABLE pause_reviews ADD COLUMN reminded_at INTEGER`,
];

// A stopped task can reopen. Keep its earlier grants as history, without
// reviving them or changing the user's recorded decision.
export const AUTHORITY_MIGRATIONS = [
  `CREATE TABLE pause_briefs (
    id INTEGER PRIMARY KEY, pause_id INTEGER NOT NULL, requested_at INTEGER NOT NULL,
    user_row_id TEXT, turn_id TEXT, settled_at INTEGER
  );
  CREATE UNIQUE INDEX pause_presenting ON pause_briefs(pause_id) WHERE settled_at IS NULL`,
  `CREATE TABLE approval_ends (
    approval_id INTEGER PRIMARY KEY, ended_at INTEGER NOT NULL, replaced_by INTEGER
  )`,
  `CREATE TABLE approval_authority_records (
    approval_id INTEGER PRIMARY KEY, recorded_at INTEGER NOT NULL
  )`,
];

export const REVIEW_MS = 15 * 60_000;
/** After the user writes in a conversation with an open question and no answer is recorded this long, remind the asker. */
export const ANSWER_REMINDER_MS = 10 * 60_000;

export type Pause = {
  id: number;
  kind: "approval" | "block" | "question" | "decision";
  thread_id: string | null;
  requester: string;
  task_id: string | null;
  action: string;
  reason: string;
  watch_id: string | null;
  recipient: string | null;
  created_at: number;
  notified_at: number | null;
  decided_at: number | null;
  verdict: "allow" | "return" | "timeout" | "cancelled" | null;
  explanation: string | null;
  approval_id: number | null;
  wake: string | null;
  shown_at: number | null;
  answered_at?: number | null;
  user_post_at?: number | null;
  reminded_at?: number | null;
};

// Transition for old prompts. Keep obsolete flags out of the command contract
// and help. Preserve literal arguments after "--" and the next real option.
export function withoutLegacyFlags(argv: string[]): string[] {
  const approval = argv[0] === "approval" && argv[1] === "request";
  if (!approval && argv[0] !== "block") return argv;
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") return args.concat(argv.slice(i));
    if (approval && arg === "--rule") {
      if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) i++;
    } else if (!(approval ? arg.startsWith("--rule=") : arg === "--force")) args.push(arg);
  }
  return args;
}
