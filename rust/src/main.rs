//! One program: `agent-comms start` runs the board, as src/main.ts does, and everything else is a command for it.

use agent_comms::agents::{Agents, GRACE, Needs, QUIET, Woken};
use agent_comms::board::{Board, LEADER, Vm};
use agent_comms::cli::{self, new_key, write_private};
use agent_comms::db::open_database;
use agent_comms::error::{Error, Res};
use agent_comms::exec;
use agent_comms::home::{DEFAULT_PORT, home, server_file};
use agent_comms::js::Fields;
use agent_comms::launch::{self, AGAIN};
use agent_comms::leaks::check_branch;
use agent_comms::looked::Looked;
use agent_comms::machines::{Machines, VmHost, vm_host};
use agent_comms::mcp::{self, Followed, McpUpdates};
use agent_comms::refuse;
use agent_comms::release::{self, Release, Step, watch_releases};
use agent_comms::results::Results;
use agent_comms::secret::unseal;
use agent_comms::server::{Leave, Machines as _, NoPort, ServerOptions, start_server};
use agent_comms::sign_in::{SignIns, Ways};
use agent_comms::timer::{every, later};
use agent_comms::usage::{Members, Plan, UsageWatch, Window};
use agent_comms::viewer::{Driver, ThreeD, ViewerHost, ViewerWatch};
use agent_comms::vm_keeper::{KeeperOptions, VmKeeper};
use agent_comms::vms::{self, VmOptions, Vms};
use agent_comms::waker::{Shared, WakerOptions, push_command, copy_command, push_if_there, start_copies, start_waker};
use agent_comms::watcher::{start_merger, start_watcher};
use parking_lot::ReentrantMutex;
use serde_json::{Value, json};
use std::fs;
use std::process::exit;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::Duration;

/// The tray app starts the board again after any other end than this one.
const ON_PURPOSE: i32 = 3;
/// Set by compare/compare.ts: with it, the board runs no agents and touches no VMs of this PC.
fn alone() -> bool {
    std::env::var_os("AGENT_COMMS_NO_VMS").is_some_and(|set| !set.is_empty())
}

/// With --open, for the double-click file: show the page in the browser.
fn show_page(port: u16, key: &str) {
    if cfg!(windows) && std::env::args().any(|arg| arg == "--open") {
        let _ = exec::command("rundll32")
            .args([
                "url.dll,FileProtocolHandler",
                &format!("http://127.0.0.1:{port}/#{key}"),
            ])
            .spawn();
    }
}

/// The parts that need each other. Each is there before anything runs.
#[derive(Default)]
struct Parts {
    agents: OnceLock<Arc<Agents>>,
    vms: OnceLock<Vms>,
}
/// What this PC does for the 3D machine.
struct Host(Arc<dyn VmHost>, Arc<Shared>);
impl ViewerHost for Host {
    fn start(&self, vm: &str) -> Res<()> {
        self.0.start(vm)
    }
    fn driver(&self) -> Option<&dyn Driver> {
        self.0.driver()
    }
    fn paused(&self) -> bool {
        self.1.lock().paused().unwrap_or(false)
    }
}
/// The members whose program tells how much of its plan is used.
struct Planned(Arc<Agents>);
impl Members for Planned {
    fn planned(&self) -> Vec<String> {
        self.0.planned()
    }
    fn plan(&self, seat: &str) -> Res<Option<Plan>> {
        let plan = self.0.plan(seat)?;
        let words = |value: &Value| value.as_str().map(String::from);
        Ok(plan.is_object().then(|| Plan {
            plan: words(&plan["plan"]),
            windows: plan["windows"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|one| {
                    Some(Window {
                        name: words(&one["name"])?,
                        percent: one["percent"].clone(),
                        resets_at: words(&one["resets_at"]),
                    })
                })
                .collect(),
        }))
    }
}
fn vm_of(board: &Shared, name: &str) -> Res<Vm> {
    match board.lock().vms()?.into_iter().find(|vm| vm.name == name) {
        Some(vm) => Ok(vm),
        None => refuse!("There is no VM {name}."),
    }
}
/// Runs a command in a VM and gives what it says.
fn ask_vm(board: &Shared, name: &str, command: &str, seconds: u64) -> Res<String> {
    let vm = vm_of(board, name)?;
    vms::in_vm(
        &vm.name,
        &vm.address,
        command,
        "".into(),
        seconds,
        &mut |_| {},
    )
}

