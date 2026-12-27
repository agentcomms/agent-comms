//! Runs the board as a child, so that it can start again by itself and be replaced by a newer version: src/launch.ts.

use crate::error::Error;
use crate::exec;
use crate::release::{Outcome, Step, put_back, take};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio, exit};
use std::thread;
use std::time::{Duration, Instant};

/// The board ends with this number to be started again at once.
pub const AGAIN: i32 = 4;
/// Tells the board who started it: the file that it writes once it runs.
const UP: &str = "AGENT_COMMS_UP";
const NOTE: &str = "AGENT_COMMS_UPDATED";
/// Tells the board that a person or the PC started it. Without it, the board only comes back.
const FIRST: &str = "AGENT_COMMS_FIRST";
/// How long a new version may take to start, such as to upgrade a large database, and how long it must stay up.
const START: Duration = Duration::from_secs(180);
const STAY: Duration = Duration::from_secs(5);

/// Whether `keep_running` started this one, and can so put another version in its place.
pub fn is_child() -> bool {
    std::env::var_os(UP).is_some()
}
/// Whether work waits for the leader now, or None when the board only comes back and leaves that as it was.
pub fn starts_paused() -> Option<bool> {
    std::env::var_os(FIRST).map(|_| !std::env::args().any(|arg| arg == "--autostart"))
}
/// How the update went that brought up this board, if one did.
pub fn outcome() -> Option<Outcome> {
    serde_json::from_str(&std::env::var(NOTE).ok()?).ok()
}
/// Says that this board runs.
pub fn up() {
    if let Some(file) = std::env::var_os(UP) {
        let _ = fs::write(file, "");
    }
}
/// Calls `gone` when the one that started this board has ended.
pub fn when_alone(gone: impl FnOnce() + Send + 'static) {
    if is_child() {
        thread::spawn(move || {
            // Nobody writes there. It ends with the other side.
            let _ = std::io::stdin().read(&mut [0; 1]);
            gone();
        });
    }
}
/// Where the board leaves what it wants to be updated to, before it ends.
pub fn wish(home: &Path) -> PathBuf {
    home.join("update.json")
}

/// A board that runs, and the line that tells it that this program is still there. Waiting for a `Child` that holds it would close it.
struct Run(Child, #[allow(dead_code)] Option<ChildStdin>);
struct Launcher {
    program: PathBuf,
    folder: PathBuf,
    home: PathBuf,
}
impl Launcher {
    fn sign(&self) -> PathBuf {
        self.home.join("running")
    }
    fn start(&self, first: bool, note: Option<&Outcome>) -> std::io::Result<Run> {
        let _ = fs::remove_file(self.sign());
        let mut command = exec::command(&self.program.to_string_lossy());
        // The page is open already when the board comes back.
        command.args(std::env::args_os().skip(1).filter(|arg| first || arg != "--open"));
        command.env(UP, self.sign()).env_remove(NOTE).env_remove(FIRST).stdin(Stdio::piped());
        if first {
            command.env(FIRST, "1");
        }
        if let Some(note) = note {
            command.env(NOTE, serde_json::json!(note).to_string());
        }
        let mut child = command.spawn()?;
        let line = child.stdin.take();
        Ok(Run(child, line))
    }
    /// What is wrong with a new version that was just started, or None when it runs.
    fn trouble(&self, child: &mut Child) -> Option<String> {
        let mut until = Instant::now() + START;
        let mut runs = false;
        loop {
            match child.try_wait() {
                Ok(None) => {}
                Ok(Some(status)) => return Some(format!("It stopped by itself (code {}). The log says more.", status.code().unwrap_or(1))),
                Err(error) => return Some(error.to_string()),
            }
            if !runs && self.sign().exists() {
                runs = true;
                until = Instant::now() + STAY;
            }
            if Instant::now() > until {
                return (!runs).then(|| "It took too long to start.".into());
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    /// Gives how it went. The old version is in its place again when it went wrong.
    fn update(&self, step: &Step) -> Outcome {
        let database = self.home.join("board.sqlite");
        println!("Updating from {} to {}", step.from, step.to);
        let failed = |why: String| {
            eprintln!("Version {} was not taken: {why}", step.to);
            Outcome { from: step.from.clone(), to: step.to.clone(), failed: Some(why) }
        };
        match take(step, &database, &self.folder) {
            Ok(()) => Outcome { from: step.from.clone(), to: step.to.clone(), failed: None },
            Err(error) => failed(error.to_string()),
        }
    }
    fn undo(&self, step: &Step, why: String) -> Outcome {
        eprintln!("Version {} was not taken: {why}", step.to);
        if let Err(error) = put_back(step, &self.home.join("board.sqlite"), &self.folder) {
            eprintln!("Version {} could not be put back: {error}", step.from);
            exit(1);
        }
        Outcome { from: step.from.clone(), to: step.to.clone(), failed: Some(why) }
    }
}

/// Runs the board, and starts it again when it asks for that, also as a newer version. If that does not start, the old one comes back with its database.
pub fn keep_running(home: &Path) -> Result<std::convert::Infallible, Error> {
    let program = std::env::current_exe()?;
    let folder = program.parent().unwrap_or(Path::new(".")).to_path_buf();
    fs::create_dir_all(home)?;
    let launcher = Launcher { program, folder, home: home.into() };
    let _ = fs::remove_file(wish(home));
    let mut run = launcher.start(true, None)?;
    loop {
        let code = run.0.wait()?.code().unwrap_or(1);
        if code != AGAIN {
            exit(code);
        }
        let step = fs::read(wish(home)).ok().and_then(|wish| serde_json::from_slice::<Step>(&wish).ok());
        let _ = fs::remove_file(wish(home));
        let Some(step) = step else {
            run = launcher.start(false, None)?;
            continue;
        };
        let mut went = launcher.update(&step);
        run = match launcher.start(false, Some(&went)) {
            Ok(run) => run,
            Err(error) if went.failed.is_none() => {
                went = launcher.undo(&step, format!("It did not start: {error}"));
                launcher.start(false, Some(&went))?
            }
            Err(error) => return Err(error.into()),
        };
        if went.failed.is_none()
            && let Some(why) = launcher.trouble(&mut run.0)
        {
            let _ = run.0.kill();
            let _ = run.0.wait();
            went = launcher.undo(&step, why);
            run = launcher.start(false, Some(&went))?;
        }
    }
}
