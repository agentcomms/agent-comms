//! Keeps the VMs connected, set up and in step with the board: src/vms.ts.
//!
//! One thing is different: the `board` command in a VM is this program itself, built for Linux by rust/build-linux.sh.

use crate::away::Place;
use crate::board::{Vm, account_at};
use crate::error::{Error, Res};
use crate::hold::{Way, attach, hold};
use crate::home::{home, user_home};
use crate::js::{cut, len, number_words, slice, trim, truthy};
use crate::looked::LARGEST;
use crate::mcp::{commands, set_up_for, wire};
use crate::picture::hex;
use crate::program::ProgramId;
use crate::secret::unseal;
use crate::server::SignIns;
use crate::timer::{Timer, every};
use crate::vm_design::program;
use crate::vm_keeper::GETTING_READY;
use crate::vm_keys::{Delivery, apply_keys};
use crate::waker::Shared;
use crate::{base_disk, exec, kvm, mcp_check, re};
use base64::{Engine, prelude::BASE64_STANDARD};
use parking_lot::{Condvar, Mutex};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, LazyLock};
use std::thread;
use std::time::{Duration, Instant};

/// Holds the key that opens the VMs, and who they are.
pub fn keys() -> PathBuf {
    home().join("vms")
}
/// The program that connects to the VMs.
pub static SSH: LazyLock<String> = LazyLock::new(|| {
    if !cfg!(windows) {
        return "ssh".into();
    }
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(root).join("System32").join("OpenSSH").join("ssh.exe").to_string_lossy().into_owned()
});
const SETUP: &str = include_str!("../../vm/setup.sh");
/// The only part that still runs in Node there, because Playwright needs it. It imports no other file of the board.
const LOOK: &str = include_str!("../../src/look.ts");

pub fn login() -> Vec<String> {
    let mut all = vec!["-i".into(), keys().join("id_ed25519").to_string_lossy().into_owned(), "-o".into(), format!("UserKnownHostsFile=\"{}\"", keys().join("known_hosts").to_string_lossy().replace('\\', "/"))];
    for option in ["StrictHostKeyChecking=yes", "BatchMode=yes", "IdentitiesOnly=yes", "ConnectTimeout=8", "ServerAliveInterval=10", "ServerAliveCountMax=3", "ForwardAgent=no"] {
        all.extend(["-o".into(), option.into()]);
    }
    all
}
fn target(address: &str) -> String {
    let (account, at) = account_at(address);
    format!("{account}@{at}")
}
/// The port in a VM that leads to the board. Each account has its own, because the port is what tells the board who calls.
fn board_port_of(address: &str) -> u16 {
    47600 + 10 * account_at(address).0.strip_prefix("agent-").and_then(|n| n.parse::<u16>().ok()).unwrap_or(0)
}
/// The login of the first agent opens the account of the next one too. Its home is closed to the others.
pub fn add_account(vm: &Vm, account: &str) -> Res<()> {
    let make = format!(
        "set -e; id {account} >/dev/null 2>&1 || sudo useradd -m -s /bin/bash {account}; sudo chmod 700 /home/{account} \"$HOME\"; \
         sudo install -d -m 700 -o {account} -g {account} /home/{account}/.ssh /home/{account}/.agent-comms; \
         sudo install -m 600 -o {account} -g {account} ~/.ssh/authorized_keys /home/{account}/.ssh/authorized_keys; \
         echo '{account} ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/90-{account} >/dev/null; sudo chmod 440 /etc/sudoers.d/90-{account}"
    );
    quiet(vm, &make, "", 60).map(drop)
}
pub fn delete_account(vm: &Vm, account: &str) -> Res<()> {
    let end = format!("sudo pkill -KILL -u {account}; sleep 1; sudo userdel -r {account} 2>/dev/null; sudo rm -f /etc/sudoers.d/90-{account}; ! id {account} >/dev/null 2>&1");
    quiet(vm, &end, "", 60).map(drop)
}
/// Starts SSH to a VM: its own arguments, the login, and the command there.
fn ssh(address: &str, own: &[String], command: Option<&str>, stdin: Stdio, stdout: Stdio, stderr: Stdio) -> Res<Child> {
    let mut ssh = exec::command(&SSH);
    ssh.args(["-F", "none"]).args(own).args(login()).arg(target(address)).args(command);
    ssh.stdin(stdin).stdout(stdout).stderr(stderr).spawn().map_err(|error| Error::Other(if error.kind() == std::io::ErrorKind::NotFound { format!("spawn {} ENOENT", *SSH) } else { error.to_string() }))
}
/// Leads a port of the VM or of this PC to the other side, for as long as the process runs. `own` are the arguments of SSH for it.
pub fn tunnel(address: &str, own: &[String], command: Option<&str>, stdin: Stdio, stderr: Stdio) -> Res<Child> {
    ssh(address, own, command, stdin, Stdio::null(), stderr)
}

