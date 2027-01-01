//! The way of the agents to GitHub. The board adds the key, so no VM holds one, and it decides what may be written there.
//! In a VM, git and `gh` lead here: see `vm_keys.rs` and `gh.rs`.

use crate::board::{Actor, Asking};
use crate::error::{Error, Res};
use crate::github::place;
use crate::http::{Flow, Headers, decode, pass};
use crate::js::{Fields, cut};
use crate::outside::clean;
use crate::picture::hex;
use crate::re;
use crate::waker::Shared;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{Cursor, Read};
use std::sync::LazyLock;

const MOST: u64 = 200 << 20;
const NONE: &str = "0000000000000000000000000000000000000000";
const OTHERS: &str = "What others write on GitHub comes to you over the board, after the leader read it. With gh pr view, name what you need: --json state,title,files,mergeable,statusCheckRollup.";

/// Where GitHub is.
pub struct Places {
    pub git: String,
    pub api: String,
    pub uploads: String,
}
pub static GITHUB: LazyLock<Places> = LazyLock::new(|| Places { git: "https://github.com".into(), api: "https://api.github.com".into(), uploads: "https://uploads.github.com".into() });

pub struct Call<'a> {
    pub github: &'a Places,
    pub board: &'a Shared,
    pub actor: Actor,
    /// Chosen when it is known which repository this is about.
    pub key: String,
    pub key_for: &'a dyn Fn(&str) -> Res<String>,
    pub method: String,
    /// Behind the name of the door, with the question.
    pub path: String,
    pub headers: Headers,
}
pub enum Reply {
    Flow(Flow),
    /// For git, which shows only words in its own form.
    Git(Vec<u8>),
    No(String),
}
type Verdict = Option<String>;

