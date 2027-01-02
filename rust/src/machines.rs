//! Makes, changes and deletes VMs, one at a time: src/machines.ts.

use crate::board::{LEADER, Vm, account_at};
use crate::error::{Error, Res};
use crate::exec;
use crate::hyperv::HyperV;
use crate::js::{Fields, json_number, number_words, trim, unique};
use crate::kvm::Kvm;
use crate::server;
use crate::viewer::{Driver, MEMORY, ThreeD, Viewer};
use crate::vm_design::{Design, design, free_number, limits, standard};
use crate::vms::{self, keys};
use crate::waker::Shared;
use crate::{re, refuse};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

/// GB of memory for each agent, when the board chooses who shares a VM. The leader can put more into one.
const EACH: i64 = 2;

/// A graphics card of this PC that VMs can share. Memory is in GB, or None when nobody knows it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Card {
    pub id: String,
    pub name: String,
    pub memory: Option<i64>,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Sizes {
    pub processors: i64,
    pub memory: i64,
    pub dynamic: bool,
    pub disk: i64,
}
impl From<&Design> for Sizes {
    fn from(design: &Design) -> Self {
        Sizes { processors: design.processors, memory: design.memory, dynamic: design.dynamic, disk: design.disk }
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub name: String,
    pub number: i64,
    pub ssh_key: String,
    #[serde(flatten)]
    pub sizes: Sizes,
}
/// What the 3D machine is made of. `iso` and `share`, in percent of the card's memory, are for Windows only.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerOrder {
    pub name: String,
    pub number: i64,
    pub ssh_key: String,
    pub card: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iso: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub share: Option<i64>,
}
/// A new VM. It hands back its identity, so that the first contact is already checked.
#[derive(Clone, Debug, PartialEq)]
pub struct Made {
    pub address: String,
    pub host_key: String,
}
/// Whatever makes the VMs of this board. The board itself only needs their address, and talks to them over SSH.
pub trait VmHost: Send + Sync {
    /// Whether it is ready to make VMs here.
    fn installed(&self) -> bool;
    /// Whether it must be updated before it can make, change or delete VMs.
    fn outdated(&self) -> bool;
    fn update(&self) -> Res<()>;
    /// How many more VMs fit.
    fn room(&self) -> i64;
    /// Makes a VM and starts it.
    fn add(&self, vm: &Order) -> Res<Made>;
    fn change(&self, name: &str, sizes: &Sizes) -> Res<()>;
    fn start(&self, name: &str) -> Res<()>;
    fn stop(&self, name: &str) -> Res<()>;
    fn delete(&self, name: &str) -> Res<()>;
    /// What runs in the machine with a graphics card that all agents share: "windows" or "linux". It starts, stops and goes like any other VM.
    fn system(&self) -> &'static str;
    /// The cards that it could share.
    fn cards(&self) -> Res<Vec<Card>>;
    /// Makes and starts it. The board installs its browser afterwards, over SSH: vm/viewer.ps1 or vm/viewer.sh.
    fn add_viewer(&self, order: &ViewerOrder) -> Res<Made>;
    fn driver(&self) -> Option<&dyn Driver> {
        None
    }
    /// Makes an account for another agent in a VM that runs, or removes it with all its files.
    fn add_account(&self, vm: &Vm, account: &str) -> Res<()> {
        vms::add_account(vm, account)
    }
    fn delete_account(&self, vm: &Vm, account: &str) -> Res<()> {
        vms::delete_account(vm, account)
    }
}