/// What a command in a VM reads.
pub enum Input {
    Bytes(Vec<u8>),
    Stream(Box<dyn Read + Send>),
}
impl From<&str> for Input {
    fn from(words: &str) -> Self {
        Input::Bytes(words.as_bytes().to_vec())
    }
}
enum Heard {
    Out(Vec<u8>),
    OutOver,
    ErrOver(Vec<u8>),
    /// What it should read could not be read here.
    Broken(String),
}
/// The end of a text, in units of UTF-16.
fn tail(words: &str, most: usize) -> &str {
    let all = len(words);
    slice(words, all.saturating_sub(most), all)
}
/// Runs one shell command in the VM. Input goes through stdin, so no secret shows up in a list of processes.
pub fn in_vm(name: &str, address: &str, command: &str, input: Input, seconds: u64, on_output: &mut dyn FnMut(&str)) -> Res<String> {
    let child = ssh(address, &[], Some(command), Stdio::piped(), Stdio::piped(), Stdio::piped())?;
    talk(name, child, input, seconds, on_output)
}
/// The part of `in_vm` that works with any program.
pub fn talk(name: &str, mut child: Child, input: Input, seconds: u64, on_output: &mut dyn FnMut(&str)) -> Res<String> {
    let end = Instant::now() + Duration::from_secs(seconds);
    let (say, heard) = channel();
    let (stdin, mut stdout, mut stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let out_say = say.clone();
    thread::spawn(move || {
        let mut part = [0; 16384];
        while let Some(Ok(n)) = stdout.as_mut().map(|from| from.read(&mut part)) {
            if n == 0 || out_say.send(Heard::Out(part[..n].to_vec())).is_err() {
                break;
            }
        }
        let _ = out_say.send(Heard::OutOver);
    });
    let err_say = say.clone();
    thread::spawn(move || {
        let mut all = Vec::new();
        let _ = stderr.as_mut().map(|from| from.read_to_end(&mut all));
        let _ = err_say.send(Heard::ErrOver(all));
    });
    thread::spawn(move || {
        let Some(mut to) = stdin else { return };
        // The other side may stop reading early. Then its answer says why.
        match input {
            Input::Bytes(all) => drop(to.write_all(&all)),
            Input::Stream(mut from) => {
                let mut part = vec![0; 65536];
                loop {
                    match from.read(&mut part) {
                        Ok(0) => break,
                        Ok(n) if to.write_all(&part[..n]).is_err() => break,
                        Ok(_) => {}
                        // The input stays open until the program is stopped, so that it does not take a part for the whole.
                        Err(error) => {
                            let _ = say.send(Heard::Broken(error.to_string()));
                            thread::sleep(Duration::from_secs(2));
                            break;
                        }
                    }
                }
            }
        }
    });
    let stop = |child: &mut Child| {
        let _ = child.kill();
        let _ = child.wait();
    };
    let late = || Err(Error::Other(format!("{name} did not answer in {seconds} seconds.")));
    let (mut out, mut err, mut open) = (Vec::new(), Vec::new(), 2);
    while open > 0 {
        match heard.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Ok(Heard::Out(part)) => {
                out.extend(part);
                on_output(&String::from_utf8_lossy(&out));
            }
            Ok(Heard::OutOver) => open -= 1,
            Ok(Heard::ErrOver(all)) => {
                err = all;
                open -= 1;
            }
            Ok(Heard::Broken(why)) => {
                stop(&mut child);
                return Err(Error::Other(why));
            }
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {
                stop(&mut child);
                return late();
            }
        }
    }
    let code = exec::wait(&mut child, end.saturating_duration_since(Instant::now()));
    let out = String::from_utf8_lossy(&out).into_owned();
    match code {
        Some(0) => Ok(out),
        None if Instant::now() >= end => late(),
        _ => {
            let err = String::from_utf8_lossy(&err);
            let words = tail(trim(if err.is_empty() { &out } else { &err }), 400);
            Err(Error::Other(if words.is_empty() { format!("The command in {name} ended with code {}.", code.map_or("null".into(), |code| code.to_string())) } else { words.into() }))
        }
    }
}
fn quiet(vm: &Vm, command: &str, input: impl Into<Input>, seconds: u64) -> Res<String> {
    in_vm(&vm.name, &vm.address, command, input.into(), seconds, &mut |_| {})
}
/// A picture that an agent looked at.
pub fn read_picture(vm: &Vm, path: &str) -> Res<Vec<u8>> {
    let said = quiet(vm, &picture_command(), format!("{path}\n").as_str(), 30)?;
    BASE64_STANDARD.decode(trim(&said)).map_err(|error| Error::Other(error.to_string()))
}
/// The path comes through stdin, so nothing in it is a command.
pub fn picture_command() -> String {
    format!("IFS= read -r path && test -f \"$path\" && head -c {} -- \"$path\" | base64 -w0", LARGEST + 1)
}

