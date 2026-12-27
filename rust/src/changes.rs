//! Only what is different from what the page has: src/changes.ts.

use crate::js::Fields;
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// Only this program compares them, so they need not be those of the TypeScript.
fn tag_of(value: &Value) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(&Sha256::digest(value.to_string())[..9])
}

/// What is different from what the page has, by the tags that it sends. The page side is `merged` in web/dom.js.
pub fn changes(state: Value, have: &Value) -> Value {
    let Value::Object(mut rest) = state else { return state };
    let tasks = rest.shift_remove("tasks").unwrap_or_default();
    let (mut tags, mut parts) = (Map::new(), Map::new());
    for (key, value) in rest {
        let tag = tag_of(&value);
        if *have.at("tags").at(&key) != tag {
            tags.insert(key.clone(), tag.into());
            parts.insert(key, value);
        }
    }
    let tasks = tasks.as_array().cloned().unwrap_or_default();
    let order: Vec<Value> = tasks.iter().map(|task| task["id"].clone()).collect();
    let changed: Vec<Value> = tasks.into_iter().map(|task| (tag_of(&task), task)).filter(|(tag, task)| *have.at("tasks").at(&task.words("id")) != *tag).map(|(tag, task)| json!({ "tag": tag, "task": task })).collect();
    json!({ "tags": tags, "parts": parts, "tasks": { "order": order, "changed": changed } })
}
