//! Where the board keeps its things: src/home.ts.

use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 47600;

/// `resolve(path)`
pub fn full(path: impl AsRef<Path>) -> PathBuf {
    std::path::absolute(path.as_ref()).unwrap_or_else(|_| path.as_ref().into())
}
/// Where the database, the logins and the leader's key are kept. Without AGENT_COMMS_HOME, in the folder `data` beside this program.
pub fn home() -> PathBuf {
    match std::env::var_os("AGENT_COMMS_HOME") {
        Some(home) => full(PathBuf::from(home)),
        None => full(std::env::current_exe().ok().and_then(|exe| exe.parent().map(|folder| folder.join("data"))).unwrap_or_else(|| "data".into())),
    }
}
/// Written by the running server: { port, leaderKey }.
pub fn server_file() -> PathBuf {
    home().join("server.json")
}
/// The home folder of whoever runs this.
pub fn user_home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}