fn digest(value: &str) -> String {
    hex(&Sha256::digest(value))[..16].into()
}

/// Where this program lies for the VMs, built for Linux.
pub fn linux_program() -> PathBuf {
    match std::env::var_os("AGENT_COMMS_LINUX_PROGRAM").filter(|path| !path.is_empty()) {
        Some(path) => path.into(),
        None => std::env::current_exe().unwrap_or_default().with_file_name("agent-comms-linux"),
    }
}
/// Reads the program for the VMs, and says in plain words what is wrong with it.
pub fn read_linux_program(file: &Path) -> Res<Vec<u8>> {
    let Ok(program) = std::fs::read(file) else {
        return Err(Error::Other(format!("The program for the VMs is missing. Build it with rust/build-linux.sh and put it here: {}", file.display())));
    };
    // The first bytes of a program for Linux, for 64 bits and x86.
    if program.len() < 20 || !program.starts_with(b"\x7fELF\x02") || program[18..20] != [62, 0] {
        return Err(Error::Other(format!("This is not the program for the VMs, which is one for Linux: {}", file.display())));
    }
    Ok(program)
}
/// Puts the program in its place when all of it has arrived. An agent may run the old one meanwhile, so that one is never written to.
pub fn place_program(sum: &str) -> String {
    format!(
        "set -e; sudo mkdir -p /opt/agent-comms; new=/opt/agent-comms/agent-comms.$$; trap 'sudo rm -f \"$new\"' EXIT; sudo tee \"$new\" >/dev/null; \
         echo \"{sum}  $new\" | sha256sum -c --status - || {{ echo 'The program for the VM did not arrive whole.' >&2; exit 1; }}; \
         sudo chmod 755 \"$new\"; sudo mv -f \"$new\" /opt/agent-comms/agent-comms"
    )
}
/// Writes what starts the two commands of an agent. vm/setup.sh makes a `board` that needs Node, and this one takes its place.
pub fn place_commands() -> String {
    // The file is replaced as a whole: a shell reads a script while it runs it.
    format!(
        "set -e\nmkdir -p /opt/agent-comms/src\necho '{{\"type\":\"module\"}}' > /opt/agent-comms/package.json\nbase64 -d > /opt/agent-comms/src/look.ts <<'END'\n{}\nEND\n\
         cat > /usr/local/bin/board.new <<'END'\n#!/bin/sh\nAGENT_COMMS_HOME=\"$HOME/.agent-comms\" exec /opt/agent-comms/agent-comms \"$@\"\nEND\n\
         cat > /usr/local/bin/gh.new <<'END'\n#!/bin/sh\nAGENT_COMMS_HOME=\"$HOME/.agent-comms\" exec /opt/agent-comms/agent-comms gh \"$@\"\nEND\n\
         chmod 755 /usr/local/bin/board.new /usr/local/bin/gh.new\nmv -f /usr/local/bin/board.new /usr/local/bin/board\nmv -f /usr/local/bin/gh.new /usr/local/bin/gh\n",
        base64::Engine::encode(&base64::prelude::BASE64_STANDARD, LOOK)
    )
}
/// Installs or updates the software in the VM, when this copy of the board has a newer list of it.
fn set_up(vm: &Vm, note: &dyn Fn(&str)) -> Res<()> {
    // Without it nothing works there, so that comes before what takes minutes.
    let program = read_linux_program(&linux_program())?;
    // Another agent may work in this VM already, so its `board` must not change to the one with Node, not even for a moment.
    let script = SETUP.replace("\r\n", "\n").replace("exec node /opt/agent-comms/src/cli.ts", "exec /opt/agent-comms/agent-comms");
    let mark = digest(&script);
    // The board in TypeScript does not know this mark, so it would bring back its own `board`.
    let ours = format!("{mark}-rust");
    let before = quiet(vm, "cat ~/.agent-comms/setup 2>/dev/null || true", "", 30)?;
    if trim(&before) != mark && trim(&before) != ours {
        note("Git and build tools");
        let command = format!("set -o pipefail; cat > ~/setup.sh && bash ~/setup.sh 2>&1 | tee ~/setup.log || {{ tail -n 4 ~/setup.log >&2; exit 1; }}; echo {mark} > ~/.agent-comms/setup");
        // setup.sh says when each part is done.
        in_vm(&vm.name, &vm.address, &command, script.as_str().into(), 1500, &mut |all| {
            if re!(r"(?m)^node v").is_match(all) {
                note(if re!(r"(?m)^vibe ").is_match(all) { "the board's command" } else { "Vibe" });
            } else if re!(r"(?m)^tools done$").is_match(all) {
                note("Node.js");
            }
        })?;
    }
    let sum = hex(&Sha256::digest(&program));
    let there = quiet(vm, "sha256sum /opt/agent-comms/agent-comms 2>/dev/null || true", "", 30)?;
    if there.split(' ').next() != Some(sum.as_str()) {
        note("the board's command");
        quiet(vm, &place_program(&sum), Input::Bytes(program), 300)?;
    }
    quiet(vm, "sudo sh", place_commands().as_str(), 30)?;
    // vm/setup.sh writes the port of the first agent there.
    quiet(vm, &format!("echo '{{\"port\":{}}}' > ~/.agent-comms/server.json", board_port_of(&vm.address)), "", 30)?;
    if trim(&before) != ours {
        quiet(vm, &format!("echo {ours} > ~/.agent-comms/setup"), "", 30)?;
    }
    Ok(())
}

