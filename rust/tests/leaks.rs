//! test/leaks.test.ts
mod common;
use agent_comms::http::Load;
use agent_comms::leaks::{check_branch, find_leaks, find_notes, leak_list};
use common::*;
use parking_lot::Mutex;

// Put together here, so that no search takes this file for a leak.
fn github() -> String {
    format!("ghp{}{}", "_", "a1B2".repeat(9))
}
fn patch(file: &str, line: &str) -> String {
    format!("From {} Mon Sep 17 00:00:00 2001\nSubject: Work\n\ndiff --git a/{file} b/{file}\n--- a/{file}\n+++ b/{file}\n@@ -1 +1 @@\n{line}\n", "ab12".repeat(10))
}

#[test]
fn keys_and_passwords_are_found_in_what_is_added_and_never_repeated() {
    let github = github();
    for line in [format!("const k = \"{github}\""), format!("-----BEGIN {} KEY-----", "RSA PRIVATE"), format!("url = postgres://me:{}@db/x", "hunter22"), format!("password: \"{}\"", "abcdef123456")] {
        let found = find_leaks(&patch("a.js", &format!("+{line}")), &[]);
        assert_eq!(found.len(), 1, "{line}");
        assert_eq!(found[0].commit, "ab12ab1");
        lacks(&leak_list(&found), "a1B2|hunter|abcdef");
    }
    for line in ["+const password = process.env.PASSWORD", "+token: \"${{ secrets.GITHUB_TOKEN }}\"", "+<input placeholder=\"password\">", &format!("-const k = \"{github}\""), &format!(" const k = \"{github}\"")] {
        assert_eq!(find_leaks(&patch("a.js", line), &[]), [], "{line}");
    }
    assert_eq!(find_leaks(&patch(".env", "+A=1"), &[]).len(), 1);
    assert_eq!(find_leaks(&patch(".env.example", "+A=1"), &[]).len(), 0);
    // A later commit that removes it leaves it in the history.
    assert_eq!(find_leaks(&(patch("a.js", &format!("+\"{github}\"")) + &patch("a.js", &format!("-\"{github}\""))), &[]).len(), 1);
    assert!(find_leaks(&patch("a.js", "+x = plain-looking-team-key"), &["plain-looking-team-key".into()])[0].ours);
}

#[test]
fn a_branch_that_cannot_be_searched_says_so() {
    let asked: &'static Mutex<Vec<String>> = Box::leak(Box::default());
    let answers = |status: u16, body: String| -> Box<Load> {
        Box::new(move |address, headers, _| {
            let key = key_of(headers, "authorization");
            asked.lock().push(format!("{address} {}", key.as_deref().unwrap_or("null")));
            Ok(if key.is_some() { answer(status, body.clone()) } else { answer(404, "") })
        })
    };
    let check = |load: &Load| check_branch("https://github.com/me/site", None, "t/1", &["k".into()], &[], load);
    assert_eq!(check(&answers(200, patch("a.js", &format!("+{}", github())))).leaks.len(), 1);
    assert_eq!(asked.lock().last().unwrap(), "https://api.github.com/repos/me/site/compare/HEAD...t/1 Bearer k");
    matches(&check(&answers(406, String::new())).missed.unwrap(), "too large");
    matches(&check(&|_, _, _| Err("off".into())).missed.unwrap(), "did not answer");
}

#[test]
fn notes_about_the_work_are_found_in_comments_and_texts_and_only_when_everybody_can_read_them() {
    let notes = |file: &str, line: &str| find_notes(&patch(file, line)).into_iter().map(|one| one.what).collect::<Vec<_>>();
    assert_eq!(notes("a.js", "+ * for the damage owner (T-1178), godly M-1473"), ["T-1178", "M-1473"]);
    assert_eq!(notes("a.js", "+go(); // see T-12"), ["T-12"]);
    assert_eq!(notes("NOTES.md", "+Made for T-12 in /home/agent/src"), ["T-12", "/home/agent"]);
    assert_eq!(notes("a.css", "+/* as T-3 wants */"), ["T-3"]);
    for line in ["+const tank = 'T-34';", "- // T-12", "  // T-12", "+// the t-shirt"] {
        assert_eq!(notes("a.js", line), Vec::<String>::new(), "{line}");
    }
    // A commit may name its task.
    assert_eq!(find_notes("From ab12 Mon\nSubject: T-12: Work\n\n+ // T-12"), []);
    let check = |open: bool| {
        check_branch("https://github.com/me/site", None, "t/1", &["k".into()], &[], &move |_: &str, headers: &Vec<(&str, String)>, _| {
            let key = headers.iter().any(|(name, _)| *name == "authorization");
            Ok(answer(if open || key { 200 } else { 404 }, patch("a.js", "+// T-12")))
        })
    };
    assert_eq!((check(true).notes.len(), check(false).notes.len()), (1, 0));
}
