//! Makes the disk that every VM starts from: downloads Ubuntu, checks it, and writes it as a disk that Hyper-V can read: src/base-disk.ts.

use crate::error::{Error, Res};
use flate2::read::DeflateDecoder;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const FROM: &str = "https://cloud-images.ubuntu.com/noble/current/";
const IMAGE: &str = "noble-server-cloudimg-amd64.img";
const MB: u64 = 1024 * 1024;

fn fail<T>(words: impl Into<String>) -> Res<T> {
    Err(Error::Other(words.into()))
}

/// The last 512 bytes of a VHD of a fixed size say what it is. The disk itself comes before them as it is.
pub fn vhd_footer(size: u64) -> [u8; 512] {
    let mut footer = [0; 512];
    let mut put = |at: usize, bytes: &[u8]| footer[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, b"conectix");
    put(8, &2u32.to_be_bytes());
    put(12, &0x10000u32.to_be_bytes());
    put(16, &[0xff; 8]);
    put(28, b"agcm");
    put(32, &0x10000u32.to_be_bytes());
    put(36, b"Wi2k");
    put(40, &size.to_be_bytes());
    put(48, &size.to_be_bytes());
    // Cylinders, heads and sectors, as the VHD format counts them.
    let sectors = (size / 512).min(65535 * 16 * 255);
    let (mut per_track, mut heads, mut tracks);
    if sectors >= 65535 * 16 * 63 {
        (per_track, heads, tracks) = (255, 16, sectors / 255);
    } else {
        (per_track, tracks) = (17, sectors / 17);
        heads = tracks.div_ceil(1024).max(4);
        if tracks >= heads * 1024 || heads > 16 {
            (per_track, heads, tracks) = (31, 16, sectors / 31);
        }
        if tracks >= heads * 1024 {
            (per_track, heads, tracks) = (63, 16, sectors / 63);
        }
    }
    put(56, &((tracks / heads) as u16).to_be_bytes());
    put(58, &[heads as u8, per_track as u8]);
    put(60, &2u32.to_be_bytes());
    put(68, &Sha256::digest(format!("agent-comms {size}"))[..16]);
    let sum: u32 = footer.iter().map(|byte| u32::from(*byte)).sum();
    footer[64..68].copy_from_slice(&(!sum).to_be_bytes());
    footer
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap())
}
fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_be_bytes(bytes[at..at + 8].try_into().unwrap())
}
/// Writes a qcow2 image, the format in which Ubuntu gives it, as a VHD.
pub fn to_vhd(image: &Path, disk: &Path) -> Res<()> {
    let mut from = File::open(image)?;
    let mut to = File::create(disk)?;
    let mut read = |at: u64, length: usize, exact: bool| -> Res<Vec<u8>> {
        from.seek(SeekFrom::Start(at))?;
        let mut bytes = Vec::with_capacity(length);
        (&mut from).take(length as u64).read_to_end(&mut bytes)?;
        if exact && bytes.len() != length {
            return fail("The image is cut off.");
        }
        bytes.resize(length, 0);
        Ok(bytes)
    };
    let head = read(0, 112, false)?;
    if u32_at(&head, 0) != 0x5146_49fb {
        return fail("This is not a qcow2 image.");
    }
    let version = u32_at(&head, 4);
    let packed = if version >= 3 && u32_at(&head, 100) > 104 { head[104] } else { 0 };
    let bits = u32_at(&head, 20);
    // Other files that belong to it, encryption, and what a newer format may bring. The format knows clusters of 512 bytes to 2 MB.
    if version > 3 || u64_at(&head, 8) != 0 || u32_at(&head, 32) != 0 || packed != 0 || (version >= 3 && u64_at(&head, 72) != 0) || !(9..=21).contains(&bits) {
        return fail("This image uses something that the board cannot read.");
    }
    let cluster = 1u64 << bits;
    let size = u64_at(&head, 24);
    let whole = size.div_ceil(MB) * MB;
    to.set_len(whole)?;
    let place = |entry: u64| entry & 0x00ff_ffff_ffff_fe00;
    let first = read(u64_at(&head, 40), u32_at(&head, 36) as usize * 8, true)?;
    let each = cluster / 8;
    for (i, entry) in (0u64..).zip(first.chunks_exact(8)) {
        let table = place(u64_at(entry, 0));
        if table == 0 {
            continue;
        }
        let second = read(table, cluster as usize, true)?;
        for (j, entry) in (0u64..).zip(second.chunks_exact(8)) {
            let entry = u64_at(entry, 0);
            let at = (i * each + j) * cluster;
            if entry == 0 || at >= size {
                continue;
            }
            let bytes = if entry & (1 << 62) != 0 {
                let split = 62 - (bits - 8);
                let start = entry & ((1 << split) - 1);
                let sectors = ((entry & ((1 << 62) - 1)) >> split) + 1;
                let packed = read(start, (sectors * 512 - start % 512) as usize, false)?;
                let mut bytes = Vec::with_capacity(cluster as usize);
                let whole = DeflateDecoder::new(packed.as_slice()).take(cluster + 1).read_to_end(&mut bytes);
                if whole.is_err() || bytes.len() as u64 != cluster {
                    return fail("A part of the image cannot be unpacked.");
                }
                bytes
            } else {
                // A part that was marked as empty, or that was never written.
                if entry & 1 != 0 || place(entry) == 0 {
                    continue;
                }
                read(place(entry), cluster as usize, true)?
            };
            to.seek(SeekFrom::Start(at))?;
            to.write_all(&bytes[..cluster.min(size - at) as usize])?;
        }
    }
    to.seek(SeekFrom::Start(whole))?;
    to.write_all(&vhd_footer(whole))?;
    Ok(to.sync_all()?)
}

