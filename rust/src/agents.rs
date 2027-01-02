//! Runs one agent in each VM: src/agents.ts. Its program is started and kept by a holder in the VM (hold.rs), so it goes on when the board restarts.
//!
//! The board remembers for each agent which holder it has, the last thing that it handled, and the turn that is open. After a start it asks the holder where the agent is, and hears what it missed.
//!
//! Whoever changes something here holds the board, so one thing happens at a time. `inner` is held only for a moment, and never while the board is asked for.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant};

use base64::{Engine, prelude::BASE64_STANDARD};
use parking_lot::{Condvar, Mutex, ReentrantMutexGuard};
use serde_json::{Map, Value, json};

use crate::board::{Actor, Board, CHOICES, CodeCopy, Piece, Unfinished, account_at, plan_used_up};
use crate::error::{Error, Res};
use crate::hold::{CLOSED, Link, Way};
use crate::js::{Fields, len, slice, string, trim, truthy};
use crate::looked::Looked;
use crate::program::{ProgramId, Wrong};
use crate::programs::program;
use crate::{re, refuse};
use crate::timer::later;
use crate::waker::{Runner, Shared, State as Seen};

const CUT_IN: &str = "\n\n[agent-comms board] The leader interrupted you to say this. Act on it, then go on with what you were doing, unless this changes it.";
/// How long an agent has to save and stop by itself when work is paused. After that the board ends its turn between two commands.
pub const GRACE: Duration = Duration::from_secs(60);
/// Nobody hears when a turn ends that the board did not start. After this long without a word or a running command, it has.
pub const QUIET: Duration = Duration::from_secs(45);
/// So long after a start of the board, an agent whose turn is open counts as working, until its VM is connected again.
const FIND: Duration = Duration::from_secs(120);
const RESUME: Duration = Duration::from_secs(5 * 60);
/// When a connection breaks in the middle of a turn, the board looks for the agent again after these seconds.
const AGAIN: [u64; 6] = [1, 2, 5, 10, 30, 60];

/// Whether the program of an agent is there and may be used. Vibe always is: it needs a key instead.
pub trait Access: Send + Sync {
    /// "checking", "installing", "failed", "out" or "ready".
    fn of(&self, vm: &str, program: ProgramId) -> &'static str;
    /// The program said that nobody is signed in.
    fn lost(&self, vm: &str);
}
pub struct AlwaysThere;
impl Access for AlwaysThere {
    fn of(&self, _: &str, _: ProgramId) -> &'static str {
        "ready"
    }
    fn lost(&self, _: &str) {}
}
/// What the agents need from the rest of the board.
pub struct Needs {
    /// Connects to the holder in a VM.
    pub open: Box<dyn Fn(&str, ProgramId) -> Res<Way> + Send + Sync>,
    /// Makes sure that the VM has the right keys by then.
    pub keys: Box<dyn Fn(&str) -> Res<()> + Send + Sync>,
    /// The MCP servers for the agent in a VM.
    pub servers: Box<dyn Fn(&str) -> Res<Value> + Send + Sync>,
    pub access: Arc<dyn Access>,
    /// Reads a picture in a VM, by its path there.
    pub look: Box<dyn Fn(&str, &str) -> Res<Vec<u8>> + Send + Sync>,
    pub looked: Looked,
    pub quiet: Duration,
    pub grace: Duration,
}

#[derive(Clone, Copy, PartialEq, Default)]
enum State {
    #[default]
    Off,
    Starting,
    Idle,
    Busy,
}
impl State {
    fn words(self) -> &'static str {
        match self {
            State::Off => "off",
            State::Starting => "starting",
            State::Idle => "idle",
            State::Busy => "busy",
        }
    }
}
#[derive(Clone, Default)]
struct Status {
    state: State,
    since: i64,
    /// It stopped early because it was told to, so nothing goes on by itself.
    told_to_stop: bool,
    /// What it does in this turn, in a few words.
    doing: String,
    options: Vec<Value>,
    /// How full the agent's memory of this conversation is.
    used: f64,
    size: f64,
}
#[derive(Clone, Default)]
struct Said {
    kind: String,
    text: String,
    id: i64,
    /// It interrupted the turn before it.
    cut_in: bool,
    /// It stands in the chat already.
    shown: bool,
}
impl Said {
    fn read(one: &Value, id: i64) -> Said {
        Said { kind: one.words("kind"), text: one.words("text"), id, cut_in: one.truthy("cutIn"), shown: one.truthy("shown") }
    }
    fn json(&self) -> Value {
        json!({ "kind": self.kind, "text": self.text, "cutIn": self.cut_in, "shown": self.shown })
    }
}
/// Whether an agent is ready, for everybody who waits for that.
#[derive(Default)]
struct Ready(Mutex<Option<Result<(), Wrong>>>, Condvar);
impl Ready {
    fn tell(&self, result: Result<(), Wrong>) {
        self.0.lock().get_or_insert(result);
        self.1.notify_all();
    }
    fn wait(&self) -> Result<(), Wrong> {
        let mut known = self.0.lock();
        loop {
            if let Some(result) = &*known {
                return result.clone();
            }
            self.1.wait(&mut known);
        }
    }
}
/// It works without a message of the board: Vibe finishes a turn by itself that broke off with the process before it.
struct Own {
    last: Instant,
    running: HashSet<String>,
}
struct Live {
    number: u64,
    vm: String,
    /// Where in ~/src it works: the project of its task, or "" for ~/src itself.
    folder: String,
    /// A new conversation, because its work moved to another project. It hears so once.
    moved: bool,
    link: Option<Arc<Link>>,
    /// Counts the connections of this one, because what an earlier one still says does not count.
    connection: u64,
    session: String,
    ready: Arc<Ready>,
    opening: bool,
    /// Its program ended while it was being opened.
    gone: bool,
    /// Its key changed while it worked, so it starts again after this turn.
    stale: bool,
    /// It heard which GitHub access it has. A changed key starts a new process, so it hears of that too.
    told: bool,
    own: Option<Own>,
    /// The commands that run in this turn.
    running: HashSet<String>,
    /// The board asked it to stop early for a pause, so it has to go on afterwards.
    held: bool,
    holder: String,
    /// The last thing of the holder that is on the board.
    heard: i64,
    /// The turn that is open, as the holder gets it, with the message that it began with.
    prompt: Option<Value>,
}
struct Text {
    kind: &'static str,
    key: Option<String>,
    text: String,
    number: u64,
}
#[derive(Default)]
struct Inner {
    live: BTreeMap<String, Live>,
    status: HashMap<String, Status>,
    text: HashMap<String, Text>,
    queue: BTreeMap<String, VecDeque<Said>>,
    /// The first messages of agents that wait until their VM is up.
    briefs: BTreeMap<String, String>,
    /// Agents that are signed in to a plan of the leader, and run nothing before the leader chose a model and pressed Start. The board keeps them, also over a restart.
    choosing: Vec<String>,
    resumed: HashMap<String, Instant>,
    /// Tasks that a member took in the middle of a turn elsewhere. It finishes them in that conversation, which knows them.
    stays: HashMap<String, i64>,
    count: u64,
    /// Which pause this is. 0 when there is none.
    pausing: u64,
    overdue: bool,
    /// Work had long enough to stop, so commands are ended too.
    too_long: bool,
    stopping: bool,
}
impl Inner {
    fn next(&mut self) -> u64 {
        self.count += 1;
        self.count
    }
}
type Listener = Arc<dyn Fn(&str) + Send + Sync>;
pub struct Agents {
    me: Weak<Agents>,
    board: Arc<Shared>,
    needs: Needs,
    begun: Instant,
    inner: Mutex<Inner>,
    listeners: Mutex<Vec<Listener>>,
}

