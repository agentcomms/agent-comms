//! How a pull request or an issue on GitHub stands: src/github.ts.

use crate::error::{Error, Res};
use crate::http::{Answer, Load, Post, encode};
use crate::js::{Fields, trim, truthy};
use crate::outside::{Deed, Said, Voice, clean, is_signed, one_line, signed};
use crate::re;
use crate::repo::both_changed;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// An issue that is closed as completed counts as merged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    Open,
    Failing,
    Merged,
    Closed,
    Invalid,
    Unseen,
}
impl Standing {
    pub fn name(self) -> &'static str {
        match self {
            Standing::Open => "open",
            Standing::Failing => "failing",
            Standing::Merged => "merged",
            Standing::Closed => "closed",
            Standing::Invalid => "invalid",
            Standing::Unseen => "unseen",
        }
    }
    pub fn from_name(name: &str) -> Option<Self> {
        [Self::Open, Self::Failing, Self::Merged, Self::Closed, Self::Invalid, Self::Unseen].into_iter().find(|one| one.name() == name)
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub repo: String,
    pub number: u64,
}

/// What came of a merge that the board tried by itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Tried {
    Merged,
    /// GitHub or the tests need more time.
    Later,
    /// The main branch is in it now, as this commit. Its tests run again.
    Brought(String),
    /// Somebody has to look at it.
    No(String),
}
/// The newest run of the tests on a main branch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainRun {
    pub run: i64,
    pub attempt: i64,
    /// When it began, so that one from before a repair does not count against it.
    pub began: i64,
    pub commit: String,
    /// Whether they passed. None while they run.
    pub ended: Option<bool>,
    /// Whether a newer one runs or waits.
    pub newer: bool,
    /// How many seconds those that passed lately took, the quickest of them: one can wait for another first. 0 while fewer than three passed.
    pub took: i64,
    /// When each of those that passed ended, and how many seconds it took. The newest first.
    pub passed: Vec<(i64, i64)>,
    pub link: String,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Checks {
    None,
    Running,
    Failed,
    Passed,
}

const TURNED_DOWN: [&str; 3] = ["invalid", "duplicate", "wontfix"];
const ME: &str = "/user";
const FAILED: [&str; 4] = ["failure", "timed_out", "startup_failure", "action_required"];

/// Whether two changes of this file can break each other, although Git puts them together. Texts, lists and pages seldom do.
fn is_code(file: &str) -> bool {
    !re!(r"(?i)\.(md|txt|html?|css|json|lock|svg|png|jpe?g|webp)$").is_match(file)
}
/// Reads the link of a pull request or an issue.
pub fn place(link: &str) -> Option<Place> {
    let found = re!(r"(?i)^https://github\.com/([\w.-]+/[\w.-]+)/(?:pull|issues)/(\d{1,10})(?:[/?#]\S*)?$").captures(trim(link))?;
    Some(Place { repo: found[1].to_string(), number: found[2].parse().ok()? })
}

/// Sends an answer that the leader approved, signed, so that nobody takes it for the leader's own words.
pub fn send_reply(post: &Post, link: &str, text: &str, name: &str, key: &str) -> Res<()> {
    let Some(Place { repo, number }) = place(link) else { return Err(Error::Other("It is no link of an issue or a pull request.".into())) };
    let headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into()), ("content-type", "application/json".into()), ("authorization", format!("Bearer {key}"))];
    let body = json!({ "body": signed(text, name) }).to_string();
    let answer = post(&format!("https://api.github.com/repos/{repo}/issues/{number}/comments"), &headers, body.as_bytes(), Duration::from_secs(20)).map_err(Error::Other)?;
    if !answer.ok() {
        return Err(Error::Other(format!("GitHub answered {}.", answer.status)));
    }
    Ok(())
}

