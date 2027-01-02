//! The database: src/db.ts. Both programs open the same file, so the upgrades must stay the same, letter by letter.
//! `upgrades_are_those_of_the_typescript` compares them.

use crate::error::{Error, Res};
use rusqlite::Connection;

/// One entry per schema version. Never change an old one: add the next.
pub const UPGRADES: &[&str] = &[
    r#"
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
"#,
    r#"
ALTER TABLE seats ADD COLUMN machine TEXT;
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('goal', 'task'));
ALTER TABLE tasks ADD COLUMN goal_id INTEGER REFERENCES tasks (id);
ALTER TABLE tasks ADD COLUMN checks TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN branch TEXT;
ALTER TABLE tasks ADD COLUMN reviewer TEXT;
-- Where the finished code goes. A task without its own takes that of its goal.
ALTER TABLE tasks ADD COLUMN target_repo TEXT;
ALTER TABLE tasks ADD COLUMN target_branch TEXT;
CREATE TABLE steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks (id),
  title TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  done_by TEXT,
  done_at INTEGER
) STRICT;
CREATE INDEX steps_task ON steps (task_id, id);
CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL COLLATE NOCASE,
  version INTEGER NOT NULL,
  deleted_at INTEGER
) STRICT;
CREATE UNIQUE INDEX files_path ON files (path) WHERE deleted_at IS NULL;
-- Every saved version stays, so a bad edit can be undone.
CREATE TABLE file_versions (
  file_id INTEGER NOT NULL REFERENCES files (id),
  version INTEGER NOT NULL,
  content BLOB NOT NULL,
  saved_by TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, version)
) STRICT;
-- The path is a file or a folder, so a set of files can be given to many tasks.
CREATE TABLE attachments (
  task_id INTEGER NOT NULL REFERENCES tasks (id),
  path TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (task_id, path)
) STRICT, WITHOUT ROWID;
INSERT INTO files (id, path, version) VALUES (1, 'everyone/AGENTS.md', 1), (2, 'everyone/packages.md', 1);
INSERT INTO file_versions VALUES
  (1, 1, CAST('# Rules for everyone

' AS BLOB), 'board', unixepoch() * 1000),
  (2, 1, CAST('# Packages every machine needs

One per line: name, version, and how to install it.
' AS BLOB), 'board', unixepoch() * 1000);
"#,
    r#"
-- The kind decides what a role may do. No text means the built-in one.
CREATE TABLE roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('coordinator', 'dev', 'pr')),
  builtin INTEGER NOT NULL DEFAULT 0,
  text TEXT
) STRICT;
INSERT INTO roles (id, name, kind, builtin, text) VALUES
  (1, 'Coordinator', 'coordinator', 1, (SELECT nullif(value, '') FROM settings WHERE key = 'role:coordinator')),
  (2, 'Dev', 'dev', 1, (SELECT nullif(value, '') FROM settings WHERE key = 'role:dev')),
  (3, 'PR author', 'pr', 1, (SELECT nullif(value, '') FROM settings WHERE key = 'role:pr'));
DELETE FROM settings WHERE key LIKE 'role:%';
ALTER TABLE seats ADD COLUMN role_id INTEGER REFERENCES roles (id);
ALTER TABLE seats ADD COLUMN reports_to TEXT REFERENCES seats (name);
UPDATE seats SET role_id = (SELECT id FROM roles WHERE builtin = 1 AND kind = seats.role);
"#,
    r#"
-- Where pull requests go when that is not the repository the agents push to, as with a fork.
ALTER TABLE tasks ADD COLUMN upstream_repo TEXT;
ALTER TABLE tasks ADD COLUMN upstream_branch TEXT;
"#,
    r#"
-- state changes only when the connection to the VM comes or goes, and since says when.
CREATE TABLE vms (
  name TEXT PRIMARY KEY,
  address TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'offline' CHECK (state IN ('offline', 'ready')),
  note TEXT NOT NULL DEFAULT '',
  since INTEGER NOT NULL
) STRICT;
ALTER TABLE seats ADD COLUMN vm TEXT REFERENCES vms (name);
CREATE UNIQUE INDEX seats_vm ON seats (vm) WHERE vm IS NOT NULL;
-- The secret is encrypted before it gets here, and never leaves in an answer.
CREATE TABLE keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'mistral')),
  sealed TEXT NOT NULL,
  changed_at INTEGER NOT NULL
) STRICT;
-- Who gets which key. A member's own choice goes before that of its role, and that before everyone's.
-- No key_id means: none, whatever the role or everyone has.
CREATE TABLE key_uses (
  scope TEXT NOT NULL CHECK (scope IN ('everyone', 'role', 'seat')),
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  key_id INTEGER REFERENCES keys (id),
  PRIMARY KEY (scope, target, kind)
) STRICT, WITHOUT ROWID;
"#,
    r#"
