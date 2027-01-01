//! The real git and gh, as an agent has them in a VM: without a key, over the board, to a GitHub of this test's own.
#![cfg(unix)]
mod common;
use agent_comms::board::LEADER;
use agent_comms::door::Places;
use agent_comms::exec;
use agent_comms::secret::seal;
use agent_comms::server::{ServerOptions, start_server};
use agent_comms::vm_keys::apply_keys;
use common::*;
use parking_lot::Mutex;
use serde_json::json;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;

type Seen = Arc<Mutex<Vec<(String, String)>>>;
fn header(request: &tiny_http::Request, name: &'static str) -> String {
    request.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.to_string()).unwrap_or_default()
}
/// Git's own server program answers for the repositories in this folder.
fn git_answers(request: &mut tiny_http::Request, root: &Path) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    let mut body = vec![];
    request.as_reader().read_to_end(&mut body).unwrap();
    let url = request.url().strip_prefix("/git").unwrap().to_string();
    let (path, question) = url.split_once('?').unwrap_or((&url, ""));
    let mut git = Command::new("git");
    git.args(["-c", "http.receivepack=true", "http-backend"]).env("GIT_PROJECT_ROOT", root).env("GIT_HTTP_EXPORT_ALL", "1").env("PATH_INFO", path).env("QUERY_STRING", question);
    git.env("REQUEST_METHOD", request.method().to_string()).env("CONTENT_TYPE", header(request, "content-type")).env("CONTENT_LENGTH", body.len().to_string()).env("REMOTE_USER", "me");
    git.env("HTTP_CONTENT_ENCODING", header(request, "content-encoding")).env("GIT_PROTOCOL", header(request, "git-protocol"));
    let mut child = git.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    std::thread::spawn(move || stdin.write_all(&body));
    let out = child.wait_with_output().unwrap().stdout;
    let end = out.windows(4).position(|four| four == b"\r\n\r\n").unwrap();
    let mut answer = tiny_http::Response::from_data(out[end + 4..].to_vec());
    for line in String::from_utf8_lossy(&out[..end]).lines() {
        let (name, value) = line.split_once(": ").unwrap();
        if name == "Status" {
            answer = answer.with_status_code(value[..3].parse::<u16>().unwrap());
        } else {
            answer.add_header(tiny_http::Header::from_bytes(name, value).unwrap());
        }
    }
    answer
}
fn github(root: std::path::PathBuf) -> (Places, Seen) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let (url, seen) = (format!("http://{}", server.server_addr()), Seen::default());
    let note = seen.clone();
    std::thread::spawn(move || {
        while let Ok(mut request) = server.recv() {
            let url = request.url().to_string();
            note.lock().push((format!("{} {url}", request.method()), header(&request, "authorization")));
            if url.starts_with("/git") {
                let answer = git_answers(&mut request, &root);
                request.respond(answer).unwrap();
                continue;
            }
            let said = match url.as_str() {
                "/api/repos/me/game" => json!({ "default_branch": "main", "size": 1 }),
                "/api/graphql" => json!({ "data": { "repository": { "pullRequests": { "nodes": [], "totalCount": 0 } } } }),
                "/api/repos/me/game/pulls" => json!({ "html_url": "https://github.com/me/game/pull/5" }),
                _ => json!({ "message": "Not Found" }),
            };
            request.respond(tiny_http::Response::from_string(said.to_string()).with_header(tiny_http::Header::from_bytes("content-type", "application/json").unwrap())).unwrap();
        }
    });
    (Places { git: format!("{url}/git"), api: format!("{url}/api"), uploads: format!("{url}/uploads") }, seen)
}

