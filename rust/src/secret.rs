//! Keeps the keys encrypted: src/secret.ts.
//!
//! Keys are encrypted with the Windows account of whoever runs the board. The database alone, or a copy of
//! it on another PC, does not give them away. Programs under the same Windows account can still read them.
//! On other systems a file beside the database takes the place of the account. Only its owner may read it.

use crate::error::{Error, Res};
use crate::exec;
use crate::home::home;
use crate::js::trim;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{Engine, prelude::BASE64_STANDARD};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::time::Duration;

fn dpapi(action: &str, input: &str) -> Res<String> {
    let script = format!(
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security
$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::{action}($data, $null, 'CurrentUser'))"
    );
    let mut command = exec::command("powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    // The key goes through stdin: a command line can be read by other programs.
    match exec::run(command, Some(input.as_bytes()), Duration::from_secs(20)) {
        Ok(out) => Ok(trim(&String::from_utf8_lossy(&out)).to_string()),
        Err(_) => Err(Error::Other(format!("Windows could not {} a key.", if action == "Protect" { "encrypt" } else { "decrypt" }))),
    }
}
pub fn random<const N: usize>() -> Res<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|error| Error::Other(error.to_string()))?;
    Ok(bytes)
}
fn file_key() -> Res<Aes256Gcm> {
    let file = home().join("secret.key");
    if !file.exists() {
        fs::create_dir_all(home())?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&file)?.write_all(&random::<32>()?)?;
    }
    Aes256Gcm::new_from_slice(&fs::read(file)?).map_err(|_| Error::Other("Invalid key length".into()))
}
/// Twelve bytes that are never used twice, sixteen that show whether it was changed, and the secret.
pub fn lock(value: &str) -> Res<String> {
    lock_with(&file_key()?, value)
}
pub fn unlock(sealed: &str) -> Res<String> {
    unlock_with(&file_key()?, sealed)
}
/// A key made of words that only the sender knows.
pub fn key_of(words: &str) -> Aes256Gcm {
    Aes256Gcm::new(&Sha256::digest(words))
}
pub fn lock_with(key: &Aes256Gcm, value: &str) -> Res<String> {
    let once = random::<12>()?;
    let mut hidden = key.encrypt(Nonce::from_slice(&once), value.as_bytes()).map_err(|error| Error::Other(error.to_string()))?;
    // This library puts the tag at the end, and Node gives it apart.
    let tag = hidden.split_off(hidden.len() - 16);
    Ok(BASE64_STANDARD.encode([&once[..], &tag, &hidden].concat()))
}
pub fn unlock_with(key: &Aes256Gcm, sealed: &str) -> Res<String> {
    let wrong = |_| Error::Other("Unsupported state or unable to authenticate data".into());
    let all = BASE64_STANDARD.decode(sealed).map_err(|error| Error::Other(error.to_string()))?;
    if all.len() < 28 {
        return Err(wrong(()));
    }
    let open = key.decrypt(Nonce::from_slice(&all[..12]), [&all[28..], &all[12..28]].concat().as_slice()).map_err(|_| wrong(()))?;
    Ok(String::from_utf8_lossy(&open).into_owned())
}

pub fn seal(value: &str) -> Res<String> {
    if cfg!(windows) { dpapi("Protect", &BASE64_STANDARD.encode(value)) } else { lock(value) }
}
pub fn unseal(sealed: &str) -> Res<String> {
    if !cfg!(windows) {
        return unlock(sealed);
    }
    let open = BASE64_STANDARD.decode(dpapi("Unprotect", sealed)?).map_err(|error| Error::Other(error.to_string()))?;
    Ok(String::from_utf8_lossy(&open).into_owned())
}
