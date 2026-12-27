//! test/update.test.ts
mod common;
use agent_comms::board::{Board, LEADER};
use agent_comms::db::open_database;
use agent_comms::exec;
use agent_comms::http::{Headers, load, post};
use agent_comms::picture::hex;
use agent_comms::release::{Release, above, changelog, look_if_due, prepare, released, version};
use agent_comms::service::unit;
use common::*;
use parking_lot::{Mutex, ReentrantMutex};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::time::Duration;

#[test]
fn only_whole_public_versions_count_newest_first() {
    assert!(above("0.10.0", "0.9.9") && above("1.0.0", "0.99.0") && !above("0.2.0", "0.2.0") && !above("0.1.9", "0.2.0"));
    let list = json!([{ "tag_name": "v0.2.0", "body": "two" }, { "tag_name": "v0.10.0", "body": null }, { "tag_name": "v0.11.0", "draft": true }, { "tag_name": "v0.12.0", "prerelease": true }, { "tag_name": "--upload-pack=x" }, { "tag_name": "v1" }]);
    let found = released(&move |_: &str, _: &Headers, _| Ok(answer(200, list.to_string()))).unwrap();
    eq!(json!(found), json!([{ "version": "0.10.0", "tag": "v0.10.0", "notes": "" }, { "version": "0.2.0", "tag": "v0.2.0", "notes": "two" }]));
    throws(released(&|_: &str, _: &Headers, _| Ok(answer(403, "{}"))), "Try again later");
}

#[test]
fn the_list_of_changes_begins_with_this_version() {
    assert!(changelog().starts_with(&format!("## {}", version())), "{}", &changelog()[..20]);
}

#[test]
fn the_board_looks_once_a_day_and_not_when_that_is_off() {
    const HOUR: i64 = 60 * 60_000;
    let now = Arc::new(AtomicI64::new(100 * 24 * HOUR));
    let clock = now.clone();
    let board = ReentrantMutex::new(Board::with_clock(open_database(":memory:").unwrap(), move || clock.load(Ordering::SeqCst)));
    let asked = AtomicUsize::new(0);
    let asked = Arc::new(asked);
    let count = asked.clone();
    let ask = move |_: &str, _: &Headers, _: Duration| {
        count.fetch_add(1, Ordering::SeqCst);
        Ok(answer(200, "[]"))
    };
    let pass = |hours: i64| {
        for _ in 0..hours {
            now.fetch_add(HOUR, Ordering::SeqCst);
            look_if_due(&board, &ask).unwrap();
        }
        asked.load(Ordering::SeqCst)
    };
    assert_eq!([pass(1), pass(20), pass(5)], [1, 1, 2]);
    board.lock().set_release_check(&LEADER, &json!({ "on": false })).unwrap();
    assert_eq!(pass(50), 2);
}

