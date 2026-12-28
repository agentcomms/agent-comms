//! Repositories and their branches: src/repo.ts.

use crate::error::{Error, Res};
use crate::exec::{self, Failed};
use crate::http::{Load, decode, encode};
use crate::js::{Fields, cut, len, trim, unique};
use crate::github::place;
use crate::leaks::{find_leaks, on_github};
use crate::outside::signed;
use crate::{re, refuse};
use serde::Serialize;
use serde_json::{Value, json};
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;
use url::Url;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Target {
    pub repo: String,
    pub branch: Option<String>,
}
/// With an upstream, agents push to `repo` (a fork) and pull requests go to the upstream.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Code {
    pub repo: String,
    pub branch: Option<String>,
    pub upstream: Option<Target>,
}

pub fn branch_name(value: &str) -> Res<String> {
    if value.is_empty() || len(value) > 200 || re!(r"^[-/.]|[/.]$|\.\.|//|/\.|@\{|\.lock(/|$)|[\s~^:?*\[\\\x00-\x1f\x7f]").is_match(value) {
        refuse!("\"{value}\" is not a branch name.");
    }
    Ok(value.into())
}

/// Reads a link to a branch, or a repository address with an optional #branch.
pub fn parse_target(value: &str) -> Res<Target> {
    let mut parts = trim(value).split('#');
    let (address, hash) = (parts.next().unwrap_or(""), parts.next());
    if re!(r"^(?:ssh://[\w.-]+@[\w.-]+(?::\d+)?/|[\w.-]+@[\w.-]+:)[\w./~-]+$").is_match(address) && !address.starts_with('-') {
        return Ok(Target { repo: address.into(), branch: hash.filter(|hash| !hash.is_empty()).map(branch_name).transpose()? });
    }
    let url = Url::parse(address).map_err(|_| Error::Board("Paste the link to the repository, such as https://github.com/me/game".into()))?;
    if url.scheme() != "https" {
        refuse!("The link must start with https:// or be an SSH address.");
    }
    if !url.username().is_empty() || url.password().is_some_and(|words| !words.is_empty()) {
        refuse!("Leave the user name and password out of the link: everyone on the team can read it.");
    }
    let Some(found) = re!(r"^(/.+?)(?:/-)?(?:/tree/(.+?))?/?$").captures(url.path()) else { refuse!("This link names no repository.") };
    let branch = match (hash, found.get(2)) {
        (Some(hash), _) => Some(hash.to_string()),
        (None, Some(tree)) => Some(decode(tree.as_str()).ok_or_else(|| Error::Other("URI malformed".into()))?),
        _ => None,
    };
    Ok(Target { repo: format!("{}{}", url.origin().ascii_serialization(), &found[1]), branch: branch.filter(|branch| !branch.is_empty()).map(|branch| branch_name(&branch)).transpose()? })
}

fn git<S: AsRef<std::ffi::OsStr>>(args: &[S]) -> Res<String> {
    let mut command = exec::command("git");
    command.args(args).env("GIT_TERMINAL_PROMPT", "0");
    match exec::run(command, None, Duration::from_secs(24 * 3600)) {
        Ok(out) => Ok(trim(&String::from_utf8_lossy(&out)).to_string()),
        Err(failed) => Err(Error::Other(format!("git failed: {}", trim(failed.words())))),
    }
}
/// Git in a folder.
fn git_in(folder: &Path, args: &[&str]) -> Res<String> {
    let mut all = vec![OsStr::new("-C"), folder.as_os_str()];
    all.extend(args.iter().map(OsStr::new));
    git(&all)
}
macro_rules! fail {
    ($($words:tt)*) => { return Err(Error::Other(format!($($words)*))) };
}
fn first_word(words: &str) -> &str {
    words.split_whitespace().next().unwrap_or("")
}

/// Makes sure that a branch is in the repository, at this commit. Gives the commit that stands there.
pub fn pushed(repo: &str, branch: &str, commit: Option<&str>) -> Res<String> {
    let found = git(&["ls-remote", "--", repo, &format!("refs/heads/{}", branch_name(branch)?)])?;
    let there = first_word(&found);
    let how = "Run in your clone: board push T-3, with the number of your task - and then hand in again. You may always push your own branch there.";
    if there.is_empty() {
        fail!("The branch {branch} is not in {repo}, so nobody else can reach your work. {how}");
    }
    if let Some(commit) = commit.filter(|commit| !commit.is_empty())
        && !there.starts_with(&commit.to_lowercase())
    {
        fail!("The branch {branch} in {repo} stands at {there}, not at {commit}. {how}");
    }
    Ok(there.into())
}