/// The same with the login of its agent, for what goes to GitHub.
fn ask_as(board: &Shared, name: &str, command: &str, seconds: u64) -> Res<String> {
    let program = {
        let board = board.lock();
        match board.member_in(name)? {
            Some(member) => board.seat(&member)?.program,
            None => refuse!("Nobody works in the VM {name}."),
        }
    };
    ask_vm(board, name, &format!("export AGENT_COMMS_THREAD='{program}' {}=1; {command}", agent_comms::gh::FOR_BOARD), seconds)
}

struct End {
    board: Arc<Shared>,
    results: Arc<Results>,
    parts: Arc<Parts>,
    sign_ins: Arc<SignIns>,
    three_d: Arc<ViewerWatch>,
    leaving: AtomicBool,
    closing: AtomicBool,
    me: OnceLock<std::sync::Weak<End>>,
}
impl End {
    /// With `AGAIN`, the agents go on while the board is away.
    fn stop(&self, code: i32) {
        if self.closing.swap(true, Ordering::SeqCst) {
            return;
        }
        self.results.close();
        self.sign_ins.close_all();
        if let Some(agents) = self.parts.agents.get() {
            agents.close_all(code != AGAIN);
        }
        // The last words to the holders go through these connections.
        if !alone() {
            thread::sleep(Duration::from_secs(1));
        }
        if let Some(vms) = self.parts.vms.get() {
            vms.stop();
        }
        self.three_d.stop();
        // Whoever holds the board finishes first.
        let board = self.board.lock();
        // It paused only to stop, so the next start goes on by itself.
        if self.leaving() && board.paused().unwrap_or(false) {
            let _ = board.pause(&LEADER, false);
        }
        exit(code)
    }
    fn stop_if_quiet(&self) {
        if self.leaving()
            && self
                .parts
                .agents
                .get()
                .is_none_or(|agents| agents.working().is_empty())
        {
            self.stop(ON_PURPOSE);
        }
    }
}
impl Leave for End {
    fn now(&self) {
        self.stop(ON_PURPOSE)
    }
    fn restart(&self) {
        self.stop(AGAIN)
    }
    fn updates(&self) -> bool {
        launch::is_child()
    }
    fn update(&self, to: &Release) -> Option<Res<Box<dyn FnOnce() + Send>>> {
        let ready = || -> Res<Box<dyn FnOnce() + Send>> {
            let program = std::env::current_exe()?;
            release::prepare(to, program.parent().unwrap_or(std::path::Path::new(".")), &agent_comms::http::load)?;
            let step = json!(Step { from: release::version().into(), to: to.version.clone() }).to_string();
            let end = self.me.get().and_then(std::sync::Weak::upgrade);
            Ok(Box::new(move || {
                if fs::write(launch::wish(&home()), step).is_ok()
                    && let Some(end) = end
                {
                    end.stop(AGAIN);
                }
            }))
        };
        self.updates().then(ready)
    }
    fn when_quiet(&self) {
        self.leaving.store(true, Ordering::SeqCst);
        self.stop_if_quiet();
    }
    fn stay(&self) {
        self.leaving.store(false, Ordering::SeqCst);
    }
    fn leaving(&self) -> bool {
        self.leaving.load(Ordering::SeqCst)
    }
}

