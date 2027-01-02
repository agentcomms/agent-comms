//! test/machines.test.ts
//!
//! The board keeps the key of the VMs in its home, which is a folder beside this test. No other test here uses it.
mod common;
use agent_comms::board::{Board, LEADER, Vm};
use agent_comms::db::open_database;
use agent_comms::error::{Error, Res};
use agent_comms::home::home;
use agent_comms::kvm::{machine, rules};
use agent_comms::machines::{Card, Machines, Made, Order, Sizes, ViewerOrder, VmHost};
use agent_comms::secret::{lock, unlock};
use agent_comms::server::Machines as _;
use agent_comms::viewer::{ThreeD, Viewer};
use agent_comms::waker::Shared;
use base64::{Engine, prelude::BASE64_STANDARD};
use common::*;
use parking_lot::{Mutex, ReentrantMutex};
use serde_json::{Value, json};
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

type Did = Arc<Mutex<Vec<String>>>;
struct Fake {
    did: Did,
    /// Whether a change is written down with its memory.
    sizes: bool,
}
impl Fake {
    fn note(&self, what: String) -> Res<()> {
        self.did.lock().push(what);
        Ok(())
    }
}
impl VmHost for Fake {
    fn installed(&self) -> bool {
        true
    }
    fn outdated(&self) -> bool {
        self.did.lock().first().is_some_and(|what| what == "old helper")
    }
    fn update(&self) -> Res<()> {
        Ok(())
    }
    fn room(&self) -> i64 {
        3
    }
    fn add(&self, Order { name, number, ssh_key, sizes }: &Order) -> Res<Made> {
        if *number == 11 {
            return Err(Error::Other("The number 11 is taken by another VM.".into()));
        }
        if name == "broken" {
            return Err(Error::Other("No room.".into()));
        }
        self.note(format!("add {name} {number} {ssh_key} {}", sizes.memory))?;
        Ok(Made { address: format!("10.87.0.{number}"), host_key: "ssh-ed25519 BBBB".into() })
    }
    fn change(&self, name: &str, sizes: &Sizes) -> Res<()> {
        self.note(if self.sizes { format!("change {name} {}", sizes.memory) } else { format!("change {name}") })
    }
    fn start(&self, name: &str) -> Res<()> {
        self.note(format!("start {name}"))
    }
    fn stop(&self, name: &str) -> Res<()> {
        self.note(format!("stop {name}"))
    }
    fn delete(&self, name: &str) -> Res<()> {
        self.note(format!("delete {name}"))
    }
    fn add_account(&self, vm: &Vm, account: &str) -> Res<()> {
        self.note(format!("account {} {account}", vm.name))
    }
    fn delete_account(&self, vm: &Vm, account: &str) -> Res<()> {
        self.note(format!("no account {} {account}", vm.name))
    }
    fn system(&self) -> &'static str {
        "windows"
    }
    fn cards(&self) -> Res<Vec<Card>> {
        Ok(vec![Card { id: "PCI\\1".into(), name: "Card".into(), memory: Some(24) }])
    }
    fn add_viewer(&self, order: &ViewerOrder) -> Res<Made> {
        let mut said = json!(order);
        assert!(is(s(&said["name"]), r"^agent-3d-\w+$"));
        said["name"] = json!("NAME");
        said.as_object_mut().unwrap().remove("sshKey").unwrap();
        self.note(said.to_string())?;
        Ok(Made { address: format!("10.87.0.{}", order.number), host_key: "ssh-ed25519 CCCC".into() })
    }
}
#[derive(Default)]
struct Machine3d(Mutex<Option<Viewer>>);
impl ThreeD for Machine3d {
    fn machine(&self) -> Option<Viewer> {
        self.0.lock().clone()
    }
    fn set(&self, machine: Option<Viewer>) -> Res<()> {
        *self.0.lock() = machine;
        Ok(())
    }
}

