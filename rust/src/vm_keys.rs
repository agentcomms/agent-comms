//! Puts the keys and the ways to GitHub where they belong inside a VM: src/vm-keys.ts.

use crate::error::{Error, Res};
use crate::re;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// What the board sends to a VM. A kind without a key is removed there.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Delivery {
    pub member: Option<String>,
    /// The board has a GitHub key for it. The key itself never goes there.
    #[serde(default)]
    pub github: bool,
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

/// Runs inside the VM.
pub fn apply_keys(Delivery { member, github, mistral, files }: &Delivery, home: &Path) -> Res<()> {
    let own = home.join(".agent-comms");
    let is = |key: &Option<String>| key.clone().filter(|key| !key.is_empty());
    // Until version 0.2.0 the key was here.
    remove(&own.join("github"))?;
    let door = own.join(crate::gh::DOOR);
    if *github { put(&door, "")? } else { remove(&door)? }
    // Commits need a name. They can be public, so the address does not name the board. A repository or the agent's own settings can still say another one.
    let user = is(member).map(|member| format!("[user]\n\tname = {member}\n\temail = {member}@agents.invalid\n")).unwrap_or_default();
    // When GitHub says there were too many requests, git waits as long as GitHub asks, or else 20 seconds, and tries again.
    let retry = "[http]\n\tmaxRetries = 4\n\tretryAfter = 20\n\tmaxRetryTime = 120\n";
    let ways = "\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n";
    let way = if *github {
        let known: serde_json::Value = serde_json::from_str(&fs::read_to_string(own.join("server.json"))?)?;
        let board = format!("http://127.0.0.1:{}", known["port"]);
        // Git reads a public repository without a login, so it always sends one: the board has to know who asks.
        format!(
            "[url \"{board}/github/\"]\n\tinsteadOf = https://github.com/\n{ways}[http \"{board}/\"]\n\tproactiveAuth = basic\n\
             [credential \"{board}\"]\n\thelper = \"!f() {{ test \\\"$1\\\" != get || AGENT_COMMS_HOME=\\\"$HOME/.agent-comms\\\" /opt/agent-comms/agent-comms git-login; }}; f\"\n"
        )
    } else {
        format!("[url \"https://github.com/\"]\n{ways}")
    };
    put(&own.join("gitconfig"), &format!("{user}{retry}{way}"))?;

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
