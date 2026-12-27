//! test/usage.test.ts
mod common;
use agent_comms::board::LEADER;
use agent_comms::http::Load;
use agent_comms::error::Res;
use agent_comms::js::iso;
use agent_comms::usage::{Members, Plan, UsageWatch, Window, read_mistral};
use common::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

fn answers(budget: Value, status: u16) -> Box<Load> {
    Box::new(move |url, _, _| Ok(answer(status, if url.ends_with("budget") { budget.to_string() } else { json!({ "plan_name": "MAX" }).to_string() })))
}
fn month() -> Value {
    json!({ "name": "month", "usage_percentage": 4.2, "resets_at": "2027-01-25T00:00:00Z" })
}
fn week() -> Value {
    json!({ "name": "week", "usage_percentage": 12.7, "resets_at": null })
}

#[test]
fn reads_how_much_of_the_week_and_the_month_is_used() {
    let read = |budget: Value, status: u16| read_mistral("k", &answers(budget, status));
    let plan = read(json!({ "vibe_budget": { "included": true, "windows": [month(), { "name": 3 }, week()] } }), 200).unwrap().unwrap();
    eq!(plan.plan, "MAX");
    eq!(plan.windows, [json!({ "name": "week", "percent": 12.7, "resets_at": null }), json!({ "name": "month", "percent": 4.2, "resets_at": "2027-01-25T00:00:00Z" })]);
    eq!(read(json!({ "vibe_budget": { "usage_percentage": 9, "reset_at": "x" } }), 200).unwrap().unwrap().windows, [json!({ "name": "month", "percent": 9, "resets_at": "x" })]);
    assert!(read(json!({ "vibe_budget": { "included": false, "windows": [week()] } }), 200).unwrap().is_none());
    assert!(read(json!({}), 403).unwrap().is_none());
    assert!(read(json!({}), 500).is_err());
}

#[test]
fn keeps_the_last_answer_while_mistral_is_away_and_never_gives_the_key_away() {
    let team = setup();
    let board = &team.shared;
    let id = v(board.lock().save_key(&LEADER, &json!({ "name": "Team", "kind": "mistral", "sealed": "SEALED" })))["id"].clone();
    let usage = UsageWatch::default();
    let round = |budget: Value, status: u16| usage.round(board, &|_| Ok("secret".into()), &answers(budget, status), None).unwrap();
    round(json!({ "vibe_budget": { "windows": [week()] } }), 200);
    assert!(usage.list().is_empty(), "nobody uses the key");
    v(board.lock().use_key(&LEADER, &json!({ "kind": "mistral", "scope": "everyone", "key": id })));
    round(json!({ "vibe_budget": { "windows": [week()] } }), 200);
    eq!(usage.list()[0].windows[0].percent, 12.7);
    round(json!({}), 500);
    eq!(usage.list()[0].keys[0], "Team");
    let other = v(board.lock().save_key(&LEADER, &json!({ "name": "Second", "kind": "mistral", "sealed": "SEALED2" })));
    v(board.lock().use_key(&LEADER, &json!({ "kind": "mistral", "scope": "seat", "target": "dev-a", "key": other["id"] })));
    round(json!({ "vibe_budget": { "windows": [merge(&[&week(), &json!({ "resets_at": "2027-01-01T07:53:51Z" })])] } }), 200);
    eq!(usage.list().iter().map(|u| u.keys.clone()).collect::<Vec<_>>(), [["Second", "Team"]], "one plan, two keys");
    lacks(&json!(usage.list()).to_string(), "secret|SEALED");
}

/// What the programs of the members say. None: it has no plan.
#[derive(Default)]
struct Plans(Mutex<Vec<(&'static str, Option<Plan>)>>);
impl Members for Plans {
    fn planned(&self) -> Vec<String> {
        self.0.lock().iter().map(|(name, _)| name.to_string()).collect()
    }
    fn plan(&self, seat: &str) -> Res<Option<Plan>> {
        Ok(self.0.lock().iter().find(|(name, _)| *name == seat).and_then(|(_, plan)| plan.clone()))
    }
}

#[test]
fn the_plan_of_claude_code_comes_from_the_agents_that_are_signed_in_once_for_each_account() {
    let team = setup();
    let board = &team.shared;
    for (n, name) in ["dev-1", "dev-2", "dev-3", "dev-4"].iter().enumerate() {
        let (board, vm) = (board.lock(), format!("agent-{n}"));
        v(board.add_vm(&LEADER, &json!({ "name": vm, "address": format!("10.87.0.{}", 11 + n) })));
        v(board.open_seat(&LEADER, &json!({ "name": name, "program": if *name == "dev-4" { "vibe" } else { "claude" } })));
        v(board.set_vm(&LEADER, &json!({ "seat": name, "vm": vm })));
    }
    let usage = UsageWatch::default();
    let soon = |more: i64| iso(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64 + more);
    let at = soon(3_600_000);
    let session = |percent: i64, at: &str| Some(Plan { plan: Some("Max".into()), windows: vec![Window { name: "session".into(), percent: json!(percent), resets_at: Some(at.into()) }] });
    let members = Plans::default();
    let round = |plans: Vec<(&'static str, Option<Plan>)>| {
        *members.0.lock() = plans;
        usage.round(board, &|_| Ok(String::new()), &answers(json!({}), 200), Some(&members)).unwrap();
        json!(usage.list().iter().map(|u| json!([u.provider, u.plan, u.keys, u.windows[0].percent])).collect::<Vec<_>>())
    };
    eq!(round(vec![("dev-1", session(18, &at)), ("dev-2", session(18, &at)), ("dev-3", None)]), json!([["claude", "Max", ["dev-1", "dev-2"], 18]]), "an API key has no plan, so nothing is said");
    eq!(round(vec![])[0][2], json!(["dev-1", "dev-2"]), "it holds while they are off");
    round(vec![("dev-1", session(1, &soon(-1000))), ("dev-2", session(50, &soon(10_800_000)))]);
    eq!(round(vec![]), json!([["claude", "Max", ["dev-2"], 50]]), "what has started again since is not shown");
    v(board.lock().set_program(&LEADER, &json!({ "seat": "dev-2", "program": "vibe" })));
    eq!(round(vec![]), json!([]));
}
