/** Makes the VMs with KVM on a Linux PC, through libvirt. Its group may do that without root. `Set up VMs.sh` runs this file once. */
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { download } from "./base-disk.ts";
import { BoardError } from "./error.ts";
import type { Sizes, VmHost } from "./machines.ts";
import { KEEP_FREE } from "./vm-design.ts";

const NOTE = "Made by agent-comms";
/** The pool of disks, the network and its rules all have this name. */
const NAME = "agent-comms";
const POOL = `/var/lib/libvirt/images/${NAME}`;
const BASE = "noble-base.qcow2";
const HOST = "10.87.0.1";
const MOST = 10;
const GB = 2 ** 30;
const run = promisify(execFile);
const LIBVIRT = ["-q", "-c", "qemu:///system"];
const virsh = async (...args: string[]): Promise<string> => {
  try {
    return (await run("virsh", [...LIBVIRT, ...args], { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 2 ** 24 })).stdout.trim();
  } catch (error) {
    throw new BoardError(String((error as { stderr?: string }).stderr || (error as Error).message).trim().replace(/^error: /gm, "").slice(0, 400));
  }
};
const there = (...args: string[]) => virsh(...args).then(() => true, () => false);

/** Gives libvirt a definition, which it only takes from a file. */
async function define(command: string, xml: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "vm-"));
  try {
    writeFileSync(join(folder, "a.xml"), xml);
    await virsh(command, join(folder, "a.xml"));
  } finally {
    rmSync(folder, { recursive: true });
  }
}

/**
 * What a VM may reach. This PC holds it to that from outside, so an agent cannot change it. This PC may open SSH to the
 * VM, and the VM gets names from it. Other devices at home, this PC's own services and other VMs are off limits. The internet is not.
 */
export function rules(uuid = ""): string {
  const own = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "127.0.0.0/8", "224.0.0.0/4"].map((range) => {
    const [address, mask] = range.split("/");
    return `<rule action='drop' direction='out' priority='300'><all dstipaddr='${address}' dstipmask='${mask}'/></rule>`;
  });
  return `<filter name='${NAME}' chain='root'>${uuid && `<uuid>${uuid}</uuid>`}
<filterref filter='no-mac-spoofing'/><filterref filter='no-ip-spoofing'/><filterref filter='no-arp-spoofing'/>
<rule action='accept' direction='in' priority='100'><tcp srcipaddr='${HOST}' dstportstart='22'/></rule>
<rule action='accept' direction='out' priority='200'><udp dstipaddr='${HOST}' dstportstart='53'/></rule>
<rule action='accept' direction='out' priority='200'><tcp dstipaddr='${HOST}' dstportstart='53'/></rule>
${own.join("\n")}
<rule action='accept' direction='out' priority='400'><all/></rule>
<rule action='drop' direction='inout' priority='500'><all/></rule>
<rule action='drop' direction='inout' priority='500'><all-ipv6/></rule>
</filter>`;
}

const mac = (number: number) => `52:54:00:87:00:${number.toString(16).padStart(2, "0")}`;
/** The disks have their path here, because AppArmor on Ubuntu refuses those that are named by their pool. Memory that a VM does not use stays with this PC, unless its size is fixed. */
export function machine(name: string, number: number, sizes: Sizes, uuid = ""): string {
  return `<domain type='kvm'><name>${name}</name>${uuid && `<uuid>${uuid}</uuid>`}<title>${NOTE}</title>
<memory unit='GiB'>${sizes.memory}</memory>${sizes.dynamic ? "" : "<memoryBacking><allocation mode='immediate'/></memoryBacking>"}
<vcpu>${sizes.processors}</vcpu><cputune><shares>512</shares></cputune>
<os><type arch='x86_64' machine='q35'>hvm</type><boot dev='hd'/></os><features><acpi/><apic/></features><cpu mode='host-passthrough'/>
<on_poweroff>destroy</on_poweroff><on_reboot>restart</on_reboot><on_crash>restart</on_crash>
<devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2' discard='unmap'/><source file='${POOL}/${name}.qcow2'/><target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='${POOL}/${name}.iso'/><target dev='sda' bus='sata'/><readonly/></disk>
<interface type='network'><mac address='${mac(number)}'/><source network='${NAME}'/><model type='virtio'/><filterref filter='${NAME}'><parameter name='IP' value='10.87.0.${number}'/></filterref></interface>
<serial type='pty'/><console type='pty'/><rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>
<memballoon model='virtio' freePageReporting='on'/></devices></domain>`;
}

