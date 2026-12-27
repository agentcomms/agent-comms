//! test/watcher.test.ts
mod common;
use agent_comms::board::Actor;
use agent_comms::github::{GitHub, Place, Standing, place};
use agent_comms::http::Load;
use agent_comms::watcher::watch_round;
use common::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::sync::Arc;

const LINK: &str = "https://github.com/o/r/pull/5";
fn proof() -> Team {
    let team = setup();
    v(team.board().create_task(&team.lead, &json!({ "title": "Proof", "summary": "s", "body": "x", "assignee": "dev-a" })));
    v(team.board().inbox(&team.a));
    team
}
fn run(team: &Team, actor: &Actor, action: &str, more: Value) -> agent_comms::error::Res<Value> {
    team.board().update(actor, &merge(&[&json!({ "id": "T-1", "action": action }), &more]))
}
fn last_text(team: &Team, actor: &Actor) -> String {
    s(&last(&v(team.board().inbox(actor))["messages"], 1)["text"]).to_string()
}
type Asked = Arc<Mutex<Vec<(Option<String>, Option<String>)>>>;
/// A GitHub that gives these answers, and notes what was asked.
fn fake(answers: Value) -> (Box<Load>, Asked) {
    let asked = Asked::default();
    let note = asked.clone();
    let load = move |url: &str, headers: &agent_comms::http::Headers, _| {
        let path = url.replace("https://api.github.com/repos/", "");
        let (key, tag) = (key_of(headers, "authorization"), key_of(headers, "if-none-match"));
        note.lock().push((key.clone(), tag.clone()));
        Ok(if key.as_deref() == Some("Bearer other") {
            answer(403, "{}")
        } else if tag.is_some() {
            answer(304, "")
        } else if answers[&path].is_null() {
            answer(404, "{}")
        } else {
            let mut found = answer(200, answers[&path].to_string());
            found.headers.push(("etag".into(), "one".into()));
            found
        })
    };
    (Box::new(load), asked)
}

#[test]
fn github_says_how_a_pull_request_or_an_issue_stands() {
    let five = place(&format!("{LINK}/files#x")).unwrap();
    assert_eq!((five.repo.as_str(), five.number), ("o/r", 5));
    assert!(place("https://github.com/o/r").is_none());
    assert!(place("https://github.com.evil.example/o/r/pull/5").is_none());
    let ask = |answers: Value, checks: bool| GitHub::new(fake(answers).0).standing(&five, None, checks).unwrap().name();
    let stand = |issue: Value| ask(json!({ "o/r/issues/5": issue }), false);
    let open = json!({ "state": "open", "labels": [], "pull_request": { "merged_at": null } });
    assert_eq!(stand(open.clone()), "open");
    assert_eq!(stand(merge(&[&open, &json!({ "state": "closed" })])), "closed");
    assert_eq!(stand(merge(&[&open, &json!({ "state": "closed", "pull_request": { "merged_at": "2026-01-01" } })])), "merged");
    assert_eq!(stand(merge(&[&open, &json!({ "labels": [{ "name": "Invalid" }] })])), "invalid");
    assert_eq!(stand(json!({ "state": "closed", "state_reason": "completed" })), "merged");
    assert_eq!(stand(json!({ "state": "closed", "state_reason": "not_planned" })), "closed");
    // A key without the right to see issues still sees the pull request.
    let hidden = |pull: Value| ask(json!({ "o/r/pulls/5": pull }), false);
    assert_eq!(hidden(json!({ "state": "open", "merged_at": null, "labels": [] })), "open");
    assert_eq!(hidden(json!({ "state": "closed", "merged_at": "2026-01-01" })), "merged");
    assert_eq!(hidden(json!({ "state": "closed", "merged_at": null })), "closed");
    assert_eq!(ask(json!({}), false), "unseen");
    let runs = |all: Value, checks: bool| {
        let runs = map(&all, |run| json!({ "status": run[0], "conclusion": run[1] }));
        ask(json!({ "o/r/issues/5": open, "o/r/pulls/5": { "head": { "sha": "abc" } }, "o/r/commits/abc/check-runs?per_page=100": { "check_runs": runs } }), checks)
    };
    assert_eq!(runs(json!([["completed", "success"], ["completed", "failure"]]), true), "failing");
    assert_eq!(runs(json!([["completed", "failure"], ["in_progress", null]]), true), "open", "it can still change");
    assert_eq!(runs(json!([["completed", "failure"]]), false), "open");
    let (load, asked) = fake(json!({ "o/r/issues/5": open }));
    let github = GitHub::new(load);
    assert_eq!(github.standing(&five, Some("other"), false).unwrap().name(), "open", "a key for something else does not hide a public one");
    assert_eq!(github.standing(&five, None, false).unwrap().name(), "open");
    eq!(*asked.lock(), [json!(["Bearer other", null]), json!([null, null]), json!([null, "one"])]);
}

