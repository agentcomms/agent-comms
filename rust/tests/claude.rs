//! Claude Code, played by the test: test/claude.test.ts.
mod common;
#[path = "common/program.rs"]
mod program;

use agent_comms::claude::{CLAUDE, plan_of};
use agent_comms::program::{COMPACTING, Start};
use common::{lacks, matches};
use program::{Fake, choices};
use serde_json::{Value, json};

fn setup(resumed: Option<&str>) -> Fake {
    let start = Start { folder: String::new(), session: resumed.map(Into::into), fresh: "s-1".into() };
    // What Claude Code 5 really sent, shortened, without who was signed in.
    let models = json!([{ "value": "default", "displayName": "Default (recommended)", "supportedEffortLevels": ["low", "xhigh"] }, { "value": "haiku", "displayName": "Haiku 5.5" }]);
    Fake::new(|input, on_update| (CLAUDE.talk)(input, start, on_update), move |m| {
        if m["type"] != "control_request" {
            return None;
        }
        let id = &m["request_id"];
        Some(json!({ "type": "control_response", "response": if m["request"]["model"] == "none" {
            json!({ "request_id": id, "subtype": "error", "error": "No such model" })
        } else {
            json!({ "request_id": id, "subtype": "success", "response": if m["request"]["subtype"] == "initialize" { json!({ "models": models, "account": { "email": "x" } }) } else { json!({}) } })
        } }))
    })
}
fn event(body: Value) -> Value {
    json!({ "type": "stream_event", "event": body, "parent_tool_use_id": null })
}