fn wrong(error: Error) -> Wrong {
    Wrong::new(error.to_string())
}
/// Nobody waits for this, so the log is all there is.
fn noted<T: Default>(result: Res<T>) -> T {
    result.unwrap_or_else(|error| {
        eprintln!("agents: {error}");
        T::default()
    })
}
/// What a model turned down: a picture or a sound. It stays in the conversation, so each later turn fails the same way.
fn refused(error: &str) -> Option<&'static str> {
    if re!(r"(?i)(valid|corrupt|unsupported|not process|not load|n.t read|not read)( the)?[ _]image|image[ _](exceeds|dimensions|is too|too)").is_match(error) {
        Some("picture")
    } else if re!(r"(?i)(valid|corrupt|unsupported|not process|not load|n.t read|not read)( the)?[ _]audio|audio[ _](exceeds|is too|too)").is_match(error) {
        Some("sound")
    } else {
        None
    }
}
fn cut(text: &str, max: usize) -> String {
    let all = len(text);
    if all > max { format!("{}\n[Shortened here: {} more characters. The agent got all of them.]", slice(text, 0, max), all - max) } else { text.into() }
}
/// What a step was asked to do, without what its title says already.
fn asked(input: &Value) -> String {
    match input {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Object(all) if all.contains_key("command") => String::new(),
        Value::Object(all) => all.iter().filter(|(name, _)| !["path", "file_path"].contains(&name.as_str())).map(|(name, value)| format!("{name}: {}", string(value))).collect::<Vec<_>>().join("\n"),
        other => other.to_string(),
    }
}
/// The picture that a finished step looked at, when only its path is known.
fn seen(title: &str, result: &str) -> Option<String> {
    let path = serde_json::Deserializer::from_str(result).into_iter::<Value>().next().and_then(Result::ok).filter(|all| all["content"].as_str().is_some_and(|words| words.starts_with("Image file ("))).map(|all| all.words("path"));
    path.or_else(|| re!(r"(?i)^Looked at (/.+\.(?:png|jpe?g|gif|webp))$").captures(title).map(|found| found[1].into())).filter(|path| !path.contains('\n'))
}
/// Vibe reports results as JSON. People want what a command printed, what stood in a file, or what was done.
fn printed(text: String) -> String {
    if !text.starts_with('{') {
        return text;
    }
    // Words can follow it.
    let mut parts = serde_json::Deserializer::from_str(&text).into_iter::<Value>();
    let Some(Ok(all)) = parts.next() else { return text };
    let rest = trim(&text[parts.byte_offset()..]);
    if let (Some(said), true) = (all["message"].as_str(), all["verb"].is_string()) {
        return said.into();
    }
    if let (Some(said), true) = (all["content"].as_str(), all["path"].is_string() && !all["file_size_bytes"].is_null()) {
        return said.into();
    }
    if !rest.is_empty() {
        return text;
    }
    let Some(out) = all["stdout"].as_str() else { return text };
    let both = [out, all["stderr"].as_str().unwrap_or_default()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
    if trim(&both).is_empty() { "No output".into() } else { trim(&both).into() }
}
fn words(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(all) => all.iter().map(words).filter(|one| !one.is_empty()).collect::<Vec<_>>().join("\n"),
        Value::Object(_) if content["type"] == "diff" => format!("{}\n{}", content.string("path"), content.words("newText")),
        Value::Object(_) => content["text"].as_str().map_or_else(|| words(content.at("content")), Into::into),
        _ => String::new(),
    }
}
/// The program of a member, by its id on the board.
fn program_of(id: &str) -> ProgramId {
    ProgramId::of(id).unwrap_or(ProgramId::Vibe)
}

