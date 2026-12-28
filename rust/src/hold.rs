//! Keeps the program of an agent running in its VM, whatever happens to the board. The holder starts the program, speaks its language (program.rs),
//! and talks to the board in one language that is the same for every program. The board comes and goes. It only asks where the agent is, and what it missed.
//!
//! One JSON object on each line. From the holder:
//! - { hello }: the first line of a connection. It says where the agent is: see `Held::hello`.
//! - { n, update }: something that the agent did, as program.rs describes it.
//! - { n, turn, stopReason | error, signed_out?, away?, died? }: the turn of this prompt has ended.
//! - { n, gone }: the program has ended, and why.
//! - { re, result | error, signed_out? }: the answer to a call.
//!
//! Before its hello, the connection says { build }: the program file that is in the VM now. What has an `n` is kept, and said again to the next connection, until the board says { ack: n }. From the board:
//! - { id, call, params }: a call of program.rs, or "start" { program, folder, session, fresh }, or "plan".
//! - { ready: { folder } }: the conversation is open. What the program said before was its history.
//! - { prompt: { id, session, prompt } }: a turn. One with an id that the holder had already does nothing.
//! - { cancel }, { ack }, { end }: stops the turn, has handled everything up to a number, ends the program.
//! - { restarting }: the board goes away for a moment. Without it, the board broke off.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde_json::{Map, Value, json};

use crate::away::{Board, HOLD, Kept, Place};
#[cfg(unix)]
use crate::away::{ONCE, STILL_AWAY};
use crate::error::{Error, Res};
use crate::exec;
use crate::js::{Fields, string, trim, truthy};
use crate::program::{Answer, Asked, ProgramId, Start, Talk, Wrong};
use crate::programs::program;

/// A turn that runs without the board for this long is stopped, so that nobody works for hours without anyone who sees it.
pub const ALONE: Duration = Duration::from_secs(15 * 60);

pub type Reads = Box<dyn Read + Send>;
pub type Writes = Box<dyn Write + Send>;

/// Writes lines from a thread of its own, so that a connection that hangs holds up nobody.
struct Out(Sender<String>);
impl Out {
    fn new(mut to: Writes) -> Out {
        let (tell, heard) = channel::<String>();
        thread::spawn(move || {
            for line in heard {
                if to.write_all(line.as_bytes()).and_then(|()| to.flush()).is_err() {
                    return;
                }
            }
        });
        Out(tell)
    }
    fn say(&self, message: &Value) {
        let _ = self.0.send(format!("{message}\n"));
    }
}
/// Reads lines until the other side is gone. A line that is no JSON is not for us, such as a greeting of the system.
fn each_line(from: Reads, mut heard: impl FnMut(Value)) {
    let mut from = BufReader::new(from);
    let mut line = Vec::new();
    while from.read_until(b'\n', &mut line).is_ok_and(|size| size > 0) {
        if let Ok(message) = serde_json::from_slice(&line) {
            heard(message);
        }
        line.clear();
    }
}
fn answered(id: &Value, answer: Answer) -> Value {
    match answer {
        Ok(result) => json!({ "re": id, "result": result }),
        Err(wrong) => json!({ "re": id, "error": wrong.message, "signed_out": wrong.signed_out }),
    }
}