-- The conversation of an agent that the board runs itself, and the model the leader chose for it.
ALTER TABLE seats ADD COLUMN session_id TEXT;
ALTER TABLE seats ADD COLUMN choices TEXT NOT NULL DEFAULT '{}';
-- What such an agent says and does, for the leader only. rev grows with every change to a row.
CREATE TABLE output (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seat TEXT NOT NULL REFERENCES seats (name),
  rev INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  key TEXT,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  UNIQUE (seat, key)
) STRICT;
CREATE INDEX output_rev ON output (seat, rev);
"#,
    r#"
-- Why the board cannot get a VM to run. Empty while there is nothing wrong, also when the VM is only off.
ALTER TABLE vms ADD COLUMN problem TEXT;
UPDATE seats SET alert = NULL WHERE alert = 'its VM does not answer';
"#,
    r#"
-- What each VM is made of. Memory and disk are in GB. Until now every VM was the same.
ALTER TABLE vms ADD COLUMN processors INTEGER NOT NULL DEFAULT 4;
ALTER TABLE vms ADD COLUMN memory INTEGER NOT NULL DEFAULT 6;
ALTER TABLE vms ADD COLUMN disk INTEGER NOT NULL DEFAULT 60;
ALTER TABLE vms ADD COLUMN programs TEXT NOT NULL DEFAULT '[]';
-- How the installation of its programs goes, or what went wrong.
ALTER TABLE vms ADD COLUMN programs_note TEXT NOT NULL DEFAULT '';
-- News for everyone gets a place of its own. The board wrote it in the general channel before, in the name of the leader.
INSERT OR IGNORE INTO channels VALUES ('announcements', 'News for the whole team');
-- Who may write and read, as a list of names, "coordinators" or "everyone". The leader always may.
ALTER TABLE channels ADD COLUMN writers TEXT NOT NULL DEFAULT '["everyone"]';
ALTER TABLE channels ADD COLUMN readers TEXT NOT NULL DEFAULT '["everyone"]';
UPDATE channels SET writers = '["coordinators"]' WHERE name = 'announcements';
UPDATE messages SET place = '#announcements', sender = 'board'
  WHERE place = '#general' AND (text LIKE 'The rules for everyone changed. Run: %' OR text LIKE 'The list of packages changed. Run: %');
"#,
    r#"
-- A project holds what its goals and tasks have in common: the repository, the background, and a folder of files.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  folder TEXT NOT NULL UNIQUE,
  about TEXT NOT NULL DEFAULT '',
  target_repo TEXT,
  target_branch TEXT,
  upstream_repo TEXT,
  upstream_branch TEXT,
  closed_at INTEGER
) STRICT;
-- A task of a goal is in the project of that goal.
ALTER TABLE tasks ADD COLUMN project_id INTEGER REFERENCES projects (id);
-- What the leader calls a VM. Windows and the VM itself keep its first name.
ALTER TABLE vms ADD COLUMN label TEXT NOT NULL DEFAULT '';
-- Whether it gives back memory that it does not need. The VMs until now hold all of it.
ALTER TABLE vms ADD COLUMN dynamic INTEGER NOT NULL DEFAULT 0;
"#,
    r#"
