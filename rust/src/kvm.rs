//! Makes the VMs with KVM on a Linux PC, through libvirt: src/kvm.ts. Its group may do that without root.

use crate::base_disk::download;
use crate::error::{Error, Res};
use crate::js::{cut, slice, trim};
use crate::machines::{Card, Made, Order, Sizes, ViewerOrder, VmHost};
use crate::secret::random;
use crate::vm_design::KEEP_FREE;
use crate::{exec, re, refuse};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use sysinfo::System;

const NOTE: &str = "Made by agent-comms";
/// The pool of disks, the network and its rules all have this name.
const NAME: &str = "agent-comms";
const POOL: &str = "/var/lib/libvirt/images/agent-comms";
const BASE: &str = "noble-base.qcow2";
const HOST: &str = "10.87.0.1";
const MOST: i64 = 10;
const GB: f64 = (1u64 << 30) as f64;
const LIBVIRT: [&str; 3] = ["-q", "-c", "qemu:///system"];
/// Nothing here has a limit in the TypeScript, and this one is only there so that nothing waits for ever.
const LONG: Duration = Duration::from_secs(3600);

fn run(program: &str, args: &[&str]) -> Res<String> {
    let mut command = exec::command(program);
    command.args(args);
    exec::run(command, None, LONG).map(|out| String::from_utf8_lossy(&out).into_owned()).map_err(|error| Error::Other(error.message))
}
fn virsh(args: &[&str]) -> Res<String> {
    let mut command = exec::command("virsh");
    command.args(LIBVIRT).args(args).env("LC_ALL", "C");
    match exec::run(command, None, LONG) {
        Ok(out) => Ok(trim(&String::from_utf8_lossy(&out)).to_string()),
        Err(error) => refuse!("{}", cut(&re!(r"(?m)^error: ").replace_all(trim(error.words()), ""), 400)),
    }
}
fn there(args: &[&str]) -> bool {
    virsh(args).is_ok()
}

/// A folder that only this account can open. It goes away with what is in it.
struct Folder(PathBuf);
impl Folder {
    fn new(parent: &Path, name: &str) -> Res<Self> {
        let end: String = random::<8>()?.iter().map(|byte| format!("{byte:02x}")).collect();
        let folder = parent.join(format!("{name}{end}"));
        #[allow(unused_mut)]
        let mut make = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut make, 0o700);
        make.create(&folder)?;
        Ok(Folder(folder))
    }
    /// Writes a file in it that only this account can read, and gives its path.
    fn file(&self, name: &str, text: &str) -> Res<String> {
        let file = self.0.join(name);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&file)?.write_all(text.as_bytes())?;
        Ok(file.to_string_lossy().into_owned())
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
/// Gives libvirt a definition, which it only takes from a file.
fn define(command: &str, xml: &str) -> Res<()> {
    let folder = Folder::new(&std::env::temp_dir(), "vm-")?;
    virsh(&[command, &folder.file("a.xml", xml)?]).map(drop)
}
fn id(uuid: &str) -> String {
    if uuid.is_empty() { String::new() } else { format!("<uuid>{uuid}</uuid>") }
}

/// What a VM may reach. This PC holds it to that from outside, so an agent cannot change it. This PC may open SSH to the
/// VM, and the VM gets names from it. Other devices at home, this PC's own services and other VMs are off limits. The internet is not.
pub fn rules(uuid: &str) -> String {
    let own = [("10.0.0.0", 8), ("172.16.0.0", 12), ("192.168.0.0", 16), ("169.254.0.0", 16), ("100.64.0.0", 10), ("127.0.0.0", 8), ("224.0.0.0", 4)]
        .map(|(address, mask)| format!("<rule action='drop' direction='out' priority='300'><all dstipaddr='{address}' dstipmask='{mask}'/></rule>"));
    format!(
        "<filter name='{NAME}' chain='root'>{}
<filterref filter='no-mac-spoofing'/><filterref filter='no-ip-spoofing'/><filterref filter='no-arp-spoofing'/>
<rule action='accept' direction='in' priority='100'><tcp srcipaddr='{HOST}' dstportstart='22'/></rule>
<rule action='accept' direction='out' priority='200'><udp dstipaddr='{HOST}' dstportstart='53'/></rule>
<rule action='accept' direction='out' priority='200'><tcp dstipaddr='{HOST}' dstportstart='53'/></rule>
{}
<rule action='accept' direction='out' priority='400'><all/></rule>
<rule action='drop' direction='inout' priority='500'><all/></rule>
<rule action='drop' direction='inout' priority='500'><all-ipv6/></rule>
</filter>",
        id(uuid),
        own.join("\n")
    )
}

