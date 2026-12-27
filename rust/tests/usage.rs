//! test/usage.test.ts
mod common;
use agent_comms::board::LEADER;
use agent_comms::http::Load;
use agent_comms::usage::{UsageWatch, read_mistral};
use common::*;
use serde_json::{Value, json};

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
    let round = |budget: Value, status: u16| usage.round(board, &|_| Ok("secret".into()), &answers(budget, status)).unwrap();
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
