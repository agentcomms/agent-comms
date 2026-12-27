//! Installs the programs of the agents, and knows whether somebody is signed in to them: src/sign-in.ts.

use crate::agents;
use crate::cli::uuid;
use crate::error::{Error, Res};
use crate::js::{cut, len};
use crate::program::{ProgramId, SignIn, Way};
use crate::programs;
use crate::refuse;
use crate::server::{self, Terminal};
use crate::timer::later;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin};
use std::sync::Arc;
use std::sync::mpsc::{Sender, channel};
use std::thread;
use std::time::Duration;

/// Whether the program of an agent is there and somebody is signed in: "out" waits for the leader.
#[derive(Clone, Copy, Debug, PartialEq)]
enum AccessState {
    Checking,
    Installing,
    Failed,
    Out,
    Ready,
}
impl AccessState {
    fn words(self) -> &'static str {
        match self {
            AccessState::Checking => "checking",
            AccessState::Installing => "installing",
            AccessState::Failed => "failed",
            AccessState::Out => "out",
            AccessState::Ready => "ready",
        }
    }
}
/// What there is to know of a program. One that nobody knows needs nothing.
fn access(program: &str) -> (Option<&'static str>, Option<&'static SignIn>) {
    ProgramId::of(program).map_or((None, None), |id| {
        let program = programs::program(id);
        (program.install, program.sign_in.as_ref())
    })
}
/// What the page has to know of the ways to sign in: all but their commands.
pub struct Ways;
impl server::Programs for Ways {
    fn ways(&self, program: &str) -> Vec<Value> {
        let shown = |way: &Way| {
            let mut shown = json!({ "id": way.id, "name": way.name, "about": way.about });
            if way.code {
                shown["code"] = true.into();
            }
            shown
        };
        access(program).1.map(|sign_in| sign_in.ways.iter().map(shown).collect()).unwrap_or_default()
    }
}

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
struct Inner {
    run: Box<Run>,
    open_terminal: Box<OpenTerminal>,
    ready: Box<Ready>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    known: Mutex<HashMap<String, Shared>>,
    terminals: Mutex<HashMap<String, Open>>,
    listeners: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>,
}
/// Installs the program of an agent in its VM, and knows whether somebody is signed in there.
/// The user signs in to the unmodified program, in a terminal that leads straight into the VM. What goes through it is never kept, logged or looked at.
pub struct SignIns(Arc<Inner>);

