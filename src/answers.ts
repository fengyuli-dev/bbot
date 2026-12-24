// Retired answer review. Keep the applied migrations in their original order.
export const ANSWER_MIGRATIONS = [
  `INSERT INTO strings(key, value) VALUES ('answerGateSince', CAST(unixepoch('subsec') * 1000 AS INTEGER))`,
  `CREATE TABLE answer_checks (
    id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, prompt_id TEXT, user_id TEXT,
    draft TEXT, reviewer TEXT UNIQUE, status TEXT NOT NULL, quote TEXT,
    created_at INTEGER NOT NULL, decided_at INTEGER, delivery_prompt TEXT, turn_id TEXT,
    released_row TEXT, message_seq INTEGER
  )`,
  `CREATE TABLE internal_replies (thread_id TEXT NOT NULL, row_id TEXT NOT NULL, PRIMARY KEY(thread_id, row_id))`,
  `CREATE INDEX answer_by_thread ON answer_checks(thread_id, id)`,
];
