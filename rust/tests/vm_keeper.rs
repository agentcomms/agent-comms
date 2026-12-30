//! test/vm-keeper.test.ts
mod common;
use agent_comms::board::{Actor, Board, Doing, LEADER, Piece};
use agent_comms::db::open_database;
use agent_comms::error::{Error, Res};
use agent_comms::server::Keeper;
use agent_comms::vm_keeper::{GETTING_READY, KeeperOptions, VmKeeper};
use agent_comms::waker::Shared;
use common::*;
use parking_lot::{Mutex, ReentrantMutex, ReentrantMutexGuard};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

struct Kept {
    shared: Arc<Shared>,
    keeper: VmKeeper,
    did: Arc<Mutex<Vec<String>>>,
    clock: Arc<AtomicI64>,
}
impl Kept {
    fn board(&self) -> ReentrantMutexGuard<'_, Board> {
        self.shared.lock()
    }
    /// Lets some seconds go by, and has the keeper look before and after.
    fn pass(&self, seconds: i64) {
        self.keeper.round();
        self.clock.fetch_add(seconds * 1000, Ordering::SeqCst);
        self.keeper.round();
    }
    fn vm(&self, name: &str) -> Value {
        find(&v(self.board().vms()), |vm| vm["name"] == name)
    }
    fn did(&self) -> Vec<String> {
        self.did.lock().clone()
    }
    fn seat_vm(&self) -> Option<String> {
        self.board().seat("dev-a").unwrap().vm
    }
    fn note(&self, vm: &str, state: &str, note: &str) {
        self.board().note_vm(vm, state, note).unwrap();
    }
    /// Whether something went wrong with its VM, and what.
    fn problem(&self) -> String {
        self.vm("agent-1")["problem"].as_str().unwrap_or_default().into()
    }
    fn member(&self) -> Actor {
        let board = self.board();
        let code = v(board.open_seat(&LEADER, &json!({ "name": "dev-a" })))["code"].clone();
        let joined = v(board.join(&json!({ "code": code, "thread": "vibe" }), Some("agent-1")));
        board.login(s(&joined["token"]), Some("agent-1")).unwrap()
    }
}
fn kept(fail: fn(&str) -> Option<&'static str>) -> Kept {
    let clock = Arc::new(AtomicI64::new(1_800_000_000_000));
    let now = clock.clone();
    let shared: Arc<Shared> = Arc::new(ReentrantMutex::new(Board::with_clock(open_database(":memory:").unwrap(), move || now.load(Ordering::SeqCst))));
    let board = shared.lock();
    v(board.open_seat(&LEADER, &json!({ "name": "coordinator", "role": "coordinator" })));
    v(board.open_seat(&LEADER, &json!({ "name": "dev-a" })));
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })));
    drop(board);
    let did: Arc<Mutex<Vec<String>>> = Arc::default();
    let (log, makes) = (did.clone(), shared.clone());
    let act = move |action: &str, name: &str| -> Res<Option<String>> {
        log.lock().push(format!("{action} {name}"));
        if let Some(error) = fail(action) {
            return Err(Error::Other(error.into()));
        }
        if action != "add" {
            return Ok(None);
        }
        makes.lock().add_vm(&LEADER, &json!({ "name": "agent-2", "address": "10.87.0.12" }))?;
        Ok(Some("agent-2".into()))
    };
    let keeper = VmKeeper::new(shared.clone(), KeeperOptions { act: Some(Box::new(act)), agents: None, cli: "cli.ts".into() });
    Kept { shared, keeper, did, clock }
}
fn lead() -> Actor {
    Actor::new("coordinator", "coordinator")
}

#[test]
fn the_vm_of_a_member_on_duty_is_started_then_restarted_once_then_reported() {
    let kept = kept(|_| None);
    kept.pass(6);
    assert!(kept.did().is_empty());
    kept.pass(60);
    assert_eq!(kept.did(), ["start agent-1"]);
    kept.note("agent-1", "offline", GETTING_READY);
    kept.pass(600);
    assert_eq!(kept.did().len(), 1, "installing takes long and is no problem");
    kept.note("agent-1", "offline", "timed out");
    kept.pass(60);
    assert_eq!(kept.did(), ["start agent-1", "stop agent-1", "start agent-1"]);
    assert_eq!(kept.problem(), "");
    kept.pass(300);
    matches(&kept.problem(), "also after a restart. timed out");
    assert_eq!(kept.board().waiting("coordinator").unwrap(), 1);
    kept.note("agent-1", "ready", "");
    assert_eq!(kept.problem(), "");
}

