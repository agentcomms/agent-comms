//! `gh` in a VM. It runs the real one, whose way to GitHub leads over the board, because only the board has the key: see `door.rs`.

use crate::cli::agent_login;
use crate::error::{Error, Res};
use crate::exec;
use crate::home::home;
use std::process::Command;

/// Written where the board has a GitHub key for this agent.
pub const DOOR: &str = "github-door";
fn real() -> String {
    std::env::var("AGENT_COMMS_GH").unwrap_or_else(|_| "/usr/bin/gh".into())
}

/// Tells git who this agent is, for the board.
/// Git that the board runs in a VM has this, so that the agent does not seem awake.
pub const FOR_BOARD: &str = "AGENT_COMMS_FOR_BOARD";
pub fn git_login() -> Res<()> {
    println!("username={}\npassword={}", if std::env::var_os(FOR_BOARD).is_some() { "board" } else { "agent" }, agent_login()?.1);
    Ok(())
}
/// The repository of this folder. Git shows its address as the one of the board, where `gh` would not know it.
fn here() -> Option<String> {
    ["upstream", "origin"].iter().find_map(|name| {
        let mut git = exec::command("git");
        git.args(["config", "--get", &format!("remote.{name}.url")]);
        let said = exec::run(git, None, std::time::Duration::from_secs(10)).ok()?;
        crate::leaks::on_github(String::from_utf8_lossy(&said).trim())
    })
}
#[cfg(unix)]
pub fn gh(args: &[String]) -> Res<i32> {
    use std::fs;
    use std::os::unix::fs::DirBuilderExt;
    let run = |mut command: Command| -> Res<i32> { Ok(command.args(args).status().map_err(|error| Error::Other(format!("gh did not start: {error}")))?.code().unwrap_or(1)) };
    if !home().join(DOOR).exists() {
        return run(Command::new(real()));
    }
    let (port, token) = agent_login()?;
    let folder = std::env::temp_dir().join(format!("board-gh-{}", crate::cli::uuid()?));
    fs::DirBuilder::new().mode(0o700).create(&folder)?;
    let done = (|| {
        let socket = folder.join("s");
        fs::write(folder.join("config.yml"), format!("version: 1\nprompt: disabled\nhttp_unix_socket: {}\n", socket.display()))?;
        let server = tiny_http::Server::http_unix(&socket).map_err(|error| Error::Other(error.to_string()))?;
        std::thread::spawn(move || {
            while let Ok(request) = server.recv() {
                let token = token.clone();
                std::thread::spawn(move || forward(request, port, &token));
            }
        });
        let mut command = Command::new(real());
        // Without some token gh asks for a login. This one says nothing to GitHub.
        command.env("GH_CONFIG_DIR", &folder).env("GH_TOKEN", "the-board-has-the-key").env_remove("GITHUB_TOKEN");
        if std::env::var_os("GH_REPO").is_none()
            && let Some(repo) = here()
        {
            command.env("GH_REPO", repo);
        }
        run(command)
    })();
    let _ = fs::remove_dir_all(&folder);
    done
}
#[cfg(unix)]
fn forward(mut request: tiny_http::Request, port: u16, token: &str) {
    use crate::http::{Headers, pass};
    use crate::server::flow_back;
    let host = request.headers().iter().find(|header| header.field.equiv("host")).map(|header| header.value.to_string()).unwrap_or_default();
    let door = match host.as_str() {
        "api.github.com" => "github-api",
        "uploads.github.com" => "github-uploads",
        _ => {
            let _ = request.respond(tiny_http::Response::from_string("The board leads only to GitHub.").with_status_code(403));
            return;
        }
    };
    let mut headers: Headers = crate::server::PASSED.iter().filter_map(|name| Some((*name, request.headers().iter().find(|header| header.field.equiv(name))?.value.to_string()))).collect();
    headers.push(("authorization", format!("Bearer {token}")));
    headers.push(("accept-encoding", "identity".into()));
    let (method, url) = (request.method().to_string(), format!("http://127.0.0.1:{port}/{door}{}", request.url()));
    let reads = ["GET", "HEAD"].contains(&method.as_str());
    let answer = pass(&method, &url, &headers, if reads { None } else { Some(request.as_reader()) });
    match answer {
        Ok(flow) => flow_back(request, flow),
        Err(error) => {
            let _ = request.respond(tiny_http::Response::from_string(format!("{{\"message\":\"The board does not answer: {}\"}}", error.replace(['"', '\\'], ""))).with_status_code(502));
        }
    }
}
#[cfg(not(unix))]
pub fn gh(_: &[String]) -> Res<i32> {
    let _ = (home(), here(), Command::new(real()));
    Err(Error::Other("This is for the VMs, which run Linux.".into()))
}