/// What the note about a VM's programs starts with when some are missing. Saving its settings tries them again.
pub const MISSING: &str = "Not installed:";
fn programs_mark(vm: &Vm) -> String {
    let mut programs = vm.programs.clone();
    programs.sort();
    digest(&json!(programs).to_string())
}
fn find(board: &Shared, name: &str) -> Res<Vm> {
    board.lock().vms()?.into_iter().find(|vm| vm.name == name).ok_or_else(|| Error::Other(format!("There is no VM named {name} any more.")))
}
/// Why a program could not be installed, from what was printed. It says why from the first error on, or else in the last line.
/// SSH's own words about a lost connection end up here too.
pub fn why_not(message: &str) -> String {
    let words: Vec<String> = message.split('\n').map(|line| trim(&re!(r"^[\s\x{2500}-\x{25ff}\x{d7}]+").replace(line, "")).to_string()).filter(|line| !line.is_empty()).collect();
    let start = words.iter().position(|line| re!(r"(?i)error|^E: |no solution").is_match(line)).unwrap_or(words.len().saturating_sub(1));
    cut(&words[start..].join(" "), 220).into()
}
/// Installs the programs that the leader chose for this VM. One that fails does not stop the others.
fn install_programs(board: &Shared, name: &str, note: &dyn Fn(&str)) -> Res<()> {
    let vm = find(board, name)?;
    if vm.programs.is_empty() || vm.programs_note.starts_with(MISSING) {
        return Ok(());
    }
    let mark = programs_mark(&vm);
    let said = quiet(&vm, "cat ~/.agent-comms/programs 2>/dev/null || true", "", 30)?;
    let mut done: Map<String, Value> = serde_json::from_str(if trim(&said).is_empty() { "{}" } else { trim(&said) })?;
    let mut failed = Vec::new();
    for id in vm.programs.iter().filter(|id| !done.get(*id).is_some_and(truthy)).cloned().collect::<Vec<_>>() {
        let program = program(&id);
        note(&program.title);
        let mut install = || -> Res<()> {
            quiet(&vm, &format!("set -e; export DEBIAN_FRONTEND=noninteractive; {}", program.script), "", 1200)?;
            if id.starts_with("python:") {
                done.retain(|old, _| !old.starts_with("python:"));
            }
            done.insert(id.clone(), json!(1));
            quiet(&vm, "cat > ~/.agent-comms/programs", json!(done).to_string().as_str(), 30).map(drop)
        };
        if let Err(error) = install() {
            failed.push(format!("{} ({})", program.title, why_not(&error.to_string())));
        }
    }
    // The leader may have changed the list meanwhile. Then the next round does the rest.
    if programs_mark(&find(board, name)?) == mark {
        board.lock().note_programs_of(name, &if failed.is_empty() { String::new() } else { format!("{MISSING} {}", failed.join(", ")) })?;
    }
    Ok(())
}

/// What mcp-check says about a server: whether it is ready, and a note.
pub fn mcp_result(said: &str) -> Res<(bool, String)> {
    let said: Value = serde_json::from_str(trim(said).split('\n').next_back().unwrap_or(""))?;
    if truthy(&said["error"]) {
        return Ok((false, crate::js::string(&said["error"])));
    }
    let tools = said["tools"].as_array().ok_or_else(|| Error::Other("It named no tools.".into()))?.len();
    let version = said["version"].as_str().filter(|version| !version.is_empty()).map(|version| format!("Version {version}, ")).unwrap_or_default();
    Ok((true, format!("{version}{} tool{}", number_words(tools as f64), if tools == 1 { "" } else { "s" })))
}