#[test]
fn a_vm_stays_off_when_its_member_is_off_duty_or_it_has_none() {
    let kept = kept(|_| None);
    v(kept.board().set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    v(kept.board().add_vm(&LEADER, &json!({ "name": "agent-3", "address": "10.87.0.13" })));
    for vm in ["agent-1", "agent-3"] {
        kept.note(vm, "ready", "");
        kept.note(vm, "offline", "Shut down.");
    }
    kept.board().vm_problem("agent-1", "Only 11 GB of memory is free.").unwrap();
    kept.pass(1800);
    assert!(kept.did().is_empty());
    assert_eq!(kept.problem(), "");
    v(kept.board().set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "on" })));
    kept.pass(60);
    assert_eq!(kept.did(), ["start agent-1"]);
}

#[test]
fn no_vm_is_started_while_work_is_paused() {
    let kept = kept(|_| None);
    kept.board().pause(&LEADER, true).unwrap();
    kept.note("agent-1", "ready", "");
    kept.note("agent-1", "offline", "Shut down.");
    kept.board().vm_problem("agent-1", "Only 11 GB of memory is free.").unwrap();
    kept.pass(1800);
    assert!(kept.did().is_empty());
    assert_eq!(kept.problem(), "", "off is no problem now");
    // It was off when work went on, so it stays off, and nobody waits for its member.
    kept.board().pause(&LEADER, false).unwrap();
    kept.pass(60);
    assert!(kept.did().is_empty());
    let duty = || kept.board().seat("dev-a").unwrap().duty;
    assert_eq!(duty(), "off");
    kept.board().vm_switched("agent-1", "start").unwrap();
    assert_eq!(duty(), "on");
    kept.note("agent-1", "ready", "");
    // One that stops by itself while work goes on is started again. One that the leader shuts down is not.
    kept.note("agent-1", "offline", "timed out");
    kept.pass(60);
    assert_eq!(kept.did(), ["start agent-1"]);
    kept.note("agent-1", "ready", "");
    kept.board().vm_switched("agent-1", "stop").unwrap();
    kept.note("agent-1", "offline", "timed out");
    kept.pass(1800);
    assert_eq!((kept.did().len(), duty().as_str()), (1, "off"));
}

#[test]
fn starting_a_vm_leaves_a_member_off_duty_that_the_leader_sent_off() {
    let kept = kept(|_| None);
    v(kept.board().set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    kept.board().vm_switched("agent-1", "start").unwrap();
    assert_eq!(kept.board().seat("dev-a").unwrap().duty, "off");
}

#[test]
fn a_new_vm_without_a_member_is_watched_until_it_was_ready_once() {
    let kept = kept(|_| None);
    let fresh = || kept.board().is_fresh("agent-1", s(&kept.vm("agent-1")["state"])).unwrap();
    v(kept.board().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "" })));
    kept.pass(60);
    kept.pass(300);
    kept.pass(300);
    assert_eq!(kept.did(), ["start agent-1", "stop agent-1", "start agent-1"]);
    matches(&kept.problem(), "does not answer");
    assert!(fresh());
    kept.note("agent-1", "ready", "");
    kept.note("agent-1", "offline", "");
    assert!(!fresh());
}

#[test]
fn a_coordinator_moves_a_member_out_of_a_broken_vm_once_a_day() {
    let kept = kept(|action| (action == "start").then_some("Its disk is missing."));
    let replace = |who: &Actor| kept.keeper.replace(who, &json!({ "seat": "dev-a" }));
    throws(replace(&lead()), "say why");
    kept.pass(60);
    matches(&kept.problem(), "could not be started. Its disk is missing");
    throws(replace(&Actor::new("dev-a", "dev")), "coordinator");
    replace(&lead()).unwrap();
    throws(replace(&lead()), "busy|24 hours");
    until(|| kept.seat_vm().as_deref() == Some("agent-2"));
    assert_eq!(kept.did(), ["start agent-1", "stop agent-1", "add agent-1"]);
    throws(kept.board().set_vm(&LEADER, &json!({ "seat": "coordinator", "vm": "agent-1" })), "has a problem");
    kept.board().vm_problem("agent-2", "Broken too.").unwrap();
    throws(replace(&lead()), "24 hours");
    replace(&LEADER).unwrap();
}

#[test]
fn a_failed_move_leaves_the_member_where_it_was_with_the_reason() {
    let kept = kept(|action| (action != "stop").then_some("Only 12 GB of memory is free."));
    kept.pass(60);
    kept.keeper.replace(&LEADER, &json!({ "seat": "dev-a" })).unwrap();
    until(|| is(&kept.problem(), "could not get a new VM. Only 12 GB"));
    assert_eq!(kept.seat_vm().as_deref(), Some("agent-1"));
}