-- Every version of what agents need to know about a project. The last one is also in projects.about.
CREATE TABLE project_texts (
  project_id INTEGER NOT NULL REFERENCES projects (id),
  version INTEGER NOT NULL,
  text TEXT NOT NULL,
  saved_by TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, version)
) STRICT;
INSERT INTO project_texts SELECT id, 1, about, 'leader', unixepoch() * 1000 FROM projects WHERE about <> '';
"#,
    r#"
-- Who says that a task cannot go on, and why. The agent, the coordinator or the leader can, also before anyone works on it.
ALTER TABLE tasks ADD COLUMN blocked_by TEXT;
ALTER TABLE tasks ADD COLUMN blocked_why TEXT NOT NULL DEFAULT '';
UPDATE tasks SET blocked_by = owner, blocked_why = coalesce((SELECT blocker FROM checkpoints WHERE task_id = tasks.id ORDER BY id DESC LIMIT 1), '') WHERE status = 'blocked';
"#,
    r#"
-- The pictures of agents and of the leader. Who has none gets a face drawn from the name.
CREATE TABLE pictures (name TEXT PRIMARY KEY, picture TEXT NOT NULL) STRICT;
"#,
    r#"
-- Why a task ended without the usual way: already_done (its status is done), not_possible or not_needed (cancelled).
ALTER TABLE tasks ADD COLUMN closed_as TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN closed_by TEXT;
ALTER TABLE tasks ADD COLUMN closed_why TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- Whether the leader has opened the conversation since, also for what agents say to each other. What was there before counts as seen.
ALTER TABLE messages ADD COLUMN seen INTEGER NOT NULL DEFAULT 0;
UPDATE messages SET seen = 1;
CREATE INDEX messages_unseen ON messages (place) WHERE seen = 0;
"#,
    r#"
-- Why a task is blocked: decision, problem or stopped. Empty for blocks from before this.
ALTER TABLE tasks ADD COLUMN blocked_as TEXT NOT NULL DEFAULT '';
UPDATE tasks SET blocked_as = 'stopped' WHERE blocked_by = 'leader';
-- What must be there before a task can start, and is not a task on the board. A block is something else.
CREATE TABLE needs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks (id),
  title TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  met_by TEXT,
  met_at INTEGER,
  met_how TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX needs_task ON needs (task_id, id);
"#,
    r#"
-- What a task is about in plain words, for the leader. The body holds the details for the agents.
ALTER TABLE tasks ADD COLUMN summary TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- A pull request or issue that the board watches: what it must become, and how it stood last. Empty when there is none.
ALTER TABLE needs ADD COLUMN link TEXT NOT NULL DEFAULT '';
ALTER TABLE needs ADD COLUMN until TEXT NOT NULL DEFAULT '';
ALTER TABLE needs ADD COLUMN standing TEXT NOT NULL DEFAULT '';
-- How the pull request of the task itself stood last.
ALTER TABLE tasks ADD COLUMN link_standing TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- How much work a goal deserves: quick, normal or thorough. Empty for tasks, and for goals from before this.
ALTER TABLE tasks ADD COLUMN scale TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- One member checks the work and merges it. Its kind stays 'pr'. A role that the leader made with this name keeps it.
UPDATE roles SET name = 'Reviewer' WHERE builtin = 1 AND kind = 'pr' AND NOT EXISTS (SELECT 1 FROM roles WHERE name = 'Reviewer');
"#,
    r#"
-- What the coordinator asks the leader before it plans a goal, with what it would choose itself and the answers. Empty when nobody asks.
ALTER TABLE tasks ADD COLUMN questions TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- News that asks nothing of the one it goes to. It wakes nobody, and is handed over at the next wake-up.
ALTER TABLE inbox ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
"#,
    r#"
-- The model and thinking level of members with this role that have no choice of their own.
ALTER TABLE roles ADD COLUMN choices TEXT NOT NULL DEFAULT '{}';
"#,
    r#"
