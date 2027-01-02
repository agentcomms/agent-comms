//! What the tests share. Everything that the board gives is compared as JSON, the way agents and the page see it.
#![allow(dead_code)]

use agent_comms::board::{Actor, Board, CodeCopy, LEADER, Unfinished};
use agent_comms::db::open_database;
use agent_comms::error::Res;
use agent_comms::http::{Answer, Headers};
use agent_comms::js::{self, truthy};
use agent_comms::vm_design::Design;
use agent_comms::waker::{Runner, Shared, State, WakerOptions};
use base64::{Engine, prelude::BASE64_STANDARD};
use parking_lot::{Mutex, ReentrantMutex, ReentrantMutexGuard};
use serde::Serialize;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};

/// Compares two things as JSON.
#[macro_export]
macro_rules! eq {
    ($left:expr, $right:expr $(, $($note:tt)+)?) => { assert_eq!(serde_json::json!($left), serde_json::json!($right) $(, $($note)+)?) };
}
#[macro_export]
macro_rules! ne {
    ($left:expr, $right:expr $(, $($note:tt)+)?) => { assert_ne!(serde_json::json!($left), serde_json::json!($right) $(, $($note)+)?) };
}

pub struct Team {
    pub shared: Shared,
    pub lead: Actor,
    pub a: Actor,
    pub b: Actor,
    clock: Arc<AtomicI64>,
}
impl Team {
    pub fn board(&self) -> ReentrantMutexGuard<'_, Board> {
        self.shared.lock()
    }
    pub fn enter(&self, name: &str, role: &str) -> Actor {
        let board = self.board();
        let code = v(board.open_seat(&LEADER, &json!({ "name": name, "role": role })))["code"].clone();
        let joined = v(board.join(&json!({ "code": code, "thread": format!("thread:{name}") }), None));
        board.login(s(&joined["token"]), None).unwrap()
    }
    pub fn clock(&self) -> Arc<AtomicI64> {
        self.clock.clone()
    }
    pub fn pass(&self, minutes: i64) -> i64 {
        self.clock.fetch_add(minutes * 60_000, Ordering::SeqCst) + minutes * 60_000
    }
}
pub fn setup() -> Team {
    let clock = Arc::new(AtomicI64::new(1_000_000_000_000));
    let now = clock.clone();
    let nobody = Actor::new("", "");
    let mut team = Team { shared: ReentrantMutex::new(Board::with_clock(open_database(":memory:").unwrap(), move || now.load(Ordering::SeqCst))), lead: nobody.clone(), a: nobody.clone(), b: nobody, clock };
    team.lead = team.enter("lead", "coordinator");
    team.a = team.enter("dev-a", "dev");
    team.b = team.enter("dev-b", "dev");
    team
}
/// A team of which each lives in a VM.
pub fn housed() -> Team {
    let team = setup();
    let board = team.board();
    for (i, seat) in ["lead", "dev-a", "dev-b"].iter().enumerate() {
        let vm = format!("agent-{}", i + 1);
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", 11 + i) })));
        let code = v(board.set_vm(&LEADER, &json!({ "seat": seat, "vm": vm })))["code"].clone();
        board.note_vm(&vm, "ready", "").unwrap();
        let joined = v(board.join(&json!({ "code": code, "thread": "vibe" }), Some(&vm)));
        board.login(s(&joined["token"]), Some(&vm)).unwrap();
    }
    drop(board);
    team
}
type Hook = Box<dyn Fn(&str) + Send + Sync>;
/// Runs agents that only write down what they are told.
#[derive(Default)]
pub struct Runs {
    pub states: Value,
    pub sent: Mutex<Vec<String>>,
    pub restart: Option<Hook>,
    pub doing: Option<fn(&str) -> &'static str>,
    pub end_sleep: Option<Hook>,
    pub push_work: Option<Box<dyn Fn(&Unfinished) -> Res<()> + Send + Sync>>,
    pub renew_copy: Option<Box<dyn Fn(&CodeCopy) -> Res<bool> + Send + Sync>>,
    pub reachable: Option<Box<dyn Fn() -> bool + Send + Sync>>,
    pub has_3d: bool,
}
impl Runs {
    pub fn sent(&self) -> Vec<String> {
        self.sent.lock().clone()
    }
    pub fn clear(&self) {
        self.sent.lock().clear();
    }
}
pub fn runs(states: Value) -> Runs {
    Runs { states, ..Runs::default() }
}
impl Runner for Runs {
    fn state(&self, seat: &str) -> Res<State> {
        Ok(if self.states[seat] == "busy" { State::Busy } else { State::Idle })
    }
    fn send(&self, seat: &str, message: &str) -> Res<()> {
        self.sent.lock().push(format!("{seat}: {message}"));
        Ok(())
    }
    fn cut_in(&self, seat: &str, message: &str) -> Res<()> {
        self.sent.lock().push(format!("{seat} in its turn: {message}"));
        Ok(())
    }
    fn has_3d(&self) -> bool {
        self.has_3d
    }
    fn restarts(&self) -> bool {
        self.restart.is_some()
    }
    fn restart(&self, seat: &str) -> Res<()> {
        self.restart.iter().for_each(|hook| hook(seat));
        Ok(())
    }
    fn doing(&self, seat: &str) -> String {
        self.doing.map_or("", |doing| doing(seat)).into()
    }
    fn reachable(&self, _: &str) -> bool {
        self.reachable.as_ref().is_none_or(|reachable| reachable())
    }
    fn end_sleep(&self, vm: &str) -> Res<()> {
        self.end_sleep.iter().for_each(|hook| hook(vm));
        Ok(())
    }
    fn push_work(&self, work: &Unfinished) -> Res<()> {
        self.push_work.as_ref().map_or(Ok(()), |push| push(work))
    }
    fn renew_copy(&self, copy: &CodeCopy) -> Res<bool> {
        self.renew_copy.as_ref().map_or(Ok(false), |renew| renew(copy))
    }
}
pub fn options() -> WakerOptions {
    WakerOptions { browse_minutes: 30.0, cli: "C:/board/cli.ts".into() }
}

