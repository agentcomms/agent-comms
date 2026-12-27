//! Makes the VMs with Hyper-V on this PC, through the helper that vm/install-helper.ps1 installs: src/hyperv.ts.

use crate::error::{Error, Res};
use crate::home::home;
use crate::js::{Fields, len, slice, trim, unique};
use crate::machines::{Card, Made, Order, Sizes, ViewerOrder, VmHost};
use crate::sign_in::uuid;
use crate::viewer::Driver;
use crate::{exec, re, refuse};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, ChildStdout, Stdio};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

/// The folders of vm/, as they were when this program was built.
const HELPER: &str = include_str!("../../vm/helper.ps1");
const INSTALL: &str = include_str!("../../vm/install-helper.ps1");

fn folder(name: &str, otherwise: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(name).unwrap_or_else(|| otherwise.into()))
}
fn exchange() -> PathBuf {
    folder("ProgramData", r"C:\ProgramData").join("agent-comms")
}
fn helper() -> PathBuf {
    folder("ProgramFiles", r"C:\Program Files").join("agent-comms").join("helper.ps1")
}
fn windows_folder() -> PathBuf {
    folder("SystemRoot", r"C:\Windows")
}
fn run(program: &str, args: &[&str], minutes: u64) -> Result<String, exec::Failed> {
    let mut command = exec::command(program);
    command.args(args);
    exec::run(command, None, Duration::from_secs(minutes * 60)).map(|out| String::from_utf8_lossy(&out).into_owned())
}
/// vm/helper.ps1 enforces it, over all boards on this PC.
const MOST: i64 = 10;
/// How many more VMs fit on this PC. Every VM has a folder, also those of other boards.
fn room() -> i64 {
    let used = || -> Option<i64> {
        let config = fs::read_to_string(helper().with_file_name("config.json")).ok()?;
        let config: Value = serde_json::from_str(config.trim_start_matches('\u{feff}')).ok()?;
        let entries = fs::read_dir(config["root"].as_str()?).ok()?;
        Some(entries.flatten().filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()) && entry.file_name() != "images").count() as i64)
    };
    // The helper says it when there is none.
    MOST - used().unwrap_or(0)
}

/// Whether the installed helper is older than the one that came with this board.
fn outdated() -> bool {
    let plain = |words: &str| words.replace("\r\n", "\n");
    // One that cannot be read counts as old, so that it is not used.
    fs::read(helper()).map_or(true, |there| plain(&String::from_utf8_lossy(&there)) != plain(HELPER))
}
/// Replaces the installed helper. Windows asks the leader, because only an administrator may do that.
fn update_helper() -> Res<()> {
    // The scripts are a part of this program, and Windows runs only files.
    let scripts = home().join("helper");
    fs::create_dir_all(&scripts)?;
    fs::write(scripts.join("helper.ps1"), HELPER)?;
    fs::write(scripts.join("install-helper.ps1"), INSTALL)?;
    let file = scripts.join("install-helper.ps1").to_string_lossy().replace('\'', "''");
    let start = format!("$ErrorActionPreference = 'Stop'; Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File \"{file}\" -HelperOnly'");
    if run("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", &start], 60).is_err() {
        refuse!("Windows did not get your approval, so the helper stays as it was.");
    }
    if outdated() {
        let said = fs::read(exchange().join("results").join("install.txt"))?;
        refuse!("The helper was not updated. {}", trim(&String::from_utf8_lossy(&said)));
    }
    Ok(())
}

/// Leaves a request for the helper, starts it, and waits for its answer.
fn ask(request: &Value, minutes: u64) -> Res<Value> {
    let id = uuid()?;
    let requests = exchange().join("requests");
    let new = requests.join(format!("{id}.new"));
    fs::write(&new, request.to_string())?;
    fs::rename(new, requests.join(format!("{id}.json")))?;
    run("schtasks", &["/run", "/tn", "agent-comms VMs"], 5).map_err(|error| Error::Other(error.message))?;
    let answer = exchange().join("results").join(format!("{id}.json"));
    for _ in 0..minutes * 120 {
        if answer.exists() {
            let mut answer: Value = serde_json::from_str(&fs::read_to_string(answer)?)?;
            if !answer.truthy("ok") {
                refuse!("{}", answer.string("error"));
            }
            return Ok(answer["result"].take());
        }
        thread::sleep(Duration::from_millis(500));
    }
    refuse!("Windows did not finish this in {minutes} minutes. Look in Hyper-V Manager.")
}
/// What the helper is asked: an action, and what belongs to it.
fn request(action: &str, more: Value) -> Value {
    let mut request = json!({ "action": action });
    if let (Some(all), Value::Object(more)) = (request.as_object_mut(), more) {
        all.extend(more);
    }
    request
}
fn made(answer: &Value) -> Made {
    Made { address: answer.string("address"), host_key: answer.string("hostKey") }
}