impl Inner {
    fn of(&self, vm: &str, program: &str) -> AccessState {
        let (install, sign_in) = access(program);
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
        let (install, sign_in) = access(program);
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
            if let (Some(install), AccessState::Checking | AccessState::Installing | AccessState::Failed) = (install, state) {
                self.set(vm, &known, AccessState::Installing, "");
                (self.run)(vm, install, 900)?;
            }
            let inside = match sign_in {
                Some(sign_in) => (sign_in.signed_in)(&(self.run)(vm, sign_in.status, 60)?).map_err(Error::Other)? && !known.lock().refused,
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
    pub fn new(run: Box<Run>, open_terminal: Box<OpenTerminal>, ready: Box<Ready>, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Self {
        SignIns(Arc::new(Inner { run, open_terminal, ready, now, known: Mutex::default(), terminals: Mutex::default(), listeners: Mutex::default() }))
    }
    pub fn close_all(&self) {
        self.0.terminals.lock().values().for_each(Open::kill);
    }
}
impl agents::Access for SignIns {
    fn of(&self, vm: &str, program: ProgramId) -> &'static str {
        self.0.of(vm, program.id()).words()
    }
    /// The program itself said that nobody is signed in.
    fn lost(&self, vm: &str) {
        let known = self.0.known.lock().get(vm).cloned();
        if let Some(known) = known {
            known.lock().refused = true;
            self.0.set(vm, &known, AccessState::Out, "");
        }
    }
}
/// Passes on what a terminal shows, until it ends or nobody listens any more.
fn show(mut from: impl Read + Send + 'static, to: Sender<Vec<u8>>) {
    thread::spawn(move || {
        let mut part = [0; 4096];
        while let Ok(n @ 1..) = from.read(&mut part) {
            if to.send(part[..n].to_vec()).is_err() {
                return;
            }
        }
    });
}
impl server::SignIns for SignIns {
    fn of(&self, vm: &str, program: &str) -> String {
        self.0.of(vm, program).words().into()
    }
    fn note(&self, vm: &str) -> String {
        let known = self.0.known.lock().get(vm).cloned();
        known.map_or(String::new(), |known| known.lock().note.clone())
    }
    /// Called often while a VM is connected. It does something only when it is time to, and then it waits for that.
    fn look(&self, vm: &str, program: &str) -> Res<()> {
        self.0.look(vm, program);
        Ok(())
    }
    /// Looks again at once, such as after somebody signed in, or when the leader presses Try again.
    fn again(&self, vm: &str) {
        self.0.again(vm);
    }

    /// Takes the login out of the VM, with the program's own command.
    fn sign_out(&self, vm: &str, program: &str) -> Res<()> {
        let Some(sign_in) = access(program).1.filter(|_| self.0.of(vm, program) == AccessState::Ready) else { refuse!("Nobody is signed in here.") };
        (self.0.run)(vm, sign_in.out, 60)?;
        self.0.again(vm);
        self.0.look(vm, program);
        Ok(())
    }

    /// Runs the program's own sign-in in a terminal. `way` is one of those that the program has, so nobody can run anything else here.
    fn open(&self, vm: &str, program: &str, way: &str) -> Res<Terminal> {
        let Some(chosen) = access(program).1.and_then(|sign_in| sign_in.ways.iter().find(|one| one.id == way)) else { refuse!("This program has no such way to sign in.") };
        if matches!(self.0.of(vm, program), AccessState::Checking | AccessState::Installing | AccessState::Failed) {
            refuse!("The program is not installed yet. Try again in a minute.");
        }
        let others: Vec<String> = self.0.terminals.lock().iter().filter(|(_, one)| one.vm == vm).map(|(id, _)| id.clone()).collect();
        for id in others {
            self.0.close(&id);
        }
        let id = uuid()?;
        let mut child = (self.0.open_terminal)(vm, chosen.command)?;
        let (keys, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let child = Arc::new(Mutex::new(child));
        self.0.terminals.lock().insert(id.clone(), Open { vm: vm.into(), child: child.clone(), keys: Arc::new(Mutex::new(keys)) });
        let (say, output) = channel();
        // The page sees the end of it when the last of these is gone.
        stdout.into_iter().for_each(|from| show(from, say.clone()));
        stderr.into_iter().for_each(|from| show(from, say.clone()));
        let (inner, vm, program, mine) = (self.0.clone(), vm.to_string(), program.to_string(), id.clone());
        thread::spawn(move || {
            while matches!(child.lock().try_wait(), Ok(None)) {
                thread::sleep(Duration::from_millis(50));
            }
            inner.terminals.lock().remove(&mine);
            drop(say);
            inner.again(&vm);
            inner.look(&vm, &program);
        });
        Ok(Terminal { id, output })
    }
    fn type_keys(&self, id: &str, keys: &str) -> Res<()> {
        let Some(to) = self.0.terminals.lock().get(id).map(|one| one.keys.clone()) else { refuse!("This terminal is closed.") };
        if len(keys) > 10_000 {
            refuse!("That is too much at once.");
        }
        if let Some(to) = to.lock().as_mut() {
            let _ = to.write_all(keys.as_bytes()).and_then(|()| to.flush());
        }
        Ok(())
    }
    fn close(&self, id: &str) {
        self.0.close(id);
    }
    fn on_change(&self, listener: Box<dyn Fn() + Send + Sync>) {
        self.0.listeners.lock().push(listener.into());
    }
}
