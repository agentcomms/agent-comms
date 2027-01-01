//! test/server.test.ts
mod common;
use agent_comms::away::{Board as Standing, Place};
use agent_comms::board::{Actor, Board, LEADER, Unfinished};
use agent_comms::db::open_database;
use agent_comms::error::{Error, Res};
use agent_comms::http::{Answer, Headers, load, post};
use agent_comms::leaks::{Leak, LeakCheck};
use agent_comms::server::{Agents, Machines, Programs, Running, ServerOptions, SignIns, Terminal, start_server};
use agent_comms::{exec, refuse};
use common::*;
use parking_lot::{Mutex, ReentrantMutex};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Child, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::time::{Duration, Instant};

const LONG: Duration = Duration::from_secs(60);
fn send(url: &str, body: &Value, headers: Headers) -> Answer {
    post(url, &headers, body.to_string().as_bytes(), LONG).unwrap()
}
fn told(answer: &Answer) -> Value {
    serde_json::from_slice(&answer.body).unwrap_or_else(|_| panic!("{}: {}", answer.status, answer.text()))
}
fn bearer(token: &Value) -> Headers {
    vec![("authorization", format!("Bearer {}", s(token)))]
}

/// The program itself, with a home of its own.
struct Program {
    home: Folder,
    work: Folder,
    running: Option<Child>,
    url: String,
    key: String,
}
impl Program {
    fn new() -> Self {
        let mut made = Program { home: Folder::new("home"), work: Folder::new("work"), running: None, url: String::new(), key: String::new() };
        made.start();
        made
    }
    fn command(&self) -> std::process::Command {
        let mut command = exec::command(env!("CARGO_BIN_EXE_agent-comms"));
        command.env("AGENT_COMMS_HOME", &*self.home).env("AGENT_COMMS_PORT", "0").env("AGENT_COMMS_NO_VMS", "1").env_remove("AGENT_COMMS_THREAD").env("HOME", &*self.home).env("USERPROFILE", &*self.home).stdin(Stdio::null());
        command
    }
    fn start(&mut self) {
        self.start_with(&["start", "--autostart"]);
    }
    fn start_with(&mut self, args: &[&str]) {
        let mut child = self.command().args(args).stdout(Stdio::piped()).spawn().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        assert!(lines.any(|line| line.unwrap().contains("running")), "The board did not start.");
        // Whatever else it says must not fill its pipe.
        std::thread::spawn(move || lines.for_each(drop));
        self.running = Some(child);
        self.known();
    }
    /// Where it is now.
    fn known(&mut self) {
        let file: Value = serde_json::from_slice(&fs::read(self.home.join("server.json")).unwrap()).unwrap();
        self.url = format!("http://127.0.0.1:{}", file["port"]);
        self.key = s(&file["leaderKey"]).into();
    }
    fn stop(&mut self) {
        if let Some(mut child) = self.running.take() {
            let _ = child.kill();
            let _ = child.wait();
            // The board itself is a child of that one, and ends a moment later.
            let port = self.url.rsplit(':').next().unwrap().parse::<u16>().unwrap();
            until(|| TcpStream::connect(("127.0.0.1", port)).is_err());
        }
    }
    fn cli(&self, thread: &str, args: &[&str]) -> (i32, String, String) {
        let out = self.command().args(args).current_dir(&*self.work).env("AGENT_COMMS_THREAD", thread).output().unwrap();
        (out.status.code().unwrap(), String::from_utf8(out.stdout).unwrap(), String::from_utf8(out.stderr).unwrap())
    }
    #[track_caller]
    fn ok(&self, thread: &str, args: &[&str]) -> String {
        let (code, out, err) = self.cli(thread, args);
        assert_eq!(code, 0, "{err}");
        out
    }
    fn leader(&self, action: &str, input: Value) -> Answer {
        self.leader_with(action, input, vec![])
    }
    fn leader_with(&self, action: &str, input: Value, more: Headers) -> Answer {
        let mut headers = vec![("cookie", format!("board={}", self.key))];
        headers.retain(|(key, _)| !more.iter().any(|(other, _)| key == other));
        headers.extend(more);
        send(&format!("{}/leader/{action}", self.url), &input, headers)
    }
    fn seat(&self, name: &str) -> String {
        s(&told(&self.leader("seat", json!({ "name": name })))["code"]).into()
    }
}
impl Drop for Program {
    fn drop(&mut self) {
        self.stop();
    }
}
fn code_in(brief: &str) -> String {
    agent_comms::js::pattern("join ([0-9A-F]{10})").captures(brief).unwrap()[1].to_string()
}

