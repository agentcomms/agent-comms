//! Versions of agent-comms: which are out, and how a newer one takes the place of this one: src/release.ts.
//!
//! The TypeScript updates a clone with Git. This is one program, so an update is a download of it, checked before it is used.

use crate::board::Board;
use crate::error::{Error, Res};
use crate::exec;
use crate::http::{Headers, Load};
use crate::js::{Fields, slice, trim};
use crate::picture::hex;
use crate::{re, refuse};
use crate::timer::{Timer, every};
use crate::waker::Shared;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const REPO: &str = "agentcomms/agent-comms";
const DAY: i64 = 24 * 60 * 60_000;
/// Holds the sum of each file of a release, as `sha256sum` writes them.
const SUMS: &str = "SHA256SUMS";

/// A version that is out. `notes` says what is new in it, as Markdown.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Release {
    pub version: String,
    pub tag: String,
    pub notes: String,
}
/// What an update goes to.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Step {
    pub from: String,
    pub to: String,
}
/// How it went. `failed` says why the old version is back.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Outcome {
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
}

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
pub fn changelog() -> String {
    let all = include_str!("../../CHANGELOG.md").replace("\r\n", "\n");
    re!(r"^# .*\n+").replace(&all, "").into_owned()
}

/// Compares two versions of three numbers.
fn compare(a: &str, b: &str) -> Ordering {
    let numbers = |version: &str| version.split('.').map(|n| n.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    numbers(a).cmp(&numbers(b))
}
/// Whether version `a` is newer than `b`.
pub fn above(a: &str, b: &str) -> bool {
    compare(a, b) == Ordering::Greater
}

/// Where the releases are. The variable is for the tests.
fn source(variable: &str, usual: String) -> String {
    std::env::var(variable).ok().filter(|set| !set.is_empty()).unwrap_or(usual)
}
fn asks() -> Headers {
    vec![("accept", "application/vnd.github+json".into()), ("user-agent", "agent-comms".into())]
}
/// Every version that is out, newest first. It asks for the public list, and sends nothing about this board.
pub fn released(load: &Load) -> Res<Vec<Release>> {
    let url = source("AGENT_COMMS_RELEASES", format!("https://api.github.com/repos/{REPO}/releases?per_page=30"));
    let answer = match load(&url, &asks(), Duration::from_secs(10)) {
        Ok(answer) if answer.ok() => answer,
        _ => refuse!("GitHub did not say which versions there are. Try again later."),
    };
    let all: Vec<Value> = serde_json::from_slice(&answer.body)?;
    let mut found: Vec<Release> = all
        .iter()
        .filter(|one| !one.truthy("draft") && !one.truthy("prerelease"))
        .filter_map(|one| {
            let tag = one.words("tag_name");
            let version = re!(r"^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$").captures(&tag)?[1].to_string();
            Some(Release { version, notes: slice(&one.words("body"), 0, 20_000).into(), tag })
        })
        .collect();
    found.sort_by(|a, b| compare(&b.version, &a.version));
    Ok(found)
}

/// Looks at most once a day, also when the board starts often, and never when the leader turned it off.
pub fn look_if_due(board: &Shared, load: &Load) -> Res<()> {
    let due = {
        let board = board.lock();
        let (on, at) = board.release_check()?;
        on && board.now() - at >= DAY
    };
    if due && let Ok(found) = released(load) {
        board.lock().keep_releases(&found)?;
    }
    Ok(())
}
pub fn watch_releases(board: Arc<Shared>, load: Arc<Load>) -> Timer {
    every(Duration::from_secs(60), Duration::from_secs(3600), move || {
        if let Err(error) = look_if_due(&board, &*load) {
            eprintln!("Looking for a new version failed: {error}");
        }
    })
}

/// The files of a release that this system needs: how they are called there, and here.
fn files() -> [(&'static str, &'static str); 2] {
    // The VMs run Linux, also on Windows.
    [if cfg!(windows) { ("agent-comms-windows.exe", "agent-comms.exe") } else { ("agent-comms-linux", "agent-comms") }, ("agent-comms-linux", "agent-comms-linux")]
}
/// Where the new files wait until the board has stopped.
fn waiting(folder: &Path) -> PathBuf {
    folder.join("next")
}
/// Gets the new version into the folder of the program, but changes nothing that runs.
pub fn prepare(Release { version: next, tag, .. }: &Release, folder: &Path, load: &Load) -> Res<()> {
    let from = source("AGENT_COMMS_DOWNLOADS", format!("https://github.com/{REPO}/releases/download"));
    let get = |name: &str| match load(&format!("{from}/{tag}/{name}"), &vec![("user-agent", "agent-comms".into())], Duration::from_secs(600)) {
        Ok(answer) if answer.ok() => Ok(answer.body),
        _ => Err(Error::Board(format!("{name} of version {next} could not be downloaded. Nothing was changed. Try again later."))),
    };
    let sums = String::from_utf8_lossy(&get(SUMS)?).into_owned();
    let to = waiting(folder);
    let _ = fs::remove_dir_all(&to);
    fs::create_dir_all(&to).map_err(|error| Error::Board(format!("The folder of the program cannot be changed: {error}")))?;
    for (there, here) in files() {
        let body = get(there)?;
        let sum = hex(&Sha256::digest(&body));
        if !sums.lines().any(|line| line.split_whitespace().collect::<Vec<_>>() == [sum.as_str(), there] || line == format!("{sum} *{there}")) {
            refuse!("{there} of version {next} is not what its release says, so it was not used. Nothing was changed.");
        }
        let file = to.join(here);
        fs::write(&file, body)?;
        #[cfg(unix)]
        fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
    }
    // It must start here at all, and be what the release says.
    let mut ask = exec::command(&to.join(files()[0].1).to_string_lossy());
    ask.arg("version").env("AGENT_COMMS_HOME", &to);
    match exec::run(ask, None, Duration::from_secs(30)) {
        Ok(said) if String::from_utf8_lossy(&said).lines().next().map(trim) == Some(&format!("agent-comms {next}")) => Ok(()),
        Ok(_) => refuse!("The release {next} holds another version, so it was made wrongly. Nothing was changed."),
        Err(failed) => refuse!("Version {next} does not run on this PC: {}. Nothing was changed.", slice(trim(failed.words()), 0, 300)),
    }
}

/// How a file is called while its new version is in its place. A program that runs can be renamed, but not deleted.
fn old(folder: &Path, name: &str) -> PathBuf {
    folder.join(format!("{name}.old"))
}
fn swap(folder: &Path, name: &str, new: &Path) -> Res<()> {
    let here = folder.join(name);
    if here.exists() {
        fs::rename(&here, old(folder, name))?;
    }
    fs::rename(new, &here)?;
    Ok(())
}
/// The copy of the database from before an update.
fn copy_of(database: &Path, Step { from, to }: &Step) -> PathBuf {
    database.with_file_name(format!("board-{from}-before-{to}.sqlite"))
}
/// Keeps a copy of the database and takes the new version. The board must have stopped.
pub fn take(step: &Step, database: &Path, folder: &Path) -> Res<()> {
    let busy: i64 = rusqlite::Connection::open(database)?.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    // Then the copy would lack the newest work.
    if busy != 0 {
        refuse!("Another program is using the database.");
    }
    // Those of the update before this one.
    for (_, here) in files() {
        let before = old(folder, here);
        if before.exists() && fs::remove_file(&before).is_err() {
            // It still runs: the one that started the board.
            fs::rename(&before, folder.join(format!("{here}.{}.old", std::process::id())))?;
        }
    }
    fs::copy(database, copy_of(database, step))?;
    for (_, here) in files() {
        if let Err(error) = swap(folder, here, &waiting(folder).join(here)) {
            files_back(folder)?;
            return Err(error);
        }
    }
    let _ = fs::remove_dir_all(waiting(folder));
    Ok(())
}
fn files_back(folder: &Path) -> Res<()> {
    for (_, here) in files() {
        let (before, here) = (old(folder, here), folder.join(here));
        if before.exists() {
            let _ = fs::remove_file(&here);
            fs::rename(before, here)?;
        }
    }
    Ok(())
}
/// Puts the old version and its database back.
pub fn put_back(step: &Step, database: &Path, folder: &Path) -> Res<()> {
    files_back(folder)?;
    for end in ["-wal", "-shm"] {
        let mut file = database.as_os_str().to_owned();
        file.push(end);
        let _ = fs::remove_file(PathBuf::from(file));
    }
    fs::copy(copy_of(database, step), database)?;
    Ok(())
}

impl Board {
    /// Whether the board may look for new versions by itself, and when it last did.
    pub fn release_check(&self) -> Res<(bool, i64)> {
        Ok((self.setting("release-check")? != "\"off\"", self.setting("release-at")?.parse().unwrap_or(0)))
    }
    /// The versions that are out and newer than this one, newest first.
    pub fn newer_than(&self, version: &str) -> Res<Vec<Release>> {
        let all: Vec<Release> = serde_json::from_str(&self.setting("releases")?).unwrap_or_default();
        Ok(all.into_iter().filter(|one| above(&one.version, version)).collect())
    }
    /// How the last update went, until the leader has seen it.
    pub fn last_update(&self) -> Res<Value> {
        Ok(serde_json::from_str(&self.setting("update")?).unwrap_or_default())
    }
    /// What the page shows of all this.
    pub fn release_state(&self, updates: bool) -> Res<Value> {
        let (on, at) = self.release_check()?;
        // The agents go on during an update.
        Ok(serde_json::json!({ "version": version(), "check": { "on": on, "at": at }, "newer": self.newer_than(version())?, "last": self.last_update()?, "updates": updates, "goes_on": true }))
    }
}