/** The CD that tells a new VM who it is. */
async function seed(folder: string, name: string, number: number, sshKey: string): Promise<{ iso: string; hostKey: string }> {
  // The VM's identity is made here, so the first contact is already checked.
  const key = join(folder, "host");
  await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", key]);
  const open = readFileSync(`${key}.pub`, "utf8").trim();
  const file = (what: string, text: string) => (writeFileSync(join(folder, what), text, { mode: 0o600 }), join(folder, what));
  const user = file("user-data", `#cloud-config
hostname: ${name}
ssh_pwauth: false
disable_root: true
users:
  - name: agent
    shell: /bin/bash
    lock_passwd: true
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - ${sshKey}
ssh_deletekeys: true
ssh_keys:
  ed25519_private: |
${readFileSync(key, "utf8").trim().split("\n").map((line) => `    ${line}`).join("\n")}
  ed25519_public: ${open}
swap:
  filename: /swapfile
  size: 4294967296
`);
  const network = file("network-config", `version: 2
ethernets:
  one:
    match: { macaddress: "${mac(number)}" }
    addresses: [10.87.0.${number}/24]
    routes: [{ to: default, via: ${HOST} }]
    nameservers: { addresses: [${HOST}] }
`);
  const meta = file("meta-data", `instance-id: ${name}-${Date.now()}\nlocal-hostname: ${name}\n`);
  const iso = join(folder, "seed.iso");
  await run("cloud-localds", ["--network-config", network, iso, user, meta]);
  return { iso, hostKey: open.split(" ").slice(0, 2).join(" ") };
}

/** Our VMs, with their state. The title says that a VM is one of them. */
const mine = (list: string) => list.split("\n").filter((line) => line.includes(NOTE)).map((line) => line.trim().split(/\s+/)[1]!);
async function own(name: string): Promise<void> {
  if (!mine(await virsh("list", "--all", "--title")).includes(name)) throw new BoardError(`${name} is not a VM of agent-comms.`);
}
/** What Linux could give to a new program now. `freemem` counts that. */
function enoughMemory(needed: number): void {
  const free = freemem() / GB;
  if (free - needed < KEEP_FREE) throw new BoardError(`Only ${free.toFixed(1)} GB of memory is free. This VM needs ${needed} GB, and ${KEEP_FREE} GB must stay free for this PC.`);
}
const startMemory = (sizes: Sizes) => (sizes.dynamic ? 2 : sizes.memory);
const off = async (name: string) => (await virsh("domstate", name)) === "shut off";
async function stop(name: string): Promise<void> {
  if (await off(name)) return;
  await virsh("shutdown", name);
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (await off(name)) return;
  }
  await virsh("destroy", name);
}
async function remove(name: string): Promise<void> {
  if (!(await off(name))) await virsh("destroy", name);
  await virsh("undefine", name);
  for (const disk of [`${name}.qcow2`, `${name}.iso`]) await virsh("vol-delete", disk, "--pool", NAME).catch(() => {});
}

