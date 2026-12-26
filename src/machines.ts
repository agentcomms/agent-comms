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

/** Adds, changes, starts, stops and deletes VMs, one at a time, and shows how far each one is. */
export function machines(board: Board, host: VmHost = process.platform === "linux" ? kvm : hyperV): Machines {
  let last: Promise<unknown> = Promise.resolve();
  let jobs: Job[] = [];
  let count = 0;
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of listeners) listener(); };
  const drop = (id: number) => { jobs = jobs.filter((job) => job.id !== id); tell(); };
  /** What was asked, so that it can be tried again without asking for it again. */
  const asked = new Map<number, Record<string, unknown>>();
  return {
    installed: () => host.installed(),
    outdated: () => host.installed() && host.outdated(),
    jobs: () => jobs,
    room: () => host.room() - jobs.filter((job) => job.action === "add" && !job.error).length,
    again(id) {
      const input = asked.get(id);
      if (!input || !jobs.some((job) => job.id === id && job.error)) throw new BoardError("That is gone. Make a new VM.");
      return input;
    },
    onChange: (listener) => void listeners.add(listener),
    async act(input) {
      const { action, name, id } = input;
      if (action === "dismiss") return drop(Number(id));
      if (!host.installed()) throw new BoardError("The helper for VMs is not installed.");
      if (action === "update-helper") return host.update().finally(tell);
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
      if (action === "change" && !hardware) return board.setDesign(LEADER, old!.name, next);
      // One at a time, so two new VMs never get the same number.
      const job: Job = { id: ++count, action: String(action), name: action === "add" ? (name ? String(name) : null) : String(name), since: board.now(), error: null, seat: action === "add" && input.seat ? String(input.seat) : null };
      // A new try takes the place of the one that failed, not of one for somebody else.
      if (action === "add" || action === "change") jobs = jobs.filter((other) => !other.error || other.action !== action || (action === "change" ? other.name !== name : other.seat !== job.seat));
      asked.set(job.id, input);
      for (const id of asked.keys()) if (!jobs.some((one) => one.id === id) && id !== job.id) asked.delete(id);
      jobs = [...jobs, job];
      tell();
      const mine = last.then(async () => {
        if (action === "add") {
          const vm = board.nameForVm(name, job.seat);
          job.name = vm;
          tell();
          const used = board.vms().map((one) => one.address);
          const make = async (): Promise<{ address: string; hostKey: string }> => {
            const number = freeNumber(used);
            try {
              return await host.add({ name: vm, number, sshKey: await sshKey(), ...sizes });
            } catch (error) {
              // Another board on this PC has it.
              if (!/^The number \d+ is taken/.test((error as Error).message)) throw error;
              used.push(`10.87.0.${number}`);
              return make();
            }
          };
          const { address, hostKey } = await make();
          appendFileSync(join(KEYS, "known_hosts"), `${address} ${hostKey}\n`);
          return board.addVm(LEADER, { name: vm, address, design: next });
        }
        const vm = old!;
        if (action === "change") {
          await host.change(vm.name, sizes);
          board.setDesign(LEADER, vm.name, next);
          return { vm: vm.name };
        }
        if (action === "delete") {
          await host.delete(vm.name);
          // The next VM may get this address, and it has another identity.
          const hosts = join(KEYS, "known_hosts");
          if (existsSync(hosts)) writeFileSync(hosts, readFileSync(hosts, "utf8").split("\n").filter((line) => !line.startsWith(`${vm.address} `)).join("\n"));
          return board.removeVm(LEADER, vm.name);
        }
        if (action !== "start" && action !== "stop") throw new BoardError("A VM can be added, changed, started, stopped or deleted.");
        await host[action](vm.name);
        board.log("leader", `vm.${action}`, { vm: vm.name });
        return { vm: vm.name };
      });
      last = mine.then(() => drop(job.id), (error: Error) => {
        if (action !== "add" && action !== "change") return drop(job.id);
        job.error = error.message;
        tell();
      });
      return mine;
    },
  };
}
