//! What the VMs and everything else take of this PC. It is measured for as long as the board runs, and needs no rights.

use crate::error::{Error, Res};
use crate::exec;
use crate::re;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Stdio};
use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::System;

const PAUSE: Duration = Duration::from_secs(5);
/// One hour.
const KEPT: usize = 720;

/// What was counted since a VM or this PC started. `took` of `of`, both in the same unit.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Count {
    pub took: f64,
    pub of: f64,
}
/// Memory is in bytes. `used` is missing when the VM does not say it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct VmCount {
    pub name: String,
    /// One for each of its processors.
    pub cpu: Vec<Count>,
    pub given: f64,
    pub used: Option<f64>,
}
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Counts {
    /// All processors together. Missing when only the system knows it.
    pub cpu: Option<Count>,
    pub vms: Vec<VmCount>,
}
fn share(now: Count, before: Count) -> f64 {
    let of = now.of - before.of;
    if of > 0.0 { ((now.took - before.took) / of).clamp(0.0, 1.0) } else { 0.0 }
}
/// The percent of the whole PC that this PC and each VM took between two counts. Without an earlier count of a VM it is null.
pub fn percents(now: &Counts, before: &Counts, processors: usize) -> (Option<f64>, Vec<Option<f64>>) {
    let known: HashMap<&str, &VmCount> = before.vms.iter().map(|vm| (vm.name.as_str(), vm)).collect();
    let vms = now.vms.iter().map(|vm| {
        let old = known.get(vm.name.as_str()).filter(|old| old.cpu.len() == vm.cpu.len())?;
        Some(vm.cpu.iter().zip(&old.cpu).map(|(now, before)| share(*now, *before)).sum::<f64>() * 100.0 / processors as f64)
    });
    (now.cpu.zip(before.cpu).map(|(now, before)| share(now, before) * 100.0), vms.collect())
}