/// Asks GitHub to do the failed part of a run once more. Says whether it does.
pub fn run_again(post: &Post, repo: &str, run: i64, key: &str) -> Res<()> {
    let headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into()), ("content-type", "application/json".into()), ("authorization", format!("Bearer {key}"))];
    let answer = post(&format!("https://api.github.com/repos/{repo}/actions/runs/{run}/rerun-failed-jobs"), &headers, b"{}", Duration::from_secs(20)).map_err(Error::Other)?;
    if answer.ok() { Ok(()) } else { Err(Error::Other(format!("GitHub answered {}: {}", answer.status, String::from_utf8_lossy(&answer.body).chars().take(200).collect::<String>()))) }
}

/// Closes a pull request when it comes from this branch. Says whether GitHub did it.
pub fn close_pull(load: &Load, patch: &Post, link: &str, branch: &str, key: &str) -> Res<bool> {
    let Some(Place { repo, number }) = place(link) else { return Ok(false) };
    let url = format!("https://api.github.com/repos/{repo}/pulls/{number}");
    let headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into()), ("content-type", "application/json".into()), ("authorization", format!("Bearer {key}"))];
    let away = |status: u16| status == 429 || status >= 500;
    let pull = load(&url, &headers, Duration::from_secs(15)).map_err(Error::Other)?;
    if away(pull.status) {
        return Err(Error::Other(format!("GitHub answered {}.", pull.status)));
    }
    if !pull.ok() || serde_json::from_slice::<Value>(&pull.body)?["head"].words("ref") != branch {
        return Ok(false);
    }
    let answer = patch(&url, &headers, br#"{"state":"closed"}"#, Duration::from_secs(20)).map_err(Error::Other)?;
    if away(answer.status) {
        return Err(Error::Other(format!("GitHub answered {}.", answer.status)));
    }
    Ok(answer.ok())
}

/// Asks GitHub. It remembers the last answers, because an unchanged one costs nothing of what GitHub allows for each hour.
pub struct GitHub {
    known: Mutex<HashMap<String, (String, Value)>>,
    /// The accounts of the keys that were used here: those that the leader gave the agents.
    accounts: Mutex<HashMap<String, String>>,
    load: Box<Load>,
}
impl GitHub {
    pub fn new(load: Box<Load>) -> Self {
        GitHub { known: Mutex::default(), accounts: Mutex::default(), load }
    }

