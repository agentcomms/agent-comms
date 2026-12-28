//! What src/vms.ts and src/mcp-check.ts do, as far as it needs no VM. The TypeScript has no tests for these.
mod common;
use agent_comms::exec;
use agent_comms::mcp_check::check;
use agent_comms::program::ProgramId;
use agent_comms::vms::{Input, agent_command, free_ports, link_options, login, mcp_result, place_commands, read_linux_program, run_tool, talk, way, why_not};
use common::*;
use serde_json::json;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

fn run(script: &str) -> Child {
    exec::command(node_program()).args(["-e", script]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
}
struct Breaks(bool);
impl Read for Breaks {
    fn read(&mut self, mut part: &mut [u8]) -> std::io::Result<usize> {
        if std::mem::replace(&mut self.0, true) { Err(std::io::Error::other("The driver could not be packed.")) } else { Ok(part.write(b"half").unwrap()) }
    }
}

#[test]
fn a_command_reads_its_input_and_says_how_far_it_is() {
    let mut heard = Vec::new();
    let said = talk("one", run("process.stdout.write('begun '); process.stdin.on('data', (d) => process.stdout.write(d)).on('end', () => console.log(' over'))"), "words".into(), 20, &mut |all| heard.push(all.to_string()));
    assert_eq!(said.unwrap(), "begun words over\n");
    assert_eq!(heard.last().unwrap(), "begun words over\n");
}
#[test]
fn a_command_that_fails_gives_the_end_of_what_it_said() {
    let fails = |script: &str| talk("one", run(script), "".into(), 20, &mut |_| {});
    let long = fails("console.error('x'.repeat(900) + ' the reason'); process.exitCode = 3").unwrap_err().to_string();
    assert!(long.len() == 400 && long.ends_with("x the reason"));
    throws(fails("console.log('only here'); process.exitCode = 3"), "^only here$");
    throws(fails("process.exitCode = 3"), r"^The command in one ended with code 3\.$");
}
#[test]
fn a_command_without_an_answer_is_stopped() {
    let start = Instant::now();
    throws(talk("one", run("setInterval(() => {}, 1000)"), "".into(), 1, &mut |_| {}), r"^one did not answer in 1 seconds\.$");
    assert!(start.elapsed() < Duration::from_secs(8));
}
#[test]
fn half_an_input_is_never_taken_for_the_whole() {
    let folder = Folder::new("half");
    let file = folder.join("whole");
    let script = format!("process.stdin.on('data', () => {{}}).on('end', () => require('fs').writeFileSync({:?}, ''))", file.to_string_lossy());
    throws(talk("one", run(&script), Input::Stream(Box::new(Breaks(false))), 20, &mut |_| {}), "could not be packed");
    assert!(!file.exists());
}

#[test]
fn ssh_checks_who_it_talks_to_and_opens_only_the_ways_back_that_are_meant() {
    let login = login().join(" ");
    matches(&login, "StrictHostKeyChecking=yes.*BatchMode=yes.*IdentitiesOnly=yes.*ForwardAgent=no");
    matches(&login, "UserKnownHostsFile=\"[^\\\\]*/known_hosts\"");
    assert_eq!(link_options(47620, 5000, None).join(" "), "-N -o ExitOnForwardFailure=yes -R 127.0.0.1:47620:127.0.0.1:5000");
    assert_eq!(link_options(47600, 5000, Some(6000)).join(" "), "-N -o ExitOnForwardFailure=yes -R 127.0.0.1:47600:127.0.0.1:5000 -R 127.0.0.1:47601:127.0.0.1:6000");
    // One in a shared VM leaves the port of the 3D machine alone: that belongs to the first.
    assert_eq!(free_ports("agent@10.0.0.2", true), "sudo -n fuser -k 47600/tcp 47601/tcp >/dev/null 2>&1; true");
    assert_eq!(free_ports("agent-2@10.0.0.2", false), "sudo -n fuser -k 47620/tcp >/dev/null 2>&1; true");
}
#[test]
fn the_board_connects_to_the_holder_of_an_agent_without_a_github_key_and_with_its_programs() {
    let command = agent_command(ProgramId::Codex);
    matches(&command, r"^unset GH_TOKEN GITHUB_TOKEN; cd ~/src && export PATH=.* AGENT_COMMS_THREAD=codex AGENT_COMMS_PROGRAM=codex && exec /opt/agent-comms/agent-comms attach ~/\.agent-comms/hold/agent$");
}
#[test]
fn a_connection_to_an_agent_says_why_it_ended_and_can_be_closed() {
    let mut open = way(run("process.stdin.once('data', (d) => { process.stdout.write(d); console.error('first\\nConnection reset'); process.exitCode = 255; process.stdin.destroy(); })")).unwrap();
    open.write.write_all(b"hello").unwrap();
    let mut said = String::new();
    open.read.read_to_string(&mut said).unwrap();
    assert_eq!((said.as_str(), (open.why)()), ("hello", "Connection reset".to_string()));
    let mut open = way(run("setInterval(() => {}, 1000)")).unwrap();
    (open.close)();
    assert_eq!(open.read.read(&mut [0; 8]).unwrap(), 0);
    assert_eq!((open.why)(), "");
}
#[test]
fn only_what_is_no_command_of_the_board_is_a_tool() {
    let args = |words: &str| words.split(' ').map(String::from).collect::<Vec<_>>();
    for board in ["attach T-3 everyone/a.md", "attach T-3", "hold", "read T-3", "start"] {
        assert_eq!(run_tool(&args(board)), None, "{board}");
    }
    assert_eq!(run_tool(&[]), None);
}
#[test]
fn why_a_program_is_missing_starts_with_its_first_error() {
    assert_eq!(why_not("Reading\n  \u{d7} No solution found when\n  \u{2570}\u{2500}\u{25b6} because of this"), "No solution found when because of this");
    assert_eq!(why_not("Reading\nGot nothing\n"), "Got nothing");
    assert_eq!((why_not(""), why_not(&format!("error {}", "x".repeat(400))).len()), (String::new(), 220));
}
#[test]
fn a_server_is_ready_only_when_it_names_its_tools() {
    assert_eq!(mcp_result("npm words\n{\"tools\":[\"a\"],\"version\":\"1.2\"}\n").unwrap(), (true, "Version 1.2, 1 tool".into()));
    assert_eq!(mcp_result(r#"{"tools":[],"version":""}"#).unwrap(), (true, "0 tools".into()));
    assert_eq!(mcp_result(r#"{"error":"It wants a key."}"#).unwrap(), (false, "It wants a key.".into()));
    assert!(mcp_result("Killed").is_err() && mcp_result("{}").is_err() && mcp_result("").is_err());
}

#[test]
fn a_missing_or_wrong_program_for_the_vms_is_said_in_plain_words() {
    let folder = Folder::new("program");
    let file = folder.join("agent-comms-linux");
    throws(read_linux_program(&file), "^The program for the VMs is missing. Build it with .*agent-comms-linux$");
    fs::write(&file, "MZ this one is for Windows").unwrap();
    throws(read_linux_program(&file), "^This is not the program for the VMs");
    let mut linux = b"\x7fELF\x02\x01\x01".to_vec();
    linux.resize(18, 0);
    linux.extend([62, 0, 1]);
    fs::write(&file, &linux).unwrap();
    assert_eq!(read_linux_program(&file).unwrap(), linux);
}
#[test]
fn look_needs_no_other_file_of_the_board() {
    let look = fs::read_to_string(source("look.ts")).unwrap();
    lacks(&look, r#"(from|import\()\s*["']\."#);
    assert!(place_commands().contains(&bytes(&look)));
}

/// These run what a VM would run, in a folder of their own.
#[cfg(unix)]
mod inside {
    use super::*;
    use agent_comms::vms::place_program;
    use std::os::unix::fs::PermissionsExt;

    fn bash(script: &str, input: &[u8]) -> agent_comms::error::Res<String> {
        let child = exec::command("bash").args(["-c", script]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        talk("one", child, Input::Bytes(input.to_vec()), 20, &mut |_| {})
    }
    #[test]
    fn the_program_takes_the_place_of_the_old_one_only_when_it_is_whole() {
        let folder = Folder::new("place");
        let here = |script: &str| script.replace("sudo ", "").replace("/opt/agent-comms", &folder.to_string_lossy()).replace("/usr/local/bin", &folder.to_string_lossy());
        let (old, new) = ("#!/bin/sh\necho old\nsleep 2\necho still old\n", "#!/bin/sh\necho \"new $* in $AGENT_COMMS_HOME\"\n");
        let sum = |words: &str| bash("sha256sum", words.as_bytes()).unwrap()[..64].to_string();
        let program = folder.join("agent-comms");
        bash(&here(&place_program(&sum(old))), old.as_bytes()).unwrap();
        assert_eq!(fs::metadata(&program).unwrap().permissions().mode() & 0o777, 0o755);
        throws(bash(&here(&place_program(&sum(new))), &new.as_bytes()[..20]), "did not arrive whole");
        assert_eq!(fs::read_to_string(&program).unwrap(), old);
        // Somebody runs the old one meanwhile.
        let running = exec::command(&program.to_string_lossy()).stdout(Stdio::piped()).spawn().unwrap();
        std::thread::sleep(Duration::from_millis(300));
        bash(&here(&place_program(&sum(new))), new.as_bytes()).unwrap();
        assert_eq!(String::from_utf8(running.wait_with_output().unwrap().stdout).unwrap(), "old\nstill old\n");
        fs::create_dir(folder.join("src")).unwrap();
        bash("sh", here(&place_commands()).as_bytes()).unwrap();
        let mut left: Vec<String> = fs::read_dir(&*folder).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["agent-comms", "board", "gh", "package.json", "src"], "nothing half is left");
        assert_eq!(bash(&format!("HOME=/home/x {}/board read 'T-3 a'", folder.display()), b"").unwrap(), "new read T-3 a in /home/x/.agent-comms\n");
        assert_eq!(fs::read_to_string(folder.join("package.json")).unwrap(), "{\"type\":\"module\"}\n");
    }
    #[test]
    fn a_server_is_installed_once_and_a_failure_says_why() {
        let home = Folder::new("mcp");
        fs::create_dir(home.join("src")).unwrap();
        let wanted = |install: &str| serde_json::from_value(json!({ "name": "x", "install": install, "command": "no-such-program-here" })).unwrap();
        for _ in 0..2 {
            matches(s(&check(&wanted("echo x >> count"), &home)["error"]), "There is no program named no-such-program-here in the VM");
        }
        assert_eq!(fs::read_to_string(home.join("count")).unwrap(), "x\n");
        eq!(check(&wanted("echo out; echo why >&2; false; echo on"), &home), json!({ "error": "Installing it failed. why" }));
        eq!(check(&wanted("echo out; exit 4"), &home), json!({ "error": "Installing it failed. out" }));
    }
}

fn local(home: &Folder, script: &str) -> serde_json::Value {
    let _ = fs::create_dir(home.join("src"));
    check(&serde_json::from_value(json!({ "name": "x", "install": "", "command": node_program(), "args": ["-e", script], "env": [{ "name": "MY_KEY", "value": "abc" }] })).unwrap(), home)
}
#[test]
fn a_server_in_the_vm_says_which_tools_it_has() {
    let home = Folder::new("mcp");
    let answers = "console.log('hello'); require('readline').createInterface(process.stdin).on('line', (l) => { const { id } = JSON.parse(l);
        if (id === 1) console.log(JSON.stringify({ id, result: { serverInfo: { version: '1.2' } } }));
        if (id === 2) console.log(JSON.stringify({ id, result: { tools: [{ name: 'draw' }, { name: process.env.MY_KEY }] } })); })";
    eq!(local(&home, answers), json!({ "tools": ["draw", "abc"], "version": "1.2" }));
    eq!(local(&home, "process.stdin.once('data', () => console.log(JSON.stringify({ id: 1, error: { message: 'No key.' } })))"), json!({ "error": "No key." }));
    eq!(local(&home, "console.error('bad settings'); process.exitCode = 2"), json!({ "error": "It ended with code 2. bad settings" }));
}
#[test]
fn a_server_on_the_web_is_asked_in_one_session() {
    let serve = |replies: Vec<(&'static str, &'static str)>| {
        let door = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = door.local_addr().unwrap().port();
        let asked = std::thread::spawn(move || {
            replies.into_iter().map(|(head, body)| {
                let mut stream = door.accept().unwrap().0;
                let mut all = Vec::new();
                let mut part = [0; 4096];
                loop {
                    let words = String::from_utf8_lossy(&all).to_lowercase();
                    if let Some((head, body)) = words.split_once("\r\n\r\n") {
                        let long: usize = head.split("content-length: ").nth(1).map_or(0, |rest| rest.lines().next().unwrap().parse().unwrap());
                        if body.len() >= long {
                            break;
                        }
                    }
                    let n = stream.read(&mut part).unwrap();
                    all.extend(&part[..n]);
                }
                write!(stream, "HTTP/1.1 {head}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).unwrap();
                String::from_utf8(all).unwrap()
            }).collect::<Vec<_>>()
        });
        let wanted = json!({ "name": "x", "install": "", "url": format!("http://127.0.0.1:{port}/mcp"), "headers": [{ "name": "Authorization", "value": "Bearer k" }] });
        (check(&serde_json::from_value(wanted).unwrap(), std::path::Path::new(".")), asked)
    };
    let (answer, asked) = serve(vec![
        ("200 OK\r\nmcp-session-id: s-1", r#"{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"version":"3"}}}"#),
        ("202 Accepted", ""),
        ("200 OK\r\ncontent-type: text/event-stream", "event: message\ndata: {\"id\":9}\n\ndata: {\"id\":2,\"result\":{\"tools\":[{\"name\":\"find\"}]}}\n\n"),
    ]);
    eq!(answer, json!({ "tools": ["find"], "version": "3" }));
    let asked = asked.join().unwrap();
    assert!(!is(&asked[0], "mcp-session-id"));
    for one in &asked {
        matches(one, "(?i)authorization: Bearer k");
    }
    for one in &asked[1..] {
        matches(one, "(?i)mcp-session-id: s-1");
    }
    lacks(&asked[1], "\"id\"");
    matches(s(&serve(vec![("401 No", "")]).0["error"]), "It wants a key");
    eq!(serve(vec![("500 No", "broken")]).0, json!({ "error": "It answered 500. broken" }));
}
