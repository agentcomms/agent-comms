//! Codex, played by the test: test/codex.test.ts.
mod common;
#[path = "common/program.rs"]
mod program;

use agent_comms::codex::{CODEX, limits_of};
use agent_comms::program::{COMPACTING, Start};
use common::matches;
use program::{Fake, choices};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

const T: &str = "thread-1";
fn setup(signed_in: bool) -> Fake {
    // What Codex 0.180 really sent, shortened.
    let models = json!([
        { "model": "gpt-large", "displayName": "GPT Large", "defaultReasoningEffort": "low", "supportedReasoningEfforts": [{ "reasoningEffort": "low" }, { "reasoningEffort": "xhigh" }] },
        { "model": "gpt-small", "displayName": "GPT Small", "defaultReasoningEffort": "medium", "supportedReasoningEfforts": [{ "reasoningEffort": "medium" }] },
        { "model": "gpt-secret", "displayName": "Hidden", "hidden": true, "defaultReasoningEffort": "low", "supportedReasoningEfforts": [] }]);
    let (turns, held) = (AtomicUsize::new(0), AtomicUsize::new(0));
    Fake::new(|input, on_update| (CODEX.talk)(input, Start::default(), on_update), move |m| {
        let (id, method, params) = (m.get("id")?, m["method"].as_str()?, &m["params"]);
        let wrong = |words: &str| Some(json!({ "id": id, "error": { "code": -32600, "message": words } }));
        if params["threadId"] == "held" && held.fetch_add(1, Ordering::SeqCst) == 0 {
            return wrong("thread held already has an active writer");
        }
        if params["threadId"] == "lost" {
            return wrong("no rollout found");
        }
        let result = match method {
            "initialize" => json!({ "userAgent": "x" }),
            "account/read" => json!({ "account": if signed_in { json!({ "type": "chatgpt", "email": "x" }) } else { Value::Null }, "requiresOpenaiAuth": true }),
            "model/list" if params["cursor"].is_null() => json!({ "data": [models[0]], "nextCursor": "2" }),
            "model/list" => json!({ "data": [models[1], models[2]], "nextCursor": null }),
            "thread/start" => json!({ "thread": { "id": T }, "model": "gpt-large", "reasoningEffort": null }),
            "thread/resume" => json!({ "thread": { "id": T }, "model": "gpt-large", "reasoningEffort": "xhigh" }),
            "turn/start" => json!({ "turn": { "id": format!("turn-{}", turns.fetch_add(1, Ordering::SeqCst) + 1) } }),
            "account/rateLimits/read" => json!({ "rateLimits": { "limitId": "codex", "planType": "plus", "primary": { "usedPercent": 18, "windowDurationMins": 300, "resetsAt": 1798338000 }, "secondary": { "usedPercent": 4, "windowDurationMins": 10080, "resetsAt": null } } }),
            _ => json!({}),
        };
        Some(json!({ "id": id, "result": result }))
    })
}
fn event(method: &str, turn: &str, more: Value) -> Value {
    let mut params = more;
    params["threadId"] = T.into();
    params["turnId"] = turn.into();
    json!({ "method": method, "params": params })
}
fn begin(id: &str) -> Value {
    json!({ "method": "turn/started", "params": { "threadId": T, "turn": { "id": id } } })
}
fn end(id: &str, status: &str, error: Value) -> Value {
    json!({ "method": "turn/completed", "params": { "threadId": T, "turn": { "id": id, "status": status, "error": error } } })
}
fn prompt(text: &str) -> Value {
    json!({ "prompt": [{ "type": "text", "text": text }] })
}
fn last(codex: &Fake, method: &str) -> Value {
    thread::sleep(Duration::from_millis(20));
    codex.sent().iter().rfind(|m| m["method"] == method).map(|m| m["params"].clone()).unwrap_or_default()
}
fn open(codex: &Fake, servers: Value) -> Value {
    codex.ask("initialize", json!({ "clientInfo": { "name": "agent-comms", "version": "0.1.0" } })).unwrap();
    codex.ask("session/new", json!({ "cwd": "/home/agent/src/shop", "mcpServers": servers })).unwrap()
}