fn mac(number: i64) -> String {
    format!("52:54:00:87:00:{number:02x}")
}
/// The virtual graphics card. What it draws goes to this card of the PC, and no window shows it.
fn graphics(card: &str) -> String {
    format!(
        "<graphics type='egl-headless'><gl rendernode='{card}'/></graphics>
<video><model type='virtio'><acceleration accel3d='yes'/></model></video>"
    )
}
/// The disks have their path here, because AppArmor on Ubuntu refuses those that are named by their pool. Memory that a VM does not use stays with this PC, unless its size is fixed.
pub fn machine(name: &str, number: i64, sizes: &Sizes, uuid: &str, card: &str) -> String {
    let Sizes { processors, memory, dynamic, .. } = sizes;
    format!(
        "<domain type='kvm'><name>{name}</name>{}<title>{NOTE}</title>
<memory unit='GiB'>{memory}</memory>{}
<vcpu>{processors}</vcpu><cputune><shares>512</shares></cputune>
<os><type arch='x86_64' machine='q35'>hvm</type><boot dev='hd'/></os><features><acpi/><apic/></features><cpu mode='host-passthrough'/>
<on_poweroff>destroy</on_poweroff><on_reboot>restart</on_reboot><on_crash>restart</on_crash>
<devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2' discard='unmap'/><source file='{POOL}/{name}.qcow2'/><target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='{POOL}/{name}.iso'/><target dev='sda' bus='sata'/><readonly/></disk>
<interface type='network'><mac address='{}'/><source network='{NAME}'/><model type='virtio'/><filterref filter='{NAME}'><parameter name='IP' value='10.87.0.{number}'/></filterref></interface>
<serial type='pty'/><console type='pty'/><rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>
{}<memballoon model='virtio' freePageReporting='on'/></devices></domain>",
        id(uuid),
        if *dynamic { "" } else { "<memoryBacking><allocation mode='immediate'/></memoryBacking>" },
        mac(number),
        if card.is_empty() { String::new() } else { format!("{}\n", graphics(card)) }
    )
}