/// How the holder starts things. The tests put their own in here.
pub struct Ways {
    pub command: Box<dyn Fn(ProgramId, &Start) -> Command + Send + Sync>,
    /// Runs a command of the agent that was kept.
    pub again: Box<dyn Fn(&Kept) -> (i32, String) + Send + Sync>,
    pub alone: Duration,
}
#[derive(Default)]
struct Held {
    /// Which holder this is. The board goes on only with the one that it knows.
    id: String,
    /// Which program file it runs from, so that the board notices an older one.
    build: String,
    talk: Option<Arc<dyn Talk>>,
    pid: u32,
    started: bool,
    ready: bool,
    folder: String,
    session: String,
    options: Value,
    used: Value,
    size: Value,
    /// The steps that run now, and their titles.
    running: Map<String, Value>,
    turn: String,
    last: String,
    /// The turn was stopped before the program had it.
    cancelled: bool,
    /// It worked without the board in this turn.
    away: bool,
    out: i64,
    kept: VecDeque<(i64, Value)>,
    died: bool,
    gone: bool,
    over: bool,
    board: Option<(u64, Out)>,
    connections: u64,
    lost: Option<Instant>,
    sending: bool,
}
impl Held {
    fn hello(&self) -> Value {
        json!({ "hello": {
            "holder": self.id, "build": self.build, "started": self.started, "ready": self.ready, "gone": self.gone, "folder": self.folder, "session": self.session,
            "options": self.options, "used": self.used, "size": self.size, "running": self.running, "turn": self.turn, "last": self.last, "out": self.out,
        } })
    }
    fn say(&self, message: &Value) {
        if let Some((_, board)) = &self.board {
            board.say(message);
        }
    }
    fn push(&mut self, mut message: Value) {
        self.out += 1;
        message["n"] = self.out.into();
        self.say(&message);
        self.kept.push_back((self.out, message));
    }
}
pub struct Holder {
    me: Weak<Holder>,
    place: Place,
    ways: Ways,
    held: Mutex<Held>,
    changed: Condvar,
}
impl Holder {
    pub fn new(place: Place, build: &str, ways: Ways) -> Res<Arc<Holder>> {
        place.say(Board::Away)?;
        // What became of the kept commands stays: the agent did not hear it from the holder before this one.
        place.asked();
        let id = crate::cli::new_key()?;
        let holder = Arc::new_cyclic(|me| Holder { me: me.clone(), place, ways, held: Mutex::new(Held { id, build: build.into(), ..Held::default() }), changed: Condvar::new() });
        let watched = holder.me.clone();
        let look = holder.ways.alone.min(Duration::from_secs(5));
        thread::spawn(move || {
            while let Some(holder) = watched.upgrade() {
                holder.not_alone();
                drop(holder);
                thread::sleep(look);
            }
        });
        Ok(holder)
    }
    fn me(&self) -> Arc<Holder> {
        self.me.upgrade().unwrap()
    }
    /// A new connection. The newest counts: the one before it is gone, or hangs.
    pub fn connect(&self, from: Reads, to: Writes) {
        let me = self.me();
        let number = {
            let mut held = self.held.lock();
            held.connections += 1;
            let number = held.connections;
            let board = Out::new(to);
            board.say(&held.hello());
            held.kept.iter().for_each(|(_, message)| board.say(message));
            held.board = Some((number, board));
            held.lost = None;
            // Commands that went without an answer count for this turn only until the board is back.
            held.away |= self.place.asked();
            let _ = self.place.say(Board::Here);
            number
        };
        self.send_kept();
        thread::spawn(move || {
            each_line(from, |message| me.heard(number, &message));
            let mut held = me.held.lock();
            if held.board.as_ref().is_some_and(|(at, _)| *at == number) {
                held.board = None;
                held.lost = Some(Instant::now());
                if me.place.board() == Board::Here {
                    let _ = me.place.say(Board::Away);
                }
            }
        });
    }
    /// Waits until the program has ended and the board knows it.
    pub fn wait(&self) {
        let mut held = self.held.lock();
        while !held.over {
            self.changed.wait(&mut held);
        }
    }

