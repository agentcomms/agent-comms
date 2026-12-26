import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { LEADER } from "./board.ts";
import type { Board } from "./board.ts";
import { BoardError } from "./error.ts";
import { HOME } from "./home.ts";
import type { Machines } from "./server.ts";
import { design, freeNumber } from "./vm-design.ts";

const KEYS = join(HOME, "vms");
const EXCHANGE = join(process.env.ProgramData ?? "C:\\ProgramData", "agent-comms");
const HELPER = join(process.env.ProgramFiles ?? "C:\\Program Files", "agent-comms", "helper.ps1");
const VM_FOLDER = join(import.meta.dirname, "..", "vm");
const run = promisify(execFile);
/** vm/helper.ps1 enforces it, over all boards on this PC. */
const MOST = 10;
/** How many more VMs fit on this PC. Every VM has a folder, also those of other boards. */
function room(): number {
  try {
    const { root } = JSON.parse(readFileSync(join(HELPER, "..", "config.json"), "utf8").replace(/^\uFEFF/, "")) as { root: string };
    return MOST - readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "images").length;
  } catch {
    return MOST; // The helper says it when there is none.
  }
}

/** Whether the installed helper is older than the one that came with this board. */
function outdated(): boolean {
  const plain = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  return plain(HELPER) !== plain(join(VM_FOLDER, "helper.ps1"));
}
/** Replaces the installed helper. Windows asks the leader, because only an administrator may do that. */
async function updateHelper(): Promise<void> {
  const file = join(VM_FOLDER, "install-helper.ps1").replaceAll("'", "''");
  const start = `$ErrorActionPreference = 'Stop'; Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File "${file}" -HelperOnly'`;
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", start], { windowsHide: true }).catch(() => {
    throw new BoardError("Windows did not get your approval, so the helper stays as it was.");
  });
  if (outdated()) throw new BoardError(`The helper was not updated. ${readFileSync(join(EXCHANGE, "results", "install.txt"), "utf8").trim()}`);
}

/** The key that opens the VMs. Only this Windows account may read it, or SSH refuses to use it. */
async function sshKey(): Promise<string> {
  const file = join(KEYS, "id_ed25519");
  if (!existsSync(file)) {
    mkdirSync(KEYS, { recursive: true });
    await run("icacls", [KEYS, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:(OI)(CI)F`, "SYSTEM:(OI)(CI)F"], { windowsHide: true });
    await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "agent-comms", "-f", file], { windowsHide: true });
  }
  return readFileSync(`${file}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ");
}

/** Leaves a request for the helper, starts it, and waits for its answer. */
async function ask(request: object): Promise<Record<string, string>> {
  const id = randomUUID();
  const file = join(EXCHANGE, "requests", id);
  writeFileSync(`${file}.new`, JSON.stringify(request));
  renameSync(`${file}.new`, `${file}.json`);
  await run("schtasks", ["/run", "/tn", "agent-comms VMs"], { windowsHide: true });
  const answer = join(EXCHANGE, "results", `${id}.json`);
  for (let i = 0; i < 360; i++) {
    if (existsSync(answer)) {
      const { ok, result, error } = JSON.parse(readFileSync(answer, "utf8"));
      if (!ok) throw new BoardError(error);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new BoardError("Windows did not finish this in three minutes. Look in Hyper-V Manager.");
}

/** Something that is being done to a VM, so the page can show it from the first moment. A failed "add" or "change" stays until it is dismissed. */
export type Job = { id: number; action: string; name: string | null; since: number; error: string | null; /** Who moves into a new one. */ seat: string | null };

/** Adds, changes, starts, stops and deletes VMs through the helper that vm/install-helper.ps1 installs. */
export function machines(board: Board): Machines {
  let last: Promise<unknown> = Promise.resolve();
  let jobs: Job[] = [];
  let count = 0;
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of listeners) listener(); };
  const drop = (id: number) => { jobs = jobs.filter((job) => job.id !== id); tell(); };
  /** What was asked, so that it can be tried again without asking for it again. */
  const asked = new Map<number, Record<string, unknown>>();
  const installed = () => process.platform === "win32" && existsSync(HELPER);
  return {
    installed,
    outdated: () => installed() && outdated(),
    jobs: () => jobs,
    room: () => room() - jobs.filter((job) => job.action === "add" && !job.error).length,
    again(id) {
      const input = asked.get(id);
      if (!input || !jobs.some((job) => job.id === id && job.error)) throw new BoardError("That is gone. Make a new VM.");
      return input;
    },
    onChange: (listener) => void listeners.add(listener),
    async act(input) {
      const { action, name, id } = input;
      if (action === "dismiss") return drop(Number(id));
      if (!installed()) throw new BoardError("The helper for VMs is not installed.");
      if (action === "update-helper") return updateHelper().finally(tell);
      const old = board.vms().find((vm) => vm.name === (action === "add" ? input.like : name));
      const now = old ?? board.usualDesign();
      const next = design(input, now);
      const hardware = (["processors", "memory", "dynamic", "disk"] as const).some((key) => next[key] !== now[key]);
      if (action === "add") board.nameForVm(name);
      else if (!old) throw new BoardError("There is no such VM.");
      if (outdated() && (action === "change" ? hardware : action === "add" || action === "delete")) throw new BoardError("Update the VM helper first. The button is on the VMs page.");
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
              return (await ask({ action, name: vm, number, sshKey: await sshKey(), processors: next.processors, memory: next.memory, dynamic: next.dynamic, disk: next.disk })) as { address: string; hostKey: string };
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
          await ask({ action, name: vm.name, processors: next.processors, memory: next.memory, dynamic: next.dynamic, disk: next.disk });
          board.setDesign(LEADER, vm.name, next);
          return { vm: vm.name };
        }
        if (action === "delete") {
          await ask({ action, name: vm.name });
          // The next VM may get this address, and it has another identity.
          const hosts = join(KEYS, "known_hosts");
          if (existsSync(hosts)) writeFileSync(hosts, readFileSync(hosts, "utf8").split("\n").filter((line) => !line.startsWith(`${vm.address} `)).join("\n"));
          return board.removeVm(LEADER, vm.name);
        }
        if (action !== "start" && action !== "stop") throw new BoardError("A VM can be added, changed, started, stopped or deleted.");
        await ask({ action, name: vm.name });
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