#[test]
fn git_and_gh_work_in_a_vm_that_holds_no_key() {
    let gh = ["/usr/bin/gh", "/usr/local/bin/gh"].into_iter().map(String::from).chain(std::env::var("TEST_GH")).find(|gh| Path::new(gh).exists());
    let Some(gh) = gh else { return eprintln!("There is no gh here, so this was not tested.") };
    let (home, repos) = (Folder::new("vm-home"), Folder::new("github"));
    let sh = |folder: &Path, command: &str| {
        let bin = home.join("bin");
        let mut run = exec::command("bash");
        run.args(["-c", command]).current_dir(folder).env("HOME", &*home).env("AGENT_COMMS_THREAD", "t").env("AGENT_COMMS_GH", &gh).env("GIT_CONFIG_NOSYSTEM", "1").env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN").env_remove("GH_REPO");
        run.env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()));
        let out = run.output().unwrap();
        (out.status.code().unwrap_or(-1), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
    };
    let good = |folder: &Path, command: &str| {
        let (code, said) = sh(folder, command);
        assert_eq!(code, 0, "{command}: {said}");
        said
    };
    good(&repos, "git init -q --bare -b main me/game.git && git init -q -b main w && cd w && echo hi > a && git add a && git -c user.name=x -c user.email=x@x commit -qm one && git push -q ../me/game.git main");

    // The board, with the key.
    let team = setup();
    let clock = team.clock();
    let shared = Arc::new(team.shared);
    let board = || shared.lock();
    let secret = "ghp_theRealKeyOfTheLeader00000000000000";
    v(board().save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game" })));
    v(board().save_key(&LEADER, &json!({ "name": "GitHub", "kind": "github", "sealed": seal(secret).unwrap() })));
    let key = v(board().keys())["list"][0]["id"].clone();
    v(board().use_key(&LEADER, &json!({ "scope": "everyone", "kind": "github", "key": key })));
    v(board().add_vm(&LEADER, &json!({ "name": "agent-1", "address": "10.87.0.11" })));
    let code = v(board().set_vm(&LEADER, &json!({ "seat": "dev-a", "vm": "agent-1" })))["code"].clone();
    let (places, seen) = github(repos.to_path_buf());
    let running = start_server(shared.clone(), ServerOptions { leader_key: "k".into(), github: Some(places), ..Default::default() }).unwrap();

    // The VM, as the board sets it up.
    let own = home.join(".agent-comms");
    fs::create_dir_all(&own).unwrap();
    fs::create_dir_all(home.join("bin")).unwrap();
    fs::create_dir_all(home.join("src")).unwrap();
    fs::write(own.join("server.json"), json!({ "port": running.open_port("agent-1").unwrap() }).to_string()).unwrap();
    apply_keys(&serde_json::from_value(json!({ "member": "dev-a", "github": true })).unwrap(), &home).unwrap();
    let program = env!("CARGO_BIN_EXE_agent-comms");
    let config = fs::read_to_string(own.join("gitconfig")).unwrap().replace("/opt/agent-comms/agent-comms", program);
    fs::write(own.join("gitconfig"), config).unwrap();
    for (name, more) in [("board", ""), ("gh", "gh ")] {
        fs::write(home.join("bin").join(name), format!("#!/bin/sh\nAGENT_COMMS_HOME=\"$HOME/.agent-comms\" exec {program} {more}\"$@\"\n")).unwrap();
    }
    good(&home, "chmod 755 bin/*; git config --global --add include.path '~/.agent-comms/gitconfig'");
    good(&home, &format!("board join {}", s(&code)));

    let src = home.join("src");
    good(&src, "git clone -q https://github.com/me/game && git clone -q git@github.com:me/game.git over-ssh && cat over-ssh/a");
    let game = src.join("game");
    good(&game, "git switch -qc dev-a/boat && head -c 3000000 /dev/urandom > big && git add big && git commit -qm boat && git push -q origin HEAD");
    good(&repos, "git -C me/game.git rev-parse dev-a/boat");
    let (code, said) = sh(&game, "git push origin HEAD:main");
    assert_ne!(code, 0);
    matches(&said, "The leader has to allow this first");
    matches(&said, r"rejected\] *HEAD -> main \(not allowed by the board\)");
    let asked = v(board().requests());
    v(board().decide_request(&LEADER, &json!({ "id": asked[0]["id"], "yes": true })));
    good(&game, "git push -q origin HEAD:main");

    // What the board fetches there is no sign of life of the agent.
    let last = || board().seat("dev-a").unwrap().last_seen;
    let before = last();
    clock.fetch_add(60_000, std::sync::atomic::Ordering::SeqCst);
    good(&game, "AGENT_COMMS_FOR_BOARD=1 git fetch -q");
    eq!(last(), before);
    good(&game, "git fetch -q");
    assert_ne!(last(), before);
    matches(&good(&game, "gh api repos/me/game --jq .default_branch"), "^main");
    good(&game, "gh pr list");
    matches(&good(&game, "gh api repos/me/game/pulls -f title=Boat -f head=dev-a/boat -f base=main -q .html_url"), "pull/5");
    let (code, said) = sh(&game, "gh api repos/me/game/issues/3/comments -f body=hello");
    assert_ne!(code, 0);
    matches(&said, "use: reply LINK");
    let (code, said) = sh(&game, "gh pr comment 5 --body hello; gh release create v1 --notes x; gh api -X DELETE repos/me/game");
    assert_ne!(code, 0);
    matches(&said, "DELETE /repos/me/game");

    let seen = seen.lock().clone();
    assert!(seen.iter().all(|(_, login)| login == &format!("Bearer {secret}") || login.starts_with("Basic ")), "the key of the board: {seen:?}");
    assert!(!seen.iter().any(|(what, _)| what.contains("comments") || what.contains("DELETE") || what.contains("releases")), "{seen:?}");
    let (_, found) = sh(&home, &format!("grep -rl {secret} . ; env | grep {secret}; board me | grep {secret}"));
    eq!(found, "", "the key is nowhere in the VM");
    running.close();
}
