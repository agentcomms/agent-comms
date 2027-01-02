//! The commands of agents and of the leader: src/cli.ts.

use crate::away::{Board as Standing, Kept, ONCE, Place, STILL_AWAY};
use crate::error::{Error, Res};
use crate::exec;
use crate::home::{home, server_file, user_home};
use crate::js::{Fields, slice, trim};
use crate::leaks::{find_leaks, leak_list};
use crate::look::{count_looks, count_review, end_looks, keep_limits, looked, looks, overtime};
use crate::picture::hex;
use crate::re;
use crate::release;
use crate::repo::{self, Code, Source, Target};
use crate::secret::random;
use crate::sync::{holding, note_saved, prepare, store};
use base64::{Engine, prelude::BASE64_STANDARD_NO_PAD};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::cell::OnceCell;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const HELP: &str = include_str!("help.txt");
pub fn help() -> String {
    HELP.replace('\r', "").replacen("Leader:\n", "Leader:\n  start [--autostart] [--open]    run the board. Work is paused until: continue. --autostart: the agents work at once. --open: show the page in the browser\n", 1)
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// It is there or not.
    Switch,
    Text,
    /// It can be given more than once.
    List,
}
const OPTIONS: [(&str, Kind); 66] = {
    use Kind::{List, Switch, Text};
    [
        ("same", Text), ("all", Switch), ("urgent", Switch), ("allow-overlap", Switch), ("finished", Switch), ("anyway", Switch), ("versioning", Switch), ("testing", Switch), ("last", Text), ("instead", Text), ("no-code", Switch), ("done", Text), ("failed", Text), ("next", Text), ("blocker", Text),
        ("commit", Text), ("note", Text), ("looked", Text), ("odd", Text), ("tests", Text), ("seen", Text), ("decided", List), ("holds", List), ("needs", Text), ("told", Text), ("instead", Text), ("short", Text), ("none", Text),
        ("leaves-out", List), ("compared", Text), ("question", List), ("link", Text), ("until", Text), ("body", Text), ("summary", Text), ("to", Text), ("role", Text), ("like", Text), ("under", Text),
        ("programs", Text), ("as", Text), ("instructions", Text), ("branch", Text), ("goal", Text), ("project", Text), ("about", Text), ("repo", Text), ("shared", Text), ("for", Text), ("why", Text), ("upstream", Text), ("check", Text),
        ("title", Text), ("preview", Text), ("changes", Text), ("not-secret", Text), ("undo", Switch), ("step", List), ("tick", List), ("attach", List), ("path", List), ("after", List), ("fixed", Text), ("ask", Text), ("outside", Switch), ("publish", List),
    ]
};
const MORE_OPTIONS: [(&str, Kind); 5] = [("autostart", Kind::Switch), ("restart", Kind::Switch), ("now", Kind::Switch), ("help", Kind::Switch), ("open", Kind::Switch)];

/// A command line, read as `parseArgs` of Node reads it, with the same words for a mistake.
#[derive(Debug, Default, PartialEq)]
pub struct Line {
    pub values: HashMap<String, Vec<String>>,
    pub positionals: Vec<String>,
}
pub fn parse(args: &[String]) -> Result<Line, String> {
    let mut line = Line::default();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            line.positionals.extend(args.cloned());
            break;
        }
        if arg == "-" || !arg.starts_with('-') {
            line.positionals.push(arg.clone());
            continue;
        }
        let (name, given) = match arg.strip_prefix("--").map(|name| name.split_once('=')) {
            Some(Some((name, value))) => (format!("--{name}"), Some(value.to_string())),
            Some(None) => (arg.clone(), None),
            None => (arg.chars().take(2).collect(), None),
        };
        let known = name.strip_prefix("--").and_then(|name| OPTIONS.iter().chain(&MORE_OPTIONS).find(|(known, _)| *known == name));
        let Some((option, kind)) = known else {
            return Err(format!("Unknown option '{name}'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- {}", json!(name)));
        };
        let value = match (kind, given) {
            (Kind::Switch, None) => String::new(),
            (Kind::Switch, Some(_)) => return Err(format!("Option '{name}' does not take an argument")),
            (_, Some(value)) => value,
            (_, None) => {
                let Some(value) = args.next() else { return Err(format!("Option '{name} <value>' argument missing")) };
                if value.len() > 1 && value.starts_with('-') {
                    return Err(format!("Option '{name}' argument is ambiguous.\nDid you forget to specify the option argument for '{name}'?\nTo specify an option argument starting with a dash use '{name}=-XYZ'."));
                }
                value.clone()
            }
        };
        let all = line.values.entry(option.to_string()).or_default();
        if *kind != Kind::List {
            all.clear();
        }
        all.push(value);
    }
    Ok(line)
}

