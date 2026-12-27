//! Installs the programs of the agents, and knows whether somebody is signed in to them: src/sign-in.ts.

use crate::error::{Error, Res};
use crate::js::{cut, len};
use crate::refuse;
use crate::secret::random;
use crate::timer::later;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Write;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::thread;
use std::time::Duration;

/// Whether the program of an agent is there and somebody is signed in: "out" waits for the leader.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessState {
    Checking,
    Installing,
    Failed,
    Out,
    Ready,
}
/// One of the program's own ways to sign in.
#[derive(Clone, Debug)]
pub struct Way {
    pub id: String,
    pub command: String,
}
/// For a program where the user signs in inside the VM, and not with a key of the board: `signIn` in src/program.ts.
#[derive(Clone)]
pub struct SignIn {
    pub status: String,
    pub signed_in: fn(&str) -> Res<bool>,
    pub out: String,
    pub ways: Vec<Way>,
}
/// What this needs to know of a program.
#[derive(Clone, Default)]
pub struct Access {
    pub install: Option<String>,
    pub sign_in: Option<SignIn>,
}
/// Gives that for the id of a program.
pub type Programs = dyn Fn(&str) -> Access + Send + Sync;

struct Known {
    program: String,
    state: AccessState,
    /// Why it failed.
    note: String,
    next: i64,
    busy: bool,
    /// The program refused the sign-in that its status command found good.
    refused: bool,
}
type Shared = Arc<Mutex<Known>>;
/// Runs a command in a VM and gives what it printed.
pub type Run = dyn Fn(&str, &str, u64) -> Res<String> + Send + Sync;
/// Starts a command in a VM with a terminal of its own, whose keys and screen are the input and output of the process here.
pub type OpenTerminal = dyn Fn(&str, &str) -> Res<Child> + Send + Sync;
/// Called when a program can be used from now on.
pub type Ready = dyn Fn(&str) + Send + Sync;

const SOON: i64 = 15_000;
const LATER: i64 = 5 * 60_000;
/// So long the terminal gets to end by itself after Ctrl+C.
const GOODBYE: Duration = Duration::from_secs(1);

struct Open {
    vm: String,
    child: Arc<Mutex<Child>>,
    keys: Arc<Mutex<Option<ChildStdin>>>,
}
impl Open {
    fn kill(&self) {
        let _ = self.child.lock().kill();
    }
}
/// An open terminal, for the page. What it shows goes straight there, and is never kept, logged or looked at.
pub struct Terminal {
    pub id: String,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
    /// Gives the number that it ended with, once it has.
    pub over: Receiver<Option<i32>>,
}

struct Inner {
    programs: Box<Programs>,
    run: Box<Run>,
    open_terminal: Box<OpenTerminal>,
    ready: Box<Ready>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    known: Mutex<HashMap<String, Shared>>,
    terminals: Mutex<HashMap<String, Open>>,
    listeners: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>,
}
/// Installs the program of an agent in its VM, and knows whether somebody is signed in there.
/// The user signs in to the unmodified program, in a terminal that leads straight into the VM.
pub struct SignIns(Arc<Inner>);

impl Inner {
    fn of(&self, vm: &str, program: &str) -> AccessState {
        let Access { install, sign_in } = (self.programs)(program);
        if install.is_none() && sign_in.is_none() {
            return AccessState::Ready;
        }
        let known = self.known.lock().get(vm).cloned();
        known.map_or(AccessState::Checking, |known| {
            let known = known.lock();
            if known.program == program { known.state } else { AccessState::Checking }
        })
    }
    fn set(&self, vm: &str, known: &Shared, state: AccessState, note: &str) {
        {
            let mut known = known.lock();
            if known.state == state && known.note == note {
                return;
            }
            known.state = state;
            known.note = note.into();
        }
        if state == AccessState::Ready {
            (self.ready)(vm);
        }
        let listeners = self.listeners.lock().clone();
        for listener in listeners {
            listener();
        }
    }
    fn look(&self, vm: &str, program: &str) {
        let Access { install, sign_in } = (self.programs)(program);
        if install.is_none() && sign_in.is_none() {
            self.known.lock().remove(vm);
            return;
        }
        let known = {
            let mut all = self.known.lock();
            match all.get(vm).filter(|known| known.lock().program == program) {
                Some(known) => known.clone(),
                None => {
                    let known = Arc::new(Mutex::new(Known { program: program.into(), state: AccessState::Checking, note: String::new(), next: 0, busy: false, refused: false }));
                    all.insert(vm.into(), known.clone());
                    known
                }
            }
        };
        let state = {
            let mut known = known.lock();
            if known.busy || (self.now)() < known.next {
                return;
            }
            known.busy = true;
            known.state
        };
        let ask = || -> Res<()> {
            if let (Some(install), AccessState::Checking | AccessState::Installing | AccessState::Failed) = (&install, state) {
                self.set(vm, &known, AccessState::Installing, "");
                (self.run)(vm, install, 900)?;
            }
            let inside = match &sign_in {
                Some(sign_in) => (sign_in.signed_in)(&(self.run)(vm, &sign_in.status, 60)?)? && !known.lock().refused,
                None => true,
            };
            self.set(vm, &known, if inside { AccessState::Ready } else { AccessState::Out }, "");
            known.lock().next = (self.now)() + if inside { LATER } else { SOON };
            Ok(())
        };
        if let Err(error) = ask() {
            // A lost connection says nothing about a sign-in that was good before.
            let state = known.lock().state;
            if state != AccessState::Ready && state != AccessState::Out {
                self.set(vm, &known, AccessState::Failed, cut(error.to_string().split('\n').next_back().unwrap_or(""), 300));
            }
            known.lock().next = (self.now)() + LATER;
        }
        known.lock().busy = false;
    }
    fn again(&self, vm: &str) {
        let known = self.known.lock().get(vm).cloned();
        if let Some(known) = known {
            let mut known = known.lock();
            known.next = 0;
            known.refused = false;
        }
    }
    fn close(&self, id: &str) {
        let Some((child, keys)) = self.terminals.lock().get(id).map(|one| (one.child.clone(), one.keys.clone())) else { return };
        // The program in the VM ends by itself. Without this it would wait there for a code that never comes.
        if let Some(mut keys) = keys.lock().take() {
            let _ = keys.write_all(b"\x03");
        }
        later(GOODBYE, move || drop(child.lock().kill()));
    }
}
impl SignIns {
    pub fn new(programs: Box<Programs>, run: Box<Run>, open_terminal: Box<OpenTerminal>, ready: Box<Ready>, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Self {
        SignIns(Arc::new(Inner { programs, run, open_terminal, ready, now, known: Mutex::default(), terminals: Mutex::default(), listeners: Mutex::default() }))
    }
    pub fn on_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        self.0.listeners.lock().push(Arc::new(listener));
    }