fn text_no(words: impl Into<String>) -> Res<Reply> {
    Ok(Reply::No(words.into()))
}
impl Call<'_> {
    fn ask(&self, kind: &str, repo: &str, title: &str, text: &str) -> Res<Verdict> {
        Ok(match self.board.lock().ask_write(&self.actor.name, kind, repo, title, text)? {
            Asking::Yes => None,
            Asking::Waits => Some(format!("Not done. The leader has to allow this first, and was asked: {title}. Go on with other work. The board tells you, and then do it again.")),
            Asking::No => Some(format!("Not done. The leader said no to this: {title}.")),
            Asking::TooMany => Some("Not done. Too much of yours waits for the leader already.".into()),
        })
    }
    /// The leader chose this repository for the team, or says so now.
    fn may_write(&self, repo: &str) -> Res<Verdict> {
        if self.board.lock().is_chosen(repo)? {
            return Ok(None);
        }
        self.ask("repo", repo, &format!("Work in {repo}"), "")
    }
    fn look(&self, path: &str) -> Res<Value> {
        let headers = [vec![("accept", "application/vnd.github+json".to_string())], self.own()].concat();
        let flow = pass("GET", &format!("{}/{path}", self.github.api), &headers, None).map_err(Error::Other)?;
        if flow.status != 200 {
            return Err(Error::Other(format!("GitHub answered {}.", flow.status)));
        }
        let mut all = vec![];
        flow.body.take(MOST).read_to_end(&mut all)?;
        Ok(serde_json::from_slice(&all)?)
    }
    fn own(&self) -> Headers {
        vec![("user-agent", "agent-comms".into()), ("accept-encoding", "identity".into()), ("authorization", format!("Bearer {}", self.key))]
    }
    fn passed(&self, names: &[&str]) -> Headers {
        self.headers.iter().filter(|(name, _)| names.contains(name)).cloned().collect()
    }

    /// Whether GitHub refused the key itself. The leader hears that, and the answer goes on as it came.
    fn heed(&self, mut flow: Flow, repo: &str, what: &str, writes: bool) -> Res<Reply> {
        let limited = flow.headers.iter().any(|(name, value)| name.eq_ignore_ascii_case("retry-after") || name.eq_ignore_ascii_case("x-ratelimit-remaining") && value == "0");
        // GitHub says "not found" for what a key may not write to. A push is answered with 200, and why it was refused stands inside.
        let refused = flow.status == 401 || writes && !limited && (flow.status == 403 || flow.status == 404 && self.board.lock().is_chosen(repo)?);
        if !refused && !(writes && flow.status == 200 && what == "push") {
            return Ok(Reply::Flow(flow));
        }
        let mut start = vec![];
        flow.body.by_ref().take(64 << 10).read_to_end(&mut start)?;
        let words = String::from_utf8_lossy(&start).into_owned();
        let said = if refused {
            serde_json::from_str::<Value>(&words).ok().map(|said| said.words("message")).filter(|said| !said.is_empty()).unwrap_or(words)
        } else {
            re!(r"refusing to allow [^\n\x00-\x1f)]*").find(&words).map_or(String::new(), |found| found.as_str().into())
        };
        flow.body = Box::new(Cursor::new(start).chain(flow.body));
        if (refused || !said.is_empty()) && !said.to_lowercase().contains("rate limit") {
            let said = clean(&said).split_whitespace().collect::<Vec<_>>().join(" ");
            let what = if flow.status == 401 { "in" } else { what };
            self.board.lock().key_refused(&self.actor.name, if flow.status == 401 { "" } else { repo }, what, if said.is_empty() { "nothing more" } else { cut(&said, 300) })?;
        }
        Ok(Reply::Flow(flow))
    }

    // ---- git ----

    pub fn git(&mut self, body: &mut dyn Read) -> Res<Reply> {
        let whole = self.path.clone();
        let (path, question) = whole.split_once('?').unwrap_or((&whole, ""));
        let Some(found) = re!(r"^([\w.-]+/[\w.-]+?)(?:\.git)?/(info/refs|git-upload-pack|git-receive-pack|info/lfs/objects/batch)$").captures(path) else { return text_no("This is no part of a repository on GitHub.") };
        let (repo, what) = (found[1].to_string(), found[2].to_string());
        if repo.split('/').any(|part| part.trim_matches('.').is_empty()) {
            return text_no("This is no repository on GitHub.");
        }
        let good = match what.as_str() {
            "info/refs" => self.method == "GET" && ["service=git-upload-pack", "service=git-receive-pack"].contains(&question),
            _ => self.method == "POST" && question.is_empty(),
        };
        if !good {
            return text_no("The board does not know this question of git.");
        }
        self.key = (self.key_for)(&repo)?;
        // Git's own way to log in with a token. Only the API takes the other one.
        let login = base64::Engine::encode(&base64::prelude::BASE64_STANDARD, format!("x-access-token:{}", self.key));
        let mut headers = self.passed(&["accept", "content-type", "content-encoding", "git-protocol"]);
        headers.extend([("user-agent", "git/2.43.0 (agent-comms)".to_string()), ("accept-encoding", "identity".into()), ("authorization", format!("Basic {login}"))]);
        let url = format!("{}/{repo}.git/{what}{}{question}", self.github.git, if question.is_empty() { "" } else { "?" });
        let send = |body: Option<&mut dyn Read>| -> Res<Reply> { Ok(Reply::Flow(pass(&self.method, &url, &headers, body).map_err(Error::Other)?)) };
        let heed = |reply: Res<Reply>, writes: bool| match reply? {
            Reply::Flow(flow) => self.heed(flow, &repo, "push", writes),
            other => Ok(other),
        };
        match what.as_str() {
            "info/refs" => heed(send(None), question.ends_with("receive-pack")),
            "git-upload-pack" => send(Some(body)),
            "info/lfs/objects/batch" => {
                let mut all = vec![];
                body.take(MOST).read_to_end(&mut all)?;
                let asked: Value = serde_json::from_slice(&all)?;
                if asked["operation"] != "download"
                    && let Some(no) = self.may_write(&repo)?
                {
                    return text_no(no);
                }
                send(Some(&mut Cursor::new(asked.to_string().into_bytes())))
            }
            _ => {
                if self.headers.iter().any(|(name, _)| *name == "content-encoding") {
                    return text_no("The board cannot read this push.");
                }
                let push = read_push(body)?;
                if push.moves.is_empty() {
                    return send(Some(&mut Cursor::new(push.raw).chain(body)));
                }
                if let Some(no) = self.may_push(&repo, &push.moves)? {
                    // Git reads no answer before it has sent everything.
                    std::io::copy(body, &mut std::io::sink())?;
                    return Ok(Reply::Git(push.refused(&no)));
                }
                heed(send(Some(&mut Cursor::new(push.raw).chain(body))), true)
            }
        }
    }
    fn may_push(&self, repo: &str, moves: &[Move]) -> Res<Verdict> {
        if let Some(no) = self.may_write(repo)? {
            return Ok(Some(no));
        }
        let mut main = None;
        for one in moves {
            let branch = one.name.strip_prefix("refs/heads/");
            if let Some(branch) = branch
                && let Some(no) = self.board.lock().no_push(&self.actor.name, repo, branch)?
            {
                return Ok(Some(no));
            }
            if let Some(branch) = branch.filter(|_| one.new != NONE)
                && let Some(no) = self.board.lock().dropped_branch(repo, branch)?
            {
                return Ok(Some(no));
            }
            let from_nothing = one.old == NONE;
            let asked = match branch {
                None => Some(format!("Push {} to {repo}", one.name)),
                Some(branch) if one.new == NONE => Some(format!("Delete the branch {branch} of {repo}")),
                // What stands there is online.
                Some("gh-pages") => Some(format!("Push to gh-pages of {repo}, which can be a website")),
                // The first commit of an empty repository.
                Some(_) if from_nothing => None,
                Some(branch) => {
                    if main.is_none() {
                        main = Some(self.look(&format!("repos/{repo}"))?.words("default_branch"));
                    }
                    let title = format!("Push to {branch} of {repo} without a pull request");
                    let board = self.board.lock();
                    (main.as_deref() == Some(branch) || (board.is_shared(repo, branch)? && !board.brings(&self.actor.name, repo, branch, &title)?)).then_some(title)
                }
            };
            if let Some(title) = asked
                && let Some(no) = self.ask("write", repo, &title, &format!("from {}\nto {}", one.old, one.new))?
            {
                return Ok(Some(no));
            }
        }
        Ok(None)
    }

    // ---- the API ----

    pub fn api(&mut self, uploads: bool, body: &mut dyn Read) -> Res<Reply> {
        let whole = self.path.clone();
        let (raw, question) = whole.split_once('?').unwrap_or((&whole, ""));
        let path = decode(raw).unwrap_or_else(|| "%".into());
        // Nothing may look like one place here and be another one there.
        if path.contains(['%', '\\', '#', '?']) || path.split('/').any(|part| part.is_empty() && !path.is_empty() || part == "." || part == "..") || path.chars().any(|c| c.is_control()) {
            return text_no("The board does not understand this address.");
        }
        let lower = path.to_lowercase();
        let mut all = vec![];
        body.take(MOST).read_to_end(&mut all)?;
        let (repo, what) = re!(r"^repos/([\w.-]+/[\w.-]+)(?:/(.+))?$").captures(&path).map_or((String::new(), String::new()), |found| (found[1].into(), found.get(2).map_or(String::new(), |what| what.as_str().to_lowercase())));
        self.key = (self.key_for)(&if lower == "graphql" { asked_about(&serde_json::from_slice(&all).unwrap_or_default()) } else { repo.clone() })?;
        let mut kind = self.passed(&["content-type"]);
        let reads = ["GET", "HEAD"].contains(&self.method.as_str());
        let refused = if reads {
            all.clear();
            holds_talk(&lower).then(|| OTHERS.to_string())
        } else {
            // What was looked at is what is sent, also when something is named twice.
            if let Ok(read) = serde_json::from_slice::<Value>(&all) {
                all = read.to_string().into_bytes();
                kind = vec![("content-type", "application/json".into())];
                if lower == "graphql" { judge_graphql(&read) } else { self.may_change(&lower, question, Some(&read), &all)? }
            } else if lower == "graphql" {
                Some("The board cannot read this question.".into())
            } else {
                self.may_change(&lower, question, None, &all)?
            }
        };
        if let Some(no) = refused {
            return text_no(no);
        }
        let headers = [self.passed(&["accept", "x-github-api-version", "if-none-match", "if-modified-since", "range", "graphql-features"]), kind, self.own()].concat();
        let url = format!("{}/{raw}{}{question}", if uploads { &self.github.uploads } else { &self.github.api }, if question.is_empty() { "" } else { "?" });
        let mut all = Cursor::new(all);
        let flow = pass(&self.method, &url, &headers, if reads { None } else { Some(&mut all) }).map_err(Error::Other)?;
        let does = match (self.method.as_str(), what.as_str()) {
            ("POST", "pulls") => "open a pull request".to_string(),
            ("PUT", what) if what.ends_with("/merge") => "merge a pull request".into(),
            ("POST", "merge-upstream") => "bring the fork up to date".into(),
            ("POST", "git/refs") => "make a branch".into(),
            (method, what) => format!("do {method} /{}", re!(r"\d+").replace_all(what, "N")),
        };
        self.heed(flow, &repo, &does, !reads && !repo.is_empty())
    }
    fn may_change(&self, path: &str, question: &str, read: Option<&Value>, body: &[u8]) -> Res<Verdict> {
        let found = re!(r"^repos/([\w.-]+/[\w.-]+)(?:/(.+))?$").captures(path);
        let (repo, what) = found.as_ref().map_or(("", ""), |found| (found.get(1).map_or("", |m| m.as_str()), found.get(2).map_or("", |m| m.as_str())));
        let method = self.method.as_str();
        let input = read.cloned().unwrap_or_default();
        if let Some(number) = re!(r"^pulls/(\d{1,10})/(?:merge|reviews)$").captures(what).map(|found| found[1].to_string()) {
            let merge = method == "PUT" && what.ends_with("/merge");
            let approve = method == "POST" && what.ends_with("/reviews") && input["event"] == "APPROVE" && input.as_object().is_some_and(|all| all.keys().all(|key| ["event", "commit_id"].contains(&key.as_str())));
            if merge || approve {
                if let Some(no) = self.may_write(repo)? {
                    return Ok(Some(no));
                }
                let pull = self.look(&format!("repos/{repo}/pulls/{number}"))?;
                let link = format!("https://github.com/{repo}/pull/{number}");
                let branch = if pull["head"]["repo"].words("full_name").eq_ignore_ascii_case(repo) { pull["head"].words("ref") } else { String::new() };
                return Ok((!self.board.lock().may_merge(&link, repo, &branch)?).then(|| "Not done. It is merged after its task on the board is approved, and with the leader's yes where that is needed. Use: merge T-3, with the number of its task.".into()));
            }
        }
        if holds_talk(path) {
            return Ok(Some("Nothing is written there directly. To answer, use: reply LINK \"...\" - it is sent after the leader's yes. What you think of the work of a colleague belongs on its task.".into()));
        }
        let own = match (method, what) {
            ("POST", "pulls" | "merge-upstream") => true,
            // Only a new branch.
            ("POST", "git/refs") => input.words("ref").strip_prefix("refs/heads/").is_some_and(|branch| !branch.eq_ignore_ascii_case("gh-pages")),
            ("PATCH", _) => match re!(r"^pulls/(\d{1,10})$").captures(what).and_then(|found| place(&format!("https://github.com/{repo}/pull/{}", &found[1]))) {
                Some(pull) => self.board.lock().is_ours(&pull)?,
                None => false,
            },
            _ => false,
        };
        if (method, what) == ("POST", "pulls") && !self.board.lock().may_open_in(&self.actor.name, repo)? {
            return Ok(Some(format!("Not done. {repo} is the repository of somebody else, and you do not open pull requests there. Hand your task in with submit: after its review the board says who opens it.")));
        }
        if (method, what) == ("POST", "pulls") {
            let head = input.words("head");
            let branch = head.split_once(':').map_or(head.as_str(), |(_, branch)| branch);
            if let Some(no) = self.board.lock().dropped_branch(repo, branch)? {
                return Ok(Some(no));
            }
        }
        if own {
            return self.may_write(repo);
        }
        let title = format!("{method} /{path}{}{question}", if question.is_empty() { "" } else { "?" });
        self.ask("write", repo, &title, &shown(read, body))
    }
}