fn fail<T>(words: impl Into<String>) -> Res<T> {
    Err(Error::Other(words.into()))
}
fn server() -> Res<(u16, String)> {
    let known: Option<Value> = fs::read_to_string(server_file()).ok().and_then(|words| serde_json::from_str(&words).ok());
    match known {
        Some(known) => Ok((known["port"].as_u64().unwrap_or(0) as u16, known.words("leaderKey"))),
        None => fail("The board has not been started yet. Run: agent-comms start"),
    }
}
/// The board is away, and this command runs beside a holder that knows it: see away.rs.
static AWAY: AtomicBool = AtomicBool::new(false);
/// The work of this command is done, and only the board has to hear of it.
static BEGUN: AtomicBool = AtomicBool::new(false);
/// Names each change that this command makes, so that the board does it once, also when it is sent again.
static CHANGES: AtomicUsize = AtomicUsize::new(0);
static NAME: LazyLock<String> = LazyLock::new(|| std::env::var(ONCE).ok().filter(|name| !name.is_empty()).or_else(|| uuid().ok()).unwrap_or_default());
/// What only looks can run twice.
const LOOKS: [&str; 14] = ["me", "pull", "read", "search", "tasks", "finished", "task_log", "task_mentions", "roles", "projects", "project_text", "files", "file_read", "check"];
/// How often a command tries again when the board counts as here and does not answer. It pauses a second each time.
const TRIES: usize = 8;

