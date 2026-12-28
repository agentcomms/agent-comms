//! The holder in the VM: test/hold.test.ts, and what an agent hears while the board is away.
mod common;

use agent_comms::away::{Board, Kept, Place, STILL_AWAY};
use agent_comms::exec;
use agent_comms::hold::{Holder, Link, Way, Ways};
use common::Folder;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn until(what: &str, check: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !check() {
        assert!(Instant::now() < end, "Waited too long: {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}
struct Conn {
    link: Arc<Link>,
    hello: Value,
    heard: Arc<Mutex<Vec<Value>>>,
}
impl Conn {
    fn new(holder: &Holder) -> Conn {
        let (read, board) = std::io::pipe().unwrap();
        let (input, write) = std::io::pipe().unwrap();
        holder.connect(Box::new(input), Box::new(board));
        let heard: Arc<Mutex<Vec<Value>>> = Arc::default();
        let list = heard.clone();
        let way = Way { read: Box::new(read), write: Box::new(write), close: Box::new(|| {}), why: Box::new(String::new) };
        let (link, hello, go) = Link::open(way, move |one| list.lock().push(one)).unwrap();
        go.send(()).unwrap();
        Conn { link, hello, heard }
    }
    fn heard(&self) -> Vec<Value> {
        self.heard.lock().clone()
    }
    fn numbers(&self) -> Vec<i64> {
        self.heard().iter().filter_map(|one| one["n"].as_i64()).collect()
    }
    fn ends(&self) -> Vec<Value> {
        self.heard().into_iter().filter(|one| one.get("turn").is_some()).collect()
    }
    fn open(&self) {
        self.link.call("start", &json!({ "program": "vibe", "folder": "", "session": null, "fresh": "x" })).unwrap();
        self.link.call("initialize", &json!({})).unwrap();
        let session = self.link.call("session/new", &json!({ "cwd": "/", "mcpServers": [] })).unwrap()["sessionId"].clone();
        assert!(session.is_string());
        self.link.say(&json!({ "ready": { "folder": "trains" } }));
    }
    fn prompt(&self, id: &str, text: &str) {
        self.link.say(&json!({ "prompt": { "id": id, "session": "s", "prompt": [{ "type": "text", "text": text }] } }));
    }
}
impl Drop for Conn {
    fn drop(&mut self) {
        self.link.close();
    }
}
type Ran = Arc<Mutex<Vec<Kept>>>;
fn holder(folder: &Folder, alone: u64, code: i32) -> (Arc<Holder>, Place, Ran) {
    let place = Place::new(folder.join("agent"));
    let ran = Ran::default();
    let noted = ran.clone();
    let ways = Ways {
        command: Box::new(|_, _| {
            let mut node = exec::command("node");
            node.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/../test/fake-vibe.mjs"));
            node
        }),
        again: Box::new(move |kept| {
            noted.lock().push(kept.clone());
            (code, "board: T-1 is not yours".into())
        }),
        alone: Duration::from_millis(alone),
    };
    (Holder::new(place.clone(), "b1", ways).unwrap(), place, ran)
}

#[test]
fn a_turn_goes_on_without_the_board_and_nothing_is_lost_or_said_twice() {
    let folder = Folder::new("hold");
    let (holder, place, _) = holder(&folder, 60_000, 0);
    let one = Conn::new(&holder);
    eq!([&one.hello["started"], &one.hello["ready"], &one.hello["old"]], [false; 3]);
    one.open();
    one.prompt("p1", "step");
    until("the command runs", || !one.numbers().is_empty());
    let seen = one.numbers().len() as i64;
    one.link.say(&json!({ "ack": seen }));
    one.link.say(&json!({ "restarting": true }));
    until("it was told", || place.board() == Board::Restarting);
    drop(one);
    // The command ends while nobody listens. `step` never ends its turn, so the next board does that.
    std::thread::sleep(Duration::from_millis(700));
    let two = Conn::new(&holder);
    eq!([&two.hello["turn"], &two.hello["folder"], &two.hello["ready"]], json!(["p1", "trains", true]));
    assert!(two.hello["running"].as_object().unwrap().is_empty(), "it knows that the command is over");
    assert_eq!(place.board(), Board::Here);
    until("it hears what it missed", || two.numbers() == [seen + 1]);
    two.prompt("p1", "step");
    two.link.say(&json!({ "cancel": true }));
    until("the turn ended once", || two.ends().len() == 1);
    eq!([&two.ends()[0]["turn"], &two.ends()[0]["stopReason"], &two.ends()[0]["away"]], json!(["p1", "cancelled", false]));
    // A board that did not note that it sent it sends it again.
    two.prompt("p1", "hi");
    two.prompt("p2", "hi");
    until("only the new one ran", || two.ends().len() == 2);
    eq!(two.ends()[1]["turn"], "p2");
    two.link.say(&json!({ "end": true }));
    holder.wait();
}
#[test]
fn a_program_that_ends_says_so_after_its_turn_also_to_the_next_board() {
    let folder = Folder::new("hold");
    let (holder, _, _) = holder(&folder, 60_000, 0);
    let one = Conn::new(&holder);
    one.open();
    one.prompt("p1", "die");
    drop(one);
    std::thread::sleep(Duration::from_millis(500));
    let two = Conn::new(&holder);
    until("both came", || two.heard().len() == 2);
    assert!(two.heard()[0]["error"].is_string() && two.heard()[1]["gone"].is_string());
    two.link.say(&json!({ "ack": 2 }));
    holder.wait();
}
#[test]
fn a_turn_ends_by_itself_when_the_board_stays_away() {
    let folder = Folder::new("hold");
    let (holder, place, _) = holder(&folder, 200, 0);
    let one = Conn::new(&holder);
    one.open();
    one.prompt("p1", "hang");
    until("it works", || !one.numbers().is_empty());
    std::thread::sleep(Duration::from_millis(500));
    assert!(one.ends().is_empty(), "not while the board is there");
    drop(one);
    until("it is away", || place.board() == Board::Away);
    std::thread::sleep(Duration::from_millis(900));
    let two = Conn::new(&holder);
    until("it ended", || two.ends().len() == 1);
    eq!([&two.ends()[0]["stopReason"], &two.ends()[0]["away"]], json!(["cancelled", true]));
    two.link.say(&json!({ "end": true }));
    holder.wait();
}
#[test]
fn commands_are_kept_once_and_the_agent_hears_what_became_of_them() {
    let folder = Folder::new("hold");
    let (holder, place, ran) = holder(&folder, 60_000, 1);
    let one = Conn::new(&holder);
    one.open();
    drop(one);
    until("it is away", || place.board() == Board::Away);
    let run = |args: &[&str]| place.answer(&Kept { args: args.iter().map(ToString::to_string).collect(), cwd: "/x".into(), stdin: None, once: args.join("-"), begun: false }).unwrap();
    let save = run(&["save", "T-1", "--done", "x"]);
    assert!(save.contains("Nothing is wrong with your work. Your command was kept") && save.contains("Do not run it again"), "{save}");
    let claim = run(&["claim", "T-2"]);
    assert!(claim.contains("nothing was changed") && !claim.contains("kept"), "{claim}");
    let third = run(&["post", "general", "hello"]);
    assert!(third.starts_with("The board is still away. Your command was kept") && third.contains("End your turn now."), "{third}");
    let two = Conn::new(&holder);
    two.prompt("p1", "access?");
    until("it answered", || two.ends().len() == 1);
    eq!(ran.lock().iter().map(|kept| kept.once.clone()).collect::<Vec<_>>(), ["save-T-1---done-x", "post-general-hello"], "in their order");
    let said = two.heard().iter().filter_map(|one| one["update"]["content"]["text"].as_str().map(String::from)).collect::<String>();
    assert!(said.contains("- board save T-1: It did not work: board: T-1 is not yours\n- board post general:"), "{said}");
    assert!(!place.holds_some() && place.sent().is_none(), "it hears that once");
    two.link.say(&json!({ "end": true }));
    holder.wait();
}
#[test]
fn a_kept_command_stays_when_the_board_goes_away_again() {
    let folder = Folder::new("hold");
    let place = Place::new(folder.join("agent"));
    place.answer(&Kept { args: vec!["submit".into(), "T-1".into()], ..Kept::default() }).unwrap();
    place.send(&|_| (STILL_AWAY, String::new()));
    assert!(place.holds_some());
    place.send(&|_| (0, String::new()));
    assert!(!place.holds_some());
    // The next holder, such as one of a newer version, still tells it.
    let (_holder, place, _) = holder(&folder, 60_000, 0);
    assert_eq!(place.sent().unwrap(), "[agent-comms board] The board is back. It got what you ran meanwhile:\n- board submit T-1: Done.");
}
#[test]
fn a_program_that_was_replaced_finds_the_new_one() {
    // This is how Linux names it. Kept commands could not run then, and were lost.
    assert_eq!(exec::in_place(Path::new("/opt/agent-comms/agent-comms (deleted)")), Path::new("/opt/agent-comms/agent-comms"));
    assert_eq!(exec::in_place(Path::new("/opt/agent-comms/agent-comms")), Path::new("/opt/agent-comms/agent-comms"));
}
