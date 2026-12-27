//! Codex takes part in the board through the same calls as Vibe (see program.rs). `codex app-server` speaks a protocol of its own, one JSON message per line, which this translates.

use std::collections::HashSet;
use std::io::Write;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::thread;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use crate::js::{iso, string, trim, trim_end, truthy};
use crate::mcp::split;
use crate::program::{Answer, Asked, COMPACTING, Input, OnUpdate, Program, SignIn, Talk, Way, Wrong, capital, levels, option, pairs};
use crate::re;

/// Codex reads ~/src/AGENTS.md also from a folder of a project, because the board makes this folder beside it.
const ROOT: &str = ".board";
/// Vibe adds such a line by itself. Codex has to be told.
const RULES: &str = "When you make a Git commit, end its message with an empty line and then this line: Co-Authored-By: Codex <codex@openai.com>";
/// How long a conversation may still be held by the process before.
const BUSY: Duration = Duration::from_secs(45);
const SIGNED_OUT: &str = "Codex is not signed in.";

/// The turn that the board asked for, once Codex has said its number.
struct Turn {
    id: String,
    tell: Sender<Answer>,
}
#[derive(Default)]
struct State {
    thread: String,
    /// The turn that Codex is in, also one that it began by itself.
    running: String,
    turn: Option<Turn>,
    stopping: bool,
    models: Vec<Value>,
    model: String,
    effort: String,
    /// The messages whose letters came in one by one.
    streamed: HashSet<String>,
}
impl State {
    fn chosen(&self) -> Option<&Value> {
        self.models.iter().find(|one| one["model"] == self.model)
    }
    fn efforts(&self) -> Vec<String> {
        self.chosen().and_then(|one| one["supportedReasoningEfforts"].as_array()).into_iter().flatten().map(|one| string(&one["reasoningEffort"])).collect()
    }
    fn usual(&self) -> String {
        self.chosen().and_then(|one| one["defaultReasoningEffort"].as_str()).unwrap_or_default().into()
    }
}
pub struct Codex {
    input: Input,
    on_update: OnUpdate,
    asked: Asked<i64>,
    next: AtomicI64,
    state: Mutex<State>,
}
impl Codex {
    pub fn new(input: Box<dyn Write + Send>, on_update: OnUpdate) -> Codex {
        Codex { input: Input::new(input), on_update, asked: Asked::default(), next: AtomicI64::new(0), state: Mutex::default() }
    }
    fn update(&self, update: Value) {
        (self.on_update)(update);
    }
    fn call(&self, method: &str, params: Value, limit: Option<Duration>) -> Answer {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let heard = self.asked.add(id);
        self.input.write(&json!({ "id": id, "method": method, "params": params }));
        self.asked.wait(&id, &heard, limit)
    }
    /// The agent has full access inside its own VM, so Codex should ask nothing. If it does, the answer is yes, and nobody is there to fill in a form.
    fn answer(&self, id: &Value, method: &str, params: &Value) {
        let yes = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => json!({ "decision": "accept" }),
            "item/permissions/requestApproval" => json!({ "permissions": params["permissions"], "scope": "session" }),
            "item/tool/requestUserInput" => {
                let answers: Map<String, Value> = params["questions"].as_array().into_iter().flatten().map(|one| (string(&one["id"]), json!({ "answers": ["Nobody reads this. Ask on the board, or choose yourself."] }))).collect();
                json!({ "answers": answers })
            }
            "mcpServer/elicitation/request" => {
                if params["mode"] == "form" && params["requestedSchema"]["properties"].as_object().is_none_or(Map::is_empty) {
                    json!({ "action": "accept", "content": {}, "_meta": null })
                } else {
                    json!({ "action": "decline", "content": null, "_meta": null })
                }
            }
            _ => return self.input.write(&json!({ "id": id, "error": { "code": -32601, "message": "Not supported by the board." } })),
        };
        self.input.write(&json!({ "id": id, "result": yes }));
    }
    fn told(&self, method: &str, params: &Value) {
        // What its own helpers do stands in the result of the call that started them.
        if params["threadId"] != self.state.lock().thread {
            return;
        }
        match method {
            "turn/started" => {
                let stop = {
                    let mut state = self.state.lock();
                    state.running = string(&params["turn"]["id"]);
                    state.stopping
                };
                if stop {
                    self.interrupt();
                }
                return;
            }
            "turn/completed" => return self.ended(&params["turn"]),
            "thread/tokenUsage/updated" => {
                let usage = &params["tokenUsage"];
                if truthy(&usage["modelContextWindow"]) {
                    self.update(json!({ "sessionUpdate": "usage_update", "used": usage["last"]["totalTokens"], "size": usage["modelContextWindow"] }));
                }
                return;
            }
            _ => {}
        }
        // A command that it left running can end long after the turn. That is no new work.
        if params["turnId"] != self.state.lock().running {
            return;
        }
        let text = json!({ "type": "text", "text": params["delta"] });
        match method {
            "item/agentMessage/delta" => {
                self.state.lock().streamed.insert(string(&params["itemId"]));
                self.update(json!({ "sessionUpdate": "agent_message_chunk", "messageId": params["itemId"], "content": text }));
            }
            // The parts of one thought stand below each other.
            "item/reasoning/summaryPartAdded" if truthy(&params["summaryIndex"]) => self.update(json!({ "sessionUpdate": "agent_thought_chunk", "messageId": params["itemId"], "content": { "type": "text", "text": "\n\n" } })),
            "item/reasoning/summaryTextDelta" => self.update(json!({ "sessionUpdate": "agent_thought_chunk", "messageId": params["itemId"], "content": text })),
            "turn/plan/updated" => {
                let entries: Vec<Value> = params["plan"].as_array().into_iter().flatten().map(|one| json!({ "content": one["step"], "status": if one["status"] == "inProgress" { "in_progress".into() } else { one["status"].clone() } })).collect();
                self.update(json!({ "sessionUpdate": "plan", "entries": entries }));
            }
            "item/started" | "item/completed" => self.item(&params["item"], method == "item/completed"),
            _ => {}
        }
    }
    fn item(&self, item: &Value, done: bool) {
        if item["type"] == "agentMessage" {
            if done && truthy(&item["text"]) && !self.state.lock().streamed.remove(&string(&item["id"])) {
                self.update(json!({ "sessionUpdate": "agent_message_chunk", "messageId": item["id"], "content": { "type": "text", "text": item["text"] } }));
            }
            return;
        }
        let Some(Shown { title, input, output }) = shown_as(item) else { return };
        if !done {
            return self.update(json!({ "sessionUpdate": "tool_call", "toolCallId": item["id"], "status": "in_progress", "title": title, "rawInput": input }));
        }
        let failed = item["status"] == "failed" || item["status"] == "declined" || item["success"] == false;
        let output = if output.is_empty() { "No output".into() } else { output };
        self.update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": item["id"], "status": if failed { "failed" } else { "completed" }, "title": title, "content": [{ "type": "content", "content": { "type": "text", "text": output } }] }));
    }
    fn ended(&self, turn: &Value) {
        let id = string(&turn["id"]);
        let asked = {
            let mut state = self.state.lock();
            if state.running == id {
                state.running.clear();
            }
            state.streamed.clear();
            if state.turn.as_ref().is_none_or(|one| !one.id.is_empty() && one.id != id) {
                return;
            }
            state.stopping = false;
            state.turn.take().unwrap()
        };
        let error = &turn["error"];
        let _ = asked.tell.send(match turn["status"].as_str() {
            Some("interrupted") => Ok(json!({ "stopReason": "cancelled" })),
            Some("failed") if error["codexErrorInfo"] == "unauthorized" => Err(Wrong::signed_out(SIGNED_OUT)),
            Some("failed") => {
                let first = error["message"].as_str().filter(|words| !words.is_empty()).unwrap_or("Codex stopped with an error.");
                Err(Wrong::new([Some(first), error["additionalDetails"].as_str().filter(|words| !words.is_empty())].into_iter().flatten().collect::<Vec<_>>().join(" ")))
            }
            _ => Ok(json!({ "stopReason": "end_turn" })),
        });
    }
    /// What the leader can choose, as Vibe offers it.
    fn options(&self) -> Value {
        let state = self.state.lock();
        let mut all = Vec::new();
        if !state.models.is_empty() {
            all.push(option("model", "Model", &state.model, state.models.iter().map(|one| (string(&one["model"]), string(&one["displayName"])))));
        }
        let efforts = state.efforts();
        if !efforts.is_empty() {
            all.push(option("thinking", "Thinking", &state.effort, levels(&efforts)));
        }
        json!({ "configOptions": all })
    }
    fn open(&self, method: &str, params: &Value, limit: Option<Duration>) -> Answer {
        let mut wanted = json!({
            "cwd": params["cwd"], "approvalPolicy": "never", "sandbox": "danger-full-access", "developerInstructions": RULES,
            "config": { "project_root_markers": [ROOT], "project_doc_max_bytes": 200_000, "mcp_servers": servers_of(&params["mcpServers"]) },
        });
        if truthy(&params["sessionId"]) {
            wanted["threadId"] = params["sessionId"].clone();
            wanted["excludeTurns"] = true.into();
        }
        let until = Instant::now() + BUSY;
        let opened = loop {
            match self.call(method, wanted.clone(), limit) {
                // After a restart, the process before this one can still hold the conversation for a moment. A new one would know nothing of it.
                Err(wrong) if wrong.message.contains("active writer") && Instant::now() < until => thread::sleep(Duration::from_millis(500)),
                other => break other?,
            }
        };
        let id = {
            let mut state = self.state.lock();
            state.thread = string(&opened["thread"]["id"]);
            state.model = string(&opened["model"]);
            let effort = opened["reasoningEffort"].as_str().unwrap_or_default().to_string();
            state.effort = if effort == state.usual() { String::new() } else { effort };
            state.thread.clone()
        };
        let mut answer = self.options();
        answer["sessionId"] = id.into();
        Ok(answer)
    }
    fn prompt(&self, prompt: &Value) -> Answer {
        let (tell, heard) = channel();
        let params = {
            let mut state = self.state.lock();
            if state.turn.is_some() {
                return Err(Wrong::new("It is still in a turn."));
            }
            state.turn = Some(Turn { id: String::new(), tell });
            let input: Vec<Value> = prompt.as_array().into_iter().flatten().map(|one| json!({ "type": "text", "text": one["text"], "text_elements": [] })).collect();
            let mut params = json!({ "threadId": state.thread, "input": input });
            if !state.model.is_empty() {
                params["model"] = state.model.clone().into();
            }
            // Codex keeps what it got last, so the default has to be said too.
            let effort = if state.effort.is_empty() { state.usual() } else { state.effort.clone() };
            if !effort.is_empty() {
                params["effort"] = effort.into();
            }
            params
        };
        match self.call("turn/start", params, None) {
            Ok(answer) => {
                if let Some(turn) = &mut self.state.lock().turn {
                    turn.id = string(&answer["turn"]["id"]);
                }
            }
            Err(wrong) => {
                let mut state = self.state.lock();
                state.turn = None;
                state.stopping = false;
                return Err(wrong);
            }
        }
        heard.recv().unwrap_or_else(|_| Err(Wrong::new("Stopped.")))
    }
    /// Nobody needs its answer.
    fn interrupt(&self) {
        let params = {
            let state = self.state.lock();
            json!({ "threadId": state.thread, "turnId": state.running })
        };
        self.input.write(&json!({ "id": self.next.fetch_add(1, Ordering::Relaxed), "method": "turn/interrupt", "params": params }));
    }
}
impl Talk for Codex {
    fn read(&self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else { return };
        if let Some(method) = message["method"].as_str() {
            return match message.get("id") {
                None => self.told(method, &message["params"]),
                Some(id) => self.answer(id, method, &message["params"]),
            };
        }
        let Some(id) = message["id"].as_i64() else { return };
        let error = &message["error"];
        self.asked.answer(&id, if error.is_object() {
            Err(Wrong::new(error["message"].as_str().map_or_else(|| format!("Error {}", string(&error["code"])), Into::into)))
        } else {
            Ok(if message["result"].is_null() { json!({}) } else { message["result"].clone() })
        });
    }
    fn request(&self, method: &str, params: &Value, limit: Option<Duration>) -> Answer {
        match method {
            "initialize" => {
                let mut client = json!({ "title": "agent-comms" });
                for (key, value) in params["clientInfo"].as_object().into_iter().flatten() {
                    client[key] = value.clone();
                }
                self.call("initialize", json!({ "clientInfo": client, "capabilities": null }), limit)?;
                self.input.write(&json!({ "method": "initialized" }));
                // It also tells who is signed in. That is nobody's business here, so only whether somebody is gets used.
                let answer = self.call("account/read", json!({}), limit)?;
                if !truthy(&answer["account"]) && truthy(&answer["requiresOpenaiAuth"]) {
                    return Err(Wrong::signed_out(SIGNED_OUT));
                }
                let mut cursor = Value::Null;
                for _ in 0..10 {
                    let page = self.call("model/list", json!({ "cursor": cursor }), limit)?;
                    self.state.lock().models.extend(page["data"].as_array().into_iter().flatten().filter(|one| !truthy(&one["hidden"])).cloned());
                    cursor = page["nextCursor"].clone();
                    if !truthy(&cursor) {
                        break;
                    }
                }
                Ok(json!({}))
            }
            "session/new" => self.open("thread/start", params, limit),
            "session/resume" => self.open("thread/resume", params, limit),
            "session/set_config_option" => {
                {
                    let mut state = self.state.lock();
                    let value = string(&params["value"]);
                    if params["configId"] == "model" {
                        if !state.models.iter().any(|one| one["model"] == value) {
                            return Err(Wrong::new(format!("Codex has no model {value}.")));
                        }
                        state.model = value;
                    } else if params["configId"] == "thinking" {
                        state.effort = value;
                    }
                    if !state.efforts().contains(&state.effort) {
                        state.effort.clear();
                    }
                }
                Ok(self.options())
            }
            "session/prompt" => self.prompt(&params["prompt"]),
            _ => Err(Wrong::new(format!("Codex has no {method}."))),
        }
    }
    fn cancel(&self, _session: &str) {
        let running = {
            let mut state = self.state.lock();
            if state.turn.is_none() && state.running.is_empty() {
                return;
            }
            // Before the turn has a number, it is stopped as soon as it has one.
            state.stopping = state.running.is_empty();
            !state.running.is_empty()
        };
        if running {
            self.interrupt();
        }
    }
    fn fail(&self, why: &str) {
        self.asked.fail(why);
        if let Some(turn) = self.state.lock().turn.take() {
            let _ = turn.tell.send(Err(Wrong::new(why)));
        }
    }
    fn plan(&self) -> Option<Answer> {
        Some(self.call("account/rateLimits/read", json!({}), Some(Duration::from_secs(60))).map(|answer| {
            let windows = limits_of(&answer["rateLimits"]);
            if windows.is_empty() { Value::Null } else { json!({ "plan": plan_of(&answer["rateLimits"]["planType"]), "windows": windows }) }
        }))
    }
}