/// Answers each line with the counts of Hyper-V, which every account may read. It ends with its input.
const WINDOWS: &str = r#"$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8
function Read-Counts($name, $what, $where) { $q = "SELECT $what FROM Win32_PerfRawData_$name"; if ($where) { $q += " WHERE $where" }; ,@(Get-CimInstance -Query $q) }
while ($null -ne [Console]::In.ReadLine()) {
  try {
    $all = @(Read-Counts 'HvStats_HyperVHypervisorLogicalProcessor' 'Name, PercentTotalRunTime, PercentTotalRunTime_Base' "Name = '_Total'")[0]
    $wsl = 0; foreach ($one in Get-Process vmmemWSL -ErrorAction SilentlyContinue) { $wsl += $one.WorkingSet64 }
    $out = @{
      all = @($all | ForEach-Object { $_.PercentTotalRunTime; $_.PercentTotalRunTime_Base })
      vp = @((Read-Counts 'HvStats_HyperVHypervisorVirtualProcessor' 'Name, PercentTotalRunTime, PercentTotalRunTime_Base') | ForEach-Object { , @($_.Name, $_.PercentTotalRunTime, $_.PercentTotalRunTime_Base) })
      memory = @((Read-Counts 'BalancerStats_HyperVDynamicMemoryVM' 'Name, PhysicalMemory, GuestAvailableMemory') | ForEach-Object { , @($_.Name, $_.PhysicalMemory, $_.GuestAvailableMemory) })
      parts = @((Read-Counts 'VidPerfProvider_HyperVVMVidPartition' 'Name, PhysicalPagesAllocated') | ForEach-Object { , @($_.Name, $_.PhysicalPagesAllocated) })
      wsl = $wsl
    }
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 $out))
  } catch { [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ error = "$_" })) }
}"#;
fn number(value: &Value) -> f64 {
    value.as_f64().or_else(|| value.as_str()?.parse().ok()).unwrap_or(0.0)
}
/// Windows names the VM of WSL by an id only.
fn has_no_name(name: &str) -> bool {
    re!(r"^(?i)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$").is_match(name)
}
pub fn read_windows(said: &Value) -> Counts {
    const MB: f64 = 1_048_576.0;
    let rows = |key: &str| said[key].as_array().cloned().unwrap_or_default();
    let mut vms: Vec<VmCount> = vec![];
    let wsl = number(&said["wsl"]);
    for row in rows("vp") {
        let Some((name, _)) = row[0].as_str().and_then(|name| name.rsplit_once(":Hv VP")) else { continue };
        let name = if !has_no_name(name) {
            name
        } else if wsl > 0.0 {
            "WSL"
        } else {
            continue;
        };
        let count = Count { took: number(&row[1]), of: number(&row[2]) };
        match vms.iter_mut().find(|vm| vm.name == name) {
            Some(vm) => vm.cpu.push(count),
            None => vms.push(VmCount { name: name.into(), cpu: vec![count], ..VmCount::default() }),
        }
    }
    for vm in &mut vms {
        if vm.name == "WSL" {
            vm.given = wsl;
        } else if let Some(row) = rows("memory").iter().find(|row| row[0] == vm.name.as_str()) {
            vm.given = number(&row[1]) * MB;
            vm.used = Some((number(&row[1]) - number(&row[2])).max(0.0) * MB);
        } else if let Some(row) = rows("parts").iter().find(|row| row[0] == vm.name.as_str()) {
            // One with a fixed size holds all of it, and does not say what it needs.
            vm.given = number(&row[1]) * 4096.0;
        }
    }
    let all = &said["all"];
    Counts { cpu: (number(&all[1]) > 0.0).then(|| Count { took: number(&all[0]), of: number(&all[1]) }), vms }
}
/// What `virsh domstats` prints. Its times are in nanoseconds, so the clock is too.
pub fn read_linux(said: &str, clock: f64) -> Counts {
    let mut vms: Vec<VmCount> = vec![];
    for part in said.split("Domain: ").skip(1) {
        let name = part.lines().next().unwrap_or("").trim().trim_matches('\'').to_string();
        let find = |key: &str| part.lines().find_map(|line| line.trim().strip_prefix(key)?.strip_prefix('=')?.parse::<f64>().ok());
        // 1 is running.
        if find("state.state") != Some(1.0) {
            continue;
        }
        let given = find("balloon.rss").or(find("balloon.current")).unwrap_or(0.0) * 1024.0;
        let used = find("balloon.available").zip(find("balloon.usable")).map(|(all, free)| ((all - free) * 1024.0).clamp(0.0, given));
        vms.push(VmCount { name, cpu: vec![Count { took: find("cpu.time").unwrap_or(0.0), of: clock }], given, used });
    }
    Counts { cpu: None, vms }
}