#[test]
fn a_coordinator_builds_a_team_and_a_dev_finishes_a_task_across_a_restart() {
    let mut program = Program::new();
    let (lead, dev) = ("thread:lead%3A1", "thread:dev%3A1");
    let joined = program.ok(lead, &["join", &code_in(&program.ok("", &["start-team"]))]);
    assert!(!joined.contains("token"));
    program.ok(dev, &["join", &code_in(&program.ok(lead, &["seat", "dev-a"]))]);
    program.ok(lead, &["task", "Export", "--summary", "People can save their work.", "--body", "Add it", "--path", "src/export", "--to", "dev-a"]);
    matches(&program.ok(dev, &["claim", "T-1"]), r#""status": "claimed""#);
    program.stop();
    matches(&program.cli(dev, &["inbox"]).2, "does not answer");
    program.start();
    assert_eq!(program.leader("post", json!({ "to": "dev-a", "text": "use semicolons" })).status, 200);
    matches(&program.ok(dev, &["tasks"]), "new board item");
    matches(&program.ok(dev, &["save", "T-1", "--done", "one", "--next", "two"]), "use semicolons");
    program.ok(dev, &["submit", "T-1", "--note", "tests pass"]);
    matches(&program.cli(dev, &["approve", "T-1", "--note", "x"]).2, "other than the author");
    program.ok(lead, &["approve", "T-1", "--note", "read it"]);
    let wrong = program.cli("thread:stranger", &["inbox"]);
    assert_eq!(wrong.0, 1);
    matches(&wrong.2, "not joined");
    matches(&program.cli(dev, &["save", "--nope"]).2, "^board: ");
}

#[test]
fn shared_files_reach_an_agents_folder_and_come_back_without_losing_an_edit() {
    let program = Program::new();
    program.ok("t:x", &["join", &program.seat("dev-x")]);
    program.ok("t:y", &["join", &program.seat("dev-y")]);
    let save = |value: &str, base: Value| program.leader("file_save", merge(&[&json!({ "path": "everyone/bin/tool", "base64": bytes(value) }), &base])).status;
    assert_eq!(save("one", json!({})), 200);
    matches(&program.ok("t:x", &["pull"]), "to PATH");
    let tool = program.work.join(".board/everyone/bin/tool");
    let read = || fs::read_to_string(&tool).unwrap();
    assert_eq!(read(), "one");
    assert_eq!(save("two", json!({ "base": 1 })), 200);
    program.ok("t:x", &["pull"]);
    assert_eq!(read(), "two");
    fs::write(&tool, "mine").unwrap();
    assert_eq!(save("three", json!({ "base": 2 })), 200);
    matches(&program.ok("t:x", &["pull"]), "not_replaced");
    assert_eq!(read(), "mine");
    matches(&program.cli("t:x", &["put", &tool.to_string_lossy()]).2, "You can write in");
    let notes = program.work.join("notes.md");
    for value in ["a", "b"] {
        fs::write(&notes, value).unwrap();
        program.ok("t:x", &["put", &notes.to_string_lossy()]);
    }
    program.ok("t:y", &["pull", "agents/dev-x"]);
    assert_eq!(fs::read_to_string(program.work.join(".board/agents/dev-x/notes.md")).unwrap(), "b");
    let big = program.leader("file_save", json!({ "path": "big.bin", "base64": bytes(&"\0".repeat(4_900_000)) }));
    assert_eq!(big.status, 200);
}

#[test]
fn twenty_agents_that_claim_at_once_give_one_owner() {
    let program = Program::new();
    let tokens: Vec<Value> = (0..20).map(|i| told(&send(&format!("{}/agent/join", program.url), &json!({ "code": program.seat(&format!("w-{i}")) }), vec![]))["token"].clone()).collect();
    let id = told(&program.leader("task_create", json!({ "title": "One", "body": "x" })))["id"].clone();
    let claimed = std::thread::scope(|scope| {
        let claims: Vec<_> = tokens.iter().map(|token| scope.spawn(|| send(&format!("{}/agent/task_update", program.url), &json!({ "id": id, "action": "claim" }), bearer(token)).ok())).collect();
        claims.into_iter().map(|claim| claim.join().unwrap()).filter(|ok| *ok).count()
    });
    assert_eq!(claimed, 1);
}

#[test]
fn other_websites_other_hosts_and_agents_cannot_act_as_the_leader() {
    let program = Program::new();
    assert_eq!(program.leader_with("state", json!({}), vec![("origin", "http://evil.test".into())]).status, 403);
    assert_eq!(program.leader_with("state", json!({}), vec![("cookie", "board=wrong".into())]).status, 401);
    assert_eq!(load(&format!("{}/leader/events", program.url), &vec![], LONG).unwrap().status, 401);
    assert_eq!(program.leader("constructor", json!({})).status, 404);
    assert_eq!(program.leader("post", json!({ "to": "general", "text": "x".repeat(250_000) })).status, 413);
    let port = program.url.rsplit(':').next().unwrap().parse().unwrap();
    assert_eq!(ask(port, "/", "evil.test").0, 403);
    lacks(&program.leader("state", json!({})).text(), r#"_hash|"token"#);
}

#[test]
fn the_web_page_is_served_and_its_link_logs_in() {
    let program = Program::new();
    let link = program.ok("", &["open"]);
    let login = send(&format!("{}/leader/login", program.url), &json!({ "key": link.trim().split('#').nth(1).unwrap() }), vec![]);
    let cookie = login.header("set-cookie").unwrap();
    matches(cookie, "HttpOnly; SameSite=Strict");
    // A second board on this PC leaves its cookie in the same browser.
    let own = cookie.split(';').next().unwrap();
    assert_eq!(program.leader_with("state", json!({}), vec![("cookie", format!("board=other; board-1=other; {own}"))]).status, 200);
    for path in ["/", "/app.js", "/dom.js", "/layout.js", "/icon.svg", "/screen.js", "/terminal.js", "/device.js", "/codex.svg", "/claude.svg", "/style.css"] {
        assert_eq!(load(&format!("{}{path}", program.url), &vec![], LONG).unwrap().status, 200, "{path}");
    }
}

#[test]
fn a_pasted_key_is_stored_encrypted_and_never_comes_back() {
    let program = Program::new();
    let value = format!("github_pat_{}", "Zz9".repeat(20));
    assert_eq!(program.leader("key_save", json!({ "name": "Fork", "kind": "github", "value": value })).status, 200);
    let state = program.leader("state", json!({})).text();
    assert!(state.contains("Fork") && !state.contains(&value) && !state.contains("sealed"));
    let db = rusqlite::Connection::open(program.home.join("board.sqlite")).unwrap();
    let sealed: String = db.query_row("SELECT sealed FROM keys", [], |row| row.get(0)).unwrap();
    assert!(!sealed.contains(&value) && !sealed.contains(&bytes(&value)));
    // Elsewhere the key for it lies in the home of that board.
    #[cfg(windows)]
    assert_eq!(agent_comms::secret::unseal(&sealed).unwrap(), value);
    let wrong = program.leader("key_save", json!({ "name": "Bad", "kind": "github", "value": "secret-thing-that-is-no-key" }));
    assert_eq!(wrong.status, 400);
    assert!(!wrong.text().contains("secret-thing"));
}

type Shared = Arc<ReentrantMutex<Board>>;
fn board() -> Shared {
    Arc::new(ReentrantMutex::new(Board::new(open_database(":memory:").unwrap())))
}
fn serve(board: &Shared, options: ServerOptions) -> Running {
    start_server(board.clone(), ServerOptions { leader_key: "k".into(), cli: "cli.ts".into(), ..options }).unwrap()
}
/// Agents of which only the starts are noted.
#[derive(Default)]
struct Starts {
    started: Mutex<Vec<String>>,
    left: Mutex<Vec<String>>,
    without_key: Option<&'static str>,
    waits: AtomicBool,
    busy: AtomicBool,
    unread: AtomicBool,
}
impl Agents for Starts {
    fn of(&self, _: &str) -> Value {
        json!({ "state": if self.busy.load(Ordering::SeqCst) { "busy" } else { "off" }, "since": 0, "doing": "" })
    }
    fn unread(&self, _: &str) -> Value {
        if self.unread.load(Ordering::SeqCst) { json!([{ "id": 1, "text": "hi" }]) } else { json!([]) }
    }
    fn looked(&self, name: &str) -> Res<Value> {
        Ok(json!({ "base64": name }))
    }
    fn must_reach(&self, _: &str) -> Res<()> {
        Ok(())
    }
    fn must_have_key(&self, seat: &str) -> Res<()> {
        if self.without_key == Some(seat) { Err(Error::Other("no key".into())) } else { Ok(()) }
    }
    fn start(&self, seat: &str, words: &str, _: bool) -> Res<()> {
        self.started.lock().push(format!("{seat} {}", is(words, "join [0-9A-F]{10}")));
        Ok(())
    }
    fn restart(&self, _: &str) -> Res<()> {
        Ok(())
    }
    fn resume(&self, _: &str) {}
    fn drop_seat(&self, _: &str) {}
    fn rename(&self, _: &str, _: &str, on_board: &dyn Fn() -> Res<()>) -> Res<()> {
        on_board()
    }
    fn keys_changed(&self, _: &str) {}
    fn chooses(&self, _: &str) -> bool {
        false
    }
    fn chosen(&self, _: &str) -> Res<()> {
        Ok(())
    }
    fn stop(&self, _: &str) {}
    fn go_on(&self, _: &str) {}
    fn leave(&self, seat: &str) -> Res<bool> {
        self.left.lock().push(seat.into());
        Ok(self.waits.load(Ordering::SeqCst))
    }
    fn close(&self, _: &str) {}
    fn send(&self, _: &str, _: &str, _: &str) -> Res<()> {
        Ok(())
    }
    fn send_now(&self, _: &str, _: i64) -> Res<Value> {
        refuse!("not here")
    }
    fn unsend(&self, _: &str, _: i64) -> Res<Value> {
        refuse!("not here")
    }
    fn interrupt(&self, _: &str) -> Res<Value> {
        refuse!("not here")
    }
    fn configure(&self, _: &str, _: &str, _: &str) -> Res<Value> {
        refuse!("not here")
    }
    fn pause(&self, _: &Actor) -> Res<()> {
        Ok(())
    }
    fn carry_on(&self, _: &Actor) -> Res<()> {
        Ok(())
    }
    fn working(&self) -> Vec<String> {
        vec![]
    }
    fn pause_note(&self, _: &str) -> Option<String> {
        None
    }
    fn on_output(&self, _: Box<dyn Fn(&str) + Send + Sync>) {}
}
/// A PC that makes a VM at once, by writing it on the board.
struct Pc {
    board: Shared,
    asked: Mutex<Vec<Value>>,
    /// The VM with a place for another agent.
    place: Mutex<Option<String>>,
    room: AtomicI64,
    /// The number of the VM before the first one that it makes.
    before: usize,
}
impl Machines for Pc {
    fn installed(&self) -> bool {
        true
    }
    fn outdated(&self) -> bool {
        false
    }
    fn act(&self, input: &Value) -> Res<Value> {
        let made = {
            let mut asked = self.asked.lock();
            asked.push(input.clone());
            if input["action"] == "delete" {
                refuse!("Other agents work in this VM.");
            }
            self.before + asked.len()
        };
        let name = format!("agent-{made}");
        self.board.lock().add_vm(&LEADER, &json!({ "name": name, "address": format!("10.87.0.{}", 10 + made) }))?;
        Ok(json!({ "vm": name }))
    }
    fn jobs(&self) -> Vec<Value> {
        vec![]
    }
    fn room(&self) -> i64 {
        self.room.load(Ordering::SeqCst)
    }
    fn shared(&self, _: &str) -> Option<String> {
        self.place.lock().clone()
    }
    fn again(&self, _: f64) -> Res<Value> {
        Ok(json!({ "action": "add" }))
    }
    fn due(&self) {}
    fn on_change(&self, _: Box<dyn Fn() + Send + Sync>) {}
}

#[test]
fn the_door_for_a_vm_leads_only_to_the_agents_part_as_that_vm() {
    let board = board();
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.lock().open_seat(&LEADER, &json!({ "name": "dev-a" })));
    let code = v(board.lock().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })))["code"].clone();
    let running = serve(&board, ServerOptions::default());
    let door = format!("http://127.0.0.1:{}", running.open_port("agent-1").unwrap());
    let front = format!("http://127.0.0.1:{}", running.port);
    let post = |base: &str, path: &str, body: Value, headers: Headers| send(&format!("{base}{path}"), &body, headers);
    assert_eq!(load(&format!("{door}/"), &vec![], LONG).unwrap().status, 404);
    assert_eq!(post(&door, "/leader/state", json!({}), vec![("cookie", "board=k".into())]).status, 404);
    assert_eq!(post(&door, "/leader/login", json!({ "key": "k" }), vec![]).status, 404);
    assert_eq!(post(&front, "/agent/join", json!({ "code": code }), vec![]).status, 400);
    let token = told(&post(&door, "/agent/join", json!({ "code": code }), vec![]))["token"].clone();
    assert_eq!(post(&door, "/agent/me", json!({}), bearer(&token)).status, 200);
    assert_eq!(post(&front, "/agent/me", json!({}), bearer(&token)).status, 400);
    running.close();
}