/// The whole of what is sent, or, when that is long or no text, its start and a sum that nothing else has.
fn shown(read: Option<&Value>, body: &[u8]) -> String {
    let words = match read {
        Some(read) => serde_json::to_string_pretty(read).unwrap_or_default(),
        None => std::str::from_utf8(body).unwrap_or("").to_string(),
    };
    if body.is_empty() || (!words.is_empty() && words.chars().count() <= 4000) {
        return words;
    }
    let start: String = words.chars().take(3500).collect();
    format!("{start}{}{} bytes in all, SHA-256 {}", if start.is_empty() { "" } else { "\n...\n" }, body.len(), hex(&Sha256::digest(body)))
}
/// Where people talk on GitHub.
fn holds_talk(path: &str) -> bool {
    re!(r"(?:^|/)(?:comments|reviews|timeline|events|received_events|reactions|discussions|notifications)(?:/|$)").is_match(path)
}

/// The repository that a question to GraphQL is about: `gh` names it beside the question, others in it. Empty when there is none, or several.
pub fn asked_about(body: &Value) -> String {
    let (names, query) = (&body["variables"], body.words("query"));
    let given = |found: Option<regex::Match>| -> Option<String> {
        let word = found?.as_str();
        match word.strip_prefix('$') {
            Some(name) => names[name].as_str().map(String::from),
            None => Some(word.trim_matches('"').to_string()),
        }
    };
    let mut found: Vec<String> = vec![];
    for one in re!(r#"\brepository\s*\(([^)]*)\)"#).captures_iter(&query) {
        let owner = given(re!(r#"\bowner\s*:\s*("[\w.-]+"|\$\w+)"#).captures(&one[1]).and_then(|all| all.get(1)));
        let name = given(re!(r#"\bname\s*:\s*("[\w.-]+"|\$\w+)"#).captures(&one[1]).and_then(|all| all.get(1)));
        let (Some(owner), Some(name)) = (owner, name) else { return String::new() };
        found.push(format!("{owner}/{name}").to_lowercase());
    }
    found.dedup();
    if found.len() == 1 { found.remove(0) } else { String::new() }
}

/// Whether a question to GraphQL only reads, and no talk of others.
pub fn judge_graphql(body: &Value) -> Verdict {
    let Some(query) = body["query"].as_str() else { return Some("The board cannot read this question.".into()) };
    let mut depth = 0;
    // Words in quotes and notes are no part of what it does.
    for found in re!(r#"(?s)""".*?(?:"""|$)|"(?:\\.|[^"\\\n])*"|#[^\n\r]*|[{}]|[A-Za-z_]\w*"#).find_iter(query) {
        match found.as_str() {
            "{" => depth += 1,
            "}" => depth -= 1,
            word if depth <= 0 && ["mutation", "subscription"].contains(&word) => {
                return Some("The board does not let this through, because it cannot see what it changes. Use the board's commands (push, submit, merge, reply), or the REST API: gh api -X POST repos/OWNER/NAME/pulls -f title=... Some of that waits for the leader.".into());
            }
            word if re!(r"(?i)^(?:\w*comments?|\w*reviews|reviewThreads?|timeline\w*|discussions?)$").is_match(word) => return Some(OTHERS.into()),
            _ => {}
        }
    }
    None
}

#[derive(Debug, PartialEq)]
pub struct Move {
    pub old: String,
    pub new: String,
    pub name: String,
}
/// The start of a push: what it moves, before the pack.
pub struct Push {
    pub raw: Vec<u8>,
    pub moves: Vec<Move>,
    side_band: bool,
}
pub fn read_push(from: &mut dyn Read) -> Res<Push> {
    let mut push = Push { raw: vec![], moves: vec![], side_band: false };
    let odd = || Error::Other("This is no push that the board can read.".into());
    loop {
        let mut size = [0; 4];
        from.read_exact(&mut size)?;
        push.raw.extend(size);
        let length = std::str::from_utf8(&size).ok().filter(|size| size.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|size| usize::from_str_radix(size, 16).ok()).ok_or_else(odd)?;
        if length == 0 {
            return Ok(push);
        }
        if length < 5 || push.raw.len() > 1 << 20 {
            return Err(odd());
        }
        let mut line = vec![0; length - 4];
        from.read_exact(&mut line)?;
        push.raw.extend(&line);
        let line = String::from_utf8(line).map_err(|_| odd())?;
        let (words, can) = line.split_once('\0').unwrap_or((&line, ""));
        push.side_band |= can.split_whitespace().any(|one| one == "side-band-64k");
        let words = words.trim_end_matches('\n');
        if words.starts_with("shallow ") {
            continue;
        }
        let found = re!(r"^([0-9a-f]{40}) ([0-9a-f]{40}) (refs/\S+)$").captures(words).ok_or_else(odd)?;
        push.moves.push(Move { old: found[1].into(), new: found[2].into(), name: found[3].into() });
    }
}
fn line(band: Option<u8>, words: &[u8]) -> Vec<u8> {
    [format!("{:04x}", words.len() + 4 + usize::from(band.is_some())).as_bytes(), band.as_slice(), words].concat()
}
impl Push {
    /// What GitHub would say, so that git shows why.
    pub fn refused(&self, why: &str) -> Vec<u8> {
        let mut report = line(None, b"unpack ok\n");
        for one in &self.moves {
            report.extend(line(None, format!("ng {} not allowed by the board\n", one.name).as_bytes()));
        }
        report.extend(b"0000");
        if !self.side_band {
            return report;
        }
        [line(Some(2), format!("{}\n", why.replace('\n', " ")).as_bytes()), line(Some(1), &report), b"0000".to_vec()].concat()
    }
}

/// The answer for `gh` when something is refused.
pub fn no_json(words: &str) -> Value {
    json!({ "message": words })
}