-- What every agent sets up in its own VM, in the leader's words. A change of the words makes a new version, and that is done again.
CREATE TABLE setups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  rule TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE vm_setups (
  setup_id INTEGER NOT NULL REFERENCES setups (id) ON DELETE CASCADE,
  vm TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('asked', 'done', 'failed')),
  note TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  PRIMARY KEY (setup_id, vm)
) STRICT, WITHOUT ROWID;
"#,
    r#"
-- What the board runs in every VM. Without one, an agent writes it once from the words of the leader: who, since when, how often it tried, and what is wrong with it.
ALTER TABLE setups ADD COLUMN script TEXT NOT NULL DEFAULT '';
ALTER TABLE setups ADD COLUMN author TEXT NOT NULL DEFAULT '';
ALTER TABLE setups ADD COLUMN asked_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE setups ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE setups ADD COLUMN problem TEXT NOT NULL DEFAULT '';
-- Earlier each agent did it by itself, so the VMs differ.
DELETE FROM vm_setups;
"#,
    r#"
-- The MCP servers that every agent gets. sealed holds their keys and settings, names says which ones there are.
DROP TABLE vm_setups;
DROP TABLE setups;
CREATE TABLE mcp_servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  run TEXT NOT NULL,
  install TEXT NOT NULL,
  rule TEXT NOT NULL,
  names TEXT NOT NULL,
  sealed TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE TABLE vm_mcp (
  server_id INTEGER NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  vm TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('busy', 'ready', 'failed')),
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (server_id, vm)
) STRICT, WITHOUT ROWID;
"#,
    r#"
-- What each agent sets up once in its own VM, in the leader's words. install names a release now, and no commands.
UPDATE mcp_servers SET install = '';
CREATE TABLE setups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  rule TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE vm_setups (
  setup_id INTEGER NOT NULL REFERENCES setups (id) ON DELETE CASCADE,
  vm TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('asked', 'done', 'failed')),
  note TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  PRIMARY KEY (setup_id, vm)
) STRICT, WITHOUT ROWID;
"#,
    r#"
-- One conversation for each project, because Vibe keeps a conversation in the folder where it began. JSON: folder in ~/src, or "" for ~/src itself, to session.
ALTER TABLE seats ADD COLUMN sessions TEXT NOT NULL DEFAULT '{}';
UPDATE seats SET sessions = json_object('', session_id) WHERE session_id IS NOT NULL;
"#,
    r#"
-- What is merged in this project goes online at once, so the leader decides about it. And whether the leader said so for a task.
ALTER TABLE projects ADD COLUMN live INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN go_live INTEGER NOT NULL DEFAULT 0;
"#,
    r#"
-- How the leader can try it before it goes online, and what to do after the yes. Both in the leader's words.
ALTER TABLE projects ADD COLUMN preview TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN publish TEXT NOT NULL DEFAULT '';
-- Where to try this task, what is new in it, and whether keys or passwords were found in it.
ALTER TABLE tasks ADD COLUMN preview TEXT;
ALTER TABLE tasks ADD COLUMN changes TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN leaks TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN not_secret TEXT;
"#,
    r#"
-- The agent program that a member runs on, and that new members with a role get. The names stand in program.ts.
ALTER TABLE seats ADD COLUMN program TEXT NOT NULL DEFAULT 'vibe';
ALTER TABLE roles ADD COLUMN program TEXT NOT NULL DEFAULT 'vibe';
"#,
    r#"
-- The kinds of work that the leader keeps a member for, as a JSON list. Empty: everything. And the kind that a task is, with the reason in one line.
ALTER TABLE seats ADD COLUMN use_for TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN work TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN work_why TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- How the agents get the repository when the usual clone is wrong for it, and why. In the leader's words. Empty: the usual clone.
ALTER TABLE projects ADD COLUMN checkout TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- Who may give members another role in this project: leader, coordinator or board. Empty: as for the whole board.
ALTER TABLE projects ADD COLUMN role_rule TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- A phone or another computer of the leader, with a login of its own. The board keeps only the hash of it.
CREATE TABLE devices (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, added_at INTEGER NOT NULL, seen_at INTEGER NOT NULL) STRICT;
"#,
    r#"