#[test]
fn a_member_moves_into_a_new_vm_or_a_free_one_and_starts_there() {
    let board = board();
    for name in ["dev-a", "dev-b", "dev-c"] {
        v(board.lock().open_seat(&LEADER, &json!({ "name": name })));
    }
    v(board.lock().set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    let agents = Arc::new(Starts { without_key: Some("dev-c"), ..Starts::default() });
    let machines = Arc::new(Pc { board: board.clone(), asked: Mutex::default(), place: Mutex::default(), room: 1.into(), before: 0 });
    let running = serve(&board, ServerOptions { agents: Some(agents.clone()), machines: Some(machines.clone()), ..ServerOptions::default() });
    let post = |action: &str, body: Value| send(&format!("http://127.0.0.1:{}/leader/{action}", running.port), &body, vec![("cookie", "board=k".into())]);
    let seat = |name: &str| v(board.lock().seat(name));
    assert_eq!(post("vm", json!({ "action": "add", "seat": "dev-a" })).status, 200);
    eq!(seat("dev-a")["vm"], "agent-1");
    eq!(seat("dev-a")["duty"], "on");
    assert_eq!(post("vm", json!({ "action": "add", "seat": "dev-a" })).status, 400);
    assert!(!post("vm", json!({ "action": "add", "seat": "dev-c" })).ok());
    assert_eq!(machines.asked.lock().len(), 1, "no VM is made for someone who cannot move in");
    post("vm", json!({ "action": "add" }));
    assert!(v(board.lock().member_in("agent-2")).is_null());
    assert_eq!(post("seat_vm", json!({ "seat": "dev-b", "vm": "agent-2" })).status, 200);
    assert_eq!(*agents.started.lock(), ["dev-a true", "dev-b true"]);
    matches(&post("vm", json!({ "action": "delete", "name": "agent-2" })).text(), "Other agents work");
    eq!(seat("dev-b")["duty"], "on");
    post("seat_vm", json!({ "seat": "dev-b", "vm": "" }));
    assert!(seat("dev-b")["vm"].is_null());
    eq!(seat("dev-b")["duty"], "off");
    running.close();
}

#[test]
fn a_coordinator_in_a_vm_takes_on_a_member_and_the_board_makes_its_vm_and_starts_it() {
    let board = board();
    v(board.lock().open_seat(&LEADER, &json!({ "name": "lead", "role": "coordinator" })));
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    let code = v(board.lock().set_vm(&LEADER, &json!({ "seat": "lead", "vm": "agent-1" })))["code"].clone();
    v(board.lock().create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x" })));
    let agents = Arc::new(Starts::default());
    let machines = Arc::new(Pc { board: board.clone(), asked: Mutex::default(), place: Mutex::default(), room: 0.into(), before: 1 });
    let running = serve(&board, ServerOptions { agents: Some(agents.clone()), machines: Some(machines.clone()), ..ServerOptions::default() });
    let door = format!("http://127.0.0.1:{}/agent", running.open_port("agent-1").unwrap());
    let token = told(&send(&format!("{door}/join"), &json!({ "code": code }), vec![]))["token"].clone();
    let seat = |body: Value| send(&format!("{door}/seat"), &body, bearer(&token));
    assert_eq!(seat(json!({ "name": "dev-a", "programs": ["no such; thing"] })).status, 400);
    matches(&seat(json!({ "name": "dev-a", "role": "dev" })).text(), "No more VMs fit");
    assert!(!v(board.lock().seats()).as_array().unwrap().iter().any(|s| s["name"] == "dev-a"), "nobody without a place to run");
    machines.room.store(1, Ordering::SeqCst);
    matches(&seat(json!({ "name": "dev-a", "role": "dev", "programs": ["browser"] })).text(), "dev-a is on the team");
    until(|| !agents.started.lock().is_empty());
    eq!(*machines.asked.lock(), [json!({ "action": "add", "seat": "dev-a", "programs": ["browser"] })]);
    eq!(v(board.lock().seat("dev-a"))["vm"], "agent-2");
    assert_eq!(*agents.started.lock(), ["dev-a true"]);
    // No other VM fits, but there is a place in one.
    machines.room.store(0, Ordering::SeqCst);
    *machines.place.lock() = Some("agent-1".into());
    matches(&seat(json!({ "name": "dev-b", "role": "dev" })).text(), "a place for it in a VM that is there");
    until(|| agents.started.lock().len() == 2);
    eq!(machines.asked.lock()[1], json!({ "action": "share", "name": "agent-1", "seat": "dev-b", "programs": [] }));
    running.close();
}

#[test]
fn work_with_a_key_in_it_is_not_handed_on() {
    let board = board();
    let first = AtomicBool::new(true);
    let looks = move |_: &str, _: Option<&str>, _: &str| {
        let leaks = if first.swap(false, Ordering::SeqCst) { vec![Leak { what: "a GitHub key".into(), file: "x.js".into(), commit: "abc1234".into(), ours: false }] } else { vec![] };
        Ok(LeakCheck { leaks, ..Default::default() })
    };
    let running = serve(&board, ServerOptions { leaks: Some(Box::new(looks)), ..ServerOptions::default() });
    let enter = |name: &str, role: &str| {
        let board = board.lock();
        let code = v(board.open_seat(&LEADER, &json!({ "name": name, "role": role })))["code"].clone();
        let token = v(board.join(&json!({ "code": code, "thread": name }), None))["token"].clone();
        (board.login(s(&token), None).unwrap(), token)
    };
    let (lead, _) = enter("lead", "coordinator");
    let (dev, token) = enter("dev", "dev");
    v(board.lock().create_task(&lead, &json!({ "summary": "s", "title": "Page", "body": "x", "target": "https://github.com/me/site" })));
    v(board.lock().update(&dev, &json!({ "id": "T-1", "action": "claim" })));
    v(board.lock().save(&dev, &json!({ "id": "T-1", "done": "x", "next": "y", "branch": "page" })));
    let submit = || send(&format!("http://127.0.0.1:{}/agent/task_update", running.port), &json!({ "id": "T-1", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" }), bearer(&token));
    let refused = submit();
    assert_eq!(refused.status, 400);
    matches(&refused.text(), "Not handed on");
    eq!(v(board.lock().show_task(1, false))["status"], "claimed");
    assert_eq!(submit().status, 200);
    eq!(v(board.lock().show_task(1, false))["leaks"], "None found in its commits.");
    running.close();
}

/// Sign-ins whose terminal repeats what is typed, until somebody presses Enter.
#[derive(Default)]
struct Echo {
    open: Mutex<Option<Sender<Vec<u8>>>>,
    closed: AtomicBool,
}
impl SignIns for Echo {
    fn of(&self, vm: &str, _: &str) -> String {
        if vm.starts_with("agent-ready") { "ready".into() } else { "out".into() }
    }
    fn note(&self, _: &str) -> String {
        String::new()
    }
    fn look(&self, _: &str, _: &str) -> Res<()> {
        Ok(())
    }
    fn again(&self, _: &str) {}
    fn sign_out(&self, _: &str, _: &str) -> Res<()> {
        Ok(())
    }
    fn open(&self, _: &str, _: &str, way: &str) -> Res<Terminal> {
        if way != "plan" {
            refuse!("This program has no such way to sign in.");
        }
        let (to, output) = channel();
        to.send(b"visit SECRET-LINK".to_vec()).unwrap();
        *self.open.lock() = Some(to);
        Ok(Terminal { id: "terminal-1".into(), output })
    }
    fn type_keys(&self, _: &str, keys: &str) -> Res<()> {
        let mut open = self.open.lock();
        let Some(to) = &*open else { refuse!("This terminal is closed.") };
        let _ = to.send(format!("typed {keys}").into_bytes());
        if keys.contains('\r') {
            *open = None;
        }
        Ok(())
    }
    fn close(&self, _: &str) {
        *self.open.lock() = None;
        self.closed.store(true, Ordering::SeqCst);
    }
    fn on_change(&self, _: Box<dyn Fn() + Send + Sync>) {}
}
impl Programs for Echo {
    fn ways(&self, program: &str) -> Vec<Value> {
        if program == "claude" { vec![json!({ "id": "plan", "name": "Claude plan", "about": "" })] } else { vec![] }
    }
}

#[test]
fn only_the_leader_opens_the_terminal_of_a_sign_in_and_nothing_of_it_is_kept() {
    let board = board();
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.lock().open_seat(&LEADER, &json!({ "name": "dev-a", "program": "claude" })));
    v(board.lock().open_seat(&LEADER, &json!({ "name": "dev-b" })));
    let code = v(board.lock().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })))["code"].clone();
    let sign_ins = Arc::new(Echo::default());
    let running = serve(&board, ServerOptions { sign_ins: Some(sign_ins.clone()), programs: Some(sign_ins.clone()), ..ServerOptions::default() });
    let front = format!("http://127.0.0.1:{}", running.port);
    let door = format!("http://127.0.0.1:{}", running.open_port("agent-1").unwrap());
    let post = |base: &str, path: &str, body: &Value, headers: Headers| send(&format!("{base}{path}"), body, headers);
    let cookie = || -> Headers { vec![("cookie", "board=k".into())] };
    let token = told(&post(&door, "/agent/join", &json!({ "code": code }), vec![]))["token"].clone();
    let wanted = json!({ "seat": "dev-a", "way": "plan" });
    assert_eq!(post(&front, "/leader/terminal", &wanted, vec![]).status, 401);
    assert_eq!(post(&front, "/leader/terminal", &wanted, bearer(&token)).status, 401);
    assert_eq!(post(&door, "/leader/terminal", &wanted, cookie()).status, 404);
    assert_eq!(post(&front, "/leader/terminal", &wanted, [cookie(), vec![("origin", "http://evil.test".into())]].concat()).status, 403);
    assert_eq!(post(&door, "/agent/terminal", &wanted, bearer(&token)).status, 404);
    assert_eq!(post(&front, "/leader/terminal", &json!({ "seat": "dev-b", "way": "plan" }), cookie()).status, 400);
    assert_eq!(post(&front, "/leader/terminal", &json!({ "seat": "dev-a", "way": "bash" }), cookie()).status, 400);

    let keys = |keys: &str, headers: Headers| post(&front, "/leader/terminal_keys", &json!({ "id": "terminal-1", "keys": keys }), headers).status;
    let shown = std::thread::scope(|scope| {
        let shown = scope.spawn(|| post(&front, "/leader/terminal", &wanted, cookie()));
        until(|| sign_ins.open.lock().is_some());
        assert_eq!(keys("SECRET-CODE", bearer(&token)), 401);
        // Long enough for the zeros that show whether the page is still there.
        std::thread::sleep(Duration::from_secs(7));
        assert_eq!(keys("SECRET-CODE\r", cookie()), 200);
        shown.join().unwrap()
    });
    assert_eq!((shown.header("cache-control"), shown.header("x-terminal")), (Some("no-store"), Some("terminal-1")));
    assert_eq!(shown.text(), "visit SECRET-LINKtyped SECRET-CODE\r");
    assert_eq!(keys("x", cookie()), 400);

    let state = told(&post(&front, "/leader/state", &json!({}), cookie()));
    eq!(state["seats"][0]["access"], json!({ "state": "out", "note": "" }));
    eq!(state["programs"]["claude"]["ways"][0]["id"], "plan");
    let board = board.lock();
    let mut kept = state.to_string();
    let tables: Vec<String> = board.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
    for table in tables {
        let mut query = board.db.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
        let columns = query.column_count();
        let mut rows = query.query([]).unwrap();
        while let Some(row) = rows.next().unwrap() {
            (0..columns).for_each(|at| kept += &format!("{:?}", row.get::<_, rusqlite::types::Value>(at).unwrap()));
        }
    }
    lacks(&kept, "SECRET");
    running.close();
}

#[test]
fn another_device_signs_agents_in_but_replaces_no_account() {
    let board = board();
    let own = {
        let board = board.lock();
        for (seat, program, vm, address) in [("dev-a", "claude", "agent-1", "10.87.0.11"), ("dev-b", "codex", "agent-2", "10.87.0.12"), ("dev-c", "claude", "agent-ready", "10.87.0.13"), ("dev-d", "codex", "agent-ready-2", "10.87.0.14")] {
            v(board.add_vm(&LEADER, &json!({ "name": vm, "address": address })));
            v(board.open_seat(&LEADER, &json!({ "name": seat, "program": program })));
            v(board.set_vm(&LEADER, &json!({ "seat": seat, "vm": vm })));
        }
        v(board.set_remote(&LEADER, &json!({ "address": ADDRESS })));
        let code = v(board.device_code(&LEADER))["code"].clone();
        board.add_device(&json!({ "code": code, "name": "Pixel" })).unwrap()
    };
    let sign_ins = Arc::new(Echo::default());
    let running = serve(&board, ServerOptions { sign_ins: Some(sign_ins.clone()), programs: Some(sign_ins.clone()), ..ServerOptions::default() });
    let cookie = format!("__Host-board-{}={own}", running.port);
    let ask = |action: &str, body: Value, cookie: &str| send(&format!("http://127.0.0.1:{}/leader/{action}", running.port), &body, through(ADDRESS, &[("cookie", cookie)]));
    let open = |seat: &str, cookie: &str| ask("terminal", json!({ "seat": seat, "way": "plan" }), cookie);
    for seat in ["dev-c", "dev-d"] {
        matches(&open(seat, &cookie).text(), "signed in already");
    }
    for seat in ["dev-a", "dev-b"] {
        assert_eq!(open(seat, "").status, 401);
        *sign_ins.open.lock() = None;
        let shown = std::thread::scope(|scope| {
            let shown = scope.spawn(|| open(seat, &cookie));
            until(|| sign_ins.open.lock().is_some());
            let keys = |cookie: &str| ask("terminal_keys", json!({ "id": "terminal-1", "keys": "CODE\r" }), cookie).status;
            assert_eq!(keys(""), 401);
            assert_eq!(keys(&cookie), 200);
            shown.join().unwrap()
        });
        assert_eq!(shown.text(), "visit SECRET-LINKtyped CODE\r");
    }
    assert_eq!(ask("access_end", json!({ "seat": "dev-a" }), &cookie).status, 403);
    running.close();
}

#[test]
fn a_terminal_ends_when_its_page_goes_away() {
    let board = board();
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.lock().open_seat(&LEADER, &json!({ "name": "dev-a", "program": "claude" })));
    v(board.lock().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })));
    let sign_ins = Arc::new(Echo::default());
    let running = serve(&board, ServerOptions { sign_ins: Some(sign_ins.clone()), ..ServerOptions::default() });
    let mut page = TcpStream::connect(("127.0.0.1", running.port)).unwrap();
    let body = r#"{"seat":"dev-a","way":"plan"}"#;
    write!(page, "POST /leader/terminal HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nCookie: board=k\r\nContent-Length: {}\r\n\r\n{body}", running.port, body.len()).unwrap();
    let mut first = [0; 12];
    page.read_exact(&mut first).unwrap();
    assert_eq!(&first, b"HTTP/1.1 200");
    assert!(!sign_ins.closed.load(Ordering::SeqCst));
    drop(page);
    let end = Instant::now() + Duration::from_secs(20);
    while !sign_ins.closed.load(Ordering::SeqCst) {
        assert!(Instant::now() < end, "The terminal goes on without a page.");
        std::thread::sleep(Duration::from_millis(50));
    }
    running.close();
}