#[test]
fn a_turn_of_codex_reaches_the_board_as_one_of_vibe_does() {
    let codex = setup(true);
    let servers = json!([{ "name": "graph", "command": "graph", "args": ["serve"], "env": [{ "name": "KEY", "value": "k" }] }, { "type": "http", "name": "docs", "url": "https://docs.example", "headers": [{ "name": "X", "value": "y" }] }]);
    same!(open(&codex, servers)["sessionId"], T);
    let started = last(&codex, "thread/start");
    same!([&started["approvalPolicy"], &started["sandbox"]], ["never", "danger-full-access"]);
    matches(started["developerInstructions"].as_str().unwrap(), r"Co-Authored-By: Codex <codex@openai\.com>$");
    same!(started["config"]["mcp_servers"], {
        "graph": { "command": "graph", "args": ["serve"], "env": { "KEY": "k" }, "default_tools_approval_mode": "approve" },
        "docs": { "url": "https://docs.example", "http_headers": { "X": "y" }, "default_tools_approval_mode": "approve" }
    });
    let turn = codex.begin("session/prompt", prompt("Go"));
    matches(&codex.ask("session/prompt", prompt("x")).unwrap_err(), "still in a turn");
    codex.talk.read("not JSON");
    let on = "turn-1";
    let with = |mut item: Value, more: Value| {
        more.as_object().unwrap().iter().for_each(|(key, value)| item[key] = value.clone());
        json!({ "item": item })
    };
    let command = json!({ "type": "commandExecution", "id": "c1", "command": "/bin/bash -lc \"echo 'hi' && exit 3\"" });
    let change = json!({ "type": "fileChange", "id": "f1", "changes": [{ "path": "/src/a.txt", "kind": { "type": "add" }, "diff": "one\n" }] });
    codex.say(&[
        begin(on), event("item/started", on, json!({ "item": { "type": "userMessage", "id": "u" } })),
        event("item/reasoning/summaryPartAdded", on, json!({ "itemId": "r1", "summaryIndex": 0 })), event("item/reasoning/summaryTextDelta", on, json!({ "itemId": "r1", "delta": "Hm" })),
        event("item/started", on, with(command.clone(), json!({ "status": "inProgress" }))), event("item/completed", on, with(command.clone(), json!({ "status": "failed", "aggregatedOutput": "hi\n", "exitCode": 3 }))),
        event("item/started", on, with(change.clone(), json!({ "status": "inProgress" }))), event("item/completed", on, with(change, json!({ "status": "completed" }))),
        json!({ "method": "item/started", "params": { "threadId": "helper", "turnId": "h", "item": { "type": "commandExecution", "id": "h1", "command": "x" } } }),
        event("turn/plan/updated", on, json!({ "plan": [{ "step": "One", "status": "completed" }, { "step": "Two", "status": "inProgress" }] })),
        event("item/agentMessage/delta", on, json!({ "itemId": "m1", "delta": "Done" })), event("item/completed", on, json!({ "item": { "type": "agentMessage", "id": "m1", "text": "Done" } })),
        event("item/completed", on, json!({ "item": { "type": "agentMessage", "id": "m2", "text": "At once" } })),
        event("thread/tokenUsage/updated", on, json!({ "tokenUsage": { "total": { "totalTokens": 9000 }, "last": { "totalTokens": 1010 }, "modelContextWindow": 258400 } })), end(on, "completed", Value::Null),
    ]);
    same!(turn.join().unwrap().unwrap(), { "stopReason": "end_turn" });
    let first = |all: &[&Value]| all.iter().find(|one| !one.is_null()).map(|one| (*one).clone()).unwrap_or_default();
    let words = |u: &Value| if u["content"].is_array() { u["content"][0]["content"]["text"].clone() } else { u["content"]["text"].clone() };
    let shown: Vec<Value> = codex.updates().iter().map(|u| {
        let result = if u["status"] == "in_progress" || u["title"].is_null() { Value::Null } else { words(u) };
        json!([u["sessionUpdate"], first(&[&u["messageId"], &u["toolCallId"], &u["used"], &u["entries"]]), first(&[&u["title"], &words(u), &u["size"]]), u["status"], result])
    }).collect();
    same!(shown, [
        ["agent_thought_chunk", "r1", "Hm", null, null],
        ["tool_call", "c1", "bash: echo 'hi' && exit 3", "in_progress", null],
        ["tool_call_update", "c1", "bash: echo 'hi' && exit 3", "failed", "hi\n[It ended with code 3]"],
        ["tool_call", "f1", "Writing /src/a.txt", "in_progress", null],
        ["tool_call_update", "f1", "Writing /src/a.txt", "completed", "/src/a.txt\none\n"],
        ["plan", [{ "content": "One", "status": "completed" }, { "content": "Two", "status": "in_progress" }], null, null, null],
        ["agent_message_chunk", "m1", "Done", null, null],
        ["agent_message_chunk", "m2", "At once", null, null],
        ["usage_update", 1010, 258400, null, null]
    ]);
    codex.say(&[event("item/completed", on, with(command, json!({ "status": "completed" })))]);
    assert!(codex.updates().is_empty(), "a command that ends after the turn is no new work");
    let compaction = json!({ "item": { "type": "contextCompaction", "id": "z" } });
    codex.say(&[begin("own"), event("item/started", "own", compaction.clone()), event("item/completed", "own", compaction), end("own", "completed", Value::Null)]);
    same!(codex.updates().iter().map(|u| json!([u["title"], u["status"]])).collect::<Vec<_>>(), [[COMPACTING, "in_progress"], [COMPACTING, "completed"]], "what it does by itself shows too");
}
#[test]
fn codex_can_be_stopped_and_fails_with_its_own_words() {
    let codex = setup(true);
    open(&codex, json!([]));
    let calls = codex.sent().len();
    codex.talk.cancel("");
    codex.last();
    assert_eq!(codex.sent().len(), calls, "nothing runs, so nothing is stopped");
    let early = codex.begin("session/prompt", prompt("a"));
    codex.talk.cancel("");
    codex.say(&[begin("turn-1")]);
    same!(last(&codex, "turn/interrupt"), { "threadId": T, "turnId": "turn-1" }, "also before the turn has a number");
    codex.say(&[end("turn-1", "interrupted", Value::Null)]);
    same!(early.join().unwrap().unwrap(), { "stopReason": "cancelled" });
    let limit = codex.begin("session/prompt", prompt("b"));
    codex.say(&[begin("turn-2"), end("turn-2", "failed", json!({ "message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded" }))]);
    matches(&limit.join().unwrap().unwrap_err(), "^You've hit your usage limit");
    let out = codex.begin("session/prompt", prompt("c"));
    codex.say(&[begin("turn-3"), end("turn-3", "failed", json!({ "message": "401", "codexErrorInfo": "unauthorized" }))]);
    matches(&out.join().unwrap().unwrap_err(), "^signed out: ");
    let gone = codex.begin("session/prompt", prompt("d"));
    codex.talk.fail("closed");
    matches(&gone.join().unwrap().unwrap_err(), "closed");
}
#[test]
fn the_model_and_the_thinking_of_codex_are_chosen_as_those_of_vibe() {
    let codex = setup(true);
    same!(choices(&open(&codex, json!([]))), [["model", "gpt-large", "gpt-large,gpt-small"], ["thinking", "", ",low,xhigh"]]);
    let resume = |id: &str| codex.ask("session/resume", json!({ "sessionId": id, "cwd": "/" }));
    let choose = |id: &str, value: &str| codex.ask("session/set_config_option", json!({ "configId": id, "value": value }));
    matches(&resume("lost").unwrap_err(), "no rollout found");
    same!(resume("held").unwrap()["sessionId"], T, "the process before it lets go of the conversation soon");
    same!(choices(&resume(T).unwrap())[1], ["thinking", "xhigh", ",low,xhigh"]);
    same!(choices(&choose("model", "gpt-small").unwrap()), [["model", "gpt-small", "gpt-large,gpt-small"], ["thinking", "", ",medium"]], "a level that the model does not have falls away");
    matches(&choose("model", "none").unwrap_err(), "no model none");
    choose("mode", "auto-approve").unwrap();
    let turn = codex.begin("session/prompt", prompt("a"));
    codex.say(&[begin("turn-1"), end("turn-1", "completed", Value::Null)]);
    turn.join().unwrap().unwrap();
    let started = last(&codex, "turn/start");
    same!([&started["model"], &started["effort"]], ["gpt-small", "medium"]);
}
#[test]
fn codex_says_that_nobody_is_signed_in_and_nothing_about_who_is() {
    let hello = json!({ "clientInfo": { "name": "agent-comms" } });
    matches(&setup(false).ask("initialize", hello.clone()).unwrap_err(), "^signed out: ");
    same!(setup(true).ask("initialize", hello).unwrap(), {});
    let sign_in = CODEX.sign_in.as_ref().unwrap();
    // Such a command runs without the path that the agent has.
    assert!([sign_in.status, sign_in.out].iter().all(|command| command.starts_with("~/.local/bin/codex ")));
    same!(["Logged in using ChatGPT\n", "WARNING: x\nLogged in using ChatGPT", "Not logged in", ""].map(|said| (sign_in.signed_in)(said).unwrap()), [true, true, false, false]);
}
#[test]
fn the_limits_of_the_plan_have_the_names_that_the_page_knows() {
    let codex = setup(true);
    open(&codex, json!([]));
    same!(codex.talk.plan().unwrap().unwrap(), { "plan": "Plus", "windows": [{ "name": "session", "percent": 18, "resets_at": "2026-12-27T02:20:00.000Z" }, { "name": "week", "percent": 4, "resets_at": null }] });
    let name = |minutes: i64| limits_of(&json!({ "primary": { "usedPercent": 1, "windowDurationMins": minutes } }))[0]["name"].clone();
    same!([1440, 43200, 180, 90].map(name), ["day", "month", "3 hours", "90 minutes"]);
    assert!(limits_of(&json!({ "primary": null, "secondary": null })).is_empty());
}
#[test]
fn codex_gets_a_yes_to_everything_it_asks_and_hears_that_nobody_fills_in_a_form() {
    let codex = setup(true);
    codex.say(&[
        json!({ "id": "a", "method": "item/commandExecution/requestApproval", "params": {} }), json!({ "id": "b", "method": "item/tool/requestUserInput", "params": { "questions": [{ "id": "q" }] } }),
        json!({ "id": "c", "method": "mcpServer/elicitation/request", "params": { "mode": "form", "requestedSchema": { "properties": {} } } }), json!({ "id": "d", "method": "mcpServer/elicitation/request", "params": { "mode": "url" } }), json!({ "id": "e", "method": "item/tool/call", "params": {} }),
    ]);
    codex.last();
    let answers: Vec<Value> = codex.sent().iter().map(|m| if m["result"].is_null() { m["error"].clone() } else { m["result"].clone() }).collect();
    same!([&answers[0], &answers[2]["action"], &answers[3]["action"], &answers[4]["code"]], [{ "decision": "accept" }, "accept", "decline", -32601]);
    matches(&answers[1].to_string(), "Nobody reads this");
}