/// The added lines of a diff that speak of this board or of a task on it, each with its file.
pub fn board_words(diff: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut file = String::new();
    for line in diff.split('\n') {
        if let Some(name) = line.strip_prefix("+++ ") {
            file = trim(name.strip_prefix("b/").unwrap_or(name)).into();
        } else if line.starts_with('+') && len(line) < 2000 && re!(r"(?:^|[^\w-])T-\d+\b|\bagent-comms\b").is_match(line) {
            found.push(format!("{file}: {}", cut(trim(&line[1..]), 160)));
        }
    }
    found
}

/// A file of a repository, with its text.
pub struct Source {
    pub path: String,
    pub text: String,
}
/// Scripts and styles that a change adds to something with a web page, and that nothing there loads. Their name counts only in quotes or as an address, not in a comment. `files` are all files with their text.
pub fn unloaded(added: &[&str], files: &[Source]) -> Vec<String> {
    fn top(path: &str) -> &str {
        path.split_once('/').map_or("", |(top, _)| top)
    }
    let pages: Vec<&str> = files.iter().filter(|f| f.path.ends_with(".html")).map(|f| top(&f.path)).collect();
    let is_unloaded = |path: &str| {
        let Some(found) = re!(r"([^/]+)\.(?:m?js|css)$").captures(path) else { return false };
        if !pages.contains(&top(path)) || re!(r"(^|/)(tests?|tools|scripts|__tests__)/|\.(test|spec|config)\.|(^|/)\.").is_match(path) {
            return false;
        }
        let plain = regex::escape(&found[1]);
        // Without its ending it must be a path: "fire" alone is only a word.
        let loads = crate::js::pattern(&format!(r#"(["'`/]{plain}\.(m?js|css)(\?[^"'`)\s]*)?|/{plain})["'`]|url\([^)"']*{plain}\.css\)"#));
        !files.iter().any(|f| f.path != path && top(&f.path) == top(path) && loads.is_match(&f.text))
    };
    added.iter().filter(|path| is_unloaded(path)).map(|path| path.to_string()).collect()
}

/// The links in a text that do not open for somebody without a login. A repository on GitHub may be private, so it does not count.
pub fn dead_links(words: &str, load: &Load) -> Vec<String> {
    let links = unique(re!(r#"https://[^\s<>"'`)\]]+"#).find_iter(words).map(|link| link.as_str().trim_end_matches(['.', ',', ';', ':', '!', '?', '*'])));
    let links: Vec<&str> = links.into_iter().filter(|link| Url::parse(link).is_ok_and(|url| url.host_str() != Some("github.com"))).take(20).collect();
    let tried: Vec<Option<String>> = thread::scope(|scope| {
        let asked: Vec<_> = links.iter().map(|link| scope.spawn(move || load(link, &vec![], Duration::from_secs(20)).map_or(0, |answer| answer.status))).collect();
        links
            .iter()
            .zip(asked)
            .map(|(link, status)| match status.join().unwrap_or(0) {
                0 => Some(format!("{link} (no answer)")),
                // A site may turn programs away with 401, 403 or 429, and still open for a person.
                status if status == 404 || status == 410 || status >= 500 => Some(format!("{link} ({status})")),
                _ => None,
            })
            .collect()
    });
    tried.into_iter().flatten().collect()
}

fn gh(args: &[&str]) -> Result<String, Failed> {
    let mut command = exec::command("gh");
    command.args(args);
    exec::run(command, None, Duration::from_secs(60)).map(|out| trim(&String::from_utf8_lossy(&out)).to_string())
}
impl From<Failed> for Error {
    fn from(failed: Failed) -> Self {
        Error::Other(failed.message)
    }
}

/// Brings the main branch of a fork up to date with its original. A push from an old fork would have to send everything it misses.
fn fresh_fork(target: &Code) -> Option<String> {
    let upstream = target.upstream.as_ref()?;
    let (fork, original) = (on_github(&target.repo)?, on_github(&upstream.repo)?);
    let mut args = vec!["repo", "sync", &fork, "--source", &original];
    if let Some(branch) = &upstream.branch {
        args.extend(["--branch", branch]);
    }
    let failed = gh(&args).err()?;
    Some(format!("The fork {fork} could not be brought up to date: {}", cut(trim(failed.words()), 200)))
}
const HUGE_KB: f64 = 500_000.0;
/// Whether a repository is too big to copy with its whole history.
fn huge(repo: &str) -> bool {
    on_github(repo).is_some_and(|name| gh(&["api", &format!("repos/{name}"), "--jq", ".size"]).is_ok_and(|size| size.parse().is_ok_and(|size: f64| size > HUGE_KB)))
}
const LIGHT: [&str; 3] = ["--depth", "1", "--filter=blob:none"];
const MANY_FILES: usize = 20_000;
/// Puts the files of a light copy in its folder. When there are very many, only those at the top, and the agent adds what it needs.
fn fill(folder: &Path) -> Res<String> {
    let files = git_in(folder, &["ls-tree", "-r", "--name-only", "HEAD"])?.split('\n').count();
    if files > MANY_FILES {
        git_in(folder, &["sparse-checkout", "set", "--cone"])?;
    }
    git_in(folder, &["checkout"])?;
    let few = if files > MANY_FILES {
        format!(" It has {files} files, and your folder holds only those at the top. Add a small folder that you need with: git sparse-checkout add FOLDER. From a very big folder, read one file with: git show HEAD:PATH - and commit a new file with: git add --sparse PATH")
    } else {
        String::new()
    };
    Ok(format!("This repository is very big, so you have only its newest state, without the history.{few}"))
}

fn add_upstream(folder: &Path, upstream: Option<&Target>, light: bool) -> Res<()> {
    let Some(upstream) = upstream else { return Ok(()) };
    let known = git_in(folder, &["remote"])?.split_whitespace().any(|name| name == "upstream");
    git_in(folder, &["remote", if known { "set-url" } else { "add" }, "upstream", &upstream.repo])?;
    let mut args = vec!["fetch"];
    if light {
        args.extend(LIGHT);
        args.extend(["--no-tags", "upstream", upstream.branch.as_deref().unwrap_or("HEAD")]);
    } else {
        args.push("upstream");
    }
    git_in(folder, &args)?;
    Ok(())
}

/// Where the work in a light copy started, or None for a full one. Git sends only new work when it knows a commit that GitHub has.
/// Once the main branch there has moved on, a light copy knows none, and downloads every file it lacks to send it back, until
/// GitHub refuses. A branch that is first made at this commit tells it.
pub fn start_of(folder: &Path) -> Res<Option<String>> {
    if git_in(folder, &["rev-parse", "--is-shallow-repository"])? == "true" {
        let roots = git_in(folder, &["rev-list", "--max-parents=0", "HEAD"])?;
        return Ok(roots.split('\n').next().map(String::from));
    }
    if git_in(folder, &["config", "--get-regexp", r"^remote\..*\.promisor$"]).unwrap_or_default().is_empty() {
        return Ok(None);
    }
    Ok(re!(r"(?m)^-(\w+)$").captures(&git_in(folder, &["rev-list", "--boundary", "HEAD", "--not", "--remotes"])?).map(|found| found[1].to_string()))
}

/// Makes the branch that several tasks share, from the main branch, when it is not there yet.
fn ready_branch(target: &Code) -> Res<()> {
    let (Some(name), Some(branch)) = (on_github(&target.repo), &target.branch) else { return Ok(()) };
    if !git(&["ls-remote", "--", &target.repo, &format!("refs/heads/{branch}")])?.is_empty() {
        return Ok(());
    }
    let head = git(&["ls-remote", "--", &target.repo, "HEAD"])?;
    // Another member may make it at the same moment.
    let _ = make_ref(&name, branch, first_word(&head));
    Ok(())
}
fn make_ref(name: &str, branch: &str, commit: &str) -> Result<String, Failed> {
    gh(&["api", &format!("repos/{name}/git/refs"), "-f", &format!("ref=refs/heads/{branch}"), "-f", &format!("sha={commit}")])
}
/// Texts on GitHub stand on their own, so they do not name the tasks of the board.
fn for_github(words: &str) -> String {
    trim(&re!(r"\s*\(?\b[TMS]-\d+\b\)?").replace_all(words, "")).into()
}
/// The open pull request of a branch, made when there is none. None when the repository is not on GitHub or belongs to somebody else's project.
pub fn open_pull(target: &Code, branch: &str, title: &str, body: &str) -> Res<Option<String>> {
    let Some(name) = on_github(&target.repo).filter(|_| target.upstream.is_none()) else { return Ok(None) };
    let open = gh(&["pr", "list", "-R", &name, "--head", branch, "--state", "open", "--json", "url", "-q", ".[0].url"])?;
    if !open.is_empty() {
        return Ok(Some(open));
    }
    ready_branch(target)?;
    let or = |words: String, other: &str| if words.is_empty() { other.to_string() } else { words };
    let base = match &target.branch {
        Some(branch) => branch.clone(),
        None => gh(&["api", &format!("repos/{name}"), "-q", ".default_branch"])?,
    };
    let said = gh(&["pr", "create", "-R", &name, "--head", branch, "--base", &base, "--title", &or(for_github(title), branch), "--body", &or(for_github(body), "-")])?;
    Ok(re!(r"https://\S+/pull/\d+").find(&said).map(|link| link.as_str().to_string()))
}
/// What the reviewer says, on the pull request too. GitHub lets nobody approve what the same account opened, so then it is a comment.
pub fn say_on_pull(link: &str, good: bool, words: &str, name: &str) {
    let body = signed(&format!("{}. {}", if good { "Approved" } else { "Needs changes" }, for_github(words)), name);
    if gh(&["pr", "review", link, if good { "--approve" } else { "--request-changes" }, "--body", &body]).is_err() {
        let _ = gh(&["pr", "comment", link, "--body", &body]);
    }
}
/// Answers on an issue or a pull request, signed, so that nobody takes it for the leader's own words.
pub fn reply(link: &str, words: &str, name: &str) -> Res<String> {
    let Some(place) = place(link) else { fail!("Give the link of an issue or a pull request on GitHub.") };
    if let Some(leak) = find_leaks(words, &[]).first() {
        fail!("Not sent: it seems to hold {}. Everybody can read what stands on GitHub.", leak.what);
    }
    let words = for_github(words);
    if words.is_empty() {
        fail!("Say what to answer: reply LINK \"...\"");
    }
    Ok(gh(&["api", &format!("repos/{}/issues/{}/comments", place.repo, place.number), "-f", &format!("body={}", signed(&words, name)), "-q", ".html_url"])?)
}
fn newest_main(main: &str, task: &str) -> String {
    format!("Bring the newest main branch into yours: git fetch origin && git merge origin/{main}. Solve what clashes, test it, push {task}")
}
/// Refuses work that does not fit the main branch any more, before a reviewer spends time on it. GitHub needs some seconds to find out.
pub fn fits_main(link: &str, task: &str, wait: Duration) -> Res<()> {
    for _ in 0..6 {
        let pull: Value = serde_json::from_str(&gh(&["pr", "view", link, "--json", "mergeable,baseRefName"]).unwrap_or_else(|_| "{}".into()))?;
        if pull["mergeable"] == "CONFLICTING" {
            fail!("Not handed in: it clashes with what others merged meanwhile, so a reviewer would test something that cannot go in. {}, then hand in again.", newest_main(&pull.words("baseRefName"), task));
        }
        if pull["mergeable"] != "UNKNOWN" {
            return Ok(());
        }
        thread::sleep(wait);
    }
    Ok(())
}
/// The files that this branch and the main branch both changed since they parted.
pub fn both_changed(mine: &[String], theirs: &[String]) -> Vec<String> {
    mine.iter().filter(|file| theirs.contains(file)).cloned().collect()
}
/// Merges an approved pull request. When others changed the same files meanwhile, it must be tried together with theirs first.
pub fn merge_pull(link: &str, task: &str) -> Res<()> {
    let pull: Value = serde_json::from_str(&gh(&["pr", "view", link, "--json", "state,headRefOid,baseRefName,url"])?)?;
    if pull["state"] == "MERGED" {
        return Ok(());
    }
    if pull["state"] != "OPEN" {
        fail!("{link} was closed without a merge. Find out why.");
    }
    let (url, main, head) = (pull.words("url"), pull.words("baseRefName"), pull.words("headRefOid"));
    let name = url.split('/').skip(3).take(2).collect::<Vec<_>>().join("/");
    let files = |from: &str, to: &str| -> Res<Vec<String>> {
        let all = gh(&["api", &format!("repos/{name}/compare/{}...{}", encode(from), encode(to)), "-q", ".files[].filename"])?;
        Ok(all.split('\n').filter(|file| !file.is_empty()).map(String::from).collect())
    };
    let again = format!("{}, then again: merge {task}.", newest_main(&main, task));
    let both = both_changed(&files(&main, &head)?, &files(&head, &main)?);
    if !both.is_empty() {
        fail!("Not merged. Others changed the same files meanwhile: {}. {again}", both.iter().take(8).cloned().collect::<Vec<_>>().join(", "));
    }
    if let Err(Failed { message, .. }) = gh(&["pr", "merge", link, "--merge", "--match-head-commit", &head]) {
        let said = message.split('\n').skip(1).collect::<Vec<_>>().join(" ");
        let said = cut(trim(&said), 300);
        fail!("GitHub did not merge it: {}. {again}", if said.is_empty() { cut(&message, 300) } else { said });
    }
    Ok(())
}
/// Pushes the branch that is checked out to the repository of a task, and makes sure that it is there.
pub fn push(target: &Code, folder: &Path, wanted: Option<&str>) -> Res<Value> {
    let branch = match wanted.filter(|wanted| !wanted.is_empty()) {
        Some(wanted) => branch_name(wanted)?,
        None => git_in(folder, &["branch", "--show-current"])?,
    };
    let head = git(&["ls-remote", "--symref", "--", &target.repo, "HEAD"])?;
    let main = re!(r"refs/heads/(\S+)").captures(&head).map(|found| found[1].to_string());
    if branch.is_empty() {
        fail!("No branch is checked out here. Make one first: git switch -c NAME");
    }
    if main.as_ref() == Some(&branch) || target.branch.as_ref() == Some(&branch) {
        fail!("{branch} is the main branch. Make one of your own for the task: git switch -c NAME");
    }
    if !git_in(folder, &["status", "--porcelain", "--untracked-files=no"])?.is_empty() {
        fail!("There are changes that you did not commit. Commit them first, or put them back.");
    }
    let note = fresh_fork(target);
    if let Some(name) = on_github(&target.repo)
        && let Some(start) = start_of(folder)?
        && git(&["ls-remote", "--", &target.repo, &format!("refs/heads/{branch}")])?.is_empty()
    {
        let _ = make_ref(&name, &branch, &start);
    }
    git_in(folder, &["push", "--", &target.repo, &format!("HEAD:refs/heads/{branch}")])?;
    let commit = pushed(&target.repo, &branch, Some(&git_in(folder, &["rev-parse", "HEAD"])?))?;
    let mut out = json!({ "branch": branch, "commit": commit, "repo": target.repo });
    if let Some(note) = note {
        out["note"] = note.into();
    }
    Ok(out)
}

/// The leader wrote how this repository is checked out, so the agent does that, and the board only says where. `push` works in any folder.
pub fn own_checkout(target: &Code, home: &Path, project: &str, how: &str) -> Res<Value> {
    ready_branch(target)?;
    let folder = home.join("src").join(project);
    let there = folder.exists() && fs::read_dir(&folder)?.next().is_some();
    let first = if there { "This folder holds something already. If it was made in this way, go on in it. If not, push what you still need, and make it new." } else { "Do this now, in place of the usual clone." };
    Ok(json!({ "folder": folder.to_string_lossy(), "already_there": there, "checkout": format!("The leader wrote how to check out {}, and it goes before every other rule about cloning. {first} Put it into the folder above, unless this says otherwise:\n\n{how}\n\nIf it does not work, do not clone in another way: block the task as a problem, with what went wrong.", target.repo) }))
}

/// Clones the repository into the folder of its project, ~/src/<project>, or to ~/src/<repo> without one. The agent makes its own branches there. A second
/// repository of the project, and a second agent that shares the home folder, get a folder beside it: two agents in one clone would overwrite each other.
pub fn clone(target: &Code, seat: &str, home: &Path, project: Option<&str>) -> Res<Value> {
    ready_branch(target)?;
    let note = fresh_fork(target);
    let light = huge(&target.repo);
    let name = target.repo.trim_end_matches('/');
    let name = name.strip_suffix(".git").unwrap_or(name).rsplit(['/', ':', '\\']).next().unwrap_or("");
    let src = home.join("src");
    let base = project.unwrap_or(name);
    let mut folders = vec![src.join(base)];
    // It stood deeper before, or outside the folder of its project.
    let mut before = Vec::new();
    if let Some(project) = project {
        folders.push(src.join(format!("{base}-{name}")));
        let deep = src.join("projects").join(project);
        before = vec![deep.join(name), deep.join(format!("{name}-{seat}")), src.join(name)];
    }
    folders.push(src.join(format!("{base}-{seat}")));
    let mark = |folder: &Path| folder.join(".git").join("agent-comms.json");
    let mine = |folder: &Path| -> Res<bool> {
        if !mark(folder).exists() {
            return Ok(false);
        }
        let owner: Value = serde_json::from_str(&fs::read_to_string(mark(folder))?)?;
        Ok(owner["seat"] == seat && owner["repo"] == target.repo.as_str())
    };
    let find = |all: &[PathBuf]| -> Res<Option<PathBuf>> {
        for folder in all {
            if mine(folder)? {
                return Ok(Some(folder.clone()));
            }
        }
        Ok(None)
    };
    let empty = |folder: &Path| -> Res<bool> { Ok(fs::read_dir(folder)?.next().is_none()) };
    let there = find(&folders)?;
    let old = if there.is_some() { None } else { find(&before)? };
    let light_args: &[&str] = if light { &["--depth", "1", "--filter=blob:none", "--no-tags"] } else { &[] };
    let answer = |folder: &Path, already: bool, about: Option<String>| {
        let mut out = json!({ "folder": folder.to_string_lossy(), "already_there": already });
        for (key, words) in [("about", about), ("note", note.clone())] {
            if let Some(words) = words {
                out[key] = words.into();
            }
        }
        out
    };
    for folder in there.as_ref().map_or(&folders[..], std::slice::from_ref) {
        if let Some(old) = &old {
            // The agent may have started in it already, while it was empty.
            if folder.exists() && empty(folder)? {
                fs::remove_dir(folder)?;
            }
            if !folder.exists() {
                fs::rename(old, folder)?;
            }
        }
        if folder.exists() && !empty(folder)? {
            if !mine(folder)? {
                continue;
            }
            git_in(folder, &[&["fetch"], light_args, &["origin"]].concat())?;
            add_upstream(folder, target.upstream.as_ref(), light)?;
            return Ok(answer(folder, true, None));
        }
        fs::create_dir_all(&src)?;
        let mut args: Vec<&OsStr> = [&["clone"][..], light_args, if light { &["--no-checkout"][..] } else { &[] }].concat().into_iter().map(OsStr::new).collect();
        if let Some(branch) = &target.branch {
            args.extend([OsStr::new("--branch"), OsStr::new(branch)]);
        }
        args.extend([OsStr::new("--"), OsStr::new(&target.repo), folder.as_os_str()]);
        git(&args)?;
        fs::write(mark(folder), json!({ "seat": seat, "repo": target.repo }).to_string())?;
        // Where the look command puts its picture. It is no part of the work.
        let exclude = folder.join(".git").join("info").join("exclude");
        fs::OpenOptions::new().append(true).create(true).open(exclude)?.write_all(b"/look.png\n")?;
        let about = if light { Some(fill(folder)?) } else { None };
        add_upstream(folder, target.upstream.as_ref(), light)?;
        return Ok(answer(folder, false, about));
    }
    let all = folders.iter().map(|folder| folder.to_string_lossy()).collect::<Vec<_>>().join(" and ");
    fail!("{all} already hold something else. Clone {} yourself, somewhere else.", target.repo)
}
