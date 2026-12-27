//! What an agent hears while the board is away. The holder in its VM (hold.rs) writes down how the board stands, and the `board` command reads it here.
//!
//! - here: the board is connected.
//! - restarting: the board said so before it stopped. Commands wait until it is back.
//! - away: it is gone without a word, or for longer than it should. Commands answer at once, always with the same words, and never as an error.
//!
//! A command that changes something is kept meanwhile, and sent once when the board is back.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::error::Res;
use crate::js::Fields;

/// Says to a program and its commands where these files are.
pub const HOLD: &str = "AGENT_COMMS_HOLD";
/// The name of a kept command, so that the board does it once.
pub const ONCE: &str = "AGENT_COMMS_ONCE";
/// A kept command ends with this when the board went away again. It stays kept.
pub const STILL_AWAY: i32 = 75;
/// How long a restart may take before the board counts as away.
pub const RESTART: Duration = Duration::from_secs(120);
/// After this many commands in one turn, only one answer is left: end your turn.
const ENOUGH: usize = 2;

/// What an agent tells the board, and needs no answer to. Everything else is refused while the board is away.
const KEPT: [&str; 21] = ["save", "submit", "post", "note", "report", "setup", "ask", "question", "step", "tick", "need", "met", "approve", "reject", "pr", "block", "unblock", "attach", "put", "push", "release"];

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Board {
    Here,
    Restarting,
    Away,
}
/// The files of one holder. They all begin with its place, such as ~/.agent-comms/hold/agent.
#[derive(Clone)]
pub struct Place(PathBuf);
impl Place {
    pub fn new(place: impl Into<PathBuf>) -> Place {
        Place(place.into())
    }
    /// The place of the holder that runs this command. None outside an agent's program.
    pub fn mine() -> Option<Place> {
        std::env::var_os(HOLD).filter(|place| !place.is_empty()).map(Place::new)
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
    fn file(&self, end: &str) -> PathBuf {
        let mut name = self.0.clone().into_os_string();
        name.push(end);
        name.into()
    }
    pub fn door(&self) -> PathBuf {
        self.file(".sock")
    }

    pub fn say(&self, board: Board) -> Res<()> {
        let words = match board {
            Board::Here => "here",
            Board::Restarting => "restarting",
            Board::Away => "away",
        };
        whole(&self.file(".state"), &json!({ "board": words, "at": now() }).to_string())
    }
    pub fn board(&self) -> Board {
        let state: Value = fs::read_to_string(self.file(".state")).ok().and_then(|words| serde_json::from_str(&words).ok()).unwrap_or_default();
        match state["board"].as_str() {
            Some("here") => Board::Here,
            Some("restarting") if now() - state["at"].as_i64().unwrap_or(0) < RESTART.as_millis() as i64 => Board::Restarting,
            _ => Board::Away,
        }
    }

    /// Counts a command that the board did not answer.
    fn count(&self) -> usize {
        let file = self.file(".asked");
        if let Ok(mut to) = fs::OpenOptions::new().create(true).append(true).open(&file) {
            let _ = to.write_all(b".");
        }
        fs::metadata(&file).map_or(1, |about| about.len() as usize)
    }
    /// Whether commands went without an answer since the last time that this was asked.
    pub fn asked(&self) -> bool {
        let file = self.file(".asked");
        let some = fs::metadata(&file).is_ok_and(|about| about.len() > 0);
        let _ = fs::remove_file(file);
        some
    }

    fn all(&self) -> Vec<PathBuf> {
        let mut all: Vec<PathBuf> = fs::read_dir(self.file(".kept")).into_iter().flatten().flatten().map(|one| one.path()).filter(|path| path.extension().is_some_and(|end| end == "json")).collect();
        all.sort();
        all
    }
    pub fn holds_some(&self) -> bool {
        !self.all().is_empty()
    }
    /// What an agent hears instead of the answer of the board. It never sounds like a mistake, because the agent made none.
    pub fn answer(&self, kept: &Kept) -> Res<String> {
        let keeps = kept.may_wait();
        if keeps {
            fs::create_dir_all(self.file(".kept"))?;
            let last = self.all().last().and_then(|path| path.file_stem()?.to_str()?.parse::<i64>().ok()).unwrap_or(0);
            whole(&self.file(".kept").join(format!("{:015}.json", now().max(last + 1))), &serde_json::to_string(&json!({ "args": kept.args, "cwd": kept.cwd, "stdin": kept.stdin, "once": kept.once }))?)?;
        }
        let what = if keeps { " Your command was kept, and the board gets it when it is back. Do not run it again." } else { " This needs the board, so nothing was changed." };
        Ok(if self.count() > ENOUGH {
            format!("The board is still away.{what} End your turn now. You are woken when it is back.")
        } else {
            format!("The board is away for a moment. Nothing is wrong with your work.{what} Do what you can do without the board, then end your turn. You are woken when it is back.")
        })
    }
    /// Sends what was kept, in its order. `run` gives the number that a command ended with, and its words.
    pub fn send(&self, run: &dyn Fn(&Kept) -> (i32, String)) {
        for file in self.all() {
            let kept = fs::read_to_string(&file).ok().and_then(|words| serde_json::from_str::<Value>(&words).ok()).map(|one| Kept::read(&one));
            if let Some(kept) = kept {
                let (code, words) = run(&kept);
                if code == STILL_AWAY {
                    return;
                }
                let done = if code == 0 { "Done.".to_string() } else { format!("It did not work: {}", crate::js::cut(crate::js::trim(&words), 1500)) };
                if let Ok(mut to) = fs::OpenOptions::new().create(true).append(true).open(self.file(".sent")) {
                    let _ = writeln!(to, "- board {}: {done}", kept.short());
                }
            }
            let _ = fs::remove_file(file);
        }
    }
    /// What became of the kept commands, for the agent. It hears that once.
    pub fn sent(&self) -> Option<String> {
        let file = self.file(".sent");
        let words = fs::read_to_string(&file).ok()?;
        let _ = fs::remove_file(file);
        Some(format!("[agent-comms board] The board is back. It got what you ran meanwhile:\n{}", crate::js::trim_end(&words)))
    }
    /// A new program starts without what an earlier one left.
    pub fn clear(&self) {
        self.asked();
        let _ = fs::remove_file(self.file(".sent"));
    }
}

/// A command as the agent gave it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Kept {
    pub args: Vec<String>,
    pub cwd: String,
    pub stdin: Option<String>,
    pub once: String,
    /// Its work was done, and only the board does not know it yet.
    pub begun: bool,
}
impl Kept {
    fn read(one: &Value) -> Kept {
        Kept { args: one["args"].as_array().into_iter().flatten().map(crate::js::string).collect(), cwd: one.words("cwd"), stdin: one["stdin"].as_str().map(Into::into), once: one.words("once"), begun: false }
    }
    pub fn may_wait(&self) -> bool {
        self.begun || self.args.iter().find(|word| !word.starts_with('-')).is_some_and(|command| KEPT.contains(&command.as_str()))
    }
    fn short(&self) -> String {
        crate::js::cut(&self.args.iter().take(2).cloned().collect::<Vec<_>>().join(" "), 60).into()
    }
}
/// Writes a file so that nobody ever reads half of it.
fn whole(file: &Path, words: &str) -> Res<()> {
    let next = file.with_extension("new");
    crate::cli::write_private(&next, words)?;
    Ok(fs::rename(next, file)?)
}
