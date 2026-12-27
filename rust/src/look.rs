//! Counts how often a developer looks at a page: the counting of src/look.ts. The looking itself needs Node.

use crate::error::{Error, Res};
use crate::home::user_home;
use crate::js::Fields;
use serde_json::{Value, json};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// How often a developer looked at pages for the task at hand. Checking the same thing again and again is what takes most of a team's time.
pub fn looks() -> PathBuf {
    user_home().join(".cache").join("board-looks.json")
}
const ENOUGH: i64 = 15;
const TOO_MANY: i64 = 30;

fn read(file: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}
/// Counting starts with a task. `first` begins again, and otherwise a count that runs goes on.
pub fn count_looks(task: &str, first: bool, file: &Path) -> Res<()> {
    if !first && read(file).is_some_and(|count| count["task"] == task) {
        return Ok(());
    }
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    Ok(fs::write(file, json!({ "task": task, "looks": 0 }).to_string())?)
}
pub fn end_looks(file: &Path) -> Res<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}
/// Counts this look. It gives what to tell the developer, and fails when a script plays the page once too often.
pub fn one_more(script: bool, file: &Path) -> Res<Option<String>> {
    // None for a reviewer, or somebody without a task.
    let Some(count) = read(file) else { return Ok(None) };
    let (task, looks) = (count.words("task"), count["looks"].as_i64().unwrap_or(0));
    let hand_in = format!("Hand in what works: submit {task}. What you did not try goes in --odd, and the reviewer uses the whole. What does not work and is not the point of {task} becomes a task of its own: tell the coordinator.");
    if script && looks >= TOO_MANY {
        return Err(Error::Other(format!("You looked {looks} times for {task}, so no more scripts that play it. {hand_in} You can still look without --js, to see what you repair.")));
    }
    let looks = looks + 1;
    fs::write(file, json!({ "task": task, "looks": looks }).to_string())?;
    Ok((looks >= ENOUGH).then(|| format!("You looked {looks} times for {task}. Do not check again what worked before, also not after a merge, in another size or from another address. {hand_in}")))
}
