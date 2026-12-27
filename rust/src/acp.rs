//! The Agent Client Protocol: one JSON message per line, over the input and output of an agent's process.

use std::io::Write;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use crate::js::string;
use crate::program::{Answer, Asked, Input, OnUpdate, Talk, Wrong};

pub struct Acp {
    input: Input,
    asked: Asked<i64>,
    next: AtomicI64,
    on_update: OnUpdate,
}
impl Acp {
    pub fn new(input: Box<dyn Write + Send>, on_update: OnUpdate) -> Acp {
        Acp { input: Input::new(input), asked: Asked::default(), next: AtomicI64::new(0), on_update }
    }
    fn write(&self, mut message: Value) {
        message["jsonrpc"] = "2.0".into();
        self.input.write(&message);
    }
}
/// The agent has full access inside its own VM, so nobody is asked.
fn allow(params: &Value) -> Value {
    let of = |kind: &str| params["options"].as_array().into_iter().flatten().find(|one| one["kind"] == kind);
    match of("allow_always").or_else(|| of("allow_once")) {
        Some(yes) => json!({ "outcome": "selected", "optionId": yes["optionId"] }),
        None => json!({ "outcome": "cancelled" }),
    }
}
impl Talk for Acp {
    fn request(&self, method: &str, params: &Value, limit: Option<Duration>) -> Answer {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let heard = self.asked.add(id);
        self.write(json!({ "id": id, "method": method, "params": params }));
        self.asked.wait(&id, &heard, limit)
    }
    fn cancel(&self, session: &str) {
        self.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));
    }
    fn read(&self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else { return };
        if let Some(method) = message["method"].as_str() {
            if method == "session/update" {
                return (self.on_update)(message["params"]["update"].clone());
            }
            let Some(id) = message.get("id") else { return };
            return self.write(if method == "session/request_permission" {
                json!({ "id": id, "result": { "outcome": allow(&message["params"]) } })
            } else {
                json!({ "id": id, "error": { "code": -32601, "message": "Not supported by the board." } })
            });
        }
        let Some(id) = message["id"].as_i64() else { return };
        let error = &message["error"];
        self.asked.answer(&id, if error.is_object() {
            let words = [&error["data"]["details"], &error["data"]["message"], &error["message"]].into_iter().find(|one| !one.is_null());
            Err(Wrong::new(words.map_or_else(|| format!("Error {}", string(&error["code"])), string)))
        } else {
            Ok(match &message["result"] {
                Value::Null => json!({}),
                result => result.clone(),
            })
        });
    }
    fn fail(&self, why: &str) {
        self.asked.fail(why);
    }
}