#[test]
fn a_member_goes_to_another_program_and_begins_anew_there() {
    let board = board();
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.lock().open_seat(&LEADER, &json!({ "name": "dev-a" })));
    v(board.lock().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })));
    let agents = Arc::new(Starts::default());
    let running = serve(&board, ServerOptions { agents: Some(agents.clone()), ..ServerOptions::default() });
    let change = |program: &str| send(&format!("http://127.0.0.1:{}/leader/agent_program", running.port), &json!({ "seat": "dev-a", "program": program }), vec![("cookie", "board=k".into())]).status;
    let did = || (agents.left.lock().len(), agents.started.lock().len());
    assert_eq!(change("claude"), 200);
    assert_eq!(did(), (1, 0), "it never began, so nothing starts");
    board.lock().set_session("dev-a", "s-1", "").unwrap();
    assert_eq!(change("claude"), 200);
    assert_eq!(did(), (1, 0));
    assert_eq!(change("vibe"), 200);
    assert_eq!(did(), (2, 1));
    assert_eq!(change("other"), 400);
    eq!(v(board.lock().seat("dev-a"))["program"], "vibe");
    // Changed again before it started there: it starts on the last one.
    board.lock().db.execute("UPDATE seats SET session_id = NULL, sessions = '{}', thread_id = NULL", []).unwrap();
    agents.waits.store(true, Ordering::SeqCst);
    let (_, started) = did();
    assert_eq!(change("codex"), 200);
    assert_eq!(did().1, started + 1);
    running.close();
}

