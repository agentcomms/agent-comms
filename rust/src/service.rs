//! The board as a service of systemd, which starts it with the PC: src/service.ts.

use crate::error::{Error, Res};
use crate::exec;
use crate::home::{DEFAULT_PORT, full, home, server_file, user_home};
use crate::js::{slice, trim};
use crate::re;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

/// How long the agents may take to save, in seconds. When the PC shuts down, systemd ends all services of an account after 120.
const PATIENCE: u64 = 15 * 60;
const SHUTDOWN: u64 = 90;
/// Stands in the file when this turned on that services of the account run without a login.
const LINGER: &str = "# Turned on: loginctl enable-linger";

fn fail<T>(words: impl Into<String>) -> Res<T> {
    Err(Error::Other(words.into()))
}
fn folder() -> PathBuf {
    let config = std::env::var_os("XDG_CONFIG_HOME").map_or_else(|| user_home().join(".config"), PathBuf::from);
    config.join("systemd").join("user")
}
/// Each board has its own service, named after its port unless that is the usual one.
fn unit_name() -> String {
    match std::env::var("AGENT_COMMS_PORT").ok().and_then(|port| port.parse().ok()).unwrap_or(DEFAULT_PORT) {
        DEFAULT_PORT => "agent-comms".into(),
        port => format!("agent-comms-{port}"),
    }
}

fn plain(text: &str) -> Res<String> {
    if text.contains(['\r', '\n']) {
        return fail("A path or setting with a line break does not work in a service.");
    }
    Ok(text.replace('%', "%%"))
}
fn quoted(text: &str) -> Res<String> {
    Ok(format!("\"{}\"", plain(text)?.replace('\\', "\\\\").replace('"', "\\\"")))
}
/// In a command, systemd also fills in variables.
fn word(text: &str) -> Res<String> {
    Ok(quoted(text)?.replace('$', "$$"))
}
pub fn unit(program: &str, root: &str, env: &[(&str, String)], notes: &[&str]) -> Res<String> {
    let (program, root) = (word(program)?, plain(root)?);
    let notes: String = notes.iter().map(|note| format!("{note}\n")).collect();
    let env = env.iter().map(|(name, value)| Ok(format!("Environment={}\n", quoted(&format!("{name}={value}"))?))).collect::<Res<String>>()?;
    let limit = PATIENCE + 60;
    Ok(format!(
        "# Made by agent-comms. To remove it: agent-comms service off
{notes}[Unit]
Description=agent-comms, a board for coding agents

[Service]
Type=exec
WorkingDirectory={root}
{env}ExecStart={program} \"start\"
ExecStop={program} \"service\" \"stop\"
TimeoutStopSec={limit}
KillMode=mixed
Restart=on-failure
RestartSec=5
# The board was asked to stop.
SuccessExitStatus=3
RestartPreventExitStatus=3

[Install]
WantedBy=default.target
"
    ))
}

/// Whether it went well, and what it said.
fn run(program: &str, args: &[&str]) -> (bool, String) {
    let mut command = exec::command(program);
    command.args(args);
    // Missing in a shell that came from su or sudo.
    if std::env::var_os("XDG_RUNTIME_DIR").is_none()
        && let Ok(id) = {
            let mut id = exec::command("id");
            id.arg("-u");
            exec::run(id, None, Duration::from_secs(10))
        }
    {
        command.env("XDG_RUNTIME_DIR", format!("/run/user/{}", trim(&String::from_utf8_lossy(&id))));
    }
    // `service off` waits until the agents have saved.
    match exec::run(command, None, Duration::from_secs(PATIENCE + 120)) {
        Ok(out) => (true, trim(&String::from_utf8_lossy(&out)).into()),
        Err(failed) => (false, trim(failed.words()).into()),
    }
}
fn systemctl(args: &[&str]) -> (bool, String) {
    run("systemctl", &[&["--user"], args].concat())
}
fn must(done: (bool, String)) -> Res<()> {
    if done.0 { Ok(()) } else { fail(format!("systemd refused: {}", slice(&done.1, 0, 400))) }
}
/// Whether a board uses this folder now, whoever started it.
fn answers() -> bool {
    let port = fs::read(server_file()).ok().and_then(|words| serde_json::from_slice::<Value>(&words).ok()).and_then(|known| known["port"].as_u64());
    port.is_some_and(|port| crate::http::load(&format!("http://127.0.0.1:{port}/"), &vec![], Duration::from_secs(3)).is_ok())
}