/// The program that Windows is asked with. It runs for as long as the board.
struct Asker(Child, ChildStdin, BufReader<ChildStdout>);
impl Asker {
    fn new() -> Res<Self> {
        let mut command = exec::command("powershell.exe");
        command.args(["-NoProfile", "-NonInteractive", "-Command", WINDOWS]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn()?;
        let (Some(to), Some(from)) = (child.stdin.take(), child.stdout.take()) else { return Err(Error::Other("PowerShell has no input.".into())) };
        Ok(Asker(child, to, BufReader::new(from)))
    }
    fn ask(&mut self) -> Res<Counts> {
        self.1.write_all(b"\n")?;
        let mut line = String::new();
        self.2.read_line(&mut line)?;
        let said: Value = serde_json::from_str(&line)?;
        match said["error"].as_str() {
            Some(error) => Err(Error::Other(error.into())),
            None => Ok(read_windows(&said)),
        }
    }
}
impl Drop for Asker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn ask_linux(since: Instant) -> Res<Counts> {
    let mut command = exec::command("virsh");
    command.args(["-c", "qemu:///system", "domstats", "--state", "--cpu-total", "--balloon"]).env("LC_ALL", "C");
    let said = exec::run(command, None, Duration::from_secs(20))?;
    Ok(read_linux(&String::from_utf8_lossy(&said), since.elapsed().as_nanos() as f64))
}

#[derive(Default)]
struct Inner {
    running: bool,
    samples: VecDeque<Value>,
    latest: Value,
}
#[derive(Default)]
pub struct HostLoad(Mutex<Inner>);
impl HostLoad {
    /// Goes on by itself until the board ends.
    /// `limits` says how much memory each VM of the board may take, by its name.
    pub fn start(self: &Arc<Self>, limits: impl Fn() -> HashMap<String, f64> + Send + 'static) {
        if !std::mem::replace(&mut self.0.lock().running, true) {
            let me = Arc::downgrade(self);
            thread::spawn(move || Self::measure(&me, &limits));
        }
    }
    /// What was measured after this time, and how it is now.
    pub fn look(&self, after: f64) -> Value {
        let inner = self.0.lock();
        let samples: Vec<&Value> = inner.samples.iter().filter(|one| number(&one["at"]) > after).collect();
        json!({ "now": inner.latest, "samples": samples })
    }
    fn measure(board: &Weak<Self>, limits: &dyn Fn() -> HashMap<String, f64>) {
        let (since, processors) = (Instant::now(), thread::available_parallelism().map_or(1, |n| n.get()));
        let mut system = System::new().ok();
        let (mut asker, mut before) = (None, None::<Counts>);
        loop {
            let Some(me) = board.upgrade() else { return };
            let began = Instant::now();
            // A PC without VMs still shows its own numbers.
            let counts = if cfg!(windows) {
                let mut ask = || -> Res<Counts> {
                    if asker.is_none() {
                        asker = Some(Asker::new()?);
                    }
                    asker.as_mut().map_or_else(|| Ok(Counts::default()), Asker::ask)
                };
                let said = ask();
                if said.is_err() {
                    asker = None;
                }
                said
            } else {
                ask_linux(since)
            };
            let known = counts.is_ok();
            let counts = counts.unwrap_or_default();
            if let Some(system) = system.as_mut() {
                system.refresh_memory();
                system.refresh_cpu_usage();
                let (all, parts) = percents(&counts, before.as_ref().unwrap_or(&Counts::default()), processors);
                if before.is_some() {
                    let own = f64::from(system.global_cpu_usage());
                    me.note(&counts, all.unwrap_or(own), &parts, &limits(), system.total_memory() as f64, system.available_memory() as f64, known);
                }
            }
            // The first one only starts the count, so the page has something soon.
            let pause = if before.is_none() { Duration::from_secs(1) } else { PAUSE };
            before = Some(counts);
            drop(me);
            thread::sleep(pause.saturating_sub(began.elapsed()).max(Duration::from_millis(500)));
        }
    }
    fn note(&self, counts: &Counts, cpu: f64, parts: &[Option<f64>], limits: &HashMap<String, f64>, total: f64, free: f64, known: bool) {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let sample = sample(counts, limits, at, cpu, total, free);
        let vms: Vec<Value> = counts.vms.iter().zip(parts).map(|(vm, cpu)| json!({ "name": vm.name, "cpu": cpu, "given": vm.given, "used": vm.used })).collect();
        let mut inner = self.0.lock();
        inner.latest = json!({ "vms": vms, "known": known });
        inner.samples.push_back(sample);
        while inner.samples.len() > KEPT {
            inner.samples.pop_front();
        }
    }
}
/// How the memory of this PC is divided. The parts and what is free make up all of it.
pub fn sample(counts: &Counts, limits: &HashMap<String, f64>, at: u64, cpu: f64, total: f64, free: f64) -> Value {
    let given = counts.vms.iter().map(|vm| vm.given).sum::<f64>().min(total - free);
    // A VM that does not say what it uses counts whole.
    let used = counts.vms.iter().map(|vm| vm.used.unwrap_or(vm.given)).sum::<f64>().min(given);
    // What the VMs that run now may take together. A VM that is not of the board counts as what it has.
    let allocated = counts.vms.iter().map(|vm| limits.get(&vm.name).copied().unwrap_or(0.0).max(vm.given)).sum::<f64>();
    json!({ "at": at, "cpu": cpu, "total": total, "free": free, "given": given, "used": used, "allocated": allocated, "other": total - free - given })
}