#[test]
fn a_saved_setup_changes_the_program_of_an_agent_when_its_turn_is_over() {
    let board = board();
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.lock().open_seat(&LEADER, &json!({ "name": "dev-a" })));
    v(board.lock().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })));
    let agents = Arc::new(Starts::default());
    let running = serve(&board, ServerOptions { agents: Some(agents.clone()), ..ServerOptions::default() });
    let ask = |action: &str, input: Value| -> Value {
        let said = send(&format!("http://127.0.0.1:{}/leader/{action}", running.port), &input, vec![("cookie", "board=k".into())]);
        assert_eq!(said.status, 200, "{}", said.text());
        serde_json::from_str(&said.text()).unwrap_or_default()
    };
    ask("lineup_save", json!({ "name": "Vibe" }));
    ask("agent_program", json!({ "seat": "dev-a", "program": "claude" }));
    board.lock().set_session("dev-a", "s-1", "").unwrap();
    let program = || board.lock().seat("dev-a").unwrap().program;
    agents.busy.store(true, Ordering::SeqCst);
    assert_eq!(ask("lineup_use", json!({ "id": 1 })), json!({ "waits": ["dev-a"] }));
    assert_eq!((program().as_str(), agents.started.lock().len()), ("claude", 0), "nobody is interrupted");
    agents.busy.store(false, Ordering::SeqCst);
    agents.unread.store(true, Ordering::SeqCst);
    assert_eq!(ask("lineup_use", json!({ "id": 1 })), json!({ "waits": ["dev-a"] }), "it reads first what the leader wrote");
    agents.unread.store(false, Ordering::SeqCst);
    assert_eq!(ask("lineup_use", json!({ "id": 1 })), json!({ "waits": [] }));
    assert_eq!((program().as_str(), agents.started.lock().len()), ("vibe", 1));
    assert_eq!(ask("state", json!({}))["lineups"][0]["changes"], json!([]));

    // One agent by hand, while it works.
    agents.busy.store(true, Ordering::SeqCst);
    let later = |program: &str| ask("agent_program", json!({ "seat": "dev-a", "program": program, "later": true }));
    let next = || board.lock().seat("dev-a").unwrap().next;
    assert_eq!(later("codex"), json!({ "waits": true }));
    assert_eq!((program().as_str(), next().is_some()), ("vibe", true));
    later("vibe");
    assert_eq!(next(), None, "its own program again calls it off");
    later("codex");
    agents.busy.store(false, Ordering::SeqCst);
    for _ in 0..200 {
        if program() == "codex" {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!((program().as_str(), next()), ("codex", None));
    running.close();
}

#[test]
fn an_agent_moves_in_with_another_when_its_turn_is_over_and_its_work_is_pushed() {
    let board = board();
    for (at, name) in ["dev-a", "dev-b"].iter().enumerate() {
        let vm = format!("agent-{}", at + 1);
        v(board.lock().add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", 11 + at) })));
        v(board.lock().open_seat(&LEADER, &json!({ "name": name })));
        v(board.lock().set_vm(&LEADER, &json!({ "seat": name, "vm": vm })));
    }
    board.lock().db.execute("UPDATE vms SET state = 'ready'", []).unwrap();
    v(board.lock().save_project(&LEADER, &json!({ "name": "Race", "target": "https://github.com/me/race" })));
    v(board.lock().create_task(&LEADER, &json!({ "title": "Wheels", "body": "x", "assignee": "dev-a" })));
    board.lock().db.execute("UPDATE tasks SET status = 'claimed', owner = 'dev-a', branch = 'wheels', project_id = (SELECT id FROM projects WHERE name = 'Race')", []).unwrap();
    let agents = Arc::new(Starts::default());
    let machines = Arc::new(Pc { board: board.clone(), asked: Mutex::default(), place: Mutex::default(), room: 1.into(), before: 2 });
    let (pushed, fails) = (Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicBool::new(true)));
    let push_work = {
        let (pushed, fails) = (pushed.clone(), fails.clone());
        move |work: &Unfinished| {
            pushed.lock().push((work.vm.clone(), work.branch.clone()));
            if fails.load(Ordering::SeqCst) { Err(Error::Other("no connection".into())) } else { Ok(()) }
        }
    };
    let options = ServerOptions { agents: Some(agents.clone()), machines: Some(machines.clone()), push_work: Some(Box::new(push_work)), ..ServerOptions::default() };
    let running = serve(&board, options);
    let post = |action: &str, body: Value| send(&format!("http://127.0.0.1:{}/leader/{action}", running.port), &body, vec![("cookie", "board=k".into())]);
    let share = |name: &str| post("vm", json!({ "action": "share", "name": name, "seat": "dev-a" }));
    let seat = || board.lock().seat("dev-a").unwrap();
    let moves = || board.lock().next_place("dev-a").unwrap();
    matches(&share("agent-1").text(), "in this VM already");
    matches(&share("agent-9").text(), "no VM named");

    // It waits for the turn, and can be called off. Meanwhile the agent hears that it should come to an end.
    let code = board.lock().open_seat(&LEADER, &json!({ "name": "dev-a" })).unwrap()["code"].clone();
    let door = format!("http://127.0.0.1:{}/agent", running.open_port("agent-1").unwrap());
    let token = told(&send(&format!("{door}/join"), &json!({ "code": code }), vec![]))["token"].clone();
    let hears = || send(&format!("{door}/tasks"), &json!({}), bearer(&token)).text().contains("You move to another VM when this turn ends");
    assert!(!hears());
    agents.busy.store(true, Ordering::SeqCst);
    assert_eq!(told(&share("agent-2")), json!({ "waits": true }));
    assert!(hears());
    assert_eq!(moves().map(|to| to.vm), Some("agent-2".into()));
    assert_eq!(post("seat_vm", json!({ "seat": "dev-a", "vm": "agent-1" })).status, 200);
    assert_eq!(moves(), None);

    // Work that cannot be pushed keeps it where it is.
    agents.busy.store(false, Ordering::SeqCst);
    share("agent-2");
    until(|| moves().is_some_and(|to| to.why.contains("no connection")));
    assert_eq!(seat().vm.as_deref(), Some("agent-1"));
    eq!(*machines.asked.lock(), [json!({ "action": "share", "name": "agent-2", "seat": "dev-a" })]);
    assert!(agents.started.lock().is_empty());

    // The place that was made is used the next time.
    board.lock().db.execute("UPDATE vms SET address = 'agent-2@10.87.0.12' WHERE name = 'agent-3'", []).unwrap();
    fails.store(false, Ordering::SeqCst);
    share("agent-2");
    until(|| agents.started.lock().len() == 1);
    assert_eq!((seat().vm.as_deref(), seat().moves), (Some("agent-3"), None));
    assert_eq!(pushed.lock().last(), Some(&("agent-1".into(), "wheels".into())));
    assert_eq!(machines.asked.lock().len(), 1);
    let mut there = board.lock().members_at("agent-2").unwrap();
    there.sort();
    assert_eq!(there, ["dev-a", "dev-b"]);
    running.close();
}

#[test]
fn an_agent_stays_when_the_other_vm_is_gone_or_its_work_has_no_repository() {
    let board = board();
    for (at, name) in ["dev-a", "dev-b"].iter().enumerate() {
        let vm = format!("agent-{}", at + 1);
        v(board.lock().add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", 11 + at) })));
        v(board.lock().open_seat(&LEADER, &json!({ "name": name })));
        v(board.lock().set_vm(&LEADER, &json!({ "seat": name, "vm": vm })));
    }
    v(board.lock().add_vm(&LEADER, &json!({ "name": "agent-9", "address": "10.87.0.19" })));
    board.lock().db.execute("UPDATE vms SET state = 'ready'", []).unwrap();
    v(board.lock().create_task(&LEADER, &json!({ "title": "Wheels", "body": "x", "assignee": "dev-a" })));
    board.lock().db.execute("UPDATE tasks SET status = 'claimed', owner = 'dev-a'", []).unwrap();
    let machines = Arc::new(Pc { board: board.clone(), asked: Mutex::default(), place: Mutex::default(), room: 1.into(), before: 2 });
    let running = serve(&board, ServerOptions { agents: Some(Arc::new(Starts::default())), machines: Some(machines.clone()), ..ServerOptions::default() });
    let share = |seat: &str, name: &str| send(&format!("http://127.0.0.1:{}/leader/vm", running.port), &json!({ "action": "share", "name": name, "seat": seat }), vec![("cookie", "board=k".into())]);
    let moves = || board.lock().next_place("dev-a").unwrap();
    share("dev-a", "agent-9");
    until(|| moves().is_some_and(|to| to.why.contains("has no repository")));
    assert!(machines.asked.lock().is_empty(), "no place is made for nothing");
    board.lock().db.execute("DELETE FROM vms WHERE name = 'agent-9'", []).unwrap();
    board.lock().db.execute("UPDATE seats SET moves = json_set(moves, '$.again', 0)", []).unwrap();
    // Every move that is asked for looks at all that wait.
    share("dev-b", "agent-1");
    until(|| moves().is_none());
    assert_eq!((moves(), board.lock().seat("dev-a").unwrap().vm.as_deref()), (None, Some("agent-1")));
    running.close();
}

/// The TypeScript is the specification: whoever changes its help text changes help.txt too.
#[test]
fn help_is_that_of_the_typescript() {
    let source = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../src/cli.ts")).unwrap().replace('\r', "");
    let help = source.split_once("const HELP = `").unwrap().1.split_once("`;").unwrap().0.replace("\\`", "`").replace("\\\\", "\\");
    // Here an update stops nobody.
    let update = |words: &str| words.lines().filter(|line| !line.starts_with("  update ")).collect::<Vec<_>>().join("\n");
    let help = update(&help);
    assert_eq!(update(include_str!("../src/help.txt")).replace('\r', "").trim_end(), help.trim_end());
}

/// Runs a command as the program of an agent does, beside a holder that knows how the board stands.
fn beside(program: &Program, args: &[&str], once: Option<&str>) -> (i32, String) {
    let mut command = program.command();
    command.args(args).current_dir(&*program.work).env("AGENT_COMMS_THREAD", "dev").env("AGENT_COMMS_HOLD", program.home.join("agent"));
    if let Some(once) = once {
        command.env("AGENT_COMMS_ONCE", once);
    }
    let out = command.output().unwrap();
    (out.status.code().unwrap(), String::from_utf8(out.stdout).unwrap() + &String::from_utf8(out.stderr).unwrap())
}
#[test]
fn an_agent_waits_through_a_restart_and_hears_calmly_when_the_board_is_away() {
    let mut program = Program::new();
    let place = Place::new(program.home.join("agent"));
    program.ok("dev", &["join", &program.seat("dev-a")]);
    for title in ["One", "Two"] {
        program.leader("task_create", json!({ "title": title, "summary": "s", "body": "x", "assignee": "dev-a" }));
    }
    place.say(Standing::Here).unwrap();
    program.ok("dev", &["claim", "T-1"]);
    let saved = |program: &Program| told(&program.leader("task_log", json!({ "id": "T-1" }))).to_string();

    // It was told that the board comes back, so the command is only slower.
    place.say(Standing::Restarting).unwrap();
    program.stop();
    let mut command = program.command();
    command.args(["save", "T-1", "--done", "through it", "--next", "x"]).current_dir(&*program.work).env("AGENT_COMMS_THREAD", "dev").env("AGENT_COMMS_HOLD", program.home.join("agent"));
    let mut waiting = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    std::thread::sleep(Duration::from_secs(2));
    assert!(waiting.try_wait().unwrap().is_none(), "it waits");
    program.start();
    let out = waiting.wait_with_output().unwrap();
    let (code, said) = (out.status.code().unwrap(), String::from_utf8(out.stdout).unwrap());
    assert_eq!(code, 0);
    matches(&said, "T-1");
    matches(&saved(&program), "through it");

    // It went without a word. Nothing sounds like a mistake, and nothing is tried for long.
    place.say(Standing::Away).unwrap();
    program.stop();
    let begun = Instant::now();
    let kept = beside(&program, &["save", "T-1", "--done", "while away", "--next", "y"], None);
    assert_eq!(kept.0, 0);
    matches(&kept.1, "Nothing is wrong with your work. Your command was kept");
    let refused = beside(&program, &["claim", "T-2"], None);
    assert_eq!(refused.0, 0);
    matches(&refused.1, "nothing was changed(?s:.*)then end your turn");
    matches(&beside(&program, &["me"], None).1, "still away(?s:.*)End your turn now");
    assert!(begun.elapsed() < Duration::from_secs(20));
    lacks(&(kept.1 + &refused.1), "(?i)error|fail|try again");

    // Back: what was kept is done once, also when it is sent twice.
    program.start();
    place.say(Standing::Here).unwrap();
    place.send(&|one| {
        let args: Vec<&str> = one.args.iter().map(String::as_str).collect();
        let first = beside(&program, &args, Some(&one.once));
        let second = beside(&program, &args, Some(&one.once));
        assert_eq!(first, second, "the same answer");
        assert_eq!(first.0, 0, "{}", first.1);
        first
    });
    matches(&place.sent().unwrap(), "board save T-1: Done");
    let log = saved(&program);
    assert_eq!(log.matches("while away").count(), 1, "{log}");
    // Such an answer can hold a login, and logins are not to be read in the database.
    let stored = ["board.sqlite", "board.sqlite-wal"].map(|file| fs::read(program.home.join(file)).unwrap_or_default()).concat();
    let stored = String::from_utf8_lossy(&stored);
    matches(&stored, "once:");
    lacks(&stored, r#""body":\{|"saved":"T-1""#);
    assert!(!place.holds_some());
}
#[test]
fn a_restart_asks_nobody_to_stop_and_says_that_it_comes_back() {
    let mut program = Program::new();
    let file = program.home.join("server.json");
    let before = fs::metadata(&file).unwrap().modified().unwrap();
    matches(&program.ok("", &["stop", "--restart"]), "starts again");
    until(|| fs::metadata(&file).is_ok_and(|file| file.modified().unwrap() > before));
    program.known();
    eq!(told(&program.leader("state", json!({})))["paused"], Value::Null);
}

#[test]
fn a_start_is_paused_without_autostart_and_a_restart_leaves_that_as_it_was() {
    let mut it = Program::new();
    let paused = |it: &Program| {
        let answer = post(&format!("{}/leader/state", it.url), &vec![("cookie", format!("board={}", it.key))], b"{}", Duration::from_secs(60)).unwrap();
        !serde_json::from_slice::<Value>(&answer.body).unwrap()["paused"].is_null()
    };
    let again = |it: &mut Program| {
        fs::remove_file(it.home.join("running")).unwrap();
        assert!(it.command().args(["stop", "--restart"]).status().unwrap().success());
        until(|| it.home.join("running").exists());
        it.known();
    };
    assert!(!paused(&it));
    again(&mut it);
    assert!(!paused(&it), "work goes on over a restart");
    it.stop();
    it.start_with(&["start"]);
    assert!(paused(&it));
    again(&mut it);
    assert!(paused(&it), "a pause stays over a restart");
    it.stop();
    it.start();
    assert!(!paused(&it));
}

const ADDRESS: &str = "my-pc.tail1234.ts.net";
/// What Tailscale Serve sends on, with the host that the caller wrote.
fn through(host: &str, more: &[(&'static str, &str)]) -> Headers {
    let mut all: Headers = vec![("host", host.into()), ("x-forwarded-for", "100.64.0.7".into()), ("x-forwarded-host", host.into()), ("x-forwarded-proto", "https".into()), ("origin", format!("https://{ADDRESS}"))];
    for (key, value) in more {
        all.retain(|(known, _)| known != key);
        all.push((key, value.to_string()));
    }
    all.retain(|(_, value)| !value.is_empty());
    all
}

#[test]
fn a_device_opens_what_was_built_in_a_folder_that_cannot_act_on_the_board() {
    let board = board();
    let mut options = ServerOptions::default();
    options.results = Some(Box::new(|id, _, _, _| Ok(format!("http://{}.localhost:5/game/index.html", id.to_lowercase()))));
    options.result_files = Some(Box::new(|id, path| (200, format!("{id} {path}").into_bytes(), "text/html; charset=utf-8".into())));
    let running = serve(&board, options);
    let base = format!("http://127.0.0.1:{}", running.port);
    let ask = |action: &str, body: Value, headers: Headers| send(&format!("{base}/leader/{action}"), &body, headers);
    let here = || -> Headers { vec![("cookie", "board=k".into())] };
    ask("remote_set", json!({ "address": format!("https://{ADDRESS}") }), here());
    let code = told(&ask("device_code", json!({}), here()))["code"].clone();
    let done = ask("device_login", json!({ "code": code, "name": "Pixel" }), through(ADDRESS, &[]));
    let own = done.header("set-cookie").unwrap().split(';').next().unwrap().to_string();
    let device = || through(ADDRESS, &[("cookie", &own)]);
    assert_eq!(ask("task_create", json!({ "kind": "goal", "title": "Game", "body": "x", "target": "https://github.com/me/game" }), here()).status, 200);

    // On the PC it keeps an address of its own.
    eq!(told(&ask("result_open", json!({ "id": "T-1" }), here()))["url"], "http://t-1.localhost:5/game/index.html");
    assert_eq!(ask("result_open", json!({ "id": "T-1" }), through(ADDRESS, &[])).status, 401);
    let url = told(&ask("result_open", json!({ "id": "T-1" }), device()))["url"].as_str().unwrap().to_string();
    matches(&url, r"^/play/[0-9a-f]{32}/game/index\.html$");

    // The page has no cookie, and its own files come with the origin "null".
    let get = |path: &str, more: &[(&'static str, &str)]| load(&format!("{base}{path}"), &through(ADDRESS, more), LONG).unwrap();
    let page = get(&url, &[("origin", "null")]);
    assert_eq!((page.status, page.text().as_str()), (200, "t-1 /game/index.html"));
    let walls = page.header("content-security-policy").unwrap().to_string();
    matches(&walls, "^sandbox allow-scripts");
    lacks(&walls, "same-origin|escape|top-navigation");
    assert_eq!(page.header("access-control-allow-origin").unwrap(), "*");
    // What it sends to the board is refused, even with the login.
    assert_eq!(ask("state", json!({}), through(ADDRESS, &[("cookie", &own), ("origin", "null")])).status, 403);
    let wrong = get("/play/00000000000000000000000000000000/game/index.html", &[]);
    assert_eq!(wrong.status, 404);
    matches(wrong.header("content-security-policy").unwrap(), "^sandbox");
    assert_eq!(load(&format!("{base}{url}"), &vec![], LONG).unwrap().status, 404, "only through Tailscale");

    // It ends with the login of the device.
    let seen = told(&ask("state", json!({}), here()))["remote"]["devices"].clone();
    ask("device_delete", json!({ "id": seen[0]["id"] }), here());
    assert_eq!(get(&url, &[]).status, 404);
    running.close();
}

#[test]
fn another_device_gets_in_only_through_tailscale_with_a_login_of_its_own() {
    let board = board();
    let running = serve(&board, ServerOptions::default());
    let base = format!("http://127.0.0.1:{}", running.port);
    let local = format!("127.0.0.1:{}", running.port);
    let ask = |action: &str, body: Value, headers: Headers| send(&format!("{base}/leader/{action}"), &body, headers);
    let here = || -> Headers { vec![("cookie", "board=k".into())] };
    let status = |action: &str, headers: Headers| ask(action, json!({}), headers).status;

    // Off after an install, and only for names that lead nowhere else.
    assert_eq!(status("state", through(ADDRESS, &[])), 403);
    assert_eq!(status("device_code", here()), 400);
    for bad in ["https://board.example.com", "http://my-pc.tail1234.ts.net", "ts.net", "a.ts.net", "https://my-pc.tail1234.ts.net/x", "my-pc.tail1234.ts.net.evil.com", "my-pc.tail1234.ts.net:47600x"] {
        assert_eq!(ask("remote_set", json!({ "address": bad }), here()).status, 400, "{bad}");
    }
    assert_eq!(told(&ask("remote_set", json!({ "address": format!("https://{}/", ADDRESS.to_uppercase()) }), here()))["address"], ADDRESS);

    // The page is there, but nothing of the board, and the key of the leader does not count.
    assert_eq!(load(&format!("{base}/"), &through(ADDRESS, &[]), LONG).unwrap().status, 200);
    assert_eq!(load(&format!("{base}/leader/events"), &through(ADDRESS, &[]), LONG).unwrap().status, 401);
    let key = format!("board=k; board-{0}=k; __Host-board-{0}=k", running.port);
    assert_eq!(status("state", through(ADDRESS, &[("cookie", &key)])), 401);
    assert_ne!(ask("login", json!({ "key": "k" }), through(ADDRESS, &[])).status, 200);
    assert_eq!(send(&format!("{base}/agent/join"), &json!({}), through(ADDRESS, &[])).status, 404);
    // Somebody in the network who writes the host of this PC is still not on it.
    assert_eq!(status("state", through(&local, &[("cookie", "board=k"), ("origin", "")])), 403);
    assert_eq!(ask("login", json!({ "key": "k" }), through(&local, &[("origin", "")])).status, 403);
    for mark in ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded"] {
        assert_eq!(status("state", [here(), vec![(mark, "x".into())]].concat()), 403, "{mark}");
    }

    // A code works once, and wrong ones use it up.
    let code = || told(&ask("device_code", json!({}), here()))["code"].clone();
    let sign_in = |code: &Value| ask("device_login", json!({ "code": code, "name": "Pixel" }), through(ADDRESS, &[]));
    let first = code();
    assert_eq!(sign_in(&json!("aaaaa-aaaaa")).status, 400);
    assert_eq!(ask("device_login", json!({ "code": first }), through(ADDRESS, &[("tailscale-funnel-request", "?1")])).status, 403);
    assert_eq!(ask("device_login", json!({ "code": first }), through(ADDRESS, &[("origin", "https://evil.test")])).status, 403);
    assert_eq!(ask("device_login", json!({ "code": first }), through(ADDRESS, &[("origin", "")])).status, 403);
    assert_eq!(ask("device_login", json!({ "code": first }), through(ADDRESS, &[("x-forwarded-proto", "http")])).status, 403);
    let done = sign_in(&first);
    let cookie = done.header("set-cookie").unwrap().to_string();
    matches(&cookie, "^__Host-board-\\d+=[\\w-]{43}; Secure; HttpOnly; SameSite=Strict; Path=/;");
    assert!(!done.text().contains(cookie.split(['=', ';']).nth(1).unwrap()));
    assert_eq!(sign_in(&first).status, 400, "it was used");
    let used_up = code();
    for _ in 0..5 {
        assert_eq!(sign_in(&json!("aaaaa-aaaaa")).status, 400);
    }
    matches(&sign_in(&used_up).text(), "This code is over");

    // The device can work, but let nobody in and turn nothing off.
    let own = cookie.split(';').next().unwrap();
    let device = |more: &[(&'static str, &str)]| through(ADDRESS, &[&[("cookie", own)], more].concat());
    let state = told(&ask("state", json!({}), device(&[])));
    eq!(state["remote"], json!({ "device": "Pixel" }));
    assert_eq!(ask("channel", json!({ "name": "phone" }), device(&[])).status, 200);
    for action in ["remote_set", "device_code", "device_delete", "shut_down", "access_look", "access_end"] {
        assert_eq!(status(action, device(&[])), 403, "{action}");
    }
    assert_eq!(status("state", device(&[("origin", "https://evil.test")])), 403);
    assert_eq!(status("state", device(&[("tailscale-funnel-request", "?1")])), 403);
    // Its login is worth nothing on the PC itself.
    assert_eq!(status("state", vec![("cookie", own.into())]), 401);

    // Removed: what it has open ends at once, and its login is over. The page on the PC stays open.
    let seen = told(&ask("state", json!({}), here()))["remote"]["devices"].clone();
    eq!(seen[0]["name"], "Pixel");
    let token = own.split('=').nth(1).unwrap();
    let kept: String = board.lock().db.query_row("SELECT token_hash FROM devices", [], |row| row.get(0)).unwrap();
    assert!(kept != token && kept.len() == 64);
    let open = |headers: Headers| {
        let mut page = TcpStream::connect(("127.0.0.1", running.port)).unwrap();
        page.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let lines: String = headers.iter().map(|(key, value)| format!("{key}: {value}\r\n")).collect();
        write!(page, "GET /leader/events HTTP/1.1\r\n{lines}\r\n").unwrap();
        let mut start = [0; 12];
        page.read_exact(&mut start).unwrap();
        assert_eq!(&start, b"HTTP/1.1 200");
        page
    };
    let mut away = open(device(&[]));
    let mut at_home = open(vec![("host", local.clone()), ("cookie", "board=k".into())]);
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(ask("device_delete", json!({ "id": seen[0]["id"] }), here()).status, 200);
    let (mut got, mut one) = (Vec::new(), [0]);
    while !got.ends_with(b"\r\n0\r\n\r\n") {
        away.read_exact(&mut one).expect("it ends");
        got.push(one[0]);
    }
    at_home.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
    assert!(at_home.read_to_end(&mut Vec::new()).is_err(), "it goes on");
    assert_eq!(status("state", device(&[])), 401);

    // Turned off, nobody gets in.
    let last = code();
    ask("remote_set", json!({ "address": "" }), here());
    assert_eq!(sign_in(&last).status, 403);
    running.close();
}

#[test]
fn an_agent_hears_that_a_misspelt_name_was_corrected() {
    let board = board();
    let token = {
        let board = board.lock();
        v(board.open_seat(&LEADER, &json!({ "name": "anarquia" })));
        let code = v(board.open_seat(&LEADER, &json!({ "name": "dev-a" })))["code"].clone();
        v(board.join(&json!({ "code": code }), None))["token"].clone()
    };
    let running = serve(&board, ServerOptions::default());
    let post = |text: &str| send(&format!("http://127.0.0.1:{}/agent/post", running.port), &json!({ "to": "anabria", "text": text }), bearer(&token)).text();
    let said: Value = serde_json::from_str(&post("Hello anabria")).unwrap();
    matches(said["notice"].as_str().unwrap(), "A name was corrected: anabria is anarquia");
    eq!(said["result"]["told"], json!(["anarquia"]));
    running.close();
}
