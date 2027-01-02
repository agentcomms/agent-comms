//! test/viewer.test.ts
mod common;
use agent_comms::error::{Error, Res};
use agent_comms::http::load;
use agent_comms::server::Viewer as _;
use agent_comms::viewer::{Driver, PLAYWRIGHT, ThreeD, Turns, Viewer, ViewerHost, ViewerWatch};
use common::*;
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

#[test]
fn the_3d_machine_shows_what_its_file_says_and_nothing_without_a_file() {
    let folder = Folder::new("viewer");
    let file = folder.join("viewer.json");
    let none = ViewerWatch::new(None, Some(&file)).unwrap();
    eq!(none.state(), Value::Null);
    // The port is there from the start, so a machine can come later.
    let port = none.start().unwrap();
    assert!(port > 0);
    // Without a machine it lets nobody in.
    assert_eq!(TcpStream::connect(("127.0.0.1", port)).unwrap().read(&mut [0; 8]).unwrap_or(0), 0);
    // look.ts hears at once that there is none, instead of waiting for it.
    let turn = || serde_json::from_str::<Value>(&load(&format!("http://127.0.0.1:{port}/turn"), &vec![], Duration::from_secs(5)).unwrap().text()).unwrap();
    eq!(turn(), json!({ "machine": false, "ready": false, "ahead": 0, "waiting": 0 }));
    let machine = Viewer { address: "127.0.0.1".into(), command: Some("none".into()), ..Viewer::default() };
    none.set(Some(Viewer { off: true, ..machine })).unwrap();
    eq!(turn()["machine"], false);
    // For another size it is gone only for a moment.
    none.empty();
    eq!(turn(), json!({ "machine": true, "ready": false, "ahead": 0, "waiting": 0 }));
    none.open_again();
    eq!(turn()["machine"], false);
    none.stop();
    none.set(None).unwrap();
    fs::write(&file, json!({ "address": "10.87.0.90", "command": "secret-command" }).to_string()).unwrap();
    eq!(ViewerWatch::new(None, Some(&file)).unwrap().state(), json!({ "name": "3D machine", "about": "", "address": "10.87.0.90", "ready": false, "note": "", "made": false, "off": false, "processors": 4, "memory": 8, "places": 2, "looking": 0, "waiting": 0 }));
}

#[test]
fn a_machine_that_was_made_is_kept_in_its_file_until_it_goes() {
    let folder = Folder::new("viewer");
    let file = folder.join("viewer.json");
    let watch = ViewerWatch::new(None, Some(&file)).unwrap();
    let told = Arc::new(AtomicUsize::new(0));
    let counts = told.clone();
    watch.on_change(Box::new(move || {
        counts.fetch_add(1, Ordering::SeqCst);
    }));
    let made = Viewer { address: "10.87.0.12".into(), vm: Some("agent-3d-x".into()), system: Some("linux".into()), card: Some("/dev/dri/renderD128".into()), about: Some("Ubuntu".into()), off: true, ..Viewer::default() };
    watch.set(Some(made.clone())).unwrap();
    eq!(serde_json::from_str::<Value>(&fs::read_to_string(&file).unwrap()).unwrap(), json!({ "address": "10.87.0.12", "about": "Ubuntu", "vm": "agent-3d-x", "system": "linux", "card": "/dev/dri/renderD128", "off": true }));
    assert_eq!(ViewerWatch::new(None, Some(&file)).unwrap().machine(), Some(made));
    eq!([&watch.state()["made"], &watch.state()["off"]], [true, true]);
    watch.set(None).unwrap();
    assert!(!file.exists());
    watch.set(None).unwrap();
    assert_eq!(told.load(Ordering::SeqCst), 3);
}