impl Agents {
    pub fn new(board: Arc<Shared>, needs: Needs) -> Res<Arc<Agents>> {
        let mut inner = Inner::default();
        {
            let board = board.lock();
            inner.choosing = board.awaiting_start()?;
            let unread = board.take_unread()?;
            board.keep_unread(&unread)?;
            for (seat, said) in unread.as_object().into_iter().flatten() {
                let all = said.as_array().into_iter().flatten().map(|one| Said::read(one, inner.next() as i64)).collect();
                inner.queue.insert(seat.clone(), all);
            }
        }
        Ok(Arc::new_cyclic(|me| Agents { me: me.clone(), board, needs, begun: Instant::now(), inner: Mutex::new(inner), listeners: Mutex::default() }))
    }
    fn board(&self) -> ReentrantMutexGuard<'_, Board> {
        self.board.lock()
    }
    fn with<T>(&self, work: impl FnOnce(&mut Inner) -> T) -> T {
        work(&mut self.inner.lock())
    }
    fn live<T>(&self, seat: &str, work: impl FnOnce(&mut Live) -> T) -> Option<T> {
        self.with(|inner| inner.live.get_mut(seat).map(work))
    }
    /// Does something in a thread of its own, because it can take long.
    fn aside(&self, work: impl FnOnce(Arc<Agents>) + Send + 'static) {
        let me = self.me.clone();
        thread::spawn(move || {
            if let Some(me) = me.upgrade() {
                work(me);
            }
        });
    }
    fn state_of(&self, seat: &str) -> State {
        self.with(|inner| inner.status.get(seat).map_or(State::Off, |status| status.state))
    }

    /// Who is in the middle of something.
    pub fn working(&self) -> Vec<String> {
        self.with(|inner| inner.live.keys().filter(|seat| inner.status.get(*seat).is_some_and(|one| matches!(one.state, State::Busy | State::Starting))).cloned().collect())
    }
    /// No new turn begins. Whoever works can save and stop. Later the board ends the turn, but never in the middle of a command.
    pub fn pause(&self, actor: &Actor) -> Res<()> {
        let board = self.board();
        board.pause(actor, true)?;
        let number = self.with(|inner| {
            if inner.pausing != 0 {
                return 0;
            }
            inner.pausing = inner.next();
            inner.pausing
        });
        if number == 0 {
            return Ok(());
        }
        for (wait, too_long) in [(self.needs.grace, false), (self.needs.grace * 5, true)] {
            let me = self.me.clone();
            later(wait, move || {
                let Some(me) = me.upgrade() else { return };
                let _board = me.board();
                let still = me.with(|inner| {
                    let still = inner.pausing == number;
                    if still {
                        inner.overdue = true;
                        inner.too_long |= too_long;
                    }
                    still
                });
                if still {
                    me.working().iter().for_each(|seat| me.hold(seat));
                }
            });
        }
        Ok(())
    }
    pub fn carry_on(&self, actor: &Actor) -> Res<()> {
        let board = self.board();
        board.pause(actor, false)?;
        self.with(|inner| {
            inner.pausing = 0;
            inner.overdue = false;
            inner.too_long = false;
        });
        self.go_ahead();
        Ok(())
    }
    /// What waited, such as for the end of a pause or for a VM with a new size, is said now.
    pub fn go_ahead(&self) {
        let board = self.board();
        let waiting: Vec<String> = self.with(|inner| inner.queue.iter().filter(|(_, said)| !said.is_empty()).map(|(seat, _)| seat.clone()).collect());
        for seat in waiting {
            if board.seat(&seat).is_ok_and(|one| self.vm_ready(one.vm.as_deref())) {
                self.flush(&seat);
            }
        }
    }
    /// What a working agent hears from the board while work is paused.
    pub fn pause_note(&self, seat: &str) -> Option<String> {
        let board = self.board();
        if !board.paused().unwrap_or(false) || self.state_of(seat) != State::Busy {
            return None;
        }
        self.live(seat, |live| live.held = true)?;
        self.keep(seat);
        Some("The leader pauses all work for a moment, such as for a restart. Save your task on the board, then end your turn now. Start nothing new, and do not wait. The board wakes you when it goes on, and your files stay as they are.".into())
    }
    fn hold(&self, seat: &str) {
        let link = self.with(|inner| {
            let (state, doing) = inner.status.get(seat).map(|one| (one.state, one.doing.clone())).unwrap_or_default();
            let live = inner.live.get_mut(seat)?;
            if !inner.overdue || live.opening || state != State::Busy {
                return None;
            }
            // Ending a wait loses nothing. A command gets more time, but one that never ends does not hold up everybody.
            if !live.running.is_empty() && !inner.too_long && !(live.running.len() == 1 && doing.starts_with("Waiting for ")) {
                return None;
            }
            live.held = true;
            live.link.clone()
        });
        if let Some(link) = link {
            self.keep(seat);
            link.say(&json!({ "cancel": true }));
        }
    }

    pub fn on_output(&self, listener: impl Fn(&str) + Send + Sync + 'static) {
        self.listeners.lock().push(Arc::new(listener));
    }
    fn tell(&self, seat: &str) {
        let all = self.listeners.lock().clone();
        all.iter().for_each(|listener| listener(seat));
    }
    pub fn of(&self, seat: &str) -> Value {
        let (status, waiting) = self.with(|inner| (inner.status.get(seat).cloned().unwrap_or_default(), inner.queue.get(seat).map_or(0, VecDeque::len)));
        let options = if status.options.is_empty() { noted(self.offered(seat)) } else { status.options };
        let whole = crate::js::json_number;
        // The board has just started, and this one works on in its VM.
        let state = if status.state == State::Off && self.is_busy(seat) { State::Busy } else { status.state };
        json!({ "state": state.words(), "since": status.since, "waiting": waiting, "doing": status.doing, "options": options, "used": whole(status.used), "size": whole(status.size) })
    }
    fn option_of(&self, seat: &str, id: &str) -> Option<Value> {
        self.of(seat)["options"].as_array()?.iter().find(|one| one["id"] == id).cloned()
    }
    /// Before its program runs, such as after a restart of the board: what that program offered last.
    fn offered(&self, seat: &str) -> Res<Vec<Value>> {
        let board = self.board();
        // A member that was just renamed or deleted.
        let Ok(agent) = board.agent_of(seat) else { return Ok(vec![]) };
        let menu = board.agent_menu(&agent.program)?;
        let models = menu["models"].as_array().cloned().unwrap_or_default();
        if models.is_empty() {
            return Ok(vec![]);
        }
        let model = agent.choices.get("model").cloned().unwrap_or_else(|| models[0]["value"].clone());
        let levels = &menu["levels"];
        let efforts = levels.get(string(&model)).or_else(|| levels.as_object()?.values().next()).and_then(Value::as_array).cloned().unwrap_or_default();
        let mut all = vec![json!({ "id": "model", "name": "Model", "value": model, "values": models })];
        if !efforts.is_empty() {
            all.push(json!({ "id": "thinking", "name": "Thinking", "value": agent.choices.get("thinking").unwrap_or(&efforts[0]["value"]), "values": efforts }));
        }
        Ok(all)
    }
    fn set(&self, seat: &str, change: impl FnOnce(&mut Status)) {
        let now = self.board().now();
        self.with(|inner| {
            let status = inner.status.entry(seat.into()).or_default();
            let before = status.state;
            change(status);
            if status.state != before {
                status.doing.clear();
                status.told_to_stop = false;
                status.since = now;
            }
        });
        self.tell(seat);
    }
    fn set_state(&self, seat: &str, state: State) {
        self.set(seat, |status| status.state = state);
    }

    // ---- what the agent says ----

    /// A program sends text a few letters at a time. They are saved together, a few times per second.
    fn stream(&self, seat: &str, kind: &'static str, key: Option<String>, text: String) {
        if self.with(|inner| inner.text.get(seat).is_some_and(|now| now.kind != kind || now.key != key)) {
            self.flush_text(seat);
        }
        let begun = self.with(|inner| {
            if let Some(held) = inner.text.get_mut(seat) {
                held.text += &text;
                return None;
            }
            let number = inner.next();
            inner.text.insert(seat.into(), Text { kind, key, text, number });
            Some(number)
        });
        if let Some(number) = begun {
            let (me, seat) = (self.me.clone(), seat.to_string());
            later(Duration::from_millis(250), move || {
                let Some(me) = me.upgrade() else { return };
                let _board = me.board();
                if me.with(|inner| inner.text.get(&seat).is_some_and(|held| held.number == number)) {
                    me.flush_text(&seat);
                }
            });
        }
    }
    fn flush_text(&self, seat: &str) {
        let Some(held) = self.with(|inner| inner.text.remove(seat)) else { return };
        let board = self.board();
        // The words and how far the board has heard are written together, so a board that is killed here neither loses nor repeats them.
        noted(board.together(|| {
            board.add_output(seat, &Piece { kind: held.kind, key: held.key.as_deref(), text: &held.text, append: true, ..Piece::default() })?;
            self.write_hold(seat)
        }));
        self.acknowledge(seat);
        self.tell(seat);
    }
    fn write(&self, seat: &str, kind: &str, key: Option<&str>, text: &str, title: Option<&str>, status: Option<&str>) {
        self.flush_text(seat);
        noted(self.board().add_output(seat, &Piece { kind, key, text, title, status, append: false }));
        self.tell(seat);
    }
    fn note(&self, seat: &str, text: &str) {
        self.write(seat, "note", None, text, None, None);
    }
    /// Writes down where the board is with this agent.
    fn write_hold(&self, seat: &str) -> Res<()> {
        match self.live(seat, |live| json!({ "holder": live.holder, "heard": live.heard, "prompt": live.prompt, "held": live.held })) {
            Some(hold) if hold["holder"] != "" => self.board().keep_hold(seat, Some(&hold)),
            _ => Ok(()),
        }
    }
    fn acknowledge(&self, seat: &str) {
        if let Some((Some(link), heard)) = self.live(seat, |live| (live.link.clone(), live.heard)) {
            link.say(&json!({ "ack": heard }));
        }
    }
    fn keep(&self, seat: &str) {
        noted(self.write_hold(seat));
        self.acknowledge(seat);
    }

    /// Something from the holder of an agent.
    fn heard(&self, seat: &str, number: u64, connection: u64, item: &Value) {
        let _board = self.board();
        let known = self.live(seat, |live| (live.number == number && live.connection == connection).then_some(live.heard)).flatten();
        let Some(heard) = known else { return };
        if item.has("lost") {
            return self.lost(seat);
        }
        let Some(n) = item["n"].as_i64() else { return };
        if n <= heard {
            return self.acknowledge(seat);
        }
        let now = |me: &Agents| me.live(seat, |live| live.heard = n);
        if item.has("update") {
            self.update(seat, &item["update"]);
            now(self);
            // Letters that still wait are written together with their number.
            if !self.with(|inner| inner.text.contains_key(seat)) && item["update"]["sessionUpdate"] != "usage_update" {
                self.keep(seat);
            }
        } else if item.has("turn") {
            self.flush_text(seat);
            now(self);
            self.over(seat, item);
        } else if item.has("gone") {
            self.flush_text(seat);
            now(self);
            self.acknowledge(seat);
            self.gone(seat);
        }
    }
    /// Counts an agent as busy that goes on by itself, so that nobody wakes it in the middle of that.
    fn goes_on(&self, seat: &str, update: &Value) {
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        if !["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].contains(&kind) {
            return;
        }
        let idle = self.state_of(seat) == State::Idle;
        let begins = self.live(seat, |live| {
            if live.own.is_none() && !idle {
                return None;
            }
            let begins = live.own.is_none();
            let own = live.own.get_or_insert_with(|| Own { last: Instant::now(), running: HashSet::new() });
            own.last = Instant::now();
            let id = update.words("toolCallId");
            if update["status"] == "completed" || update["status"] == "failed" {
                own.running.remove(&id);
            } else if kind == "tool_call" {
                own.running.insert(id);
            }
            begins.then_some(live.number)
        });
        let Some(Some(number)) = begins else { return };
        self.set_state(seat, State::Busy);
        let (seat, quiet) = (seat.to_string(), self.needs.quiet);
        self.aside(move |me| {
            let mut wait = quiet;
            loop {
                thread::sleep(wait);
                let _board = me.board();
                let left = me.live(&seat, |live| {
                    let own = live.own.as_mut().filter(|_| live.number == number)?;
                    let left = quiet.saturating_sub(own.last.elapsed());
                    if left.is_zero() && own.running.is_empty() {
                        live.own = None;
                    }
                    Some(if left.is_zero() { quiet } else { left })
                });
                let Some(Some(left)) = left else { return };
                if me.live(&seat, |live| live.own.is_none()).unwrap_or(true) {
                    return me.ended(&seat, false);
                }
                wait = left;
            }
        });
    }
    /// What a message from the program adds to the page.
    fn update(&self, seat: &str, update: &Value) {
        self.goes_on(seat, update);
        if truthy(&update["toolCallId"]) {
            let id = update.words("toolCallId");
            let done = update["status"] == "completed" || update["status"] == "failed";
            self.live(seat, |live| if done { live.running.remove(&id) } else { live.running.insert(id) });
            if done && self.with(|inner| inner.overdue) {
                // After what it printed is written down.
                let name = seat.to_string();
                self.aside(move |me| {
                    let _board = me.board();
                    me.hold(&name);
                });
            }
        }
        let key = [&update["messageId"], &update["toolCallId"]].into_iter().find(|one| !one.is_null()).map(string).filter(|key| !key.is_empty());
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        let doing = match kind {
            "agent_message_chunk" => Some("Writing".to_string()),
            "agent_thought_chunk" => Some("Thinking".to_string()),
            "tool_call" if truthy(&update["title"]) => Some(cut(&update.string("title"), 120)),
            _ => None,
        };
        if let Some(doing) = doing
            && self.with(|inner| inner.status.get(seat).is_some_and(|now| now.state == State::Busy && now.doing != doing))
        {
            self.set(seat, |status| status.doing = doing);
        }
        match kind {
            "agent_message_chunk" => self.stream(seat, "agent", key, words(&update["content"])),
            "agent_thought_chunk" => self.stream(seat, "thought", key.map(|key| format!("thought-{key}")), words(&update["content"])),
            "tool_call" | "tool_call_update" => {
                let mut result = words(&update["content"]);
                if result.is_empty() && truthy(&update["rawOutput"]) {
                    result = words(&update["rawOutput"]);
                    if result.is_empty() {
                        result = update["rawOutput"].to_string();
                    }
                }
                let pictures: Vec<String> = update["content"].as_array().into_iter().flatten().filter(|one| one["content"]["type"] == "image")
                    .filter_map(|one| BASE64_STANDARD.decode(one["content"]["data"].as_str()?).ok()).filter_map(|bytes| self.needs.looked.keep(&bytes).ok()).collect();
                let path = if pictures.is_empty() && update["status"] == "completed" { seen(&update.words("title"), &result) } else { None };
                let text = cut(&if result.is_empty() && pictures.is_empty() { asked(&update["rawInput"]) } else { printed(result) }, 30_000);
                let text = std::iter::once(text).chain(pictures).filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
                let title = Some(&update["title"]).filter(|title| truthy(title)).map(|title| cut(&string(title), 4000));
                let status = Some(&update["status"]).filter(|status| truthy(status)).map(string);
                self.write(seat, "tool", key.as_deref(), &text, title.as_deref(), status.as_deref());
                if let (Some(path), Some(key), Some(vm)) = (path, key, self.live(seat, |live| live.vm.clone())) {
                    self.look(seat, key, vm, path);
                }
            }
            "plan" => {
                let session = self.live(seat, |live| live.session.clone()).unwrap_or_default();
                let steps = update["entries"].as_array().into_iter().flatten().map(|one| format!("{} {}", if one["status"] == "completed" { "[x]" } else if one["status"] == "in_progress" { "[>]" } else { "[ ]" }, one.string("content")));
                self.write(seat, "plan", Some(&format!("plan-{session}")), &steps.collect::<Vec<_>>().join("\n"), None, None);
            }
            "usage_update" => self.set(seat, |status| (status.used, status.size) = (update["used"].as_f64().unwrap_or(0.0), update["size"].as_f64().unwrap_or(0.0))),
            "config_option_update" => self.options(seat, &update["configOptions"]),
            _ => {}
        }
    }
    /// Gets a picture that an agent looked at out of its VM. When it is gone there, the step stays as it is.
    fn look(&self, seat: &str, key: String, vm: String, path: String) {
        let seat = seat.to_string();
        self.aside(move |me| {
            let Ok(line) = (me.needs.look)(&vm, &path).and_then(|bytes| me.needs.looked.keep(&bytes)) else { return };
            noted(me.board().add_output(&seat, &Piece { kind: "tool", key: Some(&key), text: &format!("\n{line}"), title: None, status: None, append: true }));
            me.tell(&seat);
        });
    }
    /// A picture that an agent looked at, for the page.
    pub fn looked(&self, name: &str) -> Res<Value> {
        self.needs.looked.read(name)
    }
    fn options(&self, seat: &str, found: &Value) {
        let Some(found) = found.as_array() else { return };
        let named = |all: &Value| all.as_array().into_iter().flatten().map(|one| json!({ "value": one["value"], "name": one["name"] })).collect::<Vec<_>>();
        // The mode stays on full access: a VM agent never waits for an approval.
        let options: Vec<Value> = found.iter().filter(|one| one["id"].as_str().is_some_and(|id| CHOICES.contains(&id)) && one["options"].is_array())
            .map(|one| json!({ "id": one["id"], "name": one["name"], "value": one["currentValue"], "values": named(&one["options"]) })).collect();
        self.set(seat, |status| status.options = options);
        let (model, thinking) = (self.option_of(seat, "model"), self.option_of(seat, "thinking"));
        let board = self.board();
        if let Some(now) = model.as_ref().and_then(|one| one["value"].as_str()) {
            noted(board.note_model(seat, now));
        }
        noted(board.seat(seat).and_then(|known| board.note_menu(model.as_ref().map(|one| (one["value"].as_str().unwrap_or_default(), &one["values"])), thinking.as_ref().map(|one| &one["values"]), &known.program)));
    }

    // ---- who can run ----

    /// Says why an agent cannot run now, or gives its VM.
    pub fn reach(&self, seat: &str) -> Res<String> {
        let board = self.board();
        let known = board.seat(seat)?;
        let Some(vm) = known.vm else { refuse!("{seat} has no VM.") };
        if !self.vm_ready(Some(&vm)) {
            refuse!("{vm} is not connected yet. Try again in a minute.");
        }
        self.need_key(seat)?;
        let name = program_of(&known.program).name();
        match self.access_of(seat) {
            "ready" => Ok(vm),
            "out" => refuse!("{seat} is not signed in to {name}. The leader sees that on the page and decides when, so ask nobody about it. Plan without {seat} until it starts."),
            "failed" => refuse!("{name} could not be installed in the VM of {seat}. Its page says why."),
            _ => refuse!("{name} is still being installed for {seat}. Try again in a minute."),
        }
    }
    fn access_of(&self, seat: &str) -> &'static str {
        match self.board().seat(seat) {
            Ok(known) => known.vm.map_or("checking", |vm| self.needs.access.of(&vm, program_of(&known.program))),
            Err(_) => "checking",
        }
    }
    /// Whether it can run as soon as somebody wants something from it.
    pub fn can_run(&self, seat: &str) -> bool {
        self.board().seat(seat).is_ok_and(|known| self.vm_ready(known.vm.as_deref())) && self.access_of(seat) == "ready"
    }
    fn need_key(&self, seat: &str) -> Res<()> {
        let board = self.board();
        // With another program, somebody signs in inside the VM. There may be no VM yet.
        if program_of(&board.seat(seat)?.program) == ProgramId::Vibe && board.sealed_key(seat, "mistral")?.is_none() {
            refuse!("{seat} has no Mistral key. Choose one on the Keys page.");
        }
        Ok(())
    }
    fn vm_ready(&self, vm: Option<&str>) -> bool {
        vm.is_some_and(|vm| noted(self.board().vms()).iter().any(|one| one.name == vm && one.state == "ready"))
    }

    // ---- starting and finding again ----

    /// Waits until the agent is there: found again, or started. Nobody may hold the board here.
    fn connect(&self, seat: &str) -> Result<(), Wrong> {
        let (ready, begun) = {
            let _board = self.board();
            let vm = self.reach(seat).map_err(wrong)?;
            if self.with(|inner| inner.stopping) {
                return Err(Wrong::new("Stopped."));
            }
            match self.live(seat, |live| live.ready.clone()) {
                Some(ready) => (ready, None),
                None => {
                    let ready = Arc::new(Ready::default());
                    let number = self.with(|inner| {
                        let number = inner.next();
                        let live = Live {
                            number, vm: vm.clone(), folder: String::new(), moved: false, link: None, connection: 0, session: String::new(), ready: ready.clone(), opening: true, gone: false, stale: false, told: false,
                            own: None, running: HashSet::new(), held: false, holder: String::new(), heard: 0, prompt: None,
                        };
                        inner.live.insert(seat.into(), live);
                        number
                    });
                    // One that works on while the board looks for it stays busy on the page.
                    if self.state_of(seat) != State::Busy {
                        self.set_state(seat, State::Starting);
                    }
                    (ready, Some((number, vm)))
                }
            }
        };
        if let Some((number, vm)) = begun {
            let result = self.launch(seat, number, &vm);
            let _board = self.board();
            if self.live(seat, |live| live.number == number) == Some(true) {
                if result.is_err() {
                    // Before `close`, which has no reason to tell.
                    ready.tell(result.clone());
                    if self.live(seat, |live| live.link.is_some()) == Some(true) {
                        self.close(seat);
                    } else {
                        // Its VM was not reached. The program there can still run, so the board remembers it.
                        self.with(|inner| inner.live.remove(seat));
                        self.set_state(seat, State::Off);
                    }
                }
            }
            ready.tell(result);
        }
        ready.wait()
    }
    fn is_live(&self, seat: &str, number: u64) -> bool {
        self.live(seat, |live| live.number == number) == Some(true)
    }
    fn launch(&self, seat: &str, number: u64, vm: &str) -> Result<(), Wrong> {
        (self.needs.keys)(vm).map_err(wrong)?;
        let stopped = || Wrong::new("Stopped.");
        let mut closed = 0;
        for _ in 0..25 {
            let (id, known) = {
                let board = self.board();
                (program_of(&board.seat(seat).map_err(wrong)?.program), board.hold_of(seat).map_err(wrong)?)
            };
            let way = (self.needs.open)(vm, id).map_err(wrong)?;
            let Some(connection) = self.with(|inner| {
                let next = inner.next();
                inner.live.get_mut(seat).filter(|live| live.number == number).map(|live| {
                    live.connection = next;
                    next
                })
            }) else {
                (way.close)();
                return Err(stopped());
            };
            let (me, name) = (self.me.clone(), seat.to_string());
            let opened = Link::open(way, move |item| {
                if let Some(me) = me.upgrade() {
                    me.heard(&name, number, connection, &item);
                }
            });
            let (link, hello, go) = match opened {
                Ok(opened) => opened,
                // The holder before it was just ending.
                Err(error) if error.message == CLOSED && closed < 5 => {
                    closed += 1;
                    thread::sleep(Duration::from_millis(200));
                    continue;
                }
                Err(error) => return Err(error),
            };
            let board = self.board();
            if !self.is_live(seat, number) {
                link.close();
                return Err(stopped());
            }
            let ours = known["holder"].is_string() && known["holder"] == hello["holder"];
            let quiet = !hello.truthy("turn") && known["prompt"].is_null() && hello["out"].as_i64() <= known["heard"].as_i64();
            let good = ours && hello.truthy("ready") && (!hello.truthy("old") || !quiet);
            if hello.truthy("started") && !hello.truthy("gone") && !good {
                // Not the one that the board knows, or it runs from an older version and has nothing to do.
                link.say(&json!({ "end": true }));
                link.close();
                drop(board);
                thread::sleep(Duration::from_millis(200));
                continue;
            }
            self.live(seat, |live| {
                live.link = Some(link.clone());
                live.holder = hello.words("holder");
                live.heard = if ours { known["heard"].as_i64().unwrap_or(0) } else { 0 };
                live.prompt = Some(known["prompt"].clone()).filter(|prompt| ours && !prompt.is_null());
                live.held = ours && known.truthy("held");
                live.gone = false;
            });
            if hello.truthy("gone") {
                if !ours {
                    // Its last words are for a board that is not this one.
                    link.say(&json!({ "ack": hello["out"] }));
                }
                drop(board);
                let _ = go.send(());
                // It says how it ended first, and then there is room for a new one.
                let until = Instant::now() + Duration::from_secs(10);
                while ours && self.live(seat, |live| live.gone || live.number != number) == Some(false) && Instant::now() < until {
                    thread::sleep(Duration::from_millis(20));
                }
                link.close();
                thread::sleep(Duration::from_millis(100));
                continue;
            }
            if hello.truthy("ready") {
                self.find(seat, &hello);
                drop(board);
                let _ = go.send(());
                return Ok(());
            }
            // A turn that broke off goes on where it was.
            let folder = if board.turn_open(seat).map_err(wrong)? { board.folder_now(seat).map_err(wrong)? } else { self.place(seat).map_err(wrong)? };
            self.live(seat, |live| live.folder = folder.clone());
            noted(self.write_hold(seat));
            let session = board.session_in(seat, &folder).map_err(wrong)?;
            drop(board);
            let _ = go.send(());
            return self.prepare(seat, number, &link, id, vm, &folder, session);
        }
        Err(Wrong::new("The agent's program in its VM does not end."))
    }
    /// Its program runs already: goes on from where the board was with it.
    fn find(&self, seat: &str, hello: &Value) {
        let running: HashSet<String> = hello["running"].as_object().into_iter().flat_map(Map::keys).cloned().collect();
        let doing = hello["running"].as_object().and_then(|all| all.values().next_back()).map(|title| cut(&string(title), 120)).unwrap_or_default();
        let busy = self.live(seat, |live| {
            live.session = hello.words("session");
            live.folder = hello.words("folder");
            live.running = running;
            live.stale = hello.truthy("old");
            live.told = true;
            live.opening = false;
            if let Some(prompt) = &live.prompt {
                // The board was killed before the holder got it. One that it has already does nothing.
                if let Some(link) = &live.link {
                    link.say(&json!({ "prompt": prompt }));
                }
                return true;
            }
            hello.truthy("turn")
        });
        self.options(seat, &hello["options"]);
        self.set(seat, |status| {
            status.state = if busy == Some(true) { State::Busy } else { State::Idle };
            (status.used, status.size) = (hello["used"].as_f64().unwrap_or(0.0), hello["size"].as_f64().unwrap_or(0.0));
        });
        if busy == Some(true) && !doing.is_empty() {
            self.set(seat, |status| status.doing = doing);
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn prepare(&self, seat: &str, number: u64, link: &Link, id: ProgramId, vm: &str, folder: &str, session: Option<String>) -> Result<(), Wrong> {
        link.call("start", &json!({ "program": id.id(), "folder": folder, "session": session, "fresh": crate::cli::uuid().map_err(wrong)? }))?;
        link.call("initialize", &json!({
            "protocolVersion": 1, "clientInfo": { "name": "agent-comms", "version": env!("CARGO_PKG_VERSION") },
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
        }))?;
        let address = self.board().vms().map_err(wrong)?.into_iter().find(|one| one.name == vm).map(|vm| vm.address).unwrap_or_default();
        let work = format!("/home/{}/src", account_at(&address).0);
        let cwd = if folder.is_empty() { work } else { format!("{work}/{folder}") };
        let servers = (self.needs.servers)(vm).map_err(wrong)?;
        let mut opened = None;
        if let Some(session) = &session {
            match link.call("session/resume", &json!({ "sessionId": session, "cwd": cwd, "mcpServers": servers })) {
                Ok(answer) => opened = Some((session.clone(), answer)),
                Err(error) if error.signed_out => return Err(error),
                Err(error) => self.note(seat, &format!("The earlier conversation could not be opened ({}). A new one starts, from the last save on the board.", error.message)),
            }
        }
        let mut moved = false;
        let (session, answer) = match opened {
            Some(opened) => opened,
            None => {
                let answer = link.call("session/new", &json!({ "cwd": cwd, "mcpServers": servers }))?;
                moved = !folder.is_empty() && self.board().agent_of(seat).map_err(wrong)?.session.is_some_and(|session| !session.is_empty());
                (answer.words("sessionId"), answer)
            }
        };
        {
            let board = self.board();
            if !self.is_live(seat, number) {
                return Err(Wrong::new("Stopped."));
            }
            self.live(seat, |live| {
                live.session = session.clone();
                live.moved = moved;
            });
            board.set_session(seat, &session, folder).map_err(wrong)?;
            self.options(seat, &answer["configOptions"]);
        }
        link.call("session/set_config_option", &json!({ "sessionId": session, "configId": "mode", "value": "auto-approve" }))?;
        self.fit(seat)?;
        let _board = self.board();
        if !self.is_live(seat, number) {
            return Err(Wrong::new("Stopped."));
        }
        link.say(&json!({ "ready": { "folder": folder } }));
        self.live(seat, |live| live.opening = false);
        self.set_state(seat, State::Idle);
        Ok(())
    }
    /// A choice that it should run with and does not yet, for itself or from its role.
    fn misfit(&self, seat: &str) -> Option<(&'static str, String)> {
        let choices = self.board().agent_of(seat).ok()?.choices;
        CHOICES.into_iter().find_map(|id| {
            let option = self.option_of(seat, id)?;
            let wanted = choices.get(id).filter(|wanted| truthy(wanted))?;
            (*wanted != option["value"] && has(&option, wanted)).then(|| (id, string(wanted)))
        })
    }
    fn fit(&self, seat: &str) -> Result<(), Wrong> {
        for _ in CHOICES {
            if let Some((id, value)) = self.misfit(seat) {
                if let Some(option) = self.option_of(seat, id) {
                    noted(self.board().keep_before_release(seat, id, &option["value"]));
                }
                self.choose(seat, id, &value)?;
            }
        }
        Ok(())
    }
    fn choose(&self, seat: &str, id: &str, value: &str) -> Result<(), Wrong> {
        let Some((Some(link), session)) = self.live(seat, |live| (live.link.clone(), live.session.clone())) else { return Err(Wrong::new("Stopped.")) };
        let answer = link.call("session/set_config_option", &json!({ "sessionId": session, "configId": id, "value": value }))?;
        let _board = self.board();
        self.options(seat, &answer["configOptions"]);
        Ok(())
    }

    // ---- turns ----

    /// Keeps what agents have not read, so that a board that is killed loses nothing of it.
    fn keep_queue(&self) {
        let all: Map<String, Value> = self.with(|inner| {
            let mut all: BTreeMap<&String, Vec<Value>> = BTreeMap::new();
            for (seat, text) in &inner.briefs {
                all.entry(seat).or_default().push(json!({ "kind": "board", "text": text }));
            }
            for (seat, said) in &inner.queue {
                all.entry(seat).or_default().extend(said.iter().map(Said::json));
            }
            all.into_iter().filter(|(_, said)| !said.is_empty()).map(|(seat, said)| (seat.clone(), said.into())).collect()
        });
        noted(self.board().keep_unread(&all.into()));
    }
    fn waits(&self, seat: &str) -> bool {
        self.with(|inner| inner.queue.get(seat).is_some_and(|said| !said.is_empty()))
    }
    /// Gives the agent a message. It returns once the agent has it, not when the work is done.
    pub fn say(&self, seat: &str, kind: &str, text: &str) -> Res<()> {
        let id = {
            let board = self.board();
            self.reach(seat)?;
            let id = self.with(|inner| {
                let id = inner.next() as i64;
                inner.queue.entry(seat.into()).or_default().push_back(Said { kind: kind.into(), text: text.into(), id, ..Said::default() });
                id
            });
            self.keep_queue();
            self.tell(seat);
            // It gets it when work goes on.
            if board.paused()? {
                return Ok(());
            }
            id
        };
        if let Err(error) = self.connect(seat) {
            let _board = self.board();
            // The sender hears that it failed, so it must not arrive later as a surprise.
            self.with(|inner| inner.queue.entry(seat.into()).or_default().retain(|one| one.id != id));
            self.keep_queue();
            return Err(Error::Other(error.message));
        }
        self.pump(seat);
        Ok(())
    }
    /// The folder that it should work in now. Without a task it stays where it is.
    fn place(&self, seat: &str) -> Res<String> {
        let board = self.board();
        match board.workplace(seat)? {
            Some(work) if self.with(|inner| inner.stays.get(seat).copied()) != Some(work.task) => Ok(work.folder),
            _ => board.folder_now(seat),
        }
    }
    fn pump(&self, seat: &str) {
        noted(self.next_turn(seat));
    }
    fn next_turn(&self, seat: &str) -> Res<()> {
        let board = self.board();
        let Some((false, folder, session)) = self.live(seat, |live| (live.opening, live.folder.clone(), live.session.clone())) else { return Ok(()) };
        if board.paused()? || self.state_of(seat) != State::Idle || self.with(|inner| inner.stopping) {
            return Ok(());
        }
        let known = board.seat(seat)?;
        // Its VM restarts first, with a new size.
        if board.vm_later()?.contains_key(known.vm.as_deref().unwrap_or_default()) {
            return Ok(());
        }
        let Some(first) = self.with(|inner| inner.queue.get(seat).and_then(|all| all.front().map(|said| said.kind.clone()))) else { return Ok(()) };
        // It changes to another program first. Only what the leader wrote to it goes before that.
        if known.next.is_some() && first == "board" {
            return Ok(());
        }
        // It moves to another VM first, unless that has to wait for its work.
        if first == "board" && board.next_place(seat)?.is_some_and(|to| to.why.is_empty()) {
            return Ok(());
        }
        // Every turn begins here, so nothing gets past these two.
        if self.must_choose(seat) || (first == "board" && known.duty == "off") {
            return Ok(());
        }
        if self.place(seat)? != folder {
            self.close(seat);
            self.flush(seat);
            return Ok(());
        }
        let Some(mut said) = self.with(|inner| inner.queue.get_mut(seat).and_then(VecDeque::pop_front)) else { return Ok(()) };
        if !said.shown {
            self.write(seat, &said.kind, None, &said.text, None, None);
        }
        said.shown = true;
        self.set_state(seat, State::Busy);
        board.note_turn(&session, true)?;
        let text = |text: String| json!({ "type": "text", "text": text });
        let mut prompt = vec![text(format!("{}{}", said.text, if said.cut_in { CUT_IN } else { "" }))];
        let (moved, told) = self.live(seat, |live| (std::mem::take(&mut live.moved), std::mem::replace(&mut live.told, true))).unwrap_or_default();
        if moved {
            prompt.push(text(format!("\n\n[agent-comms board] This is a new conversation, for another project. You are in its folder, ~/src/{folder}. Run first: board me - it has your memory, your team and your task. If the folder is empty, board clone puts the code there.")));
        }
        if !told {
            prompt.push(text(format!("\n\n[agent-comms board] For your information, no answer needed: {}", board.github_note(seat)?)));
        }
        let id = crate::cli::uuid()?;
        let prompt = json!({ "id": id, "session": session, "prompt": prompt, "said": said.json() });
        let Some(Some((link, number))) = self.live(seat, |live| {
            live.running.clear();
            live.held = false;
            live.prompt = Some(prompt.clone());
            live.link.clone().map(|link| (link, live.number))
        }) else {
            return Ok(());
        };
        // First it is written down, then sent. A board that is killed in between sends it again, and the holder takes it once.
        self.write_hold(seat)?;
        self.keep_queue();
        if self.misfit(seat).is_none() {
            link.say(&json!({ "prompt": prompt }));
            return Ok(());
        }
        // The default of its role may have changed since its last turn.
        let seat = seat.to_string();
        self.aside(move |me| match me.fit(&seat) {
            Ok(()) => link.say(&json!({ "prompt": prompt })),
            Err(wrong) => {
                let _board = me.board();
                if me.is_live(&seat, number) {
                    me.over(&seat, &json!({ "turn": id, "error": wrong.message, "signed_out": wrong.signed_out }));
                }
            }
        });
        Ok(())
    }
    /// The end of a turn that the board began.
    fn over(&self, seat: &str, end: &Value) {
        let Some((prompt, held)) = self.live(seat, |live| (live.prompt.take(), live.held)) else { return };
        let away = end.truthy("away");
        if end.has("error") {
            let error = end.words("error");
            if end.truthy("signed_out") {
                // It reads the message again once somebody has signed in.
                if let Some(prompt) = prompt {
                    self.with(|inner| {
                        let said = Said::read(&prompt["said"], inner.next() as i64);
                        inner.queue.entry(seat.into()).or_default().push_front(said);
                    });
                    self.keep_queue();
                }
                let known = self.board().seat(seat);
                let name = known.as_ref().map_or("its program", |known| program_of(&known.program).name());
                self.note(seat, &format!("It is not signed in to {name} any more. It goes on once you sign in."));
                self.close(seat);
                if let Some(vm) = known.ok().and_then(|known| known.vm) {
                    self.needs.access.lost(&vm);
                }
                return;
            }
            self.note(seat, &format!("The turn failed: {error}"));
            if let Some(what) = refused(&error)
                && let Some(words) = noted(self.board().leave_conversation(seat, what))
            {
                return self.begin_again(seat, what, words, prompt);
            }
            // A lost program starts again by itself, and then the board wakes the agent.
            if plan_used_up(&error) {
                noted(self.board().used_up(seat, &error));
            } else if !end.truthy("died") {
                noted(self.board().raise(seat, &format!("its last turn failed ({})", slice(&error, 0, 150)), "Open the member in Chat."));
            }
        } else if end["stopReason"] == "cancelled" {
            self.note(seat, if held { "Paused. It goes on from here later." } else if away { "It was without the board for too long, so it stopped. It goes on from here." } else { "Interrupted." });
        } else if truthy(&end["stopReason"]) && end["stopReason"] != "end_turn" {
            self.note(seat, &format!("The agent stopped: {}.", end.string("stopReason").replace('_', " ")));
        }
        self.keep(seat);
        if end.truthy("died") {
            // Its turn stays open, so that the board wakes it to go on.
            noted(self.board().close_output(seat));
            return self.tell(seat);
        }
        self.ended(seat, held || away);
    }
    /// Leaves a conversation that cannot go on, and begins a new one with these words.
    fn begin_again(&self, seat: &str, what: &str, words: String, prompt: Option<Value>) {
        if let Some(session) = self.live(seat, |live| live.session.clone()) {
            noted(self.board().note_turn(&session, false));
        }
        self.note(seat, &format!("Its model cannot read a {what} in this conversation, so it begins a new one from its last save."));
        self.with(|inner| {
            let mut first = vec![Said { kind: "board".into(), text: words, id: inner.next() as i64, ..Said::default() }];
            // What the leader wrote is not lost. What the board said, it finds in its inbox.
            first.extend(prompt.map(|prompt| Said::read(&prompt["said"], inner.next() as i64)).filter(|said| said.kind == "you"));
            let queue = inner.queue.entry(seat.into()).or_default();
            first.into_iter().rev().for_each(|said| queue.push_front(said));
        });
        self.keep_queue();
        self.close(seat);
        self.flush(seat);
    }
    /// `goes_on` says that it stopped early, and counts as cut off, so that the board wakes it to go on.
    fn ended(&self, seat: &str, goes_on: bool) {
        self.flush_text(seat);
        let board = self.board();
        noted(board.close_output(seat));
        let Some((session, folder, stale, opening)) = self.live(seat, |live| {
            live.running.clear();
            (live.session.clone(), live.folder.clone(), live.stale, live.opening)
        }) else {
            return self.tell(seat);
        };
        noted(board.note_turn(&session, goes_on));
        if noted(board.current(seat)).is_some()
            && let Some(work) = noted(board.workplace(seat))
            && work.folder != folder
        {
            self.with(|inner| inner.stays.insert(seat.into(), work.task));
        }
        if board.seat(seat).is_ok_and(|known| known.thread_id.as_deref().is_none_or(str::is_empty)) {
            noted(board.raise(seat, "it ended its first turn without joining the board", "Open the member in Chat, and start a new agent or tell it what to do."));
        }
        if opening {
            // The end of an earlier program, while the next one starts.
            return;
        }
        self.set_state(seat, State::Idle);
        self.set(seat, |status| status.told_to_stop = goes_on);
        if stale {
            self.close(seat);
        }
        if self.waits(seat) {
            if stale { self.flush(seat) } else { self.pump(seat) }
        } else if !stale && self.misfit(seat).is_some() {
            // The leader chose another model during the turn.
            let seat = seat.to_string();
            self.aside(move |me| {
                if let Err(wrong) = me.fit(&seat) {
                    me.note(&seat, &format!("The new choice did not work: {}", wrong.message));
                }
            });
        }
    }
    /// Its program ended by itself.
    fn gone(&self, seat: &str) {
        let Some((opening, link)) = self.live(seat, |live| {
            live.gone = true;
            (live.opening, live.link.clone())
        }) else {
            return;
        };
        noted(self.board().keep_hold(seat, None));
        if opening {
            // Whoever opens it sees that, and starts another one.
            return;
        }
        self.with(|inner| inner.live.remove(seat));
        if let Some(link) = link {
            link.close();
        }
        self.set_state(seat, State::Off);
    }
    /// The connection broke, and the agent may well go on.
    fn lost(&self, seat: &str) {
        // Whoever opens it hears that from its calls.
        if self.live(seat, |live| live.opening) != Some(false) {
            return;
        }
        self.flush_text(seat);
        self.with(|inner| inner.live.remove(seat));
        if self.state_of(seat) != State::Busy {
            return self.set_state(seat, State::Off);
        }
        let seat = seat.to_string();
        self.aside(move |me| {
            for wait in AGAIN {
                thread::sleep(Duration::from_secs(wait));
                if me.with(|inner| inner.stopping || inner.live.contains_key(&seat)) || me.state_of(&seat) != State::Busy {
                    return;
                }
                if me.can_run(&seat) && me.connect(&seat).is_ok() {
                    return me.pump(&seat);
                }
                // Trying took its state away, and it works on.
                let _board = me.board();
                if me.board().hold_of(&seat).is_ok_and(|hold| !hold.is_null()) {
                    me.set_state(&seat, State::Busy);
                }
            }
            let _board = me.board();
            if !me.with(|inner| inner.live.contains_key(&seat)) {
                me.set_state(&seat, State::Off);
            }
        });
    }
    /// What the leader wrote that the agent has not read yet.
    pub fn unread(&self, seat: &str) -> Value {
        self.with(|inner| inner.queue.get(seat).into_iter().flatten().filter(|said| said.kind == "you").map(|said| json!({ "id": said.id, "text": said.text })).collect())
    }
    /// Takes a waiting message back.
    pub fn unsend(&self, seat: &str, id: i64) -> Res<()> {
        let _board = self.board();
        let found = self.with(|inner| {
            let queue = inner.queue.entry(seat.into()).or_default();
            let before = queue.len();
            queue.retain(|said| said.id != id);
            queue.len() < before
        });
        if !found {
            refuse!("{seat} has already read it.");
        }
        self.keep_queue();
        self.tell(seat);
        Ok(())
    }
    /// An agent takes no message during a turn, so the turn ends first. The conversation goes on with the message.
    pub fn send_now(&self, seat: &str, id: i64) -> Res<()> {
        let board = self.board();
        let busy = self.state_of(seat) == State::Busy;
        let paused = board.paused()?;
        let found = self.with(|inner| {
            let queue = inner.queue.entry(seat.into()).or_default();
            let at = queue.iter().position(|said| said.id == id)?;
            let mut said = queue.remove(at)?;
            said.cut_in |= busy && !paused;
            queue.push_front(said);
            Some(())
        });
        if found.is_none() {
            refuse!("{seat} has already read it.");
        }
        self.keep_queue();
        if paused {
            refuse!("Work is paused. It reads this first when work goes on.");
        }
        if busy { self.interrupt(seat) } else { Ok(()) }
    }
    pub fn hears(&self, seat: &str) -> bool {
        self.state_of(seat) == State::Busy && self.live(seat, |live| !live.opening && live.link.is_some()) == Some(true)
    }
    /// The board says something during a turn. Without a turn there is nothing to cut into, and the agent hears nothing.
    pub fn cut_in(&self, seat: &str, text: &str) -> Res<()> {
        let board = self.board();
        if !self.hears(seat) || board.paused()? {
            return Ok(());
        }
        self.with(|inner| {
            let id = inner.next() as i64;
            inner.queue.entry(seat.into()).or_default().push_front(Said { kind: "board".into(), text: text.into(), id, ..Said::default() });
        });
        self.keep_queue();
        self.tell(seat);
        self.interrupt(seat)
    }
    fn flush(&self, seat: &str) {
        let seat = seat.to_string();
        self.aside(move |me| match me.connect(&seat) {
            Ok(()) => me.pump(&seat),
            Err(error) => me.note(&seat, &error.message),
        });
    }

    // ---- what the leader and the board ask for ----

    /// Opens a new conversation for a member. What it knows comes from the board: its task and last save.
    /// `go` says that the leader pressed Start with the model that it has.
    pub fn start(&self, seat: &str, brief: &str, go: bool) -> Res<()> {
        let board = self.board();
        self.drop_seat(seat);
        if go {
            self.await_start(seat, false);
        }
        let known = board.seat(seat)?;
        let wait = |why: Option<&str>| {
            self.with(|inner| inner.briefs.insert(seat.into(), brief.into()));
            self.keep_queue();
            if let Some(why) = why {
                self.note(seat, why);
            }
        };
        if !self.vm_ready(known.vm.as_deref()) {
            wait(Some("It starts as soon as its VM is up."));
            return Ok(());
        }
        if self.access_of(seat) != "ready" {
            wait(Some(&format!("It starts as soon as {} is there and signed in.", program_of(&known.program).name())));
            return Ok(());
        }
        let name = seat.to_string();
        if self.must_choose(seat) {
            wait(None);
            // Opening the conversation runs no model, and tells which ones there are.
            self.aside(move |me| {
                if let Err(error) = me.connect(&name) {
                    me.note(&name, &format!("Its models could not be read: {}", error.message));
                }
            });
            return Ok(());
        }
        self.note(seat, "A new agent starts.");
        let brief = brief.to_string();
        self.aside(move |me| {
            if let Err(error) = me.say(&name, "board", &brief) {
                me.note(&name, &format!("It could not start: {error}"));
                noted(me.board().raise(&name, &format!("it could not start ({})", slice(&error.to_string(), 0, 150)), "Open the member in Chat."));
            }
        });
        Ok(())
    }
    /// Its VM is up: start the agent that waited for that, or find the conversation it has. That runs no model.
    pub fn resume(&self, seat: &str) {
        let board = self.board();
        let Ok(known) = board.seat(seat) else { return };
        if !self.can_run(seat) && self.vm_ready(known.vm.as_deref()) {
            return;
        }
        let (live, recent, choosing, brief) = self.with(|inner| {
            (inner.live.contains_key(seat), inner.resumed.get(seat).is_some_and(|at| at.elapsed() < RESUME), inner.choosing.iter().any(|one| one == seat), inner.briefs.get(seat).cloned())
        });
        if choosing && (live || recent) {
            return;
        }
        let resumed = || self.with(|inner| inner.resumed.insert(seat.into(), Instant::now()));
        if let Some(brief) = brief {
            if choosing {
                resumed();
            }
            self.with(|inner| inner.briefs.remove(seat));
            return noted(self.start(seat, &brief, false));
        }
        let session = board.agent_of(seat).ok().and_then(|agent| agent.session).is_some_and(|session| !session.is_empty());
        if live || recent || (!session && !self.waits(seat)) {
            return;
        }
        resumed();
        let name = seat.to_string();
        // Without a key, or when it fails, the next message says what is wrong.
        self.aside(move |me| {
            if me.connect(&name).is_ok() {
                me.pump(&name);
            }
        });
    }
    pub fn interrupt(&self, seat: &str) -> Res<()> {
        let _board = self.board();
        match self.live(seat, |live| live.link.clone()) {
            Some(Some(link)) if self.state_of(seat) == State::Busy => {
                link.say(&json!({ "cancel": true }));
                Ok(())
            }
            _ => refuse!("{seat} is not working right now."),
        }
    }
    /// Ends the process and opens the same conversation again, for an agent that hangs.
    pub fn restart(&self, seat: &str) -> Res<()> {
        {
            let _board = self.board();
            self.close(seat);
            self.note(seat, "Restarted. The conversation goes on.");
        }
        self.connect(seat).map_err(|error| Error::Board(error.message))?;
        self.pump(seat);
        Ok(())
    }
    pub fn configure(&self, seat: &str, id: &str, value: &str) -> Res<()> {
        let state = self.state_of(seat);
        let failed = |wrong: Wrong| Error::Other(wrong.message);
        if value.is_empty() {
            self.board().set_choice(seat, id, "")?;
            return if state == State::Idle { self.fit(seat).map_err(failed) } else { Ok(()) };
        }
        if !self.option_of(seat, id).is_some_and(|option| has(&option, &value.into())) {
            refuse!("The agent does not have this choice. Start it first.");
        }
        // A turn keeps the model it began with. The next one starts with the new one.
        // One that does not run gets it when it starts.
        if state != State::Busy && self.with(|inner| inner.status.get(seat).is_some_and(|status| !status.options.is_empty())) {
            self.connect(seat).map_err(failed)?;
            self.choose(seat, id, value).map_err(failed)?;
        }
        self.board().set_choice(seat, id, value)
    }
    /// Ends the process. The conversation stays in the VM.
    pub fn close(&self, seat: &str) {
        let board = self.board();
        self.flush_text(seat);
        // Without this, the next connection ends what it finds.
        noted(board.keep_hold(seat, None));
        let Some(live) = self.with(|inner| inner.live.remove(seat)) else {
            if self.state_of(seat) != State::Off {
                self.set_state(seat, State::Off);
            }
            return;
        };
        if let Some(link) = live.link {
            link.say(&json!({ "end": true }));
            link.close();
        }
        live.ready.tell(Err(Wrong::new("Stopped.")));
        noted(board.close_output(seat));
        self.set_state(seat, State::Off);
    }
    /// Forgets the agent, when its place goes to a new one or to another machine.
    pub fn drop_seat(&self, seat: &str) {
        let _board = self.board();
        self.close(seat);
        self.with(|inner| {
            inner.queue.remove(seat);
            inner.briefs.remove(seat);
        });
        self.keep_queue();
    }
    fn await_start(&self, seat: &str, waits: bool) {
        let all = self.with(|inner| {
            if inner.choosing.iter().any(|one| one == seat) == waits {
                return None;
            }
            if waits { inner.choosing.push(seat.into()) } else { inner.choosing.retain(|one| one != seat) }
            Some(inner.choosing.clone())
        });
        if let Some(all) = all {
            noted(self.board().keep_awaiting_start(&all));
        }
    }
    /// Whether it signs in to a plan of the leader, and whether a model was chosen for it.
    fn plan_and_model(&self, seat: &str) -> (bool, bool) {
        self.board().agent_of(seat).map_or((false, false), |agent| (program(program_of(&agent.program)).sign_in.is_some(), agent.choices.get("model").is_some_and(truthy)))
    }
    fn is_choosing(&self, seat: &str) -> bool {
        self.with(|inner| inner.choosing.iter().any(|one| one == seat))
    }
    /// Whether it runs on a plan of the leader, who has not chosen a model and pressed Start yet.
    fn must_choose(&self, seat: &str) -> bool {
        let (plan, model) = self.plan_and_model(seat);
        if !plan {
            return false;
        }
        if self.is_choosing(seat) {
            return true;
        }
        if model {
            return false;
        }
        self.await_start(seat, true);
        self.note(seat, "Choose its model, then press Start. It uses nothing of your plan before that.");
        true
    }
    /// The leader has to choose a model before it starts.
    pub fn chooses(&self, seat: &str) -> bool {
        let (plan, model) = self.plan_and_model(seat);
        plan && self.state_of(seat) != State::Busy && (!model || self.is_choosing(seat))
    }
    /// The leader chose a model for an agent that worked before. It goes on in the same conversation.
    pub fn chosen(&self, seat: &str) {
        self.await_start(seat, false);
        self.go_on(seat);
    }
    /// The leader took it off duty: its turn ends now, not when it is done.
    pub fn stop(&self, seat: &str) {
        if self.state_of(seat) == State::Busy {
            let _ = self.interrupt(seat);
        }
    }
    /// It is on duty again. What the board had for it meanwhile goes to it now.
    pub fn go_on(&self, seat: &str) {
        if self.waits(seat) && self.can_run(seat) {
            self.flush(seat);
        }
    }
    /// Forgets the agent and what its old program offered, before it runs on another one.
    pub fn leave(&self, seat: &str) -> Res<bool> {
        let _board = self.board();
        if matches!(self.state_of(seat), State::Busy | State::Starting) {
            refuse!("{seat} is working right now. Change its program when it is done.");
        }
        // After a restart of the board, the start stands in the queue.
        let waited = self.with(|inner| inner.briefs.contains_key(seat) || inner.queue.get(seat).is_some_and(|all| !all.is_empty()));
        self.drop_seat(seat);
        self.await_start(seat, false);
        self.with(|inner| inner.status.remove(seat));
        Ok(waited)
    }
    /// Somebody signed in, so whoever waited for that goes on in the next round.
    pub fn signed_in(&self, vm: &str) {
        if let Some(seat) = noted(self.board().member_in(vm)) {
            self.with(|inner| inner.resumed.remove(&seat));
        }
    }
    /// Members whose program can say how much of its plan is used, and can be asked now.
    pub fn planned(&self) -> Vec<String> {
        let there: Vec<String> = self.with(|inner| inner.live.iter().filter(|(_, live)| !live.opening).map(|(seat, _)| seat.clone()).collect());
        there.into_iter().filter(|seat| self.plan_and_model(seat).0).collect()
    }
    /// { plan, windows }, or null when there is none.
    pub fn plan(&self, seat: &str) -> Res<Value> {
        match self.live(seat, |live| live.link.clone()) {
            Some(Some(link)) => link.call("plan", &json!({})).map_err(|wrong| Error::Other(wrong.message)),
            _ => Ok(Value::Null),
        }
    }
    /// `apply` changes the name on the board. The conversation opens again under the new name when the next message comes.
    pub fn rename(&self, seat: &str, to: &str, apply: &dyn Fn() -> Res<()>) -> Res<()> {
        let _board = self.board();
        if self.state_of(seat) == State::Starting {
            refuse!("{seat} is just starting. Try again in a minute.");
        }
        self.close(seat);
        apply()?;
        self.with(|inner| {
            fn moved<T>(all: &mut HashMap<String, T>, from: &str, to: &str) {
                if let Some(one) = all.remove(from) {
                    all.insert(to.into(), one);
                }
            }
            moved(&mut inner.status, seat, to);
            moved(&mut inner.resumed, seat, to);
            moved(&mut inner.stays, seat, to);
            if let Some(said) = inner.queue.remove(seat) {
                inner.queue.insert(to.into(), said);
            }
            if let Some(brief) = inner.briefs.remove(seat) {
                inner.briefs.insert(to.into(), brief);
            }
        });
        self.keep_queue();
        if self.is_choosing(seat) {
            self.await_start(to, true);
            self.await_start(seat, false);
        }
        self.tell(to);
        Ok(())
    }
    /// A program reads its keys and tools when it starts, so a new key needs a new process.
    pub fn keys_changed(&self, vm: &str) {
        let _board = self.board();
        let all: Vec<(String, bool)> = self.with(|inner| {
            inner.live.iter_mut().filter(|(_, live)| live.vm == vm).map(|(seat, live)| {
                let busy = live.opening || inner.status.get(seat).is_some_and(|status| status.state == State::Busy);
                live.stale |= busy;
                (seat.clone(), busy)
            }).collect()
        });
        all.iter().filter(|(_, busy)| !busy).for_each(|(seat, _)| self.close(seat));
    }
    /// The board stops. With `end`, so do the programs. Without it they go on, and hear that the board is back in a moment.
    pub fn close_all(&self, end: bool) {
        let _board = self.board();
        self.with(|inner| {
            inner.pausing = 0;
            inner.stopping = true;
        });
        self.keep_queue();
        let seats: Vec<String> = self.with(|inner| inner.live.keys().cloned().collect());
        for seat in seats {
            if end || self.live(&seat, |live| live.opening) == Some(true) {
                self.close(&seat);
                continue;
            }
            self.flush_text(&seat);
            self.keep(&seat);
            if let Some(Live { link: Some(link), .. }) = self.with(|inner| inner.live.remove(&seat)) {
                link.say(&json!({ "restarting": true }));
                link.close();
            }
        }
    }

    /// What is left when the board is killed: nothing more is written or said. For the tests.
    #[doc(hidden)]
    pub fn vanish(&self) {
        let _board = self.board();
        let live = self.with(|inner| {
            inner.stopping = true;
            inner.text.clear();
            std::mem::take(&mut inner.live)
        });
        live.into_values().filter_map(|live| live.link).for_each(|link| link.close());
    }

    // ---- for the wake-ups. An agent whose process is not running can be woken: that starts it. ----

    /// Whether its last turn ended early. One that broke off, such as by a restart of its VM, gets some time to go on by itself.
    pub fn cut_off(&self, seat: &str) -> bool {
        let board = self.board();
        let (state, since, told) = self.with(|inner| inner.status.get(seat).map_or((State::Off, 0, false), |one| (one.state, one.since, one.told_to_stop)));
        state == State::Idle && (told || board.now() - since > self.needs.quiet.as_millis() as i64) && board.turn_open(seat).unwrap_or(false)
    }
    pub fn is_busy(&self, seat: &str) -> bool {
        let board = self.board();
        match self.state_of(seat) {
            State::Busy | State::Starting => true,
            // After a turn that was cut off it may go on by itself. Until that is clear, nobody wakes it.
            State::Idle => board.turn_open(seat).unwrap_or(false) && !self.cut_off(seat),
            // The board has just started, and has not found it again yet.
            State::Off => self.begun.elapsed() < FIND && board.hold_of(seat).is_ok_and(|hold| hold["prompt"].is_object()),
        }
    }
}
fn has(option: &Value, value: &Value) -> bool {
    option["values"].as_array().into_iter().flatten().any(|one| one["value"] == *value)
}

impl crate::server::Agents for Agents {
    fn looked(&self, name: &str) -> Res<Value> {
        self.looked(name)
    }
    fn of(&self, seat: &str) -> Value {
        self.of(seat)
    }
    fn unread(&self, seat: &str) -> Value {
        self.unread(seat)
    }
    fn must_reach(&self, seat: &str) -> Res<()> {
        self.reach(seat).map(drop)
    }
    fn must_have_key(&self, seat: &str) -> Res<()> {
        self.need_key(seat)
    }
    fn start(&self, seat: &str, words: &str, go: bool) -> Res<()> {
        self.start(seat, words, go)
    }
    fn chooses(&self, seat: &str) -> bool {
        self.chooses(seat)
    }
    fn chosen(&self, seat: &str) -> Res<()> {
        self.chosen(seat);
        Ok(())
    }
    fn stop(&self, seat: &str) {
        self.stop(seat);
    }
    fn go_on(&self, seat: &str) {
        self.go_on(seat);
    }
    fn leave(&self, seat: &str) -> Res<bool> {
        self.leave(seat)
    }
    fn close(&self, seat: &str) {
        self.close(seat);
    }
    fn restart(&self, seat: &str) -> Res<()> {
        self.restart(seat)
    }
    fn resume(&self, seat: &str) {
        self.resume(seat);
    }
    fn drop_seat(&self, seat: &str) {
        self.drop_seat(seat);
    }
    fn rename(&self, from: &str, to: &str, on_board: &dyn Fn() -> Res<()>) -> Res<()> {
        self.rename(from, to, on_board)
    }
    fn keys_changed(&self, vm: &str) {
        self.keys_changed(vm);
    }
    fn send(&self, seat: &str, kind: &str, text: &str) -> Res<()> {
        self.say(seat, kind, text)
    }
    fn send_now(&self, seat: &str, id: i64) -> Res<Value> {
        self.send_now(seat, id).map(|()| Value::Null)
    }
    fn unsend(&self, seat: &str, id: i64) -> Res<Value> {
        self.unsend(seat, id).map(|()| Value::Null)
    }
    fn interrupt(&self, seat: &str) -> Res<Value> {
        self.interrupt(seat).map(|()| Value::Null)
    }
    fn configure(&self, seat: &str, id: &str, value: &str) -> Res<Value> {
        self.configure(seat, id, value).map(|()| Value::Null)
    }
    fn pause(&self, actor: &Actor) -> Res<()> {
        self.pause(actor)
    }
    fn carry_on(&self, actor: &Actor) -> Res<()> {
        self.carry_on(actor)
    }
    fn working(&self) -> Vec<String> {
        self.working()
    }
    fn pause_note(&self, seat: &str) -> Option<String> {
        self.pause_note(seat)
    }
    fn on_output(&self, listener: Box<dyn Fn(&str) + Send + Sync>) {
        self.on_output(listener);
    }
}
/// What the wake-ups need. `end_sleep` ends the long sleep commands in a VM.
pub struct Woken {
    pub agents: Arc<Agents>,
    pub end_sleep: Box<dyn Fn(&str) -> Res<()> + Send + Sync>,
    pub push_work: Box<dyn Fn(&Unfinished) -> Res<()> + Send + Sync>,
    pub renew_copy: Box<dyn Fn(&CodeCopy) -> Res<bool> + Send + Sync>,
    pub has_3d: Box<dyn Fn() -> bool + Send + Sync>,
}
impl Runner for Woken {
    fn hears(&self, seat: &str) -> Res<bool> {
        Ok(self.agents.hears(seat))
    }
    fn cut_in(&self, seat: &str, message: &str) -> Res<()> {
        self.agents.cut_in(seat, message)
    }
    fn has_3d(&self) -> bool {
        (self.has_3d)()
    }
    fn state(&self, seat: &str) -> Res<Seen> {
        Ok(if self.agents.is_busy(seat) { Seen::Busy } else { Seen::Idle })
    }
    fn send(&self, seat: &str, message: &str) -> Res<()> {
        self.agents.say(seat, "board", message)
    }
    fn cut_off(&self, seat: &str) -> bool {
        self.agents.cut_off(seat)
    }
    fn restarts(&self) -> bool {
        true
    }
    fn restart(&self, seat: &str) -> Res<()> {
        self.agents.restart(seat)
    }
    fn doing(&self, seat: &str) -> String {
        self.agents.of(seat).words("doing")
    }
    fn reachable(&self, seat: &str) -> bool {
        self.agents.can_run(seat) && !self.agents.chooses(seat)
    }
    fn end_sleep(&self, vm: &str) -> Res<()> {
        (self.end_sleep)(vm)
    }
    fn push_work(&self, work: &Unfinished) -> Res<()> {
        (self.push_work)(work)
    }
    fn renew_copy(&self, copy: &CodeCopy) -> Res<bool> {
        (self.renew_copy)(copy)
    }
}