#[test]
fn the_board_makes_and_deletes_vms_through_any_host() {
    let folder = home().join("vms");
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("id_ed25519"), "private").unwrap();
    fs::write(folder.join("id_ed25519.pub"), "ssh-ed25519 AAAA agent-comms\n").unwrap();
    let hosts = || fs::read_to_string(home().join("vms").join("known_hosts")).unwrap();
    let did = Did::default();
    let host = |sizes: bool| Arc::new(Fake { did: did.clone(), sizes });
    let shared: Arc<Shared> = Arc::new(ReentrantMutex::new(Board::new(open_database(":memory:").unwrap())));
    let first = || shared.lock().vms().unwrap()[0].clone();
    let later = || shared.lock().vm_later().unwrap();

    let vms = Machines::new(shared.clone(), host(false), None, Box::new(|_| false));
    eq!(v(vms.act(&json!({ "action": "add", "name": "one", "memory": 2 }))), json!({ "vm": "one" }));
    assert_eq!(first().address, "10.87.0.12");
    assert_eq!(hosts(), "10.87.0.12 ssh-ed25519 BBBB\n");

    let working = Arc::new(AtomicBool::new(true));
    let at_work = working.clone();
    let patient = Machines::new(shared.clone(), host(true), None, Box::new(move |_| at_work.load(Ordering::SeqCst)));
    v(shared.lock().open_seat(&LEADER, &json!({ "name": "ann", "role": "coordinator" })));
    v(shared.lock().set_vm(&LEADER, &json!({ "seat": "ann", "vm": "one" })));
    did.lock().clear();
    eq!(v(patient.act(&json!({ "action": "change", "name": "one", "memory": 4 }))), json!({ "vm": "one", "later": true }));
    patient.due();
    assert!(did.lock().is_empty() && patient.jobs().is_empty(), "it waits for the agent");
    assert_eq!(first().memory, 2);
    eq!(later(), json!({ "one": { "action": "change", "name": "one", "processors": 4, "memory": 4, "dynamic": true, "disk": 60, "programs": [] } }));
    working.store(false, Ordering::SeqCst);
    patient.due();
    patient.due();
    until(|| patient.jobs().is_empty());
    assert_eq!(*did.lock(), ["change one 4"]);
    assert_eq!(first().memory, 4);
    eq!(later(), json!({}));
    // Programs need no restart.
    v(patient.act(&json!({ "action": "change", "name": "one", "programs": ["docker"] })));
    assert_eq!((first().programs, did.lock().len()), (vec!["docker".to_string()], 1));

    // When no new VM is possible, two agents share its 4 GB.
    assert_eq!(patient.shared("one"), None, "it does not run");
    v(shared.lock().note_vm("one", "ready", ""));
    assert_eq!(patient.shared("one").unwrap(), "one");
    v(patient.act(&json!({ "action": "share", "name": "one", "seat": "ben", "programs": ["go"] })));
    let place = shared.lock().vms().unwrap().into_iter().find(|vm| vm.inside.is_some()).unwrap();
    assert_eq!((place.address.as_str(), place.programs), ("agent-2@10.87.0.12", vec!["docker".to_string(), "go".to_string()]));
    assert_eq!(patient.shared("one"), None, "it is full");
    v(vms.act(&json!({ "action": "delete", "name": place.name })));

    v(shared.lock().remove_seat(&LEADER, &json!({ "name": "ann" })));
    // A helper that is out of date makes no VM, and still deletes one.
    *did.lock() = vec!["old helper".into()];
    throws(vms.act(&json!({ "action": "add", "name": "two" })), "Update the VM helper first");
    v(vms.act(&json!({ "action": "stop", "name": "one" })));
    v(vms.act(&json!({ "action": "delete", "name": "one" })));
    assert_eq!(*did.lock(), ["old helper", "stop one", "delete one"]);
    did.lock().clear();
    eq!(shared.lock().vms().unwrap(), json!([]));
    assert_eq!(hosts(), "");
    throws(vms.act(&json!({ "action": "start", "name": "one" })), "no such VM");

    // What failed stays until it is dismissed, and can be tried again.
    throws(vms.act(&json!({ "action": "add", "name": "broken" })), "No room");
    let failed = &vms.jobs()[0];
    eq!([&failed["action"], &failed["name"], &failed["error"]], ["add", "broken", "No room."]);
    assert_eq!(vms.room(), 3);
    eq!(vms.again(int(&failed["id"]) as f64).unwrap(), json!({ "action": "add", "name": "broken" }));
    v(vms.act(&json!({ "action": "dismiss", "id": failed["id"] })));
    assert!(vms.jobs().is_empty());
    throws(vms.again(int(&failed["id"]) as f64), "That is gone");

    // The 3D machine. Nobody lives in it, so it is not among the VMs.
    did.lock().clear();
    let three_d = Arc::new(Machine3d::default());
    let with3d = Machines::new(shared.clone(), host(false), Some(three_d.clone()), Box::new(|_| false));
    let place = Folder::new("iso");
    let iso = place.join("Windows.iso").to_string_lossy().into_owned();
    let add = |more: Value| with3d.act(&merge(&[&json!({ "action": "add-3d", "card": "PCI\\1", "iso": iso, "share": 25 }), &more]));
    throws(add(json!({ "card": "other" })), "graphics card");
    throws(add(json!({ "share": 90 })), if cfg!(windows) { "no file|percent" } else { "path" });
    if !cfg!(windows) {
        return;
    }
    fs::write(&iso, "").unwrap();
    throws(add(json!({ "share": 90 })), "percent");
    throws(add(json!({ "share": 25.5 })), "percent");
    eq!(add(json!({ "iso": format!("\"{iso}\"") })).unwrap(), json!({ "making": true }));
    until(|| with3d.jobs().is_empty());
    eq!(serde_json::from_str::<Value>(&did.lock()[0]).unwrap(), json!({ "name": "NAME", "number": 11, "card": "PCI\\1", "iso": iso, "share": 25 }));
    assert_eq!(three_d.machine().unwrap().about.unwrap(), "Windows, 8 GB of memory, about 6 GB of the Card");
    eq!(shared.lock().vms().unwrap(), json!([]));
    throws(add(json!({})), "already");
    // Its address is taken, so the next VM gets another one.
    v(with3d.act(&json!({ "action": "add", "name": "two", "memory": 2 })));
    assert_eq!(first().address, "10.87.0.12");
    throws(with3d.act(&json!({ "action": "change-3d", "processors": 1 })), "processors");
    throws(with3d.act(&json!({ "action": "change-3d", "processors": 2, "memory": 4 })), "8 to 64 GB");
    v(with3d.act(&json!({ "action": "change-3d", "processors": 2, "memory": 16 })));
    let now = three_d.machine().unwrap();
    eq!(json!([now.processors, now.memory, now.off]), json!([2, 16, false]));
    assert_eq!(now.about.unwrap(), "Windows, 16 GB of memory, about 6 GB of the Card");
    matches(did.lock().last().unwrap(), "^change agent-3d-");
    v(with3d.act(&json!({ "action": "stop-3d" })));
    assert!(three_d.machine().unwrap().off);
    v(with3d.act(&json!({ "action": "delete-3d" })));
    assert!(three_d.machine().is_none());
    matches(did.lock().last().unwrap(), "^delete agent-3d-");
}

