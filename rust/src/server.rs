//! The HTTP calls of agents and of the leader's page: src/server.ts.

use crate::board::{Actor, Board, Doing, LEADER, PROGRAMS, Unfinished, key_value};
use crate::brief::brief;
use crate::changes::changes;
use crate::error::{Error, Res};
use crate::host_load::HostLoad;
use crate::js::{Fields, number, slice, string, trim, truthy};
use crate::leaks::LeakCheck;
use crate::door::{Call, GITHUB, Places, Reply, no_json};
use crate::http::Flow;
use crate::mcp::{Followed, McpUpdates, commands, from_repository, get, read, repository};
use crate::picture::{github_picture, gravatar_picture};
use crate::release::{self, Release};
use crate::results::header;
use crate::secret::{seal, unseal};
use crate::timer::{Timer, every, later};
use crate::usage::UsageWatch;
use crate::vm_design::{PYTHONS, design, limits, packs};
use crate::waker::Shared;
use crate::{re, refuse};
use parking_lot::{Mutex, ReentrantMutexGuard};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufWriter, Read, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};
use tiny_http::{Method, Request, Response, Server};

type Listener = Box<dyn Fn() + Send + Sync>;
type OutputListener = Box<dyn Fn(&str) + Send + Sync>;
/// What runs the agents: src/agents.ts. It is called without holding the board, and calls the board without holding anything of its own.
pub trait Agents: Send + Sync {
    /// Its `state`, `since`, `doing`, and the `options` that it offers.
    fn of(&self, seat: &str) -> Value;
    fn unread(&self, seat: &str) -> Value;
    /// A picture that an agent looked at, by its name.
    fn looked(&self, name: &str) -> Res<Value>;
    fn must_reach(&self, seat: &str) -> Res<()>;
    fn must_have_key(&self, seat: &str) -> Res<()>;
    /// With `go`, it begins without waiting for the leader to choose a model.
    fn start(&self, seat: &str, words: &str, go: bool) -> Res<()>;
    /// Whether it waits until the leader chose a model and pressed Start.
    fn chooses(&self, seat: &str) -> bool;
    /// It has its model now, so it goes on where it stopped.
    fn chosen(&self, seat: &str) -> Res<()>;
    /// The leader took it off duty, or put it back on.
    fn stop(&self, seat: &str);
    fn go_on(&self, seat: &str);
    /// It goes to another program, so what the old one runs and holds is over. Says whether it still waited to start there.
    fn leave(&self, seat: &str) -> Res<bool>;
    /// Ends its process.
    fn close(&self, seat: &str);
    fn restart(&self, seat: &str) -> Res<()>;
    /// Its VM answers again, so it goes on with its conversation.
    fn resume(&self, seat: &str);
    fn drop_seat(&self, seat: &str);
    fn rename(&self, from: &str, to: &str, on_board: &dyn Fn() -> Res<()>) -> Res<()>;
    /// Its programs start again with the keys and tools of now.
    fn keys_changed(&self, vm: &str);
    fn send(&self, seat: &str, kind: &str, text: &str) -> Res<()>;
    fn send_now(&self, seat: &str, id: i64) -> Res<Value>;
    fn unsend(&self, seat: &str, id: i64) -> Res<Value>;
    fn interrupt(&self, seat: &str) -> Res<Value>;
    fn configure(&self, seat: &str, id: &str, value: &str) -> Res<Value>;
    fn pause(&self, actor: &Actor) -> Res<()>;
    fn carry_on(&self, actor: &Actor) -> Res<()>;
    /// Who still works.
    fn working(&self) -> Vec<String>;
    fn pause_note(&self, seat: &str) -> Option<String>;
    fn on_output(&self, listener: OutputListener);
}
/// What needs more rights than the board has: making, starting and stopping VMs.
pub trait Machines: Send + Sync {
    fn installed(&self) -> bool;
    fn outdated(&self) -> bool;
    fn act(&self, input: &Value) -> Res<Value>;
    fn jobs(&self) -> Vec<Value>;
    /// How many more VMs fit on this PC.
    fn room(&self) -> i64;
    /// The VM that takes in another agent when no new one can be made, such as `near`, or None when all are full.
    fn shared(&self, _near: &str) -> Option<String> {
        None
    }
    /// What a failed job was asked to do.
    fn again(&self, id: f64) -> Res<Value>;
    /// Makes the changes that waited for an agent to end its turn.
    fn due(&self);
    fn on_change(&self, listener: Listener);
}
/// Gives members new VMs: src/vm-keeper.ts.
pub trait Keeper: Send + Sync {
    fn replace(&self, actor: &Actor, input: &Value) -> Res<Value>;
    fn retry(&self, name: &str) -> Res<Value>;
}
/// The program that draws the work of the agents: src/viewer.ts.
pub trait Viewer: Send + Sync {
    fn state(&self) -> Value;
    fn on_change(&self, listener: Listener);
}
/// The terminal of a sign-in. Its output ends when the program in it does.
pub struct Terminal {
    pub id: String,
    pub output: Receiver<Vec<u8>>,
}
/// Installs the program of an agent in its VM, and knows whether somebody is signed in there: src/sign-in.ts. It is called without holding the board.
pub trait SignIns: Send + Sync {
    /// checking, installing, failed, out or ready.
    fn of(&self, vm: &str, program: &str) -> String;
    /// Why it failed.
    fn note(&self, vm: &str) -> String;
    /// Looks at once, when it is time to.
    fn look(&self, vm: &str, program: &str) -> Res<()>;
    fn again(&self, vm: &str);
    fn sign_out(&self, vm: &str, program: &str) -> Res<()>;
    /// Runs the program's own sign-in in a terminal. `way` is one of those that the program has.
    fn open(&self, vm: &str, program: &str, way: &str) -> Res<Terminal>;
    /// `type` in the TypeScript.
    fn type_keys(&self, id: &str, keys: &str) -> Res<()>;
    fn close(&self, id: &str);
    fn on_change(&self, listener: Listener);
}
/// What the page has to know of each agent program: src/programs.ts.
pub trait Programs: Send + Sync {
    /// The ways to sign in to it, each with its id, name, about and code, and without its command.
    fn ways(&self, program: &str) -> Vec<Value>;
}
/// Ends the board, once everyone has stopped or at once.
pub trait Leave: Send + Sync {
    fn now(&self);
    fn when_quiet(&self);
    /// Ends the board, and whoever started it starts it again at once. The agents go on meanwhile.
    fn restart(&self);
    /// Gets a newer version, and gives what restarts the board as that one. None when this board cannot do it.
    fn update(&self, _: &Release) -> Option<Res<Box<dyn FnOnce() + Send>>> {
        None
    }
    fn updates(&self) -> bool {
        false
    }
    fn stay(&self);
    fn leaving(&self) -> bool;
}
/// Looks for keys and passwords in a branch of a repository. In between stands what it is compared with.
pub type LooksForLeaks = dyn Fn(&str, Option<&str>, &str) -> Res<LeakCheck> + Send + Sync;
/// Shows what the agents built: a task, its repository, a branch, and its folder in a repository that holds several things. Gives the address.
/// A file of an opened result, by its task and its address there.
pub type ReadsResults = dyn Fn(&str, &str) -> crate::results::Shows + Send + Sync;
pub type OpensResults = dyn Fn(&str, &str, Option<&str>, &str) -> Res<String> + Send + Sync;
#[derive(Default)]
pub struct ServerOptions {
    /// Measures what this PC does for as long as the board runs.
    pub measure: bool,
    pub port: u16,
    pub leader_key: String,
    pub cli: String,
    pub machines: Option<Arc<dyn Machines>>,
    pub agents: Option<Arc<dyn Agents>>,
    pub keeper: Option<Arc<dyn Keeper>>,
    pub usage: Option<Arc<UsageWatch>>,
    pub sign_ins: Option<Arc<dyn SignIns>>,
    pub programs: Option<Arc<dyn Programs>>,
    /// Newer versions of the MCP servers.
    pub updates: Option<Arc<McpUpdates>>,
    pub viewer: Option<Arc<dyn Viewer>>,
    pub leaks: Option<Box<LooksForLeaks>>,
    pub results: Option<Box<OpensResults>>,
    pub result_files: Option<Box<ReadsResults>>,
    pub leave: Option<Arc<dyn Leave>>,
    /// Pushes what an agent began and that only its VM has.
    pub push_work: Option<Box<dyn Fn(&Unfinished) -> Res<()> + Send + Sync>>,
    /// Another GitHub, for a test.
    pub github: Option<Places>,
}

macro_rules! pages {
    ($($path:literal => $file:literal, $kind:literal;)*) => { [$(($path, include_bytes!(concat!("../../web/", $file)) as &[u8], $kind)),*] };
}
/// The page is a part of this program.
const PAGES: [(&str, &[u8], &str); 18] = pages! {
    "/" => "index.html", "text/html";
    "/app.js" => "app.js", "text/javascript";
    "/commands.js" => "commands.js", "text/javascript";
    "/dom.js" => "dom.js", "text/javascript";
    "/editor.js" => "editor.js", "text/javascript";
    "/faces.js" => "faces.js", "text/javascript";
    "/layout.js" => "layout.js", "text/javascript";
    "/load.js" => "load.js", "text/javascript";
    "/markdown.js" => "markdown.js", "text/javascript";
    "/icon.svg" => "icon.svg", "image/svg+xml";
    "/qr.js" => "qr.js", "text/javascript";
    "/screen.js" => "screen.js", "text/javascript";
    "/device.js" => "device.js", "text/javascript";
    "/codex.svg" => "codex.svg", "image/svg+xml";
    "/terminal.js" => "terminal.js", "text/javascript";
    "/claude.svg" => "claude.svg", "image/svg+xml";
    "/mistral.svg" => "mistral.svg", "image/svg+xml";
    "/style.css" => "style.css", "text/css";
};
/// Changes when the page does, so that an open page can say that it is an old one.
fn page_version() -> i64 {
    let made = std::env::current_exe().and_then(std::fs::metadata).and_then(|file| file.modified());
    made.ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok()).map_or(0, |at| at.as_millis() as i64)
}
const MAX_BODY: usize = 200_000;
/// A 5 MB file grows by a third on the way here.
const MAX_FILE_BODY: usize = 7_000_000;

