//! Agents, whose programs are played by test/fake-*.mjs: test/agents.test.ts. The holder that is in the VM otherwise runs here in the same process.
mod common;

use agent_comms::agents::{Access, Agents, Needs};
use agent_comms::away::Place;
use agent_comms::board::{Actor, Board, LEADER, Piece};
use agent_comms::db::open_database;
use agent_comms::error::Res;
use agent_comms::exec;
use agent_comms::hold::{Holder, Way, Ways};
use agent_comms::looked::Looked;
use agent_comms::program::ProgramId;
use agent_comms::waker::Shared;
use base64::{Engine, prelude::BASE64_STANDARD};
use common::{Folder, matches, s, throws, v};
use parking_lot::{Mutex, ReentrantMutex};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const ME: &str = "dev-a";

/// The VM: at most one holder, and what was started in it.
struct Vm {
    folder: Folder,
    holder: Mutex<Option<(Arc<Holder>, Arc<AtomicBool>)>>,
    starts: Arc<Mutex<Vec<(String, String, bool)>>>,
    out: Arc<AtomicBool>,
    build: Mutex<String>,
    state: Mutex<&'static str>,
    connections: AtomicUsize,
}
impl Vm {
    fn open(&self) -> Res<Way> {
        self.connections.fetch_add(1, Ordering::SeqCst);
        let mut there = self.holder.lock();
        if there.as_ref().is_none_or(|(_, over)| over.load(Ordering::SeqCst)) {
            let (starts, out) = (self.starts.clone(), self.out.clone());
            let ways = Ways {
                command: Box::new(move |id, start| {
                    starts.lock().push((id.id().into(), start.folder.clone(), start.session.is_some()));
                    let mut node = exec::command("node");
                    node.arg(format!("{}/../test/fake-{}.mjs", env!("CARGO_MANIFEST_DIR"), id.id()));
                    if out.load(Ordering::SeqCst) {
                        node.arg("OUT");
                    }
                    node
                }),
                again: Box::new(|_| (0, String::new())),
                alone: Duration::from_secs(60),
            };
            let build = self.build.lock().clone();
            let holder = Holder::new(Place::new(self.folder.join("agent")), &build, ways)?;
            let over = Arc::new(AtomicBool::new(false));
            let (waiting, ended) = (holder.clone(), over.clone());
            thread::spawn(move || {
                waiting.wait();
                ended.store(true, Ordering::SeqCst);
            });
            *there = Some((holder, over));
        }
        let (read, board) = std::io::pipe()?;
        let (input, write) = std::io::pipe()?;
        // As `attach` does, the program file that is there now says so first.
        let mut first = board.try_clone()?;
        std::io::Write::write_all(&mut first, format!("{}\n", json!({ "build": *self.build.lock() })).as_bytes())?;
        drop(first);
        there.as_ref().unwrap().0.connect(Box::new(input), Box::new(board));
        Ok(Way { read: Box::new(read), write: Box::new(write), close: Box::new(|| {}), why: Box::new(String::new) })
    }
}
struct Signed(Arc<Vm>);
impl Access for Signed {
    fn of(&self, _: &str, _: ProgramId) -> &'static str {
        *self.0.state.lock()
    }
    fn lost(&self, _: &str) {
        *self.0.state.lock() = "out";
    }
}
struct Team {
    board: Arc<Shared>,
    vm: Arc<Vm>,
    agents: Arc<Agents>,
    code: Value,
    key: Value,
}
impl Drop for Team {
    fn drop(&mut self) {
        self.agents.close_all(true);
        thread::sleep(Duration::from_millis(50));
    }
}
fn make(board: &Arc<Shared>, vm: &Arc<Vm>) -> Arc<Agents> {
    let there = vm.clone();
    Agents::new(board.clone(), Needs {
        open: Box::new(move |_, _| there.open()), keys: Box::new(|_| Ok(())), servers: Box::new(|_| Ok(json!([]))), access: Arc::new(Signed(vm.clone())), quiet: Duration::from_millis(300), grace: Duration::from_millis(100),
        look: Box::new(|_, path| Ok([b"\x89PNG", path.as_bytes()].concat())), looked: Looked::new(vm.folder.join("looked"), 2, 1_000_000),
    }).unwrap()
}
fn setup() -> Team {
    setup_at("10.87.0.11")
}
fn setup_at(address: &str) -> Team {
    let board = Board::new(open_database(":memory:").unwrap());
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": address })));
    v(board.open_seat(&LEADER, &json!({ "name": ME })));
    let code = v(board.set_vm(&LEADER, &json!({ "seat": ME, "vm": "agent-1" })))["code"].clone();
    let key = v(board.save_key(&LEADER, &json!({ "name": "m", "kind": "mistral", "sealed": "x" })))["id"].clone();
    let board = Arc::new(ReentrantMutex::new(board));
    let vm = Arc::new(Vm { folder: Folder::new("agents"), holder: Mutex::default(), starts: Arc::default(), out: Arc::default(), build: Mutex::new("b1".into()), state: Mutex::new("ready"), connections: AtomicUsize::new(0) });
    let agents = make(&board, &vm);
    Team { board, vm, agents, code, key }
}
impl Team {
    fn ready(self) -> Team {
        self.joins();
        self
    }
    fn joins(&self) {
        let board = self.board.lock();
        board.note_vm("agent-1", "ready", "").unwrap();
        v(board.use_key(&LEADER, &json!({ "scope": "everyone", "kind": "mistral", "key": self.key })));
        v(board.join(&json!({ "code": self.code, "thread": "vibe" }), Some("agent-1")));
    }
    #[track_caller]
    fn until(&self, check: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !check() {
            assert!(Instant::now() < end, "Waited too long. {} {:#?}", self.agents.of(ME), self.rows());
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn rows(&self) -> Vec<Value> {
        self.board.lock().output(&json!({ "seat": ME })).unwrap()
    }
    fn texts(&self, kind: &str) -> Vec<String> {
        self.rows().iter().filter(|row| row["kind"] == kind).map(|row| s(&row["text"]).to_string()).collect()
    }
    fn said(&self) -> Vec<String> {
        self.texts("agent")
    }
    fn is(&self, state: &str) -> bool {
        self.agents.of(ME)["state"] == state
    }
    #[track_caller]
    fn idle(&self) {
        self.until(|| self.is("idle") && self.agents.of(ME)["waiting"] == 0);
    }
    fn say(&self, text: &str) {
        self.agents.say(ME, "you", text).unwrap();
    }
    #[track_caller]
    fn ask(&self, text: &str) -> String {
        self.say(text);
        self.idle();
        self.said().last().cloned().unwrap_or_default()
    }
    fn started(&self) -> usize {
        self.vm.starts.lock().len()
    }
    fn session(&self) -> Option<String> {
        self.board.lock().agent_of(ME).unwrap().session
    }
    fn open(&self) -> bool {
        self.board.lock().turn_open(ME).unwrap()
    }
    fn model(&self) -> String {
        s(&common::find(&self.agents.of(ME)["options"], |one| one["id"] == "model")["value"]).into()
    }
}
fn wait(time: u64) {
    thread::sleep(Duration::from_millis(time));
}

#[test]
fn an_agent_needs_a_vm_that_answers_and_a_key() {
    let team = setup();
    throws(team.agents.say(ME, "you", "hi"), "not connected yet");
    team.board.lock().note_vm("agent-1", "ready", "").unwrap();
    throws(team.agents.say(ME, "you", "hi"), "no Mistral key");
    team.joins();
    v(team.board.lock().open_seat(&LEADER, &json!({ "name": "dev-b" })));
    throws(team.agents.say("dev-b", "you", "hi"), "no VM");
}
#[test]
fn an_agent_runs_with_full_access_its_words_are_joined_and_a_printed_key_is_hidden() {
    let team = setup().ready();
    team.ask("hi");
    assert_eq!(team.said(), ["mode auto-approve, model large, ghp_[hidden]"]);
    assert_eq!(team.ask("ask"), "picked yes");
}
#[test]
fn the_page_shows_what_an_agent_looked_at_and_no_json() {
    let team = setup().ready();
    team.ask("look");
    let step = |key: &str| team.rows().iter().find(|row| row["title"] == key).unwrap()["text"].as_str().unwrap().to_string();
    let picture = |text: &str| text.lines().last().unwrap().trim_start_matches("[picture ").trim_end_matches(']').to_string();
    team.until(|| step("Reading /tmp/b.png").contains("[picture "));
    assert!(step("Read: /tmp/a.png").starts_with("Here:\n[picture "));
    assert!(step("Reading /tmp/b.png").starts_with("Image file (image/png, 70 bytes).\n[picture "));
    eq!(team.agents.looked(&picture(&step("Reading /tmp/b.png"))).unwrap()["base64"], BASE64_STANDARD.encode(b"\x89PNG/tmp/b.png"));
    assert!(team.agents.looked(&picture(&step("Read: /tmp/a.png"))).is_ok());
    assert_eq!(step("Writing 6 todos"), "Updated 6 todos");
    assert_eq!(step("Searching x"), "limit: 5\npattern: x");
    throws(team.agents.looked("../board.sqlite"), "not a picture");
}
#[test]
fn only_the_newest_pictures_are_kept() {
    let folder = Folder::new("looked");
    let looked = Looked::new(folder.join("looked"), 2, 1000);
    let keep = |bytes: &[u8]| {
        thread::sleep(Duration::from_millis(20));
        looked.keep(bytes).unwrap()[9..].trim_end_matches(']').to_string()
    };
    let [one, two, three] = [b"\x89PNG1", b"\x89PNG2", b"\x89PNG3"].map(|bytes| keep(bytes));
    throws(looked.read(&one), "not kept any more");
    assert!(looked.read(&two).is_ok() && looked.read(&three).is_ok());
    let big = keep(&[&b"GIF8"[..], &[0; 996]].concat());
    assert!(big.ends_with(".gif") && looked.read(&big).is_ok());
    throws(looked.read(&three), "not kept any more");
    throws(looked.keep(b"<svg>"), "not a picture");
    throws(looked.keep(&[&b"GIF8"[..], &vec![0; 4_000_000]].concat()), "too big");
}
#[test]
fn messages_wait_for_the_turn_to_end_and_a_turn_can_be_interrupted() {
    let team = setup().ready();
    team.say("hang");
    team.until(|| !team.texts("tool").is_empty());
    assert!(team.agents.is_busy(ME));
    eq!(team.agents.of(ME)["doing"], "sleep");
    team.say("next");
    eq!(team.agents.of(ME)["waiting"], 1);
    team.agents.interrupt(ME).unwrap();
    team.idle();
    assert_eq!(team.said().len(), 1);
    let rows = team.rows();
    eq!(rows.iter().find(|row| row["kind"] == "tool").unwrap()["status"], "stopped");
    assert!(rows.iter().any(|row| row["text"] == "Interrupted."));
    throws(team.agents.interrupt(ME), "not working");
}
#[test]
fn an_agent_that_goes_on_by_itself_is_busy_and_hears_the_next_message_after_that() {
    let team = setup().ready();
    team.say("later");
    team.until(|| team.agents.of(ME)["doing"] == "Writing");
    assert!(team.agents.is_busy(ME));
    team.say("hi");
    eq!(team.agents.of(ME)["waiting"], 1);
    // Between the two turns it is idle for a moment.
    team.until(|| team.said().last().is_some_and(|said| said.starts_with("mode")));
}
#[test]
fn a_waiting_message_can_be_taken_back_or_be_read_at_once() {
    let team = setup().ready();
    team.say("hang");
    team.until(|| team.is("busy"));
    ["one", "two", "three"].iter().for_each(|text| team.say(text));
    let unread = common::list(&team.agents.unread(ME));
    eq!(unread.iter().map(|one| &one["text"]).collect::<Vec<_>>(), ["one", "two", "three"]);
    let id = |at: usize| common::int(&unread[at]["id"]);
    team.agents.unsend(ME, id(0)).unwrap();
    throws(team.agents.unsend(ME, id(0)), "already read");
    team.agents.send_now(ME, id(2)).unwrap();
    team.idle();
    assert_eq!(team.texts("you"), ["hang", "three", "two"]);
    throws(team.agents.send_now(ME, id(2)), "already read");
}
#[test]
fn the_board_can_say_something_during_a_turn_and_only_then() {
    let team = setup().ready();
    team.say("hang");
    team.until(|| !team.texts("tool").is_empty());
    team.say("later");
    team.agents.cut_in(ME, "Hand it in.").unwrap();
    team.until(|| team.texts("you").len() == 2);
    team.idle();
    assert_eq!(team.texts("board").iter().filter(|text| *text == "Hand it in.").count(), 1);
    team.agents.cut_in(ME, "Too late.").unwrap();
    eq!(team.agents.of(ME)["waiting"], 0);
}
#[test]
fn a_chosen_model_stays_after_a_restart_in_the_same_conversation() {
    let team = setup().ready();
    team.ask("hi");
    let session = team.session();
    team.agents.configure(ME, "model", "small").unwrap();
    throws(team.agents.configure(ME, "model", "other"), "does not have");
    team.agents.restart(ME).unwrap();
    matches(&team.ask("hi"), "model small");
    assert_eq!((team.started(), team.session()), (2, session));
    assert!(!team.said().contains(&"old history".to_string()));
}
#[test]
fn a_member_follows_the_default_of_its_role_until_it_has_a_choice_of_its_own() {
    let team = setup().ready();
    let choose = |choices: Value| team.board.lock().edit_role(&LEADER, &json!({ "id": "dev", "choices": choices }));
    team.ask("hi");
    assert!(common::some(&team.board.lock().agent_menu("vibe").unwrap()["models"], |one| one["value"] == "small"), "a role can be given what an agent offered");
    throws(choose(json!({ "mode": "ask" })), "no choice");
    choose(json!({ "model": "small" })).unwrap();
    matches(&team.ask("hi"), "model small");
    team.agents.configure(ME, "model", "large").unwrap();
    matches(&team.ask("hi"), "model large");
    team.agents.configure(ME, "model", "").unwrap();
    assert_eq!(team.model(), "small");
    eq!(team.board.lock().copy_role(&LEADER, &json!({ "name": "Tester", "from": "dev" })).unwrap().choices, json!({ "model": "small" }));
    choose(json!({ "model": "" })).unwrap();
    assert!(team.board.lock().agent_of(ME).unwrap().choices.is_empty());
}
#[test]
fn an_agent_has_a_conversation_for_each_project_in_the_folder_of_its_code() {
    let team = setup().ready();
    let projects = ["trains", "golf"].map(|name| v(team.board.lock().save_project(&LEADER, &json!({ "name": name, "about": "x", "target": format!("https://github.com/me/{name}") })))["id"].clone());
    let made = AtomicUsize::new(0);
    let work = |at: usize| v(team.board.lock().create_task(&LEADER, &json!({ "summary": "s", "title": format!("task {}", made.fetch_add(1, Ordering::SeqCst)), "body": "x", "project": projects[at], "assignee": ME })))["id"].clone();
    let end = |id: &Value| v(team.board.lock().update(&LEADER, &json!({ "id": id, "action": "cancel", "note": "x" })));
    let say = |text: &str| {
        team.ask(text);
        team.session()
    };
    let home = say("hi");
    let first = work(0);
    let trains = say("access?");
    assert_ne!(trains, home);
    assert_eq!(say("hi"), trains, "it stays there");
    end(&first);
    assert_eq!(say("hi"), trains, "also without a task");
    let second = work(1);
    assert_ne!(say("hi"), trains);
    end(&second);
    work(0);
    assert_eq!(say("hi"), trains, "back in the first one, which knows the project");
    assert_eq!(team.vm.starts.lock().iter().map(|start| start.1.clone()).collect::<Vec<_>>(), ["", "trains", "golf", "trains"]);
    assert_eq!(team.said().iter().filter(|text| text.contains("another project")).count(), 1, "only a new conversation hears where it is");
}
#[test]
fn a_picture_that_the_model_refuses_ends_the_conversation_and_not_the_work() {
    let team = setup().ready();
    team.ask("look");
    let first = team.session();
    let bad = || team.agents.say(ME, "board", "bad picture").unwrap();
    bad();
    team.until(|| team.session().is_some_and(|now| Some(&now) != first.as_ref()) && team.is("idle") && team.said().len() == 1);
    let told = team.texts("board").pop().unwrap();
    matches(&told, r"new conversation, because your model could not read a picture[\s\S]*Reading /tmp/b\.png[\s\S]*Run first: board me");
    assert!(team.board.lock().seat(ME).unwrap().alert.is_none());
    matches(&team.ask("hi"), "^mode");
    // What the leader wrote is read in the new one. After that it is no accident any more, and the leader hears of it.
    team.say("bad picture");
    team.until(|| team.board.lock().seat(ME).unwrap().alert.is_some());
    matches(team.board.lock().seat(ME).unwrap().alert.as_deref().unwrap(), "last turn failed");
    assert_eq!(team.texts("you").iter().filter(|text| *text == "bad picture").count(), 1);
}
#[test]
fn a_sound_that_the_model_refuses_ends_the_conversation_too() {
    let team = setup().ready();
    team.ask("look");
    let first = team.session();
    team.agents.say(ME, "board", "bad sound").unwrap();
    team.until(|| team.session().is_some_and(|now| Some(&now) != first.as_ref()) && team.is("idle") && team.said().len() == 1);
    let told = team.texts("board").pop().unwrap();
    matches(&told, r"new conversation, because your model could not read a sound[\s\S]*Do not print a recording as text[\s\S]*Run first: board me");
    assert!(!told.contains("b.png"), "a picture had no part in it");
    assert!(team.board.lock().seat(ME).unwrap().alert.is_none());
    matches(&team.ask("hi"), "^mode");
}
#[test]
fn a_used_up_plan_is_no_broken_turn_and_the_conversation_stays() {
    let team = setup().ready();
    team.ask("look");
    let session = team.session();
    team.say("too much");
    team.until(|| team.board.lock().seat(ME).unwrap().alert.is_some());
    matches(team.board.lock().seat(ME).unwrap().alert.as_deref().unwrap(), "^it used up its plan, and the board tries again every half hour$");
    matches(&team.ask("hi"), "^mode");
    assert_eq!(team.session(), session);
}
#[test]
fn a_renamed_agent_goes_on_in_the_same_conversation() {
    let team = setup().ready();
    team.ask("hi");
    let session = team.session();
    team.say("hang");
    team.until(|| team.is("busy"));
    team.agents.rename(ME, "ann", &|| team.board.lock().rename_seat(&LEADER, &json!({ "name": ME, "to": "ann" })).map(drop)).unwrap();
    eq!(team.agents.of(ME)["state"], "off");
    team.agents.say("ann", "you", "hi").unwrap();
    team.until(|| team.agents.of("ann")["state"] == "idle");
    assert_eq!(team.started(), 2);
    assert_eq!(team.board.lock().agent_of("ann").unwrap().session, session);
}
#[test]
fn a_new_key_and_a_lost_process_both_lead_to_a_fresh_process_at_the_next_message() {
    let team = setup().ready();
    team.ask("hi");
    team.agents.keys_changed("agent-1");
    assert!(team.is("off"));
    team.say("die");
    team.until(|| team.is("off") && team.texts("note").iter().any(|text| text.contains("turn failed")));
    assert!(team.board.lock().seat(ME).unwrap().alert.is_none());
    team.ask("hi");
    assert_eq!(team.started(), 3);
}
#[test]
fn a_turn_that_was_cut_off_is_known_also_to_the_next_board_until_another_turn_ends() {
    let mut team = setup().ready();
    team.ask("hi");
    assert!(!team.open());
    team.say("hang");
    team.until(|| team.is("busy"));
    team.agents.close_all(true);
    assert!(team.open());
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    team.until(|| team.is("idle"));
    assert!(!team.agents.cut_off(ME), "it may go on by itself");
    team.until(|| team.agents.cut_off(ME));
    team.ask("hi");
    assert!(!team.agents.cut_off(ME));
}
#[test]
fn an_agent_hears_about_its_github_key_once_and_again_when_it_changed() {
    let team = setup().ready();
    matches(&team.ask("access?"), "You have no key");
    assert_eq!(team.ask("access?"), "nothing new");
    let key = v(team.board.lock().save_key(&LEADER, &json!({ "name": "g", "kind": "github", "sealed": "x" })))["id"].clone();
    v(team.board.lock().use_key(&LEADER, &json!({ "scope": "everyone", "kind": "github", "key": key })));
    team.agents.keys_changed("agent-1");
    matches(&team.ask("access?"), "gh go there through the board(?s:.*)GraphQL");
}
#[test]
fn many_commands_do_not_push_out_what_was_said() {
    let team = setup();
    let add = |kind: &str, text: &str| team.board.lock().add_output(ME, &Piece { kind, text, ..Piece::default() }).unwrap();
    add("you", "hello");
    (0..2300).for_each(|_| add("tool", "x"));
    let rows = team.rows();
    eq!([&rows[0]["text"], &json!(rows.len())], json!(["hello", 401]));
}
#[test]
fn only_what_changed_is_sent_to_the_page() {
    let team = setup();
    let board = team.board.lock();
    let add = |piece: Piece| board.add_output(ME, &piece).unwrap();
    add(Piece { kind: "agent", key: Some("a"), text: "one", ..Piece::default() });
    add(Piece { kind: "tool", key: Some("b"), text: "ls", title: Some("List"), status: Some("in_progress"), ..Piece::default() });
    let rev = team.rows().last().unwrap()["rev"].clone();
    add(Piece { kind: "agent", key: Some("a"), text: " two", append: true, ..Piece::default() });
    add(Piece { kind: "tool", key: Some("b"), text: "", status: Some("completed"), ..Piece::default() });
    let rows = board.output(&json!({ "seat": ME, "after": rev })).unwrap();
    eq!(rows.iter().map(|row| json!([row["text"], row["title"], row["status"]])).collect::<Vec<_>>(), json!([["one two", "", ""], ["ls", "List", "completed"]]));
}
#[test]
fn an_agent_started_while_its_vm_is_down_starts_when_it_is_up() {
    let team = setup();
    team.agents.start(ME, "hello there", false).unwrap();
    team.agents.resume(ME);
    assert_eq!(team.started(), 0);
    team.joins();
    team.agents.resume(ME);
    team.until(|| !team.said().is_empty());
    team.idle();
    team.agents.close(ME);
    // Later it opens the same conversation, without giving the agent anything to do.
    let before = team.said().len();
    team.agents.resume(ME);
    team.idle();
    assert_eq!((team.started(), team.said().len()), (2, before));
}
#[test]
fn a_pause_does_not_wait_for_a_wait_nor_forever_for_a_command() {
    for (text, at_once) in [("wait", true), ("hang", false)] {
        let team = setup().ready();
        team.say(text);
        team.until(|| team.agents.of(ME)["doing"] != "");
        team.agents.pause(&LEADER).unwrap();
        wait(300);
        assert_eq!(team.agents.working().is_empty(), at_once, "{text}");
        team.until(|| team.agents.working().is_empty());
    }
}
#[test]
fn a_pause_lets_a_command_finish_starts_nothing_new_and_loses_nothing_over_a_restart() {
    let mut team = setup().ready();
    team.say("step");
    throws(team.agents.pause(&Actor::new(ME, "dev")), "Only the leader");
    team.agents.pause(&LEADER).unwrap();
    assert_eq!(team.agents.working(), [ME]);
    matches(&team.agents.pause_note(ME).unwrap(), "Save your task");
    wait(200);
    assert_eq!(team.agents.working(), [ME], "the command still runs");
    team.until(|| team.agents.working().is_empty());
    let rows = team.rows();
    eq!(rows.iter().find(|row| row["kind"] == "tool").unwrap()["status"], "completed");
    matches(s(&rows.last().unwrap()["text"]), "Paused");
    assert!(team.open(), "so the board wakes it to go on");
    assert!(team.agents.cut_off(ME), "and need not wait whether it goes on by itself");
    team.say("hi");
    eq!(team.agents.of(ME)["waiting"], 1);
    team.agents.close_all(true);
    team.agents = make(&team.board, &team.vm);
    eq!(team.agents.of(ME)["waiting"], 1);
    team.agents.carry_on(&LEADER).unwrap();
    team.until(|| team.said().len() == 1 && team.is("idle"));
    assert!(!team.board.lock().paused().unwrap());
}
#[test]
fn nothing_runs_on_a_plan_before_a_model_is_chosen_and_start_is_pressed_also_after_a_restart_of_the_board() {
    let mut team = setup();
    v(team.board.lock().set_program(&LEADER, &json!({ "seat": ME, "program": "claude" })));
    *team.vm.state.lock() = "out";
    team.joins();
    let nothing: [&str; 0] = [];
    let again = |team: &mut Team, end: bool| {
        team.agents.close_all(end);
        team.agents = make(&team.board, &team.vm);
        team.agents.resume(ME);
        team.until(|| team.is("idle") && team.agents.chooses(ME));
        wait(150);
        assert_eq!(team.said(), nothing);
    };
    team.agents.start(ME, "brief", false).unwrap();
    *team.vm.state.lock() = "ready";
    again(&mut team, true);
    team.agents.say(ME, "board", "T-1 is assigned to you").unwrap();
    team.agents.restart(ME).unwrap();
    assert_eq!(team.said(), nothing, "a wake-up and Restart do not start it either");
    team.agents.configure(ME, "model", "opus").unwrap();
    again(&mut team, false);
    team.agents.start(ME, "from the coordinator", false).unwrap();
    team.until(|| team.is("idle"));
    assert_eq!(team.said(), nothing, "only the leader presses Start");
    team.agents.start(ME, "go", true).unwrap();
    team.until(|| team.said().len() == 1);
    assert_eq!((team.said(), team.agents.chooses(ME), team.board.lock().awaiting_start().unwrap()), (vec!["heard go".to_string()], false, vec![]));
    // The model was taken away again. It asks for one at once, offers the models without running, and then goes on in its conversation.
    team.until(|| team.is("idle"));
    let session = team.session();
    team.board.lock().set_choice(ME, "model", "").unwrap();
    team.agents.close_all(true);
    team.agents = make(&team.board, &team.vm);
    assert!(team.agents.chooses(ME));
    assert!(common::some(&team.agents.of(ME)["options"][0]["values"], |one| one["value"] == "opus"));
    team.agents.configure(ME, "model", "opus").unwrap();
    assert!(team.is("off"), "choosing runs nothing");
    team.agents.chosen(ME);
    team.agents.say(ME, "board", "go on").unwrap();
    team.until(|| team.said().len() == 2);
    assert_eq!((team.said()[1].as_str(), team.session()), ("heard go on", session));
}
#[test]
fn a_model_chosen_during_a_turn_is_used_from_the_end_of_that_turn() {
    let team = setup().ready();
    team.say("hang");
    team.until(|| team.agents.of(ME)["doing"] == "sleep");
    let before = team.model();
    let other = if before == "large" { "small" } else { "large" };
    team.agents.configure(ME, "model", other).unwrap();
    eq!(team.board.lock().agent_of(ME).unwrap().own["model"], other);
    assert!(team.is("busy") && team.model() == before);
    team.agents.interrupt(ME).unwrap();
    team.idle();
    team.until(|| team.model() == other);
}
#[test]
fn stop_ends_the_turn_at_once_and_nothing_of_the_board_starts_another_before_it_is_on_duty() {
    let team = setup().ready();
    let duty = |duty: &str| v(team.board.lock().set_duty(&LEADER, &json!({ "seat": ME, "duty": duty })));
    team.say("hang");
    team.until(|| team.agents.of(ME)["doing"] == "sleep");
    team.agents.say(ME, "board", "wake up").unwrap();
    duty("off");
    team.agents.stop(ME);
    team.until(|| team.is("idle"));
    wait(150);
    eq!([&team.agents.of(ME)["state"], &team.agents.of(ME)["waiting"]], json!(["idle", 1]));
    let before = team.said().len();
    duty("on");
    team.agents.go_on(ME);
    team.idle();
    assert_eq!(team.said().len(), before + 1);
}
#[test]
fn an_agent_on_claude_code_waits_for_the_sign_in_and_loses_no_message_when_it_is_signed_out() {
    let team = setup();
    v(team.board.lock().set_program(&LEADER, &json!({ "seat": ME, "program": "claude" })));
    team.board.lock().note_vm("agent-1", "ready", "").unwrap();
    let state = |state: &'static str| *team.vm.state.lock() = state;
    let starts = || team.vm.starts.lock().iter().map(|start| start.2).collect::<Vec<_>>();
    let nothing: [&str; 0] = [];
    state("installing");
    throws(team.agents.say(ME, "you", "hi"), "still being installed");
    state("out");
    throws(team.agents.say(ME, "you", "hi"), "not signed in to Claude Code");
    assert!(!team.agents.can_run(ME));
    team.joins();
    team.agents.start(ME, "brief", false).unwrap();
    team.agents.resume(ME);
    assert!(starts().is_empty(), "nothing runs before the sign-in");
    state("ready");
    team.agents.resume(ME);
    team.until(|| !common::list(&team.agents.of(ME)["options"]).is_empty() && team.is("idle"));
    team.agents.resume(ME);
    assert_eq!((team.agents.chooses(ME), team.said(), starts()), (true, vec![], vec![false]), "the models are there, and nothing runs before one is chosen");
    team.agents.configure(ME, "model", "opus").unwrap();
    team.agents.resume(ME);
    assert_eq!(team.said(), nothing, "choosing one does not start it");
    team.board.lock().set_choice(ME, "model", "default").unwrap();
    team.agents.start(ME, "brief", true).unwrap();
    assert!(!team.agents.chooses(ME));
    team.until(|| team.said().len() == 1);
    assert_eq!(team.said(), ["heard brief"], "it needs no Mistral key");
    team.until(|| team.is("idle"));
    eq!(common::map(&team.agents.of(ME)["options"], |one| one["id"].clone()), ["model"]);
    assert_eq!(team.agents.planned(), [ME]);
    eq!(team.agents.plan(ME).unwrap()["plan"], "Max");
    eq!(common::map(&team.board.lock().agent_menu("claude").unwrap()["models"], |one| one["value"].clone()), ["default", "opus"]);
    assert!(common::list(&team.board.lock().agent_menu("vibe").unwrap()["models"]).is_empty(), "the menu of Vibe is another one");

    team.vm.out.store(true, Ordering::SeqCst);
    team.agents.close(ME);
    team.say("later");
    team.until(|| *team.vm.state.lock() == "out");
    team.until(|| team.is("off"));
    eq!(team.agents.of(ME)["waiting"], 1);
    matches(team.texts("note").last().unwrap(), "not signed in to Claude Code any more");
    team.vm.out.store(false, Ordering::SeqCst);
    state("ready");
    team.agents.signed_in("agent-1");
    team.agents.resume(ME);
    team.until(|| team.said().len() == 2);
    assert_eq!(team.said()[1], "heard later");
    assert_eq!(team.texts("you"), ["later"], "it stands in the chat once");
    assert_eq!(starts(), [false, true, true, true]);
    team.until(|| team.is("idle"));
    team.agents.leave(ME).unwrap();
    v(team.board.lock().set_program(&LEADER, &json!({ "seat": ME, "program": "vibe" })));
    assert!(common::list(&team.agents.of(ME)["options"]).is_empty(), "the models of the old program are gone");
}

// ---- the board goes, and comes back ----

#[test]
fn an_agent_works_on_while_the_board_restarts_and_nothing_is_lost_or_shown_twice() {
    for killed in [false, true] {
        let mut team = setup().ready();
        team.ask("hi");
        team.say("step");
        team.until(|| !team.texts("tool").is_empty());
        team.say("hi");
        if killed { team.agents.vanish() } else { team.agents.close_all(false) }
        // The command ends while there is no board.
        wait(700);
        team.agents = make(&team.board, &team.vm);
        assert!(team.agents.is_busy(ME), "nobody wakes it before it is found");
        assert_eq!(team.agents.of(ME)["state"], "busy", "the page does not call it off meanwhile");
        eq!(team.agents.of(ME)["waiting"], 1, "what it has not read is still there");
        team.agents.resume(ME);
        team.until(|| team.rows().iter().any(|row| row["kind"] == "tool" && row["status"] == "completed"));
        assert!(team.is("busy"), "its turn goes on");
        // `step` ends its turn only when it is stopped.
        team.agents.interrupt(ME).unwrap();
        team.idle();
        assert_eq!(team.started(), 1, "it is the same process");
        assert_eq!(team.said().len(), 2);
        assert_eq!(team.texts("you"), ["hi", "step", "hi"]);
        assert_eq!(team.texts("tool").len(), 1);
        assert!(!team.open());
    }
}
#[test]
fn a_turn_that_ended_without_the_board_is_known_when_it_is_back() {
    let mut team = setup().ready();
    team.ask("hi");
    team.say("later");
    team.agents.vanish();
    wait(400);
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    team.idle();
    team.until(|| team.said().contains(&"went on".to_string()));
    assert_eq!((team.started(), team.said().len(), team.open()), (1, 2, false));
}
#[test]
fn a_message_that_the_program_never_got_is_sent_again_and_one_that_it_got_is_not() {
    let mut team = setup().ready();
    team.ask("hi");
    // The board was killed after it wrote the message down, and before it sent it.
    let mut hold = team.board.lock().hold_of(ME).unwrap();
    team.agents.vanish();
    hold["prompt"] = json!({ "id": "new", "session": team.session(), "prompt": [{ "type": "text", "text": "hi" }], "said": { "kind": "you", "text": "hi", "shown": true } });
    team.board.lock().keep_hold(ME, Some(&hold)).unwrap();
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    team.until(|| team.said().len() == 2);
    team.idle();
    // It got this one, and answered, but the board did not note that.
    team.agents.vanish();
    team.board.lock().keep_hold(ME, Some(&hold)).unwrap();
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    wait(300);
    assert_eq!((team.said().len(), team.started()), (2, 1));
}
#[test]
fn an_agent_in_a_shared_vm_works_in_its_own_folder_and_a_start_that_fails_says_why() {
    let team = setup_at("agent-2@10.87.0.11").ready();
    let wrong = team.agents.say(ME, "you", "hi").unwrap_err().to_string();
    assert_eq!(wrong, "no access to /home/agent-2/src");
}
#[test]
fn an_older_holder_is_replaced_once_its_agent_has_nothing_to_do() {
    let mut team = setup().ready();
    team.say("hang");
    team.until(|| team.is("busy"));
    let session = team.session();
    team.agents.close_all(false);
    *team.vm.build.lock() = "b2".into();
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    team.until(|| team.is("busy"));
    wait(100);
    assert_eq!(team.started(), 1, "not while it works");
    // It counts as busy before the board has reached it again.
    team.until(|| team.agents.hears(ME));
    team.agents.interrupt(ME).unwrap();
    team.until(|| team.is("off"));
    matches(&team.ask("hi"), "^mode");
    assert_eq!((team.started(), team.session()), (2, session));
    // One that is idle already is replaced at once.
    team.agents.close_all(false);
    *team.vm.build.lock() = "b3".into();
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    team.idle();
    assert_eq!(team.started(), 3);
}
#[test]
fn a_program_that_ended_while_the_board_was_away_starts_again() {
    let mut team = setup().ready();
    team.ask("hi");
    team.say("die");
    team.agents.vanish();
    wait(500);
    team.agents = make(&team.board, &team.vm);
    team.agents.resume(ME);
    team.until(|| team.is("idle"));
    assert!(team.texts("note").iter().any(|text| text.contains("turn failed")));
    assert!(team.open(), "so it is woken to go on");
    matches(&team.ask("hi"), "^mode");
    assert_eq!(team.started(), 2);
}
