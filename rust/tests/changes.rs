//! test/changes.test.ts. The page's side is a copy of `have` and `merged` in web/dom.js.
mod common;
use agent_comms::changes::changes;
use agent_comms::js::string;
use common::*;
use serde_json::{Map, Value, json};

/// What the page has.
#[derive(Default)]
struct Kept {
    tags: Map<String, Value>,
    parts: Map<String, Value>,
    tasks: Map<String, Value>,
}
impl Kept {
    fn have(&self) -> Value {
        json!({ "tags": self.tags, "tasks": self.tasks.iter().map(|(id, one)| (id.clone(), one["tag"].clone())).collect::<Map<_, _>>() })
    }
    fn merged(&mut self, answer: &Value) -> Value {
        self.tags.extend(answer["tags"].as_object().unwrap().clone());
        self.parts.extend(answer["parts"].as_object().unwrap().clone());
        for one in list(&answer["tasks"]["changed"]) {
            self.tasks.insert(string(&one["task"]["id"]), one);
        }
        let order = list(&answer["tasks"]["order"]);
        self.tasks.retain(|id, _| order.iter().any(|one| one == id));
        merge(&[&json!(self.parts), &json!({ "tasks": order.iter().map(|id| self.tasks[s(id)]["task"].clone()).collect::<Vec<_>>() })])
    }
}

#[test]
fn the_page_gets_only_what_changed_and_still_has_all_of_it() {
    let mut kept = Kept::default();
    let mut sent = |state: &Value| {
        let answer = changes(state.clone(), &kept.have());
        let now = kept.merged(&answer);
        (answer, now)
    };
    let first = json!({ "theme": "dark", "paused": null, "tasks": [{ "id": "T-2", "title": "b" }, { "id": "T-1", "title": "a" }] });
    eq!(sent(&first).1, first);
    eq!(sent(&first).0, json!({ "tags": {}, "parts": {}, "tasks": { "order": ["T-2", "T-1"], "changed": [] } }));
    let next = json!({ "theme": "dark", "paused": { "leaving": true }, "tasks": [{ "id": "T-3", "title": "c" }, { "id": "T-1", "title": "A" }] });
    let (answer, now) = sent(&next);
    eq!(now, next, "one is new, one is different, one is gone");
    eq!(json!([answer["parts"].as_object().unwrap().keys().collect::<Vec<_>>(), map(&answer["tasks"]["changed"], |c| c["task"]["id"].clone())]), json!([["paused"], ["T-3", "T-1"]]));
    eq!(sent(&first).1, first, "and back again");
    // A page that sends something else gets everything.
    eq!(count(&changes(first.clone(), &json!(true))["tasks"]["changed"]), 2);
}
