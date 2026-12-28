import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { LEADER } from "./board.ts";
import type { Board } from "./board.ts";
import { BoardError } from "./error.ts";
import { HOME } from "./home.ts";
import { hyperV } from "./hyperv.ts";
import { kvm } from "./kvm.ts";
import type { Machines } from "./server.ts";
import type { ViewerHost, ViewerWatch } from "./viewer.ts";
import { design, freeNumber } from "./vm-design.ts";
import type { Design } from "./vm-design.ts";

const KEYS = join(HOME, "vms");
const run = promisify(execFile);
/** A graphics card of this PC that VMs can share. Memory is in GB, or null when nobody knows it. */
export type Card = { id: string; name: string; memory: number | null };
/** What the 3D machine is made of. `iso` and `share`, in percent of the card's memory, are for Windows only. */
export type ViewerOrder = { name: string; number: number; sshKey: string; card: string; iso?: string; share?: number };
/** Whatever makes the VMs of this board. The board itself only needs their address, and talks to them over SSH. */
export type VmHost = {
  /** Whether it is ready to make VMs here. */
  installed(): boolean;
  /** Whether it must be updated before it can make, change or delete VMs. */
  outdated(): boolean;
  update(): Promise<void>;
  /** How many more VMs fit. */
  room(): number;
  /** Makes a VM and starts it. It hands back the identity of the VM, so that the first contact is already checked. */
  add(vm: { name: string; number: number; sshKey: string } & Sizes): Promise<{ address: string; hostKey: string }>;
  change(name: string, sizes: Sizes): Promise<unknown>;
  start(name: string): Promise<unknown>;
  stop(name: string): Promise<unknown>;
  delete(name: string): Promise<unknown>;
  /** The machine with a graphics card that all agents share. It starts, stops and goes like any other VM. */
  viewer: {
    system: "windows" | "linux";
    /** The cards that it could share. */
    cards(): Promise<Card[]>;
    /** Makes and starts it. The board installs its browser afterwards, over SSH: vm/viewer.ps1 or vm/viewer.sh. */
    add(order: ViewerOrder): Promise<{ address: string; hostKey: string }>;
    driver?: ViewerHost["driver"];
  };
};
export type Sizes = Omit<Design, "programs">;

