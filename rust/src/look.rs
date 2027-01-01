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
const ENOUGH_FOR_A_REVIEW: i64 = 5;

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
    let now = crate::away::now();
    Ok(fs::write(file, json!({ "task": task, "looks": 0, "since": now, "last": now }).to_string())?)
}
/// A review tries one change, so it needs fewer looks. One that uses the whole is not counted.
pub fn count_review(task: &Value, file: &Path) -> Res<()> {
    let name = task.words("id");
    match task["your_review"].as_str() {
        Some("this change") if read(file).is_none_or(|count| count["task"] != name.as_str() || count["review"] != true) => {
            count_looks(&name, true, file)?;
            let mut count = read(file).unwrap_or_default();
            count["review"] = json!(true);
            Ok(fs::write(file, count.to_string())?)
        }
        Some("the whole") => end_looks(file),
        _ => Ok(()),
    }
}
pub fn end_looks(file: &Path) -> Res<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}
const LONG_MS: i64 = 20 * 60_000;
const AGAIN_MS: i64 = 10 * 60_000;
const BREAK_MS: i64 = 15 * 60_000;
/// What to tell somebody who works on one task or review for long, now and then. A time without any sign of work was a break.
pub fn overtime(now: i64, file: &Path) -> Res<Option<String>> {
    let Some(mut count) = read(file) else { return Ok(None) };
    let (Some(since), Some(last)) = (count["since"].as_i64(), count["last"].as_i64()) else { return Ok(None) };
    let since = if now - last > BREAK_MS { since + (now - last) } else { since };
    let late = now - since >= LONG_MS && now - count["told"].as_i64().unwrap_or(0) >= AGAIN_MS;
    count["since"] = json!(since);
    count["last"] = json!(now);
    if late {
        count["told"] = json!(now);
    }
    fs::write(file, count.to_string())?;
    let (task, minutes) = (count.words("task"), (now - since) / 60_000);
    Ok(late.then(|| if count["review"] == true {
        format!("You review {task} for {minutes} minutes now. Decide: approve it with what you repaired, or if it still needs more than a small repair, reject {task} with everything that is wrong. Write in the note what you did not try.")
    } else {
        format!("You work on {task} for {minutes} minutes now. If what {task} asks for works, hand it in: what you did not try goes in --odd, and the rest becomes a task of its own: tell the coordinator. If it does not work yet, do only what it asks for.")
    }))
}
/// How often the page was looked at for this task, when that was counted.
pub fn looked(task: &str, file: &Path) -> Option<i64> {
    read(file).filter(|count| count["task"] == task)?["looks"].as_i64()
}
fn enough_for(task: &str, looks: i64) -> String {
    format!("You looked {looks} times for the review of {task}. Decide now with what you know: approve {task}, and write in the note what you did not try, or say what is wrong. Look again only to see something that you repaired.")
}
/// Counts this look. It gives what to tell the developer, and fails when a script plays the page once too often.
pub fn one_more(script: bool, file: &Path) -> Res<Option<String>> {
    // None for somebody without a task.
    let Some(mut count) = read(file) else { return Ok(None) };
    let (task, looks) = (count.words("task"), count["looks"].as_i64().unwrap_or(0));
    if count["review"] == true {
        let looks = looks + 1;
        count["looks"] = json!(looks);
        fs::write(file, count.to_string())?;
        return Ok((looks >= ENOUGH_FOR_A_REVIEW).then(|| enough_for(&task, looks)));
    }
    let hand_in = format!("Hand in what works: submit {task}. What you did not try goes in --odd, and the reviewer decides about it. What does not work and is not the point of {task} becomes a task of its own: tell the coordinator.");
    if script && looks >= TOO_MANY {
        return Err(Error::Other(format!("You looked {looks} times for {task}, so no more scripts that play it. {hand_in} You can still look without --js, to see what you repair.")));
    }
    let looks = looks + 1;
    count["looks"] = json!(looks);
    fs::write(file, count.to_string())?;
    Ok((looks >= ENOUGH).then(|| format!("You looked {looks} times for {task}. Do not check again what worked before, also not after a merge, in another size or from another address. {hand_in}")))
}