fn call(path: &str, input: &Value, header: Option<(&'static str, String)>) -> Res<Value> {
    let mut headers = vec![("content-type", "application/json".to_string())];
    headers.extend(header);
    if let Some(action) = path.strip_prefix("agent/").filter(|action| !LOOKS.contains(action)) {
        headers.push(("x-once", format!("{}:{}:{action}", *NAME, CHANGES.fetch_add(1, Ordering::Relaxed))));
    }
    server()?;
    // A board that starts again can have another port.
    let ask = || {
        let (port, _) = server().map_err(|error| error.to_string())?;
        crate::http::post(&format!("http://127.0.0.1:{port}/{path}"), &headers, input.to_string().as_bytes(), Duration::from_secs(if path == "leader/update" { 15 * 60 } else { 60 }))
    };
    let place = Place::mine();
    let mut tries = 0;
    let answer = loop {
        let error = match ask() {
            Ok(answer) => break answer,
            Err(error) => error,
        };
        match place.as_ref().map(Place::board) {
            None if tries == 0 && input.has("key") => tries += 1,
            None => return fail(format!("The board does not answer ({error}). Keep your work, and try again later.")),
            // The agent only sees a slower command.
            Some(Standing::Restarting) => thread::sleep(Duration::from_secs(1)),
            Some(Standing::Here) if tries < TRIES => {
                tries += 1;
                thread::sleep(Duration::from_secs(1));
            }
            Some(_) => {
                AWAY.store(true, Ordering::Relaxed);
                return fail("The board is away.");
            }
        }
    };
    let said: Value = serde_json::from_slice(&answer.body)?;
    if answer.ok() { Ok(said) } else { fail(said.words("error")) }
}
fn as_leader(path: &str, input: &Value) -> Res<Value> {
    call(path, input, Some(("cookie", format!("board={}", server()?.1))))
}

/// One login per VM. Outside a VM, one per folder.
fn login_file() -> PathBuf {
    let owner = std::env::var("AGENT_COMMS_THREAD").unwrap_or_else(|_| format!("folder:{}", std::env::current_dir().unwrap_or_default().to_string_lossy()));
    home().join("logins").join(format!("{}.json", hex(&Sha256::digest(owner))))
}
/// The port of the board, and the login of the agent in this VM.
pub fn agent_login() -> Res<(u16, String)> {
    let known: Value = fs::read_to_string(login_file()).ok().and_then(|words| serde_json::from_str(&words).ok()).unwrap_or_default();
    Ok((server()?.0, known.words("token")))
}
fn act(action: &str, input: Value) -> Res<Value> {
    let known: Value = fs::read_to_string(login_file()).ok().and_then(|words| serde_json::from_str(&words).ok()).unwrap_or_default();
    call(&format!("agent/{action}"), &input, Some(("authorization", format!("Bearer {}", known.words("token")))))
}
fn git(args: &[&str], most: Duration) -> Option<String> {
    let mut command = exec::command("git");
    command.args(args);
    exec::run(command, None, most).ok().map(|out| String::from_utf8_lossy(&out).into_owned())
}
const LONG: Duration = Duration::from_secs(600);
/// What the team makes must not speak of the board: whoever gets it does not know what T-3 is.
fn stands_alone(base: Option<&str>) -> Res<()> {
    // Outside the clone there is nothing to see. The reviewer looks too.
    let Some(from) = git(&["merge-base", "HEAD", &format!("origin/{}", base.unwrap_or("HEAD"))], LONG) else { return Ok(()) };
    let from = trim(&from);
    // A project that already speaks of the board is about the board.
    if git(&["grep", "-qi", "agent-comms", from], LONG).is_some() {
        return Ok(());
    }
    let Some(added) = git(&["diff", "--unified=0", from, "HEAD"], LONG) else { return Ok(()) };
    let found = repo::board_words(&added);
    if found.is_empty() {
        return Ok(());
    }
    fail(format!("What you made must stand on its own, but it names this board or its tasks:\n{}\nSay what the code does and why, without them. Commit, push, and hand in again. If these words belong there, add --anyway.", found[..found.len().min(8)].join("\n")))
}
/// A part that no page loads is finished for nobody.
fn is_loaded(base: Option<&str>) -> Res<()> {
    let run = |args: &[&str]| git(args, LONG).map(|out| trim(&out).to_string());
    let look = || {
        let added = run(&["diff", "--name-only", "--diff-filter=A", &run(&["merge-base", "HEAD", &format!("origin/{}", base.unwrap_or("HEAD"))])?, "HEAD"])?;
        let home = run(&["rev-parse", "--show-toplevel"])?;
        let mut files = Vec::new();
        for path in run(&["ls-files", "--full-name", &home])?.split('\n').filter(|path| re!(r"\.(html|[mc]?[jt]sx?|css|vue|svelte|json)$").is_match(path)) {
            let file = PathBuf::from(&home).join(path);
            if fs::metadata(&file).is_ok_and(|about| about.len() < 2_000_000) {
                files.push(Source { path: path.into(), text: String::from_utf8_lossy(&fs::read(file).ok()?).into_owned() });
            }
        }
        Some(repo::unloaded(&added.split('\n').collect::<Vec<_>>(), &files))
    };
    // None when it is not in the clone. The reviewer looks too.
    let missing: Vec<String> = look().unwrap_or_default();
    if missing.is_empty() {
        return Ok(());
    }
    fail(format!("Nothing loads {}, so nobody would see it in the real page. Loading it belongs to your task, also when the page is a file that others change or the task names only other files. Add it, try the real page, commit, push, and hand in again. If you know that something else loads it, add --anyway.", missing[..missing.len().min(8)].join(", ")))
}
/// A key that was pushed once must be replaced, so this looks before it leaves the VM.
fn holds_no_keys(base: Option<&str>) -> Res<()> {
    // Such as a new repository without a main branch. The board looks again when it is handed in.
    let Some(added) = git(&["log", "-p", "--no-color", "--no-ext-diff", "--format=commit %H%n%B", &format!("origin/{}..HEAD", base.unwrap_or("HEAD"))], LONG) else { return Ok(()) };
    let found = find_leaks(&added, &[]);
    if found.is_empty() {
        return Ok(());
    }
    fail(format!("Not pushed. Your commits hold {}. Take it out of every commit that holds it, not only the last one, and push again. If you looked and it is no secret, add --not-secret \"what it is\".", leak_list(&found)))
}
/// Where the code of a task is.
fn code(target: &Value) -> Code {
    let branch = |from: &Value| from["branch"].as_str().map(String::from);
    let upstream = target.at("upstream");
    Code { repo: target.words("repo"), branch: branch(target), upstream: if upstream.is_null() { None } else { Some(Target { repo: upstream.words("repo"), branch: branch(upstream) }) } }
}
fn hostname() -> String {
    ["COMPUTERNAME", "HOSTNAME"].iter().find_map(|name| std::env::var(name).ok()).or_else(|| fs::read_to_string("/etc/hostname").ok()).map(|name| trim(&name).to_string()).unwrap_or_else(|| "localhost".into())
}
pub fn uuid() -> Res<String> {
    let mut bytes = random::<16>()?;
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let all = hex(&bytes);
    Ok([&all[..8], &all[8..12], &all[12..16], &all[16..20], &all[20..]].join("-"))
}
/// An object without the fields that were not given, as `JSON.stringify` writes it.
fn object<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    fields.into_iter().filter_map(|(key, value)| Some((key.to_string(), value?))).collect::<Map<_, _>>().into()
}
/// An answer, with what else the board said.
fn with_notice(mut answer: Value, said: &Value) -> Value {
    if said.has("notice") {
        answer["notice"] = said["notice"].clone();
    }
    answer
}

