//! test/set-up.test.ts
mod common;
use common::*;
use serde_json::json;
use std::fs;
use std::path::Path;

/// Runs only what changes nothing: `-Check`, or a folder that is refused before the first step.
#[cfg(windows)]
fn set_up(args: &[&str]) -> (Option<i32>, String) {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../vm/set-up.ps1");
    let out = agent_comms::exec::command("powershell.exe").args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]).arg(script).args(args).stdin(std::process::Stdio::null()).output().unwrap();
    (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(windows)]
#[test]
fn the_setup_checks_a_folder_for_the_vms_and_changes_nothing() {
    let folder = Folder::new("setup");
    let config = folder.join("config.json");
    let at = config.to_string_lossy();
    for wrong in ["D:\\", "D:\\Agent VMs", "\\\\server\\share", ""] {
        let (status, said) = set_up(&["-Root", wrong]);
        assert_eq!(status, Some(1), "{wrong}");
        matches(&said, "Give a folder of its own");
    }
    let used = folder.join("used");
    fs::create_dir(&used).unwrap();
    fs::write(used.join("a.txt"), "").unwrap();
    let (status, said) = set_up(&["-Check", "-Config", &at, "-Root", &used.to_string_lossy()]);
    // The path of a temporary folder can hold what is refused earlier, such as RUNNER~1.
    matches(&said, "MISSING {2}Folder for the VMs: .*(holds other files|Give a folder of its own)");
    assert_eq!(status, Some(1));
    matches(&set_up(&["-Check", "-Config", &at]).1, r"(?s)to do {4}The VM helper is not installed\..*Nothing was changed\.");
    fs::write(&config, json!({ "root": "D:\\Mine" }).to_string()).unwrap();
    matches(&set_up(&["-Check", "-Config", &at]).1, r"ok {7}The VM helper is installed\. The VMs are in D:\\Mine\.");
}

#[test]
fn the_instructions_for_agents_stay_a_plain_file_that_the_website_copies_as_it_is() {
    let text = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../docs/llms.txt")).unwrap();
    // With front matter, Jekyll would work on it.
    assert!(text.starts_with("# agent-comms"));
    matches(&text, r"^[\x20-\x7e\r\n]*$");
}
