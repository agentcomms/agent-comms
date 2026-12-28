//! What a VM is made of: src/vm-design.ts.

use crate::error::Res;
use crate::js::{Fields, json_number, string, unique};
use crate::{re, refuse};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Mutex;
use sysinfo::System;

/// With dynamic memory it takes what it needs, up to `memory`. Otherwise it always holds all of it. Memory and disk are in GB.
/// Programs are packs from below, packages of Ubuntu, or python:VERSION.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Design {
    pub processors: i64,
    pub memory: i64,
    pub dynamic: bool,
    pub disk: i64,
    pub programs: Vec<String>,
}
pub fn standard() -> Design {
    Design { processors: 4, memory: 6, dynamic: true, disk: 60, programs: vec![] }
}
/// What always stays free for the PC itself. vm/helper.ps1 enforces it.
pub const KEEP_FREE: i64 = 10;

fn apt(packages: &str) -> String {
    format!("sudo apt-get -qq update && sudo DEBIAN_FRONTEND=noninteractive apt-get -qq -y -o DPkg::Lock::Timeout=300 -o Dpkg::Use-Pty=0 install {packages} >/dev/null")
}
/// Programs that need more than one package, or that people know by another name.
const PACKS: [(&str, &str); 7] = [("docker", "Docker"), ("browser", "Browser for testing web pages"), ("postgres", "PostgreSQL"), ("dotnet", ".NET 8"), ("go", "Go"), ("java", "Java"), ("rust", "Rust")];
pub fn packs() -> Value {
    PACKS.iter().map(|(id, title)| json!({ "id": id, "title": title })).collect()
}
/// The versions of Python to choose from. vm/setup.sh makes ~/.python with the first one, so pip works in every VM.
pub const PYTHONS: [&str; 5] = ["3.12", "3.10", "3.11", "3.13", "3.14"];
fn python(id: &str) -> Option<&str> {
    id.strip_prefix("python:").filter(|version| !version.is_empty() && !version.contains('\n'))
}
pub struct Program {
    pub title: String,
    pub script: String,
}
/// What it is called, and the shell command that installs it. Only checked names come in here.
pub fn program(id: &str) -> Program {
    // The old one goes only when the new one is there.
    if let Some(version) = python(id) {
        return Program { title: format!("Python {version}"), script: format!("~/.local/bin/uv python install --quiet {version} && rm -rf ~/.python && ~/.local/bin/uv venv --quiet --seed --python {version} ~/.python") };
    }
    let script = match id {
        "docker" => format!("{} && sudo usermod -aG docker \"$USER\"", apt("docker.io docker-compose-v2")),
        "browser" => "sudo npm install -g playwright >/dev/null && playwright install --with-deps chromium >/dev/null".into(),
        "postgres" => apt("postgresql"),
        "dotnet" => apt("dotnet-sdk-8.0"),
        "go" => apt("golang-go"),
        "java" => apt("default-jdk"),
        "rust" => format!("{} && rustup default stable >/dev/null", apt("rustup")),
        other => apt(other),
    };
    Program { title: PACKS.iter().find(|(pack, _)| *pack == id).map_or(id, |(_, title)| title).into(), script }
}

/// The number of a new VM. Its address and network cards follow from it, so two boards on one PC must start at different ones.
pub fn free_number(addresses: &[String], first: Option<i64>) -> Res<i64> {
    let first = first.or_else(|| std::env::var("AGENT_COMMS_FIRST_VM").map_or(Some(11), |words| words.trim().parse().ok()));
    let Some(mut number) = first.filter(|first| (11..=250).contains(first)) else { refuse!("AGENT_COMMS_FIRST_VM must be a number from 11 to 250.") };
    while addresses.iter().any(|address| address.split('.').nth(3).and_then(|last| last.parse().ok()) == Some(number)) {
        number += 1;
    }
    Ok(number)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Limits {
    pub processors: i64,
    pub memory: i64,
    pub disk: i64,
    pub free: i64,
    pub total: i64,
}
/// How big one VM can be on this PC.
pub fn limits() -> Limits {
    static SYSTEM: Mutex<Option<System>> = Mutex::new(None);
    let mut system = SYSTEM.lock().unwrap();
    if system.is_none() {
        *system = System::new().ok();
    }
    let (mut total, mut free) = (0, 0);
    if let Some(system) = system.as_mut() {
        system.refresh_memory();
        (total, free) = (system.total_memory(), system.available_memory());
    }
    let gigabytes = |bytes: u64| (bytes >> 30) as i64;
    let total = gigabytes(total);
    Limits {
        processors: std::thread::available_parallelism().map_or(1, |n| n.get() as i64),
        memory: (total - KEEP_FREE).clamp(2, 64),
        disk: 500,
        free: gigabytes(free),
        total,
    }
}

/// Checks what was asked for. What is left out stays as in `now`. A disk only grows, or its files would be lost.
pub fn design(input: &Value, now: &Design, most: &Limits) -> Res<Design> {
    let number = |key: &str, words: &str, now: i64, low: i64, most: i64| -> Res<i64> {
        if !input.has(key) {
            return Ok(now);
        }
        let value = json_number(input.number(key)).as_i64();
        match value {
            Some(value) if value == now || (low..=most).contains(&value) => Ok(value),
            _ => refuse!("Give the VM {low} to {most} {words}."),
        }
    };
    let mut programs = now.programs.clone();
    if input.has("programs") {
        let Some(wanted) = input["programs"].as_array().filter(|list| list.len() <= 40) else { refuse!("Give a list of at most 40 programs.") };
        programs = unique(wanted.iter().map(string));
        let pythons: Vec<&str> = programs.iter().filter_map(|id| python(id)).collect();
        if pythons.iter().any(|version| !PYTHONS.contains(version)) {
            refuse!("Choose one of these versions of Python: {}.", PYTHONS.join(", "));
        }
        if pythons.len() > 1 {
            refuse!("Choose one version of Python.");
        }
        if let Some(wrong) = programs.iter().find(|name| python(name).is_none() && !re!(r"^[a-z0-9][a-z0-9+.-]{1,60}$").is_match(name)) {
            refuse!("\"{wrong}\" is not the name of an Ubuntu package. Such a name has small letters, digits and hyphens.");
        }
    }
    Ok(Design {
        processors: number("processors", "processors", now.processors, 1, most.processors)?,
        memory: number("memory", "GB of memory", now.memory, 2, most.memory)?,
        dynamic: if input.has("dynamic") { input["dynamic"] == true } else { now.dynamic },
        disk: number("disk", "GB of disk space", now.disk, now.disk, most.disk)?,
        programs,
    })
}