struct Cli {
    line: Line,
    stdin: OnceCell<String>,
}
impl Cli {
    fn flag(&self, name: &str) -> Option<&str> {
        self.line.values.get(name).and_then(|all| all.last()).map(String::as_str)
    }
    fn text(&self, name: &str) -> Option<Value> {
        self.flag(name).map(Value::from)
    }
    fn on(&self, name: &str) -> Option<Value> {
        self.flag(name).map(|_| true.into())
    }
    fn is(&self, name: &str) -> bool {
        self.flag(name).is_some()
    }
    fn list(&self, name: &str) -> Option<Value> {
        self.line.values.get(name).map(|all| json!(all))
    }
    fn place(&self, at: usize) -> Option<&str> {
        self.line.positionals.get(at).map(String::as_str)
    }
    /// All words from this place on.
    fn rest(&self, from: usize) -> Value {
        json!(self.line.positionals.get(from..).unwrap_or_default())
    }
    /// A text, or what comes from stdin when it is `-`.
    fn read<'a>(&'a self, words: Option<&'a str>) -> Option<&'a str> {
        if words != Some("-") {
            return words;
        }
        Some(self.stdin.get_or_init(|| {
            let mut all = Vec::new();
            let _ = std::io::stdin().read_to_end(&mut all);
            String::from_utf8_lossy(&all).into_owned()
        }))
    }
    fn words(&self, name: &str) -> Option<Value> {
        self.read(self.flag(name)).map(Value::from)
    }
    fn task(&self, first: &Option<Value>) -> Res<(Value, Value)> {
        let mut said = act("read", object([("id", first.clone())]))?;
        let task = said["result"].as_object_mut().and_then(|result| result.remove("task")).unwrap_or_default();
        count_review(&task, &looks())?;
        Ok((task, said))
    }

    /// Lets everyone save, then ends the board. With `within`, it waits no longer than that: what an agent did not save by then is still in its VM.
    fn stop(&self, within: Option<Duration>) -> Res<Value> {
        let said = as_leader("leader/shut_down", &object([("now", self.on("now"))]))?;
        let working = names(&said["working"]);
        if !working.is_empty() && !self.is("now") {
            println!("Waiting until {working} can stop. At once: stop --now");
        }
        let since = Instant::now();
        loop {
            thread::sleep(Duration::from_secs(1));
            let Ok(state) = as_leader("leader/state", &json!({})) else { return Ok("The board has stopped.".into()) };
            if within.is_some_and(|within| since.elapsed() > within) {
                let _ = as_leader("leader/shut_down", &json!({ "now": true }));
            } else if !self.is("now") && !state.truthy("paused") && !working.is_empty() {
                return Ok("Somebody pressed Continue, so the board stays on.".into());
            }
        }
    }