/// The texts on the CD that tells a new VM who it is.
pub fn user_data(name: &str, ssh_key: &str, private: &str, open: &str) -> String {
    let private = trim(private).split('\n').map(|line| format!("    {line}")).collect::<Vec<_>>().join("\n");
    format!(
        "#cloud-config
hostname: {name}
ssh_pwauth: false
disable_root: true
users:
  - name: agent
    shell: /bin/bash
    lock_passwd: true
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - {ssh_key}
ssh_deletekeys: true
ssh_keys:
  ed25519_private: |
{private}
  ed25519_public: {open}
swap:
  filename: /swapfile
  size: 4294967296
"
    )
}
pub fn network_config(number: i64) -> String {
    format!(
        "version: 2
ethernets:
  one:
    match: {{ macaddress: \"{}\" }}
    addresses: [10.87.0.{number}/24]
    routes: [{{ to: default, via: {HOST} }}]
    nameservers: {{ addresses: [{HOST}] }}
",
        mac(number)
    )
}
fn first_two(key: &str) -> String {
    key.split(' ').take(2).collect::<Vec<_>>().join(" ")
}
/// Makes that CD. Gives its path and the identity of the VM.
fn seed(folder: &Folder, name: &str, number: i64, ssh_key: &str) -> Res<(String, String)> {
    // The VM's identity is made here, so the first contact is already checked.
    let key = folder.0.join("host");
    run("ssh-keygen", &["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", &key.to_string_lossy()])?;
    let open = trim(&fs::read_to_string(key.with_extension("pub"))?).to_string();
    let user = folder.file("user-data", &user_data(name, ssh_key, &fs::read_to_string(&key)?, &open))?;
    let network = folder.file("network-config", &network_config(number))?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |at| at.as_millis());
    let meta = folder.file("meta-data", &format!("instance-id: {name}-{now}\nlocal-hostname: {name}\n"))?;
    let iso = folder.0.join("seed.iso").to_string_lossy().into_owned();
    run("cloud-localds", &["--network-config", &network, &iso, &user, &meta])?;
    Ok((iso, first_two(&open)))
}

/// Our VMs, from the list with their state. The title says that a VM is one of them.
pub fn mine(list: &str) -> Vec<String> {
    list.split('\n').filter(|line| line.contains(NOTE)).filter_map(|line| line.split_whitespace().nth(1)).map(String::from).collect()
}
fn own(name: &str) -> Res<()> {
    if !mine(&virsh(&["list", "--all", "--title"])?).iter().any(|one| one == name) {
        refuse!("{name} is not a VM of agent-comms.");
    }
    Ok(())
}
/// What Linux could give to a new program now, compared with what is needed.
fn enough_memory(needed: i64) -> Res<()> {
    let free = System::new().map_or(0, |mut system| {
        system.refresh_memory();
        system.available_memory()
    }) as f64
        / GB;
    if free - (needed as f64) < KEEP_FREE as f64 {
        refuse!("Only {free:.1} GB of memory is free. This VM needs {needed} GB, and {KEEP_FREE} GB must stay free for this PC.");
    }
    Ok(())
}
fn off(name: &str) -> Res<bool> {
    Ok(virsh(&["domstate", name])? == "shut off")
}
fn stop(name: &str) -> Res<()> {
    if off(name)? {
        return Ok(());
    }
    virsh(&["shutdown", name])?;
    for _ in 0..60 {
        thread::sleep(Duration::from_secs(1));
        if off(name)? {
            return Ok(());
        }
    }
    virsh(&["destroy", name]).map(drop)
}
fn delete_disks(name: &str) {
    for disk in [format!("{name}.qcow2"), format!("{name}.iso")] {
        let _ = virsh(&["vol-delete", &disk, "--pool", NAME]);
    }
}
fn remove(name: &str) -> Res<()> {
    if !off(name)? {
        virsh(&["destroy", name])?;
    }
    virsh(&["undefine", name])?;
    delete_disks(name);
    Ok(())
}

const DRI: &str = "/dev/dri";
fn read(file: &str) -> String {
    fs::read(file).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default()
}
/// The name of a card, from what the kernel says about it and the list of all PCI devices, which most PCs have.
pub fn card_name(uevent: &str, list: &str) -> String {
    let one = |found: Option<regex::Captures>| found.map(|found| found[1].to_string());
    let driver = one(re!(r"(?m)^DRIVER=(.+)$").captures(uevent)).or_else(|| one(re!(r"(?m)^MODALIAS=platform:(.+)$").captures(uevent))).unwrap_or_else(|| "unknown driver".into());
    let small = uevent.to_lowercase();
    let Some((vendor, model)) = re!(r"(?m)^pci_id=(\w+):(\w+)$").captures(&small).map(|found| (found[1].to_string(), found[2].to_string())) else { return format!("Graphics card ({driver})") };
    let lines: Vec<&str> = list.split('\n').collect();
    let from = lines.iter().position(|line| line.starts_with(&format!("{vendor}  ")));
    let full = from.and_then(|from| {
        let mut inside = lines[from + 1..].iter().take_while(|line| line.starts_with(['\t', '#']));
        inside.find(|line| line.starts_with(&format!("\t{model}  "))).map(|line| trim(&line[7..]).to_string())
    });
    let maker = match (vendor.as_str(), from) {
        ("8086", _) => "Intel",
        ("10de", _) => "NVIDIA",
        ("1002", _) => "AMD",
        ("1af4", _) => "Virtual",
        (_, Some(from)) => trim(slice(lines[from], 6, usize::MAX)),
        _ => "Unknown",
    };
    // "AD102 [GeForce RTX 4090]": people know the part in brackets.
    let full = full.filter(|full| !full.is_empty());
    let known = full.as_ref().and_then(|full| one(re!(r"\[(.+)\]").captures(full)));
    format!("{maker} {} ({driver})", known.or(full).unwrap_or_else(|| "graphics card".into()))
}
fn cards() -> Res<Vec<Card>> {
    if !Path::new(DRI).exists() {
        return Ok(vec![]);
    }
    let list = Some(read("/usr/share/misc/pci.ids")).filter(|list| !list.is_empty()).unwrap_or_else(|| read("/usr/share/hwdata/pci.ids"));
    let mut nodes: Vec<String> = fs::read_dir(DRI)?.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).filter(|node| re!(r"^renderD\d+$").is_match(node)).collect();
    nodes.sort();
    Ok(nodes.into_iter().map(|node| Card { id: format!("{DRI}/{node}"), name: card_name(&read(&format!("/sys/class/drm/{node}/device/uevent")), &list), memory: None }).collect())
}

