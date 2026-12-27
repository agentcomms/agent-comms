//! test/base-disk.test.ts
mod common;
use agent_comms::base_disk::{to_vhd, vhd_footer};
use common::*;
use flate2::{Compression, write::DeflateEncoder};
use std::fs;
use std::io::Write;

#[test]
fn a_qcow2_image_becomes_a_vhd_with_the_same_content() {
    let folder = Folder::new("disk");
    let cluster = 65536;
    let filled = |words: &str| words.bytes().cycle().take(cluster).collect::<Vec<u8>>();
    let (size, l1, l2, plain, small) = (3 * 512 * 1024u64, cluster, 2 * cluster, 3 * cluster, 4 * cluster + 100);
    let mut pack = DeflateEncoder::new(Vec::new(), Compression::default());
    pack.write_all(&filled("packed ")).unwrap();
    let packed = pack.finish().unwrap();
    let mut image = vec![0; small + packed.len()];
    let mut put = |at: usize, bytes: &[u8]| image[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, &0x5146_49fbu32.to_be_bytes());
    put(4, &2u32.to_be_bytes());
    put(20, &16u32.to_be_bytes());
    put(24, &size.to_be_bytes());
    put(36, &1u32.to_be_bytes());
    put(40, &(l1 as u64).to_be_bytes());
    put(l1, &(1 << 63 | l2 as u64).to_be_bytes());
    put(l2, &(1 << 63 | plain as u64).to_be_bytes());
    let sectors = (small % 512 + packed.len()).div_ceil(512) as u64 - 1;
    put(l2 + 2 * 8, &(1 << 62 | sectors << 54 | small as u64).to_be_bytes());
    put(plain, &filled("plain "));
    put(small, &packed);
    fs::write(folder.join("a.img"), &image).unwrap();
    to_vhd(&folder.join("a.img"), &folder.join("a.vhd")).unwrap();

    let disk = fs::read(folder.join("a.vhd")).unwrap();
    // Hyper-V wants whole megabytes.
    assert_eq!(disk.len(), 2 * 1024 * 1024 + 512);
    assert!(disk[..cluster] == filled("plain "));
    assert!(disk[cluster..2 * cluster].iter().all(|byte| *byte == 0));
    assert!(disk[2 * cluster..3 * cluster] == filled("packed "));
    assert!(disk[3 * cluster..disk.len() - 512].iter().all(|byte| *byte == 0));
    assert!(disk[disk.len() - 512..] == vhd_footer(2 * 1024 * 1024));

    let refused = |at: usize, with: u8, words: &str| {
        let mut other = image.clone();
        other[at] = with;
        fs::write(folder.join("b.img"), other).unwrap();
        throws(to_vhd(&folder.join("b.img"), &folder.join("b.vhd")), words);
    };
    refused(15, 1, "cannot read");
    refused(0, 0, "not a qcow2 image");
    refused(small + 1, 0xff, "cannot be unpacked");
    fs::write(folder.join("b.img"), &image[..plain]).unwrap();
    throws(to_vhd(&folder.join("b.img"), &folder.join("b.vhd")), "cut off");
}

/// Both must say the same about a disk, or Windows does not take it.
#[test]
fn the_end_of_a_disk_is_that_of_the_typescript() {
    let mb = 1024 * 1024;
    let sizes = [2 * mb, 100 * mb, 600 * mb, 3584 * mb, 60 * 1024 * mb, 200 * 1024 * mb, 3 * 1024 * 1024 * mb];
    let script = format!("import {{ vhdFooter }} from {:?}; for (const size of {sizes:?}) console.log(vhdFooter(size).toString('hex'));", module("base-disk.ts"));
    let ours: Vec<String> = sizes.iter().map(|size| vhd_footer(*size).iter().map(|byte| format!("{byte:02x}")).collect()).collect();
    assert_eq!(node(&script).lines().collect::<Vec<_>>(), ours);
}