    fn run(&self) -> Res<Value> {
        let command = self.place(0).unwrap_or("help");
        let (first, second) = (self.place(1), self.place(2));
        let id = || first.map(Value::from);
        let also = || second.map(Value::from);
        let first_words = first.unwrap_or("undefined");
        let words = |value: Option<&str>| self.read(value).map(Value::from);
        let change = |action: &str| {
            act(
                "task_update",
                object([
                    ("id", id()), ("action", Some(action.into())), ("note", self.words("note")), ("commit", self.text("commit")), ("branch", self.text("branch")), ("link", self.text("link")), ("to", self.text("to")), ("as", self.text("as")),
                    ("preview", self.text("preview")), ("changes", self.words("changes")), ("compared", self.words("compared")), ("not_secret", self.words("not-secret")),
                ]),
            )
        };
        match command {
            "help" => Ok(help().into()),
            "open" => {
                let (port, key) = server()?;
                Ok(format!("http://127.0.0.1:{port}/#{key}").into())
            }
            "pause" | "continue" => {
                let said = as_leader(&format!("leader/{command}"), &json!({}))?;
                if command == "continue" {
                    return Ok("Work goes on.".into());
                }
                let working = names(&said["working"]);
                Ok(if working.is_empty() { "Paused.".into() } else { format!("Paused. These still finish what they are on: {working}.").into() })
            }
            "stop" if self.is("restart") => {
                as_leader("leader/shut_down", &json!({ "restart": true }))?;
                Ok("The board starts again. The agents go on meanwhile.".into())
            }
            "stop" => self.stop(None),
            "version" => {
                let version = release::version();
                let mut said = vec![format!("agent-comms {version}")];
                if let Ok(state) = as_leader("leader/state", &json!({})) {
                    let runs = state["release"].words("version");
                    if !runs.is_empty() && runs != version {
                        said.push(format!("Version {runs} still runs. To use this one: agent-comms stop --restart"));
                    }
                    if let Some(newest) = state["release"]["newer"][0]["version"].as_str() {
                        said.push(format!("Version {newest} is out. To take it: agent-comms update"));
                    }
                }
                Ok(said.join("\n").into())
            }
            "update" => update(),
            "service" => crate::service::service(first, &|within| self.stop(Some(within))),
            "start-team" => Ok(as_leader("leader/seat", &json!({ "name": first.unwrap_or("coordinator"), "role": "coordinator" }))?["brief"].take()),
            "join" => {
                let thread = std::env::var("AGENT_COMMS_THREAD").ok().map(Value::from);
                let cwd = std::env::current_dir()?.to_string_lossy().into_owned();
                let system = if cfg!(windows) { "Windows" } else { std::env::consts::OS };
                let mut briefing = call("agent/join", &object([("code", id()), ("thread", thread), ("cwd", Some(cwd.into())), ("machine", Some(format!("{} ({system})", hostname()).into()))]), None)?;
                let token = briefing.as_object_mut().and_then(|briefing| briefing.shift_remove("token"));
                write_private(&login_file(), &json!({ "token": token }).to_string())?;
                Ok(briefing)
            }
            "me" | "inbox" => act(command, json!({})),
            "tasks" if self.is("finished") => {
                let words: Vec<&str> = [first, second].into_iter().flatten().filter(|words| !words.is_empty()).collect();
                act("finished", json!({ "text": words.join(" ") }))
            }
            "tasks" => act("tasks", object([("all", self.on("all"))])),
            "read" => {
                let said = act("read", object([("id", id())]))?;
                count_review(&said["result"]["task"], &looks())?;
                Ok(said)
            }
            "search" => act("search", object([("text", id())])),
            "post" => act("post", object([("to", id()), ("text", words(second)), ("urgent", self.on("urgent")), ("key", Some(uuid()?.into()))])),
            "save" => {
                if let Some(task) = first.filter(|task| !task.is_empty()) {
                    count_looks(task, false, &looks())?;
                }
                act("save", object([("id", id()), ("done", self.words("done")), ("next", self.words("next")), ("blocker", self.words("blocker")), ("branch", self.text("branch")), ("commit", self.text("commit")), ("tick", self.list("tick"))]))
            }
            "reply" => act("reply", object([("link", words(first)), ("text", words(second))])),
            "report" => act("report", object([("as", id()), ("note", words(second)), ("looked", self.words("looked"))])),
            "setup" => act("setup", object([("id", id()), ("done", self.words("done")), ("failed", self.words("failed"))])),
            "note" => act("note", object([("text", words(first))])),
            "trouble" => act("trouble", object([("text", words(first)), ("same", self.text("same")), ("anyway", self.on("anyway"))])),
            "submit" => self.submit(&id(), first_words),
            "ask" => act("ask", object([("id", id()), ("questions", self.list("question")), ("none", self.words("none")), ("leaves", self.list("leaves-out"))])),
            "claim" => {
                let claimed = change(command)?;
                count_looks(first_words, true, &looks())?;
                keep_limits(&claimed["result"], &looks())?;
                Ok(claimed)
            }
            // It is over, or a review is, so the next look is not counted for it.
            "done" | "release" | "reject" | "close" | "cancel" => {
                let answer = change(command)?;
                end_looks(&looks())?;
                Ok(answer)
            }
            "take" | "block" | "unblock" | "assign" | "reclaim" | "reopen" => change(command),
            "merge" => {
                let (task, _) = self.task(&id())?;
                if task["status"] != "approved" {
                    return fail(format!("{first_words} is {}. It is merged after a reviewer approved it.", task["status"].as_str().unwrap_or("no task")));
                }
                if task.truthy("to_publish") {
                    return fail("The leader decides when this goes online, and has not said yes. The board tells you.");
                }
                let link = match task["link"].as_str() {
                    Some(link) => Some(link.to_string()),
                    None => repo::open_pull(&code(&task["target"]), &task.words("branch"), &task.words("title"), &task.words("summary"))?,
                };
                let Some(link) = link else { return fail(format!("Nothing to merge was found for {first_words}. Give its pull request to the reviewer.")) };
                repo::merge_pull(&link, first_words)?;
                end_looks(&looks())?;
                BEGUN.store(true, Ordering::Relaxed);
                act("task_update", object([("id", id()), ("action", Some("done".into())), ("link", Some(link.into())), ("note", self.words("note"))]))
            }
            "approve" | "pr" => {
                let dead = self.flag("preview").map(|preview| repo::dead_links(preview, &crate::http::load)).unwrap_or_default();
                if !dead.is_empty() && !self.is("anyway") {
                    return fail(format!("The leader cannot open this preview yet:\n{}\nIt can need a few minutes. Open it yourself, then run this again. If it opens only for the leader, add --anyway.", dead.join("\n")));
                }
                // The reviewer may have repaired something there, and that is what gets approved.
                let (task, _) = self.task(&id())?;
                let stands = match (self.text("commit"), task["branch"].as_str().filter(|branch| !branch.is_empty()), task["target"]["repo"].as_str()) {
                    (Some(commit), ..) => Some(commit),
                    (None, Some(branch), Some(repo)) => repo::pushed(repo, branch, None).ok().map(Value::from),
                    _ => None,
                };
                let answer = act(
                    "task_update",
                    object([
                        ("id", id()), ("action", Some(command.into())), ("note", self.words("note")), ("fixed", self.words("fixed")), ("commit", stands), ("link", self.text("link")),
                        ("preview", self.text("preview")), ("changes", self.words("changes")), ("compared", self.words("compared")), ("not_secret", self.words("not-secret")),
                    ]),
                )?;
                end_looks(&looks())?;
                if command == "approve" {
                    let (task, _) = self.task(&id())?;
                    if task.truthy("link") {
                        repo::approve_pull(&task.words("link"));
                    }
                }
                Ok(answer)
            }
            "task" => act(
                "task_create",
                object([
                    ("title", id()), ("summary", self.words("summary")), ("body", self.words("body")), ("goal", self.text("goal")), ("project", self.text("project")), ("target", self.text("repo")), ("shared", self.words("shared")),
                    ("upstream", self.text("upstream")), ("work", self.text("for")), ("work_why", self.words("why")), ("checks", self.words("check")), ("steps", self.list("step")), ("attach", self.list("attach")), ("paths", self.list("path")), ("depends_on", self.list("after")),
                    ("assignee", self.text("to")), ("allow_overlap", self.on("allow-overlap")), ("anyway", self.on("anyway")), ("versioning", self.on("versioning")), ("testing", self.on("testing")),
                ]),
            ),
            "edit" => act(
                "task_edit",
                object([
                    ("id", id()), ("title", self.text("title")), ("summary", self.words("summary")), ("body", self.words("body")), ("checks", self.words("check")), ("goal", self.text("goal")), ("project", self.text("project")),
                    ("target", self.text("repo")), ("shared", self.words("shared")), ("upstream", self.text("upstream")), ("work", self.text("for")), ("work_why", self.words("why")), ("paths", self.list("path")), ("depends_on", self.list("after")), ("anyway", self.on("anyway")),
                ]),
            ),
            "clone" => {
                let (task, said) = self.task(&id())?;
                if task["target"].is_null() {
                    return fail("This task has no repository. Ask the coordinator which one to use.");
                }
                let target = code(&task["target"]);
                let seat = act("me", json!({}))?["result"].words("seat");
                let project = task["project"]["files"].as_str().and_then(|files| files.split('/').nth(1)).map(String::from);
                let own = task["project"].words("checkout");
                let mut place = if own.is_empty() { repo::clone(&target, &seat, &user_home(), project.as_deref())? } else { repo::own_checkout(&target, &user_home(), project.as_deref().unwrap_or("project"), &own)? };
                let (repo, branch) = target.upstream.as_ref().map_or((&target.repo, &target.branch), |up| (&up.repo, &up.branch));
                let work = task.words("work_branch");
                place["next"] = if target.upstream.is_some() {
                    "This is a fork. Start your branches from the upstream remote, so they hold its latest work, and push them to origin.".into()
                } else {
                    let from = branch.as_ref().map_or("main branch".to_string(), |branch| format!("{branch}, which other tasks share"));
                    format!("Make your branch from the newest {from}: git switch -c {work} origin/{}. If it is there already: git switch {work}", branch.as_deref().unwrap_or("HEAD")).into()
                };
                place["pull_requests_go_into"] = format!("{repo}, {}", branch.as_deref().unwrap_or("the default branch")).into();
                Ok(with_notice(place, &said))
            }
            "push" => {
                let (task, _) = self.task(&id())?;
                if task["target"].is_null() {
                    return fail("This task has no repository. Ask the coordinator which one to use.");
                }
                let target = code(&task["target"]);
                if !self.flag("not-secret").is_some_and(|words| !words.is_empty()) {
                    holds_no_keys(target.branch.as_deref())?;
                }
                let wanted = self.flag("branch").or_else(|| if target.upstream.is_some() { None } else { task["work_branch"].as_str() });
                repo::push(&target, &std::env::current_dir()?, wanted)
            }
            "question" if self.flag("told").is_some_and(|told| !told.is_empty()) => act("stop_asking", object([("id", id()), ("told", self.words("told"))])),
            "question" => {
                let questions = second.filter(|words| !words.is_empty()).map(|words| json!([words])).or_else(|| self.list("question"));
                act("raise", object([("id", id()), ("questions", questions), ("holds", self.list("holds")), ("needs", self.text("needs")), ("publish", self.list("publish")), ("looked", self.words("looked")), ("instead", self.words("instead"))]))
            }
            "issue" => act("issue", object([("id", id()), ("title", also()), ("summary", self.words("summary")), ("body", self.words("body")), ("paths", self.list("path")), ("ask", self.words("ask")), ("outside", self.on("outside")), ("anyway", self.on("anyway"))])),
            "step" => act("step", object([("id", id()), if self.place(3).is_some() { ("titles", Some(self.rest(2))) } else { ("title", also()) }])),
            "need" => act("need", object([("id", id()), ("title", also()), ("met", self.words("note")), ("link", self.text("link")), ("until", self.text("until"))])),
            "met" => act("met", object([("id", id()), ("note", self.words("note")), ("done", Some((!self.is("undo")).into()))])),
            "tick" => act("tick", object([if second.is_some() { ("ids", Some(self.rest(1))) } else { ("id", id()) }, ("done", Some((!self.is("undo")).into()))])),
            "project" => act("project_save", object([("id", id()), ("about", self.words("about")), ("target", self.text("repo")), ("upstream", self.text("upstream"))])),
            "milestone" => act("milestone", object([("project", id()), ("version", also()), ("holds", self.list("holds")), ("last", self.text("last")), ("why", self.words("why")), ("remove", self.on("undo"))])),
            "test-release" => act("test_release", object([("project", id()), ("version", also()), ("to", self.text("to")), ("instead", self.text("instead"))])),
            "testing" => act("testing", object([("project", id()), ("what", also()), ("why", self.words("why"))])),
            "projects" | "roles" | "files" => act(command, json!({})),
            "attach" => act("attach", object([("id", id()), ("path", also()), ("remove", self.on("undo"))])),
            "pull" => {
                let said = act("pull", object([("what", id()), ("have", Some(holding()?))]))?;
                Ok(with_notice(store(&said["result"]["files"])?, &said))
            }
            "put" => {
                let Some(file) = first.filter(|file| !file.is_empty()) else { return fail("Which file? put FILE [PATH]") };
                let ready = prepare(file, second)?;
                let seat = if ready.path.starts_with("~/") { act("me", json!({}))?["result"].words("seat") } else { String::new() };
                let said = act("file_save", object([("path", Some(ready.path.clone().into())), ("base64", Some(ready.base64.clone().into())), ("base", ready.base(&seat)?.map(Value::from))]))?;
                let saved = &said["result"];
                note_saved(&saved.words("path"), saved["version"].as_i64().unwrap_or(0), file)?;
                Ok(with_notice(saved.clone(), &said))
            }
            "seat" => {
                let programs = self.flag("programs").map(|all| all.split(',').map(trim).filter(|one| !one.is_empty()).collect::<Value>());
                let mut said = act("seat", object([("name", id()), ("role", self.text("role")), ("reports_to", self.text("under")), ("instructions", self.words("instructions")), ("programs", programs)]))?;
                Ok(said["result"]["brief"].take())
            }
            "role" => {
                let said = act("role_make", object([("name", id()), ("like", self.text("like")), ("text", self.words("instructions"))]))?;
                let name = said["result"].words("name");
                Ok(format!("The role {name} is there. Give it to somebody: seat NAME --role \"{name}\"").into())
            }
            "new-vm" => act("new_vm", object([("seat", id()), ("note", self.words("note"))])),
            "check" | "restart" => act(command, object([("seat", id())])),
            "duty" => act("duty", object([("seat", id()), ("duty", also())])),
            "channel" => act("channel", object([("name", id()), ("topic", also())])),
            _ => fail(format!("Unknown command: {command}. Run: help")),
        }
    }
    fn submit(&self, id: &Option<Value>, name: &str) -> Res<Value> {
        let (task, _) = self.task(id)?;
        let note = self.read(self.flag("note"));
        if task["kind"] == "goal" && !self.is("anyway") {
            let dead = repo::dead_links(&format!("{}\n{}", task.words("body"), note.unwrap_or("")), &crate::http::load);
            if !dead.is_empty() {
                return fail(format!("The leader cannot open this yet:\n{}\nA branch or an open pull request is not online. Make it work, open each link yourself, then hand it in. A page can need a few minutes after a merge. If a link is not meant to open, add --anyway.", dead.join("\n")));
            }
        }
        let target = code(&task["target"]);
        let branch = self.flag("branch").or_else(|| task["branch"].as_str()).or_else(|| if target.upstream.is_some() { None } else { task["work_branch"].as_str() });
        // The board cannot look into a private repository, but the agent that hands in can.
        let pushed = match branch.filter(|branch| !branch.is_empty() && !task["target"].is_null() && !self.is("no-code")) {
            Some(branch) => Some((branch, repo::pushed(&target.repo, branch, self.flag("commit"))?)),
            None => None,
        };
        // What is too faint or too small to see is found by whoever looks for it, and that is its author.
        if pushed.is_some() && task["kind"] == "task" && task["limits"]["dev_seen"] != "no" && self.flag("seen").is_none_or(|seen| seen.trim().is_empty()) {
            return fail("What does a person see of this change? Look at it where it happens, from close by and from where a person stands, and open the picture: --seen \"what you saw, and where\". What is too faint, too small or not there is not finished. If nothing of it can be seen or heard: --seen nothing.");
        }
        let mut link = None;
        if let Some((branch, _)) = &pushed {
            if !self.is("anyway") {
                stands_alone(target.branch.as_deref())?;
                is_loaded(target.branch.as_deref())?;
            }
            link = repo::open_pull(&target, branch, &task.words("title"), note.unwrap_or("")).unwrap_or_else(|error| {
                eprintln!("The pull request could not be opened, and is made when you merge: {}", slice(&error.to_string(), 0, 300));
                None
            });
        }
        if let Some(link) = &link {
            repo::fits_main(link, name, Duration::from_secs(3))?;
        }
        let handed = act(
            "task_update",
            object([
                ("id", id.clone()), ("action", Some("submit".into())), ("short", self.words("short")), ("note", note.map(Value::from)), ("commit", pushed.as_ref().map(|(_, commit)| commit.clone().into()).or_else(|| self.text("commit"))),
                ("branch", pushed.as_ref().map(|(branch, _)| Value::from(*branch)).or_else(|| self.text("branch"))), ("link", link.map(Value::from)), ("pushed", Some(pushed.is_some().into())), ("no_code", self.on("no-code")),
                ("odd", self.words("odd")), ("tests", self.words("tests")), ("seen", self.words("seen")), ("looks", looked(name, &looks()).map(Value::from)), ("decided", self.list("decided")), ("not_secret", self.words("not-secret")),
            ]),
        )?;
        end_looks(&looks())?;
        Ok(handed)
    }
}
/// Takes the newest version, and waits until it runs.
fn update() -> Res<Value> {
    let state = || as_leader("leader/state", &json!({})).ok();
    if state().is_none() {
        return fail("The board does not run. Start it first, then update.");
    }
    println!("Getting the new version.");
    let step = as_leader("leader/update", &json!({}))?;
    let (from, to) = (step.words("from"), step.words("to"));
    println!("{to} takes the place of {from} now. The agents go on meanwhile.");
    let since = Instant::now();
    while since.elapsed() < Duration::from_secs(600) {
        thread::sleep(Duration::from_secs(1));
        let Some(now) = state() else { continue };
        let release = &now["release"];
        if release["last"]["to"] == *to && release["last"].truthy("failed") {
            return fail(format!("Version {from} is back, with its data, because {to} did not work. {}", release["last"].words("failed")));
        }
        if release["version"] == *to {
            // One that stops at once is taken back.
            thread::sleep(Duration::from_secs(7));
            if state().is_some_and(|now| now["release"]["version"] == *to) {
                return Ok(format!("Version {to} runs.").into());
            }
        }
    }
    fail("The board did not come back. Look in its log.")
}
fn names(all: &Value) -> String {
    all.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")
}
/// Writes a file that only its owner may read.
pub fn write_private(file: &std::path::Path, words: &str) -> Res<()> {
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    Ok(options.open(file)?.write_all(words.as_bytes())?)
}
/// A new key for the leader.
pub fn new_key() -> Res<String> {
    Ok(BASE64_STANDARD_NO_PAD.encode(random::<24>()?).replace('+', "-").replace('/', "_"))
}

