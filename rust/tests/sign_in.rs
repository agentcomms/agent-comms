//! test/sign-in.test.ts
mod common;
use agent_comms::error::{Error, Res};
use agent_comms::exec;
use agent_comms::sign_in::{Access, AccessState, SignIn, SignIns, Terminal, Way};
use agent_comms::vms::terminal_command;
use common::*;
use parking_lot::Mutex;
use serde_json::Value;
use std::io::Read;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

const LOOP: &str = r"process.stdin.on('data', (d) => { if (String(d).includes('\x03')) process.exit(1); process.stdout.write('got ' + d); if (String(d) === 'end') process.exit(0); })";
/// What src/claude.ts says, and Vibe, which needs neither.
fn programs(id: &str) -> Access {
    if id != "claude" {
        return Access::default();
    }
    let way = |id: &str, command: &str| Way { id: id.into(), command: command.into() };
    let signed_in = |answer: &str| -> Res<bool> {
        let answer: Value = serde_json::from_str(answer).map_err(|_| Error::Other("Claude Code did not say whether somebody is signed in.".into()))?;
        Ok(answer["loggedIn"] == true)
    };
    Access {
        install: Some("curl -fsSL https://claude.ai/install.sh | bash".into()),
        sign_in: Some(SignIn {
            status: "~/.local/bin/claude auth status || true".into(),
            signed_in,
            out: "~/.local/bin/claude auth logout".into(),
            ways: vec![way("plan", "claude auth login --claudeai"), way("console", "claude auth login --console")],
        }),
    }
}
type Words = Arc<Mutex<Vec<String>>>;
struct Setup {
    sign_ins: SignIns,
    ran: Words,
    opened: Words,
    ready: Words,
    now: Arc<AtomicI64>,
    answer: Arc<Mutex<String>>,
    broken: Arc<Mutex<String>>,
}
impl Setup {
    fn later(&self, ms: i64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
    }
    fn say(&self, text: &str) {
        *self.answer.lock() = text.into();
    }
    fn fail(&self, why: &str) {
        *self.broken.lock() = why.into();
    }
    fn look(&self, program: &str) {
        self.sign_ins.look("vm", program);
    }
    fn of(&self, program: &str) -> AccessState {
        self.sign_ins.of("vm", program)
    }
    fn open(&self, program: &str, way: &str) -> Res<Terminal> {
        self.sign_ins.open("vm", program, way)
    }
}
fn setup() -> Setup {
    let (ran, opened, ready) = (Words::default(), Words::default(), Words::default());
    let (now, answer, broken) = (Arc::new(AtomicI64::new(0)), Arc::new(Mutex::new(r#"{"loggedIn": false}"#.to_string())), Arc::new(Mutex::new(String::new())));
    let run = {
        let (ran, answer, broken) = (ran.clone(), answer.clone(), broken.clone());
        move |_: &str, command: &str, _: u64| -> Res<String> {
            ran.lock().push(if command.contains("install.sh") { "install" } else if command.ends_with("auth logout") { "logout" } else { "status" }.into());
            if broken.lock().is_empty() { Ok(answer.lock().clone()) } else { Err(Error::Other(broken.lock().clone())) }
        }
    };
    let open = {
        let opened = opened.clone();
        move |_: &str, command: &str| {
            opened.lock().push(command.into());
            Ok(exec::command("node").args(["-e", LOOP]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?)
        }
    };
    let (heard, clock) = (ready.clone(), now.clone());
    let sign_ins = SignIns::new(Box::new(programs), Box::new(run), Box::new(open), Box::new(move |vm| heard.lock().push(vm.into())), Box::new(move || clock.load(Ordering::SeqCst)));
    Setup { sign_ins, ran, opened, ready, now, answer, broken }
}
fn over(terminal: &Terminal) -> Option<i32> {
    terminal.over.recv_timeout(Duration::from_secs(20)).expect("it ends")
}

#[test]
fn claude_code_is_installed_once_and_the_board_asks_it_whether_somebody_is_signed_in() {
    let it = setup();
    assert_eq!(it.of("vibe"), AccessState::Ready, "Vibe needs a key instead");
    assert_eq!(it.of("claude"), AccessState::Checking);
    it.fail("first line\ncurl: no network");
    it.look("claude");
    assert_eq!((it.of("claude"), it.sign_ins.note("vm").as_str()), (AccessState::Failed, "curl: no network"));
    it.fail("");
    it.look("claude");
    assert_eq!(it.ran.lock().len(), 1, "not again at once");
    it.sign_ins.again("vm");
    it.look("claude");
    assert_eq!(it.of("claude"), AccessState::Out);
    assert_eq!(*it.ran.lock(), ["install", "install", "status"]);
    it.say(r#"{"loggedIn": true}"#);
    it.later(15_000);
    it.look("claude");
    assert_eq!(it.of("claude"), AccessState::Ready);
    assert_eq!(*it.ready.lock(), ["vm"]);
    assert_eq!(it.ran.lock().last().unwrap(), "status");
    assert_eq!(it.ran.lock().len(), 4, "it is not installed again");
    it.fail("ssh: connection lost");
    it.later(300_000);
    it.look("claude");
    assert_eq!(it.of("claude"), AccessState::Ready, "a lost connection says nothing about the sign-in");
    it.look("vibe");
    assert_eq!(it.of("claude"), AccessState::Checking);
}

#[test]
fn a_sign_in_that_claude_code_refuses_counts_as_out_until_somebody_signs_in_again() {
    let it = setup();
    it.say(r#"{"loggedIn": true}"#);
    it.look("claude");
    it.sign_ins.lost("vm");
    it.later(300_000);
    it.look("claude");
    assert_eq!(it.of("claude"), AccessState::Out);
    let terminal = it.open("claude", "plan").unwrap();
    it.sign_ins.type_keys(&terminal.id, "end").unwrap();
    assert_eq!(over(&terminal), Some(0));
    until(|| it.of("claude") == AccessState::Ready);
}

#[test]
fn signing_out_uses_the_command_of_claude_code_itself() {
    let it = setup();
    it.look("claude");
    throws(it.sign_ins.sign_out("vm", "claude"), "Nobody is signed in");
    throws(it.sign_ins.sign_out("vm", "vibe"), "Nobody is signed in");
    it.say(r#"{"loggedIn": true}"#);
    it.sign_ins.again("vm");
    it.look("claude");
    it.say(r#"{"loggedIn": false}"#);
    it.sign_ins.sign_out("vm", "claude").unwrap();
    assert!(it.ran.lock().ends_with(&["logout".to_string(), "status".to_string()]));
    assert_eq!(it.of("claude"), AccessState::Out);
}

#[test]
fn the_terminal_runs_only_the_ways_to_sign_in_takes_keys_and_ends_with_its_page() {
    let it = setup();
    throws(it.open("claude", "plan"), "not installed yet");
    it.look("claude");
    throws(it.open("claude", "bash"), "no such way");
    throws(it.open("vibe", "plan"), "no such way");
    let mut first = it.open("claude", "plan").unwrap();
    it.sign_ins.type_keys(&first.id, "abc").unwrap();
    let mut heard = [0; 7];
    first.stdout.read_exact(&mut heard).unwrap();
    assert_eq!(&heard, b"got abc");
    throws(it.sign_ins.type_keys(&first.id, &"x".repeat(10_001)), "too much");
    let second = it.open("claude", "console").unwrap();
    assert_eq!(over(&first), Some(1), "a second one ends the first, by itself");
    throws(it.sign_ins.type_keys(&first.id, "x"), "closed");
    assert_eq!(*it.opened.lock(), ["claude auth login --claudeai", "claude auth login --console"]);
    it.sign_ins.close_all();
    over(&second);
}

#[test]
fn the_terminal_in_the_vm_writes_nothing_down_and_does_not_stay_open_for_ever() {
    matches(&terminal_command("claude auth login"), "timeout 900 script -qefc 'stty cols 90 rows 24; claude auth login' /dev/null$");
}
