//! Paths of shared files: src/files.ts.

use crate::error::Res;
use crate::js::{len, trim};
use crate::{re, refuse};

/// Everyone gets this folder. Only the leader and the coordinator write in it.
pub const EVERYONE: &str = "everyone";
pub const RULES_FILE: &str = "everyone/AGENTS.md";
pub const PACKAGES_FILE: &str = "everyone/packages.md";
pub const MAX_FILE: usize = 5_000_000;

/// A path inside the board's shared files. It must be safe to write on Windows and Linux.
pub fn clean_path(value: &str) -> Res<String> {
    let path = trim(value).replace('\\', "/");
    let path = path.trim_matches('/');
    let bad = |part: &str| {
        part.is_empty()
            || len(part) > 100
            || re!(r#"[\x00-\x1f<>:"|?*]"#).is_match(part)
            || re!(r"^[ ]|[ .]$").is_match(part)
            || re!(r"(?i)^(con|prn|aux|nul|com\d|lpt\d)(\.|$)").is_match(part)
    };
    if len(path) > 240 || path.split('/').count() > 10 || path.split('/').any(bad) {
        refuse!("Use a path such as design/colours.md, without \"..\" or special characters.");
    }
    Ok(path.to_string())
}

/// Whether a file is this path, or lies in this folder.
pub fn within(file: &str, path: &str) -> bool {
    let (a, b) = (file.to_lowercase(), path.to_lowercase());
    a == b || a.starts_with(&format!("{b}/"))
}