fn same(a: &str, b: &str) -> bool {
    let (a, b) = (Sha256::digest(a), Sha256::digest(b));
    a.iter().zip(b.iter()).fold(0, |wrong, (a, b)| wrong | (a ^ b)) == 0
}
fn json<T: Serialize>(value: T) -> Res<Option<Value>> {
    Ok(Some(serde_json::to_value(value)?))
}
/// `Number(String(input.id).replace(/^T-/i, "")) || 0`
fn task_number(input: &Value) -> Res<i64> {
    let id = input.string("id");
    let n = number(&re!("(?i)^T-").replace(&id, "").into());
    if n.is_finite() && n.fract() != 0.0 {
        refuse!("There is no task T-{n}.");
    }
    Ok(n as i64)
}
/// The name of a member in an input, without the @.
fn seat_in(input: &Value, key: &str) -> String {
    let name = input.words(key);
    name.strip_prefix('@').unwrap_or(&name).into()
}

/// Who uses the page: the leader on the PC of the board, or one of the leader's other devices.
#[derive(Clone, Debug, PartialEq)]
enum Who {
    Here,
    Device(i64, String),
}
/// What a device cannot do. Nobody who finds a phone should let others in, turn off a board that nobody can start from there, or sign an agent out. The others open something on the PC itself.
/// A sign-in opens where nobody is signed in yet: see open_terminal.
const ONLY_HERE: [&str; 6] = ["remote_set", "device_code", "device_delete", "shut_down", "access_look", "access_end"];
/// The pages that listen. Each has a thread of its own, so a slow one keeps nobody waiting.
#[derive(Default)]
struct Streams(Mutex<Vec<(Who, Sender<Arc<str>>)>>);
impl Streams {
    fn send(&self, words: &str) {
        let words: Arc<str> = words.into();
        self.0.lock().retain(|(_, stream)| stream.send(words.clone()).is_ok());
    }
    fn changed(&self) {
        self.send(CHANGED);
    }
    /// Ends the pages of a device, or of all of them.
    fn end(&self, device: Option<i64>) {
        self.0.lock().retain(|(who, _)| !matches!(who, Who::Device(id, _) if device.is_none_or(|device| device == *id)));
    }
}
const CHANGED: &str = "data: changed\n\n";
fn stream(request: Request, words: Receiver<Arc<str>>) {
    let mut to = BufWriter::new(request.into_writer());
    let mut raw = |words: &str| to.write_all(words.as_bytes()).and_then(|()| to.flush()).is_ok();
    if !raw("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-store\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n") {
        return;
    }
    // In pieces with a last one, because the connection itself can stay open after the end.
    let mut write = |words: &str| raw(&format!("{:x}\r\n{words}\r\n", words.len()));
    if !write(CHANGED) {
        return;
    }
    loop {
        let more = match words.recv_timeout(Duration::from_secs(25)) {
            Ok(words) => write(&words),
            Err(RecvTimeoutError::Timeout) => write(": still here\n\n"),
            Err(RecvTimeoutError::Disconnected) => {
                raw("0\r\n\r\n");
                return;
            }
        };
        if !more {
            return;
        }
    }
}

/// The page gets every task each time something changes. The long texts of a finished one come when somebody opens it.
fn light(mut task: Value) -> Value {
    if task["kind"] == "task" && ["done", "cancelled"].iter().any(|over| task["status"] == *over) {
        for key in ["body", "checks"] {
            task[key] = "".into();
        }
        task["last_checkpoint"] = Value::Null;
        task["evidence"] = if task.truthy("evidence") { "...".into() } else { Value::Null };
        task["light"] = true.into();
    }
    task
}
/// What the terminal of a sign-in shows, straight from the VM to the leader's page. Nothing of it is looked at, logged or kept here. When the page goes away, the terminal ends.
fn terminal(request: Request, Terminal { id, output }: Terminal, sign_ins: &dyn SignIns) {
    let mut to = request.into_writer();
    let mut write = |words: &[&[u8]]| to.write_all(&words.concat()).and_then(|()| to.flush()).is_ok();
    let head = format!("HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncache-control: no-store\r\nx-content-type-options: nosniff\r\nx-terminal: {id}\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n");
    let mut there = write(&[head.as_bytes()]);
    while there {
        there = match output.recv_timeout(Duration::from_secs(3)) {
            Ok(words) if words.is_empty() => true,
            Ok(words) => write(&[format!("{:x}\r\n", words.len()).as_bytes(), &words, b"\r\n"]),
            // Only a write shows that the page is gone. Zeros in front of the length of the next piece change nothing.
            Err(RecvTimeoutError::Timeout) => write(&[b"0"]),
            Err(RecvTimeoutError::Disconnected) => {
                write(&[b"0\r\n\r\n"]);
                false
            }
        };
    }
    sign_ins.close(&id);
}