    fn heard(&self, number: u64, message: &Value) {
        if self.held.lock().board.as_ref().is_none_or(|(at, _)| *at != number) {
            return;
        }
        if let Some(at) = message["ack"].as_i64() {
            let mut held = self.held.lock();
            while held.kept.front().is_some_and(|(n, _)| *n <= at) {
                held.kept.pop_front();
            }
            if held.gone && held.kept.is_empty() {
                self.finish(&mut held);
            }
        } else if message.has("call") {
            let (me, message) = (self.me(), message.clone());
            thread::spawn(move || {
                let answer = me.call(&message.words("call"), &message["params"]);
                me.held.lock().say(&answered(&message["id"], answer));
            });
        } else if message.has("ready") {
            let mut held = self.held.lock();
            held.ready = true;
            held.folder = message["ready"].words("folder");
        } else if message.has("prompt") {
            self.prompt(&message["prompt"]);
        } else if message.has("cancel") {
            self.cancel();
        } else if message.has("restarting") {
            let _ = self.place.say(Board::Restarting);
        } else if message.has("end") {
            let mut held = self.held.lock();
            stop(held.pid);
            self.finish(&mut held);
        }
    }
    fn finish(&self, held: &mut Held) {
        // Nobody finds this one any more, so the next connection gets a new holder.
        let _ = std::fs::remove_file(self.place.door());
        held.over = true;
        held.board = None;
        self.changed.notify_all();
    }
    fn call(&self, method: &str, params: &Value) -> Answer {
        if method == "start" {
            return self.start(params).map(|()| json!({})).map_err(|error| Wrong::new(error.to_string()));
        }
        let Some(talk) = self.held.lock().talk.clone() else { return Err(Wrong::new("It has not been started.")) };
        if method == "plan" {
            return talk.plan().unwrap_or(Ok(Value::Null));
        }
        let limit = Duration::from_secs(match method {
            "initialize" => 60,
            "session/new" | "session/resume" => 90,
            _ => 30,
        });
        let answer = talk.request(method, params, Some(limit))?;
        let mut held = self.held.lock();
        match method {
            "session/new" => held.session = answer.words("sessionId"),
            "session/resume" => held.session = params.words("sessionId"),
            _ => {}
        }
        if answer["configOptions"].is_array() {
            held.options = answer["configOptions"].clone();
        }
        Ok(answer)
    }
    fn start(&self, params: &Value) -> Res<()> {
        let id = ProgramId::of(&params.words("program")).ok_or_else(|| Error::Other(format!("There is no program {}.", params.string("program"))))?;
        let start = Start { folder: params.words("folder"), session: params["session"].as_str().map(Into::into), fresh: params.words("fresh") };
        let mut held = self.held.lock();
        if std::mem::replace(&mut held.started, true) {
            return Err(Error::Other("It runs already.".into()));
        }
        let mut command = (self.ways.command)(id, &start);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).env(HOLD, self.place.path());
        // With everything that it starts, so that all of it can be ended.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                held.gone = true;
                held.push(json!({ "gone": error.to_string() }));
                return Err(error.into());
            }
        };
        held.pid = child.id();
        let me = self.me.clone();
        let updated = Box::new(move |update| {
            if let Some(me) = me.upgrade() {
                me.update(update);
            }
        });
        let talk = (program(id).talk)(Box::new(child.stdin.take().unwrap()), start, updated);
        held.talk = Some(talk.clone());
        let me = self.me();
        thread::spawn(move || me.follow(child, &*talk));
        Ok(())
    }
    /// Reads what the program says until it ends.
    fn follow(&self, mut child: Child, talk: &dyn Talk) {
        let (out, mut wrong) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let error = Arc::new(Mutex::new(Vec::new()));
        let noted = error.clone();
        thread::spawn(move || {
            let mut part = [0; 4096];
            while let Ok(size @ 1..) = wrong.read(&mut part) {
                let mut all = noted.lock();
                all.extend_from_slice(&part[..size]);
                let extra = all.len().saturating_sub(2000);
                all.drain(..extra);
            }
        });
        let mut out = BufReader::new(out);
        let mut line = Vec::new();
        while out.read_until(b'\n', &mut line).is_ok_and(|size| size > 0) {
            talk.read(crate::js::trim_end(&String::from_utf8_lossy(&line)));
            line.clear();
        }
        let _ = child.wait();
        // What it wrote last can still be on its way.
        thread::sleep(Duration::from_millis(50));
        let words = String::from_utf8_lossy(&error.lock()).into_owned();
        let why = trim(&words).lines().last().filter(|line| !line.is_empty()).unwrap_or("The agent's program ended.").to_string();
        self.held.lock().died = true;
        talk.fail(&why);
        let mut held = self.held.lock();
        // First the end of its turn, then its own.
        let until = Instant::now() + Duration::from_secs(5);
        while !held.turn.is_empty() && !self.changed.wait_until(&mut held, until).timed_out() {}
        held.gone = true;
        held.push(json!({ "gone": why }));
    }
    fn update(&self, update: Value) {
        let mut held = self.held.lock();
        match update["sessionUpdate"].as_str() {
            Some("usage_update") => {
                held.used = update["used"].clone();
                held.size = update["size"].clone();
            }
            // A program repeats its history while a conversation opens.
            _ if !held.ready => return,
            Some("config_option_update") => held.options = update["configOptions"].clone(),
            Some("tool_call" | "tool_call_update") => {
                let id = update.words("toolCallId");
                if update["status"] == "completed" || update["status"] == "failed" {
                    held.running.shift_remove(&id);
                } else if truthy(&update["title"]) || !held.running.contains_key(&id) {
                    held.running.insert(id, update.words("title").into());
                }
            }
            _ => {}
        }
        held.push(json!({ "update": update }));
    }
    fn prompt(&self, prompt: &Value) {
        let id = prompt.words("id");
        let talk = {
            let mut held = self.held.lock();
            let Some(talk) = held.talk.clone() else { return };
            if held.turn == id || held.last == id || !held.turn.is_empty() {
                return;
            }
            held.turn = id.clone();
            held.cancelled = false;
            held.away = false;
            held.running.clear();
            talk
        };
        let (me, prompt) = (self.me(), prompt.clone());
        thread::spawn(move || {
            // What it ran while the board was away is done first, and it hears how that went.
            let cancelled = {
                let mut held = me.held.lock();
                while held.sending {
                    me.changed.wait(&mut held);
                }
                me.place.asked();
                held.cancelled
            };
            let mut parts = prompt["prompt"].as_array().cloned().unwrap_or_default();
            let answer = if cancelled {
                Ok(json!({ "stopReason": "cancelled" }))
            } else {
                if let Some(words) = me.place.sent() {
                    parts.push(json!({ "type": "text", "text": format!("\n\n{words}") }));
                }
                talk.request("session/prompt", &json!({ "sessionId": prompt["session"], "prompt": parts }), None)
            };
            let mut held = me.held.lock();
            held.away |= me.place.asked();
            held.last = std::mem::take(&mut held.turn);
            held.running.clear();
            let mut end = match answer {
                Ok(answer) => json!({ "turn": id, "stopReason": answer["stopReason"] }),
                Err(wrong) => json!({ "turn": id, "error": wrong.message, "signed_out": wrong.signed_out }),
            };
            end["away"] = held.away.into();
            // Its program ended, and took the turn with it.
            end["died"] = held.died.into();
            held.push(end);
            me.changed.notify_all();
        });
    }
    fn cancel(&self) {
        let (talk, session) = {
            let mut held = self.held.lock();
            held.cancelled = true;
            (held.talk.clone(), held.session.clone())
        };
        if let Some(talk) = talk {
            talk.cancel(&session);
        }
    }
    fn not_alone(&self) {
        let stop = {
            let mut held = self.held.lock();
            let alone = !held.turn.is_empty() && held.lost.is_some_and(|since| since.elapsed() >= self.ways.alone);
            if alone {
                held.away = true;
                held.lost = Some(Instant::now());
            }
            alone
        };
        if stop {
            self.cancel();
        }
    }
    /// Sends the commands that were kept while the board was away.
    fn send_kept(&self) {
        if !self.place.holds_some() || std::mem::replace(&mut self.held.lock().sending, true) {
            return;
        }
        let me = self.me();
        thread::spawn(move || {
            me.place.send(&*me.ways.again);
            me.held.lock().sending = false;
            me.changed.notify_all();
        });
    }
}
/// Ends a program and what it started.
fn stop(pid: u32) {
    if pid == 0 {
        return;
    }
    let mut kill = if cfg!(windows) { exec::command("taskkill") } else { exec::command("kill") };
    if cfg!(windows) { kill.args(["/T", "/F", "/PID", &pid.to_string()]) } else { kill.args(["-TERM", "--", &format!("-{pid}")]) };
    let _ = kill.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// When a connection ends and nothing else is known about it. A holder that is just ending leaves one like this.
pub const CLOSED: &str = "The connection to the agent closed.";
/// The connection of the board to one agent, over whatever `read` and `write` are.
pub struct Way {
    pub read: Reads,
    pub write: Writes,
    /// Ends the connection. The agent's program goes on.
    pub close: Box<dyn Fn() + Send + Sync>,
    /// What went wrong with the connection itself.
    pub why: Box<dyn Fn() -> String + Send + Sync>,
}
pub struct Link {
    out: Mutex<Option<Out>>,
    asked: Asked<i64>,
    next: std::sync::atomic::AtomicI64,
    me: Weak<Link>,
    close: Box<dyn Fn() + Send + Sync>,
}
impl Link {
    /// Connects, and gives where the agent is. What it says after that goes to `heard`, once `go` is sent. When it is dropped instead, nothing does. The last thing there is { lost }.
    pub fn open(way: Way, heard: impl Fn(Value) + Send + 'static) -> Result<(Arc<Link>, Value, Sender<()>), Wrong> {
        let Way { read, write, close, why } = way;
        let link = Arc::new_cyclic(|me| Link { me: me.clone(), out: Mutex::new(Some(Out::new(write))), asked: Asked::default(), next: 1.into(), close });
        let (tell, hello) = channel::<Result<Value, String>>();
        let (go, wait): (Sender<()>, Receiver<()>) = channel();
        let me = link.clone();
        thread::spawn(move || {
            let mut wait = Some(wait);
            // Whoever connects can turn a holder down, and then its words count for nobody.
            let mut taken = false;
            let mut build = Value::Null;
            each_line(read, |message| {
                if message.has("build") {
                    build = message["build"].clone();
                } else if message.has("hello") {
                    let mut hello = message["hello"].clone();
                    // The program file that is in the VM now can be newer than the one that holds the agent.
                    hello["old"] = (!build.is_null() && build != hello["build"]).into();
                    let _ = tell.send(Ok(hello));
                } else if message.has("re") {
                    me.asked.answer(&message["re"].as_i64().unwrap_or(0), match message.get("error") {
                        Some(error) => Err(Wrong { message: string(error), signed_out: message.truthy("signed_out") }),
                        None => Ok(message["result"].clone()),
                    });
                } else {
                    if let Some(wait) = wait.take() {
                        taken = wait.recv().is_ok();
                    }
                    if taken {
                        heard(message);
                    }
                }
            });
            let words = why();
            let words = if words.is_empty() { CLOSED.to_string() } else { words };
            let _ = tell.send(Err(words.clone()));
            me.asked.fail(&words);
            if let Some(wait) = wait.take() {
                taken = wait.recv().is_ok();
            }
            if taken {
                heard(json!({ "lost": words }));
            }
        });
        match hello.recv_timeout(Duration::from_secs(60)) {
            Ok(Ok(hello)) => Ok((link, hello, go)),
            other => {
                (link.close)();
                Err(Wrong::new(match other {
                    Ok(Err(why)) => why,
                    _ => "The agent did not answer in 60 seconds.".into(),
                }))
            }
        }
    }
    pub fn say(&self, message: &Value) {
        if let Some(out) = &*self.out.lock() {
            out.say(message);
        }
    }
    /// The holder has its own limit for each call. This one is for a holder that is gone.
    pub fn call(&self, method: &str, params: &Value) -> Answer {
        let id = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let heard = self.asked.add(id);
        self.say(&json!({ "id": id, "call": method, "params": params }));
        self.asked.wait(&id, &heard, Some(Duration::from_secs(120)))
    }
    /// Lets go of the agent. Its program goes on, unless `end` was said.
    pub fn close(&self) {
        // What was said last still goes out. Then the other side sees the end of it.
        self.out.lock().take();
        let me = self.me.clone();
        crate::timer::later(Duration::from_secs(2), move || {
            if let Some(me) = me.upgrade() {
                (me.close)();
            }
        });
    }
}

/// How a program starts in a VM. The holder has the keys and the PATH already.
#[cfg(unix)]
fn command(id: ProgramId, start: &Start) -> Command {
    let mut command = exec::command("bash");
    command.args(["-c", &(program(id).command)(start)]);
    if let Some(home) = std::env::home_dir() {
        let src = home.join("src");
        if crate::re!("^[a-z0-9-]*$").is_match(&start.folder) {
            let _ = std::fs::create_dir_all(src.join(&start.folder));
        }
        command.current_dir(src);
    }
    command
}
#[cfg(unix)]
fn again(place: &Place, kept: &Kept) -> (i32, String) {
    let Ok(me) = exec::this_program() else { return (STILL_AWAY, String::new()) };
    let mut command = exec::command(&me.to_string_lossy());
    command.args(&kept.args).env(ONCE, &kept.once).env(HOLD, place.path());
    if let (None, Some(home)) = (std::env::var_os("AGENT_COMMS_HOME"), std::env::home_dir()) {
        command.env("AGENT_COMMS_HOME", home.join(".agent-comms"));
    }
    if std::path::Path::new(&kept.cwd).is_dir() {
        command.current_dir(&kept.cwd);
    }
    match exec::run(command, kept.stdin.as_deref().map(str::as_bytes), Duration::from_secs(600)) {
        Ok(out) => (0, String::from_utf8_lossy(&out).into_owned()),
        // Without a number it did not start, or did not end. The board said nothing about it, so it stays kept.
        Err(failed) => (failed.code.unwrap_or(STILL_AWAY), failed.words().to_string()),
    }
}
/// The digest of the program file that runs.
pub fn build() -> Res<String> {
    use sha2::{Digest, Sha256};
    Ok(crate::picture::hex(&Sha256::digest(std::fs::read(std::env::current_exe()?)?)))
}
/// `agent-comms hold PLACE`: holds the program of an agent until it ends.
#[cfg(unix)]
pub fn hold(place: Place) -> Res<()> {
    use std::os::unix::net::UnixListener;
    if let Some(folder) = place.path().parent() {
        std::fs::create_dir_all(folder)?;
    }
    let door = place.door();
    let build = build()?;
    // Two that start at the same moment: only one gets the door.
    let next = door.with_extension(format!("{}", std::process::id()));
    let listener = UnixListener::bind(&next)?;
    std::fs::set_permissions(&next, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    let taken = std::os::unix::net::UnixStream::connect(&door).is_ok();
    if taken {
        let _ = std::fs::remove_file(&next);
        return Ok(());
    }
    let there = place.clone();
    let holder = Holder::new(place, &build, Ways { command: Box::new(command), again: Box::new(move |kept| again(&there, kept)), alone: ALONE })?;
    std::fs::rename(&next, &door)?;
    let open = holder.clone();
    thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            if let Ok(to) = socket.try_clone() {
                open.connect(Box::new(socket), Box::new(to));
            }
        }
    });
    holder.wait();
    // The last words go out.
    thread::sleep(Duration::from_millis(200));
    Ok(())
}
/// `agent-comms attach PLACE`: connects this process to the holder, and starts one when there is none. It ends with the connection of the board, and the holder does not.
#[cfg(unix)]
pub fn attach(place: Place) -> Res<()> {
    use std::os::unix::net::UnixStream;
    println!("{}", json!({ "build": build()? }));
    let door = place.door();
    let mut socket = UnixStream::connect(&door).ok();
    if socket.is_none() {
        // A session of its own, so that the end of this one does not end it.
        let _ = Command::new("setsid").arg(exec::this_program()?).arg("hold").arg(place.path()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
        for _ in 0..200 {
            thread::sleep(Duration::from_millis(50));
            socket = UnixStream::connect(&door).ok();
            if socket.is_some() {
                break;
            }
        }
    }
    let Some(socket) = socket else { return Err(Error::Other("The agent's program could not be started in its VM.".into())) };
    let mut to = socket.try_clone()?;
    thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut to);
        std::process::exit(0);
    });
    let mut from = BufReader::new(socket);
    let mut out = std::io::stdout().lock();
    let mut part = Vec::new();
    while from.read_until(b'\n', &mut part).is_ok_and(|size| size > 0) {
        out.write_all(&part)?;
        out.flush()?;
        part.clear();
    }
    Ok(())
}
#[cfg(not(unix))]
pub fn hold(_: Place) -> Res<()> {
    Err(Error::Other("Agents run in a Linux VM.".into()))
}
#[cfg(not(unix))]
pub fn attach(_: Place) -> Res<()> {
    Err(Error::Other("Agents run in a Linux VM.".into()))
}