#[test]
fn the_board_watches_a_pull_request_and_tells_the_agents_when_it_is_merged() {
    let team = proof();
    let board = || team.board();
    throws(board().add_need(&team.lead, &json!({ "id": "T-1", "link": "https://example.com/5" })), "pull request or an issue on GitHub");
    throws(board().add_need(&team.lead, &json!({ "id": "T-1", "link": LINK, "until": "toString" })), "--until");
    v(board().add_need(&team.lead, &json!({ "id": "T-1", "link": LINK })));
    eq!(v(board().show_task(1, false))["needs"][0]["title"], "PR 5 is merged");
    eq!(v(board().watched()), [json!({ "link": LINK, "checks": false, "member": "dev-a" })]);
    v(board().inbox(&team.a));
    let see = |standing: Standing| watch_round(&team.shared, &|_: &Place, _, _| Ok(standing), &mut |value| Ok(value.into())).unwrap();
    see(Standing::Open);
    eq!(v(board().waiting("dev-a")), 0);
    eq!(v(board().show_task(1, false))["needs"][0]["stands"], "is still open");
    assert!(board().ready("dev-a").unwrap().is_none());
    see(Standing::Merged);
    matches(&last_text(&team, &team.a), r"pull/5 is merged\. T-1 waited for that\. It waits for nothing more\.");
    eq!(board().ready("dev-a").unwrap().unwrap().id, 1);
    eq!(v(board().watched()), json!([]));
}

#[test]
fn the_board_says_when_what_a_task_waits_for_will_not_happen_once() {
    let team = proof();
    let board = || team.board();
    v(board().add_need(&team.lead, &json!({ "id": "T-1", "link": LINK, "until": "failed" })));
    eq!(v(board().watched())[0]["checks"], true);
    v(board().inbox(&team.lead));
    board().saw_link(LINK, Standing::Merged).unwrap();
    board().saw_link(LINK, Standing::Merged).unwrap();
    let messages = v(board().inbox(&team.lead))["messages"].clone();
    assert_eq!(count(&messages), 1);
    matches(s(&messages[0]["text"]), "will not happen now.*already-done");
    eq!(v(board().show_task(1, false))["needs"][0]["met"], false);
    let other = "https://github.com/o/r/pull/6";
    v(board().add_need(&team.lead, &json!({ "id": "T-1", "link": other, "until": "failed" })));
    board().saw_link(other, Standing::Failing).unwrap();
    eq!(v(board().show_task(1, false))["needs"][1]["met"], true);
}

#[test]
fn the_team_hears_when_the_pull_request_of_a_task_itself_is_merged() {
    let team = proof();
    let board = || team.board();
    v(run(&team, &team.a, "claim", json!({})));
    v(board().save(&team.a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(run(&team, &team.a, "submit", json!({ "note": "ok", "branch": "t-1" })));
    v(run(&team, &team.lead, "approve", json!({ "note": "ok" })));
    v(run(&team, &team.lead, "pr", json!({ "link": LINK })));
    eq!(map(&v(board().watched()), |w| w["link"].clone()), [LINK]);
    v(board().inbox(&team.lead));
    board().saw_link(LINK, Standing::Open).unwrap();
    eq!(v(board().waiting("lead")), 0);
    board().saw_link(LINK, Standing::Merged).unwrap();
    matches(&last_text(&team, &team.lead), "The pull request of T-1 is merged.*done T-1");
    eq!(v(board().watched()), json!([]));
}

#[test]
fn work_that_still_waits_for_something_is_not_approved_so_nobody_opens_its_pull_request_too_early() {
    let team = proof();
    let board = || team.board();
    v(run(&team, &team.a, "claim", json!({})));
    v(board().save(&team.a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(run(&team, &team.a, "submit", json!({ "note": "ok" })));
    v(board().add_need(&team.lead, &json!({ "id": "T-1", "title": "The leader agrees" })));
    throws(run(&team, &team.lead, "approve", json!({ "note": "ok" })), "T-1 still waits: The leader agrees");
    let need = v(board().show_task(1, false))["needs"][0]["id"].clone();
    v(board().meet_need(&team.lead, &json!({ "id": need, "note": "In the chat" })));
    v(run(&team, &team.lead, "approve", json!({ "note": "ok" })));
}

#[test]
fn approving_work_without_code_finishes_it_and_nobody_is_told_to_open_a_pull_request() {
    let team = proof();
    let board = || team.board();
    v(run(&team, &team.a, "claim", json!({})));
    v(board().save(&team.a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(run(&team, &team.a, "submit", json!({ "note": "The report is shared.", "no_code": true })));
    v(board().inbox(&team.a));
    v(run(&team, &team.lead, "approve", json!({ "note": "Read it." })));
    eq!(v(board().show_task(1, false))["status"], "done");
    let text = last_text(&team, &team.a);
    matches(&text, "approved and done, with no code");
    lacks(&text, "open the pull request");
}
