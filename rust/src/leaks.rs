//! Keys and passwords in what is handed on: src/leaks.ts.

use crate::http::{Load, encode};
use crate::js::trim;
use crate::re;
use regex::Regex;
use std::time::Duration;

fn kinds(line: &str) -> Option<&'static str> {
    // Rust has no pattern that looks ahead, so these two are looked at once more.
    let long = |found: &Regex, test: fn(&str) -> bool| found.captures_iter(line).any(|one| test(&one[1]));
    let digit = |words: &str| words.contains(|c: char| c.is_ascii_digit());
    let both = |words: &str| words.contains(|c: char| c.is_ascii_digit()) && words.contains(|c: char| c.is_ascii_alphabetic());
    if re!(r"\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_\w{50,}").is_match(line) {
        Some("a GitHub key")
    } else if re!(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b").is_match(line) {
        Some("an AWS key")
    } else if re!(r"\bAIza[\w-]{35}").is_match(line) {
        Some("a Google key")
    } else if long(re!(r"\bsk-([\w-]{32,})"), digit) {
        Some("an AI provider key")
    } else if re!(r"\bxox[abeoprs]-[\w-]{10,}").is_match(line) {
        Some("a Slack key")
    } else if re!(r"\b[sr]k_live_[A-Za-z0-9]{20,}").is_match(line) {
        Some("a Stripe key")
    } else if re!(r"\bnpm_[A-Za-z0-9]{36}").is_match(line) {
        Some("an npm key")
    } else if re!(r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----").is_match(line) {
        Some("a private key")
    } else if re!(r#"(?i)\b[a-z][a-z0-9+.-]*://[^\s:@/"'`]+:[^\s:@/"'`$<{*]{6,}@"#).is_match(line) {
        Some("a password in an address")
    } else if long(re!(r#"(?i)(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)["']?\s*[:=]\s*["'`]([^"'`\s${}<>]{12,})["'`]"#), both) {
        Some("a password")
    } else {
        None
    }
}
fn holds_keys(file: &str) -> bool {
    re!(r"(?i)(?:^|/)(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pfx|p12))$").is_match(file) && !re!(r"(?i)(?:^|/)\.env\.(?:example|sample|template)$").is_match(file)
}