/// What came back, as JSON.
#[track_caller]
pub fn v<T: Serialize>(got: Res<T>) -> Value {
    serde_json::to_value(got.unwrap()).unwrap()
}
#[track_caller]
pub fn throws<T>(got: Res<T>, words: &str) {
    match got {
        Ok(_) => panic!("Nothing was refused. Expected: {words}"),
        Err(error) => matches(&error.to_string(), words),
    }
}
#[track_caller]
pub fn matches(words: &str, pattern: &str) {
    assert!(js::pattern(pattern).is_match(words), "{pattern}\nis not in: {words}");
}
#[track_caller]
pub fn lacks(words: &str, pattern: &str) {
    assert!(!js::pattern(pattern).is_match(words), "{pattern}\nis in: {words}");
}
pub fn is(words: &str, pattern: &str) -> bool {
    js::pattern(pattern).is_match(words)
}
/// Who a value of the board speaks of: `{ name, role }`.
pub fn actor(value: &Value) -> Actor {
    Actor::new(s(&value["name"]), s(&value["role"]))
}
#[track_caller]
pub fn slice(value: &Value, from: usize, to: usize) -> Value {
    match value {
        Value::String(words) => json!(js::slice(words, from, to)),
        _ => json!(list(value).into_iter().take(to).skip(from).collect::<Vec<_>>()),
    }
}
/// A text of the board.
#[track_caller]
pub fn s(value: &Value) -> &str {
    value.as_str().unwrap_or_else(|| panic!("{value} is no text"))
}
#[track_caller]
pub fn int(value: &Value) -> i64 {
    value.as_i64().unwrap_or_else(|| panic!("{value} is no number"))
}
#[track_caller]
pub fn list(value: &Value) -> Vec<Value> {
    value.as_array().unwrap_or_else(|| panic!("{value} is no list")).clone()
}
#[track_caller]
pub fn count(value: &Value) -> usize {
    value.as_str().map_or_else(|| list(value).len(), js::len)
}
#[track_caller]
pub fn last(value: &Value, back: usize) -> Value {
    let all = list(value);
    all.len().checked_sub(back).map_or(Value::Null, |at| all[at].clone())
}
#[track_caller]
pub fn map<T: Serialize>(value: &Value, with: impl Fn(&Value) -> T) -> Value {
    json!(list(value).iter().map(with).collect::<Vec<_>>())
}
#[track_caller]
pub fn filter(value: &Value, test: impl Fn(&Value) -> bool) -> Value {
    json!(list(value).into_iter().filter(|one| test(one)).collect::<Vec<_>>())
}
#[track_caller]
pub fn find(value: &Value, test: impl Fn(&Value) -> bool) -> Value {
    list(value).into_iter().find(|one| test(one)).unwrap_or_default()
}
#[track_caller]
pub fn some(value: &Value, test: impl Fn(&Value) -> bool) -> bool {
    list(value).iter().any(test)
}
#[track_caller]
pub fn every(value: &Value, test: impl Fn(&Value) -> bool) -> bool {
    list(value).iter().all(test)
}
#[track_caller]
pub fn includes(all: &Value, one: &Value) -> bool {
    match all {
        Value::String(words) => words.contains(s(one)),
        _ => list(all).contains(one),
    }
}
#[track_caller]
pub fn sorted(value: &Value) -> Value {
    let mut all = list(value);
    all.sort_by_key(js::string);
    json!(all)
}
#[track_caller]
pub fn join(value: &Value, between: &str) -> String {
    list(value).iter().map(js::string).collect::<Vec<_>>().join(between)
}
#[track_caller]
pub fn texts(messages: &Value) -> Value {
    map(messages, |m| m["text"].clone())
}
pub fn or(value: &Value, other: &Value) -> Value {
    if value.is_null() { other.clone() } else { value.clone() }
}
pub fn yes(value: &Value) -> bool {
    truthy(value)
}
/// `{ ...one, ...other }`
pub fn merge(all: &[&Value]) -> Value {
    json!(all.iter().filter_map(|one| one.as_object()).flatten().map(|(key, value)| (key.clone(), value.clone())).collect::<serde_json::Map<_, _>>())
}
/// `[...one, ...other]`
pub fn concat(all: &[&Value]) -> Value {
    json!(all.iter().flat_map(|one| list(one)).collect::<Vec<_>>())
}
pub fn bytes(words: &str) -> String {
    BASE64_STANDARD.encode(words)
}
pub fn unbytes(words: &str) -> String {
    String::from_utf8(BASE64_STANDARD.decode(words).unwrap()).unwrap()
}
pub fn design(value: &Value) -> Design {
    serde_json::from_value(value.clone()).unwrap()
}
pub fn sealed(board: &Board, name: &str) -> Value {
    json!({ "github": board.sealed_key(name, "github").unwrap(), "mistral": board.sealed_key(name, "mistral").unwrap() })
}