/// Asks Windows something that needs no rights. Its answer comes as JSON.
fn windows(script: &str) -> Res<Vec<Value>> {
    let command = format!("$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @({script})");
    let said = run("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", &command], 5).map_err(|error| Error::Other(error.message))?;
    Ok(serde_json::from_str(&said)?)
}
/// Only a card in a slot can be shared, not one that a program made up. Windows writes the size of its memory only here.
const CARDS: &str = r"$sizes = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0*' -ErrorAction SilentlyContinue
Get-CimInstance Win32_VideoController | Where-Object PNPDeviceID -like 'PCI\*' | ForEach-Object { $one = $_; [pscustomobject]@{ id = $one.PNPDeviceID; name = $one.Name; version = $one.DriverVersion; bytes = ($sizes | Where-Object { $_.DriverDesc -eq $one.Name } | Select-Object -First 1).'HardwareInformation.qwMemorySize' } }";
fn cards() -> Res<Vec<Value>> {
    windows(&format!("& {{ {CARDS} }}"))
}
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}
/// What tar writes. An end that is not the real one is an error, so that half a driver is never taken for a whole one.
struct Pack {
    tar: Child,
    out: ChildStdout,
    wrong: Arc<Mutex<String>>,
    listens: Option<JoinHandle<()>>,
}
impl Read for Pack {
    fn read(&mut self, part: &mut [u8]) -> std::io::Result<usize> {
        let n = self.out.read(part)?;
        if n == 0 && !part.is_empty() && !self.tar.wait()?.success() {
            let _ = self.listens.take().map(JoinHandle::join);
            return Err(std::io::Error::other(format!("The driver could not be packed. {}", trim(&self.wrong.lock()))));
        }
        Ok(n)
    }
}
impl Drop for Pack {
    fn drop(&mut self) {
        let _ = self.tar.kill();
        let _ = self.tar.wait();
    }
}
/// The names of the folders in the driver store of Windows, from the files that a card uses.
pub fn driver_folders(files: &[Value]) -> Vec<String> {
    unique(files.iter().filter_map(|file| re!(r"(?i)\\FileRepository\\([^\\]+)\\").captures(file.as_str()?).map(|found| found[1].to_string())))
}
/// The driver of a card, as the VM needs it: its folders in the store of Windows, and the libraries that programs look for by name.
fn pack_driver(card: &str) -> Res<Box<dyn Read + Send>> {
    let root = windows_folder();
    let found = windows(&format!("Get-CimInstance Win32_VideoController | Where-Object PNPDeviceID -eq {} | ForEach-Object {{ $_.InstalledDisplayDrivers -split ',' }}", quoted(card)))?;
    let parts: Vec<String> = driver_folders(&found).iter().map(|name| format!("System32/DriverStore/FileRepository/{name}")).collect();
    let size = |file: PathBuf| fs::metadata(file).ok().map(|file| file.len());
    // Windows put a copy of these where every program finds them.
    let mut libraries = Vec::new();
    for part in &parts {
        for entry in fs::read_dir(root.join(part))? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if !name.to_lowercase().ends_with(".dll") {
                continue;
            }
            let own = size(root.join(part).join(&name));
            libraries.extend(["System32", "SysWOW64"].into_iter().filter(|place| size(root.join(place).join(&name)) == own).map(|place| format!("{place}/{name}")));
        }
    }
    if parts.is_empty() {
        refuse!("The driver of the graphics card was not found on this PC.");
    }
    let mut command = exec::command(&root.join("System32").join("tar.exe").to_string_lossy());
    command.args(["-cf", "-", "-C"]).arg(&root).args(&parts).args(unique(libraries));
    let mut tar = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let (Some(out), Some(mut err)) = (tar.stdout.take(), tar.stderr.take()) else { return Err(Error::Other("The driver could not be packed.".into())) };
    let wrong = Arc::new(Mutex::new(String::new()));
    let says = wrong.clone();
    let listens = thread::spawn(move || {
        let mut part = [0; 4096];
        while let Ok(n @ 1..) = err.read(&mut part) {
            let mut all = says.lock();
            all.push_str(&String::from_utf8_lossy(&part[..n]));
            *all = slice(&all, len(&all).saturating_sub(300), len(&all)).to_string();
        }
    });
    Ok(Box::new(Pack { tar, out, wrong, listens: Some(listens) }))
}

pub struct HyperV;
impl VmHost for HyperV {
    fn installed(&self) -> bool {
        cfg!(windows) && helper().exists()
    }
    fn outdated(&self) -> bool {
        outdated()
    }
    fn update(&self) -> Res<()> {
        update_helper()
    }
    fn room(&self) -> i64 {
        room()
    }
    fn add(&self, vm: &Order) -> Res<Made> {
        Ok(made(&ask(&request("add", json!(vm)), 3)?))
    }
    fn change(&self, name: &str, sizes: &Sizes) -> Res<()> {
        let mut more = json!(sizes);
        more["name"] = json!(name);
        ask(&request("change", more), 3).map(drop)
    }
    fn start(&self, name: &str) -> Res<()> {
        ask(&request("start", json!({ "name": name })), 3).map(drop)
    }
    fn stop(&self, name: &str) -> Res<()> {
        ask(&request("stop", json!({ "name": name })), 3).map(drop)
    }
    fn delete(&self, name: &str) -> Res<()> {
        ask(&request("delete", json!({ "name": name })), 3).map(drop)
    }
    fn system(&self) -> &'static str {
        "windows"
    }
    fn cards(&self) -> Res<Vec<Card>> {
        let gigabytes = |bytes: f64| (bytes / f64::from(1 << 30)).round() as i64;
        Ok(cards()?.iter().map(|card| Card { id: card.string("id"), name: card.string("name"), memory: card["bytes"].as_f64().filter(|bytes| *bytes > 0.0).map(gigabytes) }).collect())
    }
    fn add_viewer(&self, order: &ViewerOrder) -> Res<Made> {
        // Writing Windows to a slow disk takes long.
        Ok(made(&ask(&request("add-3d", json!(order)), 45)?))
    }
    fn driver(&self) -> Option<&dyn Driver> {
        Some(self)
    }
}
impl Driver for HyperV {
    fn version(&self, card: &str) -> Res<String> {
        match cards()?.iter().find(|one| one["id"] == card) {
            Some(found) => Ok(found.string("version")),
            None => refuse!("The graphics card that the 3D machine shares is not in this PC any more."),
        }
    }
    fn pack(&self, card: &str) -> Res<Box<dyn Read + Send>> {
        pack_driver(card)
    }
}