/// What a person can do about a card that QEMU could not open, or the message as it was. `group` owns the card, `user` runs QEMU.
pub fn card_problem(message: &str, card: &str, group: &str, user: &str) -> String {
    if re!(r"no drm render node|render node init").is_match(message) {
        return format!("VMs may not use {card}. Run this, then restart this PC: sudo usermod -aG {group} {user}");
    }
    if re!(r"(?i)egl-headless|libEGL|virgl|virtio-(vga|gpu)|3d accel|opengl").is_match(message) {
        let install = if user == "qemu" { "sudo dnf install qemu-ui-egl-headless qemu-device-display-virtio-vga-gl mesa-libEGL mesa-dri-drivers" } else { "sudo apt install qemu-system-modules-opengl libegl1 libgl1-mesa-dri" };
        return format!("QEMU cannot draw in 3D yet. Run this, then try again: {install}");
    }
    message.into()
}
#[cfg(unix)]
fn group_of(file: &str) -> Option<u32> {
    fs::metadata(file).ok().map(|file| std::os::unix::fs::MetadataExt::gid(&file))
}
#[cfg(not(unix))]
fn group_of(_: &str) -> Option<u32> {
    None
}
/// Starts a tiny VM without a disk on the card, for a moment. Only that shows whether it works: libvirt says that it can
/// do this also when the packages are missing, and it usually opens the card
/// for QEMU, so the groups of its user say nothing.
fn try_card(name: &str, card: &str) -> Res<()> {
    let xml = format!("<domain type='kvm'><name>{name}</name><memory unit='MiB'>128</memory><os><type arch='x86_64' machine='q35'>hvm</type></os><devices>{}</devices></domain>", graphics(card));
    if let Err(error) = define("create", &xml) {
        let groups = read("/etc/group");
        let named = group_of(card).and_then(|id| groups.split('\n').map(|line| line.split(':').collect::<Vec<_>>()).find(|one| one.len() > 2 && !one[0].is_empty() && one[2].parse() == Ok(id)).map(|one| one[0]));
        let user = if re!(r"(?m)^libvirt-qemu:").is_match(&read("/etc/passwd")) { "libvirt-qemu" } else { "qemu" };
        refuse!("{}", card_problem(&error.to_string(), card, named.unwrap_or("render"), user));
    }
    virsh(&["destroy", name]).map(drop)
}