-- What was heard on GitHub, once each, and up to when it was read. And what waits for the leader: what others wrote there, and what an agent (seat) wants to answer.
CREATE TABLE heard (link TEXT PRIMARY KEY) STRICT;
CREATE TABLE heard_until (place TEXT PRIMARY KEY, until TEXT NOT NULL) STRICT;
CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER REFERENCES projects (id), kind TEXT NOT NULL, maintainer INTEGER NOT NULL DEFAULT 0, seat TEXT, link TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, author TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new', created_at INTEGER NOT NULL) STRICT;
"#,
    r#"
-- The repositories that the leader chose. Agents push there without asking, and nowhere else.
CREATE TABLE repos (repo TEXT PRIMARY KEY) STRICT;
INSERT OR IGNORE INTO repos SELECT target_repo FROM projects WHERE target_repo IS NOT NULL;
INSERT OR IGNORE INTO repos SELECT target_repo FROM tasks WHERE target_repo IS NOT NULL;
"#,
    r#"
-- The kinds of work that a member can do, with what it is told about each. The first three are its place in the team, the sixth is something that it may do. Their numbers stay.
CREATE TABLE work_kinds (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, builtin INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '') STRICT;
INSERT INTO work_kinds (id, name, builtin, text) VALUES
  (1, 'Coder', 1, ''),
  (2, 'Reviewer', 1, ''),
  (3, 'Coordinator', 1, ''),
  (4, 'Hard tasks', 1, 'Find out first what makes the task hard, and decide how you will do it before you change anything. Test that part the most.'),
  (5, '3D tasks', 1, 'Judge by pictures, not by numbers. Look at a model from all sides, from close by and from where a person stands, in the place where it is used, and look at the frames a second.'),
  (6, 'Upstream pull requests', 1, 'You may open pull requests in the repository of somebody else, from the fork of the team. Read first what they ask of contributors, keep to one change, and write as a guest.');
-- What is ticked, as a JSON list of those numbers: the choice of the member goes first, then that of its model, then that of its role. NULL: not chosen here.
ALTER TABLE seats ADD COLUMN works TEXT;
ALTER TABLE roles ADD COLUMN works TEXT;
CREATE TABLE model_works (program TEXT NOT NULL, model TEXT NOT NULL, works TEXT NOT NULL, PRIMARY KEY (program, model)) STRICT;
-- The role that it was given, while the board has it in another one for a time. And the model that it ran on last.
ALTER TABLE seats ADD COLUMN home_role INTEGER REFERENCES roles (id);
ALTER TABLE seats ADD COLUMN runs_model TEXT NOT NULL DEFAULT '';
-- What members were kept for before turns into ticks. Ordinary coding needs no mark any more.
INSERT OR IGNORE INTO work_kinds (name) SELECT trim(value) FROM seats, json_each(seats.use_for) WHERE lower(trim(value)) NOT IN ('reviews', 'hard', 'hard tasks', '3d', '3d tasks', 'development', 'developer', 'coding', 'code');
UPDATE tasks SET work = '', work_why = '' WHERE lower(work) IN ('development', 'developer', 'coding', 'code', 'coder') OR lower(work) NOT IN (SELECT lower(value) FROM seats, json_each(seats.use_for));
UPDATE tasks SET work = CASE lower(work) WHEN 'hard tasks' THEN 'Hard tasks' ELSE '3D tasks' END WHERE lower(work) IN ('hard tasks', '3d', '3d tasks');
UPDATE seats SET works = (SELECT json_group_array(id) FROM (SELECT DISTINCT w.id FROM json_each(seats.use_for) u JOIN work_kinds w ON w.name = CASE lower(trim(u.value))
  WHEN 'reviews' THEN 'Reviewer' WHEN 'hard' THEN 'Hard tasks' WHEN '3d' THEN '3D tasks' WHEN 'development' THEN 'Coder' WHEN 'developer' THEN 'Coder' WHEN 'coding' THEN 'Coder' WHEN 'code' THEN 'Coder' ELSE trim(u.value) END ORDER BY w.id))
  WHERE use_for <> '[]' AND role <> 'coordinator';