#[test]
fn a_sealed_key_opens_again_and_shows_when_it_was_changed() {
    let sealed = lock("ghp_example").unwrap();
    assert_ne!(lock("ghp_example").unwrap(), sealed);
    assert_eq!(unlock(&sealed).unwrap(), "ghp_example");
    let mut bytes = BASE64_STANDARD.decode(sealed).unwrap();
    *bytes.last_mut().unwrap() ^= 1;
    assert!(unlock(&BASE64_STANDARD.encode(bytes)).is_err());
}

#[test]
fn on_linux_a_vm_is_held_to_the_rules_of_the_board_with_an_address_of_its_own() {
    let xml = machine("one", 26, &Sizes { processors: 2, memory: 4, dynamic: true, disk: 60 }, "", "");
    matches(&xml, r"<filterref filter='agent-comms'><parameter name='IP' value='10\.87\.0\.26'/>");
    matches(&xml, "52:54:00:87:00:1a");
    let list = rules("");
    // The home network is closed before the internet is opened, and nothing comes in but SSH from this PC.
    let at = |words: &str| -> i64 {
        let found = list.find(words).unwrap_or_else(|| panic!("{words}"));
        let rule = &list[list[..found + 1].rfind("<rule").unwrap()..];
        rule.split("priority='").nth(1).unwrap().split('\'').next().unwrap().parse().unwrap()
    };
    assert!(at("dstipaddr='192.168.0.0'") < at("<all/></rule>\n<rule action='drop'"));
    assert_eq!(list.matches("action='accept' direction='in'").count(), 1);
    matches(&list, "<rule action='drop' direction='inout' priority='500'><all-ipv6/>");
}