/// The key that opens the VMs. Only this account may read it, or SSH refuses to use it.
fn ssh_key() -> Res<String> {
    let file = keys().join("id_ed25519");
    if !file.exists() {
        let run = |program: &str, args: &[&str]| {
            let mut command = exec::command(program);
            command.args(args);
            exec::run(command, None, Duration::from_secs(60)).map(drop).map_err(|error| Error::Other(error.message))
        };
        let folder = keys();
        fs::create_dir_all(&folder)?;
        #[cfg(unix)]
        fs::set_permissions(&folder, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        if cfg!(windows) {
            let user = std::env::var("USERNAME").unwrap_or_default();
            run("icacls", &[&folder.to_string_lossy(), "/inheritance:r", "/grant:r", &format!("{user}:(OI)(CI)F"), "SYSTEM:(OI)(CI)F"])?;
        }
        run("ssh-keygen", &["-q", "-t", "ed25519", "-N", "", "-C", "agent-comms", "-f", &file.to_string_lossy()])?;
    }
    Ok(trim(&fs::read_to_string(file.with_extension("pub"))?).split(' ').take(2).collect::<Vec<_>>().join(" "))
}

/// Something that is being done to a VM, so the page can show it from the first moment. A failed "add" or "change" stays until it is dismissed.
#[derive(Clone, Debug, Serialize)]
pub struct Job {
    pub id: i64,
    pub action: String,
    pub name: Option<String>,
    pub since: i64,
    pub error: Option<String>,
    /// Who moves into a new one.
    pub seat: Option<String>,
}
impl Job {
    /// Whether it goes on, or waits for its turn.
    fn runs(&self) -> bool {
        self.error.as_ref().is_none_or(String::is_empty)
    }
}

/// What makes the VMs on this PC.
pub fn vm_host() -> Arc<dyn VmHost> {
    if cfg!(target_os = "linux") { Arc::new(Kvm) } else { Arc::new(HyperV) }
}
/// The next VM may get this address, and it has another identity.
fn forget(address: &str) -> Res<()> {
    let hosts = keys().join("known_hosts");
    if hosts.exists() {
        let start = format!("{address} ");
        let left: Vec<String> = fs::read_to_string(&hosts)?.split('\n').filter(|line| !line.starts_with(&start)).map(String::from).collect();
        fs::write(hosts, left.join("\n"))?;
    }
    Ok(())
}
type Listener = Arc<dyn Fn() + Send + Sync>;
/// Whether this agent is in the middle of a turn.
pub type AtWork = dyn Fn(&str) -> bool + Send + Sync;
#[derive(Default)]
struct Jobs {
    all: Vec<Job>,
    count: i64,
    /// What was asked, so that it can be tried again without asking for it again.
    asked: HashMap<i64, Value>,
}
/// One thing at a time, in the order in which it was asked for.
#[derive(Default)]
struct Turns {
    /// The next number to give out, and the one whose turn it is.
    now: Mutex<(u64, u64)>,
    next: Condvar,
}
struct Turn<'a>(&'a Turns);
impl Turns {
    fn take(&self) -> u64 {
        let mut now = self.now.lock();
        now.0 += 1;
        now.0 - 1
    }
    fn wait(&self, mine: u64) -> Turn<'_> {
        let mut now = self.now.lock();
        while now.1 != mine {
            self.next.wait(&mut now);
        }
        Turn(self)
    }
}
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.now.lock().1 += 1;
        self.0.next.notify_all();
    }
}
struct Inner {
    board: Arc<Shared>,
    host: Arc<dyn VmHost>,
    three_d: Option<Arc<dyn ThreeD>>,
    at_work: Box<AtWork>,
    jobs: Mutex<Jobs>,
    turns: Turns,
    /// Held from the look at the other jobs until the new one is among them, so that two calls never both find the way free.
    front: Mutex<()>,
    listeners: Mutex<Vec<Listener>>,
}
type Work = Box<dyn FnOnce(&Inner) -> Res<Value> + Send>;
/// What a call came to: an answer, or work that waits for its turn.
enum Begun {
    Done(Value),
    Queued { turn: u64, job: i64, keep_error: bool, work: Work },
}
/// Adds, changes, starts, stops and deletes VMs, one at a time, and shows how far each one is.
pub struct Machines(Arc<Inner>);