export const kvm: VmHost = {
  installed: () => process.platform === "linux" && existsSync(join(POOL, BASE)),
  // There is no separate helper here: what makes the VMs came with this board.
  outdated: () => false,
  update: async () => {},
  room: () => {
    try {
      return MOST - mine(execFileSync("virsh", [...LIBVIRT, "list", "--all", "--title"], { encoding: "utf8", timeout: 5000 })).length;
    } catch {
      return 0;
    }
  },
  async add({ name, number, sshKey, ...sizes }) {
    if (!/^[a-z][a-z0-9-]{0,14}$/.test(name)) throw new BoardError("Wrong name.");
    if (await there("dominfo", name)) throw new BoardError(`A VM named ${name} already exists.`);
    if (this.room() <= 0) throw new BoardError(`There are already ${MOST} agent VMs.`);
    enoughMemory(startMemory(sizes));
    // Several boards can have VMs on this PC, and each knows only its own.
    for (const other of mine(await virsh("list", "--all", "--title"))) {
      if ((await virsh("dumpxml", other)).includes(mac(number))) throw new BoardError(`The number ${number} is taken by another VM.`);
    }
    const folder = mkdtempSync(join(tmpdir(), "seed-"));
    let made = false;
    try {
      const { iso, hostKey } = await seed(folder, name, number, sshKey);
      await virsh("vol-create-as", NAME, `${name}.qcow2`, `${sizes.disk}G`, "--format", "qcow2", "--backing-vol", BASE, "--backing-vol-format", "qcow2");
      made = true;
      await virsh("vol-create-as", NAME, `${name}.iso`, String(statSync(iso).size), "--format", "raw");
      await virsh("vol-upload", `${name}.iso`, iso, "--pool", NAME);
      await define("define", machine(name, number, sizes));
      await virsh("start", name);
      return { address: `10.87.0.${number}`, hostKey };
    } catch (error) {
      // Take back only what was made above, so it can be tried again.
      if (await there("dominfo", name)) await remove(name);
      else if (made) for (const disk of [`${name}.qcow2`, `${name}.iso`]) await virsh("vol-delete", disk, "--pool", NAME).catch(() => {});
      throw error;
    } finally {
      rmSync(folder, { recursive: true });
    }
  },
  async change(name, sizes) {
    await own(name);
    const now = await virsh("dumpxml", name);
    const number = parseInt(/<mac address='52:54:00:87:00:([0-9a-f]{2})'/.exec(now)![1]!, 16);
    const ran = !(await off(name));
    if (ran) await stop(name);
    try {
      const size = Number(/Capacity:\s+(\d+)/.exec(await virsh("vol-info", `${name}.qcow2`, "--pool", NAME, "--bytes"))?.[1]) / GB;
      if (sizes.disk < size) throw new BoardError("A disk cannot get smaller.");
      if (sizes.disk > size) await virsh("vol-resize", `${name}.qcow2`, `${sizes.disk}G`, "--pool", NAME);
      await define("define", machine(name, number, sizes, await virsh("domuuid", name)));
    } finally {
      if (ran) await virsh("start", name);
    }
  },
  async start(name) {
    await own(name);
    if (!(await off(name))) return;
    enoughMemory(2);
    await virsh("start", name);
  },
  async stop(name) {
    await own(name);
    await stop(name);
  },
  async delete(name) {
    // Somebody may have removed it with another program.
    if (!(await there("dominfo", name))) return;
    await own(name);
    await remove(name);
  },
};

/** Makes the network, its rules and the disk that every VM starts from. It can run again, to bring them up to date. */
async function prepare(): Promise<void> {
  if (!existsSync("/dev/kvm")) throw new Error("This PC cannot run VMs. Turn on virtualization (VT-x or AMD-V) in its BIOS.");
  for (const [tool, from] of [["virsh", "libvirt-clients"], ["cloud-localds", "cloud-image-utils"], ["ssh-keygen", "openssh-client"]]) {
    if (!(await run("sh", ["-c", `command -v ${tool}`]).then(() => true, () => false))) throw new Error(`${tool} is missing. It is in the package ${from}.`);
  }
  await virsh("version");
  const old = /<uuid>(.+?)<\/uuid>/.exec(await virsh("nwfilter-dumpxml", NAME).catch(() => ""))?.[1];
  await define("nwfilter-define", rules(old));
  if (!(await there("net-info", NAME))) {
    await define("net-define", `<network><name>${NAME}</name><forward mode='nat'/><bridge name='virbr-agents'/><ip address='${HOST}' netmask='255.255.255.0'/></network>`);
    await virsh("net-autostart", NAME);
  }
  if (!/^Active:\s+yes/m.test(await virsh("net-info", NAME))) await virsh("net-start", NAME);
  if (!(await there("pool-info", NAME))) {
    await virsh("pool-define-as", NAME, "dir", "--target", POOL);
    await virsh("pool-build", NAME);
    await virsh("pool-autostart", NAME);
  }
  if (!/^State:\s+running/m.test(await virsh("pool-info", NAME))) await virsh("pool-start", NAME);
  if (await there("vol-info", BASE, "--pool", NAME)) return console.log("Ready.");
  const folder = mkdtempSync(join(process.env.XDG_CACHE_HOME ?? tmpdir(), "ubuntu-"));
  try {
    const image = await download(folder);
    // Uploaded under another name first, so a disk that is only half there is never used.
    await virsh("vol-create-as", NAME, `new-${BASE}`, String(statSync(image).size), "--format", "raw");
    await new Promise<void>((resolve, reject) => spawn("virsh", [...LIBVIRT, "vol-upload", `new-${BASE}`, image, "--pool", NAME], { stdio: "inherit" }).on("close", (code) => (code ? reject(new Error("The disk could not be stored.")) : resolve())));
    await virsh("pool-refresh", NAME);
    await virsh("vol-clone", `new-${BASE}`, BASE, "--pool", NAME);
    await virsh("vol-delete", `new-${BASE}`, "--pool", NAME);
  } finally {
    rmSync(folder, { recursive: true });
  }
  console.log("Ready. Start the board with: npm start");
}

if (import.meta.main) await prepare().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