/// `ours` is a key that the board itself holds, so there is no doubt about it. The value is never repeated.
#[derive(Clone, Debug, PartialEq)]
pub struct Leak {
    pub what: String,
    pub file: String,
    pub commit: String,
    pub ours: bool,
}
/// What a series of patches adds, commit by commit: what a later commit removes can still be read in the history.
pub fn find_leaks(patches: &str, ours: &[String]) -> Vec<Leak> {
    let mut found: Vec<Leak> = Vec::new();
    let (mut file, mut commit) = (String::new(), String::new());
    let mut add = |what: &str, mine: bool, file: &str, commit: &str| {
        let leak = Leak { what: what.into(), file: if file.is_empty() { "the commit message".into() } else { file.into() }, commit: commit.into(), ours: mine };
        match found.iter_mut().find(|one| one.what == leak.what && one.file == leak.file) {
            Some(old) => *old = leak,
            None => found.push(leak),
        }
    };
    for line in patches.split('\n') {
        if let Some(start) = re!(r"^(?:From|commit) ([0-9a-f]{40})\b").captures(line) {
            commit = start[1][..7].to_string();
            file.clear();
        } else if let Some(name) = line.strip_prefix("+++ ") {
            let name = re!(r#"^"?b/"#).replace(trim(name), "");
            file = name.strip_suffix('"').unwrap_or(&name).to_string();
            if file != "/dev/null" && holds_keys(&file) {
                add("a file that holds keys", false, &file, &commit);
            }
        } else if if file.is_empty() { !line.starts_with("diff ") } else { line.starts_with('+') } {
            if ours.iter().any(|key| key.len() > 15 && line.contains(key.as_str())) {
                add("a key of this team", true, &file, &commit);
            } else if let Some(what) = kinds(line) {
                add(what, false, &file, &commit);
            }
        }
    }
    found
}
/// Tasks, messages and places in a VM that a comment or a text names. They mean nothing to who reads the code later. Commit messages may name a task.
pub fn find_notes(patches: &str) -> Vec<Leak> {
    let mut found: Vec<Leak> = Vec::new();
    let mut file = String::new();
    for line in patches.split('\n') {
        if line.starts_with("From ") || line.starts_with("diff ") {
            file.clear();
        } else if let Some(name) = line.strip_prefix("+++ ") {
            file = re!(r#"^"?b/"#).replace(trim(name), "").trim_end_matches('"').to_string();
        } else if let Some(added) = line.strip_prefix('+').filter(|_| !file.is_empty()) {
            let text = re!(r"(?i)\.(?:md|txt)$").is_match(&file);
            let Some(comment) = (if text { Some(added) } else { re!(r"(?:^|\s)(?://|/\*|\*|#|<!--|--)\s?.*$").find(added).map(|one| one.as_str()) }) else { continue };
            for one in re!(r"\b[TM]-\d+\b|/home/agent\b").find_iter(comment) {
                if !found.iter().any(|old| old.what == one.as_str() && old.file == file) {
                    found.push(Leak { what: one.as_str().into(), file: file.clone(), commit: String::new(), ours: false });
                }
            }
        }
    }
    found
}
pub fn leak_list(leaks: &[Leak]) -> String {
    let first = leaks.iter().take(6).map(|l| format!("{} in {}{}", l.what, l.file, if l.commit.is_empty() { String::new() } else { format!(" (commit {})", l.commit) })).collect::<Vec<_>>().join(", ");
    if leaks.len() > 6 { format!("{first} and {} more", leaks.len() - 6) } else { first }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct LeakCheck {
    pub leaks: Vec<Leak>,
    /// What looks like a note about the team's own work, when everybody can read the repository.
    pub notes: Vec<Leak>,
    /// Why it could not be looked at.
    pub missed: Option<String>,
}
/// OWNER/NAME of a repository on GitHub.
pub fn on_github(repo: &str) -> Option<String> {
    let name = re!(r"^https://github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?/?$").captures(repo)?;
    Some(name[1].to_string())
}
/// Looks at every commit of a branch on GitHub.
pub fn check_branch(repo: &str, base: Option<&str>, branch: &str, keys: &[String], ours: &[String], load: &Load) -> LeakCheck {
    let missed = |why: String| LeakCheck { missed: Some(why), ..LeakCheck::default() };
    let Some(name) = on_github(repo) else { return missed("it is not on GitHub".into()) };
    let path = |name: &str| name.split('/').map(encode).collect::<Vec<_>>().join("/");
    let mut status = 0;
    for key in std::iter::once(None).chain(keys.iter().map(Some)) {
        let mut headers = vec![("accept", "application/vnd.github.patch".to_string()), ("user-agent", "agent-comms".into())];
        headers.extend(key.map(|key| ("authorization", format!("Bearer {key}"))));
        let Ok(answer) = load(&format!("https://api.github.com/repos/{name}/compare/{}...{}", path(base.unwrap_or("HEAD")), path(branch)), &headers, Duration::from_secs(30)) else {
            return missed("GitHub did not answer".into());
        };
        status = answer.status;
        if answer.ok() {
            let patches = answer.text();
            // GitHub shows it without a key, so everybody can read it.
            let notes = if key.is_none() { find_notes(&patches) } else { vec![] };
            return LeakCheck { leaks: find_leaks(&patches, ours), notes, missed: None };
        }
        if ![401, 403, 404, 429].contains(&status) {
            break;
        }
    }
    missed(if [406, 422].contains(&status) { "the change is too large for GitHub to show".into() } else { format!("GitHub answered {status}") })
}
