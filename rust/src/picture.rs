//! Pictures of agents and of the leader: src/picture.ts.

use crate::error::{Error, Res};
use crate::http::Load;
use crate::js::{Fields, len, trim};
use crate::{re, refuse};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;

/// About 100 KB. The page makes every picture small before it sends it.
const LONGEST: usize = 140_000;

/// A picture is empty (its name decides the face), "face:WORD" for a drawn one, or a small image.
pub fn check_picture(picture: &str) -> Res<String> {
    if picture.is_empty() || re!(r"^face:[\w-]{1,60}$").is_match(picture) {
        return Ok(picture.into());
    }
    if !re!(r"^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$").is_match(picture) {
        refuse!("Choose a picture: PNG, JPEG, WebP or GIF.");
    }
    if len(picture) > LONGEST {
        refuse!("This picture is too big.");
    }
    Ok(picture.into())
}

/// The public picture of a GitHub account.
pub fn github_picture(input: &Value, load: &Load) -> Res<String> {
    let account = input.words("account");
    let name = trim(&account);
    let name = name.strip_prefix('@').unwrap_or(name);
    let name = name.strip_prefix("https://github.com/").unwrap_or(name);
    let name = name.strip_suffix('/').unwrap_or(name);
    if !re!(r"(?i)^[a-z\d](?:[a-z\d-]{0,38})$").is_match(name) {
        refuse!("Type your GitHub name, such as octocat.");
    }
    fetched("GitHub", &format!("https://github.com/{name}.png?size=160"), &format!("GitHub has no account named {name}."), load)
}

/// The picture that belongs to an email address at Gravatar. Only a hash of the address goes there, and nothing keeps it.
pub fn gravatar_picture(input: &Value, load: &Load) -> Res<String> {
    let address = trim(&input.words("email")).to_lowercase();
    if !re!(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").is_match(&address) {
        refuse!("Type your email address.");
    }
    fetched("Gravatar", &format!("https://gravatar.com/avatar/{}?s=160&d=404", hex(&Sha256::digest(&address))), "Gravatar has no picture for this email address.", load)
}
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn fetched(service: &str, url: &str, missing: &str, load: &Load) -> Res<String> {
    let answer = load(url, &vec![], Duration::from_secs(15)).map_err(|_| Error::Board(format!("{service} did not answer. Try again in a minute.")))?;
    if answer.status == 404 {
        refuse!("{missing}");
    }
    if !answer.ok() {
        refuse!("{service} answered {}. Try again in a minute.", answer.status);
    }
    let kind = answer.header("content-type").and_then(|kind| kind.split(';').next()).unwrap_or("");
    check_picture(&format!("data:{kind};base64,{}", BASE64_STANDARD.encode(&answer.body)))
}