fn create(Order { name, number, ssh_key, sizes }: &Order, card: &str) -> Res<Made> {
    if !re!(r"^[a-z][a-z0-9-]{0,14}$").is_match(name) {
        refuse!("Wrong name.");
    }
    if there(&["dominfo", name]) {
        refuse!("A VM named {name} already exists.");
    }
    if Kvm.room() <= 0 {
        refuse!("There are already {MOST} agent VMs.");
    }
    enough_memory(if sizes.dynamic { 2 } else { sizes.memory })?;
    // Several boards can have VMs on this PC, and each knows only its own.
    for other in mine(&virsh(&["list", "--all", "--title"])?) {
        if virsh(&["dumpxml", &other])?.contains(&mac(*number)) {
            refuse!("The number {number} is taken by another VM.");
        }
    }
    if !card.is_empty() {
        try_card(name, card)?;
    }
    let folder = Folder::new(&std::env::temp_dir(), "seed-")?;
    let mut disk = false;
    let mut build = || -> Res<Made> {
        let (iso, host_key) = seed(&folder, name, *number, ssh_key)?;
        virsh(&["vol-create-as", NAME, &format!("{name}.qcow2"), &format!("{}G", sizes.disk), "--format", "qcow2", "--backing-vol", BASE, "--backing-vol-format", "qcow2"])?;
        disk = true;
        virsh(&["vol-create-as", NAME, &format!("{name}.iso"), &fs::metadata(&iso)?.len().to_string(), "--format", "raw"])?;
        virsh(&["vol-upload", &format!("{name}.iso"), &iso, "--pool", NAME])?;
        define("define", &machine(name, *number, sizes, "", card))?;
        virsh(&["start", name])?;
        Ok(Made { address: format!("10.87.0.{number}"), host_key })
    };
    let made = build();
    if made.is_err() {
        // Take back only what was made above, so it can be tried again.
        if there(&["dominfo", name]) {
            remove(name)?;
        } else if disk {
            delete_disks(name);
        }
    }
    made
}

pub struct Kvm;
impl VmHost for Kvm {
    fn installed(&self) -> bool {
        cfg!(target_os = "linux") && Path::new(POOL).join(BASE).exists()
    }
    /// There is no separate helper here: what makes the VMs came with this board.
    fn outdated(&self) -> bool {
        false
    }
    fn update(&self) -> Res<()> {
        Ok(())
    }
    fn room(&self) -> i64 {
        let mut command = exec::command("virsh");
        command.args(LIBVIRT).args(["list", "--all", "--title"]);
        exec::run(command, None, Duration::from_secs(5)).map_or(0, |list| MOST - mine(&String::from_utf8_lossy(&list)).len() as i64)
    }
    fn add(&self, vm: &Order) -> Res<Made> {
        create(vm, "")
    }
    fn change(&self, name: &str, sizes: &Sizes) -> Res<()> {
        own(name)?;
        let now = virsh(&["dumpxml", name])?;
        let Some(number) = re!(r"<mac address='52:54:00:87:00:([0-9a-f]{2})'").captures(&now).and_then(|found| i64::from_str_radix(&found[1], 16).ok()) else { return Err(Error::Other(format!("The number of {name} is not in its definition."))) };
        let ran = !off(name)?;
        if ran {
            stop(name)?;
        }
        let resize = || -> Res<()> {
            let disk = format!("{name}.qcow2");
            let info = virsh(&["vol-info", &disk, "--pool", NAME, "--bytes"])?;
            // Without its size nothing is done to the disk.
            let Some(size) = re!(r"Capacity:\s+(\d+)").captures(&info).and_then(|found| found[1].parse::<f64>().ok()).map(|bytes| bytes / GB) else { return Err(Error::Other(format!("The size of the disk of {name} is not known."))) };
            if (sizes.disk as f64) < size {
                refuse!("A disk cannot get smaller.");
            }
            if sizes.disk as f64 > size {
                virsh(&["vol-resize", &disk, &format!("{}G", sizes.disk), "--pool", NAME])?;
            }
            let card = re!(r"<gl rendernode='([^']+)'").captures(&now).map(|found| found[1].to_string()).unwrap_or_default();
            define("define", &machine(name, number, sizes, &virsh(&["domuuid", name])?, &card))
        };
        let done = resize();
        if ran {
            virsh(&["start", name])?;
        }
        done
    }
    fn start(&self, name: &str) -> Res<()> {
        own(name)?;
        if !off(name)? {
            return Ok(());
        }
        enough_memory(2)?;
        virsh(&["start", name]).map(drop)
    }
    fn stop(&self, name: &str) -> Res<()> {
        own(name)?;
        stop(name)
    }
    fn delete(&self, name: &str) -> Res<()> {
        // Somebody may have removed it with another program.
        if !there(&["dominfo", name]) {
            return Ok(());
        }
        own(name)?;
        remove(name)
    }
    fn system(&self) -> &'static str {
        "linux"
    }
    fn cards(&self) -> Res<Vec<Card>> {
        cards()
    }
    fn add_viewer(&self, ViewerOrder { name, number, ssh_key, card, .. }: &ViewerOrder) -> Res<Made> {
        let all = cards()?;
        if all.is_empty() {
            refuse!("This PC has no graphics card that VMs can share. If it has one, its driver is missing. This shows it: ls /dev/dri");
        }
        if !all.iter().any(|one| one.id == *card) {
            refuse!("That graphics card is not there. Choose another one.");
        }
        create(&Order { name: name.clone(), number: *number, ssh_key: ssh_key.clone(), sizes: Sizes { processors: 4, memory: 8, dynamic: true, disk: 60 } }, card)
    }
}

