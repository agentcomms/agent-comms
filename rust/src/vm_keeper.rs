//! Keeps the VMs of the members running: src/vm-keeper.ts.

use crate::board::{Actor, LEADER, Vm};
use crate::brief::brief;
use crate::error::Res;
use crate::js::Fields;
use crate::refuse;
use crate::server::{Agents, Keeper};
use crate::timer::{Timer, every};
use crate::waker::Shared;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const MINUTE: i64 = 60_000;
/// A short break in the connection is no reason to act.
const BLINK: i64 = 15_000;
/// How long a VM gets to answer after it was started.
const PATIENCE: i64 = 4 * MINUTE;
const RETRY: i64 = 5 * MINUTE;
/// What the note of a VM starts with while its programs are installed.
pub const GETTING_READY: &str = "Installing";

/// Starts, stops or adds a VM, and gives the name of a new one. With "add", the name is the VM that the new one takes after.
pub type Act = dyn Fn(&str, &str) -> Res<Option<String>> + Send + Sync;
#[derive(Clone, Copy, PartialEq)]
enum Step {
    New,
    Started,
    Restarted,
    Problem,
}
pub struct KeeperOptions {
    /// None without the helper.
    pub act: Option<Box<Act>>,
    pub agents: Option<Arc<dyn Agents>>,
    pub cli: String,
}
struct Inner {
    board: Arc<Shared>,
    options: KeeperOptions,
    outages: Mutex<HashMap<String, (Step, i64)>>,
    /// VMs that something is being done to right now.
    busy: Mutex<HashSet<String>>,
}
/// Keeps the VM of every member on duty running, and moves a member out of one that is broken.
pub struct VmKeeper(Arc<Inner>);