#[test]
fn a_turn_of_claude_reaches_the_board_as_one_of_vibe_does() {
    let claude = setup(None);
    same!(claude.ask("initialize", json!({})).unwrap(), {}, "who is signed in goes nowhere");
    same!(claude.ask("session/new", json!({})).unwrap()["sessionId"], "s-1");
    let turn = claude.begin("session/prompt", json!({ "prompt": [{ "type": "text", "text": "Read a.txt" }] }));
    same!(claude.last(), { "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": "Read a.txt" }] } });
    matches(&claude.ask("session/prompt", json!({ "prompt": [] })).unwrap_err(), "still in a turn");
    claude.talk.read("not JSON");
    let usage = json!({ "input_tokens": 2, "cache_creation_input_tokens": 230, "cache_read_input_tokens": 31864, "output_tokens": 8 });
    claude.say(&[
        json!({ "type": "system", "subtype": "init", "session_id": "s-1" }),
        event(json!({ "type": "message_start", "message": { "id": "m1", "usage": usage } })),
        event(json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": "Hm" } })),
        event(json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "{" } })),
        json!({ "type": "assistant", "message": { "usage": usage, "content": [{ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "echo hi" } }] } }),
        json!({ "type": "assistant", "parent_tool_use_id": "t1", "message": { "content": [{ "type": "tool_use", "id": "helper", "name": "Read", "input": {} }] } }),
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "hi", "is_error": false }] } }),
        event(json!({ "type": "message_start", "message": { "id": "m2" } })),
        event(json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "It says hi" } })),
        json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "It says hi" }] } }),
        json!({ "type": "result", "subtype": "success", "is_error": false, "stop_reason": "end_turn", "result": "It says hi", "modelUsage": { "a": { "contextWindow": 1000000 } } }),
    ]);
    same!(turn.join().unwrap().unwrap(), { "stopReason": "end_turn" });
    let first = |all: &[&Value]| all.iter().find(|one| !one.is_null()).map(|one| (*one).clone()).unwrap_or_default();
    let shown: Vec<Value> = claude.updates().iter().map(|u| json!([u["sessionUpdate"], first(&[&u["messageId"], &u["toolCallId"], &u["used"]]), first(&[&u["title"], &u["status"], &u["content"]["text"], &u["size"]])])).collect();
    same!(shown, [
        ["agent_thought_chunk", "m1-0", "Hm"], ["tool_call", "t1", "bash: echo hi"], ["tool_call_update", "t1", "completed"],
        ["agent_message_chunk", "m2-0", "It says hi"], ["usage_update", 32104, 1000000]
    ]);
}
#[test]
fn a_picture_that_claude_read_goes_along_as_a_picture() {
    let claude = setup(None);
    claude.say(&[json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": [{ "type": "image", "source": { "type": "base64", "data": "aGk=", "media_type": "image/png" } }] }] } })]);
    same!(claude.updates().last().unwrap()["content"], [
        { "type": "content", "content": { "type": "text", "text": "" } }, { "type": "content", "content": { "type": "image", "data": "aGk=", "mimeType": "image/png" } }
    ]);
}
#[test]
fn claude_can_be_stopped_fails_with_its_own_words_and_tells_how_much_of_the_plan_is_used() {
    let claude = setup(None);
    claude.talk.cancel("");
    assert!(claude.last().is_null(), "nothing runs, so nothing is stopped");
    let prompt = || claude.begin("session/prompt", json!({ "prompt": [] }));
    let first = prompt();
    claude.talk.cancel("");
    same!(claude.last()["request"]["subtype"], "interrupt");
    claude.say(&[json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "stop_reason": "tool_use", "errors": ["x"] })]);
    same!(first.join().unwrap().unwrap(), { "stopReason": "cancelled" });
    let second = prompt();
    claude.say(&[json!({ "type": "result", "subtype": "success", "is_error": true, "result": "You have reached your limit" })]);
    matches(&second.join().unwrap().unwrap_err(), "^You have reached your limit");
    claude.updates();
    claude.say(&[json!({ "type": "system", "subtype": "status", "status": "compacting" }), json!({ "type": "system", "subtype": "compact_boundary" })]);
    let updates = claude.updates();
    same!(updates.iter().map(|u| &u["status"]).collect::<Vec<_>>(), ["in_progress", "completed"]);
    same!(updates[0]["title"], COMPACTING, "the page knows it as compacting");
    same!(plan_of(&json!({ "subscription_type": "max", "rate_limits": { "five_hour": { "utilization": 18, "resets_at": "2026-12-27T02:20:00Z" }, "seven_day": { "utilization": 9, "utilization_precise": 9.4, "resets_at": null }, "seven_day_opus": null, "model_scoped": [{ "display_name": "Fable", "utilization": 3, "resets_at": null }] } })), {
        "plan": "Max", "windows": [{ "name": "session", "percent": 18, "resets_at": "2026-12-27T02:20:00Z" }, { "name": "week", "percent": 9.4, "resets_at": null }, { "name": "This week, Fable", "percent": 3, "resets_at": null }]
    });
    same!(plan_of(&json!({ "subscription_type": null, "rate_limits_available": false, "rate_limits": null })), null, "with an API key there is no plan, so nothing is said");
    let out = prompt();
    claude.say(&[json!({ "type": "assistant", "error": "authentication_failed", "message": { "content": [{ "type": "text", "text": "Not logged in" }] } }), json!({ "type": "result", "subtype": "success", "is_error": true, "result": "Not logged in \u{b7} Please run /login" })]);
    matches(&out.join().unwrap().unwrap_err(), "^signed out: ");
    let third = prompt();
    claude.talk.fail("closed");
    matches(&third.join().unwrap().unwrap_err(), "closed");
}
#[test]
fn the_model_and_the_thinking_of_claude_are_chosen_as_those_of_vibe() {
    let claude = setup(None);
    claude.ask("initialize", json!({})).unwrap();
    let choose = |id: &str, value: &str| claude.ask("session/set_config_option", json!({ "configId": id, "value": value }));
    same!(choices(&claude.ask("session/resume", json!({})).unwrap()), [["model", "default", "default,haiku"], ["thinking", "", ",low,xhigh"]]);
    same!(choices(&choose("thinking", "low").unwrap())[1], ["thinking", "low", ",low,xhigh"]);
    same!(claude.last()["request"], { "subtype": "apply_flag_settings", "settings": { "effortLevel": "low" } });
    same!(choices(&choose("model", "haiku").unwrap()), [["model", "haiku", "default,haiku"]]);
    matches(&choose("model", "none").unwrap_err(), "No such model");
    let before = claude.sent().len();
    choose("mode", "auto-approve").unwrap();
    claude.last();
    assert_eq!(claude.sent().len(), before, "it starts with full access already");
}
#[test]
fn an_earlier_conversation_goes_on_or_a_new_one_begins_in_the_same_process() {
    let wire = json!([{ "name": "stars", "command": "npx", "args": ["stars"], "env": [{ "name": "KEY", "value": "secret" }] }, { "type": "http", "name": "far", "url": "https://x.example/mcp", "headers": [{ "name": "Authorization", "value": "Bearer secret" }] }]);
    let there = setup(Some("s-0"));
    there.ask("session/resume", json!({ "sessionId": "s-0", "mcpServers": wire })).unwrap();
    same!(there.sent()[0]["request"], { "subtype": "mcp_set_servers", "servers": { "stars": { "command": "npx", "args": ["stars"], "env": { "KEY": "secret" } }, "far": { "type": "http", "url": "https://x.example/mcp", "headers": { "Authorization": "Bearer secret" } } } });
    let gone = setup(Some("s-0"));
    gone.say(&[json!({ "type": "board_new_conversation" })]);
    matches(&gone.ask("session/resume", json!({ "sessionId": "s-0", "mcpServers": [] })).unwrap_err(), "does not have it");
    same!(gone.ask("session/new", json!({ "mcpServers": [] })).unwrap()["sessionId"], "s-1");
}
#[test]
fn claude_starts_unmodified_with_full_access_in_its_vm_and_without_the_tools_of_the_users_account() {
    let (session, fresh) = ("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222");
    let command = |folder: &str, session: Option<&str>, fresh: &str| (CLAUDE.command)(&Start { folder: folder.into(), session: session.map(Into::into), fresh: fresh.into() });
    matches(&command("trains", Some(session), fresh), r"^cd ~/src/trains; (?s:.*)--resume 1{8}(?s:.*)--session-id 2{8}(?s:.*)exec claude -p (?s:.*)--strict-mcp-config");
    lacks(&command("", None, fresh), "resume");
    lacks(&command("x; rm -rf ~", Some("$(id)"), fresh), r"rm -rf|\$\(id\)");
    assert!(std::panic::catch_unwind(|| (CLAUDE.command)(&Start { fresh: "$(id)".into(), ..Start::default() })).is_err(), "it is no conversation");
    let signed_in = CLAUDE.sign_in.as_ref().unwrap().signed_in;
    assert!(signed_in("{\"loggedIn\": true, \"email\": \"x\"}").unwrap());
    assert!(!signed_in("{\"loggedIn\": false}").unwrap());
    matches(&signed_in("bash: claude: not found").unwrap_err(), "did not say");
}
