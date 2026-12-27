//! Runs in a VM: src/mcp-check.ts. Installs an MCP server when it has to be, starts it as an agent would, and says which tools it has.

use crate::error::{Error, Res};
use crate::js::{Fields, cut, len, slice, trim, truthy};
use crate::{exec, http, re};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::channel;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Deserialize)]
pub struct Pair {
    pub name: String,
    pub value: String,
}
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Wire {
    pub name: String,
    pub install: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: Vec<Pair>,
    pub url: Option<String>,
    pub headers: Vec<Pair>,
}
fn last(text: &str) -> &str {
    let text = trim(text);
    slice(text, len(text).saturating_sub(600), len(text))
}
fn wrong(words: impl Into<String>) -> Value {
    json!({ "error": words.into() })
}
fn found(hello: &Value, tools: &Value) -> Value {
    let names: Vec<Value> = tools["tools"].as_array().map(|all| all.iter().map(|tool| tool["name"].clone()).collect()).unwrap_or_default();
    json!({ "tools": names, "version": hello["serverInfo"].words("version") })
}
/// A program with what an agent would give it.
fn with_env(program: &str, wanted: &Wire) -> Command {
    let mut command = exec::command(program);
    command.env("DEBIAN_FRONTEND", "noninteractive");
    if wanted.url.is_none() {
        command.envs(wanted.env.iter().map(|one| (&one.name, &one.value)));
    }
    command
}

/// Stops the program when nobody needs it any more.
struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
/// Runs the instructions that install it. Gives what went wrong.
fn install(wanted: &Wire, home: &Path) -> Res<Option<Value>> {
    let folder = home.join(".agent-comms").join("mcp");
    let mark = folder.join(&wanted.name);
    let now: String = Sha256::digest(&wanted.install).iter().map(|byte| format!("{byte:02x}")).collect();
    if fs::read_to_string(&mark).is_ok_and(|before| before == now) {
        return Ok(None);
    }
    let failed = |words: &str| Ok(Some(wrong(format!("Installing it failed. {}", last(words)))));
    let limit = Instant::now() + Duration::from_secs(20 * 60);
    let mut bash = with_env("bash", wanted);
    bash.args(["-e", "-o", "pipefail", "-c", &wanted.install]).current_dir(home).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match bash.spawn() {
        Ok(child) => Running(child),
        Err(error) => return failed(&error.to_string()),
    };
    let (say, heard) = channel();
    let parts: [(usize, Option<Box<dyn Read + Send>>); 2] = [(0, child.0.stdout.take().map(|from| Box::new(from) as _)), (1, child.0.stderr.take().map(|from| Box::new(from) as _))];
    for (which, from) in parts {
        let say = say.clone();
        thread::spawn(move || {
            let mut all = Vec::new();
            let _ = from.map(|mut from| from.read_to_end(&mut all));
            let _ = say.send((which, String::from_utf8_lossy(&all).into_owned()));
        });
    }
    let code = exec::wait(&mut child.0, limit.saturating_duration_since(Instant::now()));
    if code != Some(0) {
        // What it started may live on and keep these open.
        let mut texts = [String::new(), String::new()];
        while let Ok((which, text)) = heard.recv_timeout(Duration::from_secs(5)) {
            texts[which] = text;
            if texts.iter().all(|text| !text.is_empty()) {
                break;
            }
        }
        let [out, err] = texts;
        let late = if code.is_none() { "It took longer than 20 minutes." } else { "" };
        return failed([err.as_str(), &out, late].into_iter().find(|text| !text.is_empty()).unwrap_or(""));
    }
    fs::create_dir_all(&folder)?;
    fs::write(mark, now)?;
    Ok(None)
}

fn hello() -> Value {
    json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "agent-comms", "version": "0.1.0" } })
}
/// The answers in what a server sent: one, or a stream of them.
fn answers(text: &str) -> Res<Vec<Value>> {
    if re!(r"(?m)^(event|data|id|:)").is_match(text) && !trim(text).starts_with('{') {
        return text.split('\n').filter_map(|line| line.strip_prefix("data:")).map(|line| Ok(serde_json::from_str(trim(line))?)).collect();
    }
    Ok(vec![serde_json::from_str(trim(text))?])
}
/// Talks to a server on the web. An `Err` means that it could not be reached.
fn remote(wanted: &Wire, url: &str) -> Res<Value> {
    let mut session: Option<String> = None;
    // Gives its result, or what to say about it.
    let mut ask = |id: Option<i64>, method: &str, params: Option<Value>| -> Res<Result<Value, Value>> {
        let mut body = Map::from_iter([("jsonrpc".to_string(), json!("2.0"))]);
        body.extend(id.map(|id| ("id".to_string(), json!(id))));
        body.insert("method".into(), json!(method));
        body.extend(params.map(|params| ("params".to_string(), params)));
        let mut headers: http::Headers = vec![("content-type", "application/json".into()), ("accept", "application/json, text/event-stream".into())];
        headers.extend(session.clone().map(|session| ("mcp-session-id", session)));
        for one in &wanted.headers {
            headers.retain(|(key, _)| !key.eq_ignore_ascii_case(&one.name));
            // This program ends in a moment, so nothing piles up.
            headers.push((one.name.clone().leak(), one.value.clone()));
        }
        let reply = http::post(url, &headers, json!(body).to_string().as_bytes(), Duration::from_secs(30)).map_err(Error::Other)?;
        session = reply.header("mcp-session-id").map(String::from).or(session.take());
        let text = reply.text();
        if reply.status == 401 || reply.status == 403 {
            return Ok(Err(wrong("It wants a key. Add it under Keys, for example: Authorization=Bearer YOUR-KEY")));
        }
        if !reply.ok() {
            return Ok(Err(wrong(format!("It answered {}. {}", reply.status, cut(last(&text), 200)))));
        }
        let Some(id) = id else { return Ok(Ok(Value::Null)) };
        let said = answers(&text)?.into_iter().find(|one| one["id"] == id).unwrap_or_default();
        Ok(if truthy(&said["error"]) { Err(wrong(said["error"].string("message"))) } else { Ok(said["result"].clone()) })
    };
    let first = match ask(Some(1), "initialize", Some(hello()))? {
        Ok(first) => first,
        Err(answer) => return Ok(answer),
    };
    if let Err(answer) = ask(None, "notifications/initialized", None)? {
        return Ok(answer);
    }
    Ok(match ask(Some(2), "tools/list", Some(json!({})))? {
        Ok(tools) => found(&first, &tools),
        Err(answer) => answer,
    })
}

