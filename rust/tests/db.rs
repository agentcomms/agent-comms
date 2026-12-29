//! The Rust and the TypeScript program open the same file.

use agent_comms::db::{UPGRADES, open_database};
use std::path::{Path, PathBuf};
use std::process::Command;

fn folder(name: &str) -> PathBuf {
    let folder = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    folder
}
fn node(script: &str, file: &Path) -> String {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src").canonicalize().unwrap();
    let root = source.to_string_lossy().trim_start_matches(r"\\?\").replace('\\', "/");
    let out = Command::new("node")
        .args(["--input-type=module", "-e", &script.replace("SRC", &format!("file:///{}", root.trim_start_matches('/')))])
        .env("DB", file)
        .output()
        .expect("node runs the TypeScript");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

#[test]
fn upgrades_are_those_of_the_typescript() {
    let source = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/db.ts")).unwrap().replace("\r\n", "\n");
    let list = source.split("UPGRADES = [").nth(1).unwrap().split("\n];").next().unwrap();
    let theirs: Vec<&str> = list.split('`').skip(1).step_by(2).collect();
    assert_eq!(theirs.len(), UPGRADES.len(), "a new schema version is not ported yet");
    for (n, (a, b)) in theirs.iter().zip(UPGRADES).enumerate() {
        assert_eq!(a, b, "upgrade {}", n + 1);
    }
}

#[test]
fn a_database_of_the_typescript_opens_here_and_the_reverse() {
    let folder = folder("both");
    let theirs = folder.join("theirs.sqlite");
    node(
        "import { openDatabase } from 'SRC/db.ts'; import { Board, LEADER } from 'SRC/board.ts';
         const db = openDatabase(process.env.DB); const board = new Board(db);
         board.openSeat(LEADER, { name: 'lead', role: 'coordinator' }); board.createTask(LEADER, { title: 'Wheels', body: 'Round' }); db.close();",
        &theirs,
    );
    let db = open_database(theirs.to_str().unwrap()).unwrap();
    let title: String = db.query_row("SELECT title FROM tasks WHERE id = 1", [], |r| r.get(0)).unwrap();
    assert_eq!(title, "Wheels");
    drop(db);
    let ours = folder.join("ours.sqlite");
    let db = open_database(ours.to_str().unwrap()).unwrap();
    db.execute("INSERT INTO tasks (title, body, created_by, created_at, updated_at) VALUES ('Doors', 'x', 'leader', 1, 1)", []).unwrap();
    drop(db);
    let read = "import { openDatabase } from 'SRC/db.ts'; import { Board } from 'SRC/board.ts';
         const board = new Board(openDatabase(process.env.DB)); console.log(board.tasks().map((t) => t.title).join());";
    assert_eq!([node(read, &ours), node(read, &theirs)], ["Doors", "Wheels"]);
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_database_of_a_newer_board_is_refused() {
    let folder = folder("newer");
    let file = folder.join("board.sqlite");
    let db = open_database(file.to_str().unwrap()).unwrap();
    db.execute_batch("PRAGMA user_version = 999").unwrap();
    drop(db);
    assert!(open_database(file.to_str().unwrap()).unwrap_err().to_string().contains("written by a newer agent-comms (schema 999)"));
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn what_members_were_kept_for_turns_into_ticks() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    let last = UPGRADES.iter().position(|sql| sql.contains("CREATE TABLE work_kinds")).unwrap();
    for sql in &UPGRADES[..last] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch(
        r#"INSERT INTO seats (name, role, role_id, use_for, created_at) VALUES ('lead', 'coordinator', 1, '[]', 0), ('any', 'dev', 2, '[]', 0), ('coder', 'dev', 2, '["development"]', 0),
             ('hard', 'dev', 2, '["hard tasks", "Sound"]', 0), ('rev', 'pr', 3, '["reviews"]', 0);
           INSERT INTO tasks (title, body, created_by, created_at, updated_at, work, work_why) VALUES ('a', '', 'lead', 0, 0, 'development', 'x'), ('b', '', 'lead', 0, 0, 'hard tasks', 'x'), ('c', '', 'lead', 0, 0, 'Sound', 'x'), ('d', '', 'lead', 0, 0, 'gone', 'x'), ('e', '', 'lead', 0, 0, '', '');"#,
    ).unwrap();
    db.execute_batch(UPGRADES[last]).unwrap();
    let all = |sql: &str| -> Vec<String> { db.prepare(sql).unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect() };
    assert_eq!(all("SELECT name || coalesce(works, '-') FROM seats ORDER BY rowid"), ["lead-", "any-", "coder[1]", "hard[4,7]", "rev[2,6]"]);
    assert_eq!(all("SELECT title || work FROM tasks ORDER BY id"), ["a", "bHard tasks", "cSound", "d", "e"]);
    assert_eq!(all("SELECT name || coalesce(works, '-') FROM roles ORDER BY id"), ["Coordinator-", "Dev[1,2,5,6]", "Reviewer[1,2,5,6]"]);
    assert_eq!(all("SELECT name FROM work_kinds ORDER BY id"), ["Coder", "Reviewer", "Coordinator", "Hard tasks", "3D tasks", "Upstream pull requests", "Sound"]);
    // The next one takes those ticks away again. A role whose agents all did only its own kind of work keeps that.
    for sql in &UPGRADES[last + 1..] {
        db.execute_batch(sql).unwrap();
    }
    assert_eq!(all("SELECT DISTINCT coalesce(works, '-') FROM seats"), ["-"]);
    assert_eq!(all("SELECT name || coalesce(works, '-') FROM roles ORDER BY id"), ["Coordinator-", "Coder-", "Reviewer[2,6]"]);
    assert_eq!(all("SELECT name FROM work_kinds WHERE id < 4 ORDER BY id"), ["Coding", "Reviews", "Planning"]);
}