struct Hub {
    load: Arc<HostLoad>,
    board: Arc<Shared>,
    options: ServerOptions,
    streams: Arc<Streams>,
    page: i64,
    port: OnceLock<u16>,
    doors: Mutex<HashMap<String, (Arc<Server>, u16)>>,
    /// What devices opened: a secret folder name, whose it is, and the task.
    plays: Mutex<HashMap<String, (Who, String)>>,
    /// The changes of agents that are being made now, by the names that the `board` command gave them.
    doing: Mutex<HashSet<String>>,
    /// Held while a newer version is on its way here.
    updating: Mutex<()>,
    /// Held while agents change to the programs of a saved setup.
    changing: Mutex<()>,
    moving: Mutex<()>,
}
/// A change that is being made. Its name is free again afterwards, also when it broke off.
struct Change<'a>(&'a Mutex<HashSet<String>>, &'a str);
impl Drop for Change<'_> {
    fn drop(&mut self) {
        self.0.lock().remove(self.1);
    }
}
/// An answer: its status, what it says, and more headers.
type Said = (u16, Value, Vec<(&'static str, String)>);
fn no(status: u16, words: &str) -> Said {
    (status, json!({ "error": words }), vec![])
}

impl Hub {
    fn board(&self) -> ReentrantMutexGuard<'_, Board> {
        self.board.lock()
    }
    /// Actions open to agents and to the leader. The board checks the role on each. None for an action that is not there.
    fn shared(self: &Arc<Self>, action: &str, actor: &Actor, input: &Value) -> Res<Option<Value>> {
        let ServerOptions { cli, agents, keeper, machines, leaks, .. } = &self.options;
        match action {
            "post" => {
                let board = self.board();
                let sent = board.post(actor, input)?;
                if actor.role == "leader" {
                    for name in sent["told"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|name| *name != actor.name) {
                        board.wrote_while_asked(name)?;
                    }
                }
                json(sent)
            }
            "read" => json(self.board().read(actor, input)?),
            "search" => json(self.board().search(actor, input)?),
            "tasks" => json(self.board().tasks(input.truthy("all"))?),
            "finished" => json(self.board().finished(input)?),
            "task_create" => json(self.board().create_task(actor, input)?),
            "issue" => json(self.board().raise_issue(actor, input)?),
            "task_update" => {
                if let Some(leaks) = leaks
                    && ["submit", "pr", "approve", "publish"].contains(&input.string("action").as_str())
                    && !input.truthy("no_code")
                {
                    let task = self.board().show_task(task_number(input)?, false)?;
                    let branch = input.at("branch").as_str().filter(|branch| !branch.is_empty()).or_else(|| task["branch"].as_str().filter(|branch| !branch.is_empty()));
                    if let (true, Some(repo), Some(branch)) = (task["kind"] == "task", task["target"]["repo"].as_str(), branch) {
                        let found = leaks(repo, task["target"]["branch"].as_str(), branch)?;
                        self.board().note_leaks(actor, input, &found)?;
                    }
                }
                json(self.board().update(actor, input)?)
            }
            "ask" => json(self.board().ask(actor, input)?),
            "task_edit" => json(self.board().edit_task(actor, input)?),
            "task_log" => json(self.board().task_log(input)?),
            "task_mentions" => json(self.board().mentions(input)?),
            "raise" => json(self.board().open_question(actor, input)?),
            "stop_asking" => json(self.board().stop_asking(actor, input)?),
            "step" => json(self.board().add_step(actor, input)?),
            "tick" => json(self.board().tick(actor, input)?),
            "need" => json(self.board().add_need(actor, input)?),
            "report" => json(self.board().report(actor, input)?),
            "reply" => json(self.board().want_reply(actor, input)?),
            "met" => json(self.board().meet_need(actor, input)?),
            "roles" => json(self.board().roles()?),
            "role_make" => json(self.board().make_role(actor, input)?),
            "projects" => json(self.board().projects()?),
            "project_save" => json(self.board().save_project(actor, input)?),
            "milestone" => json(self.board().save_milestone(actor, input)?),
            "test_release" => json(self.board().test_release(actor, input)?),
            "testing" => json(self.board().no_tests(actor, input)?),
            "project_text" => json(self.board().project_text(input)?),
            "files" => json(self.board().files()?),
            "file_read" => json(self.board().read_file(input)?),
            "file_save" => json(self.board().save_file(actor, input)?),
            "file_move" => json(self.board().move_file(actor, input)?),
            "file_delete" => json(self.board().delete_file(actor, input)?),
            "attach" => json(self.board().attach(actor, input)?),
            "channel" => json(self.board().add_channel(actor, input)?),
            "duty" => json(self.board().set_duty(actor, input)?),
            "new_vm" => match keeper {
                Some(keeper) => json(keeper.replace(actor, input)?),
                None => refuse!("This board cannot manage VMs."),
            },
            "check" => {
                let seat = seat_in(input, "seat");
                let now = match agents {
                    Some(agents) if self.board().seat(&seat)?.vm.is_some() => {
                        let of = agents.of(&seat);
                        Some(Doing { state: of.words("state"), since: of["since"].as_i64().unwrap_or(0), doing: of.words("doing") })
                    }
                    _ => None,
                };
                json(self.board().check(actor, input, now.as_ref())?)
            }
            "restart" => {
                let agents = self.running()?;
                // While its VM still starts there is nothing to restart: the agent comes back with it. That is an answer, and no alarm.
                agents.must_reach(&seat_in(input, "seat"))?;
                let seat = self.board().restarted(actor, input)?;
                // Nobody waits for it: an agent that hangs in a VM that hangs would keep the caller waiting too.
                let (hub, name) = (self.clone(), seat.clone());
                thread::spawn(move || {
                    if let Err(error) = agents.restart(&name) {
                        let _ = hub.board().raise(&name, &format!("it could not be restarted ({})", slice(&error.to_string(), 0, 150)), &format!("Look with: check {name}"));
                    }
                });
                json(json!({ "seat": seat, "restarting": true }))
            }
            "seat" => {
                let known = self.board().seats()?.into_iter().find(|s| s.name == seat_in(input, "name").to_lowercase());
                // Another role is no new agent: it goes on in the same conversation.
                if let Some(known) = &known
                    && input.has("role")
                    && self.board().role(&input.words("role"))?.id != known.role_id
                {
                    let seat = self.board().place_seat(actor, &json!({ "name": known.name, "role": input["role"] }))?;
                    return json(json!({ "seat": seat.name, "brief": format!("{} is a {} from now on, and keeps its conversation and its VM. The board tells it.", seat.name, seat.role_name) }));
                }
                let has_vm = known.is_some_and(|known| known.vm.is_some());
                if let (Some(agents), Some(machines)) = (agents, machines)
                    && actor.role == "coordinator"
                    && !has_vm
                    && self.board().seat(&actor.name)?.vm.is_some()
                    && machines.installed()
                {
                    let mut wanted = Map::new();
                    if input.has("programs") {
                        wanted.insert("programs".into(), input["programs"].clone());
                    }
                    let programs = design(&wanted.into(), &self.board().usual_design()?, &limits())?.programs;
                    let own = self.board().seat(&actor.name)?.vm.unwrap_or_default();
                    let full = machines.room() <= 0;
                    let place = if full || self.board().has_all_vms()? { machines.shared(&own) } else { None };
                    if full && place.is_none() {
                        refuse!("No more VMs fit on this PC. Plan with the team that you have, and give each member more than one part. Do not try again.");
                    }
                    let seat = self.board().hire(actor, input, place.is_some())?;
                    if place.is_none() && self.board().vm_rule()?.may == "ask" {
                        return json(json!({ "seat": seat, "started": false, "brief": format!("The leader decides whether {seat} gets a VM. It starts by itself when it has one. Until then, plan with the team that you have.") }));
                    }
                    agents.must_have_key(&seat)?;
                    // Nobody waits for it: it takes minutes, and the coordinator plans on meanwhile.
                    let (hub, machines, name) = (self.clone(), machines.clone(), seat.clone());
                    let how = if place.is_some() { "No new VM is possible, so the board makes a place for it in a VM that is there" } else { "The board makes its VM now" };
                    let order = match place {
                        Some(vm) => json!({ "action": "share", "name": vm, "seat": seat, "programs": programs }),
                        None => json!({ "action": "add", "seat": seat, "programs": programs }),
                    };
                    thread::spawn(move || {
                        let make = || -> Res<()> {
                            let made = machines.act(&order)?;
                            if hub.board().seat(&name)?.vm.is_none() {
                                hub.settle(&LEADER, &json!({ "seat": name, "vm": made["vm"] }))?;
                            }
                            Ok(())
                        };
                        if let Err(error) = make() {
                            let _ = hub.board().raise(&name, &format!("it could not get a VM ({})", slice(&error.to_string(), 0, 200)), &format!("Try again with: seat {name} - or go on without it."));
                        }
                    });
                    return json(json!({ "seat": seat, "started": true, "brief": format!("{seat} is on the team. {how}, and {seat} starts to work in a few minutes. Give it tasks already.") }));
                }
                let (mut opened, vm) = {
                    let board = self.board();
                    let opened = board.open_seat(actor, input)?;
                    let vm = board.seat(&opened.words("seat"))?.vm;
                    (opened, vm)
                };
                let seat = opened.words("seat");
                let words = brief(cli, &seat, &opened.words("code"), vm.as_deref());
                // In a VM the board starts the agent itself, so there is nothing to pass on.
                if let (Some(vm), Some(agents)) = (vm, agents) {
                    agents.start(&seat, &words, false)?;
                    return json(json!({ "seat": seat, "replaced": opened["replaced"], "started": true, "brief": format!("The board starts {seat} itself, in its VM {vm}. You do not need to do anything.") }));
                }
                if actor.role != "leader" && self.board().seat(&actor.name)?.vm.is_some() {
                    return json(json!({ "seat": seat, "replaced": opened["replaced"], "brief": format!("{seat} exists now, but no agent runs in it yet. Ask the leader to give it a VM. It then starts by itself.") }));
                }
                opened["brief"] = words.into();
                json(opened)
            }
            _ => Ok(None),
        }
    }
    fn running(&self) -> Res<Arc<dyn Agents>> {
        match &self.options.agents {
            Some(agents) => Ok(agents.clone()),
            None => refuse!("This board cannot run agents."),
        }
    }
    /// Moves a member. In its new VM a new agent starts at once.
    fn settle(&self, actor: &Actor, input: &Value) -> Res<Value> {
        let agents = &self.options.agents;
        let moved = self.board().set_vm(actor, input)?;
        let answer = json!({ "seat": moved["seat"], "vm": moved["vm"] });
        if !moved.has("code") {
            return Ok(answer);
        }
        let seat = moved.words("seat");
        let duty = |now: &str, next: &str| -> Res<()> {
            let board = self.board();
            if board.seat(&seat)?.duty == now {
                board.set_duty(actor, &json!({ "seat": seat, "duty": next }))?;
            }
            Ok(())
        };
        if let Some(agents) = agents {
            agents.drop_seat(&seat);
        }
        match moved["vm"].as_str() {
            None => duty("on", "off")?,
            Some(vm) => {
                if let Some(agents) = agents {
                    agents.must_have_key(&seat)?;
                    duty("off", "on")?;
                    agents.start(&seat, &brief(&self.options.cli, &seat, &moved.words("code"), Some(vm)), false)?;
                }
            }
        }
        Ok(answer)
    }
    fn keys_changed(&self) -> Res<()> {
        if let Some(agents) = &self.options.agents {
            let vms = self.board().vms()?;
            vms.iter().for_each(|vm| agents.keys_changed(&vm.name));
        }
        Ok(())
    }
    fn agent(self: &Arc<Self>, action: &str, actor: &Actor, input: &Value) -> Res<Option<Value>> {
        match action {
            "me" => json(self.board().briefing(&actor.name)?),
            "inbox" => json(self.board().inbox(actor)?),
            "save" => json(self.board().save(actor, input)?),
            "pull" => json(self.board().pull(actor, input)?),
            "note" => json(self.board().note(actor, input)?),
            "trouble" => json(self.board().trouble(actor, input)?),
            "setup" => {
                let said = self.board().report_setup(actor, input)?;
                // An agent finds new tools only when its program starts.
                if let (true, Some(agents)) = (said["state"] == "done", &self.options.agents) {
                    let vm = self.board().seat(&actor.name)?.vm;
                    vm.iter().for_each(|vm| agents.keys_changed(vm));
                }
                json(said)
            }
            _ => self.shared(action, actor, input),
        }
    }
    /// Agents whose turn is over change to the program that the leader or a saved setup gave them.
    fn next_programs(self: &Arc<Self>) -> Res<()> {
        let Some(_one) = self.changing.try_lock() else { return Ok(()) };
        let seats = self.board().seats()?;
        for seat in seats {
            let Some(next) = &seat.next else { continue };
            // What the leader wrote to it is for the agent that is there now.
            let busy = self.options.agents.as_ref().is_some_and(|agents| ["busy", "starting"].iter().any(|state| agents.of(&seat.name)["state"] == *state) || agents.unread(&seat.name).as_array().is_some_and(|all| !all.is_empty()));
            if busy {
                continue;
            }
            let mut wanted: Value = serde_json::from_str(next)?;
            wanted["seat"] = json!(seat.name);
            if let Err(error) = self.leader("agent_program", &wanted) {
                let board = self.board();
                // It began a turn just now, so it comes later.
                if board.seat(&seat.name)?.next.is_none() {
                    board.next_failed(&seat.name, &error.to_string())?;
                }
            }
        }
        Ok(())
    }
    /// Its turn is over, and it read what the leader wrote.
    fn rests(&self, name: &str) -> bool {
        self.options.agents.as_ref().is_none_or(|agents| !["busy", "starting"].iter().any(|state| agents.of(name)["state"] == *state) && agents.unread(name).as_array().is_none_or(Vec::is_empty))
    }
    /// Agents whose turn is over move in with others, as the leader wanted. What they began is pushed first.
    fn next_moves(self: &Arc<Self>) -> Res<()> {
        let Some(_one) = self.moving.try_lock() else { return Ok(()) };
        let Some(machines) = &self.options.machines else { return Ok(()) };
        let seats = self.board().seats()?;
        for name in seats.into_iter().filter(|seat| seat.moves.is_some()).map(|seat| seat.name) {
            if let Err(error) = self.move_in(&name, &**machines) {
                let board = self.board();
                // It may be gone from the team by now.
                if board.seat(&name).is_ok() {
                    board.move_waits(&name, &error.to_string())?;
                }
            }
        }
        Ok(())
    }
    fn move_in(self: &Arc<Self>, name: &str, machines: &dyn Machines) -> Res<()> {
        let wanted = || self.board().next_place(name);
        let Some(to) = wanted()? else { return Ok(()) };
        if self.board().now() < to.again || !self.rests(name) {
            return Ok(());
        }
        // It may have begun a turn, or the leader changed their mind, while a place was made or its work was pushed.
        let still = || -> Res<bool> { Ok(wanted()?.is_some_and(|now| now.vm == to.vm) && self.rests(name)) };
        let vms = self.board().vms()?;
        let Some(vm) = vms.iter().find(|vm| vm.name == to.vm) else { return self.board().move_failed(name, "the VM that it should move to is gone.") };
        if vm.state != "ready" {
            refuse!("The other VM is not running.");
        }
        let work = self.board().begun(name)?;
        let empty = vms.iter().find(|one| one.inside.as_ref() == Some(&to.vm) && one.seat.is_none() && one.problem.as_ref().is_none_or(String::is_empty));
        let place = match empty {
            Some(place) => place.name.clone(),
            None => match machines.act(&json!({ "action": "share", "name": to.vm, "seat": name })) {
                Ok(made) => made.words("vm"),
                // The page shows the error, with a way to try again.
                Err(error) => return self.board().move_failed(name, &error.to_string()),
            },
        };
        if !still()? {
            return Ok(());
        }
        if let Some(push) = &self.options.push_work {
            for one in &work {
                push(one).map_err(|error| Error::Other(format!("What it began could not be pushed to {}: {error}", one.branch)))?;
            }
        }
        if still()? {
            self.settle(&LEADER, &json!({ "seat": name, "vm": place }))?;
        }
        Ok(())
    }
    fn leader(self: &Arc<Self>, action: &str, input: &Value) -> Res<Option<Value>> {
        let actor = &*LEADER;
        let ServerOptions { cli, agents, machines, sign_ins, .. } = &self.options;
        let seat = || -> Res<String> { Ok(self.board().seat(&input.string("seat"))?.name) };
        match action {
            "instructions" => json(self.board().set_instructions(actor, input)?),
            "role_copy" => json(self.board().copy_role(actor, input)?),
            "role_edit" => json(self.board().edit_role(actor, input)?),
            "role_delete" => json(self.board().delete_role(actor, input)?),
            "answer" => json(self.board().answer(actor, input)?),
            "unclear" => json(self.board().unclear(actor, input)?),
            "overrule" => json(self.board().overrule(actor, input)?),
            "dismiss_all" => json(self.board().dismiss_all(actor, input)?),
            "works" => json(self.board().set_works(actor, input)?),
            "work_save" => json(self.board().save_work_kind(actor, input)?),
            "work_delete" => json(self.board().delete_work_kind(actor, input)?),
            "seat_place" => json(self.board().place_seat(actor, input)?),
            "team_save" => json(self.board().save_team(actor, input)?),
            "team_delete" => json(self.board().delete_team(actor, input)?),
            "lineup_save" => json(self.board().save_lineup(actor, input)?),
            "lineup_delete" => json(self.board().delete_lineup(actor, input)?),
            "lineup_use" => {
                let used = self.board().use_lineup(actor, input)?;
                for name in used["on"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                    let (seat, session) = {
                        let board = self.board();
                        (board.seat(name)?, board.agent_of(name)?.session)
                    };
                    let Some(agents) = agents.as_ref().filter(|_| seat.next.is_none() && seat.vm.is_some()) else { continue };
                    if is_empty(&session) && !is_empty(&seat.thread_id) {
                        if let Err(error) = self.leader("agent_start", &json!({ "seat": name })) {
                            self.board().next_failed(name, &error.to_string())?;
                        }
                    } else {
                        agents.go_on(name);
                    }
                }
                self.next_programs()?;
                let waits: Vec<String> = self.board().seats()?.into_iter().filter(|seat| seat.next.is_some()).map(|seat| seat.name).collect();
                json(json!({ "waits": waits }))
            }
            "seat_rename" => {
                let (name, to) = self.board().new_name(actor, input)?;
                if name == to {
                    return json(json!({ "seat": to }));
                }
                if machines.as_ref().is_some_and(|machines| machines.jobs().iter().any(|job| job["seat"] == name.as_str() && !job.truthy("error"))) {
                    refuse!("A VM is being made for {name}. Rename it when that is done.");
                }
                let rename = || self.board().rename_seat(actor, &json!({ "name": name, "to": to })).map(drop);
                match agents {
                    Some(agents) => agents.rename(&name, &to, &rename)?,
                    None => rename()?,
                }
                json(json!({ "seat": to }))
            }
            "picture" => json(self.board().set_picture(actor, input)?),
            "picture_github" => {
                let picture = github_picture(input.at("account"), &crate::http::load)?;
                json(self.board().set_picture(actor, &json!({ "name": LEADER.name, "picture": picture }))?)
            }
            "picture_gravatar" => {
                let picture = gravatar_picture(input.at("email"), &crate::http::load)?;
                json(self.board().set_picture(actor, &json!({ "name": LEADER.name, "picture": picture }))?)
            }
            "seat_delete" => {
                let gone = self.board().remove_seat(actor, input)?;
                if let Some(agents) = agents {
                    agents.drop_seat(&gone.words("deleted"));
                }
                json(gone)
            }
            "seat_vm" => json(self.settle(actor, input)?),
            "duty" => {
                let set = self.board().set_duty(actor, input)?;
                if let Some(agents) = agents {
                    let seat = set.words("seat");
                    if set["duty"] == "off" { agents.stop(&seat) } else { agents.go_on(&seat) }
                }
                json(set)
            }
            "agent_start" => {
                let seat = self.board().seat(&input.string("seat"))?;
                let agents = self.running()?;
                let name = seat.name.as_str();
                agents.must_have_key(name)?;
                let choices = input.at("choices");
                let session = self.board().agent_of(name)?.session;
                let goes_on = truthy(choices) && !is_empty(&seat.thread_id) && !is_empty(&session) && agents.chooses(name);
                // On duty, the board also gets its VM to run.
                if seat.duty == "off" {
                    self.board().set_duty(actor, &json!({ "seat": name, "duty": "on" }))?;
                }
                for id in ["model", "thinking"] {
                    if let Some(value) = choices.at(id).as_str() {
                        self.board().set_choice(name, id, value)?;
                    }
                }
                let model = self.board().agent_of(name)?.choices.get("model").is_some_and(truthy);
                // It worked before and only had no model: nothing is lost, so it goes on where it stopped.
                if goes_on && model {
                    return json(agents.chosen(name)?);
                }
                let code = self.board().open_seat(actor, &json!({ "name": name }))?.words("code");
                json(agents.start(name, &brief(cli, name, &code, seat.vm.as_deref()), model)?)
            }
            "agent_say" => {
                let words = input.words("text");
                let words = trim(&words);
                if words.is_empty() {
                    refuse!("Write a message first.");
                }
                let seat = {
                    let board = self.board();
                    let seat = board.seat(&input.string("seat"))?;
                    if seat.thread_id.is_none() && board.agent_of(&seat.name)?.session.is_none() {
                        refuse!("Start {} first.", seat.name);
                    }
                    seat.name
                };
                let agents = self.running()?;
                if agents.chooses(&seat) {
                    refuse!("Choose a model for {seat} and press Start first.");
                }
                agents.send(&seat, "you", words)?;
                json(self.board().wrote_while_asked(&seat)?)
            }
            "agent_send_now" => json(self.running()?.send_now(&seat()?, input.number("id") as i64)?),
            "agent_unsend" => json(self.running()?.unsend(&seat()?, input.number("id") as i64)?),
            "agent_interrupt" => json(self.running()?.interrupt(&seat()?)?),
            "agent_restart" => {
                let agents = self.running()?;
                let seat = self.board().restarted(actor, input)?;
                json(agents.restart(&seat)?)
            }
            // Another program knows nothing of the conversation, so a new agent goes on from the last save on the board.
            "agent_program" => {
                let (seat, session) = {
                    let board = self.board();
                    let seat = board.seat(&input.string("seat"))?;
                    let session = board.agent_of(&seat.name)?.session;
                    (seat, session)
                };
                // Nobody is interrupted: who is at work changes when the turn is over.
                let works = agents.as_ref().is_some_and(|agents| ["busy", "starting"].iter().any(|state| agents.of(&seat.name)["state"] == *state));
                if *input.at("later") == true && works && *input.at("program") != seat.program {
                    self.board().program_later(actor, input)?;
                    return json(json!({ "waits": true }));
                }
                let mut begun = !is_empty(&seat.thread_id) || !is_empty(&session);
                if let Some(agents) = agents.as_ref().filter(|_| *input.at("program") != seat.program) {
                    begun |= agents.leave(&seat.name)?;
                }
                if !self.board().set_program(actor, &json!({ "seat": seat.name, "program": input.at("program"), "choices": input.at("choices") }))? {
                    return json(());
                }
                if let (Some(vm), Some(sign_ins)) = (&seat.vm, sign_ins) {
                    sign_ins.again(vm);
                }
                if begun && seat.vm.is_some() && seat.duty == "on" && agents.is_some() {
                    return self.leader("agent_start", &json!({ "seat": seat.name }));
                }
                json(())
            }
            // Looks at once whether the program is there and signed in, for Try again.
            "access_look" => {
                let seat = self.board().seat(&input.string("seat"))?;
                let (Some(vm), Some(sign_ins)) = (&seat.vm, sign_ins) else { return json(()) };
                sign_ins.again(vm);
                json(sign_ins.look(vm, &seat.program)?)
            }
            "access_end" => {
                let seat = self.board().seat(&input.string("seat"))?;
                let (Some(vm), Some(sign_ins)) = (&seat.vm, sign_ins) else { refuse!("{} has no VM.", seat.name) };
                if let Some(agents) = agents {
                    if ["busy", "starting"].iter().any(|state| agents.of(&seat.name)["state"] == *state) {
                        refuse!("{} is working right now. Sign it out when it is done.", seat.name);
                    }
                    // Its process still has the login in its memory.
                    agents.close(&seat.name);
                }
                json(sign_ins.sign_out(vm, &seat.program)?)
            }
            "terminal_keys" => match sign_ins {
                Some(sign_ins) => json(sign_ins.type_keys(&input.string("id"), &input.words("keys"))?),
                None => json(()),
            },
            "agent_configure" => json(self.running()?.configure(&seat()?, &input.string("id"), &input.string("value"))?),
            "agent_looked" => json(self.running()?.looked(&input.string("name"))?),
            "agent_output" => {
                let rows = self.board().output(input)?;
                let agent = match agents {
                    Some(agents) => {
                        let seat = seat()?;
                        let mut of = agents.of(&seat);
                        of["unread"] = agents.unread(&seat);
                        of
                    }
                    None => Value::Null,
                };
                json(json!({ "rows": rows, "agent": agent }))
            }
            "agent_events" => json(self.board().events_of(input, 80)?),
            "vm" => self.vm(input),
            "load" => json(self.load.look(input["after"].as_f64().unwrap_or(0.0))),
            "vm_rule" => json(self.board().set_vm_rule(actor, input)?),
            "remote_set" => {
                let set = self.board().set_remote(actor, input)?;
                self.streams.end(None);
                json(set)
            }
            "device_code" => json(self.board().device_code(actor)?),
            "device_delete" => {
                let gone = self.board().delete_device(actor, input)?;
                self.streams.end(gone["deleted"].as_i64());
                json(gone)
            }
            "code_rule" => json(self.board().set_code_rule(actor, input)?),
            "merge_rule" => json(self.board().set_merge_rule(actor, input)?),
            "check_rule" => json(self.board().set_check_rule(actor, input)?),
            "care" => json(self.board().set_care(actor, input)?),
            "role_rule" => json(self.board().set_role_rule(actor, input)?),
            "request" => {
                let decided = self.board().decide_request(actor, input)?;
                let send = &decided["send"];
                if send.is_null() {
                    return json(decided);
                }
                let (link, seat) = (send.words("link"), send.words("seat"));
                let sent = unseal(&send.words("key")).and_then(|key| crate::github::send_reply(&crate::http::post, &link, &send.words("text"), &seat, &key));
                self.board().sent_reply(send["id"].as_i64().unwrap_or(0), &seat, &link, sent.is_ok())?;
                match sent {
                    Ok(()) => json(json!({})),
                    Err(error) => refuse!("It was not sent, and still waits for you. {error}"),
                }
            }
            "key_save" => {
                let sealed = seal(&key_value(&input.string("kind"), &input.string("value"))?)?;
                let mut key = json!({ "sealed": sealed });
                for field in ["id", "name", "kind"].into_iter().filter(|field| input.has(field)) {
                    key[field] = input[field].clone();
                }
                json(self.board().save_key(actor, &key)?)
            }
            "key_delete" => json(self.board().delete_key(actor, input)?),
            "setup_save" => json(self.board().save_setup(actor, input)?),
            "setup_delete" => json(self.board().delete_setup(actor, input)?),
            "setup_retry" => json(self.board().retry_setup(actor, input)?),
            // Fills in the form from a link, or from settings that somebody pasted. Nothing is saved yet.
            "mcp_read" => match repository(&input.string("text")) {
                Some(repo) => json(from_repository(&repo, &get)?),
                None => json(read(&input.words("text"))?),
            },
            "mcp_save" => {
                let old = if input.truthy("id") { Some(self.board().mcp_server(input.at("id"))?) } else { None };
                let before: Map<String, Value> = match old.filter(|old| !old.sealed.is_empty()) {
                    Some(old) => serde_json::from_str(&unseal(&old.sealed)?)?,
                    None => Map::new(),
                };
                let mut env = Map::new();
                for line in input.words("env").split('\n').filter(|line| !trim(line).is_empty()) {
                    let Some(found) = re!(r"^\s*([\w-]+)\s*=\s*(.*?)\s*$").captures(line) else { refuse!("Write each setting as NAME=value, not: {}", slice(line, 0, 20)) };
                    // The page never gets a value back, so an empty one means that it stays.
                    let value = if found[2].is_empty() { before.get(&found[1]).map(string).unwrap_or_default() } else { found[2].to_string() };
                    if value.is_empty() {
                        refuse!("{} has no value.", &found[1]);
                    }
                    env.insert(found[1].into(), value.into());
                }
                let words = serde_json::to_string(&env)?;
                if input.truthy("install") {
                    commands(&input.string("install"))?;
                }
                let mut server = input.clone();
                if words != serde_json::to_string(&before)? {
                    server["names"] = json!(env.keys().collect::<Vec<_>>());
                    server["sealed"] = if env.is_empty() { "".into() } else { seal(&words)?.into() };
                }
                let saved = self.board().save_mcp(actor, &server)?;
                // A server that changed has to be found good again before agents get it.
                self.keys_changed()?;
                json(saved)
            }
            "mcp_check" => {
                if let Some(updates) = &self.options.updates {
                    updates.check();
                }
                json(())
            }
            // To the version that the card offers. The page cannot name another one.
            "mcp_update" => {
                let server = self.board().mcp()?.into_iter().find(|s| s["id"] == *input.at("id"));
                let found = server.and_then(|server| Some((self.options.updates.as_ref()?.of(&Followed::of(&server))?, server)));
                let Some((update, server)) = found else { refuse!("There is no newer version.") };
                self.board().save_mcp(actor, &json!({ "id": server["id"], "name": server["name"], "rule": server["rule"], "run": update.run, "install": update.install }))?;
                json(self.keys_changed()?)
            }
            "mcp_delete" => {
                self.board().delete_mcp(actor, input)?;
                json(self.keys_changed()?)
            }
            "mcp_retry" => json(self.board().retry_mcp(actor, input)?),
            "key_place" => json(self.board().place_key(actor, input)?),
            "key_use" => json(self.board().use_key(actor, input)?),
            "channel_edit" => json(self.board().edit_channel(actor, input)?),
            "pause" => {
                let agents = self.running()?;
                agents.pause(actor)?;
                json(json!({ "working": agents.working() }))
            }
            "continue" => {
                let agents = self.running()?;
                if let Some(leave) = &self.options.leave {
                    leave.stay();
                }
                json(agents.carry_on(actor)?)
            }
            "shut_down" => {
                let (Some(leave), now) = (self.options.leave.clone(), *input.at("now") == true) else { refuse!("This board cannot stop itself.") };
                if *input.at("restart") == true {
                    later(Duration::from_millis(100), move || leave.restart());
                    return json(json!({ "working": [] }));
                }
                let working = match agents {
                    Some(agents) => {
                        if !now {
                            agents.pause(actor)?;
                        }
                        agents.working()
                    }
                    None => vec![],
                };
                // After this answer is out.
                later(Duration::from_millis(100), move || if now { leave.now() } else { leave.when_quiet() });
                json(json!({ "working": working }))
            }
            "changes" => json(json!({ "text": release::changelog() })),
            "release_look" => {
                let found = release::released(&crate::http::load)?;
                json(self.board().keep_releases(&found)?)
            }
            "release_check" => json(self.board().set_release_check(actor, input)?),
            "release_seen" => json(self.board().seen_update(actor)?),
            // Goes to the version that the page shows, or to the newest one. The agents go on meanwhile.
            "update" => {
                let Some(leave) = self.options.leave.as_ref().filter(|leave| leave.updates()) else { refuse!("This board cannot update itself.") };
                // Two presses at once would download it twice into the same place.
                let Some(_one) = self.updating.try_lock() else { refuse!("An update is on its way already.") };
                if !input.truthy("version") {
                    self.leader("release_look", input)?;
                }
                let wanted = input.string("version");
                let newer = self.board().newer_than(release::version())?;
                let Some(to) = newer.into_iter().find(|one| !input.truthy("version") || one.version == wanted) else { refuse!("There is no newer version than {}.", release::version()) };
                let Some(go) = leave.update(&to) else { refuse!("This board cannot update itself.") };
                let go = go?;
                self.board().seen_update(actor)?;
                // After this answer is out.
                later(Duration::from_millis(100), go);
                json(json!({ "from": release::version(), "to": to.version, "working": [] }))
            }
            "history" => json(self.board().history(&input.string("place"), None, 30)?),
            // The address where the leader can try what a goal or a task made.
            "result_open" => {
                let task = self.board().show_task(task_number(input)?, true)?;
                let (Some(results), Some(repo)) = (&self.options.results, task["target"]["repo"].as_str()) else { refuse!("This has no repository, so there is nothing to open.") };
                // What is not merged yet stands on a branch of its own.
                let own = task["branch"].as_str().filter(|branch| task["kind"] == "task" && !branch.is_empty() && task["status"] != "done");
                let product = task["project"]["files"].as_str().and_then(|files| files.split('/').nth(1)).unwrap_or("");
                json(json!({ "url": results(&task.words("id"), repo, own.or_else(|| task["target"]["branch"].as_str()), product)? }))
            }
            "glimpses" => json(self.board().glimpses(input)?),
            "find" => json(self.board().find(input)?),
            "seen" => {
                let place = input.string("place");
                json(self.board().mark_read(if *input.at("all") == true { None } else { Some(&place) })?)
            }
            "state" => {
                let now = self.state()?;
                json(if input.truthy("have") { changes(now, input.at("have")) } else { now })
            }
            _ => self.shared(action, actor, input),
        }
    }
    fn vm(self: &Arc<Self>, input: &Value) -> Res<Option<Value>> {
        let actor = &*LEADER;
        let ServerOptions { agents, keeper, machines, .. } = &self.options;
        let Some(machines) = machines else { refuse!("This board cannot manage VMs.") };
        if *input.at("action") == "rename" {
            return json(self.board().rename_vm(actor, input)?);
        }
        let again = if *input.at("action") == "again" { Some(machines.again(input.number("id"))?) } else { None };
        let input = again.as_ref().unwrap_or(input);
        let action = input.words("action");
        if action == "retry" {
            return json(keeper.as_ref().map(|keeper| keeper.retry(&input.string("name"))).transpose()?);
        }
        let leaves = action == "stop" || action == "delete";
        let members = if leaves {
            let board = self.board();
            let name = input.string("name");
            let of = board.vms()?.into_iter().find(|vm| vm.name == name);
            // To shut a VM down stops everybody in it. To delete a place in it takes only that one along.
            match of {
                Some(vm) if action == "stop" => board.members_at(vm.machine())?,
                Some(vm) => vm.seat.into_iter().collect(),
                None => vec![],
            }
        } else {
            vec![]
        };
        let mut rests = Vec::new();
        for member in &members {
            // Otherwise the board would start it again at once.
            let board = self.board();
            if board.seat(member)?.duty == "on" {
                board.set_duty(actor, &json!({ "seat": member, "duty": "off" }))?;
                rests.push(member);
            }
        }
        // Who moves into the new VM. The page may be closed by the time it is ready.
        let mover = if (action == "add" || action == "share") && input.truthy("seat") { Some(self.board().seat(&input.string("seat"))?) } else { None };
        if let Some(mover) = &mover {
            if mover.vm.is_some() && action == "add" {
                refuse!("{} already has a VM.", mover.name);
            }
            if let Some(agents) = agents {
                agents.must_have_key(&mover.name)?;
            }
            // Nobody is interrupted: it moves when its turn is over.
            if mover.vm.is_some() {
                self.board().move_later(actor, input)?;
                let weak = Arc::downgrade(self);
                thread::spawn(move || next_moves(&weak));
                return json(json!({ "waits": true }));
            }
        }
        let done = match machines.act(input) {
            Ok(done) => done,
            Err(error) => {
                // Nothing happened to the VM, so everybody goes on.
                for member in rests {
                    self.board().set_duty(actor, &json!({ "seat": member, "duty": "on" }))?;
                }
                return Err(error);
            }
        };
        if let (Some(mover), true) = (&mover, done.truthy("vm"))
            && self.board().seat(&mover.name)?.vm.is_none()
        {
            self.settle(actor, &json!({ "seat": mover.name, "vm": done["vm"] }))?;
        }
        if let (Some(agents), "delete") = (agents, action.as_str()) {
            members.iter().for_each(|member| agents.drop_seat(member));
        }
        json(done)
    }
    fn state(&self) -> Res<Value> {
        let ServerOptions { agents, usage, updates, viewer, machines, leave, results, sign_ins, programs, .. } = &self.options;
        // The agents are asked first, because nobody may ask them while holding the board.
        let mut glances: HashMap<String, Glance> = HashMap::new();
        let asked = self.board().seats()?;
        for seat in asked {
            let mut glance = Glance { chooses: agents.as_ref().is_some_and(|agents| agents.chooses(&seat.name)), ..Glance::default() };
            if let (Some(agents), Some(_)) = (agents, &seat.vm) {
                let of = agents.of(&seat.name);
                glance.agent = json!({ "state": of["state"], "since": of["since"], "doing": of["doing"], "options": of["options"] });
            }
            // Whether its program is there and signed in.
            glance.access = json!({ "state": "ready", "note": "" });
            if let (Some(sign_ins), Some(vm)) = (sign_ins, &seat.vm) {
                let state = sign_ins.of(vm, &seat.program);
                glance.access = json!({ "note": if state == "failed" { sign_ins.note(vm) } else { String::new() }, "state": state });
            }
            glances.insert(seat.name, glance);
        }
        let (jobs, installed, outdated) = machines.as_ref().map_or((vec![], false, false), |machines| (machines.jobs(), machines.installed(), machines.outdated()));
        let viewer = viewer.as_ref().map(|viewer| viewer.state());
        let known = PROGRAMS.map(|(id, name)| (id, name, programs.as_ref().map(|programs| programs.ways(id)).unwrap_or_default()));
        let board = self.board();
        board.reading(|| {
            let mut seats = Vec::new();
            for seat in board.seats()? {
                let glance = glances.remove(&seat.name).unwrap_or_default();
                let own = board.agent_of(&seat.name)?;
                let mut one = serde_json::to_value(&seat)?;
                one["resting"] = json!(if seat.role == "coordinator" { board.resting(&seat.name)? } else { None });
                one["idle"] = json!(board.idle(&seat.name)?);
                one["chooses"] = json!(glance.chooses);
                one["reviews"] = json!(board.reviewing(&seat.name)?);
                one["role_text"] = json!(board.role_text(&seat.name)?);
                one["lent"] = board.lent(&seat)?;
                one["unread"] = json!(board.unread(&seat.name)?);
                one["access"] = glance.access;
                one["agent"] = glance.agent;
                one["started"] = json!(!is_empty(&own.session) && !glance.chooses);
                one["own_choices"] = json!(own.own);
                one["does"] = json!(board.does(&seat)?);
                one["works_from"] = json!(board.works_of(&seat)?);
                one["model"] = json!(board.model_of(&seat.name)?);
                one["task"] = json!(board.current(&seat.name)?.map(|task| task.id));
                seats.push(one);
            }
            let mut vms = Vec::new();
            for vm in board.vms()? {
                let mut one = serde_json::to_value(&vm)?;
                // Until it was ready for the first time.
                one["fresh"] = json!(board.is_fresh(&vm.name, &vm.state)?);
                vms.push(one);
            }
            let mut mcp = board.mcp()?;
            for server in &mut mcp {
                server["newer"] = json!(updates.as_ref().and_then(|updates| updates.of(&Followed::of(server))).map(|update| update.version));
            }
            let mut menus = Map::new();
            for (id, name, ways) in known {
                menus.insert(id.into(), json!({ "name": name, "menu": board.agent_menu(id)?, "ways": ways }));
            }
            Ok(json!({
                "page": self.page,
                "watches": true,
                "opens": results.is_some(),
                "seats": seats,
                "tasks": board.tasks(true)?.into_iter().map(light).collect::<Vec<_>>(),
                "channels": board.channels()?,
                "places": board.places()?,
                "files": board.files()?,
                "notifications": board.notifications()?,
                "theme": board.setting("theme")?,
                "paused": if board.paused()? { json!({ "leaving": leave.as_ref().is_some_and(|leave| leave.leaving()) }) } else { Value::Null },
                "release": board.release_state(leave.as_ref().is_some_and(|leave| leave.updates()))?,
                "pictures": board.pictures()?,
                "roles": board.roles()?,
                "release_role": board.release_role()?,
                "release_programs": board.release_programs()?,
                "work_kinds": board.work_kinds()?,
                "model_works": board.model_works()?,
                // What each agent program offered last, and the ways to sign in to it.
                "programs": menus,
                "projects": board.projects()?,
                "project_versions": board.project_versions()?,
                "keys": board.keys()?,
                "usage": usage.as_ref().map(|usage| usage.list()).unwrap_or_default(),
                "vms": vms,
                "setups": board.setups()?,
                "lineups": board.lineups()?,
                "teams": board.teams()?,
                "stalled": board.stalled()?,
                "mcp": mcp,
                "mcp_looked": updates.as_ref().map(|updates| updates.looked()),
                "viewer": viewer,
                "vm_jobs": jobs,
                "vm_later": board.vm_later()?,
                "vm_helper": installed,
                "vm_helper_old": outdated,
                "vm_rule": board.vm_rule()?,
                "role_rule": board.role_rule()?,
                "code_rule": board.code_rule()?,
                "merge_rule": board.merge_rule()?,
                "check_rule": board.check_rule()?,
                "care": board.care()?,
                "testing_default": crate::board::TESTING,
                "requests": board.requests()?,
                "remote": { "address": board.remote_address()?, "port": self.port.get(), "devices": board.devices()? },
                "vm_design": { "usual": board.usual_design()?, "limits": limits(), "packs": packs(), "pythons": PYTHONS },
                "events": board.events(100)?,
            }))
        })
    }
    /// Opens the terminal of a sign-in for the page.
    /// `afar` is a device of the leader. It can sign an agent in, but not put another account in the place of one that is there.
    fn open_terminal(&self, input: &Value, afar: bool) -> Res<Terminal> {
        let seat = self.board().seat(&input.string("seat"))?;
        match (&self.options.sign_ins, &seat.vm) {
            (Some(sign_ins), Some(vm)) if afar && sign_ins.of(vm, &seat.program) == "ready" => refuse!("{} is signed in already.", seat.name),
            (Some(sign_ins), Some(vm)) => sign_ins.open(vm, &seat.program, &input.string("way")),
            _ => refuse!("{} has no VM to sign in in.", seat.name),
        }
    }

    /// Answers one call. None when it was answered already.
    fn handle(self: &Arc<Self>, mut request: Request) {
        let said = match self.answer(&mut request) {
            Ok(Answer::Said(said)) => said,
            Ok(Answer::Page(body, kind)) => {
                let answer = Response::from_data(body)
                    .with_header(header("content-type", &format!("{kind}; charset=utf-8")))
                    .with_header(header("cache-control", "no-store"))
                    .with_header(header("content-security-policy", "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'"))
                    .with_header(header("x-content-type-options", "nosniff"));
                let _ = request.respond(answer);
                return;
            }
            Ok(Answer::Built((status, body, kind))) => {
                // Agents wrote it. The sandbox gives it an origin of its own, so it has no login here and `answer_device` refuses what it sends.
                // Its own files then count as foreign to it, so they are allowed by name.
                let answer = Response::from_data(body)
                    .with_status_code(status)
                    .with_header(header("content-type", &kind))
                    .with_header(header("cache-control", "no-store"))
                    .with_header(header("content-security-policy", "sandbox allow-scripts allow-pointer-lock allow-forms allow-modals allow-popups allow-downloads allow-orientation-lock; frame-ancestors 'none'"))
                    .with_header(header("access-control-allow-origin", "*"))
                    .with_header(header("referrer-policy", "no-referrer"))
                    .with_header(header("x-content-type-options", "nosniff"));
                let _ = request.respond(answer);
                return;
            }
            Ok(Answer::Stream(who)) => {
                let (to, words) = channel();
                self.streams.0.lock().push((who.clone(), to));
                // It may have been removed just before it was in the list.
                if self.is_gone(&who) {
                    self.streams.end(None);
                }
                return stream(request, words);
            }
            Ok(Answer::Terminal(opened)) => {
                if let Some(sign_ins) = &self.options.sign_ins {
                    terminal(request, opened, &**sign_ins);
                }
                return;
            }
            Err(error) => wrong(&error),
        };
        send(request, said);
    }
    fn answer(self: &Arc<Self>, request: &mut Request) -> Res<Answer> {
        let said = |said: Said| Ok(Answer::Said(said));
        let port = self.port.get().copied().unwrap_or(0);
        let host = field(request, "host").unwrap_or_default().to_lowercase();
        let remote = self.board().remote_address()?;
        // Whoever comes through Tailscale can write any host, also the one of this PC. Its proxy marks each call, and nobody on this PC does.
        if FORWARDED.iter().any(|name| field(request, name).is_some()) || (!remote.is_empty() && host == remote) {
            return self.answer_device(request, &host, &remote, port);
        }
        let hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
        // Other websites open in the user's browser must not be able to use the board.
        if !hosts.contains(&host) {
            return said(no(403, "Wrong host."));
        }
        if field(request, "origin").is_some_and(|origin| !origin.is_empty() && !hosts.iter().any(|host| origin == format!("http://{host}"))) {
            return said(no(403, "Wrong origin."));
        }
        let path = url::Url::parse("http://board").and_then(|base| base.join(request.url())).map_err(|_| Error::Board("Invalid URL".into()))?.path().to_string();
        // Browsers share cookies between ports, so each board has its own name for it. Pages from before that have the plain one.
        let cookies = field(request, "cookie").unwrap_or_default();
        let is_leader = [format!("board-{port}="), "board=".into()].iter().any(|name| {
            let value = cookies.split("; ").filter_map(|one| one.strip_prefix(name.as_str())).map(|value| value.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-')).next().unwrap_or("")).find(|value| !value.is_empty());
            same(value.unwrap_or(""), &self.options.leader_key)
        });

        if *request.method() == Method::Get {
            if let Some((_, body, kind)) = PAGES.iter().find(|(known, ..)| *known == path) {
                return Ok(Answer::Page(body, kind));
            }
            if path == "/leader/events" {
                return if is_leader { Ok(Answer::Stream(Who::Here)) } else { said(no(401, "Not found.")) };
            }
            return said(no(404, "Not found."));
        }
        if *request.method() != Method::Post {
            return said(no(405, "Use POST."));
        }

        let mut parts = path.split('/').skip(1);
        let (scope, action) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let Some(input) = read_input(request, action)? else { return said(no(413, "Too long.")) };

        if path == "/leader/login" {
            if !same(&input.words("key"), &self.options.leader_key) {
                return said(no(401, "Wrong key."));
            }
            let cookie = format!("board-{port}={}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000", self.options.leader_key);
            return said((200, json!({ "ok": true }), vec![("set-cookie", cookie)]));
        }
        match scope {
            "leader" if !is_leader => said(no(401, "Open the board with the link that `agent-comms open` prints.")),
            "leader" if action == "terminal" => Ok(Answer::Terminal(self.open_terminal(&input, false)?)),
            "leader" => said(match self.leader(action, &input)? {
                None => no(404, "Unknown action."),
                Some(Value::Null) => (200, json!({}), vec![]),
                Some(done) => (200, done, vec![]),
            }),
            "agent" => said(self.for_agent(action, &input, request, None)?),
            _ => said(no(404, "Not found.")),
        }
    }
    /// A call from another device of the leader, through Tailscale. Only its own login counts there, never the key of the leader, and agents cannot come this way.
    fn answer_device(self: &Arc<Self>, request: &mut Request, host: &str, remote: &str, port: u16) -> Res<Answer> {
        let said = |said: Said| Ok(Answer::Said(said));
        // Funnel would put the board on the internet.
        if remote.is_empty() || host != remote || field(request, "x-forwarded-proto").as_deref() != Some("https") || field(request, "tailscale-funnel-request").is_some() {
            return said(no(403, "Wrong host."));
        }
        // The folder name is the login here: the sandbox keeps the cookie away from the page.
        if *request.method() == Method::Get && let Some((secret, path)) = request.url().strip_prefix("/play/").and_then(|rest| rest.split_once('/')) {
            let opened = self.plays.lock().get(secret).cloned();
            return Ok(Answer::Built(match (opened, &self.options.result_files) {
                (Some((who, id)), Some(files)) if !self.is_gone(&who) => files(&id, &format!("/{path}")),
                _ => (404, b"This is not open any more. Press \"Playtest it\" on the board again.".to_vec(), "text/plain; charset=utf-8".into()),
            }));
        }
        let origin = field(request, "origin").filter(|origin| !origin.is_empty());
        if origin.as_ref().is_some_and(|origin| origin.to_lowercase() != format!("https://{remote}")) {
            return said(no(403, "Wrong origin."));
        }
        let path = request.url().split(['?', '#']).next().unwrap_or("").to_string();
        // Browsers take a cookie with this name only over https, for this very address and all of it.
        let cookie = format!("__Host-board-{port}");
        let who = || -> Res<Option<Who>> {
            let cookies = field(request, "cookie").unwrap_or_default();
            let token = cookies.split("; ").filter_map(|one| one.split_once('=')).find(|(name, _)| *name == cookie).map_or("", |(_, value)| value);
            Ok(self.board().device(token)?.map(|(id, name)| Who::Device(id, name)))
        };
        if *request.method() == Method::Get {
            if let Some((_, body, kind)) = PAGES.iter().find(|(known, ..)| *known == path) {
                return Ok(Answer::Page(body, kind));
            }
            return match (path.as_str(), who()?) {
                ("/leader/events", Some(who)) => Ok(Answer::Stream(who)),
                ("/leader/events", None) => said(no(401, SIGN_IN)),
                _ => said(no(404, "Not found.")),
            };
        }
        if *request.method() != Method::Post {
            return said(no(405, "Use POST."));
        }
        if origin.is_none() {
            return said(no(403, "Wrong origin."));
        }
        let Some(action) = path.strip_prefix("/leader/") else { return said(no(404, "Not found.")) };
        let who = who()?;
        if action == "device_login" {
            let Some(input) = read_input(request, action)? else { return said(no(413, "Too long.")) };
            let token = self.board().add_device(&input)?;
            let cookie = format!("{cookie}={token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000");
            return said((200, json!({ "ok": true }), vec![("set-cookie", cookie)]));
        }
        // Before anything of the body is read.
        let Some(Who::Device(id, name)) = who else { return said(no(401, SIGN_IN)) };
        if ONLY_HERE.contains(&action) {
            return said(no(403, "This works only on the PC of the board."));
        }
        let Some(input) = read_input(request, action)? else { return said(no(413, "Too long.")) };
        if action == "terminal" {
            return Ok(Answer::Terminal(self.open_terminal(&input, true)?));
        }
        let done = if action == "state" {
            let mut now = self.state()?;
            now["remote"] = json!({ "device": name });
            Some(if input.truthy("have") { changes(now, input.at("have")) } else { now })
        } else {
            let done = self.leader(action, &input)?;
            // That address is only for the PC of the board.
            match done.as_ref().filter(|_| action == "result_open").and_then(|done| re!(r"^http://(t-\d+)\.localhost:\d+/(.*)$").captures(done["url"].as_str()?)) {
                Some(found) => {
                    let secret: String = crate::secret::random::<16>()?.iter().map(|byte| format!("{byte:02x}")).collect();
                    self.plays.lock().insert(secret.clone(), (Who::Device(id, name), found[1].to_string()));
                    Some(json!({ "url": format!("/play/{secret}/{}", &found[2]) }))
                }
                None => done,
            }
        };
        said(match done {
            None => no(404, "Unknown action."),
            Some(Value::Null) => (200, json!({}), vec![]),
            Some(done) => (200, done, vec![]),
        })
    }
    fn is_gone(&self, who: &Who) -> bool {
        let Who::Device(id, _) = who else { return false };
        let board = self.board();
        board.remote_address().is_ok_and(|address| address.is_empty()) || board.devices().is_ok_and(|all| !all.iter().any(|one| one["id"] == *id))
    }
    /// `from` is the VM the call came from, or None for this PC.
    fn for_agent(self: &Arc<Self>, action: &str, input: &Value, request: &Request, from: Option<&str>) -> Res<Said> {
        let once = field(request, "x-once").filter(|once| re!(r"^[\w:-]{8,90}$").is_match(once));
        let Some(once) = once else { return self.do_for_agent(action, input, request, from) };
        // Whoever sends it is part of the name, so nobody gets the answer of somebody else.
        let once = format!("{once} {}", field(request, "authorization").unwrap_or_default());
        while !self.doing.lock().insert(once.clone()) {
            thread::sleep(Duration::from_millis(100));
        }
        let _doing = Change(&self.doing, &once);
        if let Some(body) = self.board().done_once(&once)? {
            return Ok((200, body, vec![]));
        }
        let said = self.do_for_agent(action, input, request, from)?;
        if said.0 == 200 {
            self.board().note_once(&once, &said.1)?;
        }
        Ok(said)
    }
    fn do_for_agent(self: &Arc<Self>, action: &str, input: &Value, request: &Request, from: Option<&str>) -> Res<Said> {
        if action == "join" {
            return Ok((200, self.board().join(input, from)?, vec![]));
        }
        let bearer = field(request, "authorization").unwrap_or_default();
        let token = re!(r"^Bearer ([\w-]+)$").captures(&bearer).map(|found| found[1].to_string()).unwrap_or_default();
        let actor = self.board().login(&token, from);
        let corrected;
        let done = match actor {
            Ok(actor) => {
                let (input, names) = self.board().right_names(input)?;
                corrected = names;
                (self.agent(action, &actor, &input)?, actor)
            }
            // Whether there is such an action matters more than who asks.
            Err(_) if !AGENT_ACTIONS.contains(&action) => return Ok(no(404, "Unknown action.")),
            Err(error) => return Err(error),
        };
        let (Some(result), actor) = done else { return Ok(no(404, "Unknown action.")) };
        let mut body = json!({ "result": result });
        // Every answer says whether something is waiting, so a busy agent finds out early.
        let waiting = self.board().waiting(&actor.name)?;
        let paused = self.options.agents.as_ref().and_then(|agents| agents.pause_note(&actor.name));
        let leaves = self.board().leave_note(&actor.name)?;
        let mut notices: Vec<String> = paused.or(leaves).or_else(|| (waiting > 0).then(|| format!("You have {waiting} new board item(s). Run inbox."))).into_iter().collect();
        if !corrected.is_empty() {
            notices.push(format!("A name was corrected: {}.", corrected.join(", ")));
        }
        if !notices.is_empty() {
            body["notice"] = notices.join(" ").into();
        }
        Ok((200, body, vec![]))
    }
    /// An agent wants to reach GitHub. Only the board has its key.
    fn to_github(self: &Arc<Self>, mut request: Request, path: &str, vm: &str) {
        let (door, path) = path.split_once('/').unwrap_or((path, ""));
        if door.is_empty() && field(&request, "authorization").is_none() {
            // An older git sends its login only when it is asked for it.
            let _ = io::copy(request.as_reader(), &mut io::sink());
            let _ = request.respond(Response::from_string("Who are you?").with_status_code(401).with_header(header("www-authenticate", "Basic realm=\"board\"")));
            return;
        }
        let mut answer = || -> Res<Reply> {
            if field(&request, "origin").is_some_and(|origin| !origin.is_empty()) {
                refuse!("Not found.");
            }
            let login = field(&request, "authorization").unwrap_or_default();
            let (user, token) = match login.split_once(' ') {
                Some(("Basic", both)) => base64::Engine::decode(&base64::prelude::BASE64_STANDARD, both).ok().and_then(|both| String::from_utf8(both).ok()).and_then(|both| both.split_once(':').map(|(user, token)| (user.to_string(), token.to_string()))).unwrap_or_default(),
                Some(("Bearer" | "token", token)) => (String::new(), token.to_string()),
                _ => Default::default(),
            };
            let actor = if user == "board" { self.board().owner_of(&token, Some(vm))? } else { self.board().login(&token, Some(vm))? };
            let key_for = |repo: &str| -> Res<String> {
                let sealed = self.board().github_key(&actor.name, repo)?;
                let Some(sealed) = sealed else { refuse!("You have no GitHub key{}.", if repo.is_empty() { String::new() } else { format!(" for {repo}") }) };
                unseal(&sealed)
            };
            let headers = PASSED.iter().filter_map(|name| Some((*name, field(&request, name)?))).collect();
            let mut call = Call { github: self.options.github.as_ref().unwrap_or(&GITHUB), board: &self.board, actor: actor.clone(), key: String::new(), key_for: &key_for, method: request.method().to_string(), path: path.into(), headers };
            match door {
                "" => call.git(request.as_reader()),
                "-api" => call.api(false, request.as_reader()),
                "-uploads" => call.api(true, request.as_reader()),
                _ => refuse!("Not found."),
            }
        };
        let words = match answer() {
            Ok(Reply::Flow(flow)) => return flow_back(request, flow),
            Ok(Reply::Git(said)) => {
                let _ = request.respond(Response::from_data(said).with_header(header("content-type", "application/x-git-receive-pack-result")).with_header(header("cache-control", "no-cache")));
                return;
            }
            Ok(Reply::No(words)) => words,
            Err(error) => error.to_string(),
        };
        let _ = io::copy(request.as_reader(), &mut io::sink());
        if door.is_empty() {
            let _ = request.respond(Response::from_string(words).with_status_code(403));
        } else {
            send(request, (403, no_json(&words), vec![]));
        }
    }
    /// What a VM sees of the board: the agents' actions, and nothing of the leader's.
    fn handle_vm(self: &Arc<Self>, mut request: Request, vm: &str) {
        if let Some(path) = request.url().strip_prefix("/github").map(String::from) {
            return self.to_github(request, &path, vm);
        }
        let mut answer = || -> Res<Said> {
            let url = request.url().to_string();
            let mut parts = url.split('/').skip(1);
            let (scope, action) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
            if *request.method() != Method::Post || scope != "agent" || field(&request, "origin").is_some_and(|origin| !origin.is_empty()) {
                return Ok(no(404, "Not found."));
            }
            match read_input(&mut request, action)? {
                Some(input) => self.for_agent(action, &input, &request, Some(vm)),
                None => Ok(no(413, "Too long.")),
            }
        };
        let said = answer().unwrap_or_else(|error| wrong(&error));
        send(request, said);
    }
}
/// What a proxy adds to a call.
const FORWARDED: [&str; 5] = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "tailscale-funnel-request"];
const SIGN_IN: &str = "Sign in with a code from the PC of the board.";
const AGENT_ACTIONS: [&str; 47] = [
    "trouble", "me", "inbox", "save", "pull", "note", "setup", "post", "read", "search", "tasks", "finished", "task_create", "issue", "task_update", "ask", "task_edit", "task_log", "task_mentions", "raise", "stop_asking", "step", "tick", "need", "report", "reply", "met",
    "roles", "role_make", "projects", "project_save", "milestone", "test_release", "testing", "project_text", "files", "file_read", "file_save", "file_move", "file_delete", "attach", "channel", "duty", "new_vm", "check", "restart", "seat",
];
enum Answer {
    Said(Said),
    Page(&'static [u8], &'static str),
    Built(crate::results::Shows),
    Stream(Who),
    Terminal(Terminal),
}
/// What the agents and the sign-ins say of a member, for the page.
#[derive(Default)]
struct Glance {
    chooses: bool,
    agent: Value,
    access: Value,
}
fn is_empty(words: &Option<String>) -> bool {
    words.as_deref().unwrap_or("").is_empty()
}
fn field(request: &Request, name: &'static str) -> Option<String> {
    request.headers().iter().find(|header| header.field.equiv(name)).map(|header| header.value.to_string())
}
/// What may go along to GitHub.
pub const PASSED: [&str; 9] = ["accept", "content-type", "content-encoding", "git-protocol", "x-github-api-version", "if-none-match", "if-modified-since", "range", "graphql-features"];
/// Hands an answer on while it still comes.
pub fn flow_back(request: Request, flow: Flow) {
    let left_out = ["connection", "transfer-encoding", "content-length", "content-encoding", "set-cookie", "keep-alive"];
    let headers = flow.headers.iter().filter(|(name, _)| !left_out.contains(&name.to_lowercase().as_str())).filter_map(|(name, value)| tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()).ok()).collect();
    let length = flow.headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("content-length")).and_then(|(_, value)| value.parse().ok());
    let _ = request.respond(Response::new(flow.status.into(), headers, flow.body, length, None));
}
/// The JSON object in a request, or None when it is too long.
fn read_input(request: &mut Request, action: &str) -> Res<Option<Value>> {
    let most = if action == "file_save" { MAX_FILE_BODY } else { MAX_BODY };
    let mut body = Vec::new();
    request.as_reader().take(most as u64 + 1).read_to_end(&mut body)?;
    if body.len() > most {
        return Ok(None);
    }
    let input: Value = if body.is_empty() { json!({}) } else { serde_json::from_str(&String::from_utf8_lossy(&body)).map_err(|error| Error::Board(format!("This is no JSON: {error}")))? };
    if !input.is_object() {
        refuse!("Send a JSON object.");
    }
    Ok(Some(input))
}
fn wrong(error: &Error) -> Said {
    match error {
        Error::Board(words) => no(400, words),
        Error::Other(words) => {
            eprintln!("{words}");
            no(500, "The board had an internal error. See its log.")
        }
    }
}
fn send(request: Request, (status, body, more): Said) {
    let mut answer = Response::from_data(body.to_string()).with_status_code(status).with_header(header("content-type", "application/json")).with_header(header("cache-control", "no-store"));
    for (key, value) in more {
        answer.add_header(header(key, &value));
    }
    let _ = request.respond(answer);
}