/// The servers of Settings, Tools as Codex wants to hear of them.
fn servers_of(servers: &Value) -> Value {
    servers.as_array().into_iter().flatten().map(|s| {
        let mut server = if truthy(&s["url"]) { json!({ "url": s["url"], "http_headers": pairs(&s["headers"]) }) } else { json!({ "command": s["command"], "args": s["args"], "env": pairs(&s["env"]) }) };
        server["default_tools_approval_mode"] = "approve".into();
        (string(&s["name"]), server)
    }).collect::<Map<_, _>>().into()
}
/// Codex says how it runs a command, such as /bin/bash -lc 'npm test'. People want the command.
fn plain(command: &str) -> String {
    if re!(r"^\S*\b(ba|z|da)?sh -l?c ").is_match(command) {
        if let [_, _, inside] = &split(command)[..] {
            return inside.clone();
        }
    }
    command.into()
}
fn words_of(content: &Value) -> String {
    content.as_array().into_iter().flatten().map(|one| one["text"].as_str().map_or_else(|| format!("[{}]", string(&one["type"])), Into::into)).collect::<Vec<_>>().join("\n")
}
struct Shown {
    title: String,
    input: Value,
    output: String,
}
/// What a step of Codex is called on the page, and what stands in it. The other kinds are no steps.
fn shown_as(item: &Value) -> Option<Shown> {
    let shown = |title: String, input: Value, output: String| Some(Shown { title, input, output });
    match item["type"].as_str()? {
        "commandExecution" => {
            let command = plain(&string(&item["command"]));
            let code = if truthy(&item["exitCode"]) { format!("\n[It ended with code {}]", string(&item["exitCode"])) } else { String::new() };
            let output = format!("{}{code}", trim_end(item["aggregatedOutput"].as_str().unwrap_or_default()));
            shown(format!("bash: {command}"), json!({ "command": command }), trim(&output).into())
        }
        "fileChange" => {
            let changes = item["changes"].as_array().cloned().unwrap_or_default();
            let all = |kind: &str| changes.iter().all(|one| one["kind"]["type"] == kind);
            let verb = if all("add") { "Writing" } else if all("delete") { "Deleted" } else { "Editing" };
            let text = changes.iter().map(|one| format!("{}\n{}", string(&one["path"]), string(&one["diff"]))).collect::<Vec<_>>().join("\n");
            shown(format!("{verb} {}", changes.iter().map(|one| string(&one["path"])).collect::<Vec<_>>().join(", ")), text.clone().into(), text)
        }
        "mcpToolCall" => shown(format!("{}: {}", string(&item["server"]), string(&item["tool"])), item["arguments"].clone(), item["error"]["message"].as_str().map_or_else(|| words_of(&item["result"]["content"]), Into::into)),
        "dynamicToolCall" => shown(string(&item["tool"]), item["arguments"].clone(), words_of(&item["contentItems"])),
        "collabAgentToolCall" => {
            let said: Vec<&str> = item["agentsStates"].as_object().into_iter().flat_map(Map::values).filter_map(|one| one["message"].as_str()).filter(|words| !words.is_empty()).collect();
            shown(format!("Worked with a helper: {}", string(&item["tool"])), item["prompt"].clone(), said.join("\n"))
        }
        "webSearch" => shown(if truthy(&item["query"]) { format!("Searched the web: {}", string(&item["query"])) } else { "Searched the web".into() }, Value::Null, String::new()),
        "imageView" => shown(format!("Looked at {}", string(&item["path"])), Value::Null, String::new()),
        "contextCompaction" => shown(COMPACTING.into(), Value::Null, String::new()),
        _ => None,
    }
}

