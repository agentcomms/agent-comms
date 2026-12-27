//! One program: `agent-comms start` runs the board, as src/main.ts does, and everything else is a command for it.
//!
//! The agents and their VMs are not ported, so this board runs none.

use agent_comms::board::{Board, LEADER};
use agent_comms::cli::{self, new_key, write_private};
use agent_comms::db::open_database;
use agent_comms::error::Res;
use agent_comms::exec;
use agent_comms::home::{DEFAULT_PORT, home, server_file};
use agent_comms::js::Fields;
use agent_comms::leaks::check_branch;
use agent_comms::mcp::{self, Followed, McpUpdates};
use agent_comms::results::Results;
use agent_comms::secret::unseal;
use agent_comms::server::{Leave, NoPort, ServerOptions, start_server};
use agent_comms::usage::UsageWatch;
use agent_comms::waker::Shared;
use agent_comms::watcher::start_watcher;
use parking_lot::ReentrantMutex;
use serde_json::{Value, json};
use std::fs;
use std::process::exit;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

/// The tray app starts the board again after any other end than this one.
const ON_PURPOSE: i32 = 3;
/// And at once after this one.
const AGAIN: i32 = 4;

/// With --open, for the double-click file: show the page in the browser.
fn show_page(port: u16, key: &str) {
    if cfg!(windows) && std::env::args().any(|arg| arg == "--open") {
        let _ = exec::command("rundll32").args(["url.dll,FileProtocolHandler", &format!("http://127.0.0.1:{port}/#{key}")]).spawn();
    }
}

struct End {
    board: Arc<Shared>,
    results: Arc<Results>,
    leaving: AtomicBool,
}
impl End {
    fn stop(&self, code: i32) -> ! {
        self.results.close();
        // Whoever holds the board finishes first.
        let board = self.board.lock();
        // It paused only to stop, so the next start goes on by itself.
        if self.leaving() && board.paused().unwrap_or(false) {
            let _ = board.pause(&LEADER, false);
        }
        exit(code)
    }
}
impl Leave for End {
    fn now(&self) {
        self.stop(ON_PURPOSE)
    }
    fn restart(&self) {
        self.stop(AGAIN)
    }
    fn when_quiet(&self) {
        self.leaving.store(true, Ordering::SeqCst);
        self.stop(ON_PURPOSE)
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
    let known: Value = if server_file().exists() { serde_json::from_str(&fs::read_to_string(server_file())?)? } else { json!({}) };
    let leader_key = match known["leaderKey"].as_str() {
        Some(key) => key.to_string(),
        None => new_key()?,
    };
    let board = Board::new(open_database(&home().join("board.sqlite").to_string_lossy())?);
    board.tell_new_roles()?;
    board.clear_up_questions()?;
    board.forget_wakes()?;
    let board = Arc::new(ReentrantMutex::new(board));

    let opened = {
        let board = board.clone();
        move |kind: &str| -> Vec<String> {
            let keys = board.lock().used_keys(kind).unwrap_or_default();
            // On Windows each takes a moment.
            thread::scope(|scope| {
                let opening: Vec<_> = keys.iter().map(|(_, sealed)| scope.spawn(move || unseal(sealed).ok())).collect();
                opening.into_iter().filter_map(|one| one.join().ok().flatten()).collect()
            })
        }
    };
    let results = Arc::new(Results::new(home().join("results"), Box::new(agent_comms::http::load)));
    let usage = Arc::new(UsageWatch::default());
    let servers = board.clone();
    let updates = Arc::new(McpUpdates::new(move || servers.lock().mcp().unwrap_or_default().iter().map(Followed::of).collect(), |server| mcp::newer(&server.run, &server.install, &mcp::get)));
    let port = match std::env::var("AGENT_COMMS_PORT") {
        Ok(port) => port.trim().parse().map_err(|_| agent_comms::error::Error::Other("AGENT_COMMS_PORT is no port.".into()))?,
        Err(_) => DEFAULT_PORT,
    };
    // The port also keeps a second copy from starting on the same database.
    let server = start_server(
        board.clone(),
        ServerOptions {
            port,
            leader_key: leader_key.clone(),
            cli: std::env::current_exe()?.to_string_lossy().into_owned(),
            usage: Some(usage.clone()),
            updates: Some(updates.clone()),
            leaks: Some(Box::new({
                let (opened, leader_key) = (opened.clone(), leader_key.clone());
                move |repo, base, branch| {
                    let github = opened("github");
                    let ours = [github.clone(), opened("mistral"), vec![leader_key.clone()]].concat();
                    Ok(check_branch(repo, base, branch, &github, &ours, &agent_comms::http::load))
                }
            })),
            results: Some(Box::new({
                let results = results.clone();
                move |id, repo, branch, product| results.open(id, repo, branch, &|| opened("github"), product)
            })),
            leave: Some(Arc::new(End { board: board.clone(), results, leaving: AtomicBool::new(false) })),
            ..ServerOptions::default()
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
        Err(NoPort::Other(words)) => return Err(agent_comms::error::Error::Other(words)),
    };
    write_private(&server_file(), &json!({ "port": server.port, "leaderKey": leader_key }).to_string())?;
    let _timers = (updates.start(), start_watcher(board.clone(), unseal), usage.start(board, unseal, None));
    show_page(server.port, &leader_key);
    println!("agent-comms is running on http://127.0.0.1:{}", server.port);
    println!("Your link: agent-comms open");
    loop {
        thread::park();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let line = cli::parse(&args).unwrap_or_else(|error| {
        eprintln!("board: {error}");
        exit(1)
    });
    if line.positionals.first().is_some_and(|command| command == "start") && !line.values.contains_key("help") {
        if let Err(error) = start() {
            eprintln!("{error}");
            exit(1);
        }
        return;
    }
    exit(cli::main(args, line));
}
