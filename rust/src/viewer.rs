//! The machine with a graphics card that all agents share: src/viewer.ts.

use crate::error::{Error, Res};
use crate::http;
use crate::js::{cut, trim};
use crate::re;
use crate::server;
use crate::vms::{Input, Stop, in_vm, keys, tunnel};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

/// Where the browser of the 3D machine shows up inside each agent's VM. look.ts knows the same number.
pub const VIEWER_PORT: u16 = 47601;
/// The version that look.ts uses. Others refuse to talk to it.
pub const PLAYWRIGHT: &str = "1.66.1";
fn no(on: &bool) -> bool {
    !on
}
/// A machine with a graphics card that all agents share. Each starts a Playwright server on 127.0.0.1:47601.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Viewer {
    pub address: String,
    /// One that somebody made by hand: the command that starts its server. With `vm`, the board starts and stops it too, but installs nothing in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// What the VMs page calls it, and says about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    /// One that the board made: its VM, what runs in it ("windows" or "linux"), the card it shares, and whether the leader stopped it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub off: bool,
    /// How many processors the leader gave it. Without it, those it was made with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processors: Option<i64>,
    /// The same for its memory, in GB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<i64>,
    /// Whether it was ready once.
    #[serde(default, skip_serializing_if = "no")]
    pub done: bool,
}
/// The driver in a Windows VM must be the one of this PC, and must change with it. Linux needs none.
pub trait Driver: Send + Sync {
    fn version(&self, card: &str) -> Res<String>;
    /// Its files as a tar archive, relative to the folder of Windows.
    fn pack(&self, card: &str) -> Res<Box<dyn Read + Send>>;
}
/// What this PC does for a machine that the board made.
pub trait ViewerHost: Send + Sync {
    fn start(&self, vm: &str) -> Res<()>;
    fn driver(&self) -> Option<&dyn Driver>;
    /// Whether nobody works now. Then only the leader starts it.
    fn paused(&self) -> bool {
        false
    }
}
/// What the making of VMs needs of it.
pub trait ThreeD: Send + Sync {
    fn machine(&self) -> Option<Viewer>;
    /// Another machine, a change of it, or none.
    fn set(&self, machine: Option<Viewer>) -> Res<()>;
    /// Lets nobody in any more, and comes back when everybody there is done.
    fn empty(&self) {}
    fn open_again(&self) {}
}
/// Its processors when it is made: vm/helper.ps1 and kvm.rs.
pub const PROCESSORS: i64 = 4;
pub const MEMORY: i64 = 8;
/// A browser with a large game takes about two of its processors and 3 to 4 GB, measured, and its system takes about 3 GB. More at a time only make each other fail:
/// pages stop loading, and lose their graphics.
pub fn places(machine: &Viewer) -> usize {
    (machine.processors.unwrap_or(PROCESSORS) / 2).min((machine.memory.unwrap_or(MEMORY) - 3) / 4).max(2) as usize
}
/// One that stays longer than this no longer keeps the others out. A look may take almost ten minutes, and until then it needs its place.
const LONG_VISIT: Duration = Duration::from_secs(660);
#[derive(Default)]
struct Queue {
    there: Vec<(u64, Instant)>,
    waiting: VecDeque<u64>,
    held: bool,
    last: u64,
}
/// Who may look now. The others wait, and whoever came first goes first.
#[derive(Default)]
pub struct Turns(Mutex<Queue>, Condvar);
/// A place on the 3D machine, until it is dropped.
pub struct Turn(Arc<Turns>, u64);
impl Drop for Turn {
    fn drop(&mut self) {
        self.0.0.lock().there.retain(|(id, _)| *id != self.1);
        self.0.1.notify_all();
    }
}
impl Turns {
    /// Waits for a place. `places` is asked each time, because the leader can change it. None when `over` says that it is no use any more.
    pub fn enter(self: &Arc<Self>, places: &dyn Fn() -> usize, over: &dyn Fn() -> bool) -> Option<Turn> {
        let mut queue = self.0.lock();
        queue.last += 1;
        let id = queue.last;
        queue.waiting.push_back(id);
        loop {
            if over() {
                queue.waiting.retain(|one| *one != id);
                self.1.notify_all();
                return None;
            }
            queue.there.retain(|(_, since)| since.elapsed() < LONG_VISIT);
            if !queue.held && queue.waiting.front() == Some(&id) && queue.there.len() < places() {
                queue.waiting.pop_front();
                queue.there.push((id, Instant::now()));
                self.1.notify_all();
                return Some(Turn(self.clone(), id));
            }
            self.1.wait_for(&mut queue, Duration::from_secs(1));
        }
    }
    /// How many look now, and how many wait.
    pub fn now(&self) -> (usize, usize) {
        let queue = self.0.lock();
        (queue.there.len(), queue.waiting.len())
    }
    pub fn empty(&self) {
        let mut queue = self.0.lock();
        queue.held = true;
        while queue.held && !queue.there.is_empty() {
            self.1.wait_for(&mut queue, Duration::from_secs(1));
            queue.there.retain(|(_, since)| since.elapsed() < LONG_VISIT);
        }
    }
    pub fn open(&self) {
        self.0.lock().held = false;
        self.1.notify_all();
    }
}
/// The first lines of a request. They stay there for whoever gets the connection.
fn asks(from: &TcpStream) -> String {
    let (mut part, end) = ([0; 8192], Instant::now() + Duration::from_secs(5));
    let _ = from.set_read_timeout(Some(Duration::from_secs(5)));
    let mut said = String::new();
    while Instant::now() < end {
        let Ok(n @ 1..) = from.peek(&mut part) else { break };
        said = String::from_utf8_lossy(&part[..n]).to_ascii_lowercase();
        if said.contains("\r\n\r\n") || n == part.len() {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    let _ = from.set_read_timeout(None);
    said
}

const HOUR: Duration = Duration::from_secs(3600);
const NAME: &str = "The 3D machine";
fn free_port() -> Res<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

/// Installs what is missing in a machine that the board made. Gives the command that starts its server, or None when it restarts first.
fn prepare(machine: &Viewer, host: &dyn ViewerHost, note: &dyn Fn(&str)) -> Res<Option<String>> {
    let run = |command: &str, input: Input, seconds: u64, on_output: &mut dyn FnMut(&str)| in_vm(NAME, &machine.address, command, input, seconds, on_output);
    let mut progress = |all: &str| note(if re!(r"(?m)^node (done|v)").is_match(all) { "Installing the browser" } else { "Installing Node.js" });
    if machine.system.as_deref() == Some("linux") {
        let script = include_str!("../../vm/viewer.sh").replace("\r\n", "\n");
        run(&format!("PLAYWRIGHT={PLAYWRIGHT} bash -s"), script.as_str().into(), 1800, &mut progress)?;
        return Ok(Some("exec ~/viewer/start".into()));
    }
    let (Some(driver), Some(card)) = (host.driver(), machine.card.as_deref()) else { return Err(Error::Other("This PC has no driver for a Windows machine.".into())) };
    let version = driver.version(card)?;
    let script = include_str!("../../vm/viewer.ps1").replace("\r\n", "\n");
    let command = |more: &str| {
        format!(
            r#"powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[IO.File]::WriteAllText('C:\Users\agent\viewer.ps1', [Console]::In.ReadToEnd()); & 'C:\Users\agent\viewer.ps1' -Playwright {PLAYWRIGHT} -Driver '{version}'{more}; exit $LASTEXITCODE""#
        )
    };
    if re!(r"(?m)^driver wanted\s*$").is_match(&run(&command(""), script.as_str().into(), 1200, &mut progress)?) {
        note("Copying the driver of the graphics card");
        // A copy that broke off must not leave half a driver behind.
        run(r"(if exist C:\viewer\driver rmdir /s /q C:\viewer\driver) & mkdir C:\viewer\driver", "".into(), 30, &mut |_| {})?;
        run(r"tar -xf - -C C:\viewer\driver", Input::Stream(driver.pack(card)?), 1800, &mut |_| {})?;
        run(&command(" -NewDriver"), script.as_str().into(), 1200, &mut |_| {})?;
        return Ok(None);
    }
    Ok(Some(r"C:\viewer\start.cmd".into()))
}

struct State {
    machine: Option<Viewer>,
    ready: bool,
    /// What it does now, or what is wrong.
    note: String,
    /// Where the tunnel to its browser ends on this PC now.
    tunnel: u16,
    running: Option<Arc<Stop>>,
    started: bool,
    /// It is left off until work goes on.
    rests: bool,
    door: Option<u16>,
}
struct Inner {
    host: Option<Box<dyn ViewerHost>>,
    file: PathBuf,
    state: Mutex<State>,
    listeners: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>,
    closed: AtomicBool,
    turns: Arc<Turns>,
    /// It stops only for a moment, for another size.
    changing: AtomicBool,
}
/// Keeps the browser of the 3D machine running, and shows how it is.
pub struct ViewerWatch(Arc<Inner>);

/// Passes on what comes from one side, and closes both when it ends.
fn pass(mut from: TcpStream, mut to: TcpStream) {
    let mut part = [0; 65536];
    while let Ok(n @ 1..) = from.read(&mut part) {
        if to.write_all(&part[..n]).is_err() {
            break;
        }
    }
    let _ = to.shutdown(Shutdown::Both);
    let _ = from.shutdown(Shutdown::Both);
}
/// Whether the other side hung up. What it said before is still there, so only looking tells.
fn gone(from: &TcpStream) -> bool {
    if from.set_nonblocking(true).is_err() {
        return true;
    }
    let over = match from.peek(&mut [0; 1]) {
        Ok(0) => true,
        Err(error) => error.kind() != std::io::ErrorKind::WouldBlock,
        Ok(_) => false,
    };
    from.set_nonblocking(false).is_err() || over
}
impl Inner {
    fn tell(&self) {
        let listeners = self.listeners.lock().clone();
        for listener in listeners {
            listener();
        }
    }
    /// Changes the state, unless this round was called off. Gives whether it did.
    fn change(&self, signal: &Stop, with: impl FnOnce(&mut State) -> bool) -> bool {
        let changed = {
            let mut state = self.state.lock();
            !signal.aborted() && with(&mut state)
        };
        if changed {
            self.tell();
        }
        changed
    }
    fn say(&self, signal: &Stop, words: &str) {
        self.change(signal, |state| {
            let new = state.note != words;
            state.note = words.into();
            new
        });
    }
    fn save(&self, machine: Option<&Viewer>) -> Res<()> {
        match machine {
            Some(machine) => fs::write(&self.file, serde_json::to_string_pretty(machine)?)?,
            None => match fs::remove_file(&self.file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
                _ => {}
            },
        }
        Ok(())
    }
    fn way(&self) -> Option<u16> {
        let state = self.state.lock();
        state.ready.then_some(state.tunnel)
    }
    /// Whether it is there, or will be in a moment.
    fn comes(&self) -> bool {
        let state = self.state.lock();
        state.machine.as_ref().is_some_and(|machine| self.changing.load(Ordering::SeqCst) || !machine.off && !state.rests)
    }
    /// What look.ts asks first: whether there is a machine, whether it is ready, and how many are ahead when it is full.
    fn turn(&self) -> Value {
        let (there, waiting) = self.turns.now();
        let changing = self.changing.load(Ordering::SeqCst);
        let on = self.comes();
        let state = self.state.lock();
        let full = there >= state.machine.as_ref().map_or(0, places);
        json!({ "machine": on, "ready": state.ready && !changing, "ahead": if full || waiting > 0 { there + waiting } else { 0 }, "waiting": waiting })
    }
    /// The agents' VMs keep one address. Without a machine nothing answers there but the board, and never another program that got its port.
    fn let_in(self: &Arc<Self>, mut from: TcpStream) {
        let this = self.clone();
        thread::spawn(move || {
            let asked = asks(&from);
            if asked.starts_with("get /turn ") {
                let words = this.turn().to_string();
                let _ = from.read(&mut [0; 8192]);
                let _ = write!(from, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{words}", words.len());
                return;
            }
            // A browser is asked for over a WebSocket, and only that takes a place.
            let _turn = if asked.contains("upgrade: websocket") {
                let places = || {
                    let state = this.state.lock();
                    if state.ready { state.machine.as_ref().map_or(0, places) } else { 0 }
                };
                let over = || this.closed.load(Ordering::SeqCst) || !this.comes() || gone(&from);
                let Some(turn) = this.turns.enter(&places, &over) else { return };
                Some(turn)
            } else {
                None
            };
            let Some(tunnel) = this.way() else { return };
            let Ok(to) = TcpStream::connect(("127.0.0.1", tunnel)) else { return };
            let (Ok(from_too), Ok(to_too)) = (from.try_clone(), to.try_clone()) else { return };
            thread::spawn(move || pass(to_too, from_too));
            pass(from, to);
        });
    }

    /// Runs its server as long as the connection lasts, so nothing stays behind on the other side.
    fn serve(&self, it: &mut Viewer, command: &str, signal: &Stop) -> Res<()> {
        let port = free_port()?;
        let own = ["-tt", "-o", "ExitOnForwardFailure=yes", "-L", &format!("127.0.0.1:{port}:127.0.0.1:{VIEWER_PORT}")].map(String::from);
        let mut child = tunnel(&it.address, &own, Some(command), Stdio::piped(), Stdio::null())?;
        // Its server ends with its input, so that stays open.
        let _stdin = child.stdin.take();
        let child = Arc::new(Mutex::new(child));
        signal.owns(&child);
        let over = || !matches!(child.lock().try_wait(), Ok(None));
        let version = || match (&it.vm, self.host.as_ref().and_then(|host| host.driver()), &it.card) {
            (Some(_), Some(driver), Some(card)) => driver.version(card).ok(),
            _ => None,
        };
        let driver = version().filter(|version| !version.is_empty());
        let (mut checked, mut was, mut saved) = (Instant::now(), false, it.done);
        while !over() && !signal.aborted() {
            let now = http::load(&format!("http://127.0.0.1:{port}/"), &vec![], Duration::from_secs(4)).is_ok();
            if over() || signal.aborted() {
                break;
            }
            if now != was {
                was = now;
                let first = now && it.vm.is_some() && !saved;
                saved |= first;
                self.change(signal, |state| {
                    state.tunnel = port;
                    state.ready = now;
                    if now {
                        state.note.clear();
                    }
                    if first && let Some(machine) = &mut state.machine {
                        machine.done = true;
                        if let Err(error) = self.save(Some(machine)) {
                            eprintln!("{NAME}: {error}");
                        }
                    }
                    true
                });
            }
            if driver.is_some() && checked.elapsed() > HOUR {
                checked = Instant::now();
                // This PC has a newer driver. The next round brings it over.
                if version().is_some_and(|version| Some(&version) != driver.as_ref()) {
                    break;
                }
            }
            let end = Instant::now() + Duration::from_secs(if was { 15 } else { 3 });
            while Instant::now() < end && !signal.aborted() && !over() {
                signal.wait(Duration::from_millis(250));
            }
        }
        it.done = saved;
        signal.release(&child);
        self.change(signal, |state| std::mem::take(&mut state.ready));
        Ok(())
    }
    /// Gives whether it waits before the next round.
    fn round(&self, it: &mut Viewer, woken: &mut bool, signal: &Stop) -> Res<bool> {
        let mut command = it.command.clone();
        if let (Some(vm), Some(host)) = (it.vm.clone(), &self.host) {
            self.say(signal, if it.done || command.is_some() { "Starting" } else if it.system.as_deref() == Some("windows") { "Windows starts for the first time" } else { "Ubuntu starts for the first time" });
            if !*woken {
                *woken = true;
                host.start(&vm)?;
            }
            in_vm(NAME, &it.address, "exit 0", "".into(), 30, &mut |_| {})?;
            if command.is_none() {
                command = prepare(it, &**host, &|words| self.say(signal, words))?;
            }
            if command.is_none() {
                self.say(signal, "Starting again with the driver");
                signal.wait(Duration::from_secs(20));
                return Ok(false);
            }
        }
        if let (Some(command), false) = (command, signal.aborted()) {
            self.serve(it, &command, signal)?;
        }
        *woken = false;
        Ok(true)
    }
    fn rest(&self, signal: &Stop, on: bool) {
        self.change(signal, |state| std::mem::replace(&mut state.rests, on) != on);
    }
    /// `asked` when the leader wants it now, also while work is paused.
    fn keep(&self, mut it: Viewer, mut asked: bool, signal: &Stop) {
        let mut woken = false;
        while !signal.aborted() {
            if !asked && it.vm.is_some() && self.host.as_ref().is_some_and(|host| host.paused()) {
                self.rest(signal, true);
                signal.wait(Duration::from_secs(2));
                continue;
            }
            self.rest(signal, false);
            match self.round(&mut it, &mut woken, signal) {
                Ok(true) => asked = false,
                Ok(false) => continue,
                Err(error) => {
                    let words = error.to_string();
                    let why = cut(trim(&words).split('\n').next_back().unwrap_or(""), 300);
                    // It is still starting, which takes a few minutes the first time.
                    if !re!(r"(?i)timed out|refused|closed|reset|did not answer|No route|unreachable").is_match(why) {
                        self.say(signal, why);
                    }
                }
            }
            signal.wait(Duration::from_secs(10));
        }
    }
    /// Starts anew with the machine of now. The caller holds the state.
    fn begin(self: &Arc<Self>, state: &mut State, asked: bool) {
        if let Some(running) = state.running.take() {
            running.abort();
        }
        state.ready = false;
        state.rests = false;
        state.note.clear();
        let Some(machine) = state.machine.clone().filter(|machine| !machine.off && state.started) else { return };
        let signal = Arc::new(Stop::default());
        state.running = Some(signal.clone());
        let this = self.clone();
        thread::spawn(move || this.keep(machine, asked, &signal));
    }
}
impl ViewerWatch {
    /// Whether the agents can use a 3D machine, now or in a moment.
    pub fn comes(&self) -> bool {
        self.0.comes()
    }
    /// Without a file, the one beside the keys of the VMs.
    pub fn new(host: Option<Box<dyn ViewerHost>>, file: Option<&Path>) -> Res<Self> {
        let file = file.map_or_else(|| keys().join("viewer.json"), PathBuf::from);
        let machine = if file.exists() { serde_json::from_str(&fs::read_to_string(&file)?)? } else { None };
        let state = State { machine, ready: false, note: String::new(), tunnel: 0, running: None, started: false, rests: false, door: None };
        Ok(ViewerWatch(Arc::new(Inner { host, file, state: Mutex::new(state), listeners: Mutex::default(), closed: AtomicBool::new(false), turns: Arc::default(), changing: AtomicBool::new(false) })))
    }
    /// Keeps its browser running. Gives the port on this PC that leads to it, also when a machine comes only later.
    pub fn start(&self) -> Res<u16> {
        let door = TcpListener::bind(("127.0.0.1", 0))?;
        let port = door.local_addr()?.port();
        let inner = self.0.clone();
        thread::spawn(move || {
            for from in door.incoming() {
                if inner.closed.load(Ordering::SeqCst) {
                    return;
                }
                if let Ok(from) = from {
                    inner.let_in(from);
                }
            }
        });
        let mut state = self.0.state.lock();
        state.door = Some(port);
        state.started = true;
        self.0.begin(&mut state, false);
        Ok(port)
    }
    pub fn stop(&self) {
        let door = {
            let mut state = self.0.state.lock();
            if let Some(running) = state.running.take() {
                running.abort();
            }
            state.ready = false;
            state.started = false;
            state.door.take()
        };
        self.0.closed.store(true, Ordering::SeqCst);
        // It waits for a visitor, and this is the last one.
        if let Some(port) = door {
            let _ = TcpStream::connect(("127.0.0.1", port));
        }
    }
}
impl ThreeD for ViewerWatch {
    fn machine(&self) -> Option<Viewer> {
        self.0.state.lock().machine.clone()
    }
    fn set(&self, machine: Option<Viewer>) -> Res<()> {
        let saved = {
            let mut state = self.0.state.lock();
            state.machine = machine;
            let saved = self.0.save(state.machine.as_ref());
            self.0.begin(&mut state, true);
            saved
        };
        self.0.tell();
        saved
    }
    fn empty(&self) {
        self.0.changing.store(true, Ordering::SeqCst);
        self.0.turns.empty();
    }
    fn open_again(&self) {
        self.0.changing.store(false, Ordering::SeqCst);
        self.0.turns.open();
    }
}
impl server::Viewer for ViewerWatch {
    /// What the VMs page shows, or null when there is no such machine. `made` says whether the board made it, so that it can start, stop and delete it.
    fn state(&self) -> Value {
        let (looking, waiting) = self.0.turns.now();
        let state = self.0.state.lock();
        state.machine.as_ref().map_or(Value::Null, |machine| {
            json!({
                "name": machine.name.as_deref().unwrap_or("3D machine"), "about": machine.about.as_deref().unwrap_or(""), "address": machine.address,
                "ready": state.ready, "note": state.note, "made": machine.vm.as_ref().is_some_and(|vm| !vm.is_empty()), "off": machine.off || state.rests,
                "processors": machine.processors.unwrap_or(PROCESSORS), "memory": machine.memory.unwrap_or(MEMORY), "places": places(machine), "looking": looking, "waiting": waiting
            })
        })
    }
    fn on_change(&self, listener: Box<dyn Fn() + Send + Sync>) {
        self.0.listeners.lock().push(listener.into());
    }
}