-- Reviewers opened the pull requests in repositories of others.
UPDATE seats SET works = '[2,6]' WHERE works = '[2]';
-- Hard tasks waited for whoever was kept for them, so the others do not get them now.
UPDATE roles SET works = CASE WHEN builtin = 1 THEN '[1,2,5,6]' WHEN kind = 'dev' THEN '[1,5]' ELSE '[2,6]' END WHERE kind <> 'coordinator' AND EXISTS (SELECT 1 FROM seats, json_each(seats.use_for) WHERE value = 'hard tasks');
ALTER TABLE seats DROP COLUMN use_for;
"#,
    r#"
-- Saved setups of the team: what every agent, role and model had, as JSON. And the program and choices that an agent changes to when its turn is over.
CREATE TABLE lineups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, team TEXT NOT NULL, saved_at INTEGER NOT NULL) STRICT;
ALTER TABLE seats ADD COLUMN next TEXT;
"#,
    r#"
-- What an agent or a model does differently from its role is now an exception for one kind of work: {"5": "first", "4": "no"}. A role has a list, as before.
-- The ticks that the last upgrade gave to agents go away. Where all agents of a role did only its own kind of work, the role says that now.
UPDATE roles SET works = NULL WHERE kind <> 'coordinator';
UPDATE roles SET works = CASE kind WHEN 'dev' THEN '[1,4,5]' ELSE '[2,6]' END WHERE builtin = 1 AND kind <> 'coordinator'
  AND EXISTS (SELECT 1 FROM seats s WHERE coalesce(s.home_role, s.role_id) = roles.id)
  AND NOT EXISTS (SELECT 1 FROM seats s WHERE coalesce(s.home_role, s.role_id) = roles.id AND (s.works IS NULL OR EXISTS (SELECT 1 FROM json_each(s.works) WHERE value = CASE roles.kind WHEN 'dev' THEN 2 ELSE 1 END)));
UPDATE seats SET works = NULL;
DELETE FROM model_works;
DELETE FROM lineups;
-- What they are called: a kind of work, not a person. And the role that does it.
UPDATE work_kinds SET name = 'Coding' WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM work_kinds WHERE name = 'Coding');
UPDATE work_kinds SET name = 'Reviews' WHERE id = 2 AND NOT EXISTS (SELECT 1 FROM work_kinds WHERE name = 'Reviews');
UPDATE work_kinds SET name = 'Planning' WHERE id = 3 AND NOT EXISTS (SELECT 1 FROM work_kinds WHERE name = 'Planning');
UPDATE roles SET name = 'Coder' WHERE builtin = 1 AND kind = 'dev' AND NOT EXISTS (SELECT 1 FROM roles WHERE lower(name) = 'coder');
"#,
    r#"
-- Who may change the code of a task in this project. Empty: as the whole board.
ALTER TABLE projects ADD COLUMN code_rule TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- The version of a project stands for a milestone. The task that shows it in the app, why there is none, and when the coordinator was asked for it.
ALTER TABLE projects ADD COLUMN version_task INTEGER REFERENCES tasks(id);
ALTER TABLE projects ADD COLUMN version_none TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN version_asked INTEGER;
-- What each version holds, one thing in a line, and the task that finishes it.
CREATE TABLE milestones (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version TEXT NOT NULL,
  holds TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  reached_at INTEGER,
  UNIQUE (project_id, version)
);
"#,
    r#"
-- Whether a task waits for all others of its goal, also for those that are made later.
ALTER TABLE tasks ADD COLUMN after_all INTEGER NOT NULL DEFAULT 0;
"#,
    r#"
