//! Claude Code takes part in the board through the same calls as Vibe (see program.rs). It speaks a protocol of its own, one JSON message per line, which this translates.

use std::io::Write;
use std::sync::Arc;
use std::sync::mpsc::{Sender, channel};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use crate::js::{string, truthy};
use crate::program::{Answer, Asked, COMPACTING, Input, OnUpdate, Program, SignIn, Start, Talk, Way, Wrong, capital, levels, option, pairs};
use crate::re;

#[derive(Default)]
struct State {
    /// The conversation that the process was started with.
    session: String,
    /// Why it could not open the earlier conversation.
    lost: String,
    /// What it said last fails because nobody is signed in.
    signed_out: bool,
    turn: Option<Sender<Answer>>,
    stopping: bool,
    next: u64,
    /// The message that streams in now, and the open command of a compaction.
    message: String,
    compacting: String,
    models: Vec<Value>,
    model: String,
    effort: String,
    used: u64,
    size: u64,
}
pub struct Claude {
    input: Input,
    on_update: OnUpdate,
    start: Start,
    asked: Asked<String>,
    state: Mutex<State>,
}
impl Claude {
    pub fn new(input: Box<dyn Write + Send>, start: Start, on_update: OnUpdate) -> Claude {
        let session = start.session.clone().unwrap_or_else(|| start.fresh.clone());
        Claude { input: Input::new(input), on_update, start, asked: Asked::default(), state: Mutex::new(State { session, model: "default".into(), ..State::default() }) }
    }
    fn update(&self, update: Value) {
        (self.on_update)(update);
    }
    fn next(&self) -> u64 {
        let mut state = self.state.lock();
        state.next += 1;
        state.next
    }
    fn control(&self, request: Value, limit: Option<Duration>) -> Answer {
        let id = format!("board-{}", self.next());
        let heard = self.asked.add(id.clone());
        self.input.write(&json!({ "type": "control_request", "request_id": id, "request": request }));
        self.asked.wait(&id, &heard, limit)
    }
    fn streamed(&self, event: &Value) {
        if event["type"] == "message_start" {
            self.state.lock().message = string(&event["message"]["id"]);
            return self.full(&event["message"]["usage"]);
        }
        if event["type"] != "content_block_delta" {
            return;
        }
        let delta = &event["delta"];
        let id = format!("{}-{}", self.state.lock().message, string(&event["index"]));
        if delta["type"] == "text_delta" {
            self.update(json!({ "sessionUpdate": "agent_message_chunk", "messageId": id, "content": { "type": "text", "text": delta["text"] } }));
        }
        if delta["type"] == "thinking_delta" && truthy(&delta["thinking"]) {
            self.update(json!({ "sessionUpdate": "agent_thought_chunk", "messageId": id, "content": { "type": "text", "text": delta["thinking"] } }));
        }
    }
    fn started(&self, block: &Value) {
        let (name, input) = (block["name"].as_str().unwrap_or_default(), &block["input"]);
        if name == "TodoWrite" && input["todos"].is_array() {
            self.update(json!({ "sessionUpdate": "plan", "entries": input["todos"] }));
        }
        let about = ["command", "file_path", "path", "pattern", "url", "query", "description"].iter().map(|key| &input[*key]).find(|one| !one.is_null()).map_or_else(String::new, string);
        let title = format!("{}{}", if name == "Bash" { "bash" } else { name }, if about.is_empty() { String::new() } else { format!(": {about}") });
        self.update(json!({ "sessionUpdate": "tool_call", "toolCallId": block["id"], "status": "in_progress", "title": title, "rawInput": input }));
    }
    fn noted(&self, m: &Value) {
        let compacts = m["subtype"] == "status" && m["status"] == "compacting";
        let open = self.state.lock().compacting.clone();
        if compacts && open.is_empty() {
            let id = format!("compact-{}", self.next());
            self.state.lock().compacting.clone_from(&id);
            self.update(json!({ "sessionUpdate": "tool_call", "toolCallId": id, "status": "in_progress", "title": COMPACTING }));
        } else if !open.is_empty() && !compacts && (m["subtype"] == "status" || m["subtype"] == "compact_boundary") {
            self.state.lock().compacting.clear();
            self.update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": open, "status": if truthy(&m["compact_error"]) { "failed" } else { "completed" } }));
        }
    }
    /// How full its conversation is. All that it read for this message counts, also what was cached.
    fn full(&self, usage: &Value) {
        if !usage.is_object() {
            return;
        }
        let used = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].iter().filter_map(|key| usage[*key].as_u64()).sum();
        self.state.lock().used = used;
        self.say_full();
    }
    fn say_full(&self) {
        let State { used, size, .. } = *self.state.lock();
        if size > 0 && used > 0 {
            self.update(json!({ "sessionUpdate": "usage_update", "used": used, "size": size }));
        }
    }
    fn ended(&self, m: &Value) {
        let largest = m["modelUsage"].as_object().into_iter().flat_map(Map::values).filter_map(|one| one["contextWindow"].as_u64()).max().unwrap_or(0);
        let (turn, stopped, signed_out) = {
            let mut state = self.state.lock();
            state.size = state.size.max(largest);
            (state.turn.take(), std::mem::take(&mut state.stopping), state.signed_out)
        };
        self.say_full();
        let Some(turn) = turn else { return };
        let _ = turn.send(if stopped {
            Ok(json!({ "stopReason": "cancelled" }))
        } else if m["subtype"] == "error_max_turns" {
            Ok(json!({ "stopReason": "max_turn_requests" }))
        } else if truthy(&m["is_error"]) {
            let errors = m["errors"].as_array().map(|all| all.iter().map(string).collect::<Vec<_>>().join(" ")).unwrap_or_default();
            let why = [errors, m["result"].as_str().unwrap_or_default().into(), "Claude stopped with an error.".into()].into_iter().find(|one| !one.is_empty()).unwrap();
            Err(if signed_out { Wrong::signed_out(why) } else { Wrong::new(why) })
        } else {
            Ok(json!({ "stopReason": m["stop_reason"].as_str().unwrap_or("end_turn") }))
        });
    }
    /// What the leader can choose, as Vibe offers it.
    fn options(&self) -> Value {
        let state = self.state.lock();
        let mut all = Vec::new();
        if !state.models.is_empty() {
            all.push(option("model", "Model", &state.model, state.models.iter().map(|one| (string(&one["value"]), string(&one["displayName"])))));
        }
        let efforts: Vec<String> = state.models.iter().find(|one| one["value"] == state.model).and_then(|one| one["supportedEffortLevels"].as_array()).into_iter().flatten().map(string).collect();
        if !efforts.is_empty() {
            all.push(option("thinking", "Thinking", &state.effort, levels(&efforts)));
        }
        json!({ "configOptions": all })
    }
    /// Gives it the tools of the board. They go through its input, because their keys would show in a list of processes.
    fn tools(&self, servers: &Value, limit: Option<Duration>) -> Result<(), Wrong> {
        let Some(servers) = servers.as_array().filter(|all| !all.is_empty()) else { return Ok(()) };
        let all: Map<String, Value> = servers.iter().map(|s| (string(&s["name"]), server_of(s))).collect();
        self.control(json!({ "subtype": "mcp_set_servers", "servers": all }), limit).map(|_| ())
    }
}
impl Talk for Claude {
    fn read(&self, line: &str) {
        let Ok(m) = serde_json::from_str::<Value>(line) else { return };
        // What its own helpers do stands in the result of the command that started them.
        if truthy(&m["parent_tool_use_id"]) {
            return;
        }
        match m["type"].as_str().unwrap_or_default() {
            // From the command below, before Claude itself starts.
            "board_new_conversation" => {
                let mut state = self.state.lock();
                state.lost = "Claude does not have it any more".into();
                state.session.clone_from(&self.start.fresh);
            }
            "control_response" => {
                let answer = &m["response"];
                self.asked.answer(&string(&answer["request_id"]), if answer["subtype"] == "success" {
                    Ok(if answer["response"].is_null() { json!({}) } else { answer["response"].clone() })
                } else {
                    Err(Wrong::new(answer["error"].as_str().unwrap_or("Claude refused this.")))
                });
            }
            "stream_event" => self.streamed(&m["event"]),
            "assistant" => {
                self.state.lock().signed_out = m["error"] == "authentication_failed";
                for block in m["message"]["content"].as_array().into_iter().flatten().filter(|block| block["type"] == "tool_use") {
                    self.started(block);
                }
                self.full(&m["message"]["usage"]);
            }
            "user" => {
                for block in m["message"]["content"].as_array().into_iter().flatten().filter(|block| block["type"] == "tool_result") {
                    let (words, pictures) = (words_of(&block["content"]), pictures_of(&block["content"]));
                    let words = if words.is_empty() && pictures.is_empty() { "No output" } else { &words };
                    let content: Vec<Value> = std::iter::once(json!({ "type": "text", "text": words })).chain(pictures).map(|one| json!({ "type": "content", "content": one })).collect();
                    self.update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": block["tool_use_id"], "status": if truthy(&block["is_error"]) { "failed" } else { "completed" }, "content": content }));
                }
            }
            "system" => self.noted(&m),
            "result" => self.ended(&m),
            _ => {}
        }
    }
    fn request(&self, method: &str, params: &Value, limit: Option<Duration>) -> Answer {
        match method {
            "initialize" => {
                // It also tells who is signed in. That is nobody's business here, so only the models are kept.
                let answer = self.control(json!({ "subtype": "initialize" }), limit)?;
                self.state.lock().models = answer["models"].as_array().cloned().unwrap_or_default();
                Ok(json!({}))
            }
            "session/resume" => {
                let lost = self.state.lock().lost.clone();
                if !lost.is_empty() {
                    return Err(Wrong::new(lost));
                }
                self.tools(&params["mcpServers"], limit)?;
                // It may go on with the model of that time. The board sets the chosen one after this.
                self.control(json!({ "subtype": "set_model", "model": "default" }), limit)?;
                self.control(json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": null } }), limit)?;
                Ok(self.options())
            }
            "session/new" => {
                self.tools(&params["mcpServers"], limit)?;
                let mut answer = self.options();
                answer["sessionId"] = self.state.lock().session.clone().into();
                Ok(answer)
            }
            "session/set_config_option" => {
                let value = string(&params["value"]);
                if params["configId"] == "model" {
                    self.control(json!({ "subtype": "set_model", "model": value }), limit)?;
                    self.state.lock().model = value;
                } else if params["configId"] == "thinking" {
                    let level = if value.is_empty() { Value::Null } else { value.clone().into() };
                    self.control(json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": level } }), limit)?;
                    self.state.lock().effort = value;
                }
                Ok(self.options())
            }
            "session/prompt" => {
                let (tell, heard) = channel();
                {
                    let mut state = self.state.lock();
                    if state.turn.is_some() {
                        return Err(Wrong::new("It is still in a turn."));
                    }
                    state.turn = Some(tell);
                }
                self.input.write(&json!({ "type": "user", "message": { "role": "user", "content": params["prompt"] } }));
                heard.recv().unwrap_or_else(|_| Err(Wrong::new("Stopped.")))
            }
            _ => Err(Wrong::new(format!("Claude has no {method}."))),
        }
    }
    fn cancel(&self, _session: &str) {
        {
            let mut state = self.state.lock();
            if state.turn.is_none() {
                return;
            }
            state.stopping = true;
        }
        // Nobody needs its answer.
        let id = format!("board-{}", self.next());
        self.input.write(&json!({ "type": "control_request", "request_id": id, "request": { "subtype": "interrupt" } }));
    }
    fn fail(&self, why: &str) {
        self.asked.fail(why);
        if let Some(turn) = self.state.lock().turn.take() {
            let _ = turn.send(Err(Wrong::new(why)));
        }
    }
    /// How much of the plan is used. With an API key, or while nobody is signed in, there is none.
    fn plan(&self) -> Option<Answer> {
        // Without the skip it reads through all conversations of the last week.
        Some(self.control(json!({ "subtype": "get_usage", "skip_behaviors": true }), Some(Duration::from_secs(30))).map(|answer| plan_of(&answer)))
    }
}

fn words_of(content: &Value) -> String {
    match content {
        Value::String(words) => words.clone(),
        Value::Array(all) => all.iter().filter(|one| one["source"]["type"] != "base64").map(|one| if one["type"] == "text" { string(&one["text"]) } else { format!("[{}]", string(&one["type"])) }).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}
/// The pictures in a result, as the Agent Client Protocol has them.
fn pictures_of(content: &Value) -> Vec<Value> {
    content.as_array().into_iter().flatten().filter(|one| one["type"] == "image" && one["source"]["type"] == "base64").map(|one| json!({ "type": "image", "data": one["source"]["data"], "mimeType": one["source"]["media_type"] })).collect()
}
/// The way in which Claude wants to hear of an MCP server. The board has it as the Agent Client Protocol does: see mcp.rs.
fn server_of(s: &Value) -> Value {
    if truthy(&s["url"]) {
        json!({ "type": s["type"], "url": s["url"], "headers": pairs(&s["headers"]) })
    } else {
        json!({ "command": s["command"], "args": s["args"], "env": pairs(&s["env"]) })
    }
}
/// Reads its answer about the plan. A window that it knows nothing about is left out.
pub fn plan_of(answer: &Value) -> Value {
    let limits = &answer["rate_limits"];
    let mut all = vec![("session".to_string(), &limits["five_hour"]), ("week".to_string(), &limits["seven_day"])];
    all.extend(limits["model_scoped"].as_array().into_iter().flatten().map(|one| (format!("This week, {}", string(&one["display_name"])), one)));
    let windows: Vec<Value> = all.into_iter().filter(|(_, one)| one["utilization"].is_number()).map(|(name, one)| {
        let percent = if one["utilization_precise"].is_null() { &one["utilization"] } else { &one["utilization_precise"] };
        json!({ "name": name, "percent": percent, "resets_at": one["resets_at"] })
    }).collect();
    if windows.is_empty() {
        return Value::Null;
    }
    let plan = answer["subscription_type"].as_str().filter(|plan| !plan.is_empty()).map(capital);
    json!({ "plan": plan, "windows": windows })
}

fn is_uuid(id: &str) -> bool {
    re!(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$").is_match(id)
}
/// Only for this process. A tool server that says nothing for 5 minutes hangs: by itself Claude Code waits 30. The memory of an agent is on the board, and what it makes goes to GitHub, not to a page on claude.ai. It reads the board's AGENTS.md also beside a CLAUDE.md of the project.
const SETTINGS: &str = r#"{"autoMemoryEnabled":false,"enableArtifact":false,"env":{"CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT":"300000"},"pluginConfigs":{"cc-plugin-agents-md@builtin":{"options":{"instructionFiles":"claude-md-and-agents-md"}}}}"#;

/// It has full access inside its own VM. --strict-mcp-config keeps the tools of the user's own account away from it, such as their mail.
fn command(Start { folder, session, fresh }: &Start) -> String {
    assert!(is_uuid(fresh), "This is no conversation of Claude Code.");
    let folder = if re!(r"^[a-z0-9-]*$").is_match(folder) { folder.as_str() } else { "" };
    let set = match session.as_deref().filter(|id| is_uuid(id)) {
        Some(session) => format!(r#"if ls ~/.claude/projects/*/{session}.jsonl >/dev/null 2>&1; then set -- --resume {session}; else echo '{{"type":"board_new_conversation"}}'; set -- --session-id {fresh}; fi"#),
        None => format!("set -- --session-id {fresh}"),
    };
    format!(r#"cd ~/src/{folder}; {set}; exec claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --dangerously-skip-permissions --strict-mcp-config --settings '{SETTINGS}' "$@""#)
}

/// Claude Code as Anthropic publishes it. Each user signs in to it with their own account, inside the VM.
pub static CLAUDE: Program = Program {
    install: Some("[ -x ~/.local/bin/claude ] || { set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash; }; ~/.local/bin/claude --version"),
    sign_in: Some(SignIn {
        // Its code is 1 when nobody is signed in.
        status: "~/.local/bin/claude auth status || true",
        out: "~/.local/bin/claude auth logout",
        signed_in: |answer| serde_json::from_str::<Value>(answer).map(|answer| answer["loggedIn"] == true).map_err(|_| "Claude Code did not say whether somebody is signed in.".into()),
        ways: &[
            Way { id: "plan", name: "Claude plan", about: "Pro, Max, Ultra, Team or Enterprise", command: "claude auth login --claudeai", code: false },
            Way { id: "console", name: "Anthropic Console", about: "You pay for what is used", command: "claude auth login --console", code: false },
            Way { id: "sso", name: "Single sign-on", about: "For companies", command: "claude auth login --sso", code: false },
        ],
    }),
    command,
    talk: |input, start, on_update| Arc::new(Claude::new(input, start, on_update)),
};