#[test]
fn a_member_stays_in_its_vm_that_works_when_there_is_no_new_one_and_the_leader_hears_why() {
    let kept = kept(|action| (action == "add").then_some("There are already 10 agent VMs."));
    let dev = kept.member();
    kept.note("agent-1", "ready", "");
    kept.keeper.replace(&LEADER, &json!({ "seat": "dev-a" })).unwrap();
    let alerts = || kept.board().history("#alerts", None, 30).unwrap().iter().map(|one| s(&one["text"]).to_string()).collect::<Vec<_>>().join("\n");
    until(|| is(&alerts(), "could not get a new VM. There are already 10 agent VMs. It stays in agent-1, which is on"));
    assert_eq!((kept.did(), kept.problem()), (vec!["add agent-1".to_string()], String::new()));
    assert_eq!((kept.seat_vm().as_deref(), kept.board().seat(&dev.name).unwrap().duty.as_str()), (Some("agent-1"), "on"));
}
#[test]
fn a_coordinator_gives_a_silent_member_a_clean_vm_only_after_several_looks_and_a_restart() {
    let kept = kept(|_| None);
    let (dev, lead) = (kept.member(), lead());
    kept.note("agent-1", "ready", "");
    v(kept.board().add_vm(&LEADER, &json!({ "name": "spare", "address": "10.87.0.20" })));
    kept.note("spare", "ready", "");
    v(kept.board().create_task(&lead, &json!({ "summary": "s", "title": "Work", "body": "x", "assignee": "dev-a" })));
    v(kept.board().update(&dev, &json!({ "id": "T-1", "action": "claim" })));
    let look = || {
        let board = kept.board();
        v(board.check(&lead, &json!({ "seat": "dev-a" }), Some(&Doing { state: "busy".into(), since: board.now(), doing: "npm test".into() })))
    };
    let reset = || kept.keeper.replace(&lead, &json!({ "seat": "dev-a", "note": "It hangs" }));
    let waiting = || kept.board().waiting("coordinator").unwrap();
    throws(kept.board().check(&Actor::new("dev-a", "dev"), &json!({ "seat": "dev-a" }), None), "coordinator");
    kept.pass(1200);
    eq!(look()["quiet_checks"], 1);
    throws(reset(), "has not saved");
    let before = waiting();
    kept.pass(360);
    kept.board().remind_checks().unwrap();
    kept.board().remind_checks().unwrap();
    assert_eq!(waiting(), before + 1, "one reminder for each look");
    look();
    kept.pass(360);
    eq!(look()["quiet_checks"], 3);
    throws(reset(), "restart dev-a");
    let restarted = || drop(kept.board().restarted(&lead, &json!({ "seat": "dev-a" })).unwrap());
    restarted();
    // A sign of life starts the count again.
    kept.board().add_output("dev-a", &Piece { kind: "agent", text: "Here", ..Piece::default() }).unwrap();
    kept.pass(60);
    matches(s(&look()["advice"]), "alive");
    throws(reset(), "Quiet checks so far: 0");
    kept.pass(180);
    look();
    restarted();
    kept.pass(360);
    look();
    kept.pass(360);
    look();
    reset().unwrap();
    until(|| kept.seat_vm().as_deref() == Some("agent-2"));
    until(|| kept.did().len() == 2);
    assert_eq!(kept.did(), ["add agent-1", "stop agent-1"], "the spare VM stays free, and the old one runs until the new one is there");
    matches(s(&last(&v(kept.board().history("#alerts", None, 30)), 1)["text"]), "It hangs");
}

#[test]
fn a_member_that_has_just_saved_can_get_a_clean_vm_at_once() {
    let kept = kept(|_| None);
    let (dev, lead) = (kept.member(), lead());
    v(kept.board().create_task(&lead, &json!({ "summary": "s", "title": "Work", "body": "x", "assignee": "dev-a" })));
    v(kept.board().update(&dev, &json!({ "id": "T-1", "action": "claim" })));
    let replace = || kept.keeper.replace(&lead, &json!({ "seat": "dev-a", "note": "Broken packages" }));
    throws(replace(), "has not saved");
    v(kept.board().save(&dev, &json!({ "id": "T-1", "done": "half", "next": "rest" })));
    eq!(replace().unwrap()["moving"], true);
}

/// This has no counterpart in the TypeScript.
#[test]
fn a_vm_runs_for_whoever_works_in_it_and_nobody_is_stopped_for_another() {
    let kept = kept(|_| None);
    v(kept.board().add_vm(&LEADER, &json!({ "name": "guest", "address": "agent-2@10.87.0.11" })));
    v(kept.board().open_seat(&LEADER, &json!({ "name": "guest" })));
    v(kept.board().set_vm(&LEADER, &json!({ "seat": "guest", "vm": "guest" })));
    for vm in ["agent-1", "guest"] {
        kept.note(vm, "ready", "");
    }
    v(kept.board().set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    for vm in ["agent-1", "guest"] {
        kept.note(vm, "offline", "The connection closed.");
    }
    kept.pass(20);
    assert_eq!(kept.did(), ["start agent-1"], "for the guest, once");
    // The VM is back, and only the guest does not answer.
    kept.note("agent-1", "ready", "");
    kept.pass(5 * 60);
    assert_eq!(kept.did(), ["start agent-1"]);
    matches(s(&kept.vm("guest")["problem"]), "account in agent-1 does not answer");
}
