//! Brings shared files into the folder of an agent and back: src/sync.ts.

use crate::error::{Error, Res};
use crate::files::{EVERYONE, clean_path};
use crate::home::{full, user_home};
use crate::js::Fields;
use crate::picture::hex;
use crate::re;
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize, Deserialize)]
struct Known {
    version: i64,
    hash: String,
}
type List = serde_json::Map<String, Value>;

fn hash(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}
/// The way from a folder to a file in it, with `/`. None when it is not in it.
fn inside(folder: &Path, file: &Path) -> Option<String> {
    let way = file.strip_prefix(folder).ok()?;
    Some(way.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"))
}
/// Shared files live here: in ~/src for an agent that works anywhere in it, so that every project uses the same copy, and otherwise in the folder the agent works in. Git ignores it.
fn root() -> PathBuf {
    let (here, src) = (std::env::current_dir().unwrap_or_default(), user_home().join("src"));
    let at = if here.starts_with(&src) { src } else { here };
    at.join(".board")
}
fn list_file() -> PathBuf {
    root().join(".versions.json")
}
fn known() -> Res<List> {
    if !list_file().exists() {
        return Ok(Map::new());
    }
    Ok(serde_json::from_str(&fs::read_to_string(list_file())?)?)
}
fn entry(list: &List, path: &str) -> Option<Known> {
    serde_json::from_value(list.get(path)?.clone()).ok()
}
fn remember(list: &List) -> Res<()> {
    fs::create_dir_all(root())?;
    fs::write(root().join(".gitignore"), "*\n")?;
    let mut words = Vec::new();
    let mut to = serde_json::Serializer::with_formatter(&mut words, serde_json::ser::PrettyFormatter::with_indent(b" "));
    list.serialize(&mut to)?;
    Ok(fs::write(list_file(), words)?)
}

/// The board files that are here, with their versions, so that the board can send the newer ones.
pub fn holding() -> Res<Value> {
    Ok(json!(known()?.into_iter().filter(|(path, _)| root().join(path).exists()).map(|(path, one)| (path, one["version"].clone())).collect::<Map<_, _>>()))
}

/// Writes the pulled files, but never over a local change that was not put on the board.
pub fn store(files: &Value) -> Res<Value> {
    let files = files.as_array().cloned().unwrap_or_default();
    let mut list = known()?;
    let mut kept = Vec::new();
    for file in &files {
        let path = clean_path(&file.words("path"))?;
        let target = root().join(&path);
        let data = BASE64_STANDARD.decode(file.words("base64")).map_err(|error| Error::Other(error.to_string()))?;
        let now = if target.exists() { Some(hash(&fs::read(&target)?)) } else { None };
        if now.as_ref().is_some_and(|now| *now != hash(&data) && entry(&list, &path).is_none_or(|known| known.hash != *now)) {
            kept.push(path);
            continue;
        }
        if let Some(folder) = target.parent() {
            fs::create_dir_all(folder)?;
        }
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, if path.contains("/bin/") { 0o755 } else { 0o644 });
        options.open(&target)?.write_all(&data)?;
        list.insert(path, json!({ "version": file["version"], "hash": hash(&data) }));
    }
    remember(&list)?;
    let mut out = json!({ "folder": root().to_string_lossy(), "files": files.iter().map(|f| f["path"].clone()).collect::<Vec<_>>() });
    if !kept.is_empty() {
        out["not_replaced"] = json!(kept);
        out["why"] = "You changed these here. Put them on the board, or delete your copy and pull again.".into();
    }
    if files.iter().any(|f| f.words("path").starts_with(&format!("{EVERYONE}/bin/"))) {
        out["tools"] = format!("Add {} to PATH.", root().join(EVERYONE).join("bin").to_string_lossy()).into();
    }
    Ok(out)
}

/// What to send for a local file: its board path and its bytes.
pub struct Prepared {
    pub path: String,
    pub base64: String,
}
impl Prepared {
    /// The version it was made from.
    pub fn base(&self, own: &str) -> Res<Option<i64>> {
        let path = re!("^~/").replace(&self.path, format!("agents/{own}/")).into_owned();
        Ok(entry(&known()?, &path).map(|known| known.version))
    }
}
pub fn prepare(file: &str, to: Option<&str>) -> Res<Prepared> {
    let whole = full(file);
    let path = match to {
        Some(to) => to.into(),
        None => inside(&root(), &whole).unwrap_or_else(|| format!("~/{}", whole.file_name().unwrap_or_default().to_string_lossy())),
    };
    Ok(Prepared { path, base64: BASE64_STANDARD.encode(fs::read(file)?) })
}
pub fn note_saved(path: &str, version: i64, file: &str) -> Res<()> {
    let mut list = known()?;
    list.insert(path.into(), json!({ "version": version, "hash": hash(&fs::read(file)?) }));
    remember(&list)
}