fn on(name: &str, file: &Path) -> Res<String> {
    if systemctl(&["is-active", name]).0 {
        return Ok(format!("It is on already. To see it: systemctl --user status {name}"));
    }
    if answers() {
        return fail("The board runs already, without the service. Stop it first: agent-comms stop");
    }
    let user = run("id", &["-un"]).1;
    let lingers = || run("loginctl", &["show-user", &user, "--property=Linger", "--value"]).1 == "yes";
    // Without this, it would start only when the person logs in, and end when they log out.
    let lingered = lingers();
    if !lingered {
        run("loginctl", &["enable-linger", &user]);
    }
    let starts = lingers();
    let mut env = vec![("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into()), ("AGENT_COMMS_HOME", home().to_string_lossy().into_owned())];
    for key in ["AGENT_COMMS_PORT", "AGENT_COMMS_FIRST_VM", "AGENT_COMMS_BROWSE_MINUTES"] {
        if let Ok(value) = std::env::var(key)
            && !value.is_empty()
        {
            env.push((key, value));
        }
    }
    let kept = fs::read_to_string(file).is_ok_and(|words| words.contains(LINGER));
    let program = full(std::env::current_exe()?);
    let root = program.parent().unwrap_or(Path::new("/"));
    fs::create_dir_all(folder())?;
    fs::write(file, unit(&program.to_string_lossy(), &root.to_string_lossy(), &env, if (starts && !lingered) || kept { &[LINGER] } else { &[] })?)?;
    must(systemctl(&["daemon-reload"]))?;
    must(systemctl(&["enable", "--now", name]))?;
    let there = (0..60).any(|_| {
        answers() || {
            thread::sleep(Duration::from_millis(500));
            false
        }
    });
    if !there {
        return fail(format!("The service is there, but the board does not answer. Its log: journalctl --user -u {name} -n 50"));
    }
    let mut said = vec![format!("The board runs, and {}.", if starts { "starts with this PC" } else { "starts when you log in" })];
    if !starts {
        said.push(format!("To start it with the PC, run: sudo loginctl enable-linger {user}"));
    }
    said.extend(["Your link: agent-comms open".into(), format!("Its log: journalctl --user -u {name}")]);
    Ok(said.join("\n"))
}

fn off(name: &str, file: &Path) -> Res<String> {
    let Ok(words) = fs::read_to_string(file) else { return Ok("There is no service of this board.".into()) };
    println!("Stopping the board. The agents save first.");
    must(systemctl(&["disable", "--now", name]))?;
    fs::remove_file(file)?;
    must(systemctl(&["daemon-reload"]))?;
    systemctl(&["reset-failed", name]);
    let others = fs::read_dir(folder())?.flatten().any(|other| re!(r"^agent-comms.*\.service$").is_match(&other.file_name().to_string_lossy()));
    if words.contains(LINGER) && !others {
        run("loginctl", &["disable-linger", &run("id", &["-un"]).1]);
    }
    Ok("The service is gone, and the board has stopped. Its data is still there. To start it by hand: agent-comms start".into())
}

/// How long the board may wait for its agents, when systemd stops it.
fn patience() -> Duration {
    let stops = [run("systemctl", &["is-system-running"]), systemctl(&["is-system-running"])].iter().any(|(_, said)| said == "stopping");
    Duration::from_secs(if stops { SHUTDOWN } else { PATIENCE })
}

/// `stop` ends the board, and waits only so long for the agents.
pub fn service(what: Option<&str>, stop: &dyn Fn(Duration) -> Res<Value>) -> Res<Value> {
    if !cfg!(target_os = "linux") {
        return fail("This is for Linux. On Windows, choose \"Start with Windows\" in the menu of the tray icon.");
    }
    match what {
        // systemd also calls this when the board ended by itself, and then there is none to stop.
        Some("stop") if std::env::var_os("MAINPID").is_some_and(|id| !id.is_empty()) => return stop(patience()),
        Some("stop") => return Ok("".into()),
        Some("on" | "off") => {}
        _ => return fail("Say: service on, or service off"),
    }
    if !systemctl(&["show-environment"]).0 {
        return fail("systemd does not run for this account, so there can be no service. Start the board by hand: agent-comms start");
    }
    let name = unit_name();
    let file = folder().join(format!("{name}.service"));
    Ok(if what == Some("on") { on(&name, &file) } else { off(&name, &file) }?.into())
}