/// This has no counterpart in the TypeScript.
#[test]
fn another_agent_gets_a_place_of_its_own_in_a_vm() {
    let did = Did::default();
    let shared: Arc<Shared> = Arc::new(ReentrantMutex::new(Board::new(open_database(":memory:").unwrap())));
    let working = Arc::new(Mutex::new(vec!["bob".to_string()]));
    let at_work = working.clone();
    let vms = Machines::new(shared.clone(), Arc::new(Fake { did: did.clone(), sizes: false }), None, Box::new(move |seat| at_work.lock().iter().any(|one| one == seat)));
    let place = |seat: &str, vm: &str| {
        v(shared.lock().open_seat(&LEADER, &json!({ "name": seat })));
        v(shared.lock().set_vm(&LEADER, &json!({ "seat": seat, "vm": vm })));
    };
    v(shared.lock().add_vm(&LEADER, &json!({ "name": "one", "address": "10.87.0.61" })));
    place("ann", "one");
    throws(vms.act(&json!({ "action": "share", "name": "one", "seat": "bob" })), "must run for this");
    v(shared.lock().note_vm("one", "ready", ""));
    let room = v(vms.act(&json!({ "action": "share", "name": "one", "seat": "bob" })))["vm"].clone();
    matches(s(&room), r"^bob-\w{5}$");
    place("bob", s(&room));
    let two = v(vms.act(&json!({ "action": "share", "name": "one", "seat": "cat" })))["vm"].clone();
    assert_eq!(*did.lock(), ["account one agent-2", "account one agent-3"]);
    let of = |name: &Value| find(&v(shared.lock().vms()), |vm| vm["name"] == *name);
    eq!([&of(&room)["address"], &of(&room)["inside"], &of(&json!("one"))["inside"]], [json!("agent-2@10.87.0.61"), json!("one"), Value::Null]);
    eq!(shared.lock().members_at("one").unwrap(), ["bob", "ann"]);
    throws(vms.act(&json!({ "action": "share", "name": room })), "no such VM");

    // Whatever touches the machine is about everybody in it.
    did.lock().clear();
    throws(vms.act(&json!({ "action": "change", "name": room, "memory": 3 })), "size is that of one");
    eq!(v(vms.act(&json!({ "action": "change", "name": "one", "memory": 3 })))["later"], true);
    working.lock().clear();
    vms.due();
    until(|| vms.jobs().is_empty() && !did.lock().is_empty());
    v(vms.act(&json!({ "action": "stop", "name": room })));
    throws(vms.act(&json!({ "action": "delete", "name": "one" })), "also works in this VM");
    v(vms.act(&json!({ "action": "delete", "name": room })));
    v(vms.act(&json!({ "action": "delete", "name": two })));
    assert_eq!(*did.lock(), ["change one", "stop one", "no account one agent-2", "no account one agent-3"]);
    eq!(shared.lock().seat("bob").unwrap().vm, Value::Null);
}
