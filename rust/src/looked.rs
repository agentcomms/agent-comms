//! The pictures that agents looked at: src/looked.ts. Only the newest ones are kept, as files beside the database.

use crate::error::Res;
use crate::picture::hex;
use crate::{re, refuse};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;

/// One picture is at most this big.
pub const LARGEST: usize = 4_000_000;

pub struct Looked {
    folder: PathBuf,
    /// So many pictures, and so many bytes in all.
    most: usize,
    room: u64,
}
impl Looked {
    pub fn new(folder: PathBuf, most: usize, room: u64) -> Self {
        Looked { folder, most, room }
    }
    /// Keeps a picture and gives the line that stands for it in what the agent did.
    pub fn keep(&self, bytes: &[u8]) -> Res<String> {
        let kind = match bytes {
            [0x89, b'P', b'N', b'G', ..] => "png",
            [0xff, 0xd8, 0xff, ..] => "jpg",
            [b'G', b'I', b'F', b'8', ..] => "gif",
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
            _ => refuse!("This is not a picture."),
        };
        if bytes.len() > LARGEST {
            refuse!("This picture is too big.");
        }
        let name = format!("{}.{kind}", &hex(&Sha256::digest(bytes))[..32]);
        fs::create_dir_all(&self.folder)?;
        fs::write(self.folder.join(&name), bytes)?;
        self.tidy()?;
        Ok(format!("[picture {name}]"))
    }
    fn tidy(&self) -> Res<()> {
        let mut all: Vec<_> = fs::read_dir(&self.folder)?.flatten().filter_map(|one| one.metadata().ok().and_then(|about| Some((about.modified().ok()?, about.len(), one.path())))).collect();
        all.sort_by(|a, b| b.0.cmp(&a.0));
        let mut used = 0;
        for (at, (_, size, path)) in all.iter().enumerate() {
            used += size;
            if at >= self.most || (at > 0 && used > self.room) {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    }
    pub fn read(&self, name: &str) -> Res<Value> {
        if !re!(r"^[0-9a-f]{32}\.(png|jpg|gif|webp)$").is_match(name) {
            refuse!("This is not a picture that an agent looked at.");
        }
        match fs::read(self.folder.join(name)) {
            Ok(bytes) => Ok(json!({ "base64": BASE64_STANDARD.encode(bytes) })),
            Err(_) => refuse!("This picture is not kept any more."),
        }
    }
}
