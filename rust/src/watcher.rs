//! Watches pull requests and issues on GitHub: src/watcher.ts.

use crate::error::Res;
use crate::github::{GitHub, Place, Standing, place};
use crate::timer::{Timer, every};
use crate::waker::Shared;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const EVERY: Duration = Duration::from_secs(3 * 60);

/// Looks at each pull request and issue that a task waits for or has handed in, and tells the board how it stands.
pub fn watch_round(board: &Shared, standing: &dyn Fn(&Place, Option<&str>, bool) -> Res<Standing>, open: &mut dyn FnMut(&str) -> Res<String>) -> Res<()> {
    let watched = board.lock().watched()?;
    for one in watched {
        let Some(place) = place(&one.link) else { continue };
        let mut look = || -> Res<()> {
            let sealed = match &one.member {
                Some(member) => board.lock().sealed_key(member, "github")?,
                None => None,
            };
            let key = sealed.map(|sealed| open(&sealed)).transpose()?;
            let stands = standing(&place, key.as_deref(), one.checks)?;
            board.lock().saw_link(&one.link, stands)
        };
        // GitHub or the network may be away. The next round asks again.
        let _ = look();
    }
    Ok(())
}

pub fn start_watcher(board: Arc<Shared>, unseal: fn(&str) -> Res<String>) -> Timer {
    let github = GitHub::new(Box::new(crate::http::load));
    let mut opened: HashMap<String, String> = HashMap::new();
    let mut known = String::new();
    let mut last: Option<Instant> = None;
    // A new link is looked at within seconds, the others every few minutes.
    every(Duration::from_secs(5), Duration::from_secs(5), move || {
        let links = board.lock().watched().map(|watched| json!(watched).to_string()).unwrap_or_default();
        if links == known && last.is_some_and(|last| last.elapsed() < EVERY) {
            return;
        }
        known = links;
        last = Some(Instant::now());
        let mut open = |sealed: &str| -> Res<String> {
            if let Some(key) = opened.get(sealed) {
                return Ok(key.clone());
            }
            let key = unseal(sealed)?;
            opened.insert(sealed.into(), key.clone());
            Ok(key)
        };
        if let Err(error) = watch_round(&board, &|place, key, checks| github.standing(place, key, checks), &mut open) {
            eprintln!("Looking at GitHub failed: {error}");
        }
    })
}