/// Whether something was called off. It wakes whoever waits, and stops the programs that belong to it.
#[derive(Default)]
pub struct Stop {
    now: Mutex<(bool, Vec<Arc<Mutex<Child>>>)>,
    woken: Condvar,
}
impl Stop {
    pub fn abort(&self) {
        let mut now = self.now.lock();
        now.0 = true;
        for child in now.1.drain(..) {
            let _ = child.lock().kill();
        }
        self.woken.notify_all();
    }
    pub fn aborted(&self) -> bool {
        self.now.lock().0
    }
    pub fn wait(&self, time: Duration) {
        let end = Instant::now() + time;
        let mut now = self.now.lock();
        while !now.0 && !self.woken.wait_until(&mut now, end).timed_out() {}
    }
    /// Stops this program too when it is called off.
    pub fn owns(&self, child: &Arc<Mutex<Child>>) {
        let mut now = self.now.lock();
        if now.0 {
            let _ = child.lock().kill();
        } else {
            now.1.push(child.clone());
        }
    }
    pub fn release(&self, child: &Arc<Mutex<Child>>) {
        self.now.lock().1.retain(|one| !Arc::ptr_eq(one, child));
        let mut child = child.lock();
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// The only way from the VM to this PC: the agents' part of the board, and the browser of the 3D machine when there is one.
struct Link<'a> {
    signal: &'a Stop,
    child: Arc<Mutex<Child>>,
    over: Arc<Mutex<Option<String>>>,
}
/// The ports of a VM that lead to this PC.
pub fn link_options(there: u16, board_port: u16, viewer_port: Option<u16>) -> Vec<String> {
    let mut own: Vec<String> = ["-N", "-o", "ExitOnForwardFailure=yes", "-R"].map(String::from).into();
    own.push(format!("127.0.0.1:{there}:127.0.0.1:{board_port}"));
    own.extend(viewer_port.into_iter().flat_map(|port| ["-R".to_string(), format!("127.0.0.1:47601:127.0.0.1:{port}")]));
    own
}
/// Frees those ports in the VM. After a board that was killed, or a PC that lost its power, the old connection can hold them for hours, and no new one gets in.
pub fn free_ports(address: &str, viewer: bool) -> String {
    format!("sudo -n fuser -k {}/tcp{} >/dev/null 2>&1; true", board_port_of(address), if viewer { " 47601/tcp" } else { "" })
}
fn connect<'a>(vm: &Vm, board_port: u16, viewer_port: Option<u16>, signal: &'a Stop) -> Res<Link<'a>> {
    // The 3D machine has one port in the VM, which the first agent brings for all.
    let viewer_port = viewer_port.filter(|_| vm.inside.is_none());
    let mut child = tunnel(&vm.address, &link_options(board_port_of(&vm.address), board_port, viewer_port), None, Stdio::null(), Stdio::piped())?;
    let stderr = child.stderr.take();
    let over = Arc::new(Mutex::new(None));
    let ended = over.clone();
    thread::spawn(move || {
        let mut all = Vec::new();
        // It ends together with the connection.
        let _ = stderr.map(|mut from| from.read_to_end(&mut all));
        let words = String::from_utf8_lossy(&all).into_owned();
        let words = trim(tail(&words, 400));
        *ended.lock() = Some(if words.is_empty() { "The connection closed.".to_string() } else { words.into() });
    });
    let child = Arc::new(Mutex::new(child));
    signal.owns(&child);
    Ok(Link { signal, child, over })
}
impl Drop for Link<'_> {
    fn drop(&mut self) {
        self.signal.release(&self.child);
    }
}

/// Whether the board's command in the VM reaches this board. Without a login the right answer is a refusal.
fn board_answers(vm: &Vm) -> Res<bool> {
    Ok(quiet(vm, &format!("curl -s -m 5 -X POST -d '{{}}' http://127.0.0.1:{}/agent/me || true", board_port_of(&vm.address)), "", 30)?.contains("not joined"))
}

fn deliver(board: &Shared, vm: &Vm, sent: &str) -> Res<String> {
    let (member, github, mistral, files) = {
        let board = board.lock();
        match board.member_in(&vm.name)? {
            Some(member) => (Some(member.clone()), board.sealed_key(&member, "github")?, board.sealed_key(&member, "mistral")?, board.guide(&member)?),
            None => (None, None, None, Map::new()),
        }
    };
    // Another GitHub key changes nothing there.
    let github = github.is_some_and(|key| !key.is_empty());
    let wanted = digest(&json!([member, github, mistral, files]).to_string());
    if wanted == sent {
        return Ok(wanted);
    }
    let open = |sealed: Option<String>| sealed.filter(|sealed| !sealed.is_empty()).map(|sealed| unseal(&sealed)).transpose();
    let delivery = Delivery { member, github, mistral: open(mistral)?, files };
    quiet(vm, "/opt/agent-comms/agent-comms vm-keys", json!(delivery).to_string().as_str(), 30)?;
    Ok(wanted)
}