/// Asks for something that can be too big for the memory, so `http.rs` is not for it.
fn get(address: &str) -> Res<ureq::http::Response<ureq::Body>> {
    let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
    let answer = agent.get(address).call().map_err(|error| Error::Other(error.to_string()))?;
    if !answer.status().is_success() {
        return fail(format!("{address} answered {}.", answer.status().as_u16()));
    }
    Ok(answer)
}
fn sha256(file: &Path) -> Res<String> {
    let (mut from, mut hash, mut part) = (File::open(file)?, Sha256::new(), vec![0; 1 << 20]);
    loop {
        match from.read(&mut part)? {
            0 => return Ok(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()),
            n => hash.update(&part[..n]),
        }
    }
}
fn with(file: &Path, end: &str) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(end);
    name.into()
}

/// Downloads Ubuntu into a folder, unless the newest is there, and checks it.
pub fn download(folder: &Path) -> Res<PathBuf> {
    fs::create_dir_all(folder)?;
    let image = folder.join(IMAGE);
    let list = get(&format!("{FROM}SHA256SUMS"))?.body_mut().read_to_string().map_err(|error| Error::Other(error.to_string()))?;
    let Some(wanted) = list.split('\n').find(|line| line.ends_with(&format!("*{IMAGE}"))).and_then(|line| line.get(..64)) else { return fail("Ubuntu's list of checksums does not name the image.") };
    if !image.exists() || sha256(&image)? != wanted {
        let mut answer = get(&format!("{FROM}{IMAGE}"))?;
        let all: u64 = answer.headers().get("content-length").and_then(|value| value.to_str().ok()?.parse().ok()).unwrap_or(0);
        println!("Downloading Ubuntu 24.04{}...", if all > 0 { format!(", {} MB", (all + MB / 2) / MB) } else { String::new() });
        let part = with(&image, ".part");
        let mut to = File::create(&part)?;
        std::io::copy(&mut answer.body_mut().as_reader(), &mut to)?;
        to.sync_all()?;
        drop(to);
        if sha256(&part)? != wanted {
            fs::remove_file(&part)?;
            return fail("The download does not match Ubuntu's checksum. Try again.");
        }
        fs::rename(&part, &image)?;
    }
    Ok(image)
}

/// `Set up VMs.cmd` runs this once.
pub fn make(folder: &Path) -> Res<()> {
    let disk = folder.join("noble-base.vhd");
    if folder.join("noble-base.vhdx").exists() {
        println!("The disk for the VMs is already there.");
        return Ok(());
    }
    let image = download(folder)?;
    println!("Making the disk...");
    let part = with(&disk, ".part");
    to_vhd(&image, &part)?;
    fs::rename(&part, &disk)?;
    println!("Ready: {}, {} MB", disk.display(), (fs::metadata(&disk)?.len() + MB / 2) / MB);
    Ok(())
}
