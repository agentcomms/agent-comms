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