#[test]
fn the_service_file_keeps_odd_paths_whole() {
    let text = unit("/opt/no de/agent-comms", "/home/a/50% $HOME", &[("AGENT_COMMS_HOME", "/a \"b\" $c".into())], &[]).unwrap();
    matches(&text, r"(?m)^WorkingDirectory=/home/a/50%% \$HOME$");
    matches(&text, r#"(?m)^Environment="AGENT_COMMS_HOME=/a \\"b\\" \$c"$"#);
    matches(&text, r#"(?m)^ExecStart="/opt/no de/agent-comms" "start"$"#);
    matches(&unit("/a/50% $HOME", "/", &[], &[]).unwrap(), r#"(?m)^ExecStart="/a/50%% \$\$HOME" "start"$"#);
    throws(unit("x", "/a\nExecStart=x", &[], &[]), "line break");
}

// ---- the whole way, with copies of this program and releases that are only here ----

const PROGRAM: &str = if cfg!(windows) { "agent-comms.exe" } else { "agent-comms" };
/// This program, as if it had been built with another version.
fn built_as(number: &str, change: &[(&str, &str)]) -> Vec<u8> {
    let mut program = fs::read(env!("CARGO_BIN_EXE_agent-comms")).unwrap();
    for (from, to) in [&[(version(), number)], change].concat() {
        assert_eq!(from.len(), to.len());
        let mut at = 0;
        let mut found = 0;
        while let Some(next) = program[at..].windows(from.len()).position(|part| part == from.as_bytes()) {
            program[at + next..at + next + from.len()].copy_from_slice(to.as_bytes());
            at += next + from.len();
            found += 1;
        }
        assert!(found > 0, "{from}");
    }
    program
}
/// Answers for GitHub.
struct Origin {
    server: Arc<tiny_http::Server>,
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    port: u16,
}
impl Origin {
    fn new() -> Self {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let files: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::default();
        let (door, known) = (server.clone(), files.clone());
        std::thread::spawn(move || {
            for request in door.incoming_requests() {
                let found = known.lock().get(request.url()).cloned();
                let _ = match found {
                    Some(body) => request.respond(tiny_http::Response::from_data(body)),
                    None => request.respond(tiny_http::Response::from_data(vec![]).with_status_code(404)),
                };
            }
        });
        let port = server.server_addr().to_ip().unwrap().port();
        Origin { server, files, port }
    }
    /// Puts a version out, as the only one.
    fn publish(&self, number: &str, program: Vec<u8>) -> Release {
        let mut files = self.files.lock();
        let linux = b"for the VMs".to_vec();
        let name = if cfg!(windows) { "agent-comms-windows.exe" } else { "agent-comms-linux" };
        let mut all = vec![(name, program)];
        if cfg!(windows) {
            all.push(("agent-comms-linux", linux));
        }
        let sums: String = all.iter().map(|(name, body)| format!("{}  {name}\n", hex(&Sha256::digest(body)))).collect();
        all.push(("SHA256SUMS", sums.into_bytes()));
        for (name, body) in all {
            files.insert(format!("/v{number}/{name}"), body);
        }
        files.insert("/list".into(), json!([{ "tag_name": format!("v{number}"), "body": format!("New in {number}") }]).to_string().into_bytes());
        Release { version: number.into(), tag: format!("v{number}"), notes: String::new() }
    }
}
impl Drop for Origin {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

#[test]
fn an_update_takes_the_new_version_and_keeps_the_data_and_a_broken_one_is_taken_back() {
    let origin = Origin::new();
    let (at, home) = (Folder::new("update"), Folder::new("update-home"));
    let program = at.join(PROGRAM);
    fs::copy(env!("CARGO_BIN_EXE_agent-comms"), &program).unwrap();
    fs::write(at.join("agent-comms-linux"), "the old one").unwrap();
    let command = || -> Command {
        let mut command = exec::command(&program.to_string_lossy());
        command.env("AGENT_COMMS_HOME", &*home).env("AGENT_COMMS_PORT", "0").env("AGENT_COMMS_NO_VMS", "1").stdin(Stdio::null());
        command.env("AGENT_COMMS_RELEASES", format!("http://127.0.0.1:{}/list", origin.port)).env("AGENT_COMMS_DOWNLOADS", format!("http://127.0.0.1:{}", origin.port));
        command
    };
    let cli = |args: &[&str]| {
        let out = command().args(args).output().unwrap();
        (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr))
    };
    let leader = |action: &str, input: Value| -> Value {
        let known: Value = serde_json::from_slice(&fs::read(home.join("server.json")).unwrap()).unwrap();
        let answer = post(&format!("http://127.0.0.1:{}/leader/{action}", known["port"]), &vec![("cookie", format!("board={}", s(&known["leaderKey"])))], input.to_string().as_bytes(), Duration::from_secs(60)).unwrap();
        serde_json::from_slice(&answer.body).unwrap()
    };
    let mut board = command().args(["start", "--autostart"]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    until(|| home.join("running").exists());

    origin.publish("9.0.0", built_as("9.0.0", &[]));
    leader("instructions", json!({ "key": "theme", "text": "Kept over updates" }));
    let (code, said) = cli(&["update"]);
    matches(&said, r"Version 9\.0\.0 runs");
    assert_eq!(code, Some(0));
    let now = leader("state", json!({}));
    eq!(now["theme"], "Kept over updates");
    eq!(json!([now["release"]["version"], now["release"]["newer"], now["release"]["last"]["from"], now["paused"]]), json!(["9.0.0", [], version(), null]));
    assert!(home.join(format!("board-{}-before-9.0.0.sqlite", version())).exists());
    assert_eq!(cli(&["version"]).1.trim(), "agent-comms 9.0.0");
    matches(&cli(&["update"]).1, r"no newer version than 9\.0\.0");
    if cfg!(windows) {
        assert_eq!(fs::read_to_string(at.join("agent-comms-linux")).unwrap(), "for the VMs");
    }

    // It says which version it is, and then finds no database.
    origin.publish("9.1.0", built_as("9.1.0", &[("board.sqlite", "no/such/file")]));
    leader("instructions", json!({ "key": "theme", "text": "Written with 9.0.0" }));
    let (code, said) = cli(&["update"]);
    matches(&said, r"Version 9\.0\.0 is back, with its data, because 9\.1\.0 did not work");
    assert_eq!(code, Some(1));
    let back = leader("state", json!({}));
    eq!(json!([back["release"]["version"], back["theme"], back["release"]["last"]["to"]]), json!(["9.0.0", "Written with 9.0.0", "9.1.0"]));
    matches(s(&back["release"]["last"]["failed"]), "stopped by itself");
    leader("release_seen", json!({}));
    eq!(leader("state", json!({}))["release"]["last"], Value::Null);

    cli(&["stop", "--now"]);
    assert_eq!(board.wait().unwrap().code(), Some(3), "the program that was started ends with the board");
    let copy = open_database(&home.join(format!("board-{}-before-9.0.0.sqlite", version())).to_string_lossy()).unwrap();
    let theme: String = copy.query_row("SELECT value FROM settings WHERE key = 'theme'", [], |row| row.get(0)).unwrap();
    assert_eq!(theme, "Kept over updates");
}

#[test]
fn a_version_that_is_not_what_its_release_says_is_refused_and_changes_nothing() {
    let origin = Origin::new();
    let at = Folder::new("refused");
    fs::write(at.join(PROGRAM), "mine").unwrap();
    let port = origin.port;
    let from = move |url: &str, headers: &Headers, limit: Duration| load(&url.replace("https://github.com/agentcomms/agent-comms/releases/download", &format!("http://127.0.0.1:{port}")), headers, limit);
    let good = origin.publish("9.0.0", built_as("9.0.0", &[]));
    prepare(&good, &at, &from).unwrap();
    assert!(at.join("next").join(PROGRAM).exists());
    throws(prepare(&origin.publish("9.0.1", built_as("9.0.0", &[])), &at, &from), "made wrongly");
    throws(prepare(&origin.publish("9.0.2", b"nothing that runs".to_vec()), &at, &from), "does not run on this PC");
    let bad = origin.publish("9.0.3", built_as("9.0.3", &[]));
    origin.files.lock().iter_mut().filter(|(name, _)| name.contains("/v9.0.3/agent-comms")).for_each(|(_, body)| body.truncate(1000));
    throws(prepare(&bad, &at, &from), "is not what its release says");
    throws(prepare(&Release { tag: "v9.9.9".into(), ..bad }, &at, &from), "could not be downloaded");
    assert_eq!(fs::read_to_string(at.join(PROGRAM)).unwrap(), "mine");
}