fn start() -> Res<()> {
    fs::create_dir_all(home())?;
    let known: Value = if server_file().exists() {
        serde_json::from_str(&fs::read_to_string(server_file())?)?
    } else {
        json!({})
    };
    let leader_key = match known["leaderKey"].as_str() {
        Some(key) => key.to_string(),
        None => new_key()?,
    };
    let board = Board::new(open_database(
        &home().join("board.sqlite").to_string_lossy(),
    )?);
    board.make_release_role()?;
    board.tell_new_roles()?;
    board.clear_up_questions()?;
    board.date_choices()?;
    board.forget_wakes()?;
    if let Some(last) = launch::outcome() {
        board.note_update(&last)?;
    }
    let board = Arc::new(ReentrantMutex::new(board));

    let opened = {
        let board = board.clone();
        move |kind: &str| -> Vec<String> {
            let keys = board.lock().used_keys(kind).unwrap_or_default();
            // On Windows each takes a moment.
            thread::scope(|scope| {
                let opening: Vec<_> = keys
                    .iter()
                    .map(|(_, sealed)| scope.spawn(move || unseal(sealed).ok()))
                    .collect();
                opening
                    .into_iter()
                    .filter_map(|one| one.join().ok().flatten())
                    .collect()
            })
        }
    };
    let cli = std::env::current_exe()?.to_string_lossy().into_owned();
    let parts = Arc::new(Parts::default());
    let sign_ins = Arc::new(SignIns::new(
        Box::new({
            let board = board.clone();
            move |vm, command, seconds| ask_vm(&board, vm, command, seconds)
        }),
        Box::new({
            let board = board.clone();
            move |vm, command| {
                let vm = vm_of(&board, vm)?;
                vms::open_terminal(&vm, command)
            }
        }),
        Box::new({
            let parts = parts.clone();
            move |vm| {
                if let Some(agents) = parts.agents.get() {
                    agents.signed_in(vm);
                }
            }
        }),
        Box::new(agent_comms::away::now),
    ));
    let agents = Agents::new(
        board.clone(),
        Needs {
            open: Box::new({
                let board = board.clone();
                move |vm, program| {
                    let vm = vm_of(&board, vm)?;
                    vms::open_agent(&vm, program)
                }
            }),
            keys: Box::new({
                let parts = parts.clone();
                move |vm| parts.vms.get().map_or(Ok(()), |vms| vms.deliver(vm))
            }),
            servers: Box::new({
                let board = board.clone();
                move |vm| {
                    let servers = board.lock().mcp_for(vm)?;
                    let mut wired = Vec::new();
                    for server in servers {
                        let env = if server.sealed.is_empty() {
                            json!({})
                        } else {
                            serde_json::from_str(&unseal(&server.sealed)?)?
                        };
                        wired.push(mcp::wire(
                            &server.name,
                            &server.run,
                            env.as_object().unwrap_or(&serde_json::Map::new()),
                        ));
                    }
                    Ok(Value::Array(wired))
                }
            }),
            access: sign_ins.clone(),
            look: Box::new({
                let board = board.clone();
                move |vm, path| {
                    let vm = vm_of(&board, vm)?;
                    vms::read_picture(&vm, path)
                }
            }),
            looked: Looked::new(home().join("looked"), 500, 200_000_000),
            quiet: QUIET,
            grace: GRACE,
        },
    )?;
    let _ = parts.agents.set(agents.clone());
    let host = vm_host();
    let three_d = Arc::new(ViewerWatch::new(Some(Box::new(Host(host.clone(), board.clone()))), None)?);
    let helper = Arc::new(Machines::new(
        board.clone(),
        host,
        Some(three_d.clone() as Arc<dyn ThreeD>),
        Box::new({
            let agents = agents.clone();
            move |seat| agents.is_busy(seat)
        }),
    ));
    let keeper = Arc::new(VmKeeper::new(
        board.clone(),
        KeeperOptions {
            act: helper
                .installed()
                .then(|| -> Box<agent_comms::vm_keeper::Act> {
                    let helper = helper.clone();
                    Box::new(move |action, name| {
                        let done = helper.act(&if action == "add" {
                            json!({ "action": action, "like": name })
                        } else {
                            json!({ "action": action, "name": name })
                        })?;
                        Ok(done["vm"].as_str().map(String::from))
                    })
                }),
            agents: Some(agents.clone()),
            cli: cli.clone(),
        },
    ));
    let results = Arc::new(Results::new(
        home().join("results"),
        Box::new(agent_comms::http::load),
    ));
    let usage = Arc::new(UsageWatch::default());
    let servers = board.clone();
    let updates = Arc::new(McpUpdates::new(
        move || {
            servers
                .lock()
                .mcp()
                .unwrap_or_default()
                .iter()
                .map(Followed::of)
                .collect()
        },
        |server| mcp::newer(&server.run, &server.install, &mcp::get),
    ));
    let port = match std::env::var("AGENT_COMMS_PORT") {
        Ok(port) => port
            .trim()
            .parse()
            .map_err(|_| Error::Other("AGENT_COMMS_PORT is no port.".into()))?,
        Err(_) => DEFAULT_PORT,
    };
    let with_vms = !alone();
    let end = Arc::new(End {
        board: board.clone(),
        results: results.clone(),
        parts: parts.clone(),
        sign_ins: sign_ins.clone(),
        three_d: three_d.clone(),
        leaving: AtomicBool::new(false),
        closing: AtomicBool::new(false),
        me: OnceLock::new(),
    });
    let _ = end.me.set(Arc::downgrade(&end));
    // Whoever started this one is gone. The agents go on until there is a board again.
    launch::when_alone({
        let end = end.clone();
        move || end.stop(AGAIN)
    });
    agents.on_output({
        let (end, helper) = (end.clone(), helper.clone());
        let soon = Arc::new(AtomicBool::new(false));
        move |_| {
            // Later, so that the end of the turn is written down first. Once for all that comes until then.
            if !soon.swap(true, Ordering::SeqCst) {
                let (end, helper, soon) = (end.clone(), helper.clone(), soon.clone());
                later(Duration::from_millis(500), move || {
                    soon.store(false, Ordering::SeqCst);
                    end.stop_if_quiet();
                    helper.due();
                });
            }
        }
    });
    helper.on_change(Box::new({
        let agents = agents.clone();
        move || agents.go_ahead()
    }));
    // The port also keeps a second copy from starting on the same database.
    let server = start_server(
        board.clone(),
        ServerOptions {
            port,
            leader_key: leader_key.clone(),
            cli: cli.clone(),
            machines: with_vms.then(|| helper.clone() as _),
            agents: with_vms.then(|| agents.clone() as _),
            keeper: with_vms.then(|| keeper.clone() as _),
            sign_ins: with_vms.then(|| sign_ins.clone() as _),
            programs: with_vms.then(|| Arc::new(Ways) as _),
            viewer: with_vms.then(|| three_d.clone() as _),
            usage: Some(usage.clone()),
            updates: Some(updates.clone()),
            leaks: Some(Box::new({
                let (opened, leader_key) = (opened.clone(), leader_key.clone());
                move |repo, base, branch| {
                    let github = opened("github");
                    let ours =
                        [github.clone(), opened("mistral"), vec![leader_key.clone()]].concat();
                    Ok(check_branch(
                        repo,
                        base,
                        branch,
                        &github,
                        &ours,
                        &agent_comms::http::load,
                    ))
                }
            })),
            results: Some(Box::new({
                let results = results.clone();
                move |id, repo, branch, product| {
                    results.open(id, repo, branch, &|| opened("github"), product)
                }
            })),
            measure: true,
            result_files: Some(Box::new({
                let results = results.clone();
                move |id, path| results.file(id, path)
            })),
            leave: Some(end),
            push_work: Some(Box::new({
                let board = board.clone();
                move |work| ask_as(&board, &work.vm, &push_if_there(&work.folder, &work.branch), 60).map(drop)
            })),
            github: None,
        },
    );
    let server = match server {
        Ok(server) => server,
        Err(NoPort::InUse) => {
            println!("The board is already running, so this copy closes.");
            if let (Some(port), true) = (known["port"].as_u64(), known.truthy("leaderKey")) {
                show_page(port as u16, &leader_key);
            }
            return Ok(());
        }
        Err(NoPort::Other(words)) => return Err(Error::Other(words)),
    };
    write_private(
        &server_file(),
        &json!({ "port": server.port, "leaderKey": leader_key }).to_string(),
    )?;
    let server = Arc::new(server);
    // Only now, so that a second copy changes nothing. No agent is connected yet.
    if let Some(paused) = launch::starts_paused() {
        board.lock().pause(&LEADER, paused)?;
    }
    let _releases = watch_releases(board.clone(), Arc::new(agent_comms::http::load));
    let _watching = with_vms
        .then(|| -> Res<_> {
            let browse_minutes = std::env::var("AGENT_COMMS_BROWSE_MINUTES")
                .ok()
                .and_then(|words| words.parse().ok())
                .unwrap_or(30.0);
            let woken = Woken {
                agents: agents.clone(),
                has_3d: Box::new({
                    let three_d = three_d.clone();
                    move || three_d.comes()
                }),
                end_sleep: Box::new({
                    let board = board.clone();
                    // It finds none when the sleep is still short, and that is fine.
                    move |vm| {
                        ask_vm(&board, vm, "pkill -x -u \"$(id -u)\" -O 60 sleep || true", 60).map(drop)
                    }
                }),
                push_work: Box::new({
                    let board = board.clone();
                    move |work| ask_as(&board, &work.vm, &push_command(&work.folder, &work.branch), 60).map(drop)
                }),
                renew_copy: Box::new({
                    let board = board.clone();
                    move |copy| Ok(ask_as(&board, &copy.vm, &copy_command(copy), 600)?.trim() == "new")
                }),
            };
            let watching = vms::start_vms(
                board.clone(),
                VmOptions {
                    viewer_port: Some(three_d.start()?),
                    open_port: Box::new({
                        let server = server.clone();
                        move |vm| server.open_port(vm)
                    }),
                    keys_changed: Some(Box::new({
                        let agents = agents.clone();
                        move |vm| agents.keys_changed(vm)
                    })),
                    sign_ins: Some(sign_ins),
                },
            )?;
            let _ = parts.vms.set(watching);
            let woken = Arc::new(woken);
            Ok((
                start_copies(board.clone(), woken.clone()),
                start_waker(
                    board.clone(),
                    woken,
                    WakerOptions {
                        browse_minutes,
                        cli,
                    },
                ),
                keeper.start(),
                every(
                    Duration::from_secs(15),
                    Duration::from_secs(15),
                    move || helper.due(),
                ),
            ))
        })
        .transpose()?;
    let _timers = (
        updates.start(),
        start_watcher(board.clone(), unseal),
        start_merger(board.clone(), unseal),
        usage.start(
            board.clone(),
            unseal,
            with_vms.then(|| Arc::new(Planned(agents)) as _),
        ),
    );
    show_page(server.port, &leader_key);
    println!("agent-comms {} is running on http://127.0.0.1:{}", release::version(), server.port);
    println!("Your link: agent-comms open");
    if board.lock().paused()? {
        println!("Work is paused. To go on: agent-comms continue");
    }
    launch::up();
    loop {
        thread::park();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(code) = vms::run_tool(&args) {
        exit(code);
    }
    let line = cli::parse(&args).unwrap_or_else(|error| {
        eprintln!("board: {error}");
        exit(1)
    });
    if line
        .positionals
        .first()
        .is_some_and(|command| command == "start")
        && !line.values.contains_key("help")
    {
        // The board is a child of the program that was started, which can so start it again, also as a newer version.
        let done = if launch::is_child() { start() } else { launch::keep_running(&home()).map(|_| ()) };
        if let Err(error) = done {
            eprintln!("{error}");
            exit(1);
        }
        return;
    }
    exit(cli::main(args, line));
}