impl Inner {
    fn tell(&self) {
        let listeners = self.listeners.lock().clone();
        for listener in listeners {
            listener();
        }
    }
    fn drop_job(&self, id: f64) {
        self.jobs.lock().all.retain(|job| job.id as f64 != id);
        self.tell();
    }
    fn some(&self, test: impl Fn(&Job) -> bool) -> bool {
        self.jobs.lock().all.iter().any(test)
    }
    /// Makes a VM with a free number, and remembers its identity. Another board on this PC may have a number already.
    fn make(&self, add: &dyn Fn(i64, String) -> Res<Made>) -> Res<String> {
        let mut used: Vec<String> = self.board.lock().vms()?.into_iter().map(|one| account_at(&one.address).1.to_string()).collect();
        used.extend(self.three_d.as_ref().and_then(|three_d| three_d.machine()).map(|machine| machine.address));
        loop {
            let number = free_number(&used, None)?;
            match ssh_key().and_then(|key| add(number, key)) {
                Ok(Made { address, host_key }) => {
                    forget(&address)?;
                    let mut hosts = fs::OpenOptions::new().append(true).create(true).open(keys().join("known_hosts"))?;
                    hosts.write_all(format!("{address} {host_key}\n").as_bytes())?;
                    return Ok(address);
                }
                Err(error) if re!(r"^The number \d+ is taken").is_match(&error.to_string()) => used.push(format!("10.87.0.{number}")),
                Err(error) => return Err(error),
            }
        }
    }
    /// The caller holds `front`, and tells the listeners afterwards.
    fn queue(&self, action: &str, name: Option<String>, seat: Option<String>, input: &Value, keep_error: bool, work: impl FnOnce(&Inner, i64) -> Res<Value> + Send + 'static) -> Begun {
        let since = self.board.lock().now();
        let mut jobs = self.jobs.lock();
        jobs.count += 1;
        let id = jobs.count;
        let Jobs { all, asked, .. } = &mut *jobs;
        asked.retain(|id, _| all.iter().any(|one| one.id == *id));
        asked.insert(id, input.clone());
        all.push(Job { id, action: action.into(), name, since, error: None, seat });
        Begun::Queued { turn: self.turns.take(), job: id, keep_error, work: Box::new(move |inner| work(inner, id)) }
    }
    /// Waits for its turn, and does it.
    fn finish(&self, begun: Begun) -> Res<Value> {
        let (turn, job, keep_error, work) = match begun {
            Begun::Done(answer) => return Ok(answer),
            Begun::Queued { turn, job, keep_error, work } => (turn, job, keep_error, work),
        };
        let _turn = self.turns.wait(turn);
        let done = work(self);
        match &done {
            Err(error) if keep_error => {
                if let Some(job) = self.jobs.lock().all.iter_mut().find(|one| one.id == job) {
                    job.error = Some(error.to_string());
                }
                self.tell();
            }
            _ => self.drop_job(job as f64),
        }
        done
    }

