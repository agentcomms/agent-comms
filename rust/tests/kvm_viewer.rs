//! test/kvm-viewer.test.ts. Its tests of look.ts stay there, because that runs in Node.
mod common;
use agent_comms::kvm::{Kvm, card_name, card_problem, machine, mine, network_config, user_data};
use agent_comms::machines::{Sizes, ViewerOrder, VmHost};
use common::*;

#[test]
fn only_the_3d_machine_gets_the_graphics_card_under_the_same_rules_as_every_vm() {
    let sizes = Sizes { processors: 4, memory: 8, dynamic: true, disk: 60 };
    let plain = machine("one", 26, &sizes, "", "");
    let xml = machine("one", 26, &sizes, "", "/dev/dri/renderD129");
    lacks(&plain, "graphics|video");
    matches(&xml, "<graphics type='egl-headless'><gl rendernode='/dev/dri/renderD129'/></graphics>");
    matches(&xml, "<video><model type='virtio'><acceleration accel3d='yes'/></model></video>");
    // Nothing else is different.
    let (from, to) = (xml.find("<graphics").unwrap(), xml.find("</video>\n").unwrap() + "</video>\n".len());
    assert_eq!(format!("{}{}", &xml[..from], &xml[to..]), plain);
}

#[test]
fn a_graphics_card_has_a_name_that_a_person_knows() {
    let list = "# list\n1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\t73ff  Navi 23 [Radeon RX 6600/6600 XT/6600M]\n\t\t1002 73ff  A board\n10de  NVIDIA Corporation\n\t2684  AD102 [GeForce RTX 4090]\n8086  Intel Corporation\n\t1912  HD Graphics 530\n\nC 03  Display controller\n";
    let pci = |driver: &str, id: &str| format!("DRIVER={driver}\nPCI_CLASS=30000\nPCI_ID={id}\nPCI_SLOT_NAME=0000:01:00.0\n");
    assert_eq!(card_name(&pci("amdgpu", "1002:73FF"), list), "AMD Radeon RX 6600/6600 XT/6600M (amdgpu)");
    assert_eq!(card_name(&pci("nvidia", "10DE:2684"), list), "NVIDIA GeForce RTX 4090 (nvidia)");
    assert_eq!(card_name(&pci("i915", "8086:1912"), list), "Intel HD Graphics 530 (i915)");
    // A card that is newer than the list, no list, and one that is not on the PCI bus.
    assert_eq!(card_name(&pci("i915", "8086:FFFF"), list), "Intel graphics card (i915)");
    assert_eq!(card_name(&pci("xe", "ABCD:0001"), ""), "Unknown graphics card (xe)");
    assert_eq!(card_name("MODALIAS=platform:vgem\n", list), "Graphics card (vgem)");
}

#[test]
fn what_qemu_says_about_a_card_becomes_something_to_do() {
    let says = |message: &str, user: &str| card_problem(message, "/dev/dri/renderD128", "render", user);
    let usual = "libvirt-qemu";
    matches(&says("internal error: process exited: egl: no drm render node available", usual), "sudo usermod -aG render libvirt-qemu$");
    matches(&says("Display 'egl-headless' is not available. Perhaps you want to install qemu-system-modules-opengl package?", usual), "sudo apt install qemu-system-modules-opengl ");
    matches(&says("Couldn't open libEGL.so.1: cannot open shared object file", usual), " libegl1 ");
    matches(&says("Display 'egl-headless' is not available.", "qemu"), "sudo dnf install ");
    assert_eq!(says("Cannot allocate memory", usual), "Cannot allocate memory");
}

#[test]
fn a_card_that_is_not_there_is_refused_before_anything_is_made() {
    throws(Kvm.add_viewer(&ViewerOrder { name: "agent-3d".into(), number: 200, ssh_key: "x".into(), card: "/dev/sda".into(), iso: None, share: None }), "graphics card");
}

#[test]
fn what_libvirt_and_a_new_vm_read_is_that_of_the_typescript() {
    // The two that the TypeScript gives away are compared whole.
    let script = format!(
        "import {{ machine, rules }} from {:?}; const all = [rules(), rules('u-1'), machine('one', 250, {{ processors: 2, memory: 4, dynamic: false, disk: 60 }}, 'u-2', '/dev/dri/renderD128')]; process.stdout.write(JSON.stringify(all));",
        module("kvm.ts")
    );
    let ours = [agent_comms::kvm::rules(""), agent_comms::kvm::rules("u-1"), machine("one", 250, &Sizes { processors: 2, memory: 4, dynamic: false, disk: 60 }, "u-2", "/dev/dri/renderD128")];
    eq!(serde_json::from_str::<serde_json::Value>(&node(&script)).unwrap(), ours);
    // The other two are texts in its source.
    let kvm = std::fs::read_to_string(source("kvm.ts")).unwrap().replace("\r\n", "\n");
    let text = |start: &str| kvm.split(start).nth(1).unwrap().split("\n`);").next().unwrap().to_string();
    let key = "${readFileSync(key, \"utf8\").trim().split(\"\\n\").map((line) => `    ${line}`).join(\"\\n\")}";
    let user = text("file(\"user-data\", `").replace(key, "    a\n    b").replace("${name}", "one").replace("${sshKey}", "ssh-ed25519 K").replace("${open}", "ssh-ed25519 O one");
    assert_eq!(user_data("one", "ssh-ed25519 K", "a\nb\n", "ssh-ed25519 O one"), format!("{user}\n"));
    let network = text("file(\"network-config\", `").replace("${mac(number)}", "52:54:00:87:00:1a").replace("${number}", "26").replace("${HOST}", "10.87.0.1");
    assert_eq!(network_config(26), format!("{network}\n"));
}

#[test]
fn only_the_vms_with_the_title_of_the_board_are_its_own() {
    let list = " Id   Name      State      Title\n 1    one       running    Made by agent-comms\n -    windows   shut off\n -    two       shut off   Made by agent-comms";
    assert_eq!(mine(list), ["one", "two"]);
}