/// Why the board could not take its port.
#[derive(Debug)]
pub enum NoPort {
    /// Another program has it, most likely this board.
    InUse,
    Other(String),
}
fn open(port: u16, work: impl Fn(Request) + Send + Sync + 'static) -> Result<(Arc<Server>, u16), NoPort> {
    let server = Server::http(("127.0.0.1", port)).map_err(|error| match error.downcast_ref::<std::io::Error>() {
        Some(error) if error.kind() == std::io::ErrorKind::AddrInUse => NoPort::InUse,
        _ => NoPort::Other(error.to_string()),
    })?;
    let server = Arc::new(server);
    let port = server.server_addr().to_ip().map_or(port, |at| at.port());
    let (listener, work) = (server.clone(), Arc::new(work));
    thread::spawn(move || {
        while let Ok(request) = listener.recv() {
            let work = work.clone();
            thread::spawn(move || work(request));
        }
    });
    Ok((server, port))
}

pub struct Running {
    pub port: u16,
    hub: Arc<Hub>,
    server: Arc<Server>,
    _heartbeat: Timer,
    _changes: Timer,
}
impl Running {
    /// The door for one VM. Its port is what tells that VM's calls apart from all others.
    pub fn open_port(&self, vm: &str) -> Res<u16> {
        let mut doors = self.hub.doors.lock();
        if let Some((_, port)) = doors.get(vm) {
            return Ok(*port);
        }
        let (hub, name) = (self.hub.clone(), vm.to_string());
        let (door, port) = open(0, move |request| hub.handle_vm(request, &name)).map_err(|error| Error::Other(format!("{error:?}")))?;
        doors.insert(vm.into(), (door, port));
        Ok(port)
    }
    pub fn close(&self) {
        self.hub.streams.0.lock().clear();
        self.server.unblock();
        for (door, _) in self.hub.doors.lock().values() {
            door.unblock();
        }
    }
}
fn next_programs(hub: &std::sync::Weak<Hub>) {
    if let Some(Err(error)) = hub.upgrade().map(|hub| hub.next_programs()) {
        eprintln!("server: {error}");
    }
    // Pushing and making a place take a while, and nothing else waits for that.
    let hub = hub.clone();
    thread::spawn(move || next_moves(&hub));
}
fn next_moves(hub: &std::sync::Weak<Hub>) {
    if let Some(Err(error)) = hub.upgrade().map(|hub| hub.next_moves()) {
        eprintln!("server: {error}");
    }
}
pub fn start_server(board: Arc<Shared>, options: ServerOptions) -> Result<Running, NoPort> {
    let streams = Arc::new(Streams::default());
    let changed = || {
        let streams = streams.clone();
        move || streams.changed()
    };
    board.lock().on_change(changed());
    if let Some(machines) = &options.machines {
        machines.on_change(Box::new(changed()));
    }
    if let Some(usage) = &options.usage {
        usage.on_change(changed());
    }
    if let Some(sign_ins) = &options.sign_ins {
        sign_ins.on_change(Box::new(changed()));
    }
    if let Some(viewer) = &options.viewer {
        viewer.on_change(Box::new(changed()));
    }
    let port = options.port;
    let hub = Arc::new(Hub { board, options, streams: streams.clone(), page: page_version(), port: OnceLock::new(), doors: Mutex::default(), plays: Mutex::default(), doing: Mutex::default(), updating: Mutex::default(), load: Arc::default(), changing: Mutex::default(), moving: Mutex::default() });
    if hub.options.measure {
        let weak = Arc::downgrade(&hub);
        hub.load.start(move || {
            let vms = weak.upgrade().and_then(|hub| hub.board().vms().ok()).unwrap_or_default();
            vms.into_iter().map(|vm| (vm.name, vm.memory as f64 * 1_073_741_824.0)).collect()
        });
    }
    if let Some(agents) = &hub.options.agents {
        let (streams, weak) = (streams.clone(), Arc::downgrade(&hub));
        agents.on_output(Box::new(move |seat| {
            let Some(agents) = weak.upgrade().and_then(|hub| hub.options.agents.clone()) else { return };
            let of = agents.of(seat);
            // Later, so that the end of the turn is written down first.
            if of["state"] == "idle" || of["state"] == "off" {
                let weak = weak.clone();
                later(Duration::from_millis(500), move || next_programs(&weak));
            }
            streams.send(&format!("event: agent\ndata: {}\n\n", json!({ "seat": seat, "state": of["state"], "since": of["since"], "doing": of["doing"] })));
        }));
    }
    let answers = hub.clone();
    let (server, port) = open(port, move |request| answers.handle(request))?;
    let _ = hub.port.set(port);
    // Whoever found this PC full moves in as soon as there is room.
    let waits = Arc::downgrade(&hub);
    let heartbeat = every(Duration::from_secs(25), Duration::from_secs(25), move || {
        let Some(hub) = waits.upgrade() else { return };
        let Some(machines) = &hub.options.machines else { return };
        let seats = hub.board().seats().unwrap_or_default();
        let full = |job: &Value| *job.at("action") == "add" && re!(r"^There are already \d+ agent VMs").is_match(&job.words("error")) && seats.iter().any(|s| job["seat"] == s.name.as_str() && s.vm.is_none());
        if let Some(next) = machines.jobs().iter().find(|job| full(job))
            && machines.room() > 0
        {
            let _ = hub.leader("vm", &json!({ "action": "again", "id": next["id"] }));
        }
    });
    let weak = Arc::downgrade(&hub);
    let changes = every(Duration::from_secs(15), Duration::from_secs(15), move || next_programs(&weak));
    Ok(Running { port, hub, server, _heartbeat: heartbeat, _changes: changes })
}