pub struct VmOptions {
    pub open_port: Box<dyn Fn(&str) -> Res<u16> + Send + Sync>,
    /// Leads to the browser of the 3D machine, or None without one.
    pub viewer_port: Option<u16>,
    /// Called after the keys in a VM changed.
    pub keys_changed: Option<Box<dyn Fn(&str) + Send + Sync>>,
    /// Installs the program of the member in a VM, and looks whether somebody is signed in to it.
    pub sign_ins: Option<Arc<dyn SignIns>>,
}

const PATHS: &str = r#"PATH="$HOME/.python/bin:$HOME/.local/bin:$PATH""#;
/// The shell command that connects to the holder of the agent in a VM, which starts and keeps its program (hold.rs).
pub fn agent_command(program: ProgramId) -> String {
    let id = program.id();
    format!(
        r#"unset GH_TOKEN GITHUB_TOKEN; cd ~/src && export {PATHS} AGENT_COMMS_THREAD={id} AGENT_COMMS_PROGRAM={id} && exec /opt/agent-comms/agent-comms attach ~/.agent-comms/hold/agent"#
    )
}
/// Connects to the agent in a VM. The board talks to it over this process's input and output.
pub fn open_agent(vm: &Vm, program: ProgramId) -> Res<Way> {
    way(ssh(&vm.address, &["-T".into()], Some(&agent_command(program)), Stdio::piped(), Stdio::piped(), Stdio::piped())?)
}
/// The part of `open_agent` that works with any program.
pub fn way(mut child: Child) -> Res<Way> {
    let (Some(write), Some(read), Some(mut stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else { return Err(Error::Other("The connection has no input and output.".into())) };
    let child = Arc::new(Mutex::new(child));
    let said = Arc::new((Mutex::new(None::<String>), Condvar::new()));
    let (ends, tells) = (child.clone(), said.clone());
    thread::spawn(move || {
        let mut all = Vec::new();
        let _ = stderr.read_to_end(&mut all);
        *tells.0.lock() = Some(trim(trim(&String::from_utf8_lossy(&all)).split('\n').next_back().unwrap_or("")).into());
        tells.1.notify_all();
        // Without this, Linux keeps a process that has ended.
        while matches!(ends.lock().try_wait(), Ok(None)) {
            thread::sleep(Duration::from_millis(200));
        }
    });
    Ok(Way {
        read: Box::new(read),
        write: Box::new(write),
        close: Box::new(move || drop(child.lock().kill())),
        // It is asked when the output has ended, and then this comes a moment later.
        why: Box::new(move || {
            let mut words = said.0.lock();
            if words.is_none() {
                said.1.wait_for(&mut words, Duration::from_secs(2));
            }
            words.clone().unwrap_or_default()
        }),
    })
}
/// The page draws this many columns and lines: see web/screen.js.
const COLS: u32 = 90;
const ROWS: u32 = 24;
/// Runs one command in a VM with a terminal around it. `script` makes the terminal, and /dev/null is where it would write down what goes through.
/// Nobody waits longer than a quarter of an hour for a sign-in.
pub fn terminal_command(command: &str) -> String {
    format!("cd ~ && export {PATHS} TERM=xterm-256color && exec timeout 900 script -qefc 'stty cols {COLS} rows {ROWS}; {command}' /dev/null")
}
pub fn open_terminal(vm: &Vm, command: &str) -> Res<Child> {
    ssh(&vm.address, &["-T".into()], Some(&terminal_command(command)), Stdio::piped(), Stdio::piped(), Stdio::piped())
}

/// The keys of one connected VM.
struct Push {
    vm: Vm,
    /// What it has. One delivery at a time, so an older set of keys never lands after a newer one.
    sent: Mutex<String>,
}
struct Inner {
    board: Arc<Shared>,
    options: VmOptions,
    signal: Stop,
    known: Mutex<HashSet<String>>,
    push: Mutex<HashMap<String, Arc<Push>>>,
    /// Held while something is installed in a machine: Ubuntu does one at a time, and several agents can share it.
    installing: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}
impl Inner {
    /// Brings the keys of one connected VM up to date.
    fn keys(&self, push: &Push) -> Res<()> {
        let changed = {
            let mut sent = push.sent.lock();
            let now = deliver(&self.board, &push.vm, &sent)?;
            let changed = !sent.is_empty() && now != *sent;
            *sent = now;
            changed
        };
        // Whoever hears this may ask for the keys at once, so nothing is held here.
        if let (true, Some(tell)) = (changed, &self.options.keys_changed) {
            tell(&push.vm.name);
        }
        Ok(())
    }
    fn exists(&self, vm: &Vm) -> Res<bool> {
        Ok(self.board.lock().vms()?.iter().any(|one| one.name == vm.name && one.address == vm.address))
    }
    fn getting_ready(&self, vm: &str, what: &str) {
        let _ = self.board.lock().note_vm(vm, "offline", &format!("{GETTING_READY} {what}"));
    }
    fn one_at_a_time(&self, vm: &Vm) -> Arc<Mutex<()>> {
        self.installing.lock().entry(vm.machine().into()).or_default().clone()
    }
    /// Installs and starts an MCP server in the VM as its agent would. The agent gets it only when it answers.
    fn try_mcp(&self, vm: &Vm, server: &crate::board::McpRow) -> Res<()> {
        let ask = || -> Res<(bool, String)> {
            let env: Map<String, Value> = if server.sealed.is_empty() { Map::new() } else { serde_json::from_str(&unseal(&server.sealed)?)? };
            let mut wanted = wire(&server.name, &server.run, &env);
            let program = {
                let board = self.board.lock();
                board.member_in(&vm.name)?.map(|member| board.seat(&member)).transpose()?.map(|seat| seat.program).unwrap_or_default()
            };
            wanted["install"] = json!(format!("{}\n{}", commands(&server.install)?, set_up_for(&server.install, &program)).trim());
            mcp_result(&quiet(vm, &format!("{PATHS} /opt/agent-comms/agent-comms mcp-check"), wanted.to_string().as_str(), 1500)?)
        };
        // After a lost connection it is tried again.
        let result = ask().ok();
        self.board.lock().end_mcp(server.id, server.version, &vm.name, result.as_ref().map(|(ready, note)| (*ready, note.as_str())))?;
        // An agent gets a new server when its program starts.
        if let (Some((true, _)), Some(tell)) = (&result, &self.options.keys_changed) {
            tell(&vm.name);
        }
        Ok(())
    }

    /// Sets a VM up, and stays connected to it until something breaks.
    fn hold(self: &Arc<Self>, vm: &Vm, port: u16) -> Res<()> {
        let name = vm.name.as_str();
        quiet(vm, &free_ports(&vm.address, vm.inside.is_none()), "", 30)?;
        if find(&self.board, name)?.state == "offline" {
            self.board.lock().note_vm(name, "offline", GETTING_READY)?;
        }
        let turn = self.one_at_a_time(vm);
        {
            let _turn = turn.lock();
            set_up(vm, &|what| self.getting_ready(name, what))?;
        }
        // A new VM gets its programs before an agent starts to work in it.
        let now = find(&self.board, name)?;
        let installed = Arc::new(Mutex::new(String::new()));
        let fresh = self.board.lock().is_fresh(name, &now.state)?;
        if fresh {
            let _turn = turn.lock();
            install_programs(&self.board, name, &|what| self.getting_ready(name, what))?;
            *installed.lock() = programs_mark(&now);
        }
        let (installing, trying) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let install_chosen = || -> Res<()> {
            let latest = find(&self.board, name)?;
            let mark = programs_mark(&latest);
            if installing.load(Ordering::SeqCst) || latest.programs_note.starts_with(MISSING) || mark == *installed.lock() {
                return Ok(());
            }
            installing.store(true, Ordering::SeqCst);
            let (this, name, installing, installed, turn) = (self.clone(), vm.name.clone(), installing.clone(), installed.clone(), turn.clone());
            thread::spawn(move || {
                let _turn = turn.lock();
                let note = |what: &str| drop(this.board.lock().note_programs_of(&name, &format!("{GETTING_READY} {what}")));
                match install_programs(&this.board, &name, &note) {
                    Ok(()) => *installed.lock() = mark,
                    Err(error) => eprintln!("{name}: {error}"),
                }
                installing.store(false, Ordering::SeqCst);
            });
            Ok(())
        };
        let link = connect(vm, port, self.options.viewer_port, &self.signal)?;
        let push = Arc::new(Push { vm: vm.clone(), sent: Mutex::default() });
        self.push.lock().insert(vm.name.clone(), push.clone());
        let mut first = true;
        loop {
            self.signal.wait(Duration::from_millis(if first { 1500 } else { 3000 }));
            if self.signal.aborted() || !self.exists(vm)? {
                return Ok(());
            }
            if let Some(why) = link.over.lock().clone() {
                return Err(Error::Other(why));
            }
            self.keys(&push)?;
            if first && !board_answers(vm)? {
                return Err(Error::Other("The VM cannot reach the board.".into()));
            }
            first = false;
            self.board.lock().note_vm(name, "ready", "")?;
            install_chosen()?;
            let program = {
                let board = self.board.lock();
                board.member_in(name)?.map(|member| board.seat(&member)).transpose()?.map(|seat| seat.program)
            };
            // Beside this: installing takes a minute, and the connection has to be watched meanwhile.
            if let (Some(program), Some(sign_ins)) = (program, &self.options.sign_ins) {
                let (sign_ins, name) = (sign_ins.clone(), vm.name.clone());
                thread::spawn(move || drop(sign_ins.look(&name, &program)));
            }
            if !trying.load(Ordering::SeqCst) {
                let next = self.board.lock().start_mcp(name);
                match next {
                    Ok(Some(server)) => {
                        trying.store(true, Ordering::SeqCst);
                        let (this, vm, trying) = (self.clone(), vm.clone(), trying.clone());
                        thread::spawn(move || {
                            if let Err(error) = this.try_mcp(&vm, &server) {
                                eprintln!("{}: {error}", vm.name);
                            }
                            trying.store(false, Ordering::SeqCst);
                        });
                    }
                    Ok(None) => {}
                    Err(error) => eprintln!("{name}: {error}"),
                }
            }
        }
    }
    fn look(self: &Arc<Self>, vm: &Vm) -> Res<()> {
        let port = (self.options.open_port)(&vm.name)?;
        while !self.signal.aborted() && self.exists(vm)? {
            let held = self.hold(vm, port);
            self.push.lock().remove(&vm.name);
            if let (Err(error), false) = (held, self.signal.aborted()) {
                self.board.lock().note_vm(&vm.name, "offline", cut(error.to_string().split('\n').next_back().unwrap_or(""), 300))?;
            }
            self.signal.wait(Duration::from_secs(10));
        }
        Ok(())
    }
    fn watch(self: &Arc<Self>) -> Res<()> {
        // The key that opens the VMs is made together with the first one.
        if self.signal.aborted() || !keys().join("id_ed25519").exists() {
            return Ok(());
        }
        let vms = self.board.lock().vms()?;
        for vm in vms {
            if !self.known.lock().insert(vm.name.clone()) {
                continue;
            }
            self.board.lock().note_vm(&vm.name, "offline", "Connecting.")?;
            let this = self.clone();
            thread::spawn(move || {
                if let Err(error) = this.look(&vm) {
                    eprintln!("{}: {error}", vm.name);
                }
                this.known.lock().remove(&vm.name);
            });
        }
        Ok(())
    }
}
pub struct Vms {
    inner: Arc<Inner>,
    timer: Mutex<Option<Timer>>,
}
impl Vms {
    /// Closes every connection at once.
    pub fn stop(&self) {
        self.timer.lock().take();
        self.inner.signal.abort();
    }
    /// Brings the keys of a VM up to date now, and waits for it. It does nothing when the VM is not connected.
    pub fn deliver(&self, vm: &str) -> Res<()> {
        let push = self.inner.push.lock().get(vm).cloned();
        push.map_or(Ok(()), |push| self.inner.keys(&push))
    }
}
/// Keeps every VM connected, set up, and in step with the keys on the Keys page.
pub fn start_vms(board: Arc<Shared>, options: VmOptions) -> Res<Vms> {
    board.lock().forget_mcp()?;
    let inner = Arc::new(Inner { board, options, signal: Stop::default(), known: Mutex::default(), push: Mutex::default(), installing: Mutex::default() });
    let watching = inner.clone();
    let timer = every(Duration::ZERO, Duration::from_secs(5), move || {
        if let Err(error) = watching.watch() {
            eprintln!("The VMs could not be read: {error}");
        }
    });
    Ok(Vms { inner, timer: Mutex::new(Some(timer)) })
}

/// The commands of this program that are no commands of the board: what the TypeScript has as files that run by themselves.
/// Gives the number to end with, or None when it is none of them.
pub fn run_tool(args: &[String]) -> Option<i32> {
    let read = || -> Res<Value> {
        let mut all = String::new();
        std::io::stdin().read_to_string(&mut all)?;
        Ok(serde_json::from_str(&all)?)
    };
    let done = match args.first()?.as_str() {
        // In a VM. The board has a command `attach` too, for a file and a task: attach T-3 PATH.
        what @ ("attach" | "hold") if args.len() == 2 && Path::new(&args[1]).is_absolute() => if what == "hold" { hold(Place::new(&args[1])) } else { attach(Place::new(&args[1])) },
        "vm-keys" => read().and_then(|keys| apply_keys(&serde_json::from_value(keys)?, &user_home())).inspect(|()| {
            // vm/setup.sh wrote these ways, which lead past the board. The new ones are in the board's own file.
            let mut git = exec::command("git");
            git.args(["config", "--global", "--unset-all", "url.https://github.com/.insteadOf"]);
            let _ = exec::run(git, None, Duration::from_secs(20));
        }),
        "git-login" => crate::gh::git_login(),
        "gh" => {
            return Some(crate::gh::gh(&args[1..]).unwrap_or_else(|error| {
                eprintln!("{error}");
                1
            }));
        }
        "mcp-check" => read().and_then(|wanted| {
            println!("{}", mcp_check::check(&serde_json::from_value(wanted)?, &user_home()));
            Ok(())
        }),
        // On this PC, once.
        "make-disk" => base_disk::make(&PathBuf::from(args.get(1).map_or("", String::as_str))),
        "prepare-kvm" => kvm::prepare(),
        _ => return None,
    };
    Some(match done {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("{error}");
            1
        }
    })
}