enum Heard {
    Line(String),
    /// What came without an end of the line, when there is nothing more.
    OutOver(String),
    Err(String),
    ErrOver,
}
/// Starts a server in the VM and talks to it.
fn local(wanted: &Wire, home: &Path, limit: Duration) -> Value {
    let program = wanted.command.clone().unwrap_or_default();
    let mut command = with_env(&program, wanted);
    command.args(&wanted.args).current_dir(home.join("src")).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => Running(child),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return wrong(format!("There is no program named {program} in the VM. Add instructions that say how to install it. This is tried again after that.")),
        Err(error) => return wrong(error.to_string()),
    };
    let (Some(mut stdin), Some(stdout), Some(mut stderr)) = (child.0.stdin.take(), child.0.stdout.take(), child.0.stderr.take()) else { return wrong("It has no input and output.") };
    let mut say = |message: Value| {
        let _ = stdin.write_all(format!("{message}\n").as_bytes()).and_then(|()| stdin.flush());
    };
    let (tell, heard) = channel();
    let also = tell.clone();
    thread::spawn(move || {
        let mut from = BufReader::new(stdout);
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = from.read_until(b'\n', &mut line);
            let words = String::from_utf8_lossy(&line).into_owned();
            if read.is_err() || !line.ends_with(b"\n") {
                let _ = tell.send(Heard::OutOver(words));
                return;
            }
            let _ = tell.send(Heard::Line(words));
        }
    });
    thread::spawn(move || {
        let mut part = [0; 4096];
        while let Ok(n @ 1..) = stderr.read(&mut part) {
            let _ = also.send(Heard::Err(String::from_utf8_lossy(&part[..n]).into_owned()));
        }
        let _ = also.send(Heard::ErrOver);
    });
    // The first start of npx or uvx downloads it.
    let end = Instant::now() + limit;
    let (mut out, mut err, mut first, mut open) = (String::new(), String::new(), Value::Null, 2);
    say(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": hello() }));
    while open > 0 {
        match heard.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Err(_) => return wrong(format!("It started, but gave no answer in 3 minutes. {}", last(&err))),
            Ok(Heard::Err(words)) => err += &words,
            Ok(Heard::ErrOver) => open -= 1,
            Ok(Heard::OutOver(words)) => {
                out = words;
                open -= 1;
            }
            Ok(Heard::Line(line)) => {
                let Ok(line) = serde_json::from_str::<Value>(trim(&line)) else { continue };
                if truthy(&line["error"]) && truthy(&line["id"]) {
                    return wrong(line["error"].string("message"));
                }
                if line["id"] == 1 {
                    first = line["result"].clone();
                    say(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
                    say(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }));
                }
                if line["id"] == 2 {
                    return found(&first, &line["result"]);
                }
            }
        }
    }
    let code = exec::wait(&mut child.0, end.saturating_duration_since(Instant::now()));
    let words = if err.is_empty() { &out } else { &err };
    wrong(format!("It ended with code {}. {}", code.map_or("null".into(), |code| code.to_string()), last(words)))
}
/// Gives `tools` and `version`, or `error`: the line that the board reads. `home` is the folder of the user.
pub fn check(wanted: &Wire, home: &Path) -> Value {
    if !wanted.install.is_empty() {
        match install(wanted, home) {
            Ok(None) => {}
            Ok(Some(answer)) => return answer,
            Err(error) => return wrong(format!("Installing it failed. {}", last(&error.to_string()))),
        }
    }
    match &wanted.url {
        Some(url) if !url.is_empty() => remote(wanted, url).unwrap_or_else(|error| wrong(format!("It could not be reached. {error}"))),
        _ => local(wanted, home, Duration::from_secs(180)),
    }
}