    /// The one machine with a graphics card. Nobody lives in it, so it is not among the VMs of the board.
    fn three_d_act(&self, action: &str, input: &Value) -> Res<Begun> {
        let Some(three_d) = self.three_d.clone() else { refuse!("This board cannot make a 3D machine.") };
        if action == "add-3d" {
            let free = || -> Res<()> {
                if three_d.machine().is_some() {
                    refuse!("There is a 3D machine already.");
                }
                if self.some(|other| other.action == action && other.runs()) {
                    refuse!("The 3D machine is being made already.");
                }
                Ok(())
            };
            free()?;
            if self.host.outdated() {
                refuse!("Update the VM helper first. The button is on the VMs page.");
            }
            let system = self.host.system();
            let windows = system == "windows";
            let Some(card) = self.host.cards()?.into_iter().find(|one| input["card"] == one.id.as_str()) else { refuse!("Choose a graphics card of this PC.") };
            // Windows puts quotes around a path that somebody copied.
            let iso = input.words("iso");
            let iso = re!(r#"^"(.*)"$"#).replace(trim(&iso), "$1").into_owned();
            let share = json_number(input.number("share")).as_i64().unwrap_or(0);
            if windows {
                if !re!(r"^[A-Za-z]:\\.+\.[Ii][Ss][Oo]$").is_match(&iso) {
                    refuse!("Give the whole path of a Windows ISO on this PC, such as D:\\Windows.iso.");
                }
                if !Path::new(&iso).exists() {
                    refuse!("There is no file {iso}.");
                }
                if !(5..=75).contains(&share) {
                    refuse!("Share 5 to 75 percent of the graphics memory.");
                }
            }
            let _front = self.front.lock();
            // Looking for the cards took a moment, and a second machine would be one too many.
            free()?;
            self.jobs.lock().all.retain(|other| other.action != action);
            return Ok(self.queue(action, None, None, input, true, move |this, _| {
                let vm = this.board.lock().name_for_vm(&Value::Null, Some("agent-3d"))?;
                let address = this.make(&|number, ssh_key| {
                    let (iso, share) = if windows { (Some(format!("{}{}", iso[..1].to_uppercase(), &iso[1..])), Some(share)) } else { (None, None) };
                    this.host.add_viewer(&ViewerOrder { name: vm.clone(), number, ssh_key, card: card.id.clone(), iso, share })
                })?;
                let part = match card.memory {
                    Some(memory) if windows && memory > 0 => format!("about {} GB of the {}", number_words(((memory * share) as f64 / 10.0).round() / 10.0), card.name),
                    _ => format!("a share of the {}", card.name),
                };
                let about = if windows { format!("Windows, 8 GB of memory, {part}") } else { format!("Ubuntu, up to 8 GB of memory, {part}") };
                three_d.set(Some(Viewer { vm: Some(vm.clone()), address, system: Some(system.into()), card: Some(card.id), about: Some(about), ..Viewer::default() }))?;
                this.board.lock().log("leader", "vm.add", &json!({ "vm": vm }))?;
                Ok(Value::Null)
            }));
        }
        let Some(now) = three_d.machine() else { refuse!("The board did not make this machine, so it cannot do that.") };
        let Some(vm) = now.vm.clone().filter(|vm| !vm.is_empty()) else { refuse!("The board did not make this machine, so it cannot do that.") };
        if !["start-3d", "stop-3d", "delete-3d", "change-3d"].contains(&action) {
            refuse!("The 3D machine can be added, changed, started, stopped or deleted.");
        }
        if action == "delete-3d" && self.host.outdated() {
            refuse!("Update the VM helper first. The button is on the VMs page.");
        }
        let _front = self.front.lock();
        if self.some(|other| other.action.ends_with("-3d") && other.runs()) {
            refuse!("Wait until the 3D machine is done with the last thing.");
        }
        if action == "change-3d" {
            let (processors, most) = (json_number(input.number("processors")).as_i64().unwrap_or(0), limits().processors);
            if !(2..=most).contains(&processors) {
                refuse!("Give the 3D machine 2 to {most} processors.");
            }
            let memory = if input.has("memory") { json_number(input.number("memory")).as_i64().unwrap_or(0) } else { now.memory.unwrap_or(MEMORY) };
            if !(8..=64).contains(&memory) {
                refuse!("Give the 3D machine 8 to 64 GB of memory.");
            }
            return Ok(self.queue(action, None, None, input, true, move |this, _| {
                // Nobody is interrupted. Whoever wants to look meanwhile waits.
                three_d.empty();
                let change = || -> Res<()> {
                    // Otherwise the board would start it again in the middle.
                    three_d.set(Some(Viewer { off: true, ..now.clone() }))?;
                    // Its disk stays as it was made.
                    let linux = now.system.as_deref() == Some("linux");
                    this.host.change(&vm, &Sizes { processors, memory, dynamic: linux, disk: if linux { 60 } else { 80 } })
                };
                let changed = change();
                let new = if changed.is_ok() {
                    let about = now.about.as_deref().map(|about| re!(r"\d+ GB of memory").replace(about, format!("{memory} GB of memory")).into_owned());
                    Viewer { processors: Some(processors), memory: Some(memory), about, ..now }
                } else {
                    now
                };
                let on = three_d.set(Some(new));
                three_d.open_again();
                changed.and(on)?;
                this.board.lock().log("leader", "vm.changed", &json!({ "vm": vm, "processors": processors, "memory": memory }))?;
                Ok(json!({ "vm": vm }))
            }));
        }
        // Otherwise the board would start it again at once.
        if action != "start-3d" {
            three_d.set(Some(Viewer { off: true, ..now.clone() }))?;
        }
        let what = action.replacen("-3d", "", 1);
        Ok(self.queue(action, None, None, input, false, move |this, _| {
            match what.as_str() {
                "start" => three_d.set(Some(Viewer { off: false, ..now }))?,
                "stop" => this.host.stop(&vm)?,
                _ => {
                    this.host.delete(&vm)?;
                    forget(&now.address)?;
                    three_d.set(None)?;
                }
            }
            this.board.lock().log("leader", &format!("vm.{what}"), &json!({ "vm": vm }))?;
            Ok(json!({ "vm": vm }))
        }))
    }
    /// Gives another agent a place in a VM: an account of its own there.
    fn share(&self, vm: &Vm, seat: Option<&str>, more: &[String]) -> Res<Value> {
        let (name, all) = {
            let board = self.board.lock();
            (board.name_for_vm(&Value::Null, seat)?, board.vms()?)
        };
        let taken = |account: &str| all.iter().any(|one| one.address == format!("{account}@{}", vm.address));
        let Some(account) = (2..=9).map(|n| format!("agent-{n}")).find(|account| !taken(account)) else { refuse!("{} is full. Choose another VM.", vm.name) };
        self.host.add_account(vm, &account)?;
        let design = Design { processors: vm.processors, memory: vm.memory, dynamic: vm.dynamic, disk: vm.disk, programs: unique(vm.programs.iter().chain(more).cloned()) };
        self.board.lock().add_vm(&LEADER, &json!({ "name": name, "address": format!("{account}@{}", vm.address), "design": design }))
    }
    /// Checks what was asked, and puts it in the queue when it takes long.
    fn begin(&self, input: &Value) -> Res<Begun> {
        let done = |answer: Value| Ok(Begun::Done(answer));
        let action = input.string("action");
        let asked = |key: &str| input.truthy(key).then(|| input.string(key));
        if action == "dismiss" {
            self.drop_job(input.number("id"));
            return done(Value::Null);
        }
        if !self.host.installed() {
            refuse!("The helper for VMs is not installed.");
        }
        if action == "update-helper" {
            let updated = self.host.update();
            self.tell();
            return updated.map(|()| Begun::Done(Value::Null));
        }
        if action == "cards" {
            return done(json!({ "system": self.host.system(), "cards": self.host.cards()? }));
        }
        if action.ends_with("-3d") {
            return self.three_d_act(&action, input);
        }
        let _front = self.front.lock();
        let board = self.board.lock();
        let wanted = input.at(if action == "add" { "like" } else { "name" });
        let all = board.vms()?;
        let old = all.iter().find(|vm| *wanted == vm.name.as_str()).cloned();
        if action == "share" {
            let Some(vm) = old.filter(|vm| vm.inside.is_none()) else { refuse!("There is no such VM.") };
            if vm.state != "ready" {
                refuse!("{} must run for this. Start it first.", vm.name);
            }
            drop(board);
            let seat = asked("seat");
            let more = if input.has("programs") { design(&json!({ "programs": input["programs"] }), &Design { programs: vec![], ..standard() }, &limits())?.programs } else { vec![] };
            return Ok(self.queue(&action, None, seat.clone(), input, true, move |this, _| this.share(&vm, seat.as_deref(), &more)));
        }
        // What a place in a VM shares with the others there goes to that VM.
        if let Some(Vm { inside: Some(machine), .. }) = &old
            && ["start", "stop"].contains(&action.as_str())
        {
            let mut whole = input.clone();
            whole["name"] = json!(machine);
            drop(board);
            drop(_front);
            return self.begin(&whole);
        }
        if action == "delete"
            && let Some(vm) = &old
        {
            let others: Vec<&str> = all.iter().filter(|one| one.inside.as_ref() == Some(&vm.name)).map(|one| one.seat.as_deref().unwrap_or(&one.name)).collect();
            if !others.is_empty() {
                refuse!("{} also works in this VM. Move or delete that first.", others.join(" and "));
            }
        }
        let now = match &old {
            Some(vm) => Design { processors: vm.processors, memory: vm.memory, dynamic: vm.dynamic, disk: vm.disk, programs: vm.programs.clone() },
            None => board.usual_design()?,
        };
        let next = design(input, &now, &limits())?;
        let sizes = Sizes::from(&next);
        let hardware = sizes != Sizes::from(&now);
        if action == "add" {
            board.name_for_vm(input.at("name"), None)?;
        } else if old.is_none() {
            refuse!("There is no such VM.");
        }
        let needs = match action.as_str() {
            "change" => hardware,
            // Every helper can delete, and one that is out of date must not keep a VM that nobody wants.
            action => action == "add",
        };
        if needs && self.host.outdated() {
            refuse!("Update the VM helper first. The button is on the VMs page.");
        }
        if *input.at("usual") == true {
            board.set_usual_design(&LEADER, &next)?;
        }
        if action == "add" {
            let (wanted, seat) = (input.at("name").clone(), asked("seat"));
            // A new try takes the place of the one that failed, not of one for somebody else.
            self.jobs.lock().all.retain(|other| other.runs() || other.action != action || other.seat != seat);
            drop(board);
            return Ok(self.queue(&action, asked("name"), seat.clone(), input, true, move |this, job| {
                let vm = this.board.lock().name_for_vm(&wanted, seat.as_deref())?;
                if let Some(job) = this.jobs.lock().all.iter_mut().find(|one| one.id == job) {
                    job.name = Some(vm.clone());
                }
                this.tell();
                let address = this.make(&|number, ssh_key| this.host.add(&Order { name: vm.clone(), number, ssh_key, sizes }))?;
                this.board.lock().add_vm(&LEADER, &json!({ "name": vm, "address": address, "design": next }))
            }));
        }
        let Some(vm) = old else { refuse!("There is no such VM.") };
        if action == "change" {
            if let (true, Some(machine)) = (hardware, &vm.inside) {
                refuse!("Its size is that of {machine}. Change it there.");
            }
            // Programs are installed from inside, while the VM runs.
            if !hardware {
                board.keep_vm_later(&vm.name, None)?;
                board.set_design(&LEADER, &vm.name, &next)?;
                return done(Value::Null);
            }
            // A new size restarts the VM, so the agent in it ends its turn first, and begins no other one.
            let mut later = json!(next);
            later["action"] = json!(action);
            later["name"] = json!(vm.name);
            board.keep_vm_later(&vm.name, Some(&later))?;
            drop(board);
            if *input.at("now") != true && all.iter().filter(|one| one.machine() == vm.name).filter_map(|one| one.seat.as_ref()).any(|seat| (self.at_work)(seat)) {
                return done(json!({ "vm": vm.name, "later": true }));
            }
            self.jobs.lock().all.retain(|other| other.runs() || other.action != action || other.name.as_ref() != Some(&vm.name));
            return Ok(self.queue(&action, Some(vm.name.clone()), None, input, true, move |this, _| {
                let changed = this.host.change(&vm.name, &sizes);
                let board = this.board.lock();
                board.keep_vm_later(&vm.name, None)?;
                changed?;
                board.set_design(&LEADER, &vm.name, &next)?;
                Ok(json!({ "vm": vm.name }))
            }));
        }
        drop(board);
        let what = action.clone();
        Ok(self.queue(&action, Some(vm.name.clone()), None, input, false, move |this, _| {
            match what.as_str() {
                "delete" if vm.inside.is_some() => {
                    // Without its machine, there is nothing left of it.
                    let machine = this.board.lock().vms()?.into_iter().find(|one| Some(&one.name) == vm.inside.as_ref());
                    if let Some(machine) = machine {
                        this.host.delete_account(&machine, account_at(&vm.address).0)?;
                    }
                    this.board.lock().remove_vm(&LEADER, &vm.name)?;
                    return Ok(Value::Null);
                }
                "delete" => {
                    this.host.delete(&vm.name)?;
                    forget(&vm.address)?;
                    this.board.lock().remove_vm(&LEADER, &vm.name)?;
                    return Ok(Value::Null);
                }
                "start" => this.host.start(&vm.name)?,
                "stop" => this.host.stop(&vm.name)?,
                _ => refuse!("A VM can be added, changed, started, stopped or deleted."),
            }
            this.board.lock().vm_switched(&vm.name, &what)?;
            Ok(json!({ "vm": vm.name }))
        }))
    }
}
impl Machines {
    pub fn new(board: Arc<Shared>, host: Arc<dyn VmHost>, three_d: Option<Arc<dyn ThreeD>>, at_work: Box<AtWork>) -> Self {
        Machines(Arc::new(Inner { board, host, three_d, at_work, jobs: Mutex::default(), turns: Turns::default(), front: Mutex::default(), listeners: Mutex::default() }))
    }
}
impl server::Machines for Machines {
    fn installed(&self) -> bool {
        self.0.host.installed()
    }
    fn outdated(&self) -> bool {
        self.0.host.installed() && self.0.host.outdated()
    }
    /// Waits until it is done, except for a new 3D machine: that takes long, and the page shows how it goes.
    fn act(&self, input: &Value) -> Res<Value> {
        let begun = self.0.begin(input)?;
        self.0.tell();
        if *input.at("action") == "add-3d" {
            let inner = self.0.clone();
            thread::spawn(move || inner.finish(begun));
            return Ok(json!({ "making": true }));
        }
        self.0.finish(begun)
    }
    fn jobs(&self) -> Vec<Value> {
        self.0.jobs.lock().all.iter().map(|job| json!(job)).collect()
    }
    fn room(&self) -> i64 {
        let making = self.0.jobs.lock().all.iter().filter(|job| job.action.starts_with("add") && job.runs()).count();
        self.0.host.room() - making as i64
    }
    fn shared(&self, near: &str) -> Option<String> {
        let all = self.0.board.lock().vms().ok()?;
        let near = all.iter().find(|vm| vm.name == near).map(|vm| vm.machine().to_string());
        let coming: Vec<String> = {
            let jobs = self.0.jobs.lock();
            jobs.all.iter().filter(|job| job.action == "share" && job.runs()).filter_map(|job| Some(jobs.asked.get(&job.id)?.string("name"))).collect()
        };
        let agents = |vm: &Vm| all.iter().filter(|one| one.machine() == vm.name && (one.inside.is_some() || one.seat.is_some())).count() + coming.iter().filter(|name| **name == vm.name).count();
        let free = all.iter().filter(|vm| vm.inside.is_none() && vm.state == "ready" && (agents(vm) as i64) < vm.memory / EACH);
        free.min_by_key(|vm| (Some(&vm.name) != near.as_ref(), agents(vm))).map(|vm| vm.name.clone())
    }
    fn again(&self, id: f64) -> Res<Value> {
        let jobs = self.0.jobs.lock();
        match jobs.all.iter().find(|job| job.id as f64 == id && !job.runs()).and_then(|job| jobs.asked.get(&job.id)) {
            Some(input) => Ok(input.clone()),
            None => refuse!("That is gone. Make a new VM."),
        }
    }
    /// Gives VMs their new size when the agent in them no longer works. Called often, and it waits for nothing.
    fn due(&self) {
        let look = || -> Res<()> {
            let (waiting, vms) = {
                let board = self.0.board.lock();
                (board.vm_later()?, board.vms()?)
            };
            for (name, mut input) in waiting {
                let Some(vm) = vms.iter().find(|one| one.name == name) else {
                    self.0.board.lock().keep_vm_later(&name, None)?;
                    continue;
                };
                if self.0.some(|job| job.name.as_ref() == Some(&name) && job.runs()) || vms.iter().filter(|one| one.machine() == vm.name).filter_map(|one| one.seat.as_ref()).any(|seat| (self.0.at_work)(seat)) {
                    continue;
                }
                input["now"] = json!(true);
                // The page shows why it failed.
                if let Ok(begun) = self.0.begin(&input) {
                    self.0.tell();
                    let inner = self.0.clone();
                    thread::spawn(move || inner.finish(begun));
                }
            }
            Ok(())
        };
        if let Err(error) = look() {
            eprintln!("The new sizes of VMs could not be read: {error}");
        }
    }
    fn on_change(&self, listener: Box<dyn Fn() + Send + Sync>) {
        self.0.listeners.lock().push(listener.into());
    }
}