/// Runs one command and gives the number that the program ends with.
pub fn main(args: Vec<String>, line: Line) -> i32 {
    let cli = Cli { line, stdin: OnceCell::new() };
    let (place, again) = (Place::mine(), std::env::var_os(ONCE).is_some());
    if let Some(place) = place.as_ref().filter(|_| !again) {
        // What was kept while the board was away goes first.
        for _ in 0..15 {
            if place.board() != Standing::Here || !place.holds_some() {
                break;
            }
            thread::sleep(Duration::from_secs(1));
        }
    }
    let answer = if cli.is("help") { Ok(help().into()) } else { cli.run() };
    if let (Ok(_), Ok(Some(words))) = (&answer, overtime(crate::away::now(), &looks())) {
        eprintln!("board: {words}");
    }
    match answer {
        Ok(Value::String(words)) => println!("{words}"),
        Ok(answer) => {
            let mut out = Vec::new();
            let mut to = serde_json::Serializer::with_formatter(&mut out, serde_json::ser::PrettyFormatter::with_indent(b" "));
            let _ = answer.serialize(&mut to);
            println!("{}", String::from_utf8_lossy(&out));
        }
        Err(_) if AWAY.load(Ordering::Relaxed) && again => return STILL_AWAY,
        Err(error) => {
            if let Some(place) = place.filter(|_| AWAY.load(Ordering::Relaxed)) {
                let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
                let stdin = args.iter().any(|arg| arg == "-").then(|| cli.read(Some("-")).unwrap_or_default().to_string());
                match place.answer(&Kept { args, cwd, stdin, once: NAME.clone(), begun: BEGUN.load(Ordering::Relaxed) }) {
                    Ok(words) => println!("{words}"),
                    Err(error) => eprintln!("board: {error}"),
                }
                return 0;
            }
            eprintln!("board: {error}");
            return 1;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_option_that_is_told_or_read_is_known() {
        let told = regex::Regex::new(r"(?:^|[\s\[(|])--([a-z][a-z-]+)").unwrap();
        let read = regex::Regex::new(r#"self\.(?:words|text|list|on|is)\("([a-z-]+)"\)"#).unwrap();
        let source = include_str!("cli.rs");
        for (words, find) in [(HELP, told), (source, read)] {
            let names: Vec<&str> = find.captures_iter(words).map(|found| found.get(1).unwrap().as_str()).collect();
            assert!(names.len() > 20);
            for name in names {
                assert!(OPTIONS.iter().chain(&MORE_OPTIONS).any(|(known, _)| *known == name), "--{name} is not known");
            }
        }
    }
}
