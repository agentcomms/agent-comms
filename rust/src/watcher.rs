//! Watches pull requests and issues on GitHub: src/watcher.ts.

use crate::board::{Dropped, MainNext, Ready, TestedMain};
use crate::error::Res;
use crate::github::{GitHub, MainRun, Place, Standing, Tried, place};
use crate::timer::{Timer, every};
use crate::waker::Shared;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const EVERY: Duration = Duration::from_secs(3 * 60);
/// An answer that did not change costs nothing of what GitHub allows.
const MAIN_EVERY: Duration = Duration::from_secs(15);

/// Looks at each pull request and issue that a task waits for or has handed in, and tells the board how it stands.
pub fn watch_round(board: &Shared, standing: &dyn Fn(&Place, Option<&str>, bool) -> Res<Standing>, open: &mut dyn FnMut(&str) -> Res<String>) -> Res<()> {
    let watched = board.lock().watched()?;
    for one in watched {
        let Some(place) = place(&one.link) else { continue };
        let mut look = || -> Res<()> {
            let sealed = match &one.member {
                Some(member) => board.lock().github_key(member, &place.repo)?,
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

/// Closes the pull requests of dropped tasks. Left open, they look as if somebody still works in those files.
pub fn dropped_round(board: &Shared, standing: &dyn Fn(&Place, &str) -> Res<Standing>, close: &dyn Fn(&Dropped, &str) -> Res<bool>, open: &mut dyn FnMut(&str) -> Res<String>) -> Res<()> {
    let dropped = board.lock().dropped_pulls()?;
    for one in dropped {
        let mut look = || -> Res<()> {
            let Some(place) = place(&one.link) else { return Ok(()) };
            let key = open(&one.key)?;
            let stands = standing(&place, &key)?;
            if stands == Standing::Unseen {
                return Ok(());
            }
            if ![Standing::Open, Standing::Failing].contains(&stands) {
                return board.lock().saw_dropped(&one, stands, None);
            }
            let closed = close(&one, &key)?;
            board.lock().saw_dropped(&one, if closed { Standing::Closed } else { stands }, Some(closed))
        };
        // GitHub or the network may be away. The next round asks again.
        let _ = look();
    }
    Ok(())
}

/// Looks at the tests on the main branches, before something new goes in there.
pub fn main_round(
    board: &Shared, look: &dyn Fn(&TestedMain, &str) -> Res<Option<MainRun>>, again: &dyn Fn(&TestedMain, i64, &str) -> Res<bool>, between: &dyn Fn(&TestedMain, &MainRun, &str) -> Res<(Vec<u64>, Vec<String>)>, open: &mut dyn FnMut(&str) -> Res<String>,
) -> Res<()> {
    let tested = board.lock().tested_on_main()?;
    for one in tested {
        let mut see = || -> Res<()> {
            let key = open(&one.key)?;
            let Some(run) = look(&one, &key)? else { return Ok(()) };
            let next = board.lock().saw_main(&one, &run)?;
            match next {
                MainNext::Nothing => Ok(()),
                MainNext::RunAgain if again(&one, run.run, &key).unwrap_or(false) => Ok(()),
                MainNext::RunAgain => board.lock().not_again(&one),
                MainNext::Broken => {
                    let (pulls, failed) = between(&one, &run, &key)?;
                    board.lock().main_broke(&one, &run, &pulls, &failed)
                }
            }
        };
        if let Err(error) = see() {
            // GitHub or the network may be away. The next round looks again.
            eprintln!("Looking at the tests on the main branch failed: {error}");
        }
    }
    Ok(())
}

/// Merges what was approved, as it was reviewed. What others wait for goes first. What needs somebody goes to one member, with the reason.
pub fn merge_round(board: &Shared, tried: &dyn Fn(&Ready, &str) -> Res<Tried>, open: &mut dyn FnMut(&str) -> Res<String>) -> Res<()> {
    let ready = board.lock().ready_to_merge()?;
    for one in ready {
        let mut merge = || -> Res<()> {
            let key = open(&one.key)?;
            let tried = tried(&one, &key)?;
            board.lock().saw_merge(&one, &tried)
        };
        // GitHub or the network may be away. The next round tries again, and after a while a member does it.
        let _ = merge();
    }
    Ok(())
}

/// Reads what others wrote on the pull requests of the agents, and in the repositories of the projects.
pub fn news_round(board: &Shared, github: &GitHub, open: &mut dyn FnMut(&str) -> Res<String>) -> Res<()> {
    let (watched, repos) = {
        let board = board.lock();
        (board.watched()?, board.own_repos()?)
    };
    for one in watched {
        let mut look = || -> Res<()> {
            let (Some(place), Some(member)) = (place(&one.link), &one.member) else { return Ok(()) };
            let Some(sealed) = board.lock().github_key(member, &place.repo)? else { return Ok(()) };
            let key = open(&sealed)?;
            github.meet(&key)?;
            let since = board.lock().heard_until(&one.link)?;
            let (until, said) = github.news_on(&place, &key, since.as_deref())?;
            board.lock().hear(&one.link, &until, None, &said)
        };
        let _ = look();
    }
    for (repo, project, sealed) in repos {
        let mut look = || -> Res<()> {
            let key = open(&sealed)?;
            github.meet(&key)?;
            let since = board.lock().heard_until(&repo)?;
            // What stood there before is not new.
            let Some(since) = since else {
                let board = board.lock();
                return board.hear(&repo, &board.now_on_github(), None, &[]);
            };
            let (until, said) = github.news_in(&repo, &key, &since)?;
            board.lock().hear(&repo, &until, Some(project), &said)
        };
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
        // Failed checks matter for what an agent opened. For the others that would only cost questions.
        let standing = |place: &Place, key: Option<&str>, checks: bool| github.standing(place, key, checks || (key.is_some() && github.is_own(place)));
        let close = |one: &Dropped, key: &str| crate::github::close_pull(&crate::http::load, &crate::http::patch, &one.link, &one.branch, key);
        if let Err(error) = dropped_round(&board, &|place, key| github.standing(place, Some(key), false), &close, &mut open) {
            eprintln!("Closing dropped pull requests failed: {error}");
        }
        if let Err(error) = watch_round(&board, &standing, &mut open).and_then(|()| news_round(&board, &github, &mut open)) {
            eprintln!("Looking at GitHub failed: {error}");
        }
    })
}

/// Merges by itself, apart from the watcher: that one can take long, and others wait for what is merged.
pub fn start_merger(board: Arc<Shared>, unseal: fn(&str) -> Res<String>) -> Timer {
    let github = GitHub::new(Box::new(crate::http::load));
    let mut opened: HashMap<String, String> = HashMap::new();
    let mut last: Option<Instant> = None;
    every(Duration::from_secs(5), Duration::from_secs(5), move || {
        let mut open = |sealed: &str| -> Res<String> {
            if let Some(key) = opened.get(sealed) {
                return Ok(key.clone());
            }
            let key = unseal(sealed)?;
            opened.insert(sealed.into(), key.clone());
            Ok(key)
        };
        let tried = |one: &Ready, key: &str| github.merge(&crate::http::put, &crate::http::post, &one.link, &one.branch, &one.commit, one.brought, one.on_main, key);
        if last.is_none_or(|last| last.elapsed() >= MAIN_EVERY) {
            last = Some(Instant::now());
            let look = |one: &TestedMain, key: &str| github.main_run(&one.repo, &one.branch, &one.file, key);
            let again = |one: &TestedMain, run: i64, key: &str| crate::github::run_again(&crate::http::post, &one.repo, run, key);
            let between = |one: &TestedMain, run: &MainRun, key: &str| {
                // Without the names, the task still has the link.
                let failed = github.failed_in(&one.repo, run.run, key).unwrap_or_default();
                Ok((github.merged_between(&one.repo, &one.good, &run.commit, key)?, failed))
            };
            if let Err(error) = main_round(&board, &look, &again, &between, &mut open) {
                eprintln!("Looking at the main branches failed: {error}");
            }
        }
        if let Err(error) = merge_round(&board, &tried, &mut open) {
            eprintln!("Merging failed: {error}");
        }
    })
}