    pub fn of(&self, vm: &str, program: &str) -> AccessState {
        self.0.of(vm, program)
    }
    pub fn note(&self, vm: &str) -> String {
        let known = self.0.known.lock().get(vm).cloned();
        known.map_or(String::new(), |known| known.lock().note.clone())
    }
    /// Called often while a VM is connected. It does something only when it is time to, and then it waits for that.
    pub fn look(&self, vm: &str, program: &str) {
        self.0.look(vm, program);
    }
    /// Looks again at once, such as after somebody signed in, or when the leader presses Try again.
    pub fn again(&self, vm: &str) {
        self.0.again(vm);
    }
    /// The program itself said that nobody is signed in.
    pub fn lost(&self, vm: &str) {
        let known = self.0.known.lock().get(vm).cloned();
        if let Some(known) = known {
            known.lock().refused = true;
            self.0.set(vm, &known, AccessState::Out, "");
        }
    }

    /// Takes the login out of the VM, with the program's own command.
    pub fn sign_out(&self, vm: &str, program: &str) -> Res<()> {
        let Some(sign_in) = (self.0.programs)(program).sign_in.filter(|_| self.of(vm, program) == AccessState::Ready) else { refuse!("Nobody is signed in here.") };
        (self.0.run)(vm, &sign_in.out, 60)?;
        self.again(vm);
        self.look(vm, program);
        Ok(())
    }

    /// Runs the program's own sign-in in a terminal. `way` is one of those that the program has, so nobody can run anything else here.
    pub fn open(&self, vm: &str, program: &str, way: &str) -> Res<Terminal> {
        let ways = (self.0.programs)(program).sign_in.map(|sign_in| sign_in.ways).unwrap_or_default();
        let Some(chosen) = ways.into_iter().find(|one| one.id == way) else { refuse!("This program has no such way to sign in.") };
        if matches!(self.of(vm, program), AccessState::Checking | AccessState::Installing | AccessState::Failed) {
            refuse!("The program is not installed yet. Try again in a minute.");
        }
        let others: Vec<String> = self.0.terminals.lock().iter().filter(|(_, one)| one.vm == vm).map(|(id, _)| id.clone()).collect();
        for id in others {
            self.close(&id);
        }
        let id = uuid()?;
        let mut child = (self.0.open_terminal)(vm, &chosen.command)?;
        let (keys, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (Some(stdout), Some(stderr)) = (stdout, stderr) else {
            let _ = child.kill();
            return Err(Error::Other("The terminal has no screen.".into()));
        };
        let child = Arc::new(Mutex::new(child));
        self.0.terminals.lock().insert(id.clone(), Open { vm: vm.into(), child: child.clone(), keys: Arc::new(Mutex::new(keys)) });
        let (say, over) = channel();
        let (inner, vm, program, mine) = (self.0.clone(), vm.to_string(), program.to_string(), id.clone());
        thread::spawn(move || {
            let code = loop {
                match child.lock().try_wait() {
                    Ok(None) => {}
                    Ok(Some(status)) => break status.code(),
                    Err(_) => break None,
                }
                thread::sleep(Duration::from_millis(50));
            };
            inner.terminals.lock().remove(&mine);
            let _ = say.send(code);
            inner.again(&vm);
            inner.look(&vm, &program);
        });
        Ok(Terminal { id, stdout, stderr, over })
    }
    pub fn type_keys(&self, id: &str, keys: &str) -> Res<()> {
        let Some(to) = self.0.terminals.lock().get(id).map(|one| one.keys.clone()) else { refuse!("This terminal is closed.") };
        if len(keys) > 10_000 {
            refuse!("That is too much at once.");
        }
        if let Some(to) = to.lock().as_mut() {
            let _ = to.write_all(keys.as_bytes()).and_then(|()| to.flush());
        }
        Ok(())
    }
    pub fn close(&self, id: &str) {
        self.0.close(id);
    }
    pub fn close_all(&self) {
        self.0.terminals.lock().values().for_each(Open::kill);
    }
}
/// `randomUUID()`
pub fn uuid() -> Res<String> {
    let mut bytes = random::<16>()?;
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok([&hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]].join("-"))
}