/// An empty folder that goes away with the test.
pub struct Folder(pub PathBuf);
impl Folder {
    pub fn new(name: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let folder = std::env::temp_dir().join(format!("agent-comms-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&folder).unwrap();
        Folder(folder.canonicalize().map(|at| PathBuf::from(at.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap())
    }
}
impl std::ops::Deref for Folder {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
/// Runs git and gives what it says.
#[track_caller]
pub fn git(args: &[&str]) -> String {
    let mut all = vec!["-c", "user.name=t", "-c", "user.email=t@example.test"];
    all.extend(args);
    let mut command = agent_comms::exec::command("git");
    command.args(&all);
    String::from_utf8(agent_comms::exec::run(command, None, std::time::Duration::from_secs(60)).unwrap()).unwrap().trim().to_string()
}

/// An answer to give in place of another server.
pub fn answer(status: u16, body: impl Into<Vec<u8>>) -> Answer {
    Answer { status, headers: vec![], body: body.into() }
}
/// The key that a call came with.
pub fn key_of(headers: &Headers, name: &str) -> Option<String> {
    headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.clone())
}
/// Waits until this is so, for what happens beside the test.
#[track_caller]
pub fn until(test: impl Fn() -> bool) {
    for _ in 0..500 {
        if test() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("It did not happen within 5 seconds.");
}
/// Asks a server on this PC under another name, or for a path that no client would send.
pub fn ask(port: u16, path: &str, host: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap();
    let mut all = Vec::new();
    stream.read_to_end(&mut all).unwrap();
    let all = String::from_utf8_lossy(&all).into_owned();
    let (head, body) = all.split_once("\r\n\r\n").unwrap();
    let kind = head.lines().find_map(|line| line.split_once(": ").filter(|(key, _)| key.eq_ignore_ascii_case("content-type"))).map_or("", |(_, kind)| kind);
    (head[9..12].parse().unwrap(), kind.to_string(), body.to_string())
}
/// The path of a file of the TypeScript.
pub fn source(name: &str) -> String {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src").join(name).canonicalize().unwrap();
    file.to_string_lossy().trim_start_matches(r"\\?\").replace('\\', "/")
}
/// The same, as Node wants it in an import.
pub fn module(name: &str) -> String {
    format!("file:///{}", source(name).trim_start_matches('/'))
}
/// The real program of Node. The one on the path can be a small one that starts it, and to stop that one leaves Node running.
pub fn node_program() -> &'static str {
    static FOUND: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    FOUND.get_or_init(|| {
        let mut command = agent_comms::exec::command("node");
        command.args(["-p", "process.execPath"]);
        String::from_utf8(agent_comms::exec::run(command, None, std::time::Duration::from_secs(20)).unwrap()).unwrap().trim().into()
    })
}
/// Runs a script in Node, and gives what it prints.
#[track_caller]
pub fn node(script: &str) -> String {
    let mut command = agent_comms::exec::command(node_program());
    command.args(["--input-type=module", "-e", script]);
    match agent_comms::exec::run(command, None, std::time::Duration::from_secs(60)) {
        Ok(out) => String::from_utf8(out).unwrap(),
        Err(error) => panic!("{}", error.message),
    }
}
/// One input with more in it.
pub fn joined_with(mut one: Value, more: Value) -> Value {
    for (key, value) in more.as_object().unwrap() {
        one[key] = value.clone();
    }
    one
}