/** The key that opens the VMs. Only this account may read it, or SSH refuses to use it. */
async function sshKey(): Promise<string> {
  const file = join(KEYS, "id_ed25519");
  if (!existsSync(file)) {
    mkdirSync(KEYS, { recursive: true });
    if (process.platform !== "win32") chmodSync(KEYS, 0o700);
    else await run("icacls", [KEYS, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:(OI)(CI)F`, "SYSTEM:(OI)(CI)F"], { windowsHide: true });
    await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "agent-comms", "-f", file], { windowsHide: true });
  }
  return readFileSync(`${file}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ");
}

/** Something that is being done to a VM, so the page can show it from the first moment. A failed "add" or "change" stays until it is dismissed. */
export type Job = { id: number; action: string; name: string | null; since: number; error: string | null; /** Who moves into a new one. */ seat: string | null };

/** What makes the VMs on this PC. */
export const vmHost: VmHost = process.platform === "linux" ? kvm : hyperV;
/** The next VM may get this address, and it has another identity. */
function forget(address: string): void {
  const hosts = join(KEYS, "known_hosts");
  if (existsSync(hosts)) writeFileSync(hosts, readFileSync(hosts, "utf8").split("\n").filter((line) => !line.startsWith(`${address} `)).join("\n"));
}

/** Adds, changes, starts, stops and deletes VMs, one at a time, and shows how far each one is. */
export function machines(board: Board, host: VmHost = vmHost, threeD: ViewerWatch | null = null, /** Whether this agent is in the middle of a turn. */ atWork: (seat: string) => boolean = () => false): Machines {
  let last: Promise<unknown> = Promise.resolve();
  let jobs: Job[] = [];
  let count = 0;
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of listeners) listener(); };
  const drop = (id: number) => { jobs = jobs.filter((job) => job.id !== id); tell(); };
  /** What was asked, so that it can be tried again without asking for it again. */
  const asked = new Map<number, Record<string, unknown>>();
  /** Makes a VM with a free number, and remembers its identity. Another board on this PC may have a number already. */
  async function make(add: (number: number, key: string) => Promise<{ address: string; hostKey: string }>): Promise<string> {
    const used = [...board.vms().map((one) => one.address), ...(threeD?.machine() ? [threeD.machine()!.address] : [])];
    for (;;) {
      const number = freeNumber(used);
      try {
        const { address, hostKey } = await add(number, await sshKey());
        forget(address);
        appendFileSync(join(KEYS, "known_hosts"), `${address} ${hostKey}\n`);
        return address;
      } catch (error) {
        if (!/^The number \d+ is taken/.test((error as Error).message)) throw error;
        used.push(`10.87.0.${number}`);
      }
    }
  }
  /** One thing at a time, so two new VMs never get the same number. */
  function queue<T>(job: Job, input: Record<string, unknown>, keepError: boolean, work: () => Promise<T>): Promise<T> {
    asked.set(job.id, input);
    for (const id of asked.keys()) if (!jobs.some((one) => one.id === id) && id !== job.id) asked.delete(id);
    jobs = [...jobs, job];
    tell();
    const mine = last.then(work);
    last = mine.then(() => drop(job.id), (error: Error) => {
      if (!keepError) return drop(job.id);
      job.error = error.message;
      tell();
    });
    return mine;
  }
  /** The one machine with a graphics card. Nobody lives in it, so it is not among the VMs of the board. */
  async function threeDAct(action: string, input: Record<string, unknown>): Promise<unknown> {
    if (!threeD) throw new BoardError("This board cannot make a 3D machine.");
    const now = threeD.machine();
    const job: Job = { id: ++count, action, name: null, since: board.now(), error: null, seat: null };
    if (action === "add-3d") {
      if (now) throw new BoardError("There is a 3D machine already.");
      if (jobs.some((other) => other.action === action && !other.error)) throw new BoardError("The 3D machine is being made already.");
      if (host.outdated()) throw new BoardError("Update the VM helper first. The button is on the VMs page.");
      const { system } = host.viewer;
      const card = (await host.viewer.cards()).find((one) => one.id === input.card);
      if (!card) throw new BoardError("Choose a graphics card of this PC.");
      // Windows puts quotes around a path that somebody copied.
      const iso = String(input.iso ?? "").trim().replace(/^"(.*)"$/, "$1");
      const share = Number(input.share);
      if (system === "windows") {
        if (!/^[a-z]:\\.+\.iso$/i.test(iso)) throw new BoardError("Give the whole path of a Windows ISO on this PC, such as D:\\Windows.iso.");
        if (!existsSync(iso)) throw new BoardError(`There is no file ${iso}.`);
        if (!Number.isInteger(share) || share < 5 || share > 75) throw new BoardError("Share 5 to 75 percent of the graphics memory.");
      }
      jobs = jobs.filter((other) => other.action !== action);
      // What was asked is fine. The rest takes minutes, and the page shows how it goes.
      queue(job, input, true, async () => {
        const vm = board.nameForVm(null, "agent-3d");
        const address = await make((number, key) => host.viewer.add({ name: vm, number, sshKey: key, card: card.id, ...(system === "windows" ? { iso: iso[0]!.toUpperCase() + iso.slice(1), share } : {}) }));
        const part = system === "windows" && card.memory ? `about ${Math.round((card.memory * share) / 10) / 10} GB of the ${card.name}` : `a share of the ${card.name}`;
        threeD.set({ vm, address, system, card: card.id, about: `${system === "windows" ? "Windows" : "Ubuntu"}, ${system === "windows" ? "" : "up to "}8 GB of memory, ${part}` });
        board.log("leader", "vm.add", { vm });
      }).catch(() => {});
      return { making: true };
    }
    if (!now?.vm) throw new BoardError("The board did not make this machine, so it cannot do that.");
    const { vm, address } = now;
    if (!["start-3d", "stop-3d", "delete-3d"].includes(action)) throw new BoardError("The 3D machine can be added, started, stopped or deleted.");
    if (action === "delete-3d" && host.outdated()) throw new BoardError("Update the VM helper first. The button is on the VMs page.");
    if (jobs.some((other) => other.action.endsWith("-3d") && !other.error)) throw new BoardError("Wait until the 3D machine is done with the last thing.");
    // Otherwise the board would start it again at once.
    if (action !== "start-3d") threeD.set({ ...now, off: true });
    return queue(job, input, false, async () => {
      if (action === "start-3d") threeD.set({ ...now, off: false });
      else if (action === "stop-3d") await host.stop(vm);
      else {
        await host.delete(vm);
        forget(address);
        threeD.set(null);
      }
      board.log("leader", `vm.${action.replace("-3d", "")}`, { vm });
      return { vm };
    });
  }
  return {
    installed: () => host.installed(),
    outdated: () => host.installed() && host.outdated(),
    jobs: () => jobs,
    room: () => host.room() - jobs.filter((job) => job.action.startsWith("add") && !job.error).length,
    again(id) {
      const input = asked.get(id);
      if (!input || !jobs.some((job) => job.id === id && job.error)) throw new BoardError("That is gone. Make a new VM.");
      return input;
    },
    onChange: (listener) => void listeners.add(listener),
    due() {
      for (const [name, input] of Object.entries(board.vmLater())) {
        const vm = board.vms().find((one) => one.name === name);
        if (!vm) board.keepVmLater(name, null);
        else if (!jobs.some((job) => job.name === name && !job.error) && !(vm.seat && atWork(vm.seat))) this.act({ ...input, now: true }).catch(() => {});
      }
    },
    async act(input) {
      const { action, name, id } = input;
      if (action === "dismiss") return drop(Number(id));
      if (!host.installed()) throw new BoardError("The helper for VMs is not installed.");
      if (action === "update-helper") return host.update().finally(tell);
      if (action === "cards") return { system: host.viewer.system, cards: await host.viewer.cards() };
      if (String(action).endsWith("-3d")) return threeDAct(String(action), input);
      const old = board.vms().find((vm) => vm.name === (action === "add" ? input.like : name));
      const now = old ?? board.usualDesign();
      const next = design(input, now);
      const { programs: _, ...sizes } = next;
      const hardware = (["processors", "memory", "dynamic", "disk"] as const).some((key) => next[key] !== now[key]);
      if (action === "add") board.nameForVm(name);
      else if (!old) throw new BoardError("There is no such VM.");
      if (host.outdated() && (action === "change" ? hardware : action === "add" || action === "delete")) throw new BoardError("Update the VM helper first. The button is on the VMs page.");
      if (input.usual === true) board.setUsualDesign(LEADER, next);
      // Programs are installed from inside, while the VM runs.
      if (action === "change" && !hardware) {
        board.keepVmLater(old!.name, null);
        return board.setDesign(LEADER, old!.name, next);
      }
      // A new size restarts the VM, so the agent in it ends its turn first, and begins no other one.
      if (action === "change") {
        board.keepVmLater(old!.name, { action, name, ...next });
        if (input.now !== true && old!.seat && atWork(old!.seat)) {
          tell();
          return { vm: old!.name, later: true };
        }
      }
      const job: Job = { id: ++count, action: String(action), name: action === "add" ? (name ? String(name) : null) : String(name), since: board.now(), error: null, seat: action === "add" && input.seat ? String(input.seat) : null };
      // A new try takes the place of the one that failed, not of one for somebody else.
      if (action === "add" || action === "change") jobs = jobs.filter((other) => !other.error || other.action !== action || (action === "change" ? other.name !== name : other.seat !== job.seat));
      return queue(job, input, action === "add" || action === "change", async () => {
        if (action === "add") {
          const vm = board.nameForVm(name, job.seat);
          job.name = vm;
          tell();
          const address = await make((number, key) => host.add({ name: vm, number, sshKey: key, ...sizes }));
          return board.addVm(LEADER, { name: vm, address, design: next });
        }
        const vm = old!;
        if (action === "change") {
          await host.change(vm.name, sizes).finally(() => board.keepVmLater(vm.name, null));
          board.setDesign(LEADER, vm.name, next);
          return { vm: vm.name };
        }
        if (action === "delete") {
          await host.delete(vm.name);
          forget(vm.address);
          return board.removeVm(LEADER, vm.name);
        }
        if (action !== "start" && action !== "stop") throw new BoardError("A VM can be added, changed, started, stopped or deleted.");
        await host[action](vm.name);
        board.log("leader", `vm.${action}`, { vm: vm.name });
        return { vm: vm.name };
      });
    },
  };
}
