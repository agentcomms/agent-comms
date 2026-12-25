import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seats (
  name TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('coordinator', 'dev', 'pr')),
  instructions TEXT NOT NULL DEFAULT '',
  duty TEXT NOT NULL DEFAULT 'on' CHECK (duty IN ('on', 'off')),
  code_hash TEXT,
  token_hash TEXT UNIQUE,
  thread_id TEXT,
  cwd TEXT,
  last_seen INTEGER,
  last_wake INTEGER,
  next_check INTEGER NOT NULL DEFAULT 0,
  silent_wakes INTEGER NOT NULL DEFAULT 0,
  work_wakes INTEGER NOT NULL DEFAULT 0,
  alert TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS channels (name TEXT PRIMARY KEY, topic TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  place TEXT NOT NULL,
  sender TEXT NOT NULL,
  text TEXT NOT NULL,
  reply_to INTEGER REFERENCES messages (id),
  urgent INTEGER NOT NULL DEFAULT 0,
  client_key TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (sender, client_key)
) STRICT;
CREATE INDEX IF NOT EXISTS messages_place ON messages (place, id);
-- One row per person told about a message. An item is handed over first and
-- counted as read only when the same login comes back, so a crash loses nothing.
CREATE TABLE IF NOT EXISTS inbox (
  message_id INTEGER NOT NULL REFERENCES messages (id),
  recipient TEXT NOT NULL,
  delivered_at INTEGER,
  read_at INTEGER,
  PRIMARY KEY (message_id, recipient)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS inbox_unread ON inbox (recipient) WHERE read_at IS NULL;
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  paths TEXT NOT NULL DEFAULT '[]',
  depends_on TEXT NOT NULL DEFAULT '[]',
  allow_overlap INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK
    (status IN ('open', 'claimed', 'blocked', 'submitted', 'approved', 'done', 'cancelled')),
  assignee TEXT REFERENCES seats (name),
  owner TEXT REFERENCES seats (name),
  claimed_at INTEGER,
  saved_at INTEGER,
  quiet_alert INTEGER NOT NULL DEFAULT 0,
  commit_id TEXT,
  evidence TEXT,
  link TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks (id),
  seat TEXT NOT NULL,
  done TEXT NOT NULL,
  next TEXT NOT NULL,
  blocker TEXT,
  commit_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS checkpoints_task ON checkpoints (task_id, id);
-- Append-only record of what really happened. Agents' own summaries can be wrong.
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
INSERT OR IGNORE INTO channels VALUES
  ('general', 'Open chat for the whole team'),
  ('help', 'Ask for help, or offer it');
`;

export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (version > 1) throw new Error(`This database was written by a newer agent-comms (schema ${version}).`);
  db.exec(SCHEMA);
  db.exec("PRAGMA user_version = 1");
  return db;
}
