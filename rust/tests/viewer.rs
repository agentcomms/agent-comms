//! test/viewer.test.ts
mod common;
use agent_comms::server::Viewer as _;
use agent_comms::viewer::{PLAYWRIGHT, ThreeD, Viewer, ViewerWatch};
use common::*;
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::net::TcpStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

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
    none.stop();
    fs::write(&file, json!({ "address": "10.87.0.90", "command": "secret-command" }).to_string()).unwrap();
    eq!(ViewerWatch::new(None, Some(&file)).unwrap().state(), json!({ "name": "3D machine", "about": "", "address": "10.87.0.90", "ready": false, "note": "", "made": false, "off": false }));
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

#[test]
fn the_browser_of_the_3d_machine_has_the_version_that_look_uses() {
    let look = fs::read_to_string(source("look.ts")).unwrap();
    assert!(look.contains(&format!("PLAYWRIGHT = \"{PLAYWRIGHT}\"")));
}