const HOUR: i64 = 60;
const DAY: i64 = 24 * HOUR;
/// The names that the page knows, or else how long it lasts.
fn name_of(minutes: i64) -> String {
    match minutes {
        0 => "plan".into(),
        _ if minutes == 5 * HOUR => "session".into(),
        DAY => "day".into(),
        _ if minutes == 7 * DAY => "week".into(),
        _ if (28 * DAY..=31 * DAY).contains(&minutes) => "month".into(),
        _ => {
            let (count, unit) = if minutes % DAY == 0 { (minutes / DAY, "day") } else if minutes % HOUR == 0 { (minutes / HOUR, "hour") } else { (minutes, "minute") };
            format!("{count} {unit}{}", if count == 1 { "" } else { "s" })
        }
    }
}
/// How much of the plan is used, for the Usage card. The shortest part runs out first.
pub fn limits_of(limits: &Value) -> Vec<Value> {
    let mut all: Vec<(i64, Value)> = [&limits["primary"], &limits["secondary"]].into_iter().filter(|part| part["usedPercent"].is_number()).map(|part| {
        let minutes = part["windowDurationMins"].as_i64().unwrap_or(0);
        let resets = part["resetsAt"].as_i64().filter(|at| *at != 0).map(|at| iso(at * 1000));
        let percent = if part["usedPercent"].as_f64() < Some(0.0) { json!(0) } else { part["usedPercent"].clone() };
        (minutes, json!({ "name": name_of(minutes), "percent": percent, "resets_at": resets }))
    }).collect();
    all.sort_by_key(|(minutes, _)| *minutes);
    all.into_iter().map(|(_, window)| window).collect()
}
fn plan_of(kind: &Value) -> Option<String> {
    kind.as_str().filter(|kind| *kind != "unknown" && !kind.is_empty()).map(|kind| capital(kind).replace('_', " "))
}

pub static CODEX: Program = Program {
    command: |_| format!("mkdir -p ~/src/{ROOT} && exec codex app-server"),
    talk: |input, _, on_update| Arc::new(Codex::new(input, on_update)),
    // The way that OpenAI gives for Linux. It checks what it loads, and puts the command in ~/.local/bin.
    install: Some(r#"[ -x ~/.local/bin/codex ] || { file=$(mktemp) && curl -fsSL -o "$file" https://chatgpt.com/codex/install.sh && CODEX_NON_INTERACTIVE=1 sh "$file" && rm "$file"; }"#),
    sign_in: Some(SignIn {
        status: "~/.local/bin/codex login status 2>&1 || true",
        out: "~/.local/bin/codex logout",
        signed_in: |answer| Ok(answer.lines().any(|line| line.starts_with("Logged in using "))),
        ways: &[Way {
            id: "device", name: "Sign in with ChatGPT", command: "codex login --device-auth", code: true,
            about: "Uses your ChatGPT plan. Device sign-in must be allowed first, in ChatGPT under Settings, Security. In a workspace, its admin allows it.",
        }],
    }),
};