    /// Gives null for something that is not there, or that this key may not see.
    fn get(&self, path: &str, key: Option<&str>) -> Res<Value> {
        let old = self.known.lock().unwrap().get(path).cloned();
        let address = if path == ME { "https://api.github.com/user".into() } else { format!("https://api.github.com/repos/{path}") };
        let mut headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into())];
        headers.extend(key.map(|key| ("authorization", format!("Bearer {key}"))));
        headers.extend(old.as_ref().map(|(tag, _)| ("if-none-match", tag.clone())));
        let answer = (self.load)(&address, &headers, Duration::from_secs(15)).map_err(Error::Other)?;
        if let (304, Some((_, body))) = (answer.status, old) {
            return Ok(body);
        }
        // A key for other repositories is refused, also for a public one.
        if key.is_some() && [401, 403, 404].contains(&answer.status) && answer.header("x-ratelimit-remaining") != Some("0") {
            return self.get(path, None);
        }
        if [404, 410, 451].contains(&answer.status) {
            return Ok(Value::Null);
        }
        if !answer.ok() {
            return Err(Error::Other(format!("GitHub answered {}.", answer.status)));
        }
        let body: Value = serde_json::from_slice(&answer.body)?;
        // What two branches changed can be large, and is asked once.
        if let Some(tag) = answer.header("etag").filter(|_| !path.contains("/compare/")) {
            let mut known = self.known.lock().unwrap();
            // The question changes with the time, and an old one never comes back.
            if let Some((start, _)) = path.split_once("&since=") {
                known.retain(|path, _| !path.starts_with(&format!("{start}&since=")));
            }
            known.insert(path.into(), (tag.into(), body.clone()));
        }
        Ok(body)
    }

    /// Whether an account belongs to a key that the leader gave.
    fn is_ours(&self, login: &str) -> bool {
        !login.is_empty() && self.accounts.lock().unwrap().values().any(|one| one == login)
    }
    pub fn meet(&self, key: &str) -> Res<()> {
        if self.accounts.lock().unwrap().contains_key(key) {
            return Ok(());
        }
        // The answer is kept for each path, and another key is another account.
        self.known.lock().unwrap().remove(ME);
        let login = self.get(ME, Some(key))?.words("login");
        self.accounts.lock().unwrap().insert(key.into(), login);
        Ok(())
    }
    /// Whether an agent opened it, so that it can do something about its checks and comments.
    pub fn is_own(&self, Place { repo, number }: &Place) -> bool {
        let known = self.known.lock().unwrap();
        let author = [format!("{repo}/issues/{number}"), format!("{repo}/pulls/{number}")].iter().find_map(|path| known.get(path).map(|(_, one)| one["user"].words("login")));
        drop(known);
        author.is_some_and(|author| self.is_ours(&author))
    }
    fn said(&self, one: &Value, deed: Deed) -> Option<Said> {
        let (author, text) = (one["user"].words("login"), one.words("body"));
        let ours = self.is_ours(&author);
        // Bots talk without end, and what an agent wrote is no news.
        if author.is_empty() || one["user"]["type"] == "Bot" || (ours && is_signed(&text)) {
            return None;
        }
        let voice = match one.words("author_association").as_str() {
            _ if ours => Voice::Leader,
            "OWNER" | "MEMBER" | "COLLABORATOR" => Voice::Maintainer,
            _ => Voice::Stranger,
        };
        let title = if matches!(deed, Deed::Issue | Deed::Pull) { one_line(&one.words("title")) } else { String::new() };
        Some(Said { link: one.words("html_url"), deed, author, voice, title, text: clean(&text) })
    }
    /// What was said on a pull request or an issue of an agent since then, and up to when that is. Without `since` it only notes where to begin.
    pub fn news_on(&self, place: &Place, key: &str, since: Option<&str>) -> Res<(String, Vec<Said>)> {
        let Place { repo, number } = place;
        let mut issue = self.get(&format!("{repo}/issues/{number}"), Some(key))?;
        if !truthy(&issue) {
            issue = self.get(&format!("{repo}/pulls/{number}"), Some(key))?;
        }
        let until = issue.words("updated_at");
        let Some(since) = since else { return Ok((until, vec![])) };
        if until.as_str() <= since || !self.is_own(place) {
            return Ok((until.max(since.into()), vec![]));
        }
        let (mut until, mut found) = (until, vec![]);
        let mut add = |all: Value, deed: Option<Deed>, at: &str| {
            for one in all.as_array().into_iter().flatten().filter(|one| one.words(at).as_str() > since) {
                until = until.clone().max(one.words(at));
                let deed = deed.unwrap_or(if one["state"] == "CHANGES_REQUESTED" { Deed::Changes } else { Deed::Comment });
                // An approval without words, or a review that only holds comments on lines.
                if deed == Deed::Comment && one.words("body").is_empty() {
                    continue;
                }
                found.extend(self.said(one, deed));
            }
        };
        add(self.get(&format!("{repo}/issues/{number}/comments?per_page=100&since={since}"), Some(key))?, Some(Deed::Comment), "created_at");
        if issue.truthy("pull_request") || issue.truthy("head") {
            add(self.get(&format!("{repo}/pulls/{number}/reviews?per_page=100"), Some(key))?, None, "submitted_at");
            add(self.get(&format!("{repo}/pulls/{number}/comments?per_page=100&since={since}"), Some(key))?, Some(Deed::Comment), "created_at");
        }
        Ok((until, found))
    }
    /// What was opened or said in a whole repository since then. Nothing for one that the key cannot write to.
    pub fn news_in(&self, repo: &str, key: &str, since: &str) -> Res<(String, Vec<Said>)> {
        let (mut until, mut found) = (since.to_string(), vec![]);
        if !self.get(repo, Some(key))?["permissions"].truthy("push") {
            return Ok((until, found));
        }
        for (path, opened) in [("issues?state=all&", true), ("issues/comments?", false), ("pulls/comments?", false)] {
            let all = self.get(&format!("{repo}/{path}sort=updated&direction=asc&per_page=100&since={since}"), Some(key))?;
            for one in all.as_array().into_iter().flatten() {
                until = until.max(one.words("updated_at"));
                if one.words("created_at").as_str() > since {
                    let deed = if !opened { Deed::Comment } else if one.truthy("pull_request") { Deed::Pull } else { Deed::Issue };
                    found.extend(self.said(one, deed));
                }
            }
        }
        Ok((until, found))
    }

    /// `checks` also looks at the checks of a pull request that is open. That takes more questions.
    pub fn standing(&self, Place { repo, number }: &Place, key: Option<&str>, checks: bool) -> Res<Standing> {
        let mut issue = self.get(&format!("{repo}/issues/{number}"), key)?;
        if !truthy(&issue) {
            // A key that may open pull requests, but not see issues, gets an answer only here.
            issue = self.get(&format!("{repo}/pulls/{number}"), key)?;
            if !truthy(&issue) {
                return Ok(Standing::Unseen);
            }
            issue["pull_request"] = json!({ "merged_at": issue.at("merged_at") });
        }
        let merged = if issue.truthy("pull_request") { issue["pull_request"].truthy("merged_at") } else { issue["state"] == "closed" && issue["state_reason"] == "completed" };
        if merged {
            return Ok(Standing::Merged);
        }
        if issue["state"] == "closed" {
            return Ok(Standing::Closed);
        }
        let labels = issue["labels"].as_array().cloned().unwrap_or_default();
        if labels.iter().any(|label| TURNED_DOWN.contains(&label.as_str().or(label.at("name").as_str()).unwrap_or("").to_lowercase().as_str())) {
            return Ok(Standing::Invalid);
        }
        if !checks || !issue.truthy("pull_request") {
            return Ok(Standing::Open);
        }
        let pull = self.get(&format!("{repo}/pulls/{number}"), key)?;
        if !truthy(&pull) {
            return Ok(Standing::Open);
        }
        Ok(if self.checks(repo, &pull["head"].words("sha"), key)? == Checks::Failed { Standing::Failing } else { Standing::Open })
    }
    fn checks(&self, repo: &str, sha: &str, key: Option<&str>) -> Res<Checks> {
        let runs = self.get(&format!("{repo}/commits/{sha}/check-runs?per_page=100"), key)?;
        let older = self.get(&format!("{repo}/commits/{sha}/status"), key)?;
        let all = runs["check_runs"].as_array().cloned().unwrap_or_default();
        // While some still run, the result can change.
        if all.iter().any(|run| run["status"] != "completed") || (older.truthy("total_count") && older["state"] == "pending") {
            return Ok(Checks::Running);
        }
        let failed = all.iter().any(|run| FAILED.contains(&run["conclusion"].as_str().unwrap_or(""))) || (older.truthy("total_count") && ["failure", "error"].contains(&older["state"].as_str().unwrap_or("")));
        Ok(if failed {
            Checks::Failed
        } else if all.is_empty() && !older.truthy("total_count") {
            Checks::None
        } else {
            Checks::Passed
        })
    }
    /// The newest run of a workflow for a branch that ended, or else the one that runs. None when there is none yet. What was cancelled made room for a newer one.
    pub fn main_run(&self, repo: &str, branch: &str, file: &str, key: &str) -> Res<Option<MainRun>> {
        let branch = if branch.is_empty() { self.get(repo, Some(key))?.words("default_branch") } else { branch.to_string() };
        let all = self.get(&format!("{repo}/actions/workflows/{file}/runs?event=push&per_page=50&branch={}", encode(&branch)), Some(key))?;
        let runs: Vec<&Value> = all["workflow_runs"].as_array().into_iter().flatten().filter(|run| !["cancelled", "skipped", "neutral", "stale"].contains(&run["conclusion"].as_str().unwrap_or(""))).collect();
        let ended = |run: &Value| (run["status"] == "completed").then(|| run["conclusion"] == "success");
        // While work is merged, a newer one nearly always runs or waits.
        let newest = runs.iter().position(|run| ended(run).is_some()).unwrap_or(0);
        let second = |run: &Value, key: &str| re!(r"T(\d\d):(\d\d):(\d\d)").captures(&run.words(key)).map(|at| (1..4).fold(0, |sum, i| sum * 60 + at[i].parse::<i64>().unwrap_or(0)));
        let passed: Vec<(i64, i64)> = runs.iter().filter(|run| ended(run) == Some(true)).filter_map(|run| Some((crate::js::parse_date(&run.words("updated_at"))?, (second(run, "updated_at")? - second(run, "run_started_at")?).rem_euclid(24 * 3600)))).collect();
        let took = if passed.len() < 3 { 0 } else { passed.iter().take(5).map(|one| one.1).min().unwrap_or(0) };
        Ok(runs.get(newest).map(|run| MainRun {
            run: run["id"].as_i64().unwrap_or(0),
            attempt: run["run_attempt"].as_i64().unwrap_or(1),
            began: crate::js::parse_date(&run.words("run_started_at")).unwrap_or(i64::MAX),
            commit: run.words("head_sha"),
            ended: ended(run),
            newer: newest > 0,
            took,
            passed: passed.clone(),
            link: run.words("html_url"),
        }))
    }
    /// What a run reports as failed, at most ten lines.
    pub fn failed_in(&self, repo: &str, run: i64, key: &str) -> Res<Vec<String>> {
        let jobs = self.get(&format!("{repo}/actions/runs/{run}/jobs"), Some(key))?;
        let mut failed = vec![];
        for job in jobs["jobs"].as_array().into_iter().flatten().filter(|job| job["conclusion"] == "failure") {
            let notes = self.get(&format!("{repo}/check-runs/{}/annotations", job["id"]), Some(key))?;
            for note in notes.as_array().into_iter().flatten().filter(|note| note["annotation_level"] == "failure") {
                let line = note.words("message").lines().next().unwrap_or("").trim().to_string();
                // GitHub adds this to every failure.
                if !line.is_empty() && !line.starts_with("Process completed with exit code") && !failed.contains(&line) {
                    failed.push(line);
                }
            }
        }
        failed.truncate(10);
        Ok(failed)
    }
    /// The pull requests that were merged between two commits.
    pub fn merged_between(&self, repo: &str, from: &str, to: &str, key: &str) -> Res<Vec<u64>> {
        if from.is_empty() {
            return Ok(vec![]);
        }
        let compared = self.get(&format!("{repo}/compare/{}...{}", encode(from), encode(to)), Some(key))?;
        Ok(compared["commits"].as_array().into_iter().flatten().filter_map(|one| re!(r"^Merge pull request #(\d+)").captures(&one["commit"].words("message"))?[1].parse().ok()).collect())
    }
    /// Merges a pull request that was approved as this commit of this branch. When others changed the same files meanwhile, only tests can tell whether both work together.
    /// `brought` says how long ago the board put the main branch into it, in ms. GitHub needs a moment to show that, and to begin its tests.
    pub fn merge(&self, put: &Post, post: &Post, link: &str, branch: &str, commit: &str, brought: Option<i64>, on_main: bool, key: &str) -> Res<Tried> {
        let no = |why: &str| Ok(Tried::No(why.into()));
        let Some(Place { repo, number }) = place(link) else { return no("Its link is no pull request.") };
        let pull = self.get(&format!("{repo}/pulls/{number}"), Some(key))?;
        if !truthy(&pull) {
            return no("The board cannot see its pull request.");
        }
        if pull.truthy("merged_at") {
            return Ok(Tried::Merged);
        }
        if pull["state"] != "open" {
            return no("Its pull request was closed without a merge.");
        }
        let (head, main) = (pull["head"].words("sha"), pull["base"].words("ref"));
        if brought.is_some_and(|ago| ago < 60_000) && head != commit {
            return Ok(Tried::Later);
        }
        if !pull["head"]["repo"].words("full_name").eq_ignore_ascii_case(&repo) || pull["head"].words("ref") != branch || commit.len() < 7 || !head.starts_with(commit) {
            return no("Its branch is not the one that was reviewed any more.");
        }
        match pull["mergeable"].as_bool() {
            None => return Ok(Tried::Later),
            Some(false) => return no("It clashes with what others merged meanwhile."),
            Some(true) => {}
        }
        let checks = self.checks(&repo, &head, Some(key))?;
        match checks {
            Checks::Running | Checks::None if on_main => {}
            Checks::Running => return Ok(Tried::Later),
            Checks::None if brought.is_some_and(|ago| ago < 5 * 60_000) => return Ok(Tried::Later),
            Checks::None if brought.is_some() => return no("The board brought the newest main branch into it, and its tests on GitHub did not begin."),
            Checks::Failed => return no("Its tests on GitHub fail."),
            Checks::None | Checks::Passed => {}
        }
        // GitHub names at most 300 files.
        let files = |from: &str, to: &str| -> Res<Option<Vec<String>>> {
            let compared = self.get(&format!("{repo}/compare/{}...{}", encode(from), encode(to)), Some(key))?;
            Ok(compared["files"].as_array().filter(|files| files.len() < 300).map(|files| files.iter().map(|file| file.words("filename")).collect()))
        };
        let (Some(mine), Some(theirs)) = (files(&main, &head)?, files(&head, &main)?) else { return no("It changes more files than the board can compare.") };
        let mut both = both_changed(&mine, &theirs);
        if on_main {
            // Tests on the main branch show whether the rest works together. When two change the same code, they often do not, and then everybody has the fault.
            both.retain(|file| is_code(file));
            if !both.is_empty() {
                let shown = both.iter().take(8).cloned().collect::<Vec<_>>().join(", ");
                return no(&format!("Others changed the same code since this branch took in the main branch: {shown}. Run: git fetch origin && git merge origin/{main}. Then run only the tests of these files, push, and merge. Nobody has to review it again."));
            }
        }
        let headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into()), ("content-type", "application/json".into()), ("authorization", format!("Bearer {key}"))];
        let send = |way: &Post, path: &str, body: Value| -> Res<Answer> {
            let answer = way(&format!("https://api.github.com/repos/{repo}/{path}"), &headers, body.to_string().as_bytes(), Duration::from_secs(30)).map_err(Error::Other)?;
            if answer.status == 429 || answer.status >= 500 {
                return Err(Error::Other(format!("GitHub answered {}.", answer.status)));
            }
            Ok(answer)
        };
        if !both.is_empty() {
            let shown = both.iter().take(8).cloned().collect::<Vec<_>>().join(", ");
            if checks == Checks::None {
                return no(&format!("Others changed the same files meanwhile, and no tests on GitHub show whether both work together: {shown}."));
            }
            let answer = send(post, "merges", json!({ "base": branch, "head": main }))?;
            let sha = serde_json::from_slice::<Value>(&answer.body).unwrap_or_default().words("sha");
            return if answer.status == 201 && !sha.is_empty() { Ok(Tried::Brought(sha)) } else { no(&format!("The board could not bring the newest main branch into it. Others changed the same files: {shown}.")) };
        }
        let answer = send(put, &format!("pulls/{number}/merge"), json!({ "merge_method": "merge", "sha": head }))?;
        if answer.ok() {
            return Ok(Tried::Merged);
        }
        let said = serde_json::from_slice::<Value>(&answer.body).unwrap_or_default().words("message");
        no(&format!("GitHub did not merge it: {}", if said.is_empty() { format!("it answered {}.", answer.status) } else { said.chars().take(300).collect() }))
    }
}
