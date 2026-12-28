//! Puts the keys where Git, gh and Vibe look for them, inside a VM: src/vm-keys.ts.

use crate::error::{Error, Res};
use crate::re;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// What the board sends to a VM. A kind without a key is removed there.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Delivery {
    pub member: Option<String>,
    pub github: Option<String>,
    pub mistral: Option<String>,
    /// Texts for the work folder, ~/src.
    #[serde(default)]
    pub files: serde_json::Map<String, serde_json::Value>,
}

/// Writes a file that only its owner reads, and puts it in its place when it is whole.
pub fn put(file: &Path, content: &str) -> Res<()> {
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let mut new = file.as_os_str().to_owned();
    new.push(".new");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&new)?, content.as_bytes())?;
    Ok(fs::rename(&new, file)?)
}
fn remove(file: &Path) -> Res<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Runs inside the VM and puts the keys where Git, gh and Vibe look for them.
pub fn apply_keys(Delivery { member, github, mistral, files }: &Delivery, home: &Path) -> Res<()> {
    let own = home.join(".agent-comms");
    let is = |key: &Option<String>| key.clone().filter(|key| !key.is_empty());
    match is(github) {
        Some(key) => put(&own.join("github"), &key)?,
        None => remove(&own.join("github"))?,
    }
    // Commits need a name. They can be public, so the address does not name the board. A repository or the agent's own settings can still say another one.
    let user = is(member).map(|member| format!("[user]\n\tname = {member}\n\temail = {member}@agents.invalid\n")).unwrap_or_default();
    // Git reads a public repository without its key, and GitHub limits that more. So it always sends the key.
    // When GitHub says there were too many requests, git waits as long as GitHub asks, or else 20 seconds, and tries again.
    let retry = "[http]\n\tmaxRetries = 4\n\tretryAfter = 20\n\tmaxRetryTime = 120\n";
    put(&own.join("gitconfig"), &format!("{user}{retry}{}", if is(github).is_some() { "[http \"https://github.com/\"]\n\tproactiveAuth = basic\n" } else { "" }))?;

    for (path, words) in files {
        put(&home.join("src").join(path), words.as_str().ok_or_else(|| Error::Other(format!("{path} is no text")))?)?;
    }

    let env = home.join(".vibe").join(".env");
    let before = if env.exists() { fs::read_to_string(&env)? } else { String::new() };
    let mut lines: Vec<String> = before.split('\n').filter(|line| !line.is_empty() && !re!(r"^\s*(export\s+)?MISTRAL_API_KEY\s*=").is_match(line)).map(String::from).collect();
    lines.extend(is(mistral).map(|key| format!("MISTRAL_API_KEY={key}")));
    if !lines.is_empty() || env.exists() {
        put(&env, &lines.iter().map(|line| format!("{line}\n")).collect::<String>())?;
    }
    Ok(())
}
