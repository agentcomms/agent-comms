//! test/board.test.ts, with the same names in the same order.

mod common;
use agent_comms::board::{Actor, Board, LEADER, Piece, key_value};
use agent_comms::db::{UPGRADES, open_database};
use agent_comms::js;
use agent_comms::js::truthy;
use agent_comms::leaks::{Leak, LeakCheck};
use agent_comms::paths::overlaps;
use agent_comms::repo::{Code, Target, clone, own_checkout, parse_target};
use agent_comms::vm_keys::apply_keys;
use agent_comms::waker::{WakerOptions, renew_copies, wake_round};
use common::*;
use parking_lot::Mutex;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// The number of a task, such as 3 for T-3.
fn number(id: &Value) -> i64 {
    s(id)[2..].parse().unwrap()
}
/// Changes how the questions of T-1 are stored, to look like those of an older board.
fn change_questions(board: &Board, change: impl Fn(String) -> String) {
    let questions: String = board.db.query_row("SELECT questions FROM tasks WHERE id = 1", [], |row| row.get(0)).unwrap();
    board.db.execute("UPDATE tasks SET questions = ? WHERE id = 1", [change(questions)]).unwrap();
}

#[test]
fn path_overlap_errs_towards_yes() {
    for one in list(&json!([["src/api", "src/api/users.ts", true], ["src/api/**", r#"SRC\api\x.ts"#, true], ["src/api", "src/apis", false], ["src/a.ts", "src/b.ts", false], ["**/*.ts", "docs", true], [".", "docs", true]])) {
        let a = &one[0];
        let b = &one[1];
        let expected = &one[2];
        eq!(overlaps(s(a), s(b)), expected, "{a} {b}");
        eq!(overlaps(s(b), s(a)), expected, "{b} {a}");
    }
}

#[test]
fn everyone_can_read_a_conversation_only_the_addressee_is_told() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let got = v(board.post(a, &json!({ "to": "dev-b", "text": "which date format?" })));
    let id = &got["id"];
    let told = &got["told"];
    eq!(told, json!(["dev-b"]));
    eq!(board.waiting("lead").unwrap(), 0);
    eq!(count(&v(board.read(&LEADER, &json!({ "id": "dev-b+dev-a" })))["messages"]), 1);
    eq!(v(board.post(b, &json!({ "to": id, "text": "ISO" })))["told"], json!(["dev-a"]));
    eq!(count(&v(board.read(&LEADER, &json!({ "id": id })))["replies"]), 1);
    eq!(v(board.post(a, &json!({ "to": "general", "text": "hello" })))["told"], json!([]));
    eq!(v(board.post(a, &json!({ "to": "#help", "text": "can @dev-b look? not mail@lead" })))["told"], json!(["dev-b"]));
    eq!(sorted(&v(board.post(lead, &json!({ "to": "all", "text": "rules" })))["told"]), json!(["dev-a", "dev-b"]));
    throws(board.post(a, &json!({ "to": "all", "text": "x" })), "Only the coordinator");
    throws(board.post(a, &json!({ "to": "dev-b", "text": "x", "urgent": true })), "Only the coordinator");
    throws(board.post(a, &json!({ "to": "nobody", "text": "x" })), "no seat");
    eq!(sorted(&v(board.post(&LEADER, &json!({ "to": "dev-a", "text": "use semicolons" })))["told"]), json!(["dev-a", "lead"]));
}

#[test]
fn a_repeated_send_leaves_one_message() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    let first = v(board.post(a, &json!({ "to": "dev-b", "text": "once", "key": "k1" })));
    eq!(v(board.post(a, &json!({ "to": "dev-b", "text": "once", "key": "k1" })))["id"], first["id"]);
    eq!(board.waiting("dev-b").unwrap(), 1);
}

#[test]
fn a_message_handed_to_an_agent_that_vanished_goes_to_its_replacement() {
    let team = setup();
    let (board, a, b) = (team.board(), &team.a, &team.b);
    v(board.post(a, &json!({ "to": "dev-b", "text": "one" })));
    eq!(texts(&v(board.inbox(b))["messages"]), json!(["one"]));
    let got = v(board.open_seat(&LEADER, &json!({ "name": "dev-b" })));
    let code = &got["code"];
    let replaced = &got["replaced"];
    eq!(replaced, true);
    let next = &board.login(s(&v(board.join(&json!({ "code": code }), None))["token"]), None).unwrap();
    eq!(texts(&v(board.inbox(next))["messages"]), json!(["one"]));
    eq!(v(board.inbox(next))["messages"], json!([]));
    eq!(board.unread("dev-b").unwrap(), 0);
}

/// The exceptions with which an agent does only these kinds of work.
fn just(works: &[i64]) -> Value {
    let all: std::collections::BTreeSet<i64> = [1, 2, 4, 5, 6].iter().chain(works).copied().collect();
    Value::Object(all.into_iter().map(|id| (id.to_string(), json!(if works.contains(&id) { "yes" } else { "no" }))).collect())
}
#[test]
fn a_code_works_once_and_a_new_code_locks_out_the_old_agent() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let first = v(board.open_seat(lead, &json!({ "name": "dev-c" })));
    let token = &v(board.join(&json!({ "code": first["code"] }), None))["token"];
    throws(board.join(&json!({ "code": first["code"] }), None), "already used");
    v(board.open_seat(lead, &json!({ "name": "dev-c" })));
    throws(board.login(s(&token), None), "new agent");
    throws(board.login("", None), "not joined");
    throws(board.open_seat(a, &json!({ "name": "dev-d" })), "Only the coordinator");
    throws(board.open_seat(lead, &json!({ "name": "boss", "role": "coordinator" })), "Only the leader");
    throws(board.open_seat(lead, &json!({ "name": "x", "role": "boss" })), "Roles: Coordinator, Coder, Reviewer");
    throws(board.open_seat(lead, &json!({ "name": "leader" })), "short name");
}

#[test]
fn one_task_moves_from_claim_to_done_and_nothing_skips_a_step() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let pr = &team.enter("pr-1", "pr");
    throws(board.create_task(a, &json!({ "summary": "s", "title": "x", "body": "y" })), "Only the coordinator");
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Export", "body": "Add CSV", "paths": ["src/export"], "assignee": "dev-a" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Button", "body": "Add it", "paths": ["src/ui"], "depends_on": ["T-1"] })));
    let go = |who: &Actor, action: &Value, more: &Value, id: &Value| board.update(who, &merge(&[&json!({ "id": id, "action": action }), &more]));
    throws(go(b, &json!("claim"), &json!({}), &json!("T-1")), "assigned to dev-a");
    throws(go(b, &json!("claim"), &json!({}), &json!("T-2")), "T-1 must be done first");
    v(go(a, &json!("claim"), &json!({}), &json!("T-1")));
    throws(go(a, &json!("submit"), &json!({ "note": "tests pass" }), &json!("T-1")), "Save your progress first");
    throws(board.save(b, &json!({ "id": "T-1", "done": "x", "next": "y" })), "not yours");
    v(board.save(a, &json!({ "id": "T-1", "done": "all", "next": "review" })));
    throws(go(a, &json!("submit"), &json!({}), &json!("T-1")), "how you checked");
    throws(go(a, &json!("submit"), &json!({ "commit": "abc", "note": "12 tests pass" }), &json!("T-1")), "which branch");
    v(go(a, &json!("submit"), &json!({ "branch": "t-1-export", "commit": "abc", "note": "12 tests pass" }), &json!("T-1")));
    throws(go(a, &json!("approve"), &json!({ "note": "fine" }), &json!("T-1")), "other than the author");
    throws(go(pr, &json!("done"), &json!({}), &json!("T-1")), "dev-a merges T-1, not you");
    v(go(b, &json!("reject"), &json!({ "note": "empty file fails" }), &json!("T-1")));
    throws(go(a, &json!("submit"), &json!({ "note": "fixed" }), &json!("T-1")), "Save your progress first");
    v(board.save(a, &json!({ "id": "T-1", "done": "fixed", "next": "review" })));
    v(go(a, &json!("submit"), &json!({ "commit": "def", "note": "13 tests pass" }), &json!("T-1")));
    v(board.inbox(pr));
    v(go(b, &json!("approve"), &json!({ "note": "ran the tests" }), &json!("T-1")));
    eq!(board.waiting("pr-1").unwrap(), 0, "only who merges it hears of it");
    matches(&join(&texts(&v(board.inbox(a))["messages"]), "\n"), "Merge T-1 now");
    throws(go(b, &json!("done"), &json!({}), &json!("T-1")), "when a reviewer approved it");
    throws(go(pr, &json!("pr"), &json!({ "link": "https://example.test/1" }), &json!("T-1")), "dev-a opens the pull request");
    throws(go(a, &json!("done"), &json!({ "link": "javascript:alert(1)" }), &json!("T-1")), "https");
    let closed = v(go(a, &json!("done"), &json!({ "link": "https://example.test/1" }), &json!("T-1")));
    eq!(json!([closed["status"], closed["link"], closed["branch"], closed["reviewer"]]), json!(["done", "https://example.test/1", "t-1-export", "dev-b"]));
    eq!(filter(&map(&v(board.task_log(&json!({ "id": "T-1" }))), |e| slice(&e["kind"], 5, 99)), |k| !includes(&json!(["saved", "created", "assigned"]), &k)), json!(["claim", "submit", "reject", "submit", "approve", "done"]));
    eq!(v(go(b, &json!("claim"), &json!({}), &json!("T-2")))["owner"], "dev-b");
}

#[test]
fn overlapping_work_is_refused_until_the_first_task_is_finished() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    for one in list(&json!([["one", false], ["two", false], ["three", true]])) {
        let title = &one[0];
        let allow_overlap = &one[1];
        v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "paths": ["src/api/**"], "allow_overlap": allow_overlap })));
    }
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    throws(board.update(a, &json!({ "id": "T-3", "action": "claim" })), "one task at a time");
    throws(board.update(b, &json!({ "id": "T-2", "action": "claim" })), r"T-1 \(dev-a\) is already changing");
    v(board.update(b, &json!({ "id": "T-3", "action": "claim" })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "reclaim" })));
    throws(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y" })), "not yours");
}

#[test]
fn saving_hands_over_new_messages_and_a_replacement_gets_the_last_checkpoint() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Six steps", "body": "x", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.inbox(a));
    v(board.post(&LEADER, &json!({ "to": "dev-a", "text": "six colours" })));
    eq!(texts(&v(board.save(a, &json!({ "id": "T-1", "done": "steps 1-2", "next": "step 3" })))["messages"]), json!(["six colours"]));
    let code = &v(board.open_seat(lead, &json!({ "name": "dev-a" })))["code"];
    let briefing = v(board.join(&json!({ "code": code }), None));
    eq!(briefing["current_task"]["last_checkpoint"]["next"], "step 3");
    matches(s(&briefing["takeover"]), "do not redo");
    v(board.save(&board.login(s(&briefing["token"]), None).unwrap(), &json!({ "id": "T-1", "done": "all", "next": "nothing", "blocker": "no access" })));
    eq!(v(board.show_task(1, false))["status"], "blocked");
}

#[test]
fn a_failed_change_leaves_nothing_behind() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    throws(board.create_task(lead, &json!({ "summary": "s", "title": "x", "body": "y", "assignee": "nobody" })), "no seat");
    eq!(count(&v(board.tasks(false))), 0);
}

#[test]
fn only_the_leader_edits_instructions() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    throws(board.set_instructions(lead, &json!({ "key": "theme", "text": "x" })), "Only the leader");
    v(board.set_instructions(&LEADER, &json!({ "key": "theme", "text": "Ship the exporter" })));
    v(board.set_instructions(&LEADER, &json!({ "seat": "dev-a", "text": "You like tests" })));
    eq!(v(board.briefing(&a.name))["theme"], "Ship the exporter");
    eq!(v(board.briefing(&a.name))["your_instructions"], "You like tests");
}

#[test]
fn only_idle_agents_with_something_to_do_are_woken() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let runs = runs(json!({ "lead": "busy" }));
    v(board.post(a, &json!({ "to": "dev-b", "text": "hi" })));
    v(board.post(a, &json!({ "to": "lead", "text": "hi" })));
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(json!(runs.sent()), json!([]), "everyone spoke a moment ago");
    team.pass(1);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1);
    matches(s(&json!(runs.sent())[0]), "^dev-b: .*You are dev-b.*1 new board item.*Run: board inbox");
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1, "no second wake while it reacts");
}

#[test]
fn nobody_wakes_an_agent_whose_program_is_not_signed_in() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let inside = Arc::new(AtomicBool::new(false));
    let is_inside = inside.clone();
    let runs = Runs { reachable: Some(Box::new(move || is_inside.load(Ordering::SeqCst))), ..runs(json!({ "lead": "busy" })) };
    v(board.post(a, &json!({ "to": "dev-b", "text": "hi" })));
    team.pass(5);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(json!(runs.sent()), json!([]));
    inside.store(true, Ordering::SeqCst);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1);
}

#[test]
fn an_off_duty_agent_is_left_alone_and_wakes_when_back_on_duty() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let runs = runs(json!({ "lead": "busy" }));
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "off" })));
    v(board.post(a, &json!({ "to": "dev-b", "text": "hi" })));
    team.pass(5);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(json!(runs.sent()), json!([]));
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "on" })));
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1);
    matches(s(&json!(runs.sent())[0]), "^dev-b: ");
}

#[test]
fn an_agent_that_never_answers_is_reported_once_not_woken_for_ever() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let runs = runs(json!({ "lead": "busy" }));
    v(board.post(a, &json!({ "to": "dev-b", "text": "hi" })));
    for _ in 0..8 {
        team.pass(2);
        wake_round(&team.shared, &runs, &options()).unwrap();
    }
    eq!(count(&json!(runs.sent())), 2);
    matches(s(&v(board.seat("dev-b"))["alert"]), "does not react");
    board.forget_wakes().unwrap();
    eq!(v(board.seat("dev-b"))["silent_wakes"], 0);
    eq!(count(&v(board.history("#alerts", None, 30))), 1);
    eq!(json!([board.waiting("lead").unwrap(), board.waiting("leader").unwrap()]), json!([1, 0]), "the page lists it for the leader");
}

#[test]
fn a_silent_agent_is_restarted_by_the_board_first_and_reported_only_when_that_does_not_help() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let restarted = Arc::new(Mutex::new(Vec::new()));
    let seen = restarted.clone();
    let runs = Runs { restart: Some(Box::new(move |seat| seen.lock().push(seat.to_string()))), ..runs(json!({ "lead": "busy" })) };
    v(board.post(a, &json!({ "to": "dev-b", "text": "hi" })));
    for _ in 0..3 {
        team.pass(2);
        wake_round(&team.shared, &runs, &options()).unwrap();
    }
    eq!(json!([*restarted.lock(), runs.sent().len(), v(board.seat("dev-b"))["alert"]]), json!([["dev-b"], 2, null]));
    for _ in 0..6 {
        team.pass(2);
        wake_round(&team.shared, &runs, &options()).unwrap();
    }
    eq!(json!([restarted.lock().len(), runs.sent().len()]), json!([1, 4]));
    matches(s(&v(board.seat("dev-b"))["alert"]), "does not react");
    board.forget_wakes().unwrap();
    eq!(v(board.seat("dev-b"))["alert"], Value::Null);
}

#[test]
fn a_claimed_task_is_continued_but_not_without_progress_for_ever() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let runs = runs(json!({ "lead": "busy" }));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Long", "body": "x", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.inbox(a));
    let code = &v(board.open_seat(&LEADER, &json!({ "name": "dev-a" })))["code"];
    let token = &v(board.join(&json!({ "code": code, "thread": "vibe" }), Some("agent-2")))["token"];
    v(board.inbox(&board.login(s(&token), Some("agent-2")).unwrap()));
    for _ in 0..8 {
        team.pass(2);
        wake_round(&team.shared, &runs, &options()).unwrap();
        board.login(s(&token), Some("agent-2")).unwrap();
    }
    eq!(count(&json!(runs.sent())), 4);
    matches(s(&json!(runs.sent())[0]), "still hold T-1");
    assert!(count(&v(board.history("#alerts", None, 30))) > 0);
}

#[test]
fn a_reviewer_is_woken_for_what_was_handed_in_also_after_it_read_the_message() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let code = &v(board.open_seat(&LEADER, &json!({ "name": "rev", "role": "pr" })))["code"];
    v(board.add_vm(&LEADER, &json!({ "name": "agent-9", "address": "10.87.0.19" })));
    v(board.join(&json!({ "code": or(&v(board.set_vm(&LEADER, &json!({ "seat": "rev", "vm": "agent-9" })))["code"], &code), "thread": "vibe" }), Some("agent-9")));
    board.note_vm("agent-9", "ready", "").unwrap();
    let rev = json!({ "name": "rev", "role": "pr" });
    let runs = runs(json!({ "lead": "busy", "dev-a": "busy", "dev-b": "busy" }));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Long", "body": "x", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-1", "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ran it" })));
    v(board.inbox(&actor(&rev)));
    team.pass(2);
    wake_round(&team.shared, &runs, &options()).unwrap();
    matches(s(&json!(runs.sent())[0]), "^rev: .*T-1 waits for your review");
    v(board.update(&actor(&rev), &json!({ "id": "T-1", "action": "reject", "note": "it falls over" })));
    team.pass(2);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1);
}

#[test]
fn only_reviewers_review_they_share_the_queue_and_the_coordinator_hears_when_it_stays_too_long() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let house = |name: &Value, vm: &Value, address: &Value| {
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "pr", "reports_to": "lead" })));
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": address })));
        v(board.join(&json!({ "code": v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })))["code"], "thread": "vibe" }), vm.as_str()));
        board.note_vm(s(&vm), "ready", "").unwrap();
    };
    house(&json!("rev"), &json!("agent-9"), &json!("10.87.0.19"));
    let rev = json!({ "name": "rev", "role": "pr" });
    let hand_in = |who: &Actor, title: &Value| {
        let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "assignee": who.name, "allow_overlap": true })))["id"];
        v(board.update(who, &json!({ "id": id, "action": "claim" })));
        v(board.save(who, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(who, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": format!("b-{}", js::string(&id)) })));
        team.pass(1);
        id.clone()
    };
    let first = hand_in(a, &json!("One"));
    let second = hand_in(a, &json!("Two"));
    board.add_output("rev", &Piece { kind: "tool", key: Some("k"), title: Some(&format!("bash: git checkout b-{}", js::string(&second))), text: "", ..Piece::default() }).unwrap();
    v(board.inbox(lead));
    board.share_reviews().unwrap();
    eq!(json!([v(board.to_review("rev")), v(board.to_review("dev-b"))]), json!([[first, second], []]), "a developer gets no review");
    matches(&join(&map(&v(board.inbox(lead))["messages"], |m| m["text"].clone()), "\n"), r"T-1 waits for rev, who is busy with T-2[\s\S]*seat dev-[ab] --role reviewer");
    board.share_reviews().unwrap();
    eq!(count(&v(board.inbox(lead))["messages"]), 0, "it says so once");
    throws(board.update(b, &json!({ "id": first, "action": "pr", "link": "https://github.com/a/b/pull/1", "note": "used it" })), "reviewer, the coordinator");
    v(board.place_seat(lead, &json!({ "name": "dev-b", "role": "pr" })));
    let second2 = json!({ "name": "dev-b", "role": "pr" });
    v(board.inbox(&actor(&second2)));
    board.share_reviews().unwrap();
    eq!(json!([v(board.to_review("rev")), v(board.to_review("dev-b"))]), json!([[second], [first]]), "the reviewer keeps the one it is at");
    matches(s(&v(board.inbox(&actor(&second2)))["messages"][0]["text"]), r"you review T-1 by dev-a[\s\S]*approve T-1 --note");
    throws(board.update(&actor(&rev), &json!({ "id": first, "action": "reject", "note": "no" })), "dev-b reviews T-1");
    v(board.post(lead, &json!({ "to": "rev", "text": "yes, take the T-1 review" })));
    matches(s(&last(&v(board.inbox(&actor(&rev)))["messages"], 1)["text"]), r"Board: dev-b reviews T-1\. Work only on what the board gives you");
    board.add_output("dev-b", &Piece { kind: "tool", key: Some("k"), title: Some(&format!("bash: git checkout b-{}", js::string(&first))), text: "", ..Piece::default() }).unwrap();
    throws(board.update(lead, &json!({ "id": first, "action": "assign", "to": "rev" })), "dev-b reviews T-1 right now");
    throws(board.update(lead, &json!({ "id": second, "action": "assign", "to": "dev-a" })), "dev-a cannot review T-2");
    team.pass(6);
    v(board.update(lead, &json!({ "id": first, "action": "assign", "to": "rev" })));
    eq!(sorted(&v(board.to_review("rev"))), json!([first, second]));
    matches(s(&last(&v(board.inbox(&actor(&rev)))["messages"], 1)["text"]), "rev, you review T-1 by dev-a");
    v(board.update(lead, &json!({ "id": first, "action": "assign", "to": "dev-b" })));
    v(board.update(&actor(&second2), &json!({ "id": first, "action": "reject", "note": "no" })));
    v(board.save(a, &json!({ "id": first, "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": first, "action": "submit", "note": "ran it" })));
    eq!(v(board.to_review("dev-b")), json!([first]), "who sent it back checks it again");
    v(board.place_seat(lead, &json!({ "name": "dev-b", "role": "dev" })));
    board.share_reviews().unwrap();
    eq!(sorted(&v(board.to_review("rev"))), json!([first, second]), "a developer again, so its review goes back");
}

#[test]
fn a_coordinator_makes_a_developer_of_its_team_a_reviewer_and_back() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "One", "body": "x", "assignee": "dev-a" })))["id"];
    let wait = v(board.create_task(lead, &json!({ "summary": "s", "title": "Two", "body": "x", "assignee": "dev-b" })));
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    throws(board.place_seat(lead, &json!({ "name": "dev-a", "role": "pr" })), "still works on T-1");
    throws(board.place_seat(lead, &json!({ "name": "dev-b", "role": "coordinator" })), "Only the leader");
    throws(board.place_seat(a, &json!({ "name": "dev-b", "role": "pr" })), "");
    eq!(v(board.place_seat(lead, &json!({ "name": "dev-b", "role": "pr" })))["role"], "pr");
    eq!(find(&v(board.tasks(false)), |t| t["id"] == wait["id"])["assignee"], Value::Null);
    matches(s(&v(board.guide("dev-b"))["AGENTS.md"]), "You are dev-b, the reviewer");
    v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it" })));
    eq!(v(board.to_review("dev-b")), json!([id]));
    eq!(v(board.place_seat(lead, &json!({ "name": b.name, "role": "dev" })))["role"], "dev");
}

#[test]
fn a_coordinator_makes_the_roles_that_its_goal_needs_which_may_do_no_more_than_those_they_are_like() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    throws(board.make_role(a, &json!({ "name": "Level designer", "text": "x" })), "");
    throws(board.make_role(lead, &json!({ "name": "Boss", "like": "coordinator", "text": "x" })), "Only the leader");
    throws(board.make_role(lead, &json!({ "name": "Reviewer", "text": "x" })), "leader decides");
    eq!(v(board.make_role(lead, &json!({ "name": "Level designer", "like": "dev", "text": "Each hole has its own idea." })))["kind"], "dev");
    eq!(v(board.place_seat(lead, &json!({ "name": "dev-a", "role": "level designer" })))["role"], "dev");
    matches(s(&v(board.guide("dev-a"))["AGENTS.md"]), r"Role: Level designer[\s\S]*You are dev-a, a developer[\s\S]*Each hole has its own idea");
    v(board.make_role(lead, &json!({ "name": "Level designer", "text": "Fewer walls." })));
    matches(&board.role_text("dev-a").unwrap(), "Fewer walls");
    lacks(&board.role_text("dev-a").unwrap(), "its own idea");
    v(board.copy_role(&LEADER, &json!({ "name": "Artist", "from": "dev" })));
    throws(board.make_role(lead, &json!({ "name": "Artist", "text": "x" })), "leader decides");
}

#[test]
fn work_that_waits_for_another_task_is_not_handed_in() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Publish", "body": "x", "assignee": "dev-a" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
    let fix = v(board.create_task(lead, &json!({ "summary": "s", "title": "Fix", "body": "x", "assignee": "dev-b", "allow_overlap": true })));
    v(board.edit_task(lead, &json!({ "id": id, "depends_on": [fix["id"]] })));
    throws(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it" })), "T-1 waits for T-2");
    v(board.update(b, &json!({ "id": fix["id"], "action": "claim" })));
    v(board.update(&LEADER, &json!({ "id": fix["id"], "action": "done" })));
    eq!(v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it" })))["status"], "submitted");
}

#[test]
fn work_that_was_handed_in_once_goes_in_before_new_wishes_and_its_second_review_is_short() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let rev = &team.enter("rev", "pr");
    let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Missions", "body": "x", "assignee": "dev-a" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": "missions" })));
    let said = || join(&map(&v(board.read(rev, &json!({ "id": id })))["messages"], |m| m["text"].clone()), "\n");
    lacks(&said(), "sent this back before");
    v(board.update(rev, &json!({ "id": id, "action": "reject", "note": "no text" })));
    let more = v(board.create_task(lead, &json!({ "summary": "s", "title": "Markers", "body": "x" })));
    throws(board.edit_task(lead, &json!({ "id": id, "depends_on": [more["id"]] })), "goes in first: do not make it wait for T-2");
    v(board.edit_task(lead, &json!({ "id": more["id"], "depends_on": [id] })));
    v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": id, "action": "submit", "note": "text is there", "branch": "missions" })));
    matches(&said(), "You sent this back before");
}

#[test]
fn an_agent_that_goes_on_step_by_step_raises_no_alarm_unless_it_takes_much_too_long() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Camera", "body": "x", "assignee": "dev-a" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    let alarms = || {
        board.raise_quiet_tasks().unwrap();
        count(&filter(&v(board.history("#alerts", None, 30)), |m| is(s(&m["text"]), "no saved progress")))
    };
    let step = || board.add_output("dev-a", &Piece { kind: "tool", key: Some(&js::string(&json!(board.now()))), title: Some("bash: ls"), text: "", ..Piece::default() });
    team.pass(46);
    step().unwrap();
    eq!(alarms(), 0);
    team.pass(11);
    eq!(alarms(), 1, "it went silent");
    let other = housed();
    let next = &v(other.board().create_task(&other.lead, &json!({ "summary": "s", "title": "Camera", "body": "x", "assignee": "dev-a" })))["id"];
    v(other.board().update(&other.a, &json!({ "id": next, "action": "claim" })));
    other.pass(91);
    other.board().add_output("dev-a", &Piece { kind: "tool", key: Some("k"), title: Some("bash: ls"), text: "", ..Piece::default() }).unwrap();
    other.board().raise_quiet_tasks().unwrap();
    eq!(count(&v(other.board().history("#alerts", None, 30))), 0, "it works, so the leader hears nothing");
    matches(s(&last(&v(other.board().history(&format!("task:{}", number(next)), None, 30)), 1)["text"]), "for 91 minutes without a save");
}

fn ran(team: &Team, name: &str, title: &str, status: &str) {
    let board = team.board();
    board.add_output(name, &Piece { kind: "tool", key: Some(&format!("{title}{}", board.now())), title: Some(title), status: Some(status), text: "", ..Piece::default() }).unwrap();
}
#[test]
fn an_agent_that_runs_no_board_command_hears_in_its_turn_that_it_takes_long() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Camera", "body": "x", "assignee": "dev-a" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    let busy = runs(json!({ "dev-a": "busy" }));
    let heard = |minutes: i64, title: &str, status: &str| {
        for _ in 0..minutes {
            team.pass(1);
            ran(&team, "dev-a", title, status);
        }
        busy.clear();
        wake_round(&team.shared, &busy, &options()).unwrap();
        filter(&json!(busy.sent()), |said| is(s(said), "^dev-a in its turn")).as_array().unwrap().iter().map(|one| s(one).to_string()).collect::<Vec<_>>().join("|")
    };
    eq!(heard(19, "bash: ls", "completed"), "");
    // What a command says itself is not said twice.
    eq!(heard(2, "bash: cd x && board save T-1", "completed"), "");
    eq!(heard(10, "bash: ls", "completed"), "");
    eq!(heard(4, "bash: node --test", "in_progress"), "", "its tests may be about to end");
    board.close_output("dev-a").unwrap();
    team.pass(3);
    matches(&heard(0, "", ""), "You work on T-1 for 38 minutes now[\\s\\S]*interrupted you");
    eq!(heard(19, "bash: ls", "completed"), "");
    matches(&heard(1, "bash: ls", "completed"), "for 58 minutes");
    // A night without work does not count, and never is never.
    v(board.save_project(&LEADER, &json!({ "name": "Shop", "about": "x" })));
    board.set_care(&LEADER, &json!({ "long_work": "never" })).unwrap();
    eq!(heard(70, "bash: ls", "completed"), "");
    board.set_care(&LEADER, &json!({ "long_work": "60" })).unwrap();
    matches(&heard(1, "bash: ls", "completed"), "You work on T-1");
    // Whoever does nothing is woken as always, and not cut into.
    let idle = runs(json!({}));
    team.pass(61);
    wake_round(&team.shared, &idle, &options()).unwrap();
    eq!(count(&filter(&json!(idle.sent()), |said| is(s(said), "in its turn"))), 0);
}
#[test]
fn a_browser_of_its_own_is_only_wrong_where_a_3d_machine_is() {
    let own = "bash: cd /tmp/r1; C=$(ls -d ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome | head -1); CHROME=$C timeout 550 node e.js ~/src/game";
    let fine = [
        "bash: which chromium google-chrome; ls ~/.cache/ms-playwright",
        "bash: grep -rn 'chromium.launch(' test; node build.js",
        "bash: C=~/.cache/chrome; CHROME=$C CI=1 timeout 590 npx -y node@22 --test test/*.test.js",
        "bash: export CHROME=$C; node --test test/game.test.js",
        "bash: look index.html out.png --3d",
    ];
    for has_3d in [true, false] {
        let team = housed();
        let (board, lead, a) = (team.board(), &team.lead, &team.a);
        let busy = Runs { has_3d, ..runs(json!({ "dev-a": "busy" })) };
        let round = |title: &str| {
            team.pass(3);
            ran(&team, "dev-a", title, "completed");
            busy.clear();
            wake_round(&team.shared, &busy, &options()).unwrap();
            busy.sent().join("|")
        };
        let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Camera", "body": "x", "assignee": "dev-a" })))["id"];
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        for title in fine {
            lacks(&round(title), "in its turn");
        }
        let said = round(own);
        eq!(is(&said, "dev-a in its turn: .*a browser of your own[\\s\\S]*--3d"), has_3d);
        lacks(&round("bash: /usr/bin/chromium --no-sandbox --headless=new --screenshot index.html"), "in its turn");
    }
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let id = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Camera", "body": "x", "assignee": "dev-a" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    ran(&team, "dev-a", "bash: $CHROME --no-sandbox --headless=new --screenshot index.html", "in_progress");
    eq!(board.interjection("dev-a", true).unwrap().is_some(), true);
}

#[test]
fn where_github_runs_all_tests_an_agent_runs_only_those_of_its_change() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game", "merge_rule": "main" })));
    let claim = |title: &str| {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "project": "P-1", "assignee": "dev-a", "allow_overlap": true })))["id"].clone();
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        id
    };
    let says = |title: &str| {
        team.pass(3);
        ran(&team, "dev-a", title, "in_progress");
        board.interjection("dev-a", true).unwrap().unwrap_or_default()
    };
    let id = claim("Rain");
    let testing = || s(&v(board.show_task(1, true))["project"]["testing"]).to_string();
    matches(&testing(), "Run all of them once, just before you hand in");
    eq!(says("bash: node --test test/*.test.js"), "");
    let one = agent_comms::board::TestedMain { project: 1, repo: "me/game".into(), branch: "main".into(), file: "test-game.yml".into(), good: String::new(), key: "k".into() };
    let run = agent_comms::github::MainRun { run: 1, attempt: 1, began: i64::MAX, commit: "sha1".into(), ended: Some(true), newer: false, took: 0, passed: vec![], link: "link".into() };
    board.saw_main(&one, &run).unwrap();
    matches(&testing(), "Run only the tests of what you changed[\\s\\S]*GitHub runs all of them after each merge");
    lacks(&testing(), "Run all of them once");
    for part in ["bash: node --test test/rain.test.js test/road.test.js", "bash: node --test test/lan-*.test.js", "bash: npm test -- rain", "bash: cargo test rain", "bash: ls test/*.test.js", "bash: grep -l rain test/*.js; node --test test/rain.test.js"] {
        eq!(says(part), "", "{part}");
    }
    matches(&says("bash: cd real-car && timeout 590 node --test --test-concurrency=2 real-car/test/*.test.js real-car/tests/*.cjs > /tmp/all.log 2>&1"), "only those of what you changed");
    eq!(says("bash: npm test"), "", "once for each task");
    // Who works on the tests needs all of them.
    v(board.save(a, &json!({ "id": id, "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": id, "action": "release", "note": "x" })));
    claim("Repair the tests on the main branch");
    eq!(says("bash: node --test"), "");
    // What the leader wrote goes before it.
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "testing": "Always run all." })));
    eq!(testing(), "Always run all.");
}

#[test]
fn only_a_new_question_in_help_wakes_an_agent_and_only_when_it_has_no_work() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let runs = runs(json!({ "lead": "busy", "dev-a": "busy" }));
    team.pass(40);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(json!(runs.sent()), json!([]));
    v(board.post(a, &json!({ "to": "general", "text": "SQLite is nice" })));
    team.pass(1);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(json!(runs.sent()), json!([]), "talk is no reason");
    v(board.post(a, &json!({ "to": "help", "text": "anyone know SQLite?" })));
    team.pass(1);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1);
    matches(s(&json!(runs.sent())[0]), "asks for help");
}

#[test]
fn a_member_without_a_vm_is_not_woken() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    let runs = runs(json!({}));
    v(board.post(a, &json!({ "to": "dev-b", "text": "hi" })));
    team.pass(5);
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(json!(runs.sent()), json!([]));
    eq!(v(board.seat("dev-b"))["alert"], Value::Null);
}

#[test]
fn a_link_names_the_repository_and_tasks_take_it_from_their_goal() {
    for one in list(&json!([["https://github.com/me/game/tree/feature/cars", "https://github.com/me/game", "feature/cars"], ["https://gitlab.com/a/b/game/-/tree/dev", "https://gitlab.com/a/b/game", "dev"], ["https://github.com/me/game.git#dev", "https://github.com/me/game.git", "dev"], ["https://github.com/me/game", "https://github.com/me/game", null], ["git@github.com:me/game.git#dev", "git@github.com:me/game.git", "dev"]])) {
        let link = &one[0];
        let repo = &one[1];
        let branch = &one[2];
        eq!(v(parse_target(s(link))), json!({ "repo": repo, "branch": branch }), "{link}");
    }
    for link in list(&json!(["ext::sh -c x", "--upload-pack=x", "http://x.test/a", "https://me:key@x.test/a", "file:///c/x", "https://x.test/a#-b", "https://x.test/a#a..b", "x"])) {
        throws(parse_target(s(&link)), ".");
    }
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "target": "https://github.com/me/game/tree/main" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Car", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Site", "body": "x", "target": "https://github.com/me/site#dev" })));
    eq!(v(board.show_task(2, false))["target"], json!({ "repo": "https://github.com/me/game", "branch": "main", "upstream": null }));
    eq!(v(board.show_task(3, false))["target"]["branch"], "dev");
    eq!(v(board.edit_task(lead, &json!({ "id": "T-3", "target": "" })))["target"]["branch"], "main");
}

#[test]
fn each_agent_gets_its_own_clone_and_keeps_its_branches_in_it() {
    let home = Folder::new("home");
    let at = |path: &Path| path.to_string_lossy().into_owned();
    let src = |name: &str| at(&home.join("src").join(name));
    let repo = at(&home.join("game"));
    git(&["init", "-q", "-b", "main", &repo]);
    git(&["-C", &repo, "commit", "-q", "--allow-empty", "-m", "start"]);
    let target = Code { repo: repo.clone(), branch: None, upstream: None };
    let first = v(clone(&target, "dev-a", &home, None));
    eq!(first, json!({ "folder": src("game"), "already_there": false }));
    let folder = s(&first["folder"]);
    git(&["-C", folder, "switch", "-q", "-c", "wheels"]);
    eq!(v(clone(&target, "dev-a", &home, None))["already_there"], true);
    eq!(git(&["-C", folder, "branch", "--show-current"]), "wheels");
    let original = at(&home.join("original"));
    git(&["clone", "-q", &repo, &original]);
    for _ in 0..2 {
        v(clone(&Code { upstream: Some(Target { repo: original.clone(), branch: None }), ..target.clone() }, "dev-a", &home, None));
    }
    eq!(git(&["-C", folder, "remote", "get-url", "upstream"]), original);
    matches(&git(&["-C", folder, "branch", "--remotes"]), "upstream/main");
    eq!(v(clone(&target, "dev-b", &home, None))["folder"], src("game-dev-b"));
    throws(clone(&Code { repo: at(&home.join("none")), ..target.clone() }, "dev-a", &home, None), "git failed");
    let moved = v(clone(&target, "dev-a", &home, Some("shop")));
    eq!(moved, json!({ "folder": src("shop"), "already_there": true }));
    eq!(git(&["-C", s(&moved["folder"]), "branch", "--show-current"]), "wheels", "it moved with all its work");
    // Its agent may have started in the folder of the project before the code was there.
    fs::create_dir(home.join("src").join("cars")).unwrap();
    eq!(v(clone(&target, "dev-c", &home, Some("cars"))), json!({ "folder": src("cars"), "already_there": false }));
}

#[test]
fn work_in_a_fork_goes_to_the_upstream_repository() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let (fork, original) = ("https://github.com/me/game", "https://github.com/them/game");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "target": fork, "upstream": format!("{}/tree/dev", original) })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Car", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Site", "body": "x", "target": "https://github.com/me/site" })));
    eq!(v(board.show_task(2, false))["target"], json!({ "repo": fork, "branch": null, "upstream": { "repo": original, "branch": "dev" } }));
    eq!(v(board.show_task(3, false))["target"]["upstream"], Value::Null);
    throws(board.edit_task(lead, &json!({ "id": "T-2", "upstream": "ext::x" })), ".");
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y", "branch": "car" })));
    throws(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok" })), "must be on GitHub first");
    v(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" })));
    v(board.update(lead, &json!({ "id": "T-2", "action": "approve", "note": "ok" })));
    matches(s(&last(&v(board.inbox(pr))["messages"], 1)["text"]), r"goes to https://github\.com/them/game, dev");
}

#[test]
fn what_goes_online_when_it_is_merged_waits_for_the_leader() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let link = "https://github.com/me/site/pull/1";
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let project = v(board.save_project(&LEADER, &json!({ "name": "Site", "target": "https://github.com/me/site", "live": true })));
    eq!(v(board.projects())[0]["live"], true);
    throws(board.save_project(lead, &json!({ "id": project["id"], "live": false })), "leader");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Site", "body": "x", "project": project["id"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Page", "body": "x" })));
    let go = |actor: &Actor, action: &Value, more: &Value| board.update(actor, &merge(&[&json!({ "id": "T-2", "action": action, "note": "tried it" }), &more]));
    let hand_in = || {
        v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y", "branch": "page" })));
        v(go(a, &json!("submit"), &json!({ "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" })));
    };
    v(go(a, &json!("claim"), &json!({})));
    hand_in();
    matches(&told(pr), "Do not merge it");
    throws(go(pr, &json!("approve"), &json!({ "link": link })), "last task of T-1.*--compared");
    throws(go(pr, &json!("approve"), &json!({ "link": link, "compared": "The page is there, and a stranger would call it a page." })), "--changes");
    throws(go(pr, &json!("done"), &json!({ "link": link })), "dev-a merges T-2");
    throws(go(&LEADER, &json!("publish"), &json!({})), "does not wait");
    eq!(v(go(pr, &json!("approve"), &json!({ "link": link, "changes": "a new page", "compared": "The page is there, and a stranger would call it a page." })))["to_publish"], true);
    matches(&told(pr), "do not merge T-2");
    matches(&join(&texts(&v(board.read(&LEADER, &json!({ "id": "task:2" })))["messages"]), "\n"), "ready to go online");
    board.remind_merges().unwrap();
    lacks(&told(pr), "(?i)merge");
    throws(go(a, &json!("done"), &json!({})), "has not said yes");
    throws(go(lead, &json!("done"), &json!({})), "has not said yes");
    throws(go(pr, &json!("publish"), &json!({})), "leader");
    // Sent back, it needs a new yes.
    eq!(v(go(&LEADER, &json!("publish"), &json!({})))["to_publish"], false);
    matches(&told(a), r"says yes to T-2: put it online now\. Merge it: merge T-2");
    v(go(&LEADER, &json!("reject"), &json!({})));
    if v(board.show_task(2, false))["status"] == "open" {
        v(go(a, &json!("claim"), &json!({})));
    }
    hand_in();
    throws(go(pr, &json!("done"), &json!({ "link": link })), "dev-a merges T-2");
    v(go(pr, &json!("approve"), &json!({ "link": link, "changes": "a better page", "compared": "The page is there, and a stranger would call it a page." })));
    v(go(&LEADER, &json!("publish"), &json!({})));
    throws(go(a, &json!("done"), &json!({ "note": "" })), "where it is online");
    eq!(v(go(a, &json!("done"), &json!({})))["status"], "done");
}

#[test]
fn a_project_says_how_to_try_its_work_and_how_to_publish_it() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let link = "https://github.com/me/site/pull/1";
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let project = v(board.save_project(&LEADER, &json!({ "name": "Site", "target": "https://github.com/me/site", "live": true, "preview": "Push it to the branch preview.", "publish": "Merge it, then make a release." })));
    throws(board.save_project(lead, &json!({ "id": project["id"], "publish": "Just merge." })), "leader");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Site", "body": "x", "project": project["id"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Page", "body": "x" })));
    let go = |actor: &Actor, action: &Value, more: &Value| board.update(actor, &merge(&[&json!({ "id": "T-2", "action": action, "note": "tried it" }), &more]));
    v(go(a, &json!("claim"), &json!({})));
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y", "branch": "page" })));
    v(go(a, &json!("submit"), &json!({ "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" })));
    let asked = told(pr);
    matches(&asked, "--preview URL");
    matches(&asked, r"Push it to the branch preview\.");
    lacks(&asked, "make a release");
    throws(go(pr, &json!("approve"), &json!({ "link": link, "changes": "a page", "compared": "The page is there, and a stranger would call it a page." })), "--preview URL");
    throws(go(pr, &json!("approve"), &json!({ "link": link, "changes": "a page", "preview": "javascript:alert(1)", "compared": "The page is there, and a stranger would call it a page." })), "https");
    eq!(v(go(pr, &json!("approve"), &json!({ "link": link, "changes": "a page", "preview": "https://example.test/preview/", "compared": "The page is there, and a stranger would call it a page." })))["preview"], "https://example.test/preview/");
    matches(&join(&texts(&v(board.read(&LEADER, &json!({ "id": "task:2" })))["messages"]), "\n"), r"Try it: https://example\.test/preview/[\s\S]*What is new: a page");
    v(go(&LEADER, &json!("publish"), &json!({})));
    matches(&told(a), r"Merge it, then make a release\.");
}

#[test]
fn a_key_in_the_work_stops_it_and_one_of_the_team_also_reaches_the_leader() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Page", "body": "x" })));
    let leak = |ours: bool| LeakCheck { leaks: vec![Leak { what: "a GitHub key".into(), file: "x.js".into(), commit: "abc1234".into(), ours }], ..Default::default() };
    let alerts = || count(&filter(&texts(&v(board.read(&LEADER, &json!({ "id": "task:1" })))["messages"]), |t| is(s(&t), "A key of your team")));
    let input = json!({ "id": "T-1", "action": "submit" });
    throws(board.note_leaks(a, &input, &leak(false)), r"Not handed on.*x\.js \(commit abc1234\)");
    board.note_leaks(a, &merge(&[&input, &json!({ "not_secret": "an example from the manual" })]), &leak(false)).unwrap();
    matches(s(&v(board.show_task(1, false))["leaks"]), "an example from the manual");
    eq!(alerts(), 0);
    for _ in 0..2 {
        throws(board.note_leaks(a, &merge(&[&input, &json!({ "not_secret": "really" })]), &leak(true)), "Not handed on");
    }
    eq!(alerts(), 1);
    board.note_leaks(a, &input, &LeakCheck { leaks: vec![], missed: Some("GitHub did not answer".into()), ..Default::default() }).unwrap();
    matches(s(&v(board.show_task(1, false))["leaks"]), "Not searched");
}

#[test]
fn a_branch_shows_on_the_board_as_soon_as_it_is_saved() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "x" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    throws(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y", "branch": "-x" })), "not a branch name");
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y", "branch": "wheels" })));
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    eq!(v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ok", "commit": "abc" })))["branch"], "wheels");
}

#[test]
fn each_level_is_closed_by_the_one_who_set_it() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    throws(board.create_task(lead, &json!({ "summary": "s", "kind": "goal", "title": "Game", "body": "x" })), "Only the leader");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Create a racing game", "body": "x" })));
    eq!(board.waiting("lead").unwrap(), 1);
    throws(board.update(a, &json!({ "id": "T-1", "action": "claim" })), "is a goal");
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Create a car", "body": "x", "steps": ["add wheels"], "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    let step = &v(board.add_step(a, &json!({ "id": "T-2", "title": "add doors" })))["step"];
    throws(board.add_step(b, &json!({ "id": "T-2", "title": "x" })), "Only the coordinator");
    throws(board.tick(b, &json!({ "id": step })), "Only the coordinator");
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y" })));
    v(board.tick(a, &json!({ "id": step })));
    throws(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok" })), "S-1 add wheels");
    v(board.tick(a, &json!({ "id": "S-1" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok" })));
    throws(board.tick(a, &json!({ "id": step, "done": false })), "submitted");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "all" })), "T-2");
    throws(board.update(lead, &json!({ "id": "T-2", "action": "done" })), "without a review");
    eq!(v(board.update(lead, &json!({ "id": "T-2", "action": "done", "note": "I read it" })))["status"], "done");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "done" })), "Only the leader");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "cancel" })), "Only the leader");
    v(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "drives", "short": "nothing" })));
    matches(s(&v(board.notifications())[0]["text"]), "T-1 looks reached");
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "reject", "note": "no sound" })));
    eq!(v(board.update(&LEADER, &json!({ "id": "T-1", "action": "done" })))["status"], "done");
    throws(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "x", "body": "x" })), "goal T-1 is done");
}

#[test]
fn an_agent_writes_down_its_steps_first_and_ticks_them_off_as_it_saves() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "x", "assignee": "dev-a" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Boat", "body": "x", "assignee": "dev-b" })));
    matches(s(&v(board.update(a, &json!({ "id": "T-1", "action": "claim" })))["plan"]), "3 to 8 steps.*step T-1");
    v(board.update(b, &json!({ "id": "T-2", "action": "claim" })));
    // Without steps it is said once more, at the first save. Then it was a choice.
    matches(s(&v(board.save(b, &json!({ "id": "T-2", "done": "x", "next": "y" })))["plan"]), "step T-2");
    eq!(v(board.save(b, &json!({ "id": "T-2", "done": "x", "next": "y" })))["plan"], Value::Null);
    let added = v(board.add_step(a, &json!({ "id": "T-1", "titles": ["wheels", "doors", "paint"] })));
    eq!(map(&added["steps"], |one| one["step"].clone()), json!(["S-1", "S-2", "S-3"]));
    let plan = |name: &str| v(board.output(&json!({ "seat": name }))).as_array().unwrap().iter().filter(|row| row["kind"] == "plan").map(|row| s(&row["text"]).to_string()).collect::<Vec<_>>();
    assert_eq!(plan("dev-a"), ["[>] wheels\n[ ] doors\n[ ] paint"]);
    throws(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y", "tick": ["S-9"] })), "no step S-9");
    throws(board.save(b, &json!({ "id": "T-2", "done": "x", "next": "y", "tick": ["S-1"] })), "S-1 is a step of T-1");
    matches(s(&v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y", "tick": ["S-1"] })))["plan"]), "^Open steps: S-2 doors; S-3 paint");
    assert_eq!(plan("dev-a"), ["[x] wheels\n[>] doors\n[ ] paint"]);
    throws(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ok" })), "S-2 doors; S-3 paint. All at once: tick S-2 S-3");
    // Whoever goes on with it sees what is open.
    v(board.update(a, &json!({ "id": "T-1", "action": "release", "note": "no time" })));
    v(board.update(b, &json!({ "id": "T-2", "action": "release", "note": "no time" })));
    matches(s(&v(board.update(b, &json!({ "id": "T-1", "action": "claim" })))["plan"]), "^Open steps: S-2 doors");
    assert_eq!(plan("dev-b"), ["[x] wheels\n[>] doors\n[ ] paint"]);
    v(board.tick(b, &json!({ "ids": ["S-2", "S-3"] })));
    eq!(v(board.save(b, &json!({ "id": "T-1", "done": "x", "next": "y" })))["plan"], Value::Null);
}

#[test]
fn the_coordinator_cannot_close_its_own_unreviewed_work_or_that_of_the_leader() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "own", "body": "x" })));
    v(board.create_task(&LEADER, &json!({ "title": "his", "body": "x" })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(lead, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "ok", "short": "nothing" })));
    throws(board.update(lead, &json!({ "id": "T-1", "action": "done", "note": "ok" })), "approved first");
    throws(board.update(lead, &json!({ "id": "T-2", "action": "done", "note": "ok" })), "approved first");
}

#[test]
fn a_task_can_be_edited_but_not_into_a_circle_or_onto_other_work() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "one", "body": "x", "paths": ["src/a"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "two", "body": "x", "paths": ["src/b"], "depends_on": ["T-1"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "three", "body": "x", "paths": ["src/c"] })));
    throws(board.edit_task(lead, &json!({ "id": "T-1", "depends_on": ["T-2"] })), "wait for each other");
    throws(board.edit_task(a, &json!({ "id": "T-1", "title": "x" })), "Only the coordinator");
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.update(b, &json!({ "id": "T-3", "action": "claim" })));
    throws(board.edit_task(lead, &json!({ "id": "T-3", "paths": ["src/a/x.ts"] })), r"T-1 \(dev-a\)");
    let edited = v(board.edit_task(lead, &json!({ "id": "T-1", "title": "new", "checks": "tests pass" })));
    eq!(json!([edited["title"], edited["body"], edited["checks"], edited["status"]]), json!(["new", "x", "tests pass", "claimed"]));
    matches(s(&last(&v(board.inbox(a))["messages"], 1)["text"]), r#"The title: new \(was one\)\.\nDone when: Added: "tests pass"\."#);
}

#[test]
fn shared_files_have_a_place_a_history_and_an_owner() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let save = |who: &Actor, path: &Value, value: &Value, base: &Value| board.save_file(who, &json!({ "path": path, "base64": bytes(s(&value)), "base": base }));
    for path in list(&json!(["../x", "a/../b", "/", "a//b", "c:/x", "nul.txt", "a/b.", "x".repeat(101)])) {
        throws(save(&LEADER, &path, &json!("x"), &Value::Null), "Use a path");
    }
    v(save(lead, &json!("design/colours.md"), &json!("red"), &Value::Null));
    throws(save(a, &json!("design/colours.md"), &json!("blue"), &json!(1)), "You can write in agents/dev-a");
    throws(save(a, &json!("everyone/bin/tool"), &json!("x"), &Value::Null), "You can write");
    eq!(v(save(a, &json!("~/notes.md"), &json!("hi"), &Value::Null))["path"], "agents/dev-a/notes.md");
    throws(save(b, &json!("agents/dev-a/notes.md"), &json!("x"), &json!(1)), "You can write");
    throws(save(lead, &json!("design/colours.md"), &json!("blue"), &Value::Null), "already exists");
    throws(save(lead, &json!("design/colours.md/x"), &json!("blue"), &Value::Null), "in the way");
    eq!(v(save(&LEADER, &json!("Design/Colours.md"), &json!("blue"), &json!(1)))["version"], 2);
    throws(save(lead, &json!("design/colours.md"), &json!("green"), &json!(1)), "version 2 by leader");
    eq!(v(board.read_file(&json!({ "path": "design/colours.md", "version": 1 })))["base64"], bytes("red"));
    v(board.inbox(a));
    v(save(lead, &json!("everyone/AGENTS.md"), &json!("Never push to main."), &json!(1)));
    eq!(v(board.briefing("dev-a"))["rules_for_everyone"], "Never push to main.");
    matches(s(&v(board.inbox(a))["messages"][0]["text"]), "rules for everyone changed");
}

#[test]
fn a_folder_serves_many_tasks_and_stays_attached_when_it_moves() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let put = |path: &Value| board.save_file(lead, &json!({ "path": path, "base64": bytes(s(&path)) }));
    v(put(&json!("art/car.txt")));
    v(put(&json!("art/road.txt")));
    v(put(&json!("goal.txt")));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "attach": ["goal.txt"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Car", "body": "x", "attach": ["art"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Road", "body": "x", "attach": ["art/road.txt"] })));
    throws(board.attach(a, &json!({ "id": "T-2", "path": "goal.txt" })), "Only the coordinator");
    throws(board.attach(lead, &json!({ "id": "T-2", "path": "nothing" })), "no file");
    v(board.move_file(&LEADER, &json!({ "path": "art", "to": "assets/art" })));
    throws(board.move_file(&LEADER, &json!({ "path": "assets", "to": "assets/x" })), "into itself");
    throws(board.move_file(a, &json!({ "path": "goal.txt", "to": "agents/dev-a/goal.txt" })), "You can write");
    let names = |what: &Value| map(&v(board.pull(a, &json!({ "what": what })))["files"], |f| f["path"].clone());
    let always = json!(["everyone/AGENTS.md", "everyone/packages.md"]);
    eq!(names(&Value::Null), always);
    eq!(names(&json!("T-2")), concat(&[&json!(["assets/art/car.txt"]), &json!(["assets/art/road.txt"]), &always, &json!(["goal.txt"])]));
    eq!(names(&json!("T-3")), concat(&[&json!(["assets/art/road.txt"]), &always]));
    v(board.update(a, &json!({ "id": "T-3", "action": "claim" })));
    v(board.save_file(a, &json!({ "path": "tasks/T-3/result.txt", "base64": bytes("x") })));
    throws(board.save_file(a, &json!({ "path": "tasks/T-2/result.txt", "base64": bytes("x") })), "You can write");
    assert!(includes(&names(&Value::Null), &json!("tasks/T-3/result.txt")));
    v(board.delete_file(&LEADER, &json!({ "path": "assets" })));
    eq!(v(board.show_task(2, false))["attached"], json!([]));
}

#[test]
fn a_database_from_before_goals_and_files_is_upgraded_and_keeps_its_data() {
    let folder = Folder::new("db");
    let file = folder.join("board.sqlite").to_string_lossy().into_owned();
    let old = Connection::open(&file).unwrap();
    old.execute_batch(UPGRADES[0]).unwrap();
    old.execute_batch(
        "PRAGMA user_version = 1;
        INSERT INTO tasks (title, body, created_by, created_at, updated_at) VALUES ('Old', 'x', 'leader', 1, 1);
        INSERT INTO seats (name, role, created_at) VALUES ('pr-1', 'pr', 1);
        INSERT INTO settings VALUES ('role:pr', 'Be kind.')",
    )
    .unwrap();
    old.close().unwrap();
    for _ in 0..2 {
        let board = Board::new(open_database(&file).unwrap());
        let task = v(board.show_task(1, false));
        eq!(json!([task["title"], task["kind"], count(&v(board.files()))]), json!(["Old", "task", 2]));
        eq!(json!([v(board.seat("pr-1"))["role_name"], v(board.briefing("pr-1"))["role_instructions"].as_str().unwrap().split("\n\n## ").next()]), json!(["Reviewer", "Be kind."]));
    }
}

#[test]
fn a_role_can_be_copied_changed_restored_and_deleted() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    throws(board.copy_role(lead, &json!({ "name": "x", "from": "dev" })), "Only the leader");
    let mine = v(board.copy_role(&LEADER, &json!({ "name": "Team coord", "from": "coordinator" })));
    eq!(json!([mine["kind"], mine["builtin"], mine["text"]]), json!(["coordinator", false, v(board.roles())[0]["text"]]));
    for name in list(&json!(["team COORD", "Dev", "pr", "7"])) {
        throws(board.copy_role(&LEADER, &json!({ "name": name, "from": "dev" })), "Another role");
    }
    v(board.edit_role(&LEADER, &json!({ "id": mine["id"], "name": "Squad lead", "text": "You are {name} and report to {boss}. Team: {team}." })));
    throws(board.edit_role(&LEADER, &json!({ "id": mine["id"], "restore": true })), "built-in");
    v(board.open_seat(&LEADER, &json!({ "name": "red", "role": "squad lead", "reports_to": "lead" })));
    v(board.open_seat(&LEADER, &json!({ "name": "red-1", "reports_to": "red" })));
    assert!(s(&v(board.briefing("red"))["role_instructions"]).starts_with("You are red and report to lead. Team: red-1.\n\n## "));
    throws(board.delete_role(&LEADER, &json!({ "id": mine["id"] })), "red still has");
    throws(board.delete_role(&LEADER, &json!({ "id": "dev" })), "built-in");
    v(board.inbox(a));
    v(board.edit_role(&LEADER, &json!({ "id": "dev", "text": "Short." })));
    eq!(v(board.roles())[1]["changed"], true);
    matches(s(&last(&texts(&v(board.inbox(a))["messages"]), 1)), "Run: me");
    assert!(s(&v(board.briefing("dev-a"))["role_instructions"]).starts_with("Short.\n\n## "));
    v(board.edit_role(&LEADER, &json!({ "id": "dev", "restore": true })));
    matches(s(&v(board.briefing("dev-a"))["role_instructions"]), r"You are dev-a, a developer\. You report to lead");
    eq!(v(board.roles())[1]["changed"], false);
}

#[test]
fn a_team_coordinator_directs_its_own_team_only_and_hears_only_about_it() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let red = &team.enter("red", "coordinator");
    v(board.place_seat(&LEADER, &json!({ "name": "red", "reports_to": "lead" })));
    let code = &v(board.open_seat(red, &json!({ "name": "red-1" })))["code"];
    let dev = &board.login(s(&v(board.join(&json!({ "code": code }), None))["token"]), None).unwrap();
    eq!(v(board.seat("red-1"))["reports_to"], "red");
    throws(board.set_duty(red, &json!({ "seat": "dev-a", "duty": "off" })), "not in your team");
    throws(board.open_seat(red, &json!({ "name": "dev-a" })), "not in your team");
    throws(board.open_seat(red, &json!({ "name": "new", "reports_to": "lead" })), "not in your team");
    throws(board.place_seat(&LEADER, &json!({ "name": "lead", "reports_to": "red" })), "in the team of lead");
    throws(board.place_seat(&LEADER, &json!({ "name": "red", "role": "dev" })), "still reports to red");
    throws(board.place_seat(&LEADER, &json!({ "name": "red-1", "reports_to": "dev-a" })), "not a coordinator");
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Other", "body": "x", "assignee": "dev-a" })));
    v(board.create_task(red, &json!({ "summary": "s", "title": "Ours", "body": "x", "assignee": "red-1" })));
    throws(board.create_task(red, &json!({ "summary": "s", "title": "x", "body": "x", "assignee": "dev-a" })), "not in your team");
    throws(board.update(red, &json!({ "id": "T-1", "action": "cancel" })), "another team");
    for who in [lead, red] {
        while truthy(&json!(count(&v(board.inbox(who))["messages"]))) {}
    }
    v(board.update(dev, &json!({ "id": "T-2", "action": "claim", "note": "I start with the door." })));
    eq!(json!([board.waiting("red").unwrap(), board.waiting("lead").unwrap()]), json!([1, 0]));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim", "note": "I start with the roof." })));
    eq!(json!([board.waiting("red").unwrap(), board.waiting("lead").unwrap()]), json!([1, 1]));
    board.raise("red-1", "it is stuck", "Look.").unwrap();
    eq!(json!([board.waiting("red").unwrap(), board.waiting("lead").unwrap()]), json!([2, 1]));
    eq!(v(board.set_duty(lead, &json!({ "seat": "red-1", "duty": "off" })))["duty"], "off");
    eq!(v(board.open_seat(lead, &json!({ "name": "red" })))["replaced"], true);
}

#[test]
fn a_members_own_key_goes_before_that_of_its_role_and_that_before_everyones() {
    let team = setup();
    let (board, a, lead) = (team.board(), &team.a, &team.lead);
    let add = |name: &Value, kind: &Value| v(board.save_key(&LEADER, &json!({ "name": name, "kind": kind, "sealed": format!("sealed {}", js::string(&name)) })))["id"].clone();
    let (all, dev, own, mistral) = (add(&json!("all"), &json!("github")), add(&json!("dev"), &json!("github")), add(&json!("own"), &json!("github")), add(&json!("m"), &json!("mistral")));
    let role = &v(board.seat("dev-a"))["role_id"];
    let use_ = |scope: &Value, target: &Value, key: &Value, kind: &Value| board.use_key(&LEADER, &json!({ "scope": scope, "target": target, "kind": kind, "key": key }));
    let github = || sealed(&board, "dev-a")["github"].clone();
    eq!(github(), Value::Null);
    v(use_(&json!("everyone"), &json!(""), &all, &json!("github")));
    eq!(github(), "sealed all");
    v(use_(&json!("role"), &role, &dev, &json!("github")));
    eq!(github(), "sealed dev");
    eq!(sealed(&board, "lead")["github"], "sealed all");
    v(use_(&json!("seat"), &json!("dev-a"), &own, &json!("github")));
    eq!(github(), "sealed own");
    v(use_(&json!("seat"), &json!("dev-a"), &json!("none"), &json!("github")));
    eq!(github(), Value::Null);
    v(use_(&json!("seat"), &json!("dev-a"), &json!(""), &json!("github")));
    eq!(github(), "sealed dev");
    v(board.save_key(&LEADER, &json!({ "id": dev, "kind": "github", "sealed": "new" })));
    eq!(github(), "new");
    v(board.delete_key(&LEADER, &json!({ "id": dev })));
    eq!(github(), "sealed all");
    eq!(sealed(&board, "dev-a")["mistral"], Value::Null);
    throws(use_(&json!("everyone"), &json!(""), &mistral, &json!("github")), "mistral key");
    for who in [a, lead] {
        throws(board.save_key(who, &json!({ "name": "x", "kind": "github", "sealed": "x" })), "Only the leader");
        throws(board.use_key(who, &json!({ "scope": "everyone", "kind": "github", "key": own })), "Only the leader");
        throws(board.delete_key(who, &json!({ "id": own })), "Only the leader");
    }
    assert!(!json!([v(board.keys()), v(board.events(100))]).to_string().contains("sealed"));
}

#[test]
fn the_key_of_a_repository_goes_before_that_of_a_member_and_a_role_changes_nothing_there() {
    let team = setup();
    let board = team.board();
    let add = |name: &str| {
        v(board.save_key(&LEADER, &json!({ "name": name, "kind": "github", "sealed": name })))["id"].clone()
    };
    let (new, classic) = (add("new"), add("classic"));
    let place = |place: &str, key: Value| board.place_key(&LEADER, &json!({ "place": place, "key": key }));
    let key = |repo: &str| json!(board.github_key("dev-a", repo).unwrap());
    let who = |target: &str, key: &Value| v(board.use_key(&LEADER, &json!({ "scope": if target.is_empty() { "everyone" } else { "seat" }, "target": target, "kind": "github", "key": key })));
    eq!(board.has_github("dev-a").unwrap(), false);
    v(place("https://github.com/Me/game.git", new.clone()));
    eq!(key("me/Game"), "new");
    eq!(key("me/other"), Value::Null);
    eq!(board.has_github("dev-a").unwrap(), true);
    who("", &classic);
    v(place("you", classic.clone()));
    v(place("you/lib", new.clone()));
    eq!(json!([key("me/game"), key("me/other"), key("you/x"), key("you/lib"), key("")]), json!(["new", "classic", "classic", "new", "classic"]));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-a", "role": "pr" })));
    eq!(key("me/game"), "new");
    // Whoever is to have none has none anywhere.
    who("dev-a", &json!("none"));
    eq!(json!([key("me/game"), key("")]), json!([null, null]));
    eq!(board.has_github("dev-a").unwrap(), false);
    who("dev-a", &json!(""));
    // Refused in one place, and another key there: it hears that.
    board.key_refused("dev-a", "me/game", "push", "no").unwrap();
    v(place("me/game", classic.clone()));
    matches(&join(&texts(&v(board.history("#alerts", None, 30))), " "), "choose a key that may do this for me/game(.|\n)*dev-a, you have another GitHub key now");
    v(place("me/game", json!("")));
    v(board.delete_key(&LEADER, &json!({ "id": new })));
    eq!(v(board.keys())["places"], json!([{ "place": "you", "key": classic }]));
    throws(place("two words", classic.clone()), "Write the owner");
    throws(board.place_key(&team.lead, &json!({ "place": "me", "key": classic })), "Only the leader");
}

#[test]
fn only_something_that_looks_like_a_key_is_accepted() {
    let good = format!("github_pat_{}", "a".repeat(40));
    eq!(v(key_value("github", &format!(" {good}\n"))), good);
    throws(key_value("mistral", &good), "GitHub key");
    throws(key_value("github", &"x".repeat(32)), "starts with");
    throws(key_value("mistral", &format!("{}\nPATH=/tmp", "x".repeat(32))), "look like a key");
    throws(key_value("other", &good), "for GitHub or");
}

#[test]
fn keys_land_in_the_vms_own_files_and_leave_them_again() {
    let home = Folder::new("vm");
    let read = |path: &str| fs::read_to_string(home.join(path)).unwrap();
    let apply = |delivery: Value| apply_keys(&serde_json::from_value(delivery).unwrap(), &home).unwrap();
    fs::create_dir(home.join(".vibe")).unwrap();
    fs::write(home.join(".vibe/.env"), "OTHER=1\nMISTRAL_API_KEY=old\n").unwrap();
    fs::create_dir(home.join(".agent-comms")).unwrap();
    fs::write(home.join(".agent-comms/server.json"), r#"{"port":47620}"#).unwrap();
    fs::write(home.join(".agent-comms/github"), "an old key").unwrap();
    apply(json!({ "member": "dev-a", "github": true, "mistral": "m", "files": { "AGENTS.md": "Hello", "projects/shop/project.md": "Cars" } }));
    eq!([read("src/AGENTS.md"), read("src/projects/shop/project.md")], ["Hello", "Cars"]);
    assert!(!home.join(".agent-comms/github").exists(), "no key is there");
    assert!(home.join(".agent-comms/github-door").exists());
    matches(&read(".agent-comms/gitconfig"), r#"127\.0\.0\.1:47620/github/"\]\n\tinsteadOf = https://github\.com/"#);
    eq!(read(".vibe/.env"), "OTHER=1\nMISTRAL_API_KEY=m\n");
    matches(&read(".agent-comms/gitconfig"), r"name = dev-a\n\temail = dev-a@agents\.invalid[\s\S]*proactiveAuth");
    apply(json!({ "member": null, "github": false, "mistral": null }));
    eq!(read(".vibe/.env"), "OTHER=1\n");
    assert!(!home.join(".agent-comms/github-door").exists());
    lacks(&read(".agent-comms/gitconfig"), "name|proactiveAuth");
}

#[test]
fn a_member_of_a_vm_is_only_itself_there() {
    let team = setup();
    let (board, a, lead) = (team.board(), &team.a, &team.lead);
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    throws(board.add_vm(&LEADER, &json!({ "name": "agent-2", "address": "192.168.1.1" })), "address");
    throws(board.add_vm(&LEADER, &json!({ "name": "agent-2", "address": "10.87.0.11" })), "already");
    throws(board.set_vm(lead, &json!({ "seat": "dev-a", "vm": "agent-1" })), "Only the leader");
    let moved = v(board.set_vm(&LEADER, &json!({ "seat": a.name, "vm": "agent-1" })));
    eq!(v(board.seat("dev-a"))["thread_id"], Value::Null);
    throws(board.set_vm(&LEADER, &json!({ "seat": "dev-b", "vm": "agent-1" })), "already used by dev-a");
    throws(board.join(&json!({ "code": moved["code"] }), None), "belongs in the VM");
    let token = &v(board.join(&json!({ "code": moved["code"], "thread": "t" }), Some("agent-1")))["token"];
    throws(board.login(s(&token), None), "belongs in the VM");
    throws(board.login(s(&token), Some("agent-2")), "belongs in the VM");
    eq!(board.login(s(&token), Some("agent-1")).unwrap().name, "dev-a");
    let code = &v(board.open_seat(&LEADER, &json!({ "name": "dev-b" })))["code"];
    throws(board.join(&json!({ "code": code }), Some("agent-1")), "does not belong");
}

#[test]
fn an_agent_in_a_vm_is_woken_there_and_only_while_the_vm_answers() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    let code = &v(board.set_vm(&LEADER, &json!({ "seat": a.name, "vm": "agent-1" })))["code"];
    v(board.join(&json!({ "code": code, "thread": "t" }), Some("agent-1")));
    v(board.post(&LEADER, &json!({ "to": "dev-a", "text": "hi" })));
    let runs = runs(json!({}));
    let options = WakerOptions { browse_minutes: 0.0, cli: "C:/cli.ts".into() };
    let round = || wake_round(&team.shared, &runs, &options).unwrap();
    team.pass(1);
    round();
    eq!(runs.sent().len(), 0);
    team.pass(10);
    round();
    eq!(runs.sent().len(), 0);
    board.note_vm("agent-1", "ready", "").unwrap();
    team.pass(2);
    round();
    eq!(runs.sent().len(), 1);
    matches(&runs.sent()[0], "Run: board inbox");
}

#[test]
fn an_agent_in_a_vm_without_a_task_gets_no_note_about_its_duty() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.set_vm(&LEADER, &json!({ "seat": a.name, "vm": "agent-1" })));
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "on" })));
    eq!(board.waiting("dev-a").unwrap(), 0);
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "off" })));
    eq!(last(&v(board.history("dm:dev-b+leader", None, 30)), 1)["from"], "board");
}

#[test]
fn the_activity_of_a_member_holds_what_it_did_and_what_was_done_to_it() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "off" })));
    v(board.post(a, &json!({ "to": "general", "text": "hi" })));
    v(board.inbox(a));
    let id = &v(board.create_task(&LEADER, &json!({ "title": "Wheels", "body": "Round", "assignee": "dev-a" })))["id"];
    let kinds = map(&v(board.events_of(&json!({ "seat": "dev-a" }), 80)), |e| e["kind"].clone());
    eq!(count(&filter(&kinds, |k| k == "message")), 1);
    assert!((!includes(&kinds, &json!("inbox")) && !includes(&kinds, &json!("seat.duty"))));
    eq!(slice(&id, 0, 2), "T-");
    eq!(v(board.events_of(&json!({ "seat": "dev-b" }), 80))[0]["kind"], "seat.duty");
}

#[test]
fn news_goes_to_its_own_channel_from_the_board_and_only_leads_write_there() {
    let team = setup();
    let (board, dev) = (team.board(), &team.a);
    let version = &find(&v(board.files()), |f| f["path"] == "everyone/AGENTS.md")["version"];
    v(board.save_file(&LEADER, &json!({ "path": "everyone/AGENTS.md", "base64": bytes("New."), "base": version })));
    let news = &v(board.history("#announcements", None, 30))[0];
    matches(s(&news["text"]), "The rules for everyone changed");
    eq!(news["from"], "board");
    throws(board.post(dev, &json!({ "to": "announcements", "text": "Hi" })), "not write there");
    v(board.post(&LEADER, &json!({ "to": "all", "text": "Hello" })));
    eq!(count(&v(board.history("#announcements", None, 30))), 2);
}

#[test]
fn a_vm_keeps_its_design_and_a_deleted_one_leaves_its_member_on_the_team() {
    let team = setup();
    let board = team.board();
    let small = json!({ "processors": 2, "memory": 4, "dynamic": false, "disk": 60, "programs": ["docker"] });
    board.set_usual_design(&LEADER, &design(&small)).unwrap();
    eq!(v(board.usual_design()), small);
    matches(&board.name_for_vm(&Value::Null, None).unwrap(), "^agent-[a-z2-9]{5}$");
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11", "design": small })));
    eq!(v(board.vms())[0]["memory"], 4);
    eq!(v(board.vms())[0]["dynamic"], false);
    eq!(v(board.vms())[0]["programs"], json!(["docker"]));
    throws(board.name_for_vm(&json!("agent-1"), None), "already");
    throws(board.name_for_vm(&json!("Bad name"), None), "small letter");
    board.rename_vm(&LEADER, &json!({ "name": "agent-1", "label": "Big one" })).unwrap();
    eq!(v(board.vms())[0]["label"], "Big one");
    throws(board.rename_vm(&LEADER, &json!({ "name": "agent-1", "label": " " })), "");
    board.note_vm("agent-1", "ready", "").unwrap();
    v(board.set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })));
    board.remove_vm(&LEADER, "agent-1").unwrap();
    eq!(count(&v(board.vms())), 0);
    eq!(v(board.seat("dev-a"))["vm"], Value::Null);
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    assert!(board.is_fresh("agent-1", s(&v(board.vms())[0]["state"])).unwrap());
}

#[test]
fn the_leader_decides_who_reads_and_writes_in_a_channel() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.add_channel(&LEADER, &json!({ "name": "plans" })));
    v(board.edit_channel(&LEADER, &json!({ "name": "plans", "writers": ["coordinators"], "readers": ["dev-a"] })));
    let got = v(board.post(&LEADER, &json!({ "to": "plans", "text": "Secret @dev-a @dev-b" })));
    let id = &got["id"];
    let told = &got["told"];
    eq!(sorted(&told), json!(["dev-a", "lead"]));
    eq!(count(&v(board.read(a, &json!({ "id": "plans" })))["messages"]), 1);
    throws(board.post(a, &json!({ "to": "plans", "text": "Hi" })), "not write there");
    throws(board.post(a, &json!({ "to": id, "text": "Hi" })), "not write there");
    v(board.post(lead, &json!({ "to": "plans", "text": "Secret too" })));
    throws(board.read(b, &json!({ "id": "plans" })), "may not read");
    throws(board.read(b, &json!({ "id": "#plans" })), "may not read");
    throws(board.read(b, &json!({ "id": id })), "may not read");
    throws(board.post(b, &json!({ "to": id, "text": "x" })), "may not read");
    eq!(count(&v(board.search(b, &json!({ "text": "Secret" })))["messages"]), 0);
    eq!(count(&v(board.search(a, &json!({ "text": "Secret" })))["messages"]), 2);
    throws(board.edit_channel(lead, &json!({ "name": "plans", "readers": ["everyone"] })), "");
    throws(board.edit_channel(&LEADER, &json!({ "name": "plans", "readers": ["nobody"] })), "");
    v(board.add_channel(lead, &json!({ "name": "plans", "topic": "Later" })));
    eq!(find(&v(board.channels()), |c| c["name"] == "plans")["readers"], json!(["dev-a"]));
}

#[test]
fn a_task_gets_its_repository_background_and_files_from_its_project() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let game = v(board.save_project(&LEADER, &json!({ "name": "Racing game", "about": "Cars.", "target": "https://github.com/me/game" })));
    throws(board.save_project(lead, &json!({ "name": "Mine" })), "leader");
    throws(board.save_project(&LEADER, &json!({ "name": "racing GAME" })), "already");
    v(board.save_file(&LEADER, &json!({ "path": format!("{}/map.md", js::string(&game["files"])), "base64": bytes("x") })));
    let goal = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    let task = v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "b", "goal": goal["id"], "assignee": "dev-a" })));
    eq!(task["target"]["repo"], "https://github.com/me/game");
    eq!(task["project"]["name"], "Racing game");
    eq!(v(board.create_task(lead, &json!({ "summary": "s", "title": "Own", "body": "b", "project": "racing game", "target": "https://github.com/me/other" })))["target"]["repo"], "https://github.com/me/other");
    v(board.update(a, &json!({ "id": task["id"], "action": "claim" })));
    eq!(v(board.briefing("dev-a"))["current_task"]["project"]["about"], "Cars.");
    assert!(some(&v(board.pull(a, &json!({})))["files"], |f| f["path"] == "projects/racing-game/map.md"));
    v(board.save_project(lead, &json!({ "id": "P-1", "target": "https://github.com/me/new" })));
    eq!(v(board.show_task(2, false))["target"]["repo"], "https://github.com/me/new");
    throws(board.save_project(&LEADER, &json!({ "id": "P-1", "closed": true })), "open goals");
}

#[test]
fn a_pull_brings_the_newer_version_of_what_an_agent_already_holds_also_without_a_task() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let save = |text: &Value, base: &Value| board.save_file(lead, &json!({ "path": "projects/game/plan.md", "base": base, "base64": bytes(s(&text)) }));
    v(save(&json!("one"), &Value::Null));
    let got = |have: &Value, what: &Value| map(&filter(&v(board.pull(a, &json!({ "have": have, "what": what })))["files"], |f| f["path"] == "projects/game/plan.md"), |f| f["version"].clone());
    eq!(got(&json!({}), &Value::Null), json!([]));
    eq!(got(&json!({ "projects/game/plan.md": 1 }), &Value::Null), json!([]));
    v(save(&json!("two"), &json!(1)));
    eq!(got(&json!({ "projects/game/plan.md": 1 }), &Value::Null), json!([2]));
    eq!(got(&json!({}), &Value::Null), json!([]));
}

#[test]
fn one_agent_tries_a_setup_first_and_the_others_follow_when_it_works() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    throws(board.save_setup(lead, &json!({ "name": "X", "text": "y" })), "leader");
    let id = &v(board.save_setup(&LEADER, &json!({ "name": "Graph", "text": "Install graph. Ask me how to use it.", "rule": "Ask graph first." })))["id"];
    let states = || sorted(&map(&v(board.setups())[0]["vms"], |v| v["state"].clone()));
    let people = json!({ "lead": lead, "dev-a": a, "dev-b": b });
    let who = || people[s(&find(&v(board.setups())[0]["vms"], |v| v["state"] == "asked")["seat"])].clone();
    throws(board.report_setup(a, &json!({ "id": id, "done": "ok" })), "did not ask");
    board.ask_to_set_up().unwrap();
    board.ask_to_set_up().unwrap();
    eq!(states(), json!(["asked", "waits", "waits"]));
    let first = who();
    assert!(some(&texts(&v(board.inbox(&actor(&first)))["messages"]), |t| includes(&t, &json!("Install graph"))));
    v(board.report_setup(&actor(&first), &json!({ "id": id, "failed": "First or as needed? I would choose first." })));
    board.ask_to_set_up().unwrap();
    eq!(states(), json!(["failed", "waits", "waits"]));
    // Other words make a new version, and that is tried again. Another rule does not.
    eq!(v(board.save_setup(&LEADER, &json!({ "id": id, "name": "Graph", "text": "Install graph. Use it first.", "rule": "Ask graph first." })))["again"], true);
    board.ask_to_set_up().unwrap();
    eq!(states(), json!(["asked", "waits", "waits"]));
    let again = who();
    assert!(some(&texts(&v(board.inbox(&actor(&again)))["messages"]), |t| includes(&t, &json!("Use it first."))));
    lacks(s(&v(board.guide(s(&again["name"])))["AGENTS.md"]), "Ask graph first");
    v(board.report_setup(&actor(&again), &json!({ "id": id, "done": "It answers" })));
    matches(s(&v(board.guide(s(&again["name"])))["AGENTS.md"]), "Ask graph first");
    for who in [lead, a, b] {
        v(board.inbox(who));
    }
    board.ask_to_set_up().unwrap();
    eq!(states(), json!(["asked", "asked", "done"]));
    // The others hear how the first one did it, so that all VMs are the same.
    for other in [lead, a, b].into_iter().filter(|p| again["name"] != p.name.as_str()) {
        assert!(some(&texts(&v(board.inbox(other))["messages"]), |m| includes(&m, &json!("It answers")) && includes(&m, &json!("the same version"))));
    }
    team.pass(60);
    board.ask_to_set_up().unwrap();
    eq!(states(), json!(["done", "failed", "failed"]));
    board.retry_setup(&LEADER, &json!({ "id": id })).unwrap();
    eq!(states(), json!(["done", "waits", "waits"]));
    board.delete_setup(&LEADER, &json!({ "id": id })).unwrap();
    eq!(v(board.setups()), json!([]));
}

#[test]
fn every_vm_tries_an_mcp_server_before_its_agent_gets_it() {
    let team = housed();
    let (board, lead) = (team.board(), &team.lead);
    let add = json!({ "name": "graph", "run": "graph mcp", "rule": "Ask graph first." });
    throws(board.save_mcp(lead, &add), "leader");
    throws(board.save_mcp(&LEADER, &merge(&[&add, &json!({ "name": "My graph" })])), "small letters");
    let id = &v(board.save_mcp(&LEADER, &add))["id"];
    throws(board.save_mcp(&LEADER, &add), "already");
    let states = || map(&v(board.mcp())[0]["vms"], |v| v["state"].clone());
    let guide = || v(board.guide("lead"))["AGENTS.md"].clone();
    let end = |tried: &Value, vm: &str, result: Option<(bool, &str)>| board.end_mcp(int(&tried["id"]), int(&tried["version"]), vm, result);
    let first = v(board.start_mcp("agent-1"));
    eq!(v(board.start_mcp("agent-1")), Value::Null);
    eq!(json!([states(), count(&v(board.mcp_for("agent-1")))]), json!([["busy", "waits", "waits"], 0]));
    end(&first, "agent-1", None).unwrap();
    end(&v(board.start_mcp("agent-1")), "agent-1", Some((true, "8 tools"))).unwrap();
    end(&v(board.start_mcp("agent-2")), "agent-2", Some((false, "no such program"))).unwrap();
    eq!(json!([states(), count(&v(board.mcp_for("agent-1"))), count(&v(board.mcp_for("agent-2")))]), json!([["ready", "failed", "waits"], 1, 0]));
    matches(s(&guide()), "Ask graph first");
    board.retry_mcp(&LEADER, &json!({ "id": id })).unwrap();
    eq!(states(), json!(["ready", "waits", "waits"]));
    // An agent on another program may need something else.
    let seat = &v(board.mcp())[0]["vms"][0]["seat"];
    v(board.set_program(&LEADER, &json!({ "seat": seat, "program": "codex" })));
    eq!(states(), json!(["waits", "waits", "waits"]));
    end(&v(board.start_mcp("agent-1")), "agent-1", Some((true, "8 tools"))).unwrap();
    // Another rule tries nothing again. Another command does.
    v(board.save_mcp(&LEADER, &merge(&[&add, &json!({ "id": id, "rule": "Ask it." })])));
    eq!(states(), json!(["ready", "waits", "waits"]));
    v(board.save_mcp(&LEADER, &merge(&[&add, &json!({ "id": id, "run": "graph serve" })])));
    eq!(json!([states(), count(&v(board.mcp_for("agent-1")))]), json!([["waits", "waits", "waits"], 0]));
    // What was tried before the change says nothing about it now.
    end(&first, "agent-1", Some((true, "old"))).unwrap();
    eq!(states(), json!(["waits", "waits", "waits"]));
    board.delete_mcp(&LEADER, &json!({ "id": id })).unwrap();
    eq!(json!([v(board.mcp()), is(s(&guide()), "Ask it")]), json!([[], false]));
}

#[test]
fn nobody_waits_for_an_answer_that_is_already_in_the_inbox() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Dates", "body": "b", "assignee": "dev-a" })));
    v(board.inbox(a));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.post(lead, &json!({ "to": "T-1", "text": "Show 90 days." })));
    throws(board.add_need(a, &json!({ "id": "T-1", "title": "how many days" })), "Run inbox first");
    v(board.inbox(a));
    eq!(v(board.add_need(a, &json!({ "id": "T-1", "title": "something else" })))["met"], false);
}

#[test]
fn after_the_review_of_the_last_task_the_coordinator_is_told_to_hand_the_goal_in_not_to_try_it_again() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("rev", "pr");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "App", "body": "b" })));
    for title in list(&json!(["One", "Two"])) {
        v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "b", "goal": "T-1", "assignee": "dev-a" })));
    }
    let finish = |id: &Value| {
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ready", "odd": "nothing", "decided": ["nothing"] })));
        v(board.update(pr, &json!({ "id": id, "action": "done", "note": "used it" })));
        last(&v(board.read(&LEADER, &json!({ "id": id })))["messages"], 1)["text"].clone()
    };
    lacks(s(&finish(&json!("T-2"))), "last task");
    matches(s(&finish(&json!("T-3"))), "(?s)last task of T-1.*submit T-1 now");
}

#[test]
fn the_agent_the_coordinator_and_the_leader_can_block_a_task_and_say_why() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let b = &team.enter("dev-z", "dev");
    let first = &v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "b", "assignee": "dev-a" })))["id"];
    let run = |actor: &Actor, action: &Value, note: &Value| board.update(actor, &merge(&[&json!({ "id": first, "action": action, "note": note }), &(if action == "block" { json!({ "as": "problem" }) } else { json!({}) })]));
    throws(run(lead, &json!("block"), &Value::Null), "why");
    throws(run(b, &json!("block"), &json!("No")), "coordinator");
    v(run(lead, &json!("block"), &json!("No wheels yet")));
    eq!(v(board.show_task(1, false))["blocked"], json!({ "by": "lead", "as": "problem", "why": "No wheels yet" }));
    matches(&v(board.notifications()).to_string(), "No wheels yet");
    eq!(v(board.ready("dev-a")), Value::Null);
    throws(run(a, &json!("claim"), &Value::Null), "lead blocked it: No wheels yet");
    throws(run(a, &json!("unblock"), &Value::Null), "coordinator");
    v(run(&LEADER, &json!("unblock"), &Value::Null));
    v(run(a, &json!("claim"), &Value::Null));
    v(run(a, &json!("block"), &json!("No key")));
    eq!(json!([v(board.show_task(1, false))["status"], v(board.show_task(1, false))["blocked"]["by"]]), json!(["blocked", "dev-a"]));
    v(board.save(a, &json!({ "id": first, "done": "x", "next": "y" })));
    eq!(json!([v(board.show_task(1, false))["status"], v(board.show_task(1, false))["blocked"]]), json!(["claimed", null]));
    v(run(lead, &json!("block"), &json!("Wait")));
    v(board.save(a, &json!({ "id": first, "done": "x", "next": "y" })));
    eq!(json!([v(board.show_task(1, false))["status"], v(board.show_task(1, false))["blocked"]["by"]]), json!(["blocked", "lead"]));
    throws(run(a, &json!("submit"), &json!("ok")), "lead blocked");
    v(run(lead, &json!("unblock"), &Value::Null));
    v(run(a, &json!("submit"), &json!("ok")));
    eq!(v(board.show_task(1, false))["status"], "submitted");
}

#[test]
fn a_renamed_agent_keeps_its_login_work_conversations_and_files() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let task = v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "b", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": task["id"], "action": "claim" })));
    v(board.post(&LEADER, &json!({ "to": "@dev-a", "text": "Hi" })));
    v(board.save_file(a, &json!({ "path": "agents/dev-a/memory.md", "base64": bytes("I know") })));
    board.add_output("dev-a", &Piece { kind: "agent", key: Some("a"), text: "one", ..Piece::default() }).unwrap();
    v(board.add_channel(lead, &json!({ "name": "plans", "topic": "x" })));
    v(board.edit_channel(&LEADER, &json!({ "name": "plans", "readers": ["dev-a"] })));
    throws(board.rename_seat(lead, &json!({ "name": "dev-a", "to": "ann" })), "Only the leader");
    throws(board.rename_seat(&LEADER, &json!({ "name": "dev-a", "to": "lead" })), "already");
    for to in list(&json!(["leader", "Two words", "general", ""])) {
        throws(board.rename_seat(&LEADER, &json!({ "name": "dev-a", "to": to })), "");
    }
    throws(board.set_picture(lead, &json!({ "name": "dev-a", "picture": "" })), "Only the leader");
    throws(board.set_picture(&LEADER, &json!({ "name": "nobody", "picture": "" })), "");
    v(board.set_picture(&LEADER, &json!({ "name": "leader", "picture": "face:x" })));
    v(board.rename_seat(&LEADER, &json!({ "name": "dev-a", "to": "Ann" })));
    eq!(v(board.pictures()), json!({ "leader": "face:x", "ann": "face:dev-a" }));
    throws(board.seat("dev-a"), "");
    let ann = json!({ "name": "ann", "role": "dev" });
    let me = v(board.briefing("ann"));
    eq!(me["current_task"]["id"], task["id"]);
    matches(&me["your_memory"].to_string(), "I know");
    assert!(includes(&texts(&v(board.history("dm:ann+leader", None, 30))), &json!("Hi")));
    matches(&join(&texts(&v(board.inbox(&actor(&ann)))["messages"]), ","), "Your name is now ann");
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), ","), "dev-a is now called ann");
    eq!(count(&v(board.output(&json!({ "seat": "ann" })))), 1);
    eq!(find(&v(board.channels()), |c| c["name"] == "plans")["readers"], json!(["ann"]));
    v(board.save_file(&actor(&ann), &json!({ "path": "~/new.md", "base64": "" })));
    v(board.open_seat(&LEADER, &json!({ "name": "dev-a" })));
    throws(board.rename_seat(&LEADER, &json!({ "name": "dev-a", "to": "ann" })), "already");
}

#[test]
fn every_text_of_a_project_is_kept_and_can_be_brought_back() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.save_project(&LEADER, &json!({ "name": "Empty" })));
    v(board.save_project(&LEADER, &json!({ "name": "Game", "about": "Cars." })));
    v(board.save_project(lead, &json!({ "id": "P-2", "about": "Boats." })));
    v(board.save_project(lead, &json!({ "id": "P-2", "about": "Boats.", "target": "https://github.com/me/game" })));
    let versions = || map(&v(board.project_versions()), |v| json!([v["project"], v["version"], v["by"]]));
    eq!(versions(), json!([["P-2", 2, "lead"], ["P-2", 1, "leader"]]));
    v(board.save_project(&LEADER, &json!({ "id": "P-2", "about": v(board.project_text(&json!({ "id": "P-2", "version": 1 })))["text"] })));
    eq!(find(&v(board.projects()), |p| p["id"] == "P-2")["about"], "Cars.");
    eq!(count(&versions()), 3);
    throws(board.project_text(&json!({ "id": "P-2", "version": 9 })), "no version 9");
}

#[test]
fn agents_share_files_in_the_folder_of_the_project_they_work_on_and_only_there() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let base64 = bytes("x");
    v(board.save_project(&LEADER, &json!({ "name": "Game" })));
    v(board.save_project(&LEADER, &json!({ "name": "Game two" })));
    let goal = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "Game" })));
    let task = v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "b", "goal": goal["id"], "assignee": "dev-a" })));
    let path = "projects/game/notes.md";
    throws(board.save_file(a, &json!({ "path": path, "base64": base64 })), "You can write");
    v(board.update(a, &json!({ "id": task["id"], "action": "claim" })));
    v(board.save_file(a, &json!({ "path": path, "base64": base64 })));
    throws(board.save_file(a, &json!({ "path": "projects/game-two/notes.md", "base64": base64 })), "You can write");
    throws(board.delete_file(a, &json!({ "path": path })), "Only the coordinator");
    throws(board.move_file(a, &json!({ "path": path, "to": "agents/dev-a/notes.md" })), "Only the coordinator");
    v(board.delete_file(lead, &json!({ "path": path })));
}

#[test]
fn the_text_that_a_project_had_before_versions_becomes_its_first_version() {
    let folder = Folder::new("db");
    let file = folder.join("board.sqlite").to_string_lossy().into_owned();
    let old = Connection::open(&file).unwrap();
    for upgrade in &UPGRADES[..9] {
        old.execute_batch(upgrade).unwrap();
    }
    old.execute_batch("PRAGMA user_version = 9; INSERT INTO projects (name, folder, about) VALUES ('Game', 'game', 'Cars.'), ('Empty', 'empty', '')").unwrap();
    old.close().unwrap();
    let board = Board::new(open_database(&file).unwrap());
    eq!(count(&v(board.project_versions())), 1);
    eq!(v(board.project_text(&json!({ "id": "P-1", "version": 1 })))["text"], "Cars.");
}

#[test]
fn a_free_developer_first_gets_what_other_tasks_wait_for() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let make = |title: &str, more: Value| v(board.create_task(lead, &merge(&[&json!({ "summary": "s", "title": title, "body": "b" }), &more])))["id"].clone();
    let busy = make("Busy", json!({ "assignee": "dev-a" }));
    v(board.update(a, &json!({ "id": busy, "action": "claim" })));
    let small = make("Small", json!({}));
    let key = make("Key", json!({}));
    make("Later", json!({ "depends_on": [key] }));
    team.pass(6);
    board.offer_tasks().unwrap();
    eq!([small, key].map(|id| v(board.show_task(number(&id), false))["assignee"].clone()), json!([null, "dev-b"]));
}

#[test]
fn two_tasks_in_the_same_file_are_not_given_out_at_once() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let make = |title: &str, more: Value| number(&v(board.create_task(lead, &merge(&[&json!({ "summary": "s", "title": title, "body": "b", "paths": ["car.js"] }), &more])))["id"]);
    let first = make("Doors", json!({}));
    let second = make("Wheels", json!({}));
    let apart = make("Police", json!({ "paths": ["police.js"] }));
    team.pass(6);
    board.offer_tasks().unwrap();
    let whose = |id: i64| v(board.show_task(id, false))["assignee"].clone();
    eq!([first, second, apart].map(whose), json!(["dev-a", null, "dev-b"]));
    // Given by hand, the later one waits until the first is through.
    v(board.update(&team.b, &json!({ "id": format!("T-{apart}"), "action": "claim" })));
    v(board.update(lead, &json!({ "id": format!("T-{second}"), "action": "assign", "to": "dev-b" })));
    v(board.save(&team.b, &json!({ "id": format!("T-{apart}"), "done": "x", "next": "y" })));
    v(board.update(&team.b, &json!({ "id": format!("T-{apart}"), "action": "submit", "note": "ok", "branch": "p" })));
    eq!(board.ready("dev-a").unwrap().unwrap().id, first);
    assert!(board.ready("dev-b").unwrap().is_none());
    v(board.update(a, &json!({ "id": format!("T-{first}"), "action": "claim" })));
    v(board.update(lead, &json!({ "id": format!("T-{first}"), "action": "cancel" })));
    eq!(board.ready("dev-b").unwrap().unwrap().id, second);
}

#[test]
fn a_free_developer_gets_a_task_of_any_project_but_only_after_the_coordinator_had_time() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "One", "target": "https://github.com/me/one" })));
    v(board.save_project(&LEADER, &json!({ "name": "Two", "target": "https://github.com/me/two" })));
    let first = v(board.create_task(lead, &json!({ "summary": "s", "title": "First", "body": "b", "project": "One", "paths": ["src"], "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": first["id"], "action": "claim" })));
    let second = v(board.create_task(lead, &json!({ "summary": "s", "title": "Second", "body": "b", "project": "Two", "paths": ["src"] })));
    let third = v(board.create_task(lead, &json!({ "summary": "s", "title": "Third", "body": "b", "project": "Two", "depends_on": [second["id"]] })));
    board.offer_tasks().unwrap();
    eq!(v(board.show_task(2, false))["assignee"], Value::Null);
    team.pass(6);
    board.offer_tasks().unwrap();
    // The same folder in another repository is no reason to wait, and who is busy gets nothing.
    eq!(v(board.show_task(2, false))["assignee"], "dev-b");
    eq!(v(board.show_task(3, false))["assignee"], Value::Null, "{}", third["id"]);
}

#[test]
fn a_reviewer_with_nothing_to_do_takes_a_task_that_waits_and_what_it_approved_gets_merged() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    for (n, name) in ["rev-a", "rev-b", "rev-c"].into_iter().enumerate() {
        let vm = format!("agent-{}", n + 20);
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "pr", "reports_to": "lead" })));
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", n + 20) })));
        v(board.join(&json!({ "code": v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })))["code"], "thread": "vibe" }), Some(&vm)));
        board.note_vm(&vm, "ready", "").unwrap();
    }
    v(board.save_project(&LEADER, &json!({ "name": "One", "target": "https://github.com/me/one" })));
    let add = |title: &Value, assignee: &Value| v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "project": "One", "assignee": assignee, "allow_overlap": true })))["id"].clone();
    let first = add(&json!("One"), &json!("dev-a"));
    for one in list(&json!([[a, first], [b, add(&json!("Two"), &json!("dev-b"))]])) {
        let who = &one[0];
        let id = &one[1];
        v(board.update(&actor(&who), &json!({ "id": id, "action": "claim" })));
    }
    v(board.save(a, &json!({ "id": first, "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": first, "action": "submit", "note": "ran it", "branch": "b-1", "pushed": true, "tests": "none: x", "odd": "nothing", "decided": ["nothing"] })));
    let reviewer = &v(board.show_task(1, false))["reviewer"];
    let rev = json!({ "name": reviewer, "role": "pr" });
    v(board.update(&actor(&rev), &json!({ "id": first, "action": "approve", "link": "https://github.com/me/one/pull/1", "note": "used it" })));
    v(board.inbox(&actor(&rev)));
    add(&json!("Three"), &json!("dev-a"));
    let waits = add(&json!("Four"), &Value::Null);
    let roles = || map(&filter(&v(board.seats()), |s| s["role"] == "pr"), |s| s["name"].clone());
    team.pass(2);
    matches(s(&v(board.idle("dev-a"))["why"]), "T-1 is approved, and it still has to merge it");
    v(board.inbox(a));
    board.remind_merges().unwrap();
    matches(&join(&texts(&v(board.inbox(a))["messages"]), ","), "T-1 is approved and not merged yet");
    board.remind_merges().unwrap();
    eq!(count(&v(board.inbox(a))["messages"]), 0, "it says so once");
    board.offer_tasks().unwrap();
    let taken = &v(board.show_task(4, false))["assignee"];
    assert!(s(&taken).starts_with("rev-"), "{}", waits);
    eq!(v(board.seat(s(&taken)))["role"], "dev");
    v(board.update(a, &json!({ "id": first, "action": "done" })));
    add(&json!("Five"), &Value::Null);
    team.pass(1);
    board.offer_tasks().unwrap();
    ne!(v(board.show_task(5, false))["assignee"], Value::Null, "with nothing to review, one is enough");
    eq!(count(&roles()), 1);
    add(&json!("Six"), &Value::Null);
    team.pass(2);
    board.offer_tasks().unwrap();
    eq!(count(&roles()), 1, "the last one stays");
}

#[test]
fn nobody_holds_a_task_that_waits_and_nobody_waits_for_what_is_there() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let add = |title: &str, more: Value| v(board.create_task(lead, &merge(&[&json!({ "summary": "s", "title": title, "body": "x" }), &more])))["id"].clone();
    let task = |n: i64| v(board.show_task(n, false));
    let quiet = || {
        for who in [a, b, lead] {
            v(board.inbox(who));
            v(board.inbox(who));
        }
    };
    add("One", json!({ "assignee": "dev-b" }));
    add("Two", json!({ "assignee": "dev-a" }));
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    quiet();
    v(board.add_need(a, &json!({ "id": "T-2", "title": "T-1 is merged" })));
    eq!(task(2)["depends_on"], json!(["T-1"]), "it goes into the order");
    eq!(count(&task(2)["needs"]), 0);
    throws(board.add_need(lead, &json!({ "id": "T-1", "title": "T-2" })), "T-1 cannot wait for T-2");
    quiet();
    board.untangle().unwrap();
    eq!(task(2)["status"], "claimed", "it may still save");
    v(board.save(a, &json!({ "id": "T-2", "done": "half", "next": "the rest" })));
    team.pass(2);
    quiet();
    board.untangle().unwrap();
    eq!(task(2)["status"], "open");
    eq!(task(2)["assignee"], "dev-a", "it began, so it stays there");
    eq!(v(board.current("dev-a")), Value::Null, "and it is free for other work");
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "done" })));
    eq!(v(board.ready("dev-a"))["title"], "Two");

    // Words that name tasks: the coordinator hears once that those are over.
    add("Three", json!({}));
    v(board.add_need(lead, &json!({ "id": "T-2", "title": "The wheels from T-3" })));
    quiet();
    board.untangle().unwrap();
    eq!(count(&v(board.inbox(lead))["messages"]), 0);
    v(board.update(&LEADER, &json!({ "id": "T-3", "action": "cancel", "note": "x" })));
    throws(board.add_need(lead, &json!({ "id": "T-2", "title": "T-3" })), "T-3 is cancelled, so T-2 does not wait");
    quiet();
    board.untangle().unwrap();
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), ","), r"T-2 still waits for this \(N-1\): The wheels from T-3\. But T-3 is over[^\n]*met N-1");
    quiet();
    board.untangle().unwrap();
    eq!(count(&v(board.inbox(lead))["messages"]), 0, "once");
}

#[test]
fn work_that_came_back_goes_before_new_work_in_the_same_files() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    for (title, who) in [("One", "dev-a"), ("Two", "dev-b")] {
        v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "assignee": who, "paths": ["js/police.js"] })));
    }
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    throws(board.update(b, &json!({ "id": "T-2", "action": "claim" })), "already changing js/police.js");
    v(board.save(a, &json!({ "id": "T-1", "done": "all", "next": "hand in" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ran it", "branch": "b-1" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Other", "body": "x", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-3", "action": "claim" })));
    v(board.open_seat(&LEADER, &json!({ "name": "rev", "role": "reviewer" })));
    v(board.update(&Actor::new("rev", "pr"), &json!({ "id": "T-1", "action": "reject", "note": "The lights are wrong." })));
    eq!(v(board.show_task(1, false))["status"], "open");
    v(board.update(b, &json!({ "id": "T-2", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-3", "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": "T-3", "action": "release", "note": "later" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    eq!(v(board.show_task(1, false))["owner"], "dev-a");
}

#[test]
fn a_reviewer_with_nothing_to_do_takes_a_hard_task_while_the_developers_are_busy() {
    let team = housed();
    let (board, lead) = (team.board(), &team.lead);
    for (n, name) in ["rev-a", "rev-b"].into_iter().enumerate() {
        let vm = format!("agent-{}", n + 20);
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "pr", "reports_to": "lead" })));
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", n + 20) })));
        v(board.join(&json!({ "code": v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })))["code"], "thread": "vibe" }), Some(&vm)));
        board.note_vm(&vm, "ready", "").unwrap();
    }
    let add = |title: &str, more: Value| v(board.create_task(lead, &merge(&[&json!({ "summary": "s", "title": title, "body": "x" }), &more])))["id"].clone();
    for (who, title) in [(&team.a, "One"), (&team.b, "Two")] {
        let id = add(title, json!({ "assignee": who.name }));
        v(board.update(who, &json!({ "id": id, "action": "claim" })));
    }
    let hard = add("Three", json!({ "work": "hard", "work_why": "Shapes" }));
    team.pass(1);
    for name in ["rev-a", "rev-b"] {
        v(board.inbox(&Actor::new(name, "pr")));
    }
    board.offer_tasks().unwrap();
    let taken = &find(&v(board.tasks(false)), |t| t["id"] == hard)["assignee"];
    assert!(s(taken).starts_with("rev-"), "{taken}");
    eq!(v(board.seat(s(taken)))["role"], "dev");
}

#[test]
fn the_leader_sees_the_text_of_a_role_as_the_member_gets_it() {
    let team = setup();
    let board = team.board();
    matches(&board.role_text("dev-a").unwrap(), r"You are dev-a, a developer\. You report to lead\.");
    eq!(v(board.briefing("dev-a"))["role_instructions"], board.role_text("dev-a").unwrap());
}

#[test]
fn a_deleted_agent_leaves_its_work_and_its_words_behind() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let boss = &team.enter("boss-b", "coordinator");
    v(board.place_seat(&LEADER, &json!({ "name": "boss-b", "reports_to": "lead" })));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-b", "reports_to": "boss-b" })));
    v(board.add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    v(board.set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })));
    v(board.edit_channel(&LEADER, &json!({ "name": "help", "writers": ["dev-a", "dev-b"] })));
    let words = &v(board.post(a, &json!({ "to": "lead", "text": "hello" })))["id"];
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Handed in", "body": "x", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-1", "done": "all", "next": "none" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "tested" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Half", "body": "x", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    throws(board.remove_seat(lead, &json!({ "name": "dev-a" })), "Only the leader");
    v(board.remove_seat(&LEADER, &json!({ "name": "dev-a" })));
    assert!(!some(&v(board.seats()), |s| s["name"] == "dev-a"));
    eq!(v(board.member_in("agent-1")), Value::Null);
    eq!(find(&v(board.channels()), |c| c["name"] == "help")["writers"], json!(["dev-b"]));
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), ","), "T-2 is free again");
    v(board.post(lead, &json!({ "to": words, "text": "bye" })));
    v(board.update(b, &json!({ "id": "T-2", "action": "claim" })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "reject", "note": "wrong" })));
    eq!(v(board.read(lead, &json!({ "id": "T-1" })))["task"]["status"], "open");
    v(board.remove_seat(&LEADER, &json!({ "name": boss.name })));
    eq!(v(board.seat("dev-b"))["reports_to"], "lead");
    v(board.remove_seat(&LEADER, &json!({ "name": "lead" })));
    eq!(v(board.seat("dev-b"))["reports_to"], Value::Null);
    eq!(team.enter("dev-a", "dev").name, "dev-a", "the name is free again");
}

#[test]
fn members_hear_once_about_a_new_text_of_their_built_in_role() {
    let team = setup();
    let board = team.board();
    let count = || board.unread("dev-a");
    let before = v(count());
    let wakes = board.waiting("dev-a").unwrap();
    board.tell_new_roles().unwrap();
    eq!(v(count()), (int(&before) + 1));
    eq!(board.waiting("dev-a").unwrap(), wakes, "it hears that when it works again");
    board.tell_new_roles().unwrap();
    eq!(v(count()), (int(&before) + 1));
}

#[test]
fn a_sleeping_agent_does_not_count_as_one_that_hangs() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.inbox(&actor(&json!({ "name": "dev-a", "role": "dev" }))));
    team.pass(10);
    matches(s(&v(board.check(lead, &json!({ "seat": "dev-a" }), None))["advice"]), "nothing to do");
    let before = board.waiting("lead").unwrap();
    team.pass(6);
    board.remind_checks().unwrap();
    eq!(board.waiting("lead").unwrap(), before);
}

#[test]
fn a_member_gets_its_memory_back_also_a_new_agent_in_its_place() {
    let team = setup();
    let (board, a, b) = (team.board(), &team.a, &team.b);
    let save = |words: &Value, base: &Value| board.save_file(a, &json!({ "path": "agents/dev-a/memory.md", "base64": bytes(s(&words)), "base": base }));
    matches(s(&v(board.briefing("dev-a"))["your_memory"]), "Nothing yet");
    v(save(&json!("Tests need Docker."), &Value::Null));
    let code = &v(board.open_seat(&LEADER, &json!({ "name": "dev-a" })))["code"];
    eq!(v(board.join(&json!({ "code": code, "thread": "new" }), None))["your_memory"], "Tests need Docker.");
    assert!(some(&v(board.pull(a, &json!({})))["files"], |f| f["path"] == "agents/dev-a/memory.md"));
    assert!(!some(&v(board.pull(b, &json!({})))["files"], |f| f["path"] == "agents/dev-a/memory.md"));
    throws(board.save_file(b, &json!({ "path": "agents/dev-a/memory.md", "base64": "eA==", "base": 1 })), "You can write in");
    // What it would not get back is not saved, so that it notices.
    throws(save(&json!("x".repeat(12_001)), &json!(1)), "Not saved. This is 12001 characters");
    v(save(&json!("é".repeat(12_000)), &json!(1)));
    eq!(count(&v(board.briefing("dev-a"))["your_memory"]), 12_000);
    v(board.save_file(a, &json!({ "path": "agents/dev-a/recipes.md", "base64": bytes(&"x".repeat(20_000)) })));
    matches(s(&v(board.guide("dev-a"))["AGENTS.md"]), "## Waiting");
    v(board.set_program(&LEADER, &json!({ "seat": "dev-a", "program": "claude" })));
    lacks(s(&v(board.guide("dev-a"))["AGENTS.md"]), "## Waiting");
}

#[test]
fn an_agent_hears_once_a_week_of_notes_that_may_be_over() {
    let team = housed();
    let board = team.board();
    let dev = Actor::new("dev-a", "dev");
    team.pass(60 * 24 * 60);
    let save = |words: &str, base: Value| v(board.save_file(&dev, &json!({ "path": "agents/dev-a/memory.md", "base64": bytes(words), "base": base })));
    let heard = || join(&texts(&v(board.inbox(&dev))["messages"]), ",");
    save("- The tests need Docker.\n", Value::Null);
    heard();
    board.ask_to_tidy().unwrap();
    eq!(heard(), "");
    save("- The tests need Docker.\n- look: --3d refused lately (é: no GPU machine), so use the plain one.\n", json!(1));
    board.ask_to_tidy().unwrap();
    eq!(board.waiting("dev-a").unwrap(), 0, "it is not worth a run");
    let words = heard();
    matches(&words, r"may be over[\s\S]*--3d refused lately \(é");
    lacks(&words, "Docker");
    v(board.inbox(&dev));
    board.ask_to_tidy().unwrap();
    eq!(heard(), "");
    matches(s(&v(board.guide("dev-a"))["AGENTS.md"]), "Keep out what passes");
}

#[test]
fn notes_go_into_a_history_by_month_and_old_ones_are_to_be_summed_up_once_a_week() {
    let team = housed();
    let board = team.board();
    let dev = json!({ "name": "dev-a", "role": "dev" });
    let path = &v(board.note(&actor(&dev), &json!({ "text": "Port 80\nis taken" })))["path"];
    v(board.note(&actor(&dev), &json!({ "text": "x".repeat(900) })));
    v(board.note(&actor(&dev), &json!({ "text": "y".repeat(900) })));
    matches(s(&path), r"^agents/dev-a/history/\d{4}-\d\d\.md$");
    let read = || unbytes(s(&v(board.read_file(&json!({ "path": path })))["base64"]));
    matches(&read(), r"^# \d{4}-\d\d\n\n- \d{4}-\d\d-\d\d: Port 80 is taken\n- ");
    eq!(v(board.briefing("dev-a"))["your_history"], json!([path]));
    let clear = || {
        v(board.inbox(&actor(&dev)));
        v(board.inbox(&actor(&dev)));
    };
    clear();
    board.ask_to_tidy().unwrap();
    eq!(board.unread("dev-a").unwrap(), 0, "this month is still open");
    team.pass(65 * 24 * 60);
    board.ask_to_tidy().unwrap();
    board.ask_to_tidy().unwrap();
    eq!(board.waiting("dev-a").unwrap(), 0, "tidying alone is not worth a run");
    matches(&join(&texts(&v(board.inbox(&actor(&dev)))["messages"]), ","), "Sum up these old months");
    clear();
    team.pass(8 * 24 * 60);
    board.ask_to_tidy().unwrap();
    eq!(board.unread("dev-a").unwrap(), 1, "asked again, because it did nothing");
    clear();
    v(board.save_file(&actor(&dev), &json!({ "path": path, "base": 3, "base64": bytes(&format!("# Summary of it\n{}", "z".repeat(2000))) })));
    team.pass(8 * 24 * 60);
    board.ask_to_tidy().unwrap();
    eq!(board.waiting("dev-a").unwrap(), 0);
    eq!(v(board.read_file(&json!({ "path": path, "version": 3 })))["version"], 3, "the full month can still be read");
}

#[test]
fn a_task_that_nobody_has_to_work_on_is_closed_with_a_reason_and_can_come_back() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Proof", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Next", "body": "x", "depends_on": ["T-1"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Last", "body": "x", "depends_on": ["T-2"] })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "block", "as": "problem", "note": "Already on main" })));
    throws(board.update(a, &json!({ "id": "T-1", "action": "close", "as": "already-done", "note": "x" })), "");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "close", "note": "x" })), "how it ends");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "close", "as": "toString", "note": "x" })), "how it ends");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "close", "as": "already-done" })), "in the note why");
    throws(board.update(b, &json!({ "id": "T-2", "action": "claim" })), "must be done first");
    let ended = v(board.update(lead, &json!({ "id": "T-1", "action": "close", "as": "already-done", "note": "proofs/a.lean is on main" })));
    eq!(ended["status"], "done");
    eq!(ended["blocked"], Value::Null);
    eq!(ended["closed"], json!({ "as": "already_done", "by": "lead", "why": "proofs/a.lean is on main" }));
    v(board.update(b, &json!({ "id": "T-2", "action": "claim" })));
    v(board.update(&LEADER, &json!({ "id": "T-2", "action": "close", "as": "not-possible" })));
    eq!(v(board.show_task(2, false))["status"], "cancelled");
    matches(s(&last(&v(board.history("task:2", None, 30)), 1)["text"]), "T-3 came after it and no longer waits");
    v(board.update(&team.a, &json!({ "id": "T-3", "action": "claim" })));
    v(board.save(&team.a, &json!({ "id": "T-3", "done": "x", "next": "y" })));
    v(board.update(&team.a, &json!({ "id": "T-3", "action": "release" })));
    v(board.update(lead, &json!({ "id": "T-2", "action": "reopen" })));
    eq!(json!([v(board.show_task(2, false))["status"], v(board.show_task(2, false))["closed"], v(board.show_task(2, false))["owner"]]), json!(["open", null, null]));
    throws(board.update(lead, &json!({ "id": "T-2", "action": "reopen" })), "can be opened again");
}

#[test]
fn work_that_was_closed_as_done_or_impossible_is_not_made_again_by_accident() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Prove R2.H1", "body": "x", "paths": ["proofs/a.lean"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Paint the red car", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Write the manual", "body": "x" })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "close", "as": "already-done", "note": "proofs/a.lean is on main" })));
    v(board.update(lead, &json!({ "id": "T-2", "action": "close", "as": "not-possible", "note": "100% no paint" })));
    v(board.update(lead, &json!({ "id": "T-3", "action": "cancel", "note": "later" })));
    throws(board.create_task(lead, &json!({ "summary": "s", "title": "Look into R2.H1 again", "body": "x" })), r#"T-1 "Prove R2\.H1" was closed as already done: proofs/a\.lean is on main.*--anyway"#);
    throws(board.create_task(lead, &json!({ "summary": "s", "title": "Paint a red car", "body": "x" })), "not possible");
    throws(board.create_task(lead, &json!({ "summary": "s", "title": "Prove it", "body": "x", "paths": ["proofs/a.lean"] })), "T-1");
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Paint the house", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Write the manual", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Clean up R2.H1", "body": "x", "anyway": true })));
    v(board.create_task(&LEADER, &json!({ "title": "Prove R2.H1", "body": "x" })));
    eq!(sorted(&map(&v(board.finished(&json!({}))), |t| t["id"].clone())), json!(["T-1", "T-2", "T-3"]));
    eq!(map(&v(board.finished(&json!({ "text": "r2.h1 MAIN" }))), |t| json!([t["id"], t["ended"], t["why"], t["by"]])), json!([["T-1", "already done", "proofs/a.lean is on main", "lead"]]));
    eq!(map(&v(board.finished(&json!({ "text": "100%" }))), |t| t["id"].clone()), json!(["T-2"]));
    eq!(v(board.finished(&json!({ "text": "_" }))), json!([]));
    v(board.update(lead, &json!({ "id": "T-1", "action": "reopen" })));
    eq!(count(&v(board.finished(&json!({ "text": "R2.H1" })))), 0);
    eq!(count(&v(board.tasks(false))), 5);
    assert!(truthy(&json!(a)));
}

#[test]
fn the_leader_sees_that_agents_said_something_new_to_each_other() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let unread = |place: &Value| find(&v(board.places()), |p| p["place"] == *place)["unread"].clone();
    v(board.post(a, &json!({ "to": "lead", "text": "Done with the car" })));
    let id = &v(board.post(lead, &json!({ "to": "dev-a", "text": "Good" })))["id"];
    eq!(unread(&json!("dm:dev-a+lead")), 2);
    eq!(count(&filter(&v(board.notifications()), |n| truthy(&n["unread"]))), 0, "it is no alert");
    board.mark_read(Some("dm:dev-a+lead")).unwrap();
    eq!(unread(&json!("dm:dev-a+lead")), 0);
    v(board.post(&LEADER, &json!({ "to": id, "text": "Hello" })));
    eq!(unread(&json!("dm:dev-a+lead")), 0, "what the leader says is not new to the leader");
}

#[test]
fn what_is_said_about_a_task_in_other_chats_is_found_with_the_task() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    for i in 0..12 {
        v(board.create_task(lead, &json!({ "summary": "s", "title": format!("Job number{}", i), "body": "x" })));
    }
    v(board.post(&LEADER, &json!({ "to": "general", "text": "T-1 comes first" })));
    let id = &v(board.post(&LEADER, &json!({ "to": "dev-a", "text": "how is t-1?" })))["id"];
    v(board.post(a, &json!({ "to": id, "text": "Nearly there" })));
    v(board.post(a, &json!({ "to": "T-1", "text": "T-1 has its own comments" })));
    v(board.post(&LEADER, &json!({ "to": "general", "text": "T-12 and NOT-1 are others" })));
    let say = |kind: &Value, text: &Value| board.add_output("dev-a", &Piece { kind: s(&kind), text: s(&text), ..Piece::default() });
    say(&json!("you"), &json!("Look at T-1")).unwrap();
    say(&json!("agent"), &json!("I open T-1 now")).unwrap();
    say(&json!("tool"), &json!("T-1")).unwrap();
    say(&json!("agent"), &json!("T-1 is fine")).unwrap();
    say(&json!("you"), &json!("Thanks")).unwrap();
    eq!(sorted(&texts(&v(board.mentions(&json!({ "id": "T-1" }))))), json!(["Look at T-1", "Nearly there", "T-1 comes first", "T-1 is fine", "how is t-1?"]));
    eq!(texts(&v(board.mentions(&json!({ "id": "T-12" })))), json!(["T-12 and NOT-1 are others"]));
    throws(board.mentions(&json!({ "id": "T-99" })), "");
}

#[test]
fn what_a_task_needs_first_is_apart_from_what_blocks_it() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Proof", "body": "x", "assignee": "dev-a" })));
    let run = |actor: &Actor, action: &Value, more: &Value| board.update(actor, &merge(&[&json!({ "id": "T-1", "action": action }), &more]));
    throws(run(lead, &json!("block"), &json!({ "note": "It waits" })), "need T-1.*already-done");
    throws(run(a, &json!("block"), &json!({ "note": "x", "as": "stopped" })), "what kind");
    throws(run(lead, &json!("block"), &json!({ "note": "x", "as": "toString" })), "what kind");
    throws(board.add_need(b, &json!({ "id": "T-1", "title": "x" })), "Only the coordinator");
    v(board.add_need(lead, &json!({ "id": "T-1", "title": "The reduction is merged", "met": "https://github.com/o/r/pull/5" })));
    let need = &v(board.add_need(lead, &json!({ "id": "T-1", "title": "The library is out" })))["need"];
    eq!(v(board.show_task(1, false))["blocked"], Value::Null, "waiting is no block");
    eq!(map(&v(board.show_task(1, false))["needs"], |n| n["met"].clone()), json!([true, false]));
    eq!(v(board.ready("dev-a")), Value::Null);
    throws(run(a, &json!("claim"), &json!({})), r"The library is out \(N-2\) must be there first");
    throws(board.meet_need(a, &json!({ "id": need })), "where you saw");
    eq!(v(board.meet_need(a, &json!({ "id": need, "note": "It is on the site" })))["waits_for"], json!([]));
    v(run(a, &json!("claim"), &json!({})));
    v(run(&LEADER, &json!("block"), &json!({ "note": "Wait" })));
    eq!(v(board.show_task(1, false))["blocked"], json!({ "by": "leader", "as": "stopped", "why": "Wait" }));
    v(run(&LEADER, &json!("unblock"), &json!({})));
    v(run(lead, &json!("block"), &json!({ "as": "decision", "note": "Which one?" })));
    matches(s(&last(&v(board.history("task:1", None, 30)), 1)["text"]), r"T-1 needs a decision: Which one\?");
}

#[test]
fn agents_write_short_on_a_task_and_a_change_says_what_changed() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "Build it. Paint it red.", "assignee": "dev-a" })));
    throws(board.post(a, &json!({ "to": "T-1", "text": "y".repeat(751) })), "751 characters, and 500");
    let id = &v(board.post(a, &json!({ "to": "T-1", "text": "Short" })))["id"];
    throws(board.post(a, &json!({ "to": id, "text": "y".repeat(751) })), "Too long");
    v(board.post(&LEADER, &json!({ "to": "T-1", "text": "y".repeat(3000) })));
    v(board.post(a, &json!({ "to": "lead", "text": "y".repeat(3000) })));
    throws(board.update(lead, &json!({ "id": "T-1", "action": "block", "as": "decision", "note": "y".repeat(361) })), "Too long");
    v(board.edit_task(lead, &json!({ "id": "T-1", "body": "Build it. Paint it blue.", "paths": ["src/a"] })));
    eq!(last(&v(board.history("task:1", None, 30)), 1)["text"], "T-1 was changed. The details: Added: \"Paint it blue.\". Removed: \"Paint it red.\".\nThe files it changes: src/a (was nothing).");
    let before = count(&v(board.history("task:1", None, 30)));
    v(board.edit_task(lead, &json!({ "id": "T-1", "paths": ["src/a"] })));
    eq!(count(&v(board.history("task:1", None, 30))), before, "nothing changed, nothing said");
}

#[test]
fn an_agent_says_in_plain_words_what_a_task_is_about_for_the_leader() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    throws(board.create_task(lead, &json!({ "title": "Car", "body": "x" })), "for the leader");
    throws(board.create_task(lead, &json!({ "title": "Car", "summary": "y".repeat(601), "body": "x" })), "Too long");
    v(board.create_task(lead, &json!({ "title": "Car", "summary": "A red car.", "body": "x" })));
    eq!(v(board.show_task(1, false))["summary"], "A red car.");
    v(board.edit_task(lead, &json!({ "id": "T-1", "summary": "A blue car." })));
    throws(board.edit_task(lead, &json!({ "id": "T-1", "summary": "" })), "for the leader");
    matches(s(&last(&v(board.history("task:1", None, 30)), 1)["text"]), r#"In short: Added: "A blue car\.""#);
    eq!(v(board.create_task(&LEADER, &json!({ "title": "House", "body": "x" })))["summary"], "");
}

#[test]
fn the_page_can_show_how_a_message_starts_instead_of_its_number() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    let id = &v(board.post(a, &json!({ "to": "lead", "text": format!("Hello {}", "x".repeat(900)) })))["id"];
    let seen = v(board.glimpses(&json!({ "ids": [id, "M-999"] })));
    let one = &seen[0];
    eq!(json!([one["id"], one["from"], count(&one["text"]), count(&seen) - 1]), json!([id, "dev-a", 400, 0]));
}

#[test]
fn agents_use_paragraphs_in_what_the_leader_reads() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "title": "Car", "summary": "s", "body": "x", "assignee": "dev-a" })));
    let long = "word ".repeat(50);
    let long = long.trim();
    for to in list(&json!(["T-1", "leader"])) {
        throws(board.post(a, &json!({ "to": to, "text": format!("{} {}", long, long) })), "Hard to read");
        let id = &v(board.post(a, &json!({ "to": to, "text": format!("{}\n\n{}", long, long) })))["id"];
        throws(board.post(a, &json!({ "to": id, "text": format!("{} {}", long, long) })), "Hard to read");
    }
    v(board.post(a, &json!({ "to": "lead", "text": format!("{} {}", long, long) })));
    v(board.post(&LEADER, &json!({ "to": "T-1", "text": format!("{} {}", long, long) })));
}

#[test]
fn a_task_moves_between_agents_on_the_board_and_a_message_gives_nobody_a_task() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "title": "Car", "summary": "s", "body": "x", "assignee": "dev-a" })));
    let give = |to: &Value| board.update(lead, &json!({ "id": "T-1", "action": "assign", "to": to }));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    throws(give(&json!("dev-a")), "already");
    throws(give(&json!("nemo")), "no seat");
    eq!(v(board.show_task(1, false))["owner"], "dev-a", "a wrong name takes nothing away");
    v(give(&json!("dev-b")));
    eq!(json!([v(board.show_task(1, false))["status"], v(board.show_task(1, false))["owner"], v(board.show_task(1, false))["assignee"]]), json!(["open", null, "dev-b"]));
    matches(&join(&texts(&v(board.inbox(a))["messages"]), ","), "taken back from @dev-a");
    v(board.post(lead, &json!({ "to": "dev-a", "text": "Please take T-1" })));
    matches(s(&last(&v(board.inbox(a))["messages"], 1)["text"]), r"T-1 is assigned to dev-b\. Work only on what the board assigns to you\. If you are asked .* answer");
    v(board.post(lead, &json!({ "to": "dev-b", "text": "T-1 is yours" })));
    eq!(last(&v(board.inbox(b))["messages"], 1)["text"], "T-1 is yours");
    v(give(&json!("nobody")));
    eq!(v(board.show_task(1, false))["assignee"], Value::Null);
}

#[test]
fn a_change_that_is_told_never_cuts_a_link_in_two() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    let link = format!("https://github.com/o/r/blob/main/{}file.lean", "long/".repeat(40));
    v(board.create_task(lead, &json!({ "title": "Proof", "summary": "s", "body": "x" })));
    v(board.edit_task(lead, &json!({ "id": "T-1", "body": format!("The statement is in {} and more words follow it here", link) })));
    assert!(includes(&last(&v(board.history("task:1", None, 30)), 1)["text"], &json!(format!("\"The statement is in {} ...\"", link))));
    v(board.edit_task(lead, &json!({ "id": "T-1", "body": "word ".repeat(60) })));
    matches(s(&last(&v(board.history("task:1", None, 30)), 1)["text"]), r#"Added: "(word )+\.\.\.""#);
}

#[test]
fn the_coordinator_hears_of_developers_with_nothing_to_do_also_when_the_goal_is_handed_in_and_gets_more_tasks() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let asked = || {
        for name in ["dev-a", "dev-b"] {
            v(board.inbox(&Actor::new(name, "dev")));
        }
        v(board.inbox(lead));
        board.ask_for_work().unwrap();
        join(&texts(&v(board.inbox(lead))["messages"]), ",")
    };
    let add = |title: &str, more: Value| v(board.create_task(lead, &merge(&[&json!({ "summary": "s", "goal": "T-1", "title": title, "body": "x" }), &more])))["id"].clone();
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Add guns.", "target": "https://github.com/me/game" })));
    let first = add("Guns", json!({ "assignee": "dev-a" }));
    v(board.update(&LEADER, &json!({ "id": first, "action": "done" })));
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "submit", "note": "It is all there." })));
    eq!(v(board.show_task(1, false))["status"], "submitted");
    team.pass(5);
    eq!(asked(), "", "nothing is wanted any more");
    let more = add("Police", json!({ "assignee": "dev-a", "paths": ["js/police.js"] }));
    v(board.update(a, &json!({ "id": more, "action": "claim" })));
    team.pass(5);
    eq!(asked(), "", "no task waits, and none is made up");
    add("Search", json!({ "paths": ["js/police.js"] }));
    team.pass(5);
    matches(&asked(), r"^dev-b has no assigned work, and T-4 cannot start yet[^,]*[\s\S]*make no other work up");
    team.pass(2);
    eq!(asked(), "", "asked a moment ago");
    team.pass(4);
    matches(&asked(), "dev-b has no assigned work");
    v(board.report(lead, &json!({ "as": "waiting", "note": "Police first.", "looked": "Both change one file." })));
    team.pass(30);
    eq!(asked(), "", "it looked and found none");
}

#[test]
fn the_coordinator_is_woken_when_its_developers_have_nothing_to_do_and_less_often_while_nothing_changes() {
    let team = housed();
    let board = team.board();
    let lead = json!({ "name": "lead", "role": "coordinator" });
    let clear = || {
        for name in list(&json!(["lead", "dev-a", "dev-b"])) {
            let who = json!({ "name": name, "role": (if name == "lead" { json!("coordinator") } else { json!("dev") }) });
            v(board.inbox(&actor(&who)));
            v(board.inbox(&actor(&who)));
        }
    };
    let asked = || {
        board.ask_for_work().unwrap();
        let n = board.waiting("lead").unwrap();
        let words = join(&texts(&v(board.inbox(&actor(&lead)))["messages"]), ",");
        clear();
        if truthy(&json!(n)) { json!(words) } else { Value::Null }
    };
    clear();
    team.pass(5);
    eq!(asked(), Value::Null, "there is no project to work on");
    v(board.save_project(&LEADER, &json!({ "name": "Shop" })));
    v(board.create_task(&LEADER, &json!({ "title": "Wheels", "body": "Make them.", "assignee": "dev-a" })));
    clear();
    eq!(asked(), Value::Null, "it just happened");
    team.pass(1);
    matches(s(&asked()), r"^dev-b has no assigned work\.");
    team.pass(1);
    eq!(asked(), Value::Null, "asked a moment ago");
    team.pass(5);
    matches(s(&asked()), "no assigned work");
    let report = |as_: &Value, looked: &Value| board.report(&actor(&lead), &json!({ "as": as_, "note": "Nothing goes on.", "looked": looked }));
    throws(report(&json!("complete"), &Value::Null), "Not everything is finished: T-1");
    throws(report(&json!("blocked"), &Value::Null), "T-1 can start");
    throws(board.report(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "as": "blocked", "note": "x" })), "Only the coordinator");
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "block", "note": "Wait." })));
    clear();
    team.pass(1);
    matches(s(&asked()), "^dev-a and dev-b have no assigned work");
    throws(report(&json!("waiting"), &Value::Null), "sees nothing to wait for");
    throws(report(&json!("blocked"), &Value::Null), "dev-a and dev-b have nothing to do.*--looked");
    v(report(&json!("blocked"), &json!("The whole shop. It is all built.")));
    eq!(v(board.resting("lead")), "Nothing goes on.");
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), ","), r"Everything is blocked: Nothing goes on\.\n\nLooked for other work: The whole shop");
    for _ in 0..7 {
        team.pass(24 * 60);
        eq!(asked(), Value::Null, "it said that there is none, and nothing changed");
    }
    let add = |title: &Value| board.create_task(&actor(&lead), &json!({ "title": title, "body": "Do it.", "summary": "It helps." }));
    for title in list(&json!(["Doors", "Seats", "Lamps"])) {
        v(add(&title));
    }
    team.pass(1);
    board.offer_tasks().unwrap();
    clear();
    eq!(map(&json!(["dev-a", "dev-b"]), |name| v(board.ready(s(&name)))["title"].clone()), json!(["Doors", "Seats"]), "whoever is free gets the next one at once");
    eq!(asked(), Value::Null, "enough tasks are lined up");
    for one in list(&json!([["dev-a", "T-2"], ["dev-b", "T-3"]])) {
        let name = &one[0];
        let id = &one[1];
        v(board.update(&actor(&json!({ "name": name, "role": "dev" })), &json!({ "id": id, "action": "claim" })));
    }
    clear();
    team.pass(1);
    matches(s(&asked()), "^1 task is lined up for 2 developers");
    team.pass(20);
    eq!(asked(), Value::Null, "once is enough while everybody works");
    v(report(&json!("waiting"), &json!("The whole shop.")));
    eq!(v(board.resting("lead")), "Nothing goes on.");
    team.pass(300);
    eq!(asked(), Value::Null, "it sleeps long");
    v(board.save(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-2", "done": "x", "next": "y" })));
    v(board.update(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-2", "action": "submit", "note": "ok" })));
    clear();
    eq!(v(board.resting("lead")), "Nothing goes on.", "others still work, so it sleeps on");
    team.pass(1);
    eq!(asked(), Value::Null);
    v(board.update(&LEADER, &json!({ "id": "T-2", "action": "done" })));
    v(board.update(&LEADER, &json!({ "id": "T-3", "action": "done" })));
    v(board.update(&LEADER, &json!({ "id": "T-4", "action": "done" })));
    clear();
    eq!(v(board.resting("lead")), Value::Null);
    team.pass(1);
    matches(s(&asked()), "lined up|no assigned work");
    for seat in list(&json!(["dev-a", "dev-b"])) {
        v(board.set_duty(&LEADER, &json!({ "seat": seat, "duty": "off" })));
    }
    clear();
    team.pass(100);
    eq!(asked(), Value::Null, "nobody is there to work");
}

#[test]
fn nobody_is_woken_while_the_leader_has_something_to_answer_and_the_answer_wakes_the_coordinator() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let runs = runs(json!({}));
    let everybody = || {
        for one in list(&v(board.seats())) {
            let name = &one["name"];
            let role = &one["role"];
            for _ in 0..2 {
                v(board.inbox(&actor(&json!({ "name": name, "role": role }))));
            }
        }
    };
    v(board.save_project(&LEADER, &json!({ "name": "Shop", "about": "Sell cars." })));
    let id = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Shop", "body": "Make a shop.", "ask": true })))["id"];
    v(board.ask(lead, &json!({ "id": id, "questions": ["What does it sell? | Cars"] })));
    everybody();
    for _ in 0..7 * 24 {
        team.pass(60);
        wake_round(&team.shared, &runs, &options()).unwrap();
    }
    eq!(json!(runs.sent()), json!([]));
    v(board.answer(&LEADER, &json!({ "id": id, "answers": ["Cars"] })));
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(count(&json!(runs.sent())), 1);
    matches(&join(&json!(runs.sent()), ","), "^lead: ");
    everybody();
    runs.clear();
    v(board.ask(lead, &json!({ "id": id, "leaves": ["nothing"] })));
    let task = v(board.create_task(lead, &json!({ "title": "Part", "summary": "s", "body": "x", "goal": id, "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": task["id"], "action": "claim" })));
    v(board.update(&LEADER, &json!({ "id": task["id"], "action": "done" })));
    eq!(board.waiting("dev-a").unwrap(), 1, "it was given the task");
    everybody();
    v(board.update(lead, &json!({ "id": id, "action": "submit", "note": "It sells.", "short": "nothing" })));
    v(board.report(lead, &json!({ "as": "complete", "note": "It sells." })));
    v(board.update(&LEADER, &json!({ "id": id, "action": "done" })));
    for _ in 0..7 * 24 {
        team.pass(60);
        wake_round(&team.shared, &runs, &options()).unwrap();
    }
    eq!(json!(runs.sent()), json!([]), "a goal that the leader closed asks nothing of anybody");
}

#[test]
fn a_coordinator_that_neither_gives_work_nor_reports_is_asked_twice_and_then_the_leader_hears_of_it_once() {
    let team = housed();
    let (board, lead) = (team.board(), &team.lead);
    v(board.save_project(&LEADER, &json!({ "name": "Shop", "about": "Sell cars." })));
    let mut asked = 0;
    for _ in 0..500 {
        v(board.inbox(lead));
        v(board.inbox(lead));
        team.pass(6);
        board.ask_for_work().unwrap();
        asked += board.waiting("lead").unwrap();
    }
    eq!(asked, 2);
    eq!(count(&filter(&v(board.history("#alerts", None, 30)), |m| is(s(&m["text"]), "asked for work"))), 1);
}

#[test]
fn a_long_sleep_of_an_agent_is_ended_and_nothing_else() {
    let team = housed();
    let ended = Arc::new(Mutex::new(Vec::new()));
    let seen = ended.clone();
    let runs = Runs {
        doing: Some(|seat| if seat == "dev-a" { "bash: sleep 280; tail push.log" } else { "bash: npm test" }),
        end_sleep: Some(Box::new(move |vm| seen.lock().push(vm.to_string()))),
        ..runs(json!({ "dev-a": "busy", "dev-b": "busy" }))
    };
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(*ended.lock(), json!(["agent-2"]));
}

#[test]
fn everybody_has_the_text_of_the_project_and_hears_when_it_changes() {
    let team = housed();
    let board = team.board();
    let lead = json!({ "name": "lead", "role": "coordinator" });
    v(board.save_project(&LEADER, &json!({ "name": "Shop", "about": "Goal: sell cars.\n\nRules: be kind." })));
    let others = v(board.guide("dev-a"));
    let main = &others["AGENTS.md"];
    matches(s(&main), r"^# You are dev-a[\s\S]*\n## Overall instructions[\s\S]*\n## Your role[\s\S]*\n## Projects[\s\S]*### Shop\n\nGoal: sell cars\.\n\nRules: be kind\.[\s\S]*about/shop\.md[\s\S]*agents/dev-a/memory\.md");
    matches(s(&others[".board/about/shop.md"]), r"^# Shop\n\nGoal: sell cars");
    eq!(v(board.briefing("dev-a"))["role_instructions"], Value::Null, "it has them in front of it already");
    let calm = &v(board.guide("dev-a"))["AGENTS.md"];
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "off" })));
    eq!(v(board.guide("dev-a"))["AGENTS.md"], calm, "a new text starts the agent again, so it changes only with its instructions");
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "on" })));
    v(board.save_project(&LEADER, &json!({ "name": "Big", "about": "word ".repeat(2000) })));
    matches(s(&v(board.guide("dev-a"))["AGENTS.md"]), r"Read ~/src/\.board/about/shop\.md first");
    v(board.save_project(&LEADER, &json!({ "id": "P-2", "closed": true })));
    v(board.inbox(&actor(&lead)));
    team.pass(1);
    board.ask_for_work().unwrap();
    let words = join(&texts(&v(board.inbox(&actor(&lead)))["messages"]), ",");
    matches(&words, r"Shop: Goal: sell cars\.\n\nOnly what those texts ask for is work");
    let (before, wakes, boss) = (board.unread("dev-a").unwrap(), board.waiting("dev-a").unwrap(), board.waiting("lead").unwrap());
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "about": "Goal: sell bikes." })));
    eq!(board.unread("dev-a").unwrap(), (before + 1));
    eq!(board.waiting("dev-a").unwrap(), wakes, "only the coordinator has to do something with it now");
    eq!(board.waiting("lead").unwrap(), (boss + 1));
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "about": "Goal: sell bikes." })));
    eq!(board.unread("dev-a").unwrap(), (before + 1), "nothing changed");
}

#[test]
fn a_member_without_a_task_is_told_to_wait_for_one_and_not_to_start_on_a_goal() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let goal = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "summary": "s", "body": "x" })));
    matches(s(&v(board.briefing("dev-a"))["now"]), "End your turn");
    eq!(v(board.briefing("lead"))["now"], Value::Null);
    throws(board.update(a, &json!({ "id": goal["id"], "action": "claim" })), "the coordinator splits it");
    throws(board.update(lead, &json!({ "id": goal["id"], "action": "claim" })), "Split it into tasks");
    v(board.create_task(lead, &json!({ "title": "Rules", "summary": "s", "body": "x", "goal": goal["id"], "assignee": "dev-a" })));
    eq!(v(board.briefing("dev-a"))["now"], Value::Null);
}

#[test]
fn who_made_it_merges_what_was_approved_but_not_in_somebody_elses_repository() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr", "pr");
    let approve = |upstream: &Value| {
        let id = &v(board.create_task(lead, &json!({ "title": format!("Part {}", js::string(&or(&upstream, &json!("own")))), "summary": "s", "body": "x", "assignee": "dev-a", "target": "https://github.com/me/game", "upstream": upstream })))["id"];
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "it", "next": "nothing" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "tests pass", "odd": "nothing", "decided": ["nothing"], "branch": "part", "commit": "abc1234", "pushed": true, "tests": "none: x" })));
        v(board.update(lead, &json!({ "id": id, "action": "approve", "note": "good" })));
        [pr, a].map(|who| join(&texts(&v(board.inbox(who))["messages"]), "\n"))
    };
    let [reviewer, author] = approve(&Value::Null);
    matches(&author, "Merge T-1 now");
    lacks(&reviewer, "Open its pull request");
    v(board.update(a, &json!({ "id": "T-1", "action": "done", "link": "https://github.com/me/game/pull/1" })));
    matches(&approve(&json!("https://github.com/them/game"))[0], "Open its pull request");
    lacks(&approve(&json!("https://github.com/them/game"))[0], "merge it");
}

#[test]
fn only_who_may_do_that_opens_pull_requests_in_somebody_elses_repository() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let rev = &team.enter("rev", "reviewer");
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let tick = |name: &str, works: Value| v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": name, "works": works })));
    let link = "https://github.com/them/game/pull/7";
    let hand_in = |title: &str| {
        let id = v(board.create_task(lead, &json!({ "title": title, "summary": "s", "body": "x", "assignee": "dev-a", "target": "https://github.com/me/game", "upstream": "https://github.com/them/game" })))["id"].clone();
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "it", "next": "nothing" })));
        told(rev);
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "tests pass", "odd": "nothing", "decided": ["nothing"], "branch": "part", "commit": "abc1234", "pushed": true, "tests": "none: x" })));
        id
    };
    let none = just(&[1, 2]);
    for name in ["dev-a", "rev"] {
        tick(name, none.clone());
    }
    tick("lead", json!({ "6": "no" }));
    let id = hand_in("Lights");
    matches(&told(rev), "Good: approve T-1");
    throws(board.update(rev, &json!({ "id": id, "action": "pr", "link": link, "note": "Good." })), "may not open pull requests in the repository[^\n]*approve T-1");
    v(board.update(rev, &json!({ "id": id, "action": "approve", "note": "Good." })));
    matches(&told(b), "T-1 is approved. Open its pull request, then run: pr T-1");
    throws(board.update(a, &json!({ "id": id, "action": "pr", "link": link })), "may not open");
    eq!(v(board.update(b, &json!({ "id": id, "action": "pr", "link": link })))["link"], link);
    // With nobody there for it, the leader hears it.
    tick("dev-b", none);
    let id = hand_in("Rain");
    v(board.update(rev, &json!({ "id": id, "action": "approve", "note": "Good." })));
    matches(&join(&texts(&v(board.history("task:2", None, 30))), " "), "nobody who is on duty may open Upstream pull requests");
}

#[test]
fn the_reviewer_checks_and_merges_what_is_handed_in_in_one_go() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let reviewer = &team.enter("rev", "reviewer");
    eq!(reviewer.role, "pr");
    let hand_in = |title: &Value, more: &Value| {
        let id = &v(board.create_task(lead, &json!({ "title": title, "summary": "s", "body": "x", "assignee": "dev-a", "target": "https://github.com/me/game" })))["id"];
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "it", "next": "nothing" })));
        v(board.inbox(lead));
        v(board.inbox(reviewer));
        v(board.update(a, &merge(&[&json!({ "id": id, "action": "submit", "note": "tests pass", "odd": "The car sticks to walls." }), &more])));
        id.clone()
    };
    let id = hand_in(&json!("Track"), &json!({ "branch": "track", "commit": "abc1234", "pushed": true, "tests": "none: x" }));
    matches(s(&texts(&v(board.inbox(reviewer))["messages"])[0]), r"ready for review[\s\S]*The car sticks to walls[\s\S]*reject T-1[\s\S]*approve T-1 --note [\s\S]*The board then says who merges it");
    eq!(board.waiting("lead").unwrap(), 0, "the coordinator does not review it too");
    throws(board.create_task(lead, &json!({ "title": format!("Merge {}", js::string(&id)), "summary": "s", "body": "x", "assignee": "rev" })), "No task is needed");
    throws(board.update(a, &json!({ "id": id, "action": "pr", "link": "https://github.com/me/game/pull/1" })), "The reviewer");
    v(board.update(reviewer, &json!({ "id": id, "action": "reject", "note": "the car leaves the road" })));
    eq!(board.waiting("lead").unwrap(), 0);
    v(board.save(a, &json!({ "id": id, "done": "it", "next": "nothing" })));
    throws(board.update(reviewer, &json!({ "id": id, "action": "approve", "link": "https://github.com/me/game/pull/1", "note": "I was wrong." })), "is claimed");
    v(board.update(a, &json!({ "id": id, "action": "submit", "note": "fixed", "odd": "nothing", "decided": ["nothing"], "branch": "track", "commit": "abc1235", "pushed": true, "tests": "none: x" })));
    eq!(v(board.update(reviewer, &json!({ "id": id, "action": "approve", "link": "https://github.com/me/game/pull/1", "note": "Drove three laps, and into each wall. The horn is quiet." })))["status"], "approved");
    eq!(board.waiting("lead").unwrap(), 0);
    let done = v(board.update(a, &json!({ "id": id, "action": "done" })));
    eq!(json!([done["status"], done["reviewer"]]), json!(["done", "rev"]));
    eq!(board.waiting("lead").unwrap(), 1);
    v(board.create_task(lead, &json!({ "title": "Next", "summary": "s", "body": "x", "depends_on": [id] })));
    let next = &filter(&v(board.tasks(false)), |t| t["title"] == "Next")[0];
    assert!(truthy(&next));
    let after = v(board.create_task(lead, &json!({ "title": "Last", "summary": "s", "body": "x", "depends_on": [next["id"]] })));
    throws(board.add_need(lead, &json!({ "id": after["id"], "title": format!("{} merged", js::string(&next["id"])) })), "starts by itself");
    let plain = hand_in(&json!("Look it up"), &json!({ "no_code": true }));
    throws(board.update(reviewer, &json!({ "id": plain, "action": "done" })), "what you checked");
    eq!(v(board.update(reviewer, &json!({ "id": plain, "action": "done", "note": "read it" })))["status"], "done");
}

#[test]
fn who_made_it_opens_the_pull_request_a_reviewer_approves_it_and_who_made_it_merges_it() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let rev = &team.enter("rev", "reviewer");
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let link = "https://github.com/me/game/pull/1";
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Real Car", "body": "x", "target": "https://github.com/me/game" })));
    let make = |title: &Value| v(board.create_task(lead, &json!({ "goal": "T-1", "title": title, "summary": "s", "body": "x" })))["id"].clone();
    let id = make(&json!("Real Car assets: packed vehicle and character models with headlights"));
    make(&json!("Police"));
    let branch = "T-1-real-car/T-2-assets-packed-vehicle-and-character";
    eq!(v(board.show_task(2, false))["work_branch"], branch, "every goal has its own folder of branches");
    eq!(v(board.show_task(1, false))["work_branch"], Value::Null);
    let hand_in = || {
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "x", "next": "y" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "drove it", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": branch, "link": link })))
    };
    eq!(hand_in()["link"], link);
    matches(&told(rev), r"approve T-2 --note [\s\S]*The board then says who merges it");
    throws(board.update(a, &json!({ "id": id, "action": "done" })), "when a reviewer approved it");
    throws(board.update(a, &json!({ "id": id, "action": "approve", "note": "good" })), "(?i)author|reviewer");
    v(board.update(rev, &json!({ "id": id, "action": "reject", "note": "no lights" })));
    if v(board.show_task(2, false))["status"] == "open" {
        hand_in();
    } else {
        v(board.save(a, &json!({ "id": id, "done": "lights", "next": "hand in" })));
    }
    if v(board.show_task(2, false))["status"] == "claimed" {
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "lights", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": branch, "link": link })));
    }
    told(a);
    eq!(json!([v(board.update(rev, &json!({ "id": id, "action": "approve", "note": "Drove at night." })))["status"], v(board.show_task(2, false))["link"]]), json!(["approved", link]));
    matches(&told(a), r"dev-a, rev approved T-2\. Drove at night\.[\s\S]*merge T-2");
    let later = v(board.create_task(&LEADER, &json!({ "title": "Horn", "body": "x", "allow_overlap": true })))["id"].clone();
    throws(board.update(a, &json!({ "id": later, "action": "claim" })), "T-2 is approved, so merge it first: merge T-2");
    v(board.update(&LEADER, &json!({ "id": later, "action": "cancel", "note": "test" })));
    eq!(v(board.update(a, &json!({ "id": id, "action": "done", "link": link })))["status"], "done");
    // When who made it is gone, the reviewer merges.
    let other = make(&json!("Weather"));
    v(board.update(a, &json!({ "id": other, "action": "claim" })));
    v(board.save(a, &json!({ "id": other, "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": other, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": "x", "link": link })));
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    v(board.update(rev, &json!({ "id": other, "action": "approve", "note": "It rains." })));
    matches(s(&v(board.idle("rev"))["why"]), "T-5 is approved, and it still has to merge it");
}

#[test]
fn the_reviewer_merges_at_once_when_who_made_it_is_at_other_work_already() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let rev = &team.enter("rev", "reviewer");
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let link = "https://github.com/me/game/pull/1";
    let make = |title: &str| v(board.create_task(lead, &json!({ "title": title, "summary": "s", "body": "x", "target": "https://github.com/me/game", "allow_overlap": true })))["id"].clone();
    let hand_in = |id: &Value| {
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "x", "next": "y" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": id, "link": link })));
    };
    let (rain, horn, map) = (make("Rain"), make("Horn"), make("Map"));
    hand_in(&rain);
    v(board.update(a, &json!({ "id": horn, "action": "claim" })));
    told(a);
    told(rev);
    eq!(v(board.update(rev, &json!({ "id": rain, "action": "approve", "note": "It rains." })))["merger"], "rev");
    matches(&told(rev), "rev, dev-a cannot merge T-1 now, so you do it, before you go on: merge T-1");
    assert!(!told(a).contains("merge T-1"));
    matches(s(&v(board.idle("rev"))["why"]), "T-1 is approved, and it still has to merge it");
    // Who made it got free meanwhile. The reviewer was told to merge it, and that stays so.
    v(board.save(a, &json!({ "id": horn, "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": horn, "action": "release", "note": "later" })));
    eq!(v(board.show_task(1, false))["merger"], "rev");
    eq!(v(board.update(rev, &json!({ "id": rain, "action": "done", "link": link })))["status"], "done");
    // Who has nothing else to do merges it, as before.
    hand_in(&map);
    told(rev);
    eq!(v(board.update(rev, &json!({ "id": map, "action": "approve", "note": "Good." })))["merger"], "dev-a");
    matches(&told(a), r"dev-a, rev approved T-3[\s\S]*merge T-3");
    assert!(!told(rev).contains("you do it"));
}

#[test]
fn when_the_work_of_a_goal_moves_to_another_branch_everybody_who_is_at_it_hears_it() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "target": "https://github.com/me/games#game" })));
    v(board.create_task(lead, &json!({ "goal": "T-1", "title": "Track", "summary": "s", "body": "x" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    for one in [lead, a, b] {
        told(one);
    }
    v(board.edit_task(&LEADER, &json!({ "id": "T-1", "title": "Racing game" })));
    lacks(&told(a), "now goes into");
    v(board.edit_task(&LEADER, &json!({ "id": "T-1", "target": "https://github.com/me/games" })));
    matches(&told(a), r"now goes into https://github\.com/me/games, its main branch[\s\S]*git merge origin/main");
    matches(&told(lead), "correct the plan");
    eq!(told(b), "", "who does not work on it is left alone");
}

#[test]
fn tasks_that_need_each_other_share_a_branch_and_the_board_has_it_brought_into_the_main_branch() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let rev = &team.enter("rev", "reviewer");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Real Car", "body": "x", "target": "https://github.com/me/games" })));
    let make = |title: &Value, more: &Value| v(board.create_task(lead, &merge(&[&json!({ "goal": "T-1", "title": title, "summary": "s", "body": "x" }), &more])))["id"].clone();
    throws(board.create_task(lead, &json!({ "title": "Alone", "summary": "s", "body": "x", "shared": "x" })), "tasks of a goal");
    make(&json!("Police"), &json!({ "shared": "Police and weapons" }));
    make(&json!("Weapons"), &json!({}));
    v(board.edit_task(lead, &json!({ "id": "T-3", "shared": "police and weapons" })));
    let shared = "T-1-real-car/police-and-weapons";
    eq!(map(&json!([2, 3]), |n| v(board.show_task(int(&n), false))["target"]["branch"].clone()), json!([shared, shared]));
    let finish = |who: &Actor, id: &Value, branch: &Value| {
        v(board.update(who, &json!({ "id": id, "action": "claim" })));
        v(board.save(who, &json!({ "id": id, "done": "x", "next": "y" })));
        v(board.update(who, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": branch })));
        v(board.update(rev, &json!({ "id": id, "action": "approve", "note": "Tried it.", "compared": "Everything that was asked is there, and works together." })));
        v(board.update(who, &json!({ "id": id, "action": "done", "link": "https://github.com/me/games/pull/1" })));
    };
    finish(a, &json!("T-2"), &json!("p"));
    board.bring_shared().unwrap();
    eq!(count(&v(board.tasks(false))), 2, "the other part is not ready");
    finish(b, &json!("T-3"), &json!("w"));
    board.bring_shared().unwrap();
    board.bring_shared().unwrap();
    let join = filter(&v(board.tasks(false)), |t| is(s(&t["title"]), "^Bring police and weapons"));
    eq!(count(&join), 1);
    eq!(json!([join[0]["work_branch"], join[0]["target"]["branch"], join[0]["assignee"]]), json!([shared, null, "dev-b"]));
    finish(b, &json!("T-4"), &json!(shared));
    board.bring_shared().unwrap();
    eq!(count(&v(board.tasks(false))), 1, "it is in the main branch now");
    eq!(v(board.edit_task(lead, &json!({ "id": make(&json!("Later"), &json!({ "shared": "x" })), "shared": "none" })))["target"]["branch"], Value::Null);
}

#[test]
fn the_leader_searches_everything_or_one_conversation() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "title": "Windmill hole", "summary": "The sails turn.", "body": "x" })));
    v(board.post(lead, &json!({ "to": "general", "text": "The windmill turns too fast." })));
    board.add_output("dev-a", &Piece { kind: "agent", text: "I slowed the Windmill down.", ..Piece::default() }).unwrap();
    board.add_output("dev-a", &Piece { kind: "thought", text: "windmill, hm", ..Piece::default() }).unwrap();
    v(board.save_file(a, &json!({ "path": "agents/dev-a/notes.md", "base64": bytes("100% windmill") })));
    let all = v(board.find(&json!({ "text": "WINDMILL" })));
    eq!(json!([count(&all["tasks"]), count(&all["talk"]), map(&all["files"], |f| f["path"].clone())]), json!([1, count(&all["talk"]), ["agents/dev-a/notes.md"]]));
    assert!(((some(&all["talk"], |m| m["text"] == "I slowed the Windmill down.") && some(&all["talk"], |m| m["text"] == "The windmill turns too fast.")) && !some(&all["talk"], |m| includes(&m["text"], &json!("hm")))));
    eq!(map(&v(board.find(&json!({ "text": "windmill", "place": "dm:dev-a+leader" })))["talk"], |m| m["from"].clone()), json!(["dev-a"]));
    v(board.post(lead, &json!({ "to": "T-1", "text": "Is the windmill red?" })));
    let by = v(board.find(&json!({ "text": "windmill", "by": "dev-a" })));
    eq!(json!([count(&by["tasks"]), map(&by["talk"], |m| m["from"].clone()), count(&by["files"])]), json!([0, ["dev-a"], 1]));
    let tasks = v(board.find(&json!({ "text": "windmill", "only": "tasks" })));
    eq!(json!([count(&tasks["tasks"]), map(&tasks["talk"], |m| m["place"].clone()), count(&tasks["files"])]), json!([1, ["task:1"], 0]));
    eq!(v(board.find(&json!({ "text": "t-1", "only": "tasks" })))["tasks"][0]["id"], "T-1");
    let files = v(board.find(&json!({ "text": "windmill", "only": "files" })));
    eq!(json!([count(&files["tasks"]), count(&files["talk"]), count(&files["files"])]), json!([0, 0, 1]));
    eq!(count(&v(board.find(&json!({ "text": "100%" })))["files"]), 1);
    eq!(count(&v(board.find(&json!({ "text": "1%0" })))["files"]), 0);
}

#[test]
fn the_page_shows_which_messages_woke_a_member() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.inbox(a));
    v(board.post(lead, &json!({ "to": "dev-a", "text": "Please look at the map." })));
    board.add_output("dev-a", &Piece { kind: "board", text: "[agent-comms board] You are dev-a. You have 1 new board item. Run: board inbox - and act on it.", ..Piece::default() }).unwrap();
    v(board.inbox(a));
    let row = || last(&v(board.output(&json!({ "seat": "dev-a" }))), 1);
    eq!(map(&row()["about"], |m| json!([m["from"], m["text"]])), json!([["lead", "Please look at the map."]]));
}

#[test]
fn a_reviewer_can_take_a_rejection_back_while_nothing_happened_since() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let reviewer = &team.enter("rev", "reviewer");
    let id = &v(board.create_task(lead, &json!({ "title": "Page", "summary": "s", "body": "x", "assignee": "dev-a", "target": "https://github.com/me/game" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    v(board.save(a, &json!({ "id": id, "done": "it", "next": "nothing" })));
    v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "branch": "page", "commit": "abc1234", "pushed": true, "tests": "none: x" })));
    v(board.inbox(lead));
    v(board.post(a, &json!({ "to": id, "text": "Checked it against the plan, it matches." })));
    eq!(board.waiting("lead").unwrap(), 0, "that asks nothing of anybody");
    v(board.post(a, &json!({ "to": id, "text": "Is one row enough?" })));
    eq!(board.waiting("lead").unwrap(), 1);
    v(board.update(reviewer, &json!({ "id": id, "action": "reject", "note": "the stub is wrong" })));
    throws(board.update(&team.enter("rev-b", "reviewer"), &json!({ "id": id, "action": "approve", "link": "https://github.com/me/game/pull/1", "note": "fine" })), "is claimed");
    eq!(v(board.update(reviewer, &json!({ "id": id, "action": "approve", "link": "https://github.com/me/game/pull/1", "note": "The stub goes anyway." })))["status"], "approved");
}

#[test]
fn a_goal_is_measured_by_the_words_of_the_leader_before_it_is_handed_in() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let goal = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Meals", "body": "A week of dinners we like." })))["id"];
    let id = &v(board.create_task(lead, &json!({ "goal": goal, "title": "Page", "summary": "s", "body": "x", "assignee": "dev-a" })))["id"];
    v(board.update(a, &json!({ "id": id, "action": "claim" })));
    v(board.save(a, &json!({ "id": id, "done": "it", "next": "nothing" })));
    v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "The same dinner every day. It is not in the plan." })));
    v(board.update(lead, &json!({ "id": id, "action": "approve", "note": "ok" })));
    throws(board.update(lead, &json!({ "id": goal, "action": "submit", "note": "Open it." })), r"A week of dinners we like[\s\S]*T-2: The same dinner every day");
    matches(s(&v(board.update(lead, &json!({ "id": goal, "action": "submit", "note": "Open it.", "short": "No search on the internet." })))["evidence"]), "Missing, different or odd: No search on the internet");
    matches(s(&last(&v(board.history("task:1", None, 30)), 1)["text"]), "No search on the internet");
}

#[test]
fn the_coordinator_asks_what_a_short_brief_leaves_open_before_anybody_starts() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    let brief = "Make a car game.";
    let id = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": brief, "ask": true })))["id"];
    let plan = || board.create_task(lead, &json!({ "title": "Track", "summary": "s", "body": "x", "goal": id }));
    throws(plan(), "Ask the leader first");
    throws(board.ask(lead, &json!({ "id": id, "none": "All clear." })), "too short to be clear");
    throws(board.ask(lead, &json!({ "id": id, "questions": ["How long is a race?"] })), "what you would choose");
    throws(board.ask(lead, &json!({ "id": id, "questions": ["Seen from where? | From above, or from behind"] })), "leaves it open again");
    throws(board.ask(lead, &json!({ "id": id, "questions": ["Seen from where? | From above | From behind"] })), "leaves it open again");
    v(board.ask(lead, &json!({ "id": id, "questions": ["Seen from where? | From above", "How long is a race? | I would choose: two minutes"] })));
    eq!(map(&v(board.show_task(1, false))["questions"]["list"], |q| q["choice"].clone()), json!(["From above", "Two minutes"]));
    throws(plan(), "has not answered");
    throws(board.ask(lead, &json!({ "id": id, "questions": ["Music? | None"] })), "has not answered");
    throws(board.answer(lead, &json!({ "id": id, "answers": [] })), "leader");
    throws(board.answer(&LEADER, &json!({ "id": id, "answers": ["From behind the car", " "] })), r"Still empty: How long is a race\?");
    let goal = v(board.answer(&LEADER, &json!({ "id": id, "answers": ["From behind the car", "Two minutes"] })));
    matches(s(&goal["body"]), r"Make a car game\.[\s\S]*Seen from where\? From behind the car\n- How long is a race\? Two minutes");
    eq!(goal["questions"]["answered"], true);
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), ","), r"My answers[\s\S]*Before you plan it, ask what they leave open[\s\S]*--none");
    // The first answer was not the suggestion, so the coordinator has to look at it before it plans.
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), ","), "Before I plan T-1");
    throws(plan(), r"First look at what the leader answered[\s\S]*--question[\s\S]*--none");
    throws(board.ask(lead, &json!({ "id": id, "questions": ["how long is a race | One hour"] })), r#"answered "How long is a race\?" already: "Two minutes""#);
    v(board.ask(lead, &json!({ "id": id, "questions": ["Opponents? | Three", "Does the camera turn? | Yes, slowly"] })));
    eq!(v(board.show_task(1, false))["questions"]["round"], 2);
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), ","), "2 more questions about T-1");
    throws(plan(), "has not answered");
    let second = v(board.answer(&LEADER, &json!({ "id": id, "answers": ["Three", "Never"] })));
    matches(s(&second["body"]), r"Seen from where\? From behind the car[\s\S]*follow-up questions:\n- Opponents\? Three\n- Does the camera turn\? Never");
    throws(board.ask(lead, &json!({ "id": id, "questions": ["Seen from where? | From above"] })), "already");
    throws(plan(), "First look");
    throws(board.ask(lead, &json!({ "id": id, "none": "All clear." })), "how you understood");
    let words = "Three opponents, seen from behind the car with a camera that never turns.";
    eq!(v(board.ask(lead, &json!({ "id": id, "none": words })))["questions"]["understood"], words);
    matches(&v(board.task_log(&json!({ "id": id }))).to_string(), "never turns");
    throws(plan(), r"beside every sentence[\s\S]*--leaves-out nothing");
    v(board.ask(lead, &json!({ "id": id, "leaves": ["No sound"] })));
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), ","), r"would leave this out[\s\S]*No sound");
    throws(plan(), "has not answered");
    matches(s(&v(board.answer(&LEADER, &json!({ "id": id, "answers": ["No, it needs sound"] })))["body"]), "No sound No, it needs sound");
    throws(plan(), "First look");
    v(board.ask(lead, &json!({ "id": id, "none": "Three opponents, and it has the sound of engines." })));
    v(plan());
    throws(board.ask(lead, &json!({ "id": id, "questions": ["Music? | None"] })), "over");
    let clear = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Clear", "body": "Every detail. ".repeat(20), "ask": true })));
    throws(board.ask(lead, &json!({ "id": clear["id"], "leaves": ["nothing"] })), "Ask the leader first");
    v(board.ask(lead, &json!({ "id": clear["id"], "none": "It names all of it.", "leaves": ["nothing"] })));
    v(board.create_task(lead, &json!({ "title": "Part", "summary": "s", "body": "x", "goal": clear["id"] })));
}

#[test]
fn suggestions_taken_over_as_they_stand_need_no_second_look_and_neither_do_goals_from_before_that_rule() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    let goal = || {
        let id = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Make a game.", "ask": true })))["id"];
        v(board.ask(lead, &json!({ "id": id, "questions": ["Music? | None"] })));
        id.clone()
    };
    let plan = |id: &Value| board.create_task(lead, &json!({ "title": format!("Part of {}", js::string(&id)), "summary": "s", "body": "x", "goal": id, "anyway": true }));
    let same = goal();
    v(board.answer(&LEADER, &json!({ "id": same, "answers": ["None"] })));
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), ","), "so plan it");
    v(board.ask(lead, &json!({ "id": same, "leaves": ["nothing"] })));
    v(plan(&same));
    // Later it is news, and nobody stops for it.
    v(board.ask(lead, &json!({ "id": same, "leaves": ["No phones"] })));
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), ","), r"leaves this out or limits it[\s\S]*No phones");
    v(board.create_task(lead, &json!({ "title": "Another", "summary": "s", "body": "x", "goal": same })));
    v(board.ask(lead, &json!({ "id": same, "leaves": ["No tablets"] })));
    eq!(map(&v(board.show_task(number(&same), false))["questions"]["list"], |q| q["answer"].clone()), json!(["", ""]), "both wait for one answer");
    matches(s(&v(board.answer(&LEADER, &json!({ "id": same, "answers": ["No, it needs phones", "Yes, that is all right"] })))["body"]), "No phones No, it needs phones");
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), ","), r"chose otherwise here[\s\S]*No phones[\s\S]*change the plan");
    v(board.create_task(lead, &json!({ "title": "Third", "summary": "s", "body": "x", "goal": same })));
    // A goal without questions gets them too.
    let quiet = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Quiet", "body": "x" })))["id"];
    v(board.ask(lead, &json!({ "id": quiet, "leaves": ["No sound"] })));
    v(board.create_task(lead, &json!({ "title": "Fourth", "summary": "s", "body": "x", "goal": quiet })));
    matches(s(&v(board.answer(&LEADER, &json!({ "id": quiet, "answers": ["Yes, that is all right"] })))["body"]), "No sound");
    let old = goal();
    v(board.answer(&LEADER, &json!({ "id": old, "answers": ["Loud"] })));
    throws(plan(&old), "First look");
    board.db.execute("UPDATE tasks SET questions = json_remove(questions, '$.decided', '$.before') WHERE id = ?", [number(&old)]).unwrap();
    v(board.ask(lead, &json!({ "id": old, "leaves": ["nothing"] })));
    v(plan(&old));
}

#[test]
fn after_five_rounds_the_coordinator_says_how_it_understood_the_leader_and_plans() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    let id = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Make a game.", "ask": true })))["id"];
    // A task of the leader's own does not end the time for questions.
    v(board.create_task(&LEADER, &json!({ "title": "Logo", "body": "x", "goal": id })));
    for round in 1..=5 {
        v(board.ask(lead, &json!({ "id": id, "questions": [format!("Level {}? | A forest", round)] })));
        v(board.answer(&LEADER, &json!({ "id": id, "answers": ["Something else"] })));
    }
    throws(board.ask(lead, &json!({ "id": id, "questions": ["Level 6? | A forest"] })), r"over[\s\S]*--none");
    throws(board.create_task(lead, &json!({ "title": "Track", "summary": "s", "body": "x", "goal": id })), "asked 5 times");
    v(board.ask(lead, &json!({ "id": id, "none": "Five levels, and none of them is a forest.", "leaves": ["nothing"] })));
    v(board.create_task(lead, &json!({ "title": "Track", "summary": "s", "body": "x", "goal": id })));
}

#[test]
fn a_new_vm_gets_a_name_that_no_other_board_has() {
    let team = setup();
    let board = team.board();
    let name = board.name_for_vm(&json!(""), Some("dev-a")).unwrap();
    matches(&name, "^dev-a-[a-z2-9]{5}$");
    ne!(board.name_for_vm(&json!(""), Some("dev-a")).unwrap(), name);
    matches(&board.name_for_vm(&json!(""), Some("a-very-long-name")).unwrap(), "^[a-z][a-z0-9-]{0,14}$");
    matches(&board.name_for_vm(&Value::Null, Some("9lives")).unwrap(), "^agent-");
}

#[test]
fn the_size_of_a_goal_says_how_many_agents_the_coordinator_may_take_on() {
    let board = Board::new(open_database(":memory:").unwrap());
    let lead = &board.login(s(&v(board.join(&json!({ "code": v(board.open_seat(&LEADER, &json!({ "name": "lead", "role": "coordinator" })))["code"], "thread": "t" }), None))["token"]), None).unwrap();
    throws(board.hire(lead, &json!({ "name": "dev-a" }), false), "no open goal");
    throws(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "scale": "huge" })), "quick, normal, thorough");
    let goal = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "scale": "quick" })));
    matches(s(&goal["size"]), "at most 2 agents");
    eq!(board.hire(lead, &json!({ "name": "dev-a" }), false).unwrap(), "dev-a");
    eq!(board.hire(lead, &json!({ "name": "dev-a" }), false).unwrap(), "dev-a", "it can be tried again");
    let waiting = || board.report(lead, &json!({ "as": "waiting", "note": "dev-a starts soon." }));
    throws(waiting(), "nothing to wait for");
    v(board.create_task(lead, &json!({ "title": "Doors", "summary": "It has doors.", "body": "x", "goal": goal["id"] })));
    eq!(v(waiting())["waiting"], true, "dev-a gets the task when it is there");
    eq!(board.hire(lead, &json!({ "name": "pr", "role": "pr" }), false).unwrap(), "pr");
    throws(board.hire(lead, &json!({ "name": "dev-b" }), false), "You have dev-a, pr");
    v(board.edit_task(&LEADER, &json!({ "id": goal["id"], "scale": "normal" })));
    eq!(board.hire(lead, &json!({ "name": "dev-b" }), false).unwrap(), "dev-b");
}

#[test]
fn the_leader_says_whether_the_coordinator_may_add_vms_and_how_many() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    for name in ["dev-a", "dev-b"] {
        v(board.remove_seat(&LEADER, &json!({ "name": name })));
    }
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x" })));
    let rule = |rule: Value| board.set_vm_rule(&LEADER, &rule);
    let hire = |name: &str| board.hire(lead, &json!({ "name": name }), false);
    eq!(board.vm_rule().unwrap(), json!({ "may": "yes", "most": 0 }));
    throws(board.set_vm_rule(lead, &json!({ "may": "yes" })), "[Ll]eader");
    throws(rule(json!({ "may": "yes", "most": 1.5 })), "whole number");
    rule(json!({ "may": "no" })).unwrap();
    throws(hire("ann"), "nobody can be taken on");
    rule(json!({ "may": "ask", "most": "" })).unwrap();
    eq!(hire("ann").unwrap(), "ann");
    assert!(some(&texts(&v(board.notifications())), |words| is(s(words), "wants to take on ann, who needs a VM")));
    throws(hire("ann"), "was asked for a VM for ann");
    rule(json!({ "may": "yes", "most": "1" })).unwrap();
    v(board.add_vm(&LEADER, &json!({ "name": "one", "address": "10.87.0.21" })));
    throws(hire("bob"), "allows 1 VM, and they are all there");
    eq!(board.hire(lead, &json!({ "name": "bob" }), true).unwrap(), "bob", "a place in a VM is no VM");
}

#[test]
fn alerts_stay_in_the_order_they_came_read_or_not() {
    let team = setup();
    let (board, a, b) = (team.board(), &team.a, &team.b);
    v(board.post(a, &json!({ "to": "leader", "text": "first" })));
    v(board.post(b, &json!({ "to": "leader", "text": "second" })));
    v(board.post(a, &json!({ "to": "leader", "text": "third" })));
    let order = || map(&v(board.notifications()), |n| n["text"].clone());
    eq!(order(), json!(["third", "second", "first"]));
    board.mark_read(v(board.notifications())[0]["place"].as_str()).unwrap();
    eq!(map(&v(board.notifications()), |n| n["unread"].clone()), json!([false, true, false]));
    eq!(order(), json!(["third", "second", "first"]));
    for i in 0..45 {
        v(board.post(a, &json!({ "to": "leader", "text": format!("later {}", i) })));
    }
    board.mark_read(v(board.notifications())[0]["place"].as_str()).unwrap();
    eq!(count(&order()), 41);
    eq!(last(&order(), 1), "second", "an old unread one stays");
}

#[test]
fn the_leader_chooses_the_model_of_a_new_agent_before_it_starts() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.open_seat(&LEADER, &json!({ "name": "nova", "choices": { "model": "small", "thinking": "" } })));
    eq!(v(board.agent_of("nova"))["own"], json!({ "model": "small" }));
    throws(board.open_seat(&LEADER, &json!({ "name": "luna", "choices": { "mode": "ask" } })), r#"no choice "mode""#);
    v(board.open_seat(lead, &json!({ "name": "comet", "choices": { "model": "small" } })));
    eq!(v(board.agent_of("comet"))["own"], json!({}));
}

#[test]
fn a_coordinator_hears_who_is_free_before_it_may_wait() {
    let team = housed();
    let board = team.board();
    let lead = json!({ "name": "lead", "role": "coordinator" });
    v(board.create_task(&LEADER, &json!({ "title": "Skeleton", "body": "x", "assignee": "dev-a" })));
    v(board.create_task(&LEADER, &json!({ "title": "World", "body": "x", "depends_on": ["T-1"] })));
    v(board.update(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-1", "action": "claim" })));
    team.pass(1);
    let wait = || board.report(&actor(&lead), &json!({ "as": "waiting", "note": "For T-1.", "looked": "All of it." }));
    throws(wait(), "dev-b has nothing to do.*T-2 cannot start yet, so cut off from them");
    // Something always changes in a team at work. It was asked, it looked, and that is enough.
    team.pass(1);
    v(board.create_task(&LEADER, &json!({ "title": "Police", "body": "x", "depends_on": ["T-2"] })));
    v(wait());
    eq!(v(board.resting("lead")), "For T-1.");
}

#[test]
fn the_task_of_a_developer_who_is_off_duty_goes_to_somebody_who_works() {
    let team = housed();
    let board = team.board();
    let a = Actor::new("dev-a", "dev");
    v(board.create_task(&LEADER, &json!({ "title": "Road", "body": "x", "assignee": "dev-a" })));
    v(board.create_task(&LEADER, &json!({ "title": "Sky", "body": "x", "assignee": "dev-a" })));
    v(board.update(&a, &json!({ "id": "T-1", "action": "claim" })));
    let duty = |seat: &str, duty: &str| v(board.set_duty(&LEADER, &json!({ "seat": seat, "duty": duty })));
    duty("dev-a", "off");
    team.pass(9);
    board.pass_on_work().unwrap();
    eq!(v(board.current("dev-a"))["id"], 1, "a short break changes nothing");
    duty("dev-b", "off");
    team.pass(2);
    board.pass_on_work().unwrap();
    eq!(v(board.current("dev-a"))["id"], 1, "nor does a stop of everybody");
    duty("dev-b", "on");
    board.pass_on_work().unwrap();
    eq!(v(board.current("dev-a")), Value::Null);
    team.pass(1);
    board.offer_tasks().unwrap();
    eq!(sorted(&map(&v(board.tasks(false)), |t| json!([t["id"], t["status"], t["assignee"]]))), json!([["T-1", "open", "dev-b"], ["T-2", "open", null]]));
    matches(&join(&texts(&v(board.history("task:1", None, 30))), " "), r"dev-a is off duty, so T-1 is free[^\n]*pushed is on the branch");
}

#[test]
fn the_coordinator_hears_what_a_stopped_member_leaves_behind() {
    let team = housed();
    let board = team.board();
    v(board.create_task(&LEADER, &json!({ "title": "Road", "body": "x", "assignee": "dev-a" })));
    v(board.create_task(&LEADER, &json!({ "title": "Sky", "body": "x", "assignee": "dev-a" })));
    v(board.update(&Actor::new("dev-a", "dev"), &json!({ "id": "T-1", "action": "claim" })));
    let duty = |seat: &str, duty: &str| v(board.set_duty(&LEADER, &json!({ "seat": seat, "duty": duty })));
    let told = || {
        board.pass_on_work().unwrap();
        filter(&v(board.history("dm:lead+leader", None, 50)), |m| is(s(&m["text"]), "stopped dev-"))
    };
    duty("dev-a", "off");
    eq!(count(&told()), 0, "it may only be a moment");
    duty("dev-a", "on");
    team.pass(2);
    eq!(count(&told()), 0);
    duty("dev-a", "off");
    team.pass(2);
    let said = told();
    eq!(count(&said), 1);
    matches(s(&said[0]["text"]), r"^The leader stopped dev-a on purpose. Nothing is wrong with it, so do not restart it. It has:\n- T-1 Road: begun, [^\n]*branch \S+\n- T-2 Sky: not begun\nIf dev-a is not back 10 minutes[^\n]*assign T-1 --to NAME");
    team.pass(1);
    eq!(count(&told()), 1, "once is enough");
    let lead = Actor::new("lead", "coordinator");
    throws(board.restarted(&lead, &json!({ "seat": "dev-a" })), "Not restarted. The leader stopped dev-a on purpose");
    throws(board.set_duty(&lead, &json!({ "seat": "dev-a", "duty": "on" })), "only the leader starts it again");
    matches(s(&v(board.check(&lead, &json!({ "seat": "dev-a" }), None))["advice"]), "stopped it on purpose");
    // Who does nothing leaves nothing behind.
    duty("dev-b", "off");
    team.pass(2);
    eq!(count(&told()), 1);
    duty("dev-b", "on");
    // It can give a task on at once, also right after the last words of the one that stopped.
    v(board.update(&lead, &json!({ "id": "T-1", "action": "assign", "to": "dev-b" })));
    eq!(v(board.show_task(1, false))["assignee"], "dev-b");
}

#[test]
fn what_a_stopped_reviewer_was_making_itself_goes_to_somebody_else_too() {
    let team = housed();
    let board = team.board();
    v(board.place_seat(&Actor::new("lead", "coordinator"), &json!({ "name": "dev-a", "role": "pr" })));
    v(board.create_task(&LEADER, &json!({ "title": "Road", "body": "x", "assignee": "dev-a" })));
    v(board.update(&Actor::new("dev-a", "pr"), &json!({ "id": "T-1", "action": "claim" })));
    team.pass(20);
    board.pass_on_work().unwrap();
    eq!(v(board.show_task(1, false))["owner"], "dev-a", "it finishes that first");
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    team.pass(11);
    board.pass_on_work().unwrap();
    eq!(v(board.show_task(1, false))["owner"], Value::Null);
    matches(&join(&texts(&v(board.history("task:1", None, 30))), " "), "dev-a is off duty, so T-1 is free");
}

#[test]
fn an_agent_whose_plan_is_used_up_is_woken_after_the_reset_and_heard_of_once() {
    let team = housed();
    let board = team.board();
    let runs = runs(json!({}));
    v(board.create_task(&LEADER, &json!({ "title": "Road", "body": "x", "assignee": "dev-a" })));
    v(board.update(&team.a, &json!({ "id": "T-1", "action": "claim" })));
    let alert = || v(board.seat("dev-a"))["alert"].clone();
    let told = || count(&filter(&v(board.history("#alerts", None, 30)), |m| is(s(&m["text"]), "used up")));
    let at = |minutes: i64| agent_comms::js::iso(board.now() + minutes * 60_000);
    let clock = |at: &str| {
        let hour: u32 = at[11..13].parse().unwrap();
        format!("{}:{}{}", (hour + 11) % 12 + 1, &at[14..16], if hour < 12 { "am" } else { "pm" })
    };
    let limit = |minutes: i64| format!("You've hit your 5-hour limit · resets {} (UTC)", clock(&at(minutes)));
    board.used_up("dev-a", &limit(60)).unwrap();
    matches(s(&alert()), &format!("^it used up its plan until {} UTC$", &at(61)[11..16]));
    let woken = |runs: &Runs| runs.sent().iter().filter(|text| text.starts_with("dev-a: ")).count();
    team.pass(30);
    wake_round(&team.shared, &runs, &options()).unwrap();
    assert_eq!(woken(&runs), 0, "it is still out");
    team.pass(32);
    wake_round(&team.shared, &runs, &options()).unwrap();
    assert_eq!(woken(&runs), 1);
    // The limit was not over after all, and nobody can read when it is. That is not news.
    board.used_up("dev-a", "You've hit your weekly limit · resets Jan 9, 5am (UTC)").unwrap();
    matches(s(&alert()), "tries again every half hour");
    team.pass(31);
    wake_round(&team.shared, &runs, &options()).unwrap();
    assert_eq!(woken(&runs), 2);
    eq!(told(), 1);
    // Another program has a plan of its own.
    board.used_up("dev-a", &limit(60)).unwrap();
    v(board.set_program(&LEADER, &json!({ "seat": "dev-a", "program": "claude" })));
    eq!(alert(), Value::Null);
}

#[test]
fn a_used_up_plan_that_an_older_board_wrote_as_a_failed_turn_is_tried_again() {
    let team = housed();
    let board = team.board();
    let runs = runs(json!({}));
    board.raise("dev-a", "its last turn failed (You've hit your 5-hour limit · resets 5:10am (UTC))", "").unwrap();
    board.raise("dev-b", "its last turn failed (the model is gone)", "").unwrap();
    wake_round(&team.shared, &runs, &options()).unwrap();
    eq!(v(board.seat("dev-a"))["alert"], Value::Null);
    matches(s(&v(board.seat("dev-b"))["alert"]), "the model is gone");
}

#[test]
fn work_of_an_agent_whose_plan_is_used_up_goes_to_somebody_who_is_free() {
    let team = housed();
    let board = team.board();
    v(board.save_project(&LEADER, &json!({ "name": "Game", "about": "x", "target": "https://github.com/me/game" })));
    for title in ["Road", "Sky"] {
        v(board.create_task(&LEADER, &json!({ "title": title, "body": "x", "assignee": "dev-a", "project": "P-1" })));
    }
    v(board.update(&team.a, &json!({ "id": "T-1", "action": "claim" })));
    let limit = "You've hit your usage limit.";
    let fails = Runs { push_work: Some(Box::new(|_| Err(agent_comms::error::Error::Other("no way in".into())))), ..runs(json!({})) };
    board.used_up("dev-a", limit).unwrap();
    wake_round(&team.shared, &fails, &options()).unwrap();
    // What it had not begun is free at once.
    let sky = || filter(&v(board.tasks(false)), |t| t["id"] == "T-2")[0].clone();
    assert_ne!(sky()["assignee"], "dev-a");
    team.pass(3);
    wake_round(&team.shared, &fails, &options()).unwrap();
    eq!(sky()["assignee"], "dev-b");
    assert_eq!(v(board.current("dev-a"))["id"], 1, "dev-b has something to do");
    v(board.update(&team.b, &json!({ "id": "T-2", "action": "claim" })));
    v(board.update(&team.b, &json!({ "id": "T-2", "action": "done", "note": "It is there already." })));
    // Now dev-b is free. What cannot be pushed stays.
    wake_round(&team.shared, &fails, &options()).unwrap();
    assert_eq!(v(board.current("dev-a"))["id"], 1);
    let pushed = Arc::new(Mutex::new(Vec::new()));
    let seen = pushed.clone();
    let works = Runs { push_work: Some(Box::new(move |work| { seen.lock().push(format!("{} {} {}", work.vm, work.folder, work.branch)); Ok(()) })), ..runs(json!({})) };
    wake_round(&team.shared, &works, &options()).unwrap();
    eq!(pushed.lock().len(), 0, "not again and again");
    board.used_up("dev-a", limit).unwrap();
    team.pass(29);
    board.used_up("dev-a", limit).unwrap();
    team.pass(2);
    wake_round(&team.shared, &works, &options()).unwrap();
    eq!(pushed.lock().len(), 1);
    matches(&pushed.lock()[0], "^agent-2 game T-1-road$");
    eq!(v(board.current("dev-a")), Value::Null);
    matches(&join(&texts(&v(board.history("task:1", None, 30))), " "), "dev-a used up its plan for now, so T-1 is free[^\n]*pushed is on the branch");
    team.pass(3);
    board.offer_tasks().unwrap();
    v(board.update(&team.b, &json!({ "id": "T-1", "action": "claim" })));
}

#[test]
fn another_reviewer_merges_when_neither_the_author_nor_the_reviewer_can() {
    let team = setup();
    let (board, a) = (team.board(), &team.a);
    let rev = &team.enter("rev", "reviewer");
    let two = &team.enter("two", "reviewer");
    for (i, seat) in ["dev-a", "rev", "two"].iter().enumerate() {
        let vm = format!("agent-{}", i + 1);
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", 11 + i) })));
        let code = v(board.set_vm(&LEADER, &json!({ "seat": seat, "vm": vm })))["code"].clone();
        board.note_vm(&vm, "ready", "").unwrap();
        v(board.join(&json!({ "code": code, "thread": "vibe" }), Some(&vm)));
    }
    let link = "https://github.com/me/game/pull/1";
    v(board.create_task(&team.lead, &json!({ "title": "Rain", "summary": "s", "body": "x", "target": "https://github.com/me/game" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": "T-1", "link": link })));
    let first = s(&v(board.show_task(1, false))["reviewer"]).to_string();
    let (one, other) = if first == "two" { (two, rev) } else { (rev, two) };
    v(board.update(one, &json!({ "id": "T-1", "action": "approve", "note": "It rains." })));
    let merger = || s(&v(board.show_task(1, false))["merger"]).to_string();
    assert_eq!(merger(), "dev-a");
    board.used_up("dev-a", "You've hit your usage limit.").unwrap();
    assert_eq!(merger(), one.name);
    board.used_up(&one.name, "You've hit your usage limit.").unwrap();
    assert_eq!(merger(), other.name);
    v(board.update(other, &json!({ "id": "T-1", "action": "done", "link": link })));
}

#[test]
fn work_that_is_sent_back_to_somebody_who_only_reviews_now_goes_to_a_developer() {
    let team = housed();
    let board = team.board();
    let (a, b) = (Actor::new("dev-a", "dev"), Actor::new("dev-b", "dev"));
    for title in ["Road", "Sky"] {
        v(board.create_task(&LEADER, &json!({ "title": title, "body": "x", "assignee": "dev-a" })));
    }
    v(board.update(&a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(&a, &json!({ "id": "T-1", "done": "all", "next": "review" })));
    v(board.update(&a, &json!({ "id": "T-1", "action": "submit", "note": "It is done and works.", "branch": "t-1", "commit": "abcdef1", "pushed": true, "tests": "none: x" })));
    v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-a", "works": just(&[2]) })));
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "reject", "note": "The road ends in the grass." })));
    eq!(v(board.current("dev-a"))["id"], 1);
    board.pass_on_work().unwrap();
    eq!(v(board.current("dev-a")), Value::Null);
    let said = || join(&texts(&v(board.history("task:1", None, 30))), " ");
    matches(&said(), r"dev-a only reviews now, so T-1 is free[^\n]*pushed is on the branch");
    lacks(&said(), "mark it");
    team.pass(1);
    board.offer_tasks().unwrap();
    v(board.update(&b, &json!({ "id": "T-1", "action": "claim" })));

    // A change of the role alone does the same. With nobody left for ordinary coding, it needs a mark.
    v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-a", "works": just(&[4]) })));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-b", "role": "pr" })));
    board.pass_on_work().unwrap();
    eq!(v(board.current("dev-b")), Value::Null);
    matches(&said(), "dev-b only reviews now, so T-1 is free[^\n]*edit T-1 --for hard --why");
}

#[test]
fn a_task_goes_only_to_who_does_its_kind_of_work() {
    let team = housed();
    let board = team.board();
    let (lead, a, b) = (&Actor::new("lead", "coordinator"), &Actor::new("dev-a", "dev"), &Actor::new("dev-b", "dev"));
    let car = |more: Value| board.create_task(lead, &merge(&[&json!({ "title": "Car", "summary": "A car that looks real.", "body": "x" }), &more]));
    let tick = |actor: &Actor, scope: &str, target: &str, works: Value| board.set_works(actor, &json!({ "scope": scope, "target": target, "program": "vibe", "works": works }));
    let does = |name: &str| board.does(&board.seat(name).unwrap()).unwrap();
    throws(tick(lead, "agent", "dev-a", just(&[4])), "leader");
    eq!(does("dev-a"), [1, 2, 4, 5, 6], "a built-in role does everything until the leader chooses");
    v(board.create_task(&LEADER, &json!({ "title": "Menu", "body": "x", "assignee": "dev-a" })));
    v(tick(&LEADER, "agent", "dev-a", just(&[4])));
    v(tick(&LEADER, "role", "dev", json!([1, 2, 5])));
    eq!(v(board.tasks(false))[0]["assignee"], Value::Null, "what it did not begin goes to somebody else");
    let news = join(&texts(&v(board.history("#announcements", None, 30))), " ");
    matches(&news, "- dev-a: Hard tasks[^-]*mark those[^\n]*--for hard --why");
    matches(&news, "- dev-b: Coding, Reviews and 3D tasks");
    matches(&board.role_text("lead").unwrap(), "- --for hard: dev-a\n- --for 3d: dev-b");
    matches(&board.role_text("dev-a").unwrap(), "## Hard tasks\n\nFind out first");
    lacks(&board.role_text("dev-b").unwrap(), "## Hard tasks");
    throws(car(json!({ "work": "hard" })), "why");
    throws(car(json!({ "work": "music", "work_why": "x" })), "There is: Hard tasks, 3D tasks");
    v(car(json!({ "work": "hard", "work_why": "Shapes" })));
    throws(board.update(a, &json!({ "id": "T-1", "action": "claim" })), "dev-a does only Hard tasks[^\n]*edit T-1 --for hard");
    throws(board.update(b, &json!({ "id": "T-2", "action": "claim" })), "waits for dev-a");
    throws(board.update(lead, &json!({ "id": "T-2", "action": "assign", "to": "dev-b" })), "waits for dev-a");
    throws(board.place_seat(lead, &json!({ "name": "dev-a", "role": "pr" })), "role stays");
    team.pass(1);
    board.offer_tasks().unwrap();
    let given = |id: &str| find(&v(board.tasks(false)), |t| t["id"] == id)["assignee"].clone();
    eq!([given("T-1"), given("T-2")], ["dev-b", "dev-a"]);
    v(board.edit_task(&LEADER, &json!({ "id": "T-2", "work": "" })));
    eq!(given("T-2"), Value::Null, "without the mark it is for the others");

    // With nobody there for it, it waits, and the leader and the coordinator hear it once.
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-a", "duty": "off" })));
    v(board.edit_task(&LEADER, &json!({ "id": "T-2", "work": "hard" })));
    throws(board.update(b, &json!({ "id": "T-2", "action": "claim" })), "waits for somebody who does that");
    team.pass(1);
    board.offer_tasks().unwrap();
    board.offer_tasks().unwrap();
    let said = texts(&v(board.history("task:2", None, 30)));
    eq!(join(&said, " ").matches("nobody who is on duty does Hard tasks").count(), 1);
    eq!(given("T-2"), Value::Null);
}

#[test]
fn a_saved_setup_gives_everybody_back_what_they_had() {
    let team = housed();
    let board = team.board();
    let row = |name: &str| {
        let s = board.seat(name).unwrap();
        (s.role_name, s.reports_to, s.duty, s.program, board.agent_of(name).unwrap().own, s.works)
    };
    let changes = |n: usize| -> Vec<String> { board.lineups().unwrap()[n]["changes"].as_array().unwrap().iter().map(|c| format!("{} {}", c["who"].as_str().unwrap(), c["field"].as_str().unwrap())).collect() };
    let works = |scope: &str, target: &str, works: Value| v(board.set_works(&LEADER, &json!({ "scope": scope, "target": target, "program": "vibe", "works": works })));
    let save = |input: Value| board.save_lineup(&LEADER, &input);
    let switch = |id: &Value| board.use_lineup(&LEADER, &json!({ "id": id }));
    board.set_choice("dev-a", "model", "large").unwrap();
    works("agent", "dev-a", just(&[1, 4]));
    works("model", "large", json!({ "4": "no" }));
    let id = v(save(json!({ "name": "Builders" })))["id"].clone();
    assert_eq!(changes(0), Vec::<String>::new());
    throws(save(json!({ "name": "builders" })), "has this name");
    throws(board.save_lineup(&Actor::new("lead", "coordinator"), &json!({ "name": "x" })), "Only the leader");
    let before = (row("dev-a"), row("dev-b"));
    // Another team: dev-a reviews on another program, dev-b is off, and both roles and models are ticked differently.
    v(board.set_program(&LEADER, &json!({ "seat": "dev-a", "program": "claude", "choices": { "model": "opus" } })));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-a", "role": "reviewer" })));
    v(board.set_duty(&LEADER, &json!({ "seat": "dev-b", "duty": "off" })));
    works("role", "dev", json!([1]));
    works("model", "large", Value::Null);
    let other = v(save(json!({ "name": "Reviews" })))["id"].clone();
    assert_eq!(changes(0), ["dev-a role", "dev-a program", "dev-a model", "dev-a works", "dev-b duty", "2 works", "large works"]);
    board.set_session("dev-a", "s-1", "").unwrap();
    assert_eq!(switch(&id).unwrap(), json!({ "on": ["dev-b"] }));
    // Its program changes later, when its turn is over. That counts as done already.
    assert_eq!(changes(0), Vec::<String>::new());
    eq!((board.seat("dev-a").unwrap().program, board.agent_of("dev-a").unwrap().session), ("claude".to_string(), Some("s-1".to_string())));
    let mut next: Value = serde_json::from_str(&board.seat("dev-a").unwrap().next.unwrap()).unwrap();
    assert_eq!(next, json!({ "program": "vibe", "choices": { "model": "large" } }));
    next["seat"] = json!("dev-a");
    v(board.set_program(&LEADER, &next));
    eq!((board.seat("dev-a").unwrap().next, board.agent_of("dev-a").unwrap().session), (None::<String>, None::<String>));
    assert_eq!((row("dev-a"), row("dev-b")), before);
    // Staying on the program takes the change back.
    v(switch(&other));
    assert!(!board.set_program(&LEADER, &json!({ "seat": "dev-a", "program": "vibe" })).unwrap());
    eq!(board.seat("dev-a").unwrap().next, None::<String>);
    v(switch(&id));
    // A new name goes along. Who joined later stays, also when its boss is no coordinator any more, and who left is left out.
    v(board.rename_seat(&LEADER, &json!({ "name": "dev-b", "to": "robin" })));
    assert_eq!(changes(0), Vec::<String>::new());
    v(board.place_seat(&LEADER, &json!({ "name": "dev-a", "role": "coordinator" })));
    v(board.open_seat(&LEADER, &json!({ "name": "late", "reports_to": "dev-a" })));
    v(board.remove_seat(&LEADER, &json!({ "name": "robin" })));
    let saved = board.lineups().unwrap().remove(0);
    assert_eq!((&saved["gone"], &saved["joined"]), (&json!(["robin"]), &json!(["late"])));
    v(switch(&id));
    eq!((board.seat("dev-a").unwrap().role, board.seat("late").unwrap().reports_to), ("dev".to_string(), None::<String>));
    v(save(json!({ "id": id, "now": true })));
    v(save(json!({ "id": id, "name": "Makers" })));
    let saved = board.lineups().unwrap().remove(0);
    assert_eq!((&saved["name"], &saved["gone"]), (&json!("Makers"), &json!([])));
    v(board.delete_lineup(&LEADER, &json!({ "id": id })));
    throws(switch(&id), "no such setup");
}

#[test]
fn an_exception_of_an_agent_goes_before_one_of_its_model_and_that_before_the_role() {
    let team = housed();
    let board = team.board();
    let lead = &Actor::new("lead", "coordinator");
    let set = |scope: &str, target: &str, works: Value| board.set_works(&LEADER, &json!({ "scope": scope, "target": target, "program": "vibe", "works": works }));
    let how = |name: &str| -> Vec<String> { board.works_of(&board.seat(name).unwrap()).unwrap().iter().map(|one| format!("{} {} {}", one.id, one.value, one.from)).collect() };
    let does = |name: &str| board.does(&board.seat(name).unwrap()).unwrap();
    let role = |name: &str| board.seat(name).unwrap().role;
    v(set("role", "dev", json!([1, 4])));
    assert_eq!(how("dev-a"), ["1 yes role", "2 no role", "3 no role", "4 yes role", "5 no role", "6 no role"]);
    v(set("model", "small", json!({ "4": "no", "5": "yes" })));
    assert_eq!(does("dev-a"), [1, 4], "it runs on another model");
    board.note_model("dev-a", "small").unwrap();
    assert_eq!(how("dev-a"), ["1 yes role", "2 no role", "3 no role", "4 no model", "5 yes model", "6 no role"]);
    board.set_choice("dev-a", "model", "large").unwrap();
    assert_eq!(does("dev-a"), [1, 4], "what is chosen goes before what it ran on last");
    board.set_choice("dev-a", "model", "").unwrap();
    v(set("agent", "dev-a", json!({ "4": "first" })));
    assert_eq!(how("dev-a"), ["1 yes role", "2 no role", "3 no role", "4 first agent", "5 yes model", "6 no role"]);
    // What the role does later still counts wherever there is no exception.
    v(set("role", "dev", json!([1, 4, 6])));
    assert_eq!(how("dev-a")[3..], ["4 first agent", "5 yes model", "6 yes role"]);
    v(set("agent", "dev-a", Value::Null));
    assert_eq!(how("dev-a")[3], "4 no model");
    // The role follows what is left, also with a model.
    v(set("model", "small", json!({ "1": "no", "2": "yes", "4": "no" })));
    assert_eq!([role("dev-a"), role("dev-b")], ["pr", "dev"]);
    v(set("model", "small", json!({})));
    eq!((role("dev-a"), board.seat("dev-a").unwrap().home_role), ("dev".to_string(), None::<i64>));
    throws(set("agent", "dev-a", json!({ "1": "no", "4": "no" })), "nothing is left that dev-a can do");
    eq!(board.seat("dev-a").unwrap().works, None::<String>);
    throws(set("agent", "dev-a", json!({ "1": "maybe" })), "yes, no or first");
    throws(set("agent", "dev-a", json!([1])), "no such kind");
    throws(set("agent", "dev-a", json!({ "2": "first" })), "no kind of task");
    throws(set("agent", "dev-a", json!({ "3": "yes" })), "Give it the role Coordinator");
    throws(set("agent", "lead", json!({ "1": "yes" })), "checks their own plan");
    throws(set("role", "coordinator", json!([6, 1])), "plans, and does no tasks");
    throws(set("role", "dev", json!([2])), "leave Coding");
    throws(set("role", "dev", json!([])), "leave Coding");
    throws(set("role", "reviewer", json!([1])), "leave Reviews");
    throws(set("role", "reviewer", json!([2, 3])), "does not plan");

    // The coordinator lends it to the reviews. It comes back to what it was.
    v(set("role", "dev", json!([1, 2])));
    v(board.place_seat(lead, &json!({ "name": "dev-b", "role": "pr" })));
    eq!((role("dev-b"), board.seat("dev-b").unwrap().home_role, does("dev-b")), ("pr".to_string(), Some(2), vec![1, 2]));
    v(set("role", "dev", json!([1])));
    eq!(role("dev-b"), "dev");
    throws(board.place_seat(lead, &json!({ "name": "dev-b", "role": "pr" })), "its role stays");
    // Another role ends its exceptions.
    v(set("agent", "dev-b", json!({ "5": "first" })));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-b", "role": "reviewer" })));
    eq!((role("dev-b"), board.seat("dev-b").unwrap().works), ("pr".to_string(), None::<String>));
}

#[test]
fn the_leader_sees_a_role_that_is_only_for_now_takes_it_back_and_may_keep_it() {
    let team = housed();
    let (board, lead) = (team.board(), &team.lead);
    let seat = || board.seat("dev-a").unwrap();
    let place = |actor: &Actor, more: Value| board.place_seat(actor, &merge(&[&json!({ "name": "dev-a" }), &more]));
    v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-a", "works": { "5": "first" } })));
    eq!(board.lent(&seat()).unwrap(), Value::Null);
    v(place(lead, json!({ "role": "pr" })));
    eq!((seat().role, seat().home_role), ("pr".to_string(), Some(2)));
    eq!(board.lent(&seat()).unwrap()["by"], "lead");
    // Another change of the leader leaves it as it is.
    v(place(&LEADER, json!({ "reports_to": "lead" })));
    eq!((seat().role, seat().home_role), ("pr".to_string(), Some(2)));
    v(place(&LEADER, json!({ "role": "2" })));
    eq!((seat().role, seat().home_role), ("dev".to_string(), None::<i64>));
    assert!(seat().works.is_some(), "it got its own role back, so its exceptions stay");
    v(place(lead, json!({ "role": "pr" })));

    throws(place(lead, json!({ "fixed": true })), "Only the leader decides whose role stays");
    v(place(&LEADER, json!({ "fixed": true })));
    eq!((seat().role, seat().home_role, seat().role_fixed), ("dev".to_string(), None::<i64>, 1));
    throws(place(lead, json!({ "role": "pr" })), "The leader keeps dev-a as Developer|The leader keeps dev-a as Coder");
    matches(&join(&v(board.briefing("lead"))["team"], ", "), "dev-a [^,]*, and the leader keeps it that");
    v(place(&LEADER, json!({ "role": "pr" })));
    eq!((seat().role, seat().role_fixed), ("pr".to_string(), 1), "the leader still may");
    v(place(&LEADER, json!({ "role": "2", "fixed": false })));
    v(place(lead, json!({ "role": "pr" })));
}

#[test]
fn who_does_a_kind_of_work_first_gets_such_tasks_before_the_others() {
    let team = housed();
    let board = team.board();
    let lead = &Actor::new("lead", "coordinator");
    v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-b", "works": { "5": "first" } })));
    matches(&board.role_text("lead").unwrap(), "- --for 3d: dev-b first, then dev-a$");
    for n in [1, 2] {
        v(board.create_task(lead, &json!({ "title": format!("Car {n}"), "summary": "A car.", "body": "x", "work": "3d", "work_why": "Shapes" })));
    }
    team.pass(1);
    board.offer_tasks().unwrap();
    eq!(["T-1", "T-2"].map(|id| find(&v(board.tasks(false)), |t| t["id"] == id)["assignee"].clone()), ["dev-b", "dev-a"], "the others take what is left, so that nothing waits");
}

#[test]
fn the_leader_makes_kinds_of_work_with_a_text_of_their_own() {
    let team = housed();
    let board = team.board();
    let lead = &Actor::new("lead", "coordinator");
    throws(board.save_work_kind(lead, &json!({ "name": "Sound" })), "leader");
    let id = v(board.save_work_kind(&LEADER, &json!({ "name": "Sound", "text": "Listen to it." })))["id"].clone();
    throws(board.save_work_kind(&LEADER, &json!({ "name": "sound" })), "has this name");
    throws(board.save_work_kind(&LEADER, &json!({ "name": "hard" })), "has this name");
    matches(&board.role_text("lead").unwrap(), "--for \"Sound\": nobody does this now");
    v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-a", "works": just(&[1, id.as_i64().unwrap()]) })));
    matches(&board.role_text("dev-a").unwrap(), "## Sound\n\nListen to it");
    v(board.create_task(lead, &json!({ "title": "Horn", "summary": "It honks.", "body": "x", "work": "sound", "work_why": "It is a sound." })));
    v(board.save_work_kind(&LEADER, &json!({ "id": id, "name": "Sound and music", "text": "Listen twice." })));
    eq!(v(board.show_task(1, false))["marked_for"], "Sound and music");
    matches(&board.role_text("dev-a").unwrap(), "Listen twice");
    throws(board.delete_work_kind(&LEADER, &json!({ "id": id })), "T-1 is marked");
    throws(board.delete_work_kind(&LEADER, &json!({ "id": 4 })), "stays");
    // The names of those that every board has stay. Their text can change.
    eq!(v(board.save_work_kind(&LEADER, &json!({ "id": 4, "name": "Other", "text": "Think." })))["name"], "Hard tasks");
    v(board.edit_task(lead, &json!({ "id": "T-1", "work": "none" })));
    v(board.set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-b", "works": { (id.to_string()): "yes" } })));
    v(board.delete_work_kind(&LEADER, &json!({ "id": id })));
    eq!(board.does(&board.seat("dev-a").unwrap()).unwrap(), [1]);
    eq!(board.does(&board.seat("dev-b").unwrap()).unwrap(), [1, 2, 4, 5, 6], "what is left still counts");
}

#[test]
fn a_large_answer_asks_the_database_each_thing_once_and_says_the_same() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    for title in ["Road", "Sky", "Sea"] {
        v(board.create_task(&LEADER, &json!({ "title": title, "body": "x" })));
    }
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    let look = || json!([v(board.tasks(false)), map(&v(board.seats()), |s| { let name = s["name"].as_str().unwrap(); json!([v(board.idle(name)), v(board.resting(name)), v(board.reviewing(name))]) })]);
    eq!(board.reading(look), look());
    board.reading(|| {
        eq!(count(&v(board.tasks(false))), 3);
        // Something else changes it behind its back, so this shows that nothing is asked twice.
        board.db.execute("UPDATE tasks SET title = 'Hill' WHERE id = 2", []).unwrap();
        eq!(v(board.show_task(2, false))["title"], "Sky");
        v(board.create_task(&LEADER, &json!({ "title": "Moon", "body": "x" })));
        eq!(count(&v(board.tasks(false))), 4, "a change is seen at once");
        eq!(v(board.show_task(2, false))["title"], "Hill");
    });
    board.db.execute("UPDATE tasks SET title = 'Lake' WHERE id = 2", []).unwrap();
    eq!(v(board.show_task(2, false))["title"], "Lake", "nothing is kept afterwards");
}

#[test]
fn a_task_stays_with_who_is_at_work_on_it() {
    let team = housed();
    let board = team.board();
    let lead = json!({ "name": "lead", "role": "coordinator" });
    v(board.create_task(&actor(&lead), &json!({ "title": "Intro", "body": "x", "summary": "s", "assignee": "dev-a" })));
    v(board.update(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-1", "action": "claim" })));
    board.add_output("dev-a", &Piece { kind: "tool", key: Some("k"), title: Some("bash: ls"), text: "", ..Piece::default() }).unwrap();
    let move_ = |to: &Value| board.update(&actor(&lead), &json!({ "id": "T-1", "action": "assign", "to": to }));
    throws(move_(&json!("dev-b")), "dev-a works on T-1 right now");
    team.pass(6);
    v(move_(&json!("dev-b")));
    eq!(v(board.show_task(1, false))["assignee"], "dev-b", "who went quiet can lose it");
}

#[test]
fn the_leader_sees_why_a_member_does_nothing() {
    let team = housed();
    let board = team.board();
    let why = |name: &Value| v(board.idle(s(&name)))["why"].clone();
    matches(s(&why(&json!("dev-a"))), "No task is left");
    v(board.create_task(&LEADER, &json!({ "title": "Skeleton", "body": "x", "assignee": "dev-a" })));
    v(board.create_task(&LEADER, &json!({ "title": "World", "body": "x", "depends_on": ["T-1"] })));
    v(board.create_task(&LEADER, &json!({ "title": "Police", "body": "x", "depends_on": ["T-2"] })));
    matches(s(&why(&json!("dev-a"))), "T-1 can start");
    v(board.update(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-1", "action": "claim" })));
    eq!(v(board.idle("dev-a")), Value::Null);
    eq!(v(board.idle("dev-b")), json!({ "waits": true, "why": "T-2, T-3 cannot start before T-1 (dev-a works on it)." }));
    matches(s(&why(&json!("lead"))), "works on T-1");
    eq!(v(board.idle("lead"))["waits"], false, "it handed out everything, so there is nothing it waits for");
    v(board.save(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(board.update(&actor(&json!({ "name": "dev-a", "role": "dev" })), &json!({ "id": "T-1", "action": "submit", "note": "ok" })));
    matches(s(&why(&json!("dev-a"))), "cannot start before T-1.* It handed in T-1");
}

#[test]
fn a_coordinator_is_asked_for_work_only_for_what_is_still_open() {
    let team = housed();
    let board = team.board();
    let lead = json!({ "name": "lead", "role": "coordinator" });
    let clear = || {
        v(board.inbox(&actor(&lead)));
        v(board.inbox(&actor(&lead)));
    };
    let asked = || {
        team.pass(1);
        board.ask_for_work().unwrap();
        let words = join(&texts(&v(board.inbox(&actor(&lead)))["messages"]), ",");
        clear();
        words
    };
    v(board.save_project(&LEADER, &json!({ "name": "Golf", "about": "make a golf game" })));
    v(board.save_project(&LEADER, &json!({ "name": "Car", "about": "make a car game" })));
    let old = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Golf", "body": "make a golf game", "project": "Golf" })));
    let goal = v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Car", "body": "make a car game", "project": "Car" })));
    v(board.update(&LEADER, &json!({ "id": old["id"], "action": "done" })));
    clear();
    let words = asked();
    matches(&words, "make a car game");
    lacks(&words, "(?i)golf");
    v(board.update(&LEADER, &json!({ "id": goal["id"], "action": "done" })));
    clear();
    eq!(asked(), "", "everything is finished");
}

#[test]
fn the_leader_sees_the_first_version_and_the_last_review_stands_beside_what_was_asked() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let link = "https://github.com/me/game/pull/1";
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let leader = || join(&texts(&v(board.read(&LEADER, &json!({ "id": "task:1" })))["messages"]), "\n");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "It must look like a real road.", "target": "https://github.com/me/game" })));
    for title in list(&json!(["Plain", "Fine"])) {
        v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": title, "body": "x" })));
    }
    let make = |id: &Value| {
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "x", "next": "y", "branch": format!("b-{}", js::string(&id)) })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" })));
    };
    make(&json!("T-2"));
    lacks(&told(pr), "real road");
    v(board.update(pr, &json!({ "id": "T-2", "action": "approve", "link": link, "note": "drove it" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "done", "note": "ok" })));
    matches(&leader(), "first version of T-1 is there");
    make(&json!("T-3"));
    matches(&told(pr), r"last task of T-1[\s\S]*It must look like a real road");
    throws(board.update(pr, &json!({ "id": "T-3", "action": "approve", "link": link, "note": "drove it", "compared": "fine" })), "--compared");
    v(board.update(pr, &json!({ "id": "T-3", "action": "approve", "link": link, "note": "drove it", "compared": "The road has lanes and wear, a stranger calls it a road." })));
    matches(&leader(), "a stranger calls it a road");
    v(board.update(a, &json!({ "id": "T-3", "action": "done", "note": "ok" })));
    eq!(leader().matches("first version").count(), 1);
}

#[test]
fn a_decision_that_nobody_asked_for_is_an_open_question_the_work_goes_on_the_goal_is_not_finished() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let link = "https://github.com/me/game/pull/1";
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Add guns.", "target": "https://github.com/me/game" })));
    for title in list(&json!(["Gun", "Collect ammo"])) {
        v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": title, "body": "x" })));
    }
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y", "branch": "gun" })));
    let submit = |decided: &Value| board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok", "odd": "nothing", "pushed": true, "tests": "none: x", "decided": decided }));
    throws(submit(&Value::Null), "What did you decide yourself");
    throws(submit(&json!(["Ammo?"])), "what you would choose");
    throws(submit(&json!(["You play the game for a while. Do people walk there? | Yes, on seeded edges"])), r#""seeded" says how it is made"#);
    throws(submit(&json!(["You play the game for a while. Which file? | It stands in guns.js"])), "says how it is made");
    throws(submit(&json!([format!("You play the game for a while. Do people walk there? | Yes{}", ", and there".repeat(12))])), "Too long");
    v(submit(&json!(["You play the game for a while. Does the gun run out of ammo? | No, it shoots without end"])));
    eq!(v(board.show_task(2, false))["status"], "submitted");
    // What a member chose is listed, and asks the leader nothing.
    eq!(map(&v(board.show_task(1, false))["questions"]["chosen"], |q| json!([q["by"], q["at"], q["choice"]])), json!([["dev-a", "T-2", "No, it shoots without end"]]));
    eq!(v(board.show_task(1, false))["questions"]["answered"], true);
    lacks(&join(&texts(&v(board.inbox(&LEADER))["messages"]), "\n"), "shoots without end");
    throws(board.open_question(pr, &json!({ "id": "T-2", "questions": ["You play the game for a while. Can you collect ammo? | No"], "needs": "permission" })), "Only the coordinator");
    v(board.open_question(pr, &json!({ "id": "T-2", "questions": ["You play the game for a while. Is the gun loud? | Quiet"] })));
    told(lead);
    // Each says when. One from before that gets the time of the message about it.
    let when = || v(board.show_task(1, true))["questions"]["chosen"][0]["when"].clone();
    let at = when();
    assert!(at.is_i64());
    board.db.execute("UPDATE tasks SET questions = json_remove(questions, '$.chosen[0].when') WHERE id = 1", []).unwrap();
    assert!(when().is_null());
    team.pass(9);
    board.date_choices().unwrap();
    eq!(when(), at);
    let other = v(board.overrule(&LEADER, &json!({ "id": "T-1", "question": "Is the gun loud?", "answer": "Loud" })));
    eq!(json!([other["questions"]["answered"], count(&other["questions"]["chosen"])]), json!([true, 1]));
    matches(s(&other["body"]), r"Is the gun loud\? Loud");
    matches(&told(lead), r"It was: Quiet \(T-2\)");
    throws(board.overrule(&LEADER, &json!({ "id": "T-1", "question": "Is the gun loud?", "answer": "Loud" })), "no choice");
    // The coordinator chooses too. The leader is asked only for what nobody else can give.
    v(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Are people made of blocks? | No, they look real"] })));
    eq!(json!([v(board.show_task(1, false))["questions"]["answered"], last(&v(board.show_task(1, false))["questions"]["chosen"], 1)["by"]]), json!([true, "lead"]));
    throws(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Is it dark? | No"], "holds": ["T-3"] })), "No task waits for a choice");
    throws(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Is it dark? | No"], "needs": "opinion" })), "one of: account, key, money, permission");
    throws(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Is it dark? | No"], "needs": "money" })), "First read T-1 again");
    v(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Do people fall when hit? | Yes"], "needs": "permission", "looked": "nothing" })));
    v(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Can you collect ammo? | No"], "holds": ["T-3"], "needs": "permission", "looked": "nothing" })));
    v(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. can you collect ammo? | Yes"], "needs": "permission", "looked": "nothing" })));
    eq!(map(&v(board.show_task(1, false))["questions"]["list"], |q| json!([q["by"], q["at"]])), json!([["lead", "T-2"], ["lead", "T-2"]]), "the same one is asked once");
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), "\n"), "I chose: Yes");
    throws(board.open_question(lead, &json!({ "id": "T-2", "questions": ["You play the game for a while. Sound? | Loud"], "holds": ["T-2"], "needs": "permission", "looked": "nothing" })), "still has to start");
    // The gun gets merged, and only what needs the answer waits.
    v(board.update(pr, &json!({ "id": "T-2", "action": "approve", "link": link, "note": "shot it" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "done", "note": "ok" })));
    throws(board.update(a, &json!({ "id": "T-3", "action": "claim" })), r#"leader must answer first: "Can you collect ammo\?""#);
    throws(board.answer(&LEADER, &json!({ "id": "T-1", "answers": ["", ""] })), "at least one");
    told(lead);
    let one = v(board.answer(&LEADER, &json!({ "id": "T-1", "questions": ["Can you collect ammo?"], "answers": ["Yes, from boxes"] })));
    matches(s(&one["body"]), r"open questions:\n- You play the game for a while\. Can you collect ammo\? Yes, from boxes");
    eq!(one["questions"]["answered"], false);
    matches(&told(lead), r"It was: No \(T-2\)");
    v(board.update(a, &json!({ "id": "T-3", "action": "claim" })));
    v(board.update(lead, &json!({ "id": "T-3", "action": "cancel", "note": "x" })));
    let hand = || board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "open it", "short": "nothing" }));
    throws(hand(), r"not answered these yet[\s\S]*people fall");
    board.ask_for_work().unwrap();
    board.ask_for_work().unwrap();
    eq!(count(&filter(&texts(&v(board.inbox(&LEADER))["messages"]), |t| is(s(&t), "Only your answers are missing"))), 1);
    throws(board.open_question(lead, &json!({ "id": "T-1", "questions": map(&json!(["One", "Two", "Three"]), |n| json!(format!("You play the game for a while. Is there a level {}? | Yes", js::string(&n)))), "needs": "money", "looked": "nothing" })), "more than 3 are too many");
    v(board.dismiss_all(&LEADER, &json!({ "id": "T-1" })));
    matches(&told(lead), "what was chosen, so go on");
    throws(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "open it" })), r"The team chose this itself[\s\S]*Are people made of blocks\? No, they look real \(T-2\)");
    eq!(v(hand())["status"], "submitted");
    // Work can go on under a goal that waits for the leader's yes. What is chosen there is listed too, and the leader can change it.
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Shops", "body": "x" })));
    v(board.open_question(a, &json!({ "id": "T-4", "questions": ["You walk up to a shop in the town centre. Can you go in? | No, they are closed"] })));
    eq!(last(&v(board.show_task(1, false))["questions"]["chosen"], 1)["choice"], "No, they are closed");
    throws(board.open_question(lead, &json!({ "id": "T-4", "questions": ["You walk up to a shop in the town centre. May we use their name? | No"], "needs": "permission", "looked": "nothing" })), "questions are closed");
    told(lead);
    let changed = v(board.overrule(&LEADER, &json!({ "id": "T-1", "question": "Can you go in?", "answer": "Yes, into every shop" })));
    eq!(json!([changed["status"], changed["questions"]["answered"]]), json!(["submitted", true]));
    matches(s(&changed["body"]), r"Can you go in\? Yes, into every shop");
    matches(&told(lead), r"It was: No, they are closed \(T-4\)");
}

#[test]
fn a_question_that_the_leader_does_not_understand_goes_back_and_only_the_leader_dismisses_one() {
    let team = setup();
    let (board, lead, b) = (team.board(), &team.lead, &team.b);
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Add guns.", "target": "https://github.com/me/game" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Camera", "body": "x" })));
    let ask = |actor: &Actor, line: &Value, instead: &Value| board.open_question(actor, &json!({ "id": "T-2", "questions": (if truthy(&line) { json!([line]) } else { Value::Null }), "instead": instead, "needs": "permission", "looked": "nothing" }));
    let list = || v(board.show_task(1, false))["questions"]["list"].clone();
    throws(ask(lead, &json!("Camera pull: near or far? | Near"), &Value::Null), "not a question");
    throws(ask(lead, &json!("Fog density as near or thick? | Near"), &Value::Null), "not a question");
    throws(ask(lead, &json!("Does the camera pull in? | Yes"), &Value::Null), "too vague");
    v(ask(lead, &json!("You play the game for a while. Does the camera pull in? | Yes"), &Value::Null));
    v(ask(lead, &json!("You play the game for a while. How loud is a click? | Quiet"), &Value::Null));
    v(ask(lead, &json!("You play the game for a while. When it rains, do people run or walk? | Run"), &Value::Null));
    throws(ask(lead, &json!("You play the game for a while. Does it move? | Yes"), &json!("Does the camera pull in?")), "stays as it is");
    told(lead);
    throws(board.unclear(lead, &json!({ "id": "T-1", "question": "Does the camera pull in?" })), "leader");
    v(board.unclear(&LEADER, &json!({ "id": "T-1", "question": "Does the camera pull in?", "note": "Pull what in?" })));
    matches(&told(lead), r"do not understand this question:\n- You play the game for a while\. Does the camera pull in\? I wrote: Pull what in\?");
    // Typed as an answer it means the same, and the other answers count.
    let one = v(board.answer(&LEADER, &json!({ "id": "T-1", "questions": ["How loud is a click?", "When it rains, do people run or walk?"], "answers": ["idk understand this question", "Walk"] })));
    matches(s(&one["body"]), r"run or walk\? Walk");
    lacks(s(&one["body"]), "understand");
    eq!(map(&list(), |q| q["unclear"].clone()), json!([true, true]));
    matches(&told(lead), "Read the goal first");
    throws(ask(lead, &Value::Null, &json!("How loud is a click?")), "Only the leader can take a question away");
    throws(ask(lead, &json!("You play the game for a while. How loud is a click? | Loud"), &json!("how loud is a click")), "did not understand");
    throws(ask(b, &json!("You play the game for a while. Do buttons make a sound? | A quiet one"), &json!("How loud is a click?")), "(?i)coordinator|lead");
    v(ask(lead, &json!("You play the game for a while. Do buttons make a sound? | A quiet one"), &json!("How loud is a click?")));
    v(ask(lead, &json!("You play the game for a while. Does the camera come closer when a house hides the car? | Yes"), &json!("Does the camera pull in?")));
    eq!(map(&list(), |q| json!([q["by"], q["was"], q["unclear"]])), json!([["lead", "Does the camera pull in?", null], ["lead", "How loud is a click?", null]]));
    told(lead);
    let end = v(board.answer(&LEADER, &json!({ "id": "T-1", "answers": ["You decide", "You decide"] })));
    matches(s(&end["body"]), r"make a sound\? You decide\. So it is: A quiet one");
    matches(&told(lead), "what was chosen, so go on");
    eq!(end["questions"]["answered"], true);
    // One from before questions had to say where they come up goes back by itself, once.
    v(ask(lead, &json!("You play the game for a while. Is it dark? | No"), &Value::Null));
    change_questions(&board, |questions| questions.replacen(r#""scene":"You play the game for a while.""#, r#""by":"lead""#, 1));
    told(lead);
    board.clear_up_questions().unwrap();
    board.clear_up_questions().unwrap();
    eq!(told(lead).matches("The board sends back this question:\n- Is it dark?").count(), 1);
    eq!(list()[0]["unclear"], true);
    eq!(v(board.answer(&LEADER, &json!({ "id": "T-1", "questions": ["Is it dark?"], "answers": ["At night"] })))["questions"]["answered"], true, "the leader need not wait for other words");
}

#[test]
fn a_question_that_the_team_can_answer_itself_does_not_come_back_to_the_leader_in_other_words() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "A realistic game.", "target": "https://github.com/me/game" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Intro", "body": "x" })));
    for what in list(&json!(["Are the people made of blocks?", "Do the cars make a loud noise?"])) {
        v(board.open_question(lead, &json!({ "id": "T-2", "questions": [format!("You start a new game and watch. {} | No", js::string(&what))], "needs": "permission", "looked": "nothing" })));
    }
    // As they were before the board asked what they need.
    change_questions(&board, |questions| questions.replace(r#","needs":"permission""#, ""));
    let again = |old: &Value| {
        v(board.unclear(&LEADER, &json!({ "id": "T-1", "question": old })));
        v(board.open_question(lead, &json!({ "id": "T-1", "questions": [format!("{}{}", format!("{}{}", "You start a new game and watch. Do the ", js::string(&(if includes(&old, &json!("loud")) { json!("cars roar") } else { json!("people look real") }))), "? | Yes")], "instead": old })))["questions"].clone()
    };
    let one = again(&json!("Are the people made of blocks?"));
    eq!(json!([one["answered"], map(&one["list"], |q| q["question"].clone()), map(&one["chosen"], |q| q["question"].clone())]), json!([false, ["Do the cars make a loud noise?"], ["Do the people look real?"]]));
    let two = again(&json!("Do the cars make a loud noise?"));
    eq!(json!([two["answered"], count(&two["list"]), count(&two["chosen"])]), json!([true, 0, 2]));
}

#[test]
fn when_the_leader_says_to_stop_asking_the_coordinator_takes_its_questions_back() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Like GTA.", "target": "https://github.com/me/game" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Guns", "body": "x" })));
    for what in list(&json!(["Does the pistol run out of ammo?", "How many stars are there?", "May we buy these sounds?"])) {
        v(board.open_question(lead, &json!({ "id": "T-2", "questions": [format!("You play the game for a while. {} | No", js::string(&what))], "needs": "money", "looked": "nothing" })));
    }
    change_questions(&board, |questions| questions.replacen(r#","needs":"money""#, "", 2));
    v(board.unclear(&LEADER, &json!({ "id": "T-1", "question": "How many stars are there?" })));
    throws(board.stop_asking(lead, &json!({ "id": "T-1", "told": "I do not understand this question" })), "did not write that");
    throws(board.stop_asking(lead, &json!({ "id": "T-1", "told": "look at GTA" })), "did not write that");
    board.wrote_while_asked("lead").unwrap();
    lacks(&join(&texts(&v(board.inbox(lead))["messages"]), ","), "The leader wrote to");
    team.pass(1);
    v(board.post(&LEADER, &json!({ "to": "lead", "text": "Go and look at GTA, and stop asking me questions" })));
    board.wrote_while_asked("lead").unwrap();
    board.wrote_while_asked("lead").unwrap();
    let notes = filter(&texts(&v(board.inbox(lead))["messages"]), |m| is(s(&m), "The leader wrote to"));
    eq!(count(&notes), 1);
    matches(s(&notes[0]), r"2 of your questions[\s\S]*pistol[\s\S]*stars");
    lacks(s(&notes[0]), "buy these sounds");
    let told = "go and look at gta and stop asking";
    throws(board.stop_asking(a, &json!({ "id": "T-1", "told": told })), "(?i)coordinator|lead");
    let now = &v(board.stop_asking(lead, &json!({ "id": "T-1", "told": told })))["questions"];
    eq!(json!([now["answered"], map(&now["list"], |q| q["question"].clone()), count(&now["chosen"])]), json!([false, ["May we buy these sounds?"], 2]), "money stays with the leader");
    throws(board.stop_asking(lead, &json!({ "id": "T-1", "told": told })), "No question is open");
}

#[test]
fn before_the_plan_an_answer_that_says_the_question_is_unclear_keeps_the_others() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    let id = &v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "A car game", "ask": true, "target": "https://github.com/me/game" })))["id"];
    v(board.ask(lead, &json!({ "id": id, "questions": ["What is the pace? | Fast", "How long is a race? | Two minutes"] })));
    v(board.answer(&LEADER, &json!({ "id": id, "questions": ["How long is a race?"], "answers": ["One minute"] })));
    eq!(v(board.show_task(1, false))["questions"]["answered"], false, "one at a time");
    v(board.answer(&LEADER, &json!({ "id": id, "questions": ["What is the pace?"], "answers": ["I don't understand"] })));
    eq!(map(&v(board.show_task(1, false))["questions"]["list"], |q| json!([q["answer"], q["unclear"]])), json!([["", true], ["One minute", null]]));
    v(board.open_question(lead, &json!({ "id": id, "questions": ["You play the game for a while. Are the cars quick? | Yes"], "instead": "What is the pace?" })));
    let done = v(board.answer(&LEADER, &json!({ "id": id, "questions": ["Are the cars quick?"], "answers": ["I do not get cars that are slow, so yes"] })));
    eq!(done["questions"]["answered"], true);
    matches(s(&done["body"]), r"quick\? I do not get cars[\s\S]*race\? One minute");
}

#[test]
fn when_reviews_pile_up_the_board_asks_for_no_more_work_and_a_free_developer_reviews() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let make = |title: &Value, more: &Value| v(board.create_task(lead, &merge(&[&json!({ "summary": "s", "title": title, "body": "x", "allow_overlap": true }), &more])))["id"].clone();
    let hand_in = |title: &Value| {
        let id = make(&title, &json!({ "assignee": "dev-a" }));
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": format!("b-{}", js::string(&id)) })));
        team.pass(1);
        id.clone()
    };
    let two = json!([hand_in(&json!("One")), hand_in(&json!("Two"))]);
    let next = make(&json!("Next"), &json!({}));
    make(&json!("Later"), &json!({ "assignee": "dev-a", "depends_on": [two[1]] }));
    team.pass(1);
    eq!(v(board.seat("dev-b"))["role"], "dev", "two are not too many");
    let third = hand_in(&json!("Three"));
    board.offer_tasks().unwrap();
    eq!(count(&filter(&v(board.seats()), |s| s["role"] == "pr")), 1, "one of them helps, the other goes on");
    let helper = &find(&v(board.seats()), |s| s["role"] == "pr")["name"];
    eq!(helper, "dev-b", "the one who can check it, because the rest is by dev-a");
    v(board.edit_task(lead, &json!({ "id": two[0], "summary": "changed later" })));
    eq!(v(board.to_review("dev-b")), json!([two[0], two[1], third]), "the oldest first, also after an edit, and when others wait for a newer one");
    matches(s(&v(board.briefing("dev-b"))["now"]), &format!("^Review {}, .*go on from there.* in this order: {}, {}", s(&two[0]), s(&two[1]), s(&third)));
    eq!(v(board.reviewing("dev-b")), Value::Null);
    board.add_output("dev-b", &Piece { kind: "tool", key: Some("k"), title: Some(&format!("bash: git checkout b-{}", number(&third))), text: "", ..Piece::default() }).unwrap();
    eq!(v(board.reviewing("dev-b")), third);
    eq!(or(&v(board.show_task(number(&next), false))["owner"], &v(board.show_task(number(&next), false))["assignee"]), "dev-a");
}

#[test]
fn a_developer_with_nothing_to_do_for_a_while_takes_a_review_that_waits_behind_another_one() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.open_seat(&LEADER, &json!({ "name": "rev", "role": "reviewer" })));
    v(board.add_vm(&LEADER, &json!({ "name": "agent-9", "address": "10.87.0.19" })));
    let code = v(board.set_vm(&LEADER, &json!({ "seat": "rev", "vm": "agent-9" })))["code"].clone();
    board.note_vm("agent-9", "ready", "").unwrap();
    v(board.join(&json!({ "code": code, "thread": "vibe" }), Some("agent-9")));
    for title in ["One", "Two"] {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "allow_overlap": true, "assignee": "dev-a" })))["id"].clone();
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": id })));
    }
    v(board.inbox(&team.b));
    board.add_output("dev-b", &Piece { kind: "agent", key: Some("k"), title: None, text: "Done.", ..Piece::default() }).unwrap();
    board.offer_tasks().unwrap();
    eq!(v(board.seat("dev-b"))["role"], "dev", "it may still get a task");
    team.pass(1);
    board.offer_tasks().unwrap();
    eq!(v(board.seat("dev-b"))["role"], "pr");
    eq!(v(board.to_review("dev-b")), json!(["T-2"]));
    eq!(v(board.to_review("rev")), json!(["T-1"]));
    board.offer_tasks().unwrap();
    eq!(v(board.seat("dev-a"))["role"], "dev", "it cannot review its own work");
}

#[test]
fn the_many_ways_to_say_that_a_question_is_not_clear_are_no_answers() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "Add guns.", "target": "https://github.com/me/game" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Camera", "body": "x" })));
    let said = |answer: &Value, n: &Value| {
        let question = format!("Is level {} dark?", js::string(&n));
        v(board.open_question(lead, &json!({ "id": "T-1", "questions": [format!("You play the game for a while. {} | No", question)], "needs": "permission", "looked": "nothing" })));
        v(board.answer(&LEADER, &json!({ "id": "T-1", "questions": [question], "answers": [answer] })));
        let open = some(&v(board.show_task(1, false))["questions"]["list"], |q| q["question"] == question && truthy(&q["unclear"]));
        if open {
            v(board.dismiss_all(&LEADER, &json!({ "id": "T-1" })));
        }
        open
    };
    let unclear = json!(["i have no idea what you're saying", "wtf does this mean", "I don't understand", "idk understand this question", "no clue", "what?", "what does that mean", "I'm lost"]);
    let answers = json!(["I have no idea, you choose", "Yes", "I don't get cars that are slow, so yes", "No idea is too silly, add them all", "What you have now is fine", "I have what I need"]);
    eq!(list(&unclear).iter().enumerate().filter(|(n, words)| !said(words, &json!(n))).collect::<Vec<_>>(), json!([]));
    eq!(list(&answers).iter().enumerate().filter(|(n, words)| said(words, &json!(n + 50))).collect::<Vec<_>>(), json!([]));
}

#[test]
fn each_member_has_its_program_first_from_its_role_and_choices_count_only_for_the_program_they_were_made_for() {
    let team = setup();
    let (board, lead) = (team.board(), &team.lead);
    eq!(v(board.seat("dev-a"))["program"], "vibe");
    let dev = find(&v(board.roles()), |r| r["kind"] == "dev" && truthy(&r["builtin"]))["id"].clone();
    let role = || v(board.role(&js::string(&dev)));
    let edit = |more: Value| v(board.edit_role(&LEADER, &merge(&[&json!({ "id": dev }), &more])));
    let runs_with = |name: &str| { let of = v(board.agent_of(name)); json!([of["program"], of["choices"]]) };
    edit(json!({ "choices": { "model": "medium" } }));
    edit(json!({ "program": "claude" }));
    eq!(json!([role()["program"], role()["choices"]]), json!(["claude", {}]), "a model of Vibe means nothing to Claude");
    edit(json!({ "choices": { "model": "opus" } }));
    eq!(role()["program"], "claude");
    eq!(v(board.seat("dev-a"))["program"], "vibe", "who is on the team stays on its program");
    eq!(v(board.agent_of("dev-a"))["choices"], json!({ "model": "medium" }), "and keeps the model that the role has there");
    v(board.open_seat(&LEADER, &json!({ "name": "dev-x" })));
    eq!(runs_with("dev-x"), json!(["claude", { "model": "opus" }]));
    v(board.open_seat(&LEADER, &json!({ "name": "dev-y", "program": "vibe", "choices": { "model": "small" } })));
    eq!(runs_with("dev-y"), json!(["vibe", { "model": "small" }]));
    v(board.open_seat(lead, &json!({ "name": "dev-z", "program": "vibe" })));
    eq!(v(board.seat("dev-z"))["program"], "claude", "a coordinator takes the default of the role");
    throws(board.open_seat(&LEADER, &json!({ "name": "dev-q", "program": "bash" })), "does not know this program");

    board.set_session("dev-y", "s-1", "").unwrap();
    let to = |actor: &Actor, program: &str| board.set_program(actor, &json!({ "seat": "dev-y", "program": program }));
    eq!(v(to(&LEADER, "vibe")), false);
    eq!(v(board.agent_of("dev-y"))["session"], "s-1");
    eq!(v(to(&LEADER, "claude")), true);
    eq!(v(board.agent_of("dev-y")), json!({ "session": null, "program": "claude", "choices": { "model": "opus" }, "own": {} }));
    eq!(v(board.session_in("dev-y", "")), Value::Null);
    throws(to(lead, "vibe"), "leader");
}

#[test]
fn the_mistral_key_goes_only_to_agents_on_mistral_vibe_and_a_printed_claude_key_is_hidden() {
    let team = setup();
    let board = team.board();
    let id = v(board.save_key(&LEADER, &json!({ "name": "m", "kind": "mistral", "sealed": "x" })))["id"].clone();
    v(board.use_key(&LEADER, &json!({ "scope": "everyone", "kind": "mistral", "key": id })));
    assert!(truthy(&sealed(&board, "dev-a")["mistral"]));
    v(board.set_program(&LEADER, &json!({ "seat": "dev-a", "program": "claude" })));
    eq!(sealed(&board, "dev-a")["mistral"], Value::Null);
    let shown = |text: String| {
        board.add_output("dev-a", &Piece { kind: "agent", key: None, text: &text, ..Piece::default() }).unwrap();
        last(&v(board.output(&json!({ "seat": "dev-a" }))), 1)["text"].clone()
    };
    eq!(shown(format!("it is sk-ant-oat01-{}.", "aB3_".repeat(8))), "it is sk-ant-[hidden].");
    eq!(shown(format!("it is eyJ{}.eyJ{}.{} here", "aB3_".repeat(8), "cD4-".repeat(8), "eF5_".repeat(8))), "it is [hidden] here", "a sign-in of Codex");
}

/// The page asks for these again after a restart of the board.
#[test]
fn what_waits_for_an_agent_is_kept_for_each_vm_and_each_program_has_its_own_menu() {
    let team = setup();
    let board = team.board();
    eq!(json!([v(board.vm_later()), v(board.awaiting_start())]), json!([{}, []]));
    board.keep_vm_later("agent-1", Some(&json!({ "memory": 4 }))).unwrap();
    board.keep_vm_later("agent-2", Some(&json!({ "memory": 8 }))).unwrap();
    board.keep_vm_later("agent-1", None).unwrap();
    board.keep_awaiting_start(&["dev-a".into()]).unwrap();
    eq!(json!([v(board.vm_later()), v(board.awaiting_start())]), json!([{ "agent-2": { "memory": 8 } }, ["dev-a"]]));
    let models = json!([{ "value": "opus", "name": "Opus" }]);
    board.note_menu(Some(("opus", &models)), Some(&models), "claude").unwrap();
    eq!(v(board.agent_menu("claude")), json!({ "models": models, "levels": { "opus": models } }));
    eq!(v(board.agent_menu("vibe")), json!({ "models": [], "levels": {} }));
}

#[test]
fn a_paused_goal_stops_its_tasks_and_no_others() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let goal = |title: &str| v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": title, "body": "x" })))["id"].clone();
    let task = |goal: &Value, title: &str, to: &str| v(board.create_task(lead, &json!({ "goal": goal, "title": title, "summary": "s", "body": "x", "assignee": to })))["id"].clone();
    let (game, site) = (goal("Game"), goal("Site"));
    let (car, road, page) = (task(&game, "Car", "dev-a"), task(&game, "Road", "dev-b"), task(&site, "Page", "dev-a"));
    v(board.update(a, &json!({ "id": car, "action": "claim" })));
    throws(board.update(lead, &json!({ "id": game, "action": "pause" })), "leader");
    throws(board.update(&LEADER, &json!({ "id": game, "action": "resume" })), "not paused");
    eq!(v(board.update(&LEADER, &json!({ "id": game, "action": "pause" })))["status"], "blocked");
    throws(board.update(&LEADER, &json!({ "id": game, "action": "pause" })), "paused already");
    matches(&join(&texts(&v(board.inbox(a))["messages"]), ","), "is paused.*save your progress");
    throws(board.update(b, &json!({ "id": road, "action": "claim" })), "paused its goal T-1");
    assert!(board.ready("dev-b").unwrap().is_none());
    throws(board.create_task(lead, &json!({ "goal": game, "title": "Tree", "summary": "s", "body": "x" })), "paused T-1");
    // It can save, keeps the task, and does something else meanwhile.
    v(board.save(a, &json!({ "id": car, "done": "wheels", "next": "doors" })));
    assert!(board.current("dev-a").unwrap().is_none());
    v(board.update(a, &json!({ "id": page, "action": "claim" })));
    eq!(v(board.update(&LEADER, &json!({ "id": game, "action": "resume" })))["status"], "open");
    matches(&join(&texts(&v(board.inbox(a))["messages"]), ","), "goes on");
    eq!(v(board.show_task(number(&car), false))["owner"], "dev-a");
    v(board.update(b, &json!({ "id": road, "action": "claim" })));
}

#[test]
fn the_leader_says_how_a_repository_is_checked_out_and_why() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let how = "git clone --recurse-submodules URL .\nWhy: the engine is a submodule.";
    let project = v(board.save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game", "checkout": how })));
    eq!(project["checkout"], how);
    throws(board.save_project(lead, &json!({ "id": project["id"], "checkout": "x" })), "leader");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "x", "project": project["id"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Car", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Tool", "body": "x", "target": "https://github.com/me/tool" })));
    eq!(v(board.show_task(2, true))["project"]["checkout"], how);
    // Another repository is checked out as usual.
    assert!(v(board.show_task(3, true))["project"]["checkout"].is_null());
    matches(&v(board.read(a, &json!({ "id": "T-2" }))).to_string(), "recurse-submodules");
    v(board.save_project(&LEADER, &json!({ "id": project["id"], "checkout": "" })));
    assert!(v(board.show_task(2, true))["project"]["checkout"].is_null());

    let home = Folder::new("own-checkout");
    let target = Code { repo: home.join("game").to_string_lossy().into_owned(), branch: None, upstream: None };
    let first = v(own_checkout(&target, &home, "game", how));
    eq!(first["already_there"], false);
    matches(s(&first["checkout"]), r"in place of the usual clone[\s\S]*Why: the engine is a submodule");
    fs::create_dir_all(home.join("src").join("game").join(".git")).unwrap();
    eq!(v(own_checkout(&target, &home, "game", how))["already_there"], true);
}

/// Without the board, and with only the leader, roles stay as they are. A project goes before the whole board.
#[test]
fn the_leader_chooses_who_may_change_roles_and_a_project_goes_first() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "One" })));
    v(board.save_project(&LEADER, &json!({ "name": "Two" })));
    throws(board.set_role_rule(lead, &json!({ "may": "board" })), "leader");
    throws(board.set_role_rule(&LEADER, &json!({ "may": "all" })), "Choose");
    throws(board.save_project(lead, &json!({ "id": "P-1", "role_rule": "board" })), "leader");
    throws(board.save_project(&LEADER, &json!({ "id": "P-1", "role_rule": "all" })), "Choose");
    eq!(board.role_rule().unwrap(), "board");
    let work = |who: &Actor, project: &str, n: i32| {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": format!("For {} {n}", who.name), "body": "x", "project": project, "assignee": who.name, "allow_overlap": true })))["id"].clone();
        v(board.update(who, &json!({ "id": id, "action": "claim" })));
        v(board.save(who, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(who, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": format!("b-{}", js::string(&id)) })));
        team.pass(1);
    };
    let change = |name: &str, role: &str| board.place_seat(lead, &json!({ "name": name, "role": role }));
    // The board alone: dev-b has no project yet, so the rule of the whole board counts.
    board.set_role_rule(&LEADER, &json!({ "may": "coordinator" })).unwrap();
    for n in 0..4 {
        work(a, "One", n);
    }
    board.offer_tasks().unwrap();
    eq!(count(&filter(&v(board.seats()), |s| s["role"] == "pr")), 0, "the board leaves it to the coordinator");
    v(change("dev-b", "pr"));
    v(change("dev-b", "dev"));
    board.set_role_rule(&LEADER, &json!({ "may": "leader" })).unwrap();
    throws(change("dev-b", "pr"), "Only the leader changes roles, so dev-b stays Coder");
    // dev-a worked on One, and One goes before the whole board.
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "role_rule": "board" })));
    board.offer_tasks().unwrap();
    eq!(v(board.seat("dev-a"))["role"], "pr", "its project lets the board do it");
    eq!(v(board.seat("dev-b"))["role"], "dev");
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "role_rule": "leader" })));
    board.set_role_rule(&LEADER, &json!({ "may": "board" })).unwrap();
    throws(change("dev-a", "dev"), "Only the leader changes roles in One");
    v(board.place_seat(&LEADER, &json!({ "name": "dev-a", "role": "dev" })));
    eq!(v(board.projects())[0]["role_rule"], "leader");
}

#[test]
fn a_code_for_a_device_ends_after_minutes_and_a_device_that_nobody_uses_after_weeks() {
    let team = housed();
    let board = team.board();
    throws(board.set_remote(&team.lead, &json!({ "address": "" })), "leader");
    throws(board.device_code(&team.lead), "leader");
    v(board.set_remote(&LEADER, &json!({ "address": "pc.tail1.ts.net" })));
    let code = || v(board.device_code(&LEADER))["code"].clone();
    let old = code();
    team.pass(6);
    throws(board.add_device(&json!({ "code": old })), "This code is over");
    let replaced = code();
    let new = code();
    throws(board.add_device(&json!({ "code": replaced })), "wrong");
    let token = board.add_device(&json!({ "code": s(&new).replace('-', " ").to_uppercase(), "name": "" })).unwrap();
    eq!(board.device(&token).unwrap().unwrap().1, "Device");
    team.pass(59 * 24 * 60);
    assert!(board.device(&token).unwrap().is_some(), "used in time");
    team.pass(59 * 24 * 60);
    assert!(board.device(&token).unwrap().is_some(), "each use counts");
    team.pass(61 * 24 * 60);
    assert!(board.device(&token).unwrap().is_none());
    eq!(v(board.devices()), json!([]));
    assert!(board.device("").unwrap().is_none());
}

#[test]
fn a_misspelt_name_of_a_member_is_corrected_and_other_words_stay() {
    let team = housed();
    let board = team.board();
    for name in ["anarquia", "matador", "meow"] {
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "dev" })));
    }
    let said = |text: &str| {
        let (input, corrected) = board.right_names(&json!({ "text": text })).unwrap();
        (s(&input["text"]).to_string(), corrected)
    };
    for wrong in ["anabria", "anantia", "anatria", "anuaria", "anordia", "anharia"] {
        eq!(said(&format!("Ask {wrong}.")), ("Ask anarquia.".to_string(), vec![format!("{wrong} is anarquia")]));
    }
    eq!(said("@anabria's turn, (Anabria: yes)").0, "@anarquia's turn, (anarquia: yes)");
    for right in ["anarquia waits", "an angle, another anchor and anything", "the major matter of the mayor", "meows", "see agents/anabria/x.md and https://x.io/anabria", "anabria_2 = 1"] {
        eq!(said(right), (right.to_string(), Vec::<String>::new()));
    }
    let (input, _) = board.right_names(&json!({ "to": "anabria", "branch": "anabria", "questions": ["Does anabria agree? | yes"] })).unwrap();
    eq!(input, json!({ "to": "anarquia", "branch": "anabria", "questions": ["Does anarquia agree? | yes"] }));
}

#[test]
fn who_saves_its_memory_all_the_time_hears_once_what_it_is_for() {
    let team = housed();
    let (board, a) = (team.board(), &team.a);
    let save = |n: usize| {
        let mut file = json!({ "path": "~/memory.md", "base64": bytes(&format!("note {n}")) });
        if n > 1 {
            file["base"] = json!(n - 1);
        }
        v(board.save_file(a, &file));
    };
    let told = || texts(&v(board.inbox(a))["messages"]).as_array().unwrap().iter().filter(|text| is(s(text), "saved your memory")).count();
    v(board.inbox(a));
    for n in 1..=8 {
        team.pass(60);
        save(n);
    }
    eq!(told(), 0, "once an hour is fine");
    for n in 9..=20 {
        team.pass(2);
        save(n);
    }
    eq!(board.waiting("dev-a").unwrap(), 0, "it is not worth a run");
    eq!(told(), 1);
    matches(s(&v(board.inbox(a))["now"]), r"^\d{4}-\d\d-\d\d \d\d:\d\d UTC$");
}

#[test]
fn a_coordinator_that_found_no_work_is_asked_again_only_when_something_is_finished_and_hears_which_file_is_the_queue() {
    let team = housed();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let c = &team.enter("dev-c", "dev");
    v(board.add_vm(&LEADER, &json!({ "name": "agent-9", "address": "10.87.0.99" })));
    let code = v(board.set_vm(&LEADER, &json!({ "seat": "dev-c", "vm": "agent-9" })))["code"].clone();
    v(board.join(&json!({ "code": code, "thread": "vibe" }), Some("agent-9")));
    let clear = || {
        for who in [lead, a, b, c] {
            v(board.inbox(who));
            v(board.inbox(who));
        }
    };
    let asked = || {
        clear();
        team.pass(6);
        board.ask_for_work().unwrap();
        let words = join(&texts(&v(board.inbox(lead))["messages"]), ",");
        clear();
        words
    };
    v(board.save_project(&LEADER, &json!({ "name": "Car", "about": "Make a car game." })));
    for (title, path, who) in [("Lamps", "js/lamps.js", json!("dev-a")), ("Cars", "js/traffic.js", json!("dev-b")), ("Horns", "js/traffic.js", Value::Null), ("Lanes", "js/traffic.js", Value::Null)] {
        v(board.create_task(&LEADER, &json!({ "title": title, "body": "x", "paths": [path], "assignee": who })));
        if !who.is_null() {
            let id = if title == "Lamps" { "T-1" } else { "T-2" };
            v(board.update(if title == "Lamps" { a } else { b }, &json!({ "id": id, "action": "claim" })));
        }
    }
    matches(&asked(), r"^dev-c has no assigned work[\s\S]*T-3, T-4 all change js/traffic\.js[\s\S]*split into parts");
    v(board.report(lead, &json!({ "as": "waiting", "note": "For traffic.js.", "looked": "All of it." })));
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ok" })));
    for _ in 0..5 {
        eq!(asked(), "", "one more is free, but nothing was finished");
    }
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "done" })));
    matches(&asked(), "dev-a and dev-c have no assigned work");
}

#[test]
fn who_works_on_a_task_without_code_finishes_it_alone() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "b" })));
    for title in ["Measure", "Repair", "Lamp"] {
        v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "b", "goal": "T-1" })));
    }
    let end = |who: &Actor, id: &str, more: Value| {
        let mut input = json!({ "id": id, "action": "done" });
        input.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        board.update(who, &input)
    };
    throws(end(a, "T-2", json!({ "note": "x" })), "while you work on it");
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    throws(end(a, "T-2", json!({})), "Say what you found");
    throws(end(b, "T-2", json!({ "note": "x" })), "");
    throws(board.update(a, &json!({ "id": "T-2", "action": "close", "as": "not-needed", "note": "x" })), "somebody else decides");
    let before = v(board.waiting("lead"));
    let ended = v(end(a, "T-2", json!({ "note": "40 draws, in projects/game/draws.md" })));
    eq!(ended["status"], "done");
    eq!(ended["closed"], json!({ "as": "no_code", "by": "dev-a", "why": "40 draws, in projects/game/draws.md" }));
    eq!(v(board.waiting("lead")), before, "it wakes nobody");
    v(board.update(lead, &json!({ "id": "T-2", "action": "reopen" })));
    v(board.update(b, &json!({ "id": "T-2", "action": "claim" })));
    eq!(v(board.update(b, &json!({ "id": "T-2", "action": "close", "as": "already-done", "note": "it is on main" })))["closed"]["as"], "already_done");

    v(board.update(a, &json!({ "id": "T-3", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-3", "done": "all", "next": "hand in", "branch": "x" })));
    throws(end(a, "T-3", json!({ "note": "x" })), "a reviewer looks at it");
    v(board.update(b, &json!({ "id": "T-4", "action": "claim" })));
    v(board.update(lead, &json!({ "id": "T-4", "action": "block", "as": "decision", "note": "Which lamp?" })));
    throws(end(b, "T-4", json!({ "note": "x" })), "Ask them to unblock it");
}

#[test]
fn the_last_task_of_a_goal_waits_for_all_others_by_itself() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Game", "body": "b" })));
    let add = |title: &str, after: Value| v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "b", "goal": "T-1", "depends_on": after })));
    throws(board.create_task(lead, &json!({ "summary": "s", "title": "x", "body": "b", "depends_on": ["all"] })), "which goal");
    add("Car", json!([]));
    let last = add("Play the whole", json!(["all"]));
    let last = s(&last["id"]).to_string();
    add("Road", json!([]));
    let after = add("Tell the leader", json!([last.clone()]));
    let left = || v(board.show_task(last[2..].parse().unwrap(), false))["after_all"].clone();
    eq!(left().as_array().unwrap().len(), 2, "also one made later, but not the one that waits for it");
    throws(board.update(a, &json!({ "id": last, "action": "claim" })), "the other tasks of T-1 must be done first");
    for id in left().as_array().unwrap().clone() {
        v(board.update(lead, &json!({ "id": id, "action": "close", "as": "not-needed", "note": "x" })));
    }
    eq!(left(), json!([]));
    v(board.task_log(&json!({ "id": after["id"] })));
    v(board.update(a, &json!({ "id": last, "action": "claim" })));
    eq!(v(board.edit_task(lead, &json!({ "id": last, "depends_on": [] })))["after_all"], Value::Null);
}

#[test]
fn a_message_that_only_confirms_wakes_nobody() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "b" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    let wakes = |text: &str| {
        let before = board.waiting("dev-a").unwrap();
        let sent = v(board.post(lead, &json!({ "to": "T-1", "text": text })));
        let woke = board.waiting("dev-a").unwrap() > before;
        assert_eq!(sent["hint"].is_null(), woke, "{text}");
        woke
    };
    for text in ["Noted, thanks.", "PR #12 seen, thanks.", "Choice check: smoke from the hood fits the brief. Stands; the leader can override."] {
        assert!(!wakes(text), "{text}");
    }
    for text in ["Noted. Please add the lamp too.", "Choice check: this does NOT fit the brief.", "Fits, but use the dark uniform.", "Use the blue one."] {
        assert!(wakes(text), "{text}");
    }
    v(board.post(a, &json!({ "to": "T-1", "text": "Is the blue one right?" })));
    assert!(wakes("Fits the brief."), "it was asked for");
}

#[test]
fn whoever_a_task_waits_for_says_that_it_is_there() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Car", "body": "b", "assignee": "dev-a" })));
    v(board.add_need(lead, &json!({ "id": "T-1", "title": "the model of dev-b" })));
    v(board.add_need(lead, &json!({ "id": "T-1", "title": "the road" })));
    eq!(v(board.meet_need(b, &json!({ "id": "N-1", "note": "projects/game/car.glb" })))["met"], true);
    throws(board.meet_need(b, &json!({ "id": "N-2", "note": "x" })), "");
    v(board.meet_need(a, &json!({ "id": "N-2", "note": "on main" })));
}

#[test]
fn a_version_stands_for_a_milestone_and_the_coordinator_is_asked_to_set_it_up() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("rev", "pr");
    for name in ["Race", "Golf"] {
        v(board.save_project(&LEADER, &json!({ "name": name, "target": "https://github.com/me/games" })));
    }
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    let add = |more: Value| {
        let mut input = json!({ "summary": "s", "title": "Police", "body": "b", "goal": "T-1", "assignee": "dev-a" });
        input.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        board.create_task(lead, &input)
    };
    let finish = |id: &Value| {
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in", "branch": "x", "commit": "abc1234" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ready", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": "x", "link": "https://github.com/me/games/pull/1" })));
        v(board.update(&LEADER, &json!({ "id": id, "action": "done", "note": "used it" })));
    };
    let asked = || filter(&v(board.read(&LEADER, &json!({ "id": "leader+lead" })))["messages"], |m| s(&m["text"]).contains("Set up versions")).as_array().unwrap().len();

    board.ask_for_versions().unwrap();
    eq!(asked(), 0, "nothing is there to show yet");
    let first = v(add(json!({ "title": "First" })));
    finish(&first["id"]);
    board.ask_for_versions().unwrap();
    board.ask_for_versions().unwrap();
    eq!(asked(), 1, "once, and only for the project with a goal");

    throws(add(json!({ "title": "Race version bump to 0.1.53" })), "stands for a milestone");
    throws(add(json!({ "title": "Raise the version number to 0.3" })), "stands for a milestone");
    v(add(json!({ "title": "Make the version visible in the menu" })));

    let made = v(add(json!({ "title": "Show it", "versioning": true })));
    matches(s(&made["body"]), r"(?s)export-subst.*also holds Golf.*only that of Race");
    throws(add(json!({ "title": "Show it again", "versioning": true })), "does that already");
    eq!(v(board.projects())[1]["versioning"], made["id"]);

    let plan = |input: Value| board.save_milestone(lead, &input);
    throws(plan(json!({ "project": "P-1", "version": "0.2" })), "what the leader finds new");
    throws(plan(json!({ "project": "P-1", "version": "next", "holds": ["x"] })), "such as 0.2");
    throws(board.save_milestone(a, &json!({ "project": "P-1", "version": "0.2", "holds": ["x"] })), "");
    v(plan(json!({ "project": "P-1", "version": "0.10", "holds": ["Boats"] })));
    v(plan(json!({ "project": "P-1", "version": "0.2", "holds": ["Police", "Weapons"] })));
    v(plan(json!({ "project": "P-2", "version": "golf 0.2", "holds": ["Sand"] })));
    let last = v(add(json!({ "title": "Weapons" })));
    throws(plan(json!({ "project": "P-2", "version": "golf 0.2", "last": last["id"] })), "no task of Golf");
    throws(plan(json!({ "project": "P-1", "version": "0.2", "last": first["id"] })), "done");
    let shown = v(plan(json!({ "project": "P-1", "version": "0.2", "last": last["id"] })));
    eq!(shown["milestones"][0]["version"], "0.2");
    eq!(shown["milestones"][0]["holds"], json!(["Police", "Weapons"]));
    matches(s(&v(board.show_task(number(&last["id"]), true))["version"]), "Set the version number to 0.2 in the same change");
    finish(&last["id"]);
    assert!(some(&v(board.read(&LEADER, &json!({ "id": last["id"] })))["messages"], |m| s(&m["text"]).contains("Race 0.2 is there. New in it:\n- Police\n- Weapons")));
    throws(plan(json!({ "project": "P-1", "version": "0.2", "holds": ["More"] })), "there already");

    v(board.save_milestone(&LEADER, &json!({ "project": "P-1", "version": "0.10", "remove": true })));
    eq!(v(plan(json!({ "project": "P-2", "version": "none", "why": "a text" })))["versioning"], "a text");
    let _ = pr;
}

#[test]
fn a_project_says_how_it_is_tested_and_who_hands_in_says_which_tests_came_with_it() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let rev = &team.enter("rev", "reviewer");
    let told = |actor: &Actor| join(&texts(&v(board.inbox(actor))["messages"]), "\n");
    let save = |more: Value| board.save_project(&LEADER, &merge(&[&json!({ "id": "P-1" }), &more]));
    v(board.save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game", "about": "A game." })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Cars", "body": "x", "project": "P-1" })));
    let hand_in = |id: &str, more: Value| {
        v(board.create_task(lead, &json!({ "title": id, "summary": "s", "body": "x", "goal": "T-1", "assignee": "dev-a", "allow_overlap": true })));
        let claimed = v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "x", "next": "y" })));
        (claimed, board.update(a, &merge(&[&json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "branch": id }), &more])))
    };
    throws(hand_in("T-2", json!({})).1, "which tests came with this change[\\s\\S]*Game is tested[\\s\\S]*comes with a small test");
    matches(s(&v(board.show_task(2, true))["project"]["testing"]), "When you repair a fault, first write a test");
    v(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok", "odd": "wheels", "decided": ["nothing"], "pushed": true, "branch": "T-2", "tests": "none: only colours" })));
    matches(&told(rev), "Tests: none: only colours[\\s\\S]*Odd, or not tried: wheels[\\s\\S]*Read what they say about tests");
    // What the leader writes takes the place of that, and other tests come on top.
    throws(board.save_project(lead, &json!({ "id": "P-1", "testing": "none" })), "leader");
    throws(save(json!({ "other_tests": [{ "what": "Drive", "who": "you", "when": "change" }] })), "who does it");
    v(save(json!({ "testing": "Only by hand.", "other_tests": [{ "what": "Drive one street", "who": "pr", "when": "change" }, { "what": "Play on a phone", "who": "dev", "when": "version" }, { "what": "Sound", "who": "pr", "when": "asked" }] })));
    let testing = v(board.show_task(2, true))["project"]["testing"].clone();
    eq!(testing, "Only by hand.\n- For every change, the reviewer: Drive one street\n- Before a version is there, the developer: Play on a phone\n- Only when the task asks for it, the reviewer: Sound");
    v(hand_in("T-3", json!({ "tests": "Two for the wheels, all pass" })).1);
    let words = told(rev);
    matches(&words, "test this too:\n- Drive one street");
    assert!(!words.contains("Sound") && !words.contains("phone"));
    // The words of the board itself are not kept, so that better ones reach every project.
    let back = v(save(json!({ "testing": agent_comms::board::TESTING })));
    eq!(back.get("testing").cloned().unwrap_or(Value::Null), Value::Null);
}

#[test]
fn the_coordinator_is_asked_once_a_day_to_let_github_run_the_tests() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Cars", "body": "x", "project": "P-1" })));
    let asked = || {
        board.ask_for_tests().unwrap();
        count(&filter(&v(board.history(&format!("dm:{}+leader", lead.name), None, 50)), |m| is(s(&m["text"]), "Let GitHub run the tests of Game")))
    };
    team.pass(24 * 60);
    eq!(asked(), 0, "nothing is there to test");
    v(board.create_task(lead, &json!({ "title": "Wheels", "summary": "s", "body": "x", "goal": "T-1", "assignee": "dev-a" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "tests": "one", "pushed": true, "branch": "T-2", "link": "https://github.com/me/game/pull/1" })));
    v(board.update(&LEADER, &json!({ "id": "T-2", "action": "done" })));
    eq!(asked(), 1);
    eq!(asked(), 1, "once");
    let made = v(board.create_task(lead, &json!({ "title": "Game is tested on GitHub", "summary": "s", "body": "None are there.", "goal": "T-1", "testing": true })));
    matches(s(&made["body"]), "None are there[\\s\\S]*github/workflows");
    team.pass(25 * 60);
    eq!(asked(), 1, "somebody does it");
    v(board.update(lead, &json!({ "id": made["id"], "action": "cancel", "note": "Later." })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "Open the page.", "short": "nothing" })));
    eq!(asked(), 1, "the goal is handed in, and nobody works on it");
    v(board.create_task(lead, &json!({ "title": "Horn", "summary": "s", "body": "x", "goal": "T-1", "assignee": "dev-a" })));
    eq!(asked(), 2, "work goes on after it was handed in");
    throws(board.no_tests(a, &json!({ "project": "P-1", "what": "none", "why": "x" })), "coordinator|leader");
    v(board.no_tests(lead, &json!({ "project": "P-1", "what": "none", "why": "They run already." })));
    team.pass(25 * 60);
    eq!(asked(), 2);
}

#[test]
fn a_small_goal_wants_no_more_than_the_leader_named() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Cars", "body": "x", "project": "P-1", "scale": "quick" })));
    let told = |words: &str| {
        board.ask_for_tests().unwrap();
        board.ask_for_versions().unwrap();
        board.ask_for_work().unwrap();
        count(&filter(&v(board.history(&format!("dm:{}+leader", lead.name), None, 50)), |m| s(&m["text"]).contains(words)))
    };
    let submit = json!({ "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "tests": "one", "pushed": true });
    for (id, title) in [("T-2", "Wheels"), ("T-3", "Horn")] {
        v(board.create_task(lead, &json!({ "title": title, "summary": "s", "body": "x", "goal": "T-1", "assignee": "dev-a" })));
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        if id == "T-2" {
            v(board.save(a, &json!({ "id": id, "done": "x", "next": "y" })));
            v(board.update(a, &merge(&[&submit, &json!({ "id": id, "branch": id, "link": "https://github.com/me/game/pull/1" })])));
            v(board.update(&LEADER, &json!({ "id": id, "action": "done" })));
        }
    }
    let before = told("no assigned work");
    team.pass(24 * 60 + 10);
    eq!(told("no assigned work"), before, "dev-b is free, and that is all right");
    eq!(told("run the tests of Game"), 0);
    eq!(told("Set up versions for Game"), 0);
    v(board.report(lead, &json!({ "as": "waiting", "note": "For the horn." })));
    v(board.edit_task(&LEADER, &json!({ "id": "T-1", "scale": "normal" })));
    eq!(told("run the tests of Game"), 1);
    eq!(told("Set up versions for Game"), 1);
}

#[test]
fn a_yes_to_a_question_publishes_what_the_question_names() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let project = v(board.save_project(&LEADER, &json!({ "name": "Site", "target": "https://github.com/me/site", "live": true })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Site", "body": "x", "project": project["id"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "Page", "body": "x" })));
    v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": "More", "body": "x" })));
    let ask = |words: &str, publish: Value| board.open_question(lead, &json!({ "id": "T-1", "questions": [format!("The new page is ready and was tried by the team. {words} | Yes")], "needs": "permission", "looked": "nothing", "publish": publish }));
    throws(ask("May we publish it?", json!(["T-2"])), "T-2 does not wait to go online");
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y", "branch": "page" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "x", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" })));
    v(board.update(pr, &json!({ "id": "T-2", "action": "approve", "note": "tried it", "link": "https://github.com/me/site/pull/1", "changes": "a new page" })));
    let waits = || v(board.show_task(2, false))["to_publish"].clone();
    let answer = |words: &str| {
        let open = v(board.show_task(1, false))["questions"]["list"][0]["question"].clone();
        v(board.answer(&LEADER, &json!({ "id": "T-1", "questions": [open], "answers": [words] })))
    };
    throws(ask("May we publish it?", Value::Null), "T-2 waits for the leader to publish.*--publish T-2");
    v(ask("May we publish it?", json!(["T-2"])));
    eq!(v(board.show_task(1, false))["questions"]["list"][0]["choice"], "Yes, publish");
    answer("You decide");
    eq!(waits(), true, "no yes");
    v(ask("May we publish it today?", json!(["T-2"])));
    answer("Yes, but without the picture");
    eq!(waits(), true, "that is no plain yes");
    v(ask("May we publish it now?", json!(["T-2"])));
    answer("Approved");
    eq!(waits(), false);
    matches(&join(&texts(&v(board.inbox(a))["messages"]), "\n"), "says yes to T-2: put it online now");
}

#[test]
fn what_a_coordinator_writes_in_general_reaches_its_team() {
    let team = setup();
    let board = team.board();
    let told = v(board.post(&team.lead, &json!({ "to": "general", "text": "The leader wants only the car." })))["told"].clone();
    eq!(told, json!(["dev-a", "dev-b"]));
    eq!(board.waiting("dev-a").unwrap(), 0, "nobody is woken for it");
    matches(&join(&texts(&v(board.inbox(&team.a))["messages"]), "\n"), "only the car");
}

#[test]
fn a_changed_role_is_named_with_who_changed_it_and_only_the_newest_notice_stays_unread() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.inbox(a));
    let notices = || filter(&v(board.inbox(a))["messages"], |m| s(&m["text"]).starts_with("Your instructions or your place"));
    v(board.place_seat(lead, &json!({ "name": "dev-a", "role": "pr" })));
    matches(s(&v(board.briefing("dev-a"))["about_your_role"]), "^You are Reviewer for now, and your own role is Coder");
    v(board.place_seat(lead, &json!({ "name": "dev-a", "role": "dev" })));
    v(board.place_seat(lead, &json!({ "name": "dev-a", "role": "pr" })));
    let seen = notices();
    eq!(count(&seen), 1, "the older ones are out of date");
    matches(s(&seen[0]["text"]), r"Your role is Reviewer for now, from lead\. Your own role is Coder\. Read ~/src/AGENTS\.md again");
    v(board.place_seat(lead, &json!({ "name": "dev-a", "role": "dev" })));
    matches(s(&notices()[0]["text"]), r"Your role is Coder, from lead\. Read");
    matches(s(&v(board.briefing("dev-a"))["about_your_role"]), "^It can change at any time, so keep it out of your memory");
}

#[test]
fn a_review_goes_to_who_has_no_task_of_their_own_and_moves_on_when_its_reviewer_is_at_one() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    // "arev" comes before "rev" in every list.
    for (name, vm, address) in [("arev", "agent-8", "10.87.0.18"), ("rev", "agent-9", "10.87.0.19")] {
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "pr", "reports_to": "lead" })));
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": address })));
        v(board.join(&json!({ "code": v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })))["code"], "thread": "vibe" }), Some(vm)));
        board.note_vm(vm, "ready", "").unwrap();
    }
    let arev = json!({ "name": "arev", "role": "pr" });
    let own = |title: &str| {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "assignee": "arev", "allow_overlap": true })))["id"].clone();
        v(board.update(&actor(&arev), &json!({ "id": id, "action": "claim" })));
        id
    };
    let hand_in = |title: &str| {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "assignee": "dev-a", "allow_overlap": true })))["id"].clone();
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": format!("b-{}", s(&id)) })));
        id
    };
    let early = hand_in("Early");
    eq!(v(board.to_review("arev")), json!([early]), "both are free");
    own("Build it");
    let next = hand_in("Next");
    eq!(v(board.to_review("rev")), json!([next]), "who builds something comes last");
    v(board.update(&actor(&json!({ "name": "rev", "role": "pr" })), &json!({ "id": next, "action": "reject", "note": "no" })));
    board.share_reviews().unwrap();
    eq!(v(board.to_review("arev")), json!([early]), "it just came");
    team.pass(6);
    board.share_reviews().unwrap();
    eq!(json!([v(board.to_review("arev")), v(board.to_review("rev"))]), json!([[], [early]]));

    // rev gets a new place, and keeps its review while it starts there.
    v(board.add_vm(&LEADER, &json!({ "name": "agent-7", "address": "10.87.0.17" })));
    let code = v(board.set_vm(&LEADER, &json!({ "seat": "rev", "vm": "agent-7" })))["code"].clone();
    team.pass(2);
    board.share_reviews().unwrap();
    eq!(v(board.to_review("rev")), json!([early]), "it only moves");
    team.pass(9);
    board.share_reviews().unwrap();
    eq!(v(board.to_review("arev")), json!([early]), "it did not come back");
    v(board.join(&json!({ "code": code, "thread": "vibe" }), Some("agent-7")));
    board.note_vm("agent-7", "ready", "").unwrap();
    team.pass(1);
    board.share_reviews().unwrap();
    eq!(v(board.to_review("arev")), json!([early]), "it just got it, so it does not go back at once");
    team.pass(10);
    board.share_reviews().unwrap();
    eq!(v(board.to_review("rev")), json!([early]), "it still waits behind other work");
}

#[test]
fn nobody_gets_another_role_while_a_reviewer_has_nothing_to_do() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    for (name, vm, address) in [("arev", "agent-8", "10.87.0.18"), ("rev", "agent-9", "10.87.0.19")] {
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "pr", "reports_to": "lead" })));
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": address })));
        v(board.join(&json!({ "code": v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })))["code"], "thread": "vibe" }), Some(vm)));
        board.note_vm(vm, "ready", "").unwrap();
    }
    for title in ["One", "Two", "Three", "Four", "Five", "Six"] {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "x", "assignee": "dev-a", "allow_overlap": true })))["id"].clone();
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ran it", "branch": format!("b-{}", s(&id)) })));
        // Refused when it is there already.
        let _ = board.update(lead, &json!({ "id": id, "action": "assign", "to": "arev" }));
    }
    team.pass(6);
    eq!(v(board.to_review("rev")), json!([]));
    board.offer_tasks().unwrap();
    let role = |name: &str| find(&v(board.seats()), |x| x["name"] == name)["role"].clone();
    eq!(json!([role("dev-a"), role("dev-b")]), json!(["dev", "dev"]), "rev can take them");
    board.share_reviews().unwrap();
    eq!(count(&v(board.to_review("rev"))), 1);
}

#[test]
fn a_note_about_the_work_stays_out_of_a_public_repository() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let id = v(board.create_task(lead, &json!({ "summary": "s", "title": "One", "body": "x", "assignee": "dev-a" })))["id"].clone();
    let found = LeakCheck { notes: ["T-1", "T-34"].map(|what| Leak { what: what.into(), file: "a.js".into(), commit: String::new(), ours: false }).to_vec(), ..Default::default() };
    let hand = |more: Value| board.note_leaks(a, &merge(&[&json!({ "id": id, "action": "submit" }), &more]), &found);
    throws(hand(json!({})), r"notes about the team's own work: T-1 in a\.js\. Nobody");
    hand(json!({ "not_secret": "the name of a robot" })).unwrap();
    hand(json!({ "action": "approve" })).unwrap();
    board.note_leaks(a, &json!({ "id": id, "action": "submit" }), &LeakCheck { notes: found.notes[1..].to_vec(), ..Default::default() }).unwrap();
    matches(s(&v(board.guide("dev-a"))["AGENTS.md"]), "neither can the leader");
}

/// A project with a goal, and a way to finish tasks in it.
fn made_in<'a>(board: &'a Board, lead: &'a Actor, a: &'a Actor) -> impl Fn(&str, &str) -> Value + 'a {
    move |goal: &str, title: &str| {
        let id = v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "b", "goal": goal, "assignee": a.name, "allow_overlap": true })))["id"].clone();
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "all", "next": "hand in", "branch": "x", "commit": "abc1234" })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ready", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": format!("b-{}", s(&id)), "link": "https://github.com/me/game/pull/1" })));
        v(board.update(&LEADER, &json!({ "id": id, "action": "done", "note": "used it" })));
        id
    }
}

#[test]
fn when_the_work_runs_out_somebody_tries_everything_together() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    let make = made_in(&board, lead, a);
    let checks = || filter(&v(board.tasks(true)), |t| s(&t["title"]).contains("Try everything together"));
    team.pass(1);
    make("T-1", "One");
    team.pass(6);
    board.check_together().unwrap();
    eq!(count(&checks()), 0, "one change was tried in its review");
    make("T-1", "Two");
    board.check_together().unwrap();
    eq!(count(&checks()), 0, "there may be more in a moment");
    let more = v(board.create_task(lead, &json!({ "summary": "s", "title": "Three", "body": "b", "goal": "T-1" })))["id"].clone();
    team.pass(6);
    board.check_together().unwrap();
    eq!(count(&checks()), 0, "something is left to do");
    v(board.update(lead, &json!({ "id": more, "action": "close", "as": "not_needed", "note": "no" })));
    throws(board.set_check_rule(lead, &json!({ "may": "never" })), "leader");
    throws(board.set_check_rule(&LEADER, &json!({ "may": "often" })), "Choose");
    throws(board.save_project(lead, &json!({ "id": "P-1", "check_rule": "never" })), "leader");
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "check_rule": "never" })));
    board.check_together().unwrap();
    eq!(count(&checks()), 0, "the project says never");
    board.set_check_rule(&LEADER, &json!({ "may": "never" })).unwrap();
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "check_rule": "end" })));
    board.check_together().unwrap();
    board.check_together().unwrap();
    eq!(count(&checks()), 1, "the closer choice goes first, and it comes once");
    let check = checks()[0]["id"].clone();
    let whole = v(board.show_task(number(&check), true));
    matches(s(&whole["body"]), &format!(r"- T-2 One\n- T-3 Two\n\n[\s\S]*issue {} [\s\S]*done {0} --note", s(&check)));
    eq!(whole["goal"], "T-1");
    let b = &team.b;
    v(board.update(b, &json!({ "id": check, "action": "claim" })));
    let problem = |who: &Actor| board.raise_issue(who, &json!({ "id": check, "title": "The jet falls through the road", "summary": "s", "body": "b" }));
    throws(problem(a), "Only a reviewer");
    v(problem(b));
    v(board.update(b, &json!({ "id": check, "action": "done", "note": "drove and flew" })));
    team.pass(6);
    board.check_together().unwrap();
    eq!(count(&checks()), 1, "nothing was merged since");
}

#[test]
fn what_goes_online_from_another_project_waits_until_somebody_tried_all_of_it() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    for (name, live) in [("Game", false), ("Site", true)] {
        v(board.save_project(&LEADER, &json!({ "name": name, "target": format!("https://github.com/me/{name}"), "live": live })));
    }
    for project in ["P-1", "P-2"] {
        v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": project, "body": "b", "project": project })));
    }
    let make = made_in(&board, lead, a);
    team.pass(1);
    make("T-1", "One");
    team.pass(1);
    let two = make("T-1", "Two");
    let publish = v(board.create_task(lead, &json!({ "summary": "s", "title": "Publish", "body": "b", "goal": "T-2", "depends_on": [two] })))["id"].clone();
    // Other work goes on.
    v(board.create_task(lead, &json!({ "summary": "s", "title": "More", "body": "b", "goal": "T-1" })));
    throws(board.update(&team.b, &json!({ "id": publish, "action": "claim" })), "try all of Game together first");
    board.check_together().unwrap();
    let check = find(&v(board.tasks(true)), |t| s(&t["title"]).contains("Try everything together"))["id"].clone();
    throws(board.update(&team.b, &json!({ "id": publish, "action": "claim" })), &format!("{} must be done first", s(&check)));
    v(board.update(&team.b, &json!({ "id": check, "action": "claim" })));
    team.pass(1);
    // Merged meanwhile: it does not hold the publishing up again.
    make("T-1", "Three");
    make("T-1", "Four");
    v(board.update(&team.b, &json!({ "id": check, "action": "done", "note": "drove" })));
    v(board.update(&team.b, &json!({ "id": publish, "action": "claim" })));
}

#[test]
fn the_coordinator_hears_when_much_is_finished_under_one_version_number() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Race", "target": "https://github.com/me/race" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    let show = v(board.create_task(lead, &json!({ "summary": "s", "title": "Show it", "body": "b", "goal": "T-1", "versioning": true, "assignee": "dev-a" })))["id"].clone();
    v(board.update(a, &json!({ "id": show, "action": "claim" })));
    v(board.update(a, &json!({ "id": show, "action": "done", "note": "is there" })));
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.4", "holds": ["Houses"] })));
    let told = || filter(&v(board.read(&LEADER, &json!({ "id": "leader+lead" })))["messages"], |m| s(&m["text"]).contains("still shows"));
    let make = made_in(&board, lead, a);
    team.pass(25 * 60);
    for n in 0..9 {
        make("T-1", &format!("Part {n}"));
    }
    let last = v(board.create_task(lead, &json!({ "summary": "s", "title": "Last", "body": "b", "goal": "T-1" })))["id"].clone();
    board.remind_versions().unwrap();
    eq!(count(&told()), 0);
    make("T-1", "Part 10");
    board.remind_versions().unwrap();
    board.remind_versions().unwrap();
    eq!(count(&told()), 1, "once a day");
    matches(s(&told()[0]["text"]), r"10 tasks were finished since\. 0\.4 is planned, but no task finishes it[\s\S]*- Houses[\s\S]*milestone P-1 0\.4 --last T-3");
    throws(board.create_task(lead, &json!({ "summary": "s", "title": "Race: set the version to 0.5", "body": "b", "goal": "T-1" })), "stands for a milestone");
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Race: set the version to 0.4", "body": "b", "goal": "T-1" })));
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.4", "last": last })));
    team.pass(25 * 60);
    board.remind_versions().unwrap();
    eq!(count(&told()), 1, "a task finishes it now");
}

#[test]
fn a_review_reads_first_and_tries_its_own_change_and_the_whole_is_used_once_for_a_version() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    v(board.save_project(&LEADER, &json!({ "name": "Race", "target": "https://github.com/me/race" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "A race.", "project": "P-1" })));
    for title in ["Road", "Police", "Later"] {
        v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": title, "body": "b" })));
    }
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.2", "holds": ["A road with bends", "Police that follow"], "last": "T-3" })));
    let hand_in = |id: &str| {
        v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "x", "next": "y", "branch": format!("b-{id}") })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "seen": "a road with lanes", "looks": if id == "T-2" { 0 } else { 2 } })));
        join(&texts(&v(board.inbox(pr))["messages"]), "\n")
    };
    let review = |id: &str, by: &Actor| v(board.read(by, &json!({ "id": id })))["task"]["your_review"].clone();
    let told = hand_in("T-2");
    matches(&told, r"Read the change first, and judge how it is built\. Run the tests of what it changed[\s\S]*Open it only when it is mainly about how something looks[\s\S]*not the whole\. After about 2 looks");
    lacks(&told, "finishes version");
    matches(&told, r"Seen by the developer: a road with lanes\nThe board counted no look");
    eq!(json!([review("T-2", pr), review("T-2", lead)]), json!(["this change", null]));
    throws(board.update(pr, &json!({ "id": "T-2", "action": "approve" })), "what you did not try");
    v(board.update(pr, &json!({ "id": "T-2", "action": "approve", "note": "read it, tests pass" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "done", "note": "ok" })));
    let told = hand_in("T-3");
    matches(&told, r"finishes version 0\.2, so you also use the whole once[\s\S]*- A road with bends\n- Police that follow");
    lacks(&told, "not the whole");
    lacks(&told, "counted no look");
    eq!(review("T-3", pr), "the whole");
}

#[test]
fn work_is_reviewed_on_another_model_when_possible() {
    let team = housed();
    let (board, lead) = (team.board(), &team.lead);
    for (n, name) in ["pr-like", "pr-other"].iter().enumerate() {
        v(board.open_seat(&LEADER, &json!({ "name": name, "role": "pr", "reports_to": "lead" })));
        let vm = format!("agent-{}", 8 + n);
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", 18 + n) })));
        v(board.join(&json!({ "code": v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })))["code"], "thread": "vibe" }), Some(&vm)));
        board.note_vm(&vm, "ready", "").unwrap();
    }
    let (like, other) = (Actor::new("pr-like", "pr"), Actor::new("pr-other", "pr"));
    for (name, model) in [("dev-a", "small"), ("dev-b", "small"), ("pr-like", "small-2"), ("pr-other", "large")] {
        board.note_model(name, model).unwrap();
    }
    let hand_in = |id: i64, by: &Actor| {
        v(board.create_task(lead, &json!({ "summary": "s", "title": format!("Task {id}"), "body": "b" })));
        v(board.update(by, &json!({ "id": format!("T-{id}"), "action": "claim" })));
        v(board.save(by, &json!({ "id": format!("T-{id}"), "done": "x", "next": "y" })));
        v(board.update(by, &json!({ "id": format!("T-{id}"), "action": "submit", "note": "ok" })));
        v(board.show_task(id, true))["reviewer"].clone()
    };
    eq!(json!([hand_in(1, &team.a), hand_in(2, &team.a)]), json!(["pr-other", "pr-other"]));
    // Too much there, so one on the same model helps.
    eq!(hand_in(3, &team.a), "pr-like");
    board.set_care(&LEADER, &json!({ "review_model": "always" })).unwrap();
    eq!(hand_in(4, &team.a), "pr-other");
    board.set_care(&LEADER, &json!({ "review_model": "any" })).unwrap();
    eq!(hand_in(5, &team.a), "pr-like");
    // pr-like becomes free. What waits at pr-other stays there for a while, and always when that is chosen.
    for id in [3, 5] {
        v(board.update(&like, &json!({ "id": format!("T-{id}"), "action": "done", "note": "ok" })));
    }
    let at = |who: &str| board.to_review(who).unwrap().len();
    board.set_care(&LEADER, &json!({ "review_model": "first" })).unwrap();
    v(board.read(&other, &json!({ "id": "T-1" })));
    team.pass(6);
    board.share_reviews().unwrap();
    eq!(json!([at("pr-like"), at("pr-other")]), json!([0, 3]));
    board.set_care(&LEADER, &json!({ "review_model": "always" })).unwrap();
    team.pass(20);
    board.share_reviews().unwrap();
    eq!(json!([at("pr-like"), at("pr-other")]), json!([0, 3]));
    board.set_care(&LEADER, &json!({ "review_model": "first" })).unwrap();
    board.share_reviews().unwrap();
    eq!(json!([at("pr-like"), at("pr-other")]), json!([1, 2]));
    // Without a reviewer on another model, one on the same does it.
    v(board.set_duty(&LEADER, &json!({ "seat": "pr-other", "duty": "off" })));
    board.set_care(&LEADER, &json!({ "review_model": "always" })).unwrap();
    eq!(hand_in(6, &team.b), "pr-like");
}

#[test]
fn the_leader_chooses_how_thorough_the_team_works_and_the_choice_of_a_project_goes_first() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    v(board.save_project(&LEADER, &json!({ "name": "Race", "target": "https://github.com/me/race" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "A race.", "project": "P-1" })));
    for title in ["Road", "Police", "Later"] {
        v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": title, "body": "b" })));
    }
    let hand_in = |id: &str| {
        let claimed = v(board.update(a, &json!({ "id": id, "action": "claim" })));
        v(board.save(a, &json!({ "id": id, "done": "x", "next": "y", "branch": format!("b-{id}") })));
        v(board.update(a, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x" })));
        (claimed["limits"].clone(), join(&texts(&v(board.inbox(pr))["messages"]), "\n"))
    };
    let read = |id: &str| { let task = v(board.read(pr, &json!({ "id": id })))["task"].clone(); json!([task["your_review"], task["limits"]]) };
    throws(board.set_care(lead, &json!({ "review_looks": "none" })), "leader");
    throws(board.set_care(&LEADER, &json!({ "review_looks": "7" })), "Choose one of these for review_looks: 2, 5");
    throws(board.set_care(&LEADER, &json!({ "other": "7" })), "what to change");
    throws(board.save_project(lead, &json!({ "id": "P-1", "review_looks": "none" })), "leader");
    throws(board.save_project(&LEADER, &json!({ "id": "P-1", "review_looks": "7" })), "Choose one");
    board.set_code_rule(&LEADER, &json!({ "may": "fix" })).unwrap();
    // As usual, the commands of the agents need to hear nothing.
    let (limits, _) = hand_in("T-2");
    eq!(limits, json!(null));
    eq!(read("T-2"), json!(["this change", null]));
    v(board.update(pr, &json!({ "id": "T-2", "action": "approve", "note": "ok" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "done", "note": "ok" })));
    board.set_care(&LEADER, &json!({ "review_opens": "all", "review_looks": "none", "review_repairs": "any", "review_whole": "change", "long_work": "60" })).unwrap();
    board.set_care(&LEADER, &json!({ "dev_seen": "no" })).unwrap();
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "long_work": "never" })));
    eq!(board.care().unwrap()["long_work"], "60");
    eq!(v(board.projects())[0]["long_work"], "never");
    let (limits, told) = hand_in("T-3");
    eq!(limits, json!({ "review_looks": "none", "dev_seen": "no", "long_work": "never" }));
    matches(&told, r"use everything it changed[\s\S]*also when a part has to be built again[\s\S]*use the whole once");
    lacks(&told, "decide with what you know");
    eq!(read("T-3")[0], "the whole");
    v(board.update(pr, &json!({ "id": "T-3", "action": "approve", "note": "ok" })));
    v(board.update(a, &json!({ "id": "T-3", "action": "done", "note": "ok" })));
    // An empty choice is that of every project again. The last task of the goal is not tried as a whole when that is never wanted.
    v(board.save_project(&LEADER, &json!({ "id": "P-1", "long_work": "", "review_opens": "never", "review_whole": "never" })));
    let (limits, told) = hand_in("T-4");
    eq!(limits["long_work"], "60");
    matches(&told, "Do not open it");
    lacks(&told, "the whole");
    eq!(read("T-4")[0], "this change");
}

#[test]
fn the_leader_closes_a_goal_that_was_handed_in_also_when_more_was_planned_into_it_since() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Shop", "target": "https://github.com/me/shop" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Online", "body": "Put it online.", "project": "P-1" })));
    let add = |title: &str| v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": title, "body": "b" })));
    let close = || board.update(&LEADER, &json!({ "id": "T-1", "action": "done" }));
    add("First");
    // Before it is handed in, its work is not over.
    throws(close(), "T-2. Finish or cancel them first");
    v(board.update(lead, &json!({ "id": "T-2", "action": "cancel", "note": "x" })));
    v(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "open it", "short": "nothing" })));
    add("Next upload");
    add("Now at work");
    v(board.update(a, &json!({ "id": "T-4", "action": "claim" })));
    throws(close(), "works on T-4 of T-1 now");
    v(board.update(lead, &json!({ "id": "T-4", "action": "cancel", "note": "x" })));
    v(board.inbox(lead));
    eq!(v(close())["status"], "done");
    let left = v(board.show_task(3, true));
    eq!(json!([left["status"], left["goal"], left["project"]["name"], left["target"]["repo"]]), json!(["open", null, "Shop", "https://github.com/me/shop"]));
    matches(&join(&texts(&v(board.inbox(lead))["messages"]), "\n"), "Nobody had begun T-3, so it goes on without it");
    v(board.update(a, &json!({ "id": "T-3", "action": "claim" })));
}

/// Two teams: the usual one with lead, dev-a and dev-b, and one with solo and pal, which works on P-2.
fn two_teams() -> (Team, Actor, Actor) {
    let team = setup();
    let pal = team.enter("pal", "dev");
    team.enter("solo", "dev");
    let board = team.board();
    for name in ["Race", "Shop"] {
        v(board.save_project(&LEADER, &json!({ "name": name, "about": "x", "target": format!("https://github.com/me/{}", name.to_lowercase()) })));
    }
    v(board.save_team(&LEADER, &json!({ "name": "Mistral", "agents": ["solo", "pal"], "coordinator": "solo", "projects": ["P-2"] })));
    drop(board);
    (team, Actor::new("solo", "coordinator"), pal)
}

#[test]
fn a_team_works_on_its_own_projects_and_nobody_else_does() {
    let (team, solo, pal) = two_teams();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    eq!(json!([board.seat("solo").unwrap().role, board.seat("solo").unwrap().team_id, board.seat("dev-a").unwrap().team_id]), json!(["coordinator", 1, null]));
    matches(&texts(&v(board.inbox(&solo))["messages"]).to_string(), r"You coordinate the team Mistral now\. New in it: Shop \(P-2\)");
    v(board.inbox(lead));
    for (title, project) in [("Race", "P-1"), ("Shop", "P-2")] {
        v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": title, "body": "b", "project": project })));
    }
    // Each coordinator hears of its own goal only, and plans only that.
    matches(&texts(&v(board.inbox(&solo))["messages"]).to_string(), "T-2");
    lacks(&texts(&v(board.inbox(lead))["messages"]).to_string(), "T-2");
    let add = |by: &Actor, goal: &str| board.create_task(by, &json!({ "summary": "s", "title": format!("For {goal}"), "body": "b", "goal": goal }));
    throws(add(lead, "T-2"), "Shop belongs to the team Mistral, and you are in the usual team");
    throws(add(&solo, "T-1"), "Race belongs to the usual team");
    throws(board.create_task(&solo, &json!({ "summary": "s", "title": "x", "body": "b" })), "Say for which project");
    v(add(lead, "T-1"));
    v(add(&solo, "T-2"));
    throws(board.update(a, &json!({ "id": "T-4", "action": "claim" })), "T-4 is for the team Mistral, and dev-a is in another one");
    throws(board.update(&pal, &json!({ "id": "T-3", "action": "claim" })), "T-3 is for the usual team");
    throws(board.update(lead, &json!({ "id": "T-4", "action": "assign", "to": "pal" })), "belongs to the team Mistral");
    throws(board.update(lead, &json!({ "id": "T-2", "action": "submit", "note": "x", "short": "nothing" })), "belongs to the team Mistral");
    throws(board.place_seat(&LEADER, &json!({ "name": "pal", "reports_to": "lead" })), "another team");
    v(board.update(&pal, &json!({ "id": "T-4", "action": "claim" })));
    v(board.save(&pal, &json!({ "id": "T-4", "done": "x", "next": "y", "branch": "b" })));
    v(board.inbox(lead));
    v(board.inbox(&solo));
    v(board.update(&pal, &json!({ "id": "T-4", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "seen": "x" })));
    // Without a reviewer its coordinator checks it.
    eq!(json!([board.waiting("lead").unwrap(), board.waiting("solo").unwrap()]), json!([0, 1]));
}

#[test]
fn a_reviewer_of_another_team_gets_no_work_but_finishes_what_it_has() {
    let (team, solo, pal) = two_teams();
    let pr = team.enter("pr-1", "pr");
    let (board, lead) = (team.board(), &team.lead);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Shop", "body": "b", "project": "P-2" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    let hand_in = |id: &str, by: &Actor, boss: &Actor, goal: &str| {
        v(board.create_task(boss, &json!({ "summary": "s", "title": id, "body": "b", "goal": goal })));
        v(board.update(by, &json!({ "id": id, "action": "claim" })));
        v(board.save(by, &json!({ "id": id, "done": "x", "next": "y", "branch": id })));
        v(board.update(by, &json!({ "id": id, "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "seen": "x" })));
    };
    hand_in("T-3", &pal, &solo, "T-1");
    eq!(board.to_review("pr-1").unwrap(), Vec::<String>::new());
    hand_in("T-4", &team.a, lead, "T-2");
    eq!(board.to_review("pr-1").unwrap(), ["T-4"]);
    v(board.update(&pr, &json!({ "id": "T-4", "action": "reject", "note": "wheels are missing" })));
    v(board.save(&team.a, &json!({ "id": "T-4", "done": "wheels", "next": "y" })));
    v(board.update(&team.a, &json!({ "id": "T-4", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "seen": "x" })));
    v(board.save_team(&LEADER, &json!({ "id": 1, "name": "Mistral", "agents": ["solo", "pal", "pr-1"], "coordinator": "solo", "projects": ["P-2"] })));
    eq!(json!(board.to_review("pr-1").unwrap()), json!(["T-3", "T-4"]));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Later", "body": "b", "goal": "T-2" })));
    v(board.update(&pr, &json!({ "id": "T-4", "action": "approve", "note": "ok" })));
}

#[test]
fn a_team_needs_a_coordinator_and_somebody_who_codes_and_the_others_go_on() {
    let (team, solo, _) = two_teams();
    let board = team.board();
    let save = |id: Option<i64>, name: &str, agents: Value, boss: &str, projects: Value| board.save_team(&LEADER, &json!({ "id": id, "name": name, "agents": agents, "coordinator": boss, "projects": projects }));
    throws(board.save_team(&solo, &json!({ "name": "x", "agents": ["solo"], "coordinator": "solo", "projects": [] })), "leader");
    throws(save(None, "mistral", json!(["dev-a"]), "dev-a", json!([])), "Another team has this name");
    throws(save(Some(1), "Mistral", json!(["solo"]), "solo", json!(["P-2"])), "lacks somebody who codes");
    throws(save(Some(1), "Mistral", json!(["pal"]), "solo", json!(["P-2"])), "has to be in it");
    // The usual team still has work.
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    throws(save(None, "All", json!(["lead", "dev-a"]), "lead", json!([])), "Then the usual team has unfinished work and lacks a coordinator");
    eq!(count(&json!(board.teams().unwrap())), 1, "nothing of it was kept");
    // One that stops later is no surprise for long.
    let told = || filter(&v(board.history("#alerts", None, 30)), |m| is(s(&m["text"]), "cannot go on"));
    v(board.set_duty(&LEADER, &json!({ "seat": "pal", "duty": "off" })));
    board.check_teams().unwrap();
    eq!(count(&told()), 0, "it has no work");
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Shop", "body": "b", "project": "P-2" })));
    board.check_teams().unwrap();
    board.check_teams().unwrap();
    eq!(count(&told()), 1);
    matches(s(&told()[0]["text"]), "The team Mistral cannot go on: it has unfinished work, and lacks somebody who codes");
    // Work that was given and not begun goes to whoever works there, and who only coordinated gets its role back.
    v(board.create_task(&team.lead, &json!({ "summary": "s", "title": "Road", "body": "b", "goal": "T-1", "assignee": "dev-a" })));
    v(save(Some(1), "Mistral", json!(["solo", "pal", "dev-a"]), "solo", json!(["P-2"])));
    eq!(v(board.show_task(3, true))["assignee"], json!(null));
    v(board.delete_team(&LEADER, &json!({ "id": 1 })));
    let seat = board.seat("solo").unwrap();
    eq!(json!([seat.role, seat.team_id, board.teams().unwrap()]), json!(["dev", null, []]));
    eq!(v(board.projects())[1]["team"], json!(null));
}

#[test]
fn a_saved_setup_also_keeps_the_teams() {
    let (team, ..) = two_teams();
    let board = team.board();
    let id = v(board.save_lineup(&LEADER, &json!({ "name": "Two" })))["id"].clone();
    v(board.save_team(&LEADER, &json!({ "id": 1, "name": "Mistral", "agents": ["solo", "pal", "dev-b"], "coordinator": "solo", "projects": ["P-2"] })));
    matches(&v(board.lineups()).to_string(), r#""field":"team""#);
    v(board.use_lineup(&LEADER, &json!({ "id": id })));
    eq!(json!([board.seat("dev-b").unwrap().team_id, board.seat("solo").unwrap().role, board.seat("pal").unwrap().team_id]), json!([null, "coordinator", 1]));
}

#[test]
fn a_goal_with_more_work_after_it_was_handed_in_is_open_until_that_is_done() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b" })));
    let add = |title: &str| v(board.create_task(lead, &json!({ "summary": "s", "title": title, "body": "b", "goal": "T-1" })));
    let now = || { board.reopen_goals().unwrap(); v(board.show_task(1, true))["status"].clone() };
    let finish = |id: &str| { v(board.update(a, &json!({ "id": id, "action": "claim" }))); v(board.update(a, &json!({ "id": id, "action": "done", "note": "ok" }))) };
    add("Road");
    eq!(now(), "open");
    finish("T-2");
    eq!(now(), "open", "the coordinator has not handed it in yet");
    v(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "x", "short": "nothing" })));
    eq!(now(), "submitted");
    add("Wheels");
    add("Never begun");
    eq!(now(), "open");
    finish("T-3");
    eq!(now(), "open");
    v(board.update(lead, &json!({ "id": "T-4", "action": "cancel", "note": "x" })));
    board.mark_read(Some("task:1")).unwrap();
    eq!(now(), "submitted");
    matches(s(&v(board.notifications())[0]["text"]), r"ready for you to check again[\s\S]*- Wheels$");
    // Sent back by the leader, it is an open goal as before.
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "reject", "note": "add trees" })));
    eq!(now(), "open");
    // And one that only got more work can be closed without it.
    v(board.update(lead, &json!({ "id": "T-1", "action": "submit", "note": "x", "short": "nothing" })));
    add("Later");
    eq!(now(), "open");
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "done" })));
    eq!(now(), "done");
}

#[test]
fn what_stands_still_is_listed_until_it_goes_on() {
    let team = housed();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let still = || v(board.stalled());
    eq!(still(), json!([]));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Road", "body": "b" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    eq!(still(), json!([]));
    team.pass(31);
    eq!(json!([still()[0]["task"], still()[0]["why"]]), json!(["T-1", "dev-a has it, and did nothing for a while."]));
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "submit", "note": "ok" })));
    eq!(still(), json!([]));
    team.pass(91);
    matches(s(&still()[0]["why"]), "waits for a review, and nobody has it");
    v(board.update(lead, &json!({ "id": "T-1", "action": "block", "as": "decision", "note": "Red or blue?" })));
    eq!(json!([still()[0]["yours"], still()[0]["why"]]), json!([true, "lead: Red or blue?"]));
    // Trouble of an agent is in the list, and only the coordinator gets a message.
    board.raise("dev-b", "it does not react to wake-ups", "Look.").unwrap();
    eq!(count(&filter(&still(), |one| one["kind"] == "agent" && one["seats"] == json!(["dev-b"]))), 1);
    eq!(count(&filter(&v(board.notifications()), |n| is(s(&n["text"]), "does not react"))), 0);
    board.pause(&LEADER, true).unwrap();
    eq!(still(), json!([]), "nothing goes on then");
}

#[test]
fn a_coordinator_has_the_newest_code_to_look_things_up_in() {
    let team = housed();
    let save = |input: Value| v(team.board().save_project(&LEADER, &input));
    save(json!({ "name": "Game", "about": "x", "target": "https://github.com/me/game" }));
    save(json!({ "name": "Own", "about": "x", "target": "https://github.com/me/own", "checkout": "Run get.sh" }));
    save(json!({ "name": "Plans", "about": "x" }));
    let asked = Arc::new(Mutex::new(Vec::new()));
    let answers = |answer: fn() -> agent_comms::error::Res<bool>| {
        let asked = asked.clone();
        Runs { renew_copy: Some(Box::new(move |copy| { asked.lock().push(format!("{} {} {} {}", copy.seat, copy.vm, copy.folder, copy.repo)); answer() })), ..runs(json!({})) }
    };
    let told = || texts(&v(team.board().inbox(&team.lead))["messages"]).to_string();
    told();
    renew_copies(&team.shared, &answers(|| Err(agent_comms::error::Error::Other("no way in".into())))).unwrap();
    eq!(*asked.lock(), ["lead agent-1 game https://github.com/me/game"], "only the coordinator, and only what it can clone");
    lacks(&told(), "newest code");
    renew_copies(&team.shared, &answers(|| Ok(true))).unwrap();
    matches(&told(), "The newest code of Game is in ~/src/read-only/game now");
    renew_copies(&team.shared, &answers(|| Ok(false))).unwrap();
    lacks(&told(), "newest code");
    matches(s(&v(team.board().guide("lead"))["AGENTS.md"]), "~/src/read-only/game: the newest code of Game");
    lacks(s(&v(team.board().guide("dev-a"))["AGENTS.md"]), "read-only");
    // A goal can go into another branch than its project.
    let branch = || join(&json!(team.board().copies().unwrap().iter().map(|copy| copy.branch.clone()).collect::<Vec<_>>()), ",");
    save(json!({ "id": "P-1", "name": "Game", "about": "x", "target": "https://github.com/me/game#old" }));
    eq!(branch(), "old");
    v(team.board().create_task(&LEADER, &json!({ "kind": "goal", "title": "More", "body": "b", "project": "P-1", "target": "https://github.com/me/game" })));
    eq!(branch(), "");
    team.board().pause(&LEADER, true).unwrap();
    renew_copies(&team.shared, &answers(|| Ok(false))).unwrap();
    eq!(asked.lock().len(), 3, "not while the work is paused");
}

/// Only where the VMs are: bash on Windows may be that of WSL.
#[cfg(unix)]
#[test]
fn a_copy_follows_the_main_branch_and_drops_changes() {
    use agent_comms::{board::CodeCopy, waker::copy_command};
    let home = Folder::new("copy");
    let run = |words: &str| {
        let done = std::process::Command::new("bash").args(["-c", words]).current_dir(&*home).output().unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
        String::from_utf8_lossy(&done.stdout).trim().to_string()
    };
    let save = "git add -A; git -c user.name=a -c user.email=a@b.c commit -qm x";
    run(&format!("git init -q -b trunk game; cd game; git config uploadpack.allowFilter true; echo one > a; {save}"));
    let repo = format!("file://{}/game", home.display());
    let copy = |branch: &str| CodeCopy { seat: "lead".into(), vm: "agent-1".into(), project: "Game".into(), folder: "game".into(), repo: repo.clone(), branch: branch.into() };
    let renew = |branch: &str| run(&format!("export HOME=\"$PWD\"; {}", copy_command(&copy(branch))));
    eq!(renew(""), "new");
    run(&format!("cd game; echo two > a; {save}; git branch other; echo three > a; {save}; cd ../src/read-only/game; echo mine > a; echo mine > b"));
    eq!(renew(""), "");
    eq!(run("cd src/read-only/game; cat a; ls"), "three\na");
    eq!(renew("other"), "");
    eq!(run("cat src/read-only/game/a"), "two");
}

#[test]
fn a_finished_version_is_tested_by_somebody_who_gets_the_role_and_its_model_for_that() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let pr = &team.enter("pr-1", "pr");
    let role = board.make_release_role().unwrap();
    eq!(board.make_release_role().unwrap(), role);
    throws(board.delete_role(&LEADER, &json!({ "id": role.to_string() })), "built-in role stays");
    // Its text can be changed and comes back, like that of every built-in role.
    let first = board.role(&role.to_string()).unwrap();
    assert!(first.stays && !first.changed);
    let own = v(board.edit_role(&LEADER, &json!({ "id": role.to_string(), "text": "Only look.", "name": "Other" })));
    eq!((own["changed"].clone(), own["name"].clone()), (json!(true), json!("Release tester")));
    eq!(v(board.edit_role(&LEADER, &json!({ "id": role.to_string(), "restore": true })))["text"], first.text);
    eq!(v(board.edit_role(&LEADER, &json!({ "id": role.to_string(), "text": first.text })))["changed"], false);
    let program = board.seat("dev-b").unwrap().program;
    v(board.edit_role(&LEADER, &json!({ "id": role.to_string(), "program": program, "choices": { "model": "big", "thinking": "max" } })));
    v(board.save_project(&LEADER, &json!({ "name": "Race", "target": "https://github.com/me/race" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "A race.", "project": "P-1" })));
    for title in ["Road", "Police"] {
        v(board.create_task(lead, &json!({ "summary": "s", "goal": "T-1", "title": title, "body": "b" })));
    }
    let ask = |more: Value| board.test_release(lead, &joined_with(json!({ "project": "P-1", "version": "0.2" }), more));
    throws(ask(json!({})), "no version 0.2");
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.2", "holds": ["A road (T-2)", "Police"] })));
    throws(board.test_release(a, &json!({ "project": "P-1", "version": "0.2" })), "Only the coordinator");
    throws(ask(json!({})), "not finished: T-2");
    v(board.update(a, &json!({ "id": "T-2", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-2", "done": "x", "next": "y", "branch": "road" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "submit", "note": "ok", "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "seen": "a road" })));
    v(board.update(pr, &json!({ "id": "T-2", "action": "approve", "note": "read it" })));
    v(board.update(a, &json!({ "id": "T-2", "action": "done", "note": "ok" })));

    // Whoever made none of it gets it, with the role, and its model goes before the own choice.
    let task = v(ask(json!({})));
    eq!(task["id"], "T-4");
    let seat = || board.seat("dev-b").unwrap();
    eq!((seat().role_id, seat().home_role), (role, Some(2)));
    eq!(board.agent_of("dev-b").unwrap().choices["model"], "big");
    board.keep_before_release("dev-b", "model", &json!("small")).unwrap();
    board.keep_before_release("dev-b", "model", &json!("big")).unwrap();
    matches(&board.role_text("dev-b").unwrap(), "all the time that it needs");
    throws(ask(json!({})), "T-4 tests Race 0.2");
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.3", "holds": ["Weapons"] })));
    throws(board.test_release(lead, &json!({ "project": "P-1", "version": "0.3" })), "one at a time");

    let b = &team.b;
    v(board.update(b, &json!({ "id": "T-4", "action": "claim" })));
    board.lend_release().unwrap();
    eq!(seat().role_id, role, "it keeps the role while it tests");
    eq!(v(board.raise_issue(b, &json!({ "id": "T-4", "title": "Police drive through walls", "summary": "s", "body": "b" })))["goal"], "T-1");
    let done = |more: Value| board.update(b, &joined_with(json!({ "id": "T-4", "action": "done", "note": "nothing to merge" }), more));
    throws(done(json!({})), "--compared");
    v(done(json!({ "compared": "A road: there, with bends and lanes. Police: partly, they drive through walls." })));
    board.lend_release().unwrap();
    eq!((seat().role_id, seat().home_role), (2, None::<i64>));
    eq!(board.agent_of("dev-b").unwrap().choices, json!({ "model": "small" }));
    matches(&join(&texts(&v(board.inbox(&LEADER))["messages"]), "\n"), "I tested 0.2:[\\s\\S]*drive through walls");
    throws(ask(json!({})), "belongs to the next version");
}

#[test]
fn a_version_that_grows_and_grows_is_closed_and_tested_as_it_is() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    v(board.save_project(&LEADER, &json!({ "name": "Race", "target": "https://github.com/me/race" })));
    v(board.create_task(&LEADER, &json!({ "kind": "goal", "title": "Race", "body": "b", "project": "P-1" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Race: Finish it in a full playthrough", "body": "Drive.", "goal": "T-1" })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Put it online", "body": "b", "goal": "T-1", "depends_on": ["T-2"] })));
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Boats", "body": "b", "goal": "T-1" })));
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.5", "holds": ["Roads", "Boats (T-4)"], "last": "T-2" })));
    let make = made_in(&board, lead, a);
    let told = |words: &str| count(&filter(&v(board.read(&LEADER, &json!({ "id": "leader+lead" })))["messages"], |m| is(s(&m["text"]), words)));
    for n in 0..39 {
        make("T-1", &format!("Part {n}"));
    }
    board.close_versions().unwrap();
    eq!(told("still grows"), 0);
    make("T-1", "Part 40");
    board.close_versions().unwrap();
    board.close_versions().unwrap();
    eq!(told("40 tasks were finished in Race[\\s\\S]*test-release P-1 0.5 --instead T-2"), 1);
    throws(board.test_release(lead, &json!({ "project": "P-1", "version": "0.5", "instead": "T-2" })), "not finished: T-4");
    team.pass(61);
    board.close_versions().unwrap();
    let test = v(board.show_task(45, true));
    matches(s(&test["title"]), "Race: Test 0.5");
    matches(s(&test["body"]), "- Boats[\\s\\S]*next version meanwhile[\\s\\S]*T-2 was planned for this[\\s\\S]*leave it out: T-4");
    eq!(v(board.show_task(2, true))["status"], "cancelled");
    eq!(v(board.show_task(3, true))["depends_on"], json!(["T-45"]));
    throws(board.update(a, &json!({ "id": "T-3", "action": "claim" })), "T-45");
    board.close_versions().unwrap();
    eq!(count(&filter(&v(board.tasks(false)), |t| is(s(&t["title"]), "Race: Test"))), 1);
}

#[test]
fn a_release_is_tested_only_by_those_whose_role_and_program_allow_it() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    let role = board.make_release_role().unwrap();
    v(board.save_project(&LEADER, &json!({ "name": "Race" })));
    v(board.create_task(lead, &json!({ "summary": "s", "project": "P-1", "title": "Road", "body": "b" })));
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.2", "holds": ["A road"] })));
    let ask = |more: Value| board.test_release(lead, &joined_with(json!({ "project": "P-1", "version": "0.2" }), more));
    throws(ask(json!({})), "Nothing was merged");
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y", "branch": "road" })));
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "done", "note": "ok" })));
    // A model for each of several programs: who runs on one of them can test, and each gets that of its own program.
    let models = |models: Value| v(board.edit_role(&LEADER, &json!({ "id": role.to_string(), "models": models })));
    models(json!({ "claude": { "model": "opus", "thinking": "high" }, "codex": { "model": "gpt" } }));
    throws(ask(json!({ "to": "dev-b" })), "Only agents on Claude Code and Codex may test versions, and dev-b runs on Mistral Vibe");
    throws(ask(json!({})), "who runs on Claude Code or Codex");
    // Who may test is ticked apart from the models, which then only say what each runs on.
    let may = |id: i64, programs: Value| board.edit_role(&LEADER, &json!({ "id": id.to_string(), "testers": programs }));
    throws(may(role, json!([])), "at least one");
    throws(may(2, json!(["codex"])), "Only the release tester");
    v(may(role, json!(["claude"])));
    eq!(board.release_programs().unwrap(), ["claude"]);
    throws(ask(json!({})), "who runs on Claude Code\\.");
    v(may(role, json!(["claude", "codex", "vibe"])));
    v(board.set_program(&LEADER, &json!({ "seat": "dev-b", "program": "codex" })));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-b", "role": role.to_string() })));
    eq!(board.agent_of("dev-b").unwrap().choices, json!({ "model": "gpt" }));
    v(board.set_program(&LEADER, &json!({ "seat": "dev-b", "program": "claude" })));
    eq!(board.agent_of("dev-b").unwrap().choices, json!({ "model": "opus", "thinking": "high" }));
    v(board.edit_role(&LEADER, &json!({ "id": role.to_string(), "program": "claude" })));
    eq!(board.agent_of("dev-b").unwrap().choices["model"], "opus", "the usual program changes no model");
    models(json!({ "claude": { "model": "", "thinking": "" }, "codex": { "model": "" } }));
    eq!(board.agent_of("dev-b").unwrap().choices, json!({}));
    v(board.place_seat(&LEADER, &json!({ "name": "dev-b", "role": "dev" })));
    for name in ["dev-a", "dev-b"] {
        v(board.place_seat(&LEADER, &json!({ "name": name, "fixed": true })));
    }
    throws(ask(json!({ "to": "dev-b" })), "Only the leader changes the role of dev-b");
    throws(ask(json!({})), "Nobody on duty can test it");
    eq!(count(&v(board.tasks(false))), 0, "nothing is left of what was refused");
    // The leader gave it the role for good, so it keeps that.
    v(board.place_seat(&LEADER, &json!({ "name": "dev-b", "role": role.to_string() })));
    let other = v(board.create_task(lead, &json!({ "summary": "s", "project": "P-1", "title": "Trees", "body": "b" })))["id"].clone();
    throws(board.update(&team.b, &json!({ "id": other, "action": "claim" })), "dev-b only tests releases");
    v(board.update(lead, &json!({ "id": other, "action": "close", "as": "not-needed", "note": "x" })));
    v(ask(json!({})));
    board.lend_release().unwrap();
    eq!((board.seat("dev-b").unwrap().role_id, board.seat("dev-b").unwrap().home_role), (role, None::<i64>));
    // The test itself has no limits, and a review of 3D work may look a little more than others.
    eq!(v(board.update(&team.b, &json!({ "id": "T-3", "action": "claim" })))["limits"], json!({ "dev_looks": "none", "test_scripts": "none", "long_work": "never" }));
    let car = v(board.create_task(lead, &json!({ "summary": "s", "project": "P-1", "title": "Car", "body": "b", "work": "3d", "work_why": "Shapes" })))["id"].clone();
    eq!(v(board.update(a, &json!({ "id": car, "action": "claim" })))["limits"], json!({ "review_looks": "5" }));
}

#[test]
fn what_gets_in_the_way_again_goes_to_one_place_and_wakes_the_coordinator_once() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    let first = v(board.trouble(a, &json!({ "text": "The view is slow beside the hangar, 12 frames a second." })));
    let id = first["id"].as_str().unwrap().to_string();
    eq!(first["told"], json!(["lead"]));
    eq!(board.waiting("lead").unwrap(), 0);
    // Whoever meets it too is shown what is there.
    throws(board.trouble(b, &json!({ "text": "Slow near the hangar" })), &format!("{id}: The view is slow"));
    v(board.trouble(b, &json!({ "text": "Also at the gate", "same": id })));
    eq!(board.waiting("lead").unwrap(), 1);
    v(board.trouble(a, &json!({ "text": "Again", "same": id })));
    eq!(board.waiting("lead").unwrap(), 1);
    let words = v(board.read(lead, &json!({ "id": "trouble" }))).to_string();
    assert!(words.contains("This comes again, for dev-b and dev-a") || words.contains("This comes again, for dev-a and dev-b"), "{words}");
    // After an answer it counts anew.
    v(board.inbox(lead));
    v(board.post(lead, &json!({ "to": id, "text": "T-9 makes it fast." })));
    v(board.trouble(b, &json!({ "text": "Still slow with T-9", "same": id })));
    eq!(board.waiting("lead").unwrap(), 1);
    v(board.trouble(b, &json!({ "text": "push fails at night", "anyway": true })));
    throws(board.trouble(b, &json!({ "text": "x", "same": "M-999" })), "M-999");
}

#[test]
fn the_test_of_a_release_is_given_out_before_other_work() {
    let team = setup();
    let (board, lead, a) = (team.board(), &team.lead, &team.a);
    board.make_release_role().unwrap();
    v(board.save_project(&LEADER, &json!({ "name": "Race" })));
    let make = |title: &str, more: Value| v(board.create_task(lead, &joined_with(json!({ "summary": "s", "project": "P-1", "title": title, "body": "b" }), more)))["id"].clone();
    make("Road", json!({}));
    v(board.save_milestone(lead, &json!({ "project": "P-1", "version": "0.2", "holds": ["A road"] })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    v(board.save(a, &json!({ "id": "T-1", "done": "x", "next": "y", "branch": "road" })));
    v(board.update(&LEADER, &json!({ "id": "T-1", "action": "done", "note": "ok" })));
    let busy = make("Busy", json!({ "assignee": "dev-a" }));
    v(board.update(a, &json!({ "id": busy, "action": "claim" })));
    let key = make("Key", json!({}));
    make("Later", json!({ "depends_on": [key] }));
    let test = v(board.test_release(lead, &json!({ "project": "P-1", "version": "0.2" })))["id"].clone();
    team.pass(6);
    board.offer_tasks().unwrap();
    eq!([key, test].map(|id| v(board.show_task(number(&id), false))["assignee"].clone()), json!([null, "dev-b"]));
}

#[test]
fn whoever_works_on_a_task_gets_the_files_that_its_messages_name() {
    let team = setup();
    let (board, lead, a, b) = (team.board(), &team.lead, &team.a, &team.b);
    v(board.create_task(lead, &json!({ "summary": "s", "title": "Wall", "body": "b" })));
    v(board.update(a, &json!({ "id": "T-1", "action": "claim" })));
    for name in ["grey.png", "other.png"] {
        v(board.save_file(b, &json!({ "path": format!("agents/dev-b/{name}"), "base64": "AAAA" })));
    }
    v(board.post(b, &json!({ "to": "T-1", "text": "It is still grey, as in agents/dev-b/grey.png." })));
    let got = |have: Value| map(&filter(&v(board.pull(a, &json!({ "have": have })))["files"], |f| is(s(&f["path"]), "dev-b")), |f| f["path"].clone());
    eq!(got(json!({})), json!(["agents/dev-b/grey.png"]));
    eq!(got(json!({ "agents/dev-b/grey.png": 1 })), json!([]));
}

#[test]
fn a_plan_has_one_row_that_says_when_it_was_written_last() {
    let team = setup();
    let board = team.board();
    let add = |kind, key: &str, text: &str| board.add_output("dev-a", &Piece { kind, key: Some(key), text, ..Piece::default() }).unwrap();
    add("plan", "plan-1", "[>] a");
    for n in 0..450 {
        add("note", &format!("n{n}"), "x");
    }
    team.pass(5);
    add("plan", "plan-1", "[x] a");
    let rows = v(board.output(&json!({ "seat": "dev-a" })));
    let plans = filter(&rows, |row| row["kind"] == "plan");
    eq!((count(&plans), plans[0]["text"].clone(), plans[0]["at"].clone()), (1, json!("[x] a"), json!(board.now())));
}