-- How work in this project is tested. Empty: as the board says by default. Other tests that the leader described, as JSON.
ALTER TABLE projects ADD COLUMN testing TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN other_tests TEXT NOT NULL DEFAULT '[]';
-- The task that makes GitHub run the tests, why there is none, and when the coordinator was asked for it.
ALTER TABLE projects ADD COLUMN tests_task INTEGER REFERENCES tasks(id);
ALTER TABLE projects ADD COLUMN tests_none TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN tests_asked INTEGER;
"#,
    r#"
-- How approved work in this project is merged. Empty: as the whole board.
ALTER TABLE projects ADD COLUMN merge_rule TEXT NOT NULL DEFAULT '';
"#,
    r#"
-- Which GitHub key counts in a repository, or in all of an owner. It goes before the choice for a member.
CREATE TABLE key_places (
  place TEXT PRIMARY KEY COLLATE NOCASE,
  key_id INTEGER NOT NULL REFERENCES keys (id)
) STRICT, WITHOUT ROWID;
"#,
    r#"
-- Whether only the leader changes the role of this member, also not for a while.
ALTER TABLE seats ADD COLUMN role_fixed INTEGER NOT NULL DEFAULT 0;
"#,
    r#"
-- Whether somebody tries everything together when the work runs out. Empty: as in every project.
ALTER TABLE projects ADD COLUMN check_rule TEXT NOT NULL DEFAULT '';
-- The last task for that, and up to when it covers what was merged. What was there before this upgrade counts as covered.
ALTER TABLE projects ADD COLUMN check_task INTEGER REFERENCES tasks(id);
ALTER TABLE projects ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
UPDATE projects SET checked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
"#,
    r#"
-- The VM of others that a member moves into when its turn is over, as JSON.
ALTER TABLE seats ADD COLUMN moves TEXT;
"#,
    r#"
-- How thorough the team works here, as JSON: what differs from every project.
ALTER TABLE projects ADD COLUMN care TEXT NOT NULL DEFAULT '{}';
"#,
    r#"
-- A part of the agents that works on its own projects. Without a team, an agent and a project belong to the usual one.
CREATE TABLE teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE
) STRICT;
ALTER TABLE seats ADD COLUMN team_id INTEGER REFERENCES teams (id);
ALTER TABLE projects ADD COLUMN team_id INTEGER REFERENCES teams (id);
"#,
    r#"
-- The task in which somebody tried all of a version as the leader would.
ALTER TABLE milestones ADD COLUMN release_id INTEGER REFERENCES tasks(id);
"#,
    r#"
-- The model and effort of a role for each program but its usual one, as {program: {model, thinking}}.
ALTER TABLE roles ADD COLUMN others TEXT NOT NULL DEFAULT '{}';
"#,
    r#"
-- One place for what gets in the way of work again and again.
INSERT OR IGNORE INTO channels (name, topic) VALUES ('trouble', 'What gets in the way again and again. Coordinators find out why');
"#,
];

/// They change no table, so an older version can open the database too. The page asks for all of this again after each change.
const INDEXES: &str = "
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, seq);
CREATE INDEX IF NOT EXISTS output_kind ON output (seat, kind, at);
CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender, created_at);
CREATE INDEX IF NOT EXISTS file_versions_list ON file_versions (file_id, version, saved_by, saved_at, length(content));
";

pub fn open_database(file: &str) -> Res<Connection> {
    let db = Connection::open(file)?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;")?;
    db.set_prepared_statement_cache_capacity(400);
    let version: usize = db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? as usize;
    if version > UPGRADES.len() {
        return Err(Error::Other(format!("This database was written by a newer agent-comms (schema {version}).")));
    }
    for (next, upgrade) in UPGRADES.iter().enumerate().skip(version) {
        db.execute_batch("BEGIN IMMEDIATE")?;
        let done = db.execute_batch(upgrade).and_then(|()| db.execute_batch(&format!("PRAGMA user_version = {}; COMMIT", next + 1)));
        if let Err(error) = done {
            db.execute_batch("ROLLBACK")?;
            return Err(error.into());
        }
    }
    db.execute_batch(INDEXES)?;
    Ok(db)
}