struct PausedPc(Arc<AtomicUsize>);
impl ViewerHost for PausedPc {
    fn start(&self, _: &str) -> Res<()> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(Error::Other("Only 11 GB of memory is free.".into()))
    }
    fn driver(&self) -> Option<&dyn Driver> {
        None
    }
    fn paused(&self) -> bool {
        true
    }
}
#[test]
fn while_work_is_paused_only_the_leader_starts_the_3d_machine() {
    let folder = Folder::new("viewer");
    let file = folder.join("viewer.json");
    fs::write(&file, json!({ "address": "10.87.0.90", "command": "serve", "vm": "agent-3d" }).to_string()).unwrap();
    let starts = Arc::new(AtomicUsize::new(0));
    let watch = ViewerWatch::new(Some(Box::new(PausedPc(starts.clone()))), Some(&file)).unwrap();
    watch.start().unwrap();
    until(|| watch.state()["off"] == true);
    assert_eq!(starts.load(Ordering::SeqCst), 0);
    watch.set(watch.machine()).unwrap();
    until(|| watch.state()["note"] == "Only 11 GB of memory is free.");
    eq!([&watch.state()["made"], &watch.state()["off"]], [true, false]);
    assert_eq!(starts.load(Ordering::SeqCst), 1);
    watch.stop();
}

#[test]
fn the_browser_of_the_3d_machine_has_the_version_that_look_uses() {
    let look = fs::read_to_string(source("look.ts")).unwrap();
    assert!(look.contains(&format!("PLAYWRIGHT = \"{PLAYWRIGHT}\"")));
}

#[test]
fn only_a_few_look_at_the_same_time_and_the_others_go_in_turn() {
    let turns = Arc::new(Turns::default());
    let enter = |turns: &Arc<Turns>| turns.enter(&|| 2, &|| false).unwrap();
    let (first, second) = (enter(&turns), enter(&turns));
    let came = Arc::new(Mutex::new(Vec::new()));
    let waiting: Vec<_> = (3..5)
        .map(|n| {
            let (own, came) = (turns.clone(), came.clone());
            let one = thread::spawn(move || {
                let turn = own.enter(&|| 2, &|| false).unwrap();
                came.lock().unwrap().push(n);
                turn
            });
            until(|| turns.now().1 == n - 2);
            one
        })
        .collect();
    assert_eq!(turns.now(), (2, 2));
    drop(first);
    until(|| *came.lock().unwrap() == [3]);
    assert_eq!(turns.now(), (2, 1));
    // Who gives up does not hold up the others.
    let over = Arc::new(AtomicBool::new(false));
    let gives_up = { let (own, over) = (turns.clone(), over.clone()); thread::spawn(move || own.enter(&|| 2, &|| over.load(Ordering::SeqCst)).is_none()) };
    until(|| turns.now().1 == 2);
    over.store(true, Ordering::SeqCst);
    assert!(gives_up.join().unwrap());
    drop(second);
    let there: Vec<_> = waiting.into_iter().map(|one| one.join().unwrap()).collect();
    assert_eq!((came.lock().unwrap().clone(), turns.now()), (vec![3, 4], (2, 0)));

    // Before it restarts, those who are there finish, and nobody new comes in.
    let empty = { let own = turns.clone(); thread::spawn(move || own.empty()) };
    thread::sleep(Duration::from_millis(50));
    assert!(!empty.is_finished());
    drop(there);
    empty.join().unwrap();
    let later = { let own = turns.clone(); thread::spawn(move || drop(enter_one(&own))) };
    until(|| turns.now() == (0, 1));
    turns.open();
    later.join().unwrap();
}
fn enter_one(turns: &Arc<Turns>) -> agent_comms::viewer::Turn {
    turns.enter(&|| 1, &|| false).unwrap()
}

#[test]
fn only_as_many_look_at_once_as_have_memory_and_processors() {
    let places = |processors, memory| agent_comms::viewer::places(&agent_comms::viewer::Viewer { processors: Some(processors), memory: Some(memory), ..Default::default() });
    assert_eq!([places(4, 8), places(12, 16), places(12, 24), places(4, 24)], [2, 3, 5, 2]);
}