/// Makes the network, its rules and the disk that every VM starts from. It can run again, to bring them up to date. `Set up VMs.sh` runs this once.
pub fn prepare() -> Res<()> {
    let fail = |words: String| Err(Error::Other(words));
    if !Path::new("/dev/kvm").exists() {
        return fail("This PC cannot run VMs. Turn on virtualization (VT-x or AMD-V) in its BIOS.".into());
    }
    for (tool, from) in [("virsh", "libvirt-clients"), ("cloud-localds", "cloud-image-utils"), ("ssh-keygen", "openssh-client")] {
        if run("sh", &["-c", &format!("command -v {tool}")]).is_err() {
            return fail(format!("{tool} is missing. It is in the package {from}."));
        }
    }
    virsh(&["version"])?;
    let old = virsh(&["nwfilter-dumpxml", NAME]).unwrap_or_default();
    define("nwfilter-define", &rules(re!(r"<uuid>(.+?)</uuid>").captures(&old).map_or("", |found| found.get(1).map_or("", |uuid| uuid.as_str()))))?;
    if !there(&["net-info", NAME]) {
        define("net-define", &format!("<network><name>{NAME}</name><forward mode='nat'/><bridge name='virbr-agents'/><ip address='{HOST}' netmask='255.255.255.0'/></network>"))?;
        virsh(&["net-autostart", NAME])?;
    }
    if !re!(r"(?m)^Active:\s+yes").is_match(&virsh(&["net-info", NAME])?) {
        virsh(&["net-start", NAME])?;
    }
    if !there(&["pool-info", NAME]) {
        virsh(&["pool-define-as", NAME, "dir", "--target", POOL])?;
        virsh(&["pool-build", NAME])?;
        virsh(&["pool-autostart", NAME])?;
    }
    if !re!(r"(?m)^State:\s+running").is_match(&virsh(&["pool-info", NAME])?) {
        virsh(&["pool-start", NAME])?;
    }
    if there(&["vol-info", BASE, "--pool", NAME]) {
        println!("Ready.");
        return Ok(());
    }
    let folder = Folder::new(&std::env::var_os("XDG_CACHE_HOME").map_or_else(std::env::temp_dir, PathBuf::from), "ubuntu-")?;
    let image = download(&folder.0)?;
    // Uploaded under another name first, so a disk that is only half there is never used.
    let new = format!("new-{BASE}");
    virsh(&["vol-create-as", NAME, &new, &fs::metadata(&image)?.len().to_string(), "--format", "raw"])?;
    let mut upload = exec::command("virsh");
    upload.args(LIBVIRT).args(["vol-upload", &new]).arg(&image).args(["--pool", NAME]);
    if !upload.status()?.success() {
        return fail("The disk could not be stored.".into());
    }
    virsh(&["pool-refresh", NAME])?;
    virsh(&["vol-clone", &new, BASE, "--pool", NAME])?;
    virsh(&["vol-delete", &new, "--pool", NAME])?;
    println!("Ready. Start the board with: agent-comms start");
    Ok(())
}