impl Inner {
    fn round(&self) {
        let vms = match self.board.lock().vms() {
            Ok(vms) => vms,
            Err(error) => return eprintln!("The VMs could not be read: {error}"),
        };
        thread::scope(|scope| {
            for vm in &vms {
                scope.spawn(move || {
                    if let Err(error) = self.visit(vm) {
                        eprintln!("{}: {error}", vm.name);
                    }
                });
            }
        });
    }
    fn on_duty(&self, seat: &str) -> Res<bool> {
        Ok(self.board.lock().seat(seat)?.duty != "off")
    }
    fn now(&self) -> i64 {
        self.board.lock().now()
    }
    fn broken(&self, name: &str, why: &str) -> Res<()> {
        let now = self.now();
        self.outages.lock().insert(name.into(), (Step::Problem, now));
        self.board.lock().vm_problem(name, why)
    }
    /// Whether somebody on duty works in this machine, also in a place of their own there.
    fn lived_in(&self, vm: &Vm) -> Res<bool> {
        let board = self.board.lock();
        for seat in if vm.inside.is_some() { vm.seat.clone().into_iter().collect() } else { board.members_at(&vm.name)? } {
            if board.seat(&seat)?.duty != "off" {
                return Ok(true);
            }
        }
        Ok(false)
    }
    fn visit(&self, vm: &Vm) -> Res<()> {
        let name = &vm.name;
        if self.busy.lock().contains(name) {
            return Ok(());
        }
        if vm.state == "ready" {
            self.outages.lock().remove(name);
            if let (Some(seat), Some(agents)) = (&vm.seat, &self.options.agents)
                && self.on_duty(seat)?
            {
                agents.resume(seat);
            }
            return Ok(());
        }
        // Nobody works, so whoever turned it off keeps it off. It starts when work goes on.
        if self.board.lock().paused()? {
            self.outages.lock().remove(name);
            return self.board.lock().vm_rests(name);
        }
        // A new VM is watched until it was ready once, also without a member.
        let lived_in = self.lived_in(vm)?;
        if !lived_in && !self.board.lock().is_fresh(name, &vm.state)? {
            self.outages.lock().remove(name);
            // The problem of one that nobody has any more says why it was left.
            return if vm.seat.is_some() { self.board.lock().vm_rests(name) } else { Ok(()) };
        }
        let now = self.now();
        let (step, at) = *self.outages.lock().entry(name.clone()).or_insert((Step::New, now));
        let patience = match step {
            Step::New => BLINK,
            Step::Problem => RETRY,
            _ => PATIENCE,
        };
        // It answers already, and installs its programs.
        if now - at < patience || vm.note.starts_with(GETTING_READY) {
            return Ok(());
        }
        if vm.inside.is_none() && lived_in && self.board.lock().stays_off(name)? {
            self.outages.lock().remove(name);
            return self.board.lock().leave_off(name);
        }
        if let Some(machine) = &vm.inside {
            // Nothing is started or stopped for one of several, and the others show when the VM itself is down.
            let runs = self.board.lock().vms()?.iter().any(|one| one.name == *machine && one.state == "ready");
            return if runs && now - at >= PATIENCE { self.broken(name, &format!("Its account in {machine} does not answer. {}", vm.note)) } else { Ok(()) };
        }
        let Some(act) = &self.options.act else { return self.broken(name, "It does not answer. Start it with the program that runs your VMs.") };
        if step == Step::Restarted {
            return self.broken(name, format!("It runs, but does not answer, also after a restart. {}", vm.note).trim());
        }
        // Another round may have come here at the same moment.
        if !self.busy.lock().insert(name.clone()) {
            return Ok(());
        }
        let done = if step == Step::Started { act("stop", name).map(drop) } else { Ok(()) }.and_then(|()| act("start", name));
        let said = match done {
            Ok(_) => {
                let next = match step {
                    Step::New => Step::Started,
                    Step::Started => Step::Restarted,
                    _ => Step::Problem,
                };
                let now = self.now();
                self.outages.lock().insert(name.clone(), (next, now));
                Ok(())
            }
            Err(error) => self.broken(name, &format!("It could not be started. {error}")),
        };
        self.busy.lock().remove(name);
        said
    }
    fn move_out(&self, act: &Act, seat: &str, old: &str, clean: bool) -> Res<()> {
        // It may be past stopping. Its disk stays, so nothing in it is lost.
        // Whoever else works in it goes on.
        let alone = {
            let board = self.board.lock();
            let vms = board.vms()?;
            vms.iter().any(|vm| vm.name == old && vm.inside.is_none()) && !vms.iter().any(|vm| vm.inside.as_deref() == Some(old))
        };
        // One that works stays on until the new one is there: when that fails, its member goes on in it.
        if alone && !clean {
            let _ = act("stop", old);
        }
        let free = if clean { None } else { self.board.lock().vms()?.into_iter().find(|vm| vm.seat.is_none() && vm.problem.is_none() && vm.state == "ready").map(|vm| vm.name) };
        let vm = match free {
            Some(vm) => vm,
            None => act("add", old)?.unwrap_or_default(),
        };
        let moved = {
            let board = self.board.lock();
            // The leader may have moved or removed it during those minutes.
            if board.seat(seat)?.vm.as_deref() != Some(old) {
                return Ok(());
            }
            board.set_vm(&LEADER, &json!({ "seat": seat, "vm": vm }))?
        };
        let started = match &self.options.agents {
            Some(agents) if moved.has("code") => agents.start(seat, &brief(&self.options.cli, seat, &moved.words("code"), Some(&vm)), false),
            _ => Ok(()),
        };
        if alone && clean {
            let _ = act("stop", old);
        }
        // It has its VM already, so what went wrong here is no failed move.
        if let Err(error) = started {
            self.board.lock().raise(seat, &format!("it could not start in its new VM ({error})"), "Open the member in Chat.")?;
        }
        Ok(())
    }
}
impl VmKeeper {
    pub fn new(board: Arc<Shared>, options: KeeperOptions) -> Self {
        VmKeeper(Arc::new(Inner { board, options, outages: Mutex::default(), busy: Mutex::default() }))
    }
    /// Looks at every VM once, and waits for what it does to them.
    pub fn round(&self) {
        self.0.round();
    }
    pub fn start(&self) -> Timer {
        let keeper = self.0.clone();
        every(Duration::from_secs(3), Duration::from_secs(5), move || {
            // Nobody waits for it: starting one VM can take minutes, and the others go on.
            let keeper = keeper.clone();
            thread::spawn(move || keeper.round());
        })
    }
}
impl Keeper for VmKeeper {
    /// Tries a VM again from the start, without waiting for the next try.
    fn retry(&self, vm: &str) -> Res<Value> {
        self.0.outages.lock().insert(vm.into(), (Step::New, 0));
        let keeper = self.0.clone();
        thread::spawn(move || keeper.round());
        Ok(Value::Null)
    }
    /// Moves a member to another VM. It answers at once: making a VM takes minutes.
    fn replace(&self, actor: &Actor, input: &Value) -> Res<Value> {
        let keeper = self.0.clone();
        let board = keeper.board.lock();
        let may = board.may_replace_vm(actor, input)?;
        let (seat, vm) = (may.words("seat"), may.words("vm"));
        // A free VM may be meant for something else. It is taken only when the old one is broken.
        let clean = board.vms()?.iter().any(|one| one.name == vm && one.problem.is_none());
        if keeper.options.act.is_none() {
            refuse!("The helper for VMs is not installed, so the board cannot make one.");
        }
        if !keeper.busy.lock().insert(vm.clone()) {
            refuse!("The board is busy with {vm}. Try again in a few minutes.");
        }
        if let Err(error) = board.replacing_vm(actor, &seat, &vm, may["why"].as_str()) {
            keeper.busy.lock().remove(&vm);
            return Err(error);
        }
        drop(board);
        let answer = json!({ "seat": seat, "moving": true });
        thread::spawn(move || {
            let Some(act) = &keeper.options.act else { return };
            if let Err(error) = keeper.move_out(act, &seat, &vm, clean) {
                if let Err(error) = keeper.board.lock().stays_in_vm(&seat, &vm, &error.to_string(), clean) {
                    eprintln!("{vm}: {error}");
                }
            }
            keeper.busy.lock().remove(&vm);
        });
        Ok(answer)
    }
}
