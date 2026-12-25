import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { LEADER } from "./board.ts";
import type { Board } from "./board.ts";
import { BoardError } from "./error.ts";
import { HOME } from "./home.ts";
import type { Machines } from "./server.ts";

const KEYS = join(HOME, "vms");
const EXCHANGE = join(process.env.ProgramData ?? "C:\\ProgramData", "agent-comms");
const HELPER = join(process.env.ProgramFiles ?? "C:\\Program Files", "agent-comms", "helper.ps1");
const run = promisify(execFile);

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

/** Something that is being done to a VM, so the page can show it from the first moment. A failed "add" stays until it is dismissed. */
export type Job = { id: number; action: string; name: string | null; since: number; error: string | null };

/** Adds, starts and stops VMs through the helper that vm/install-helper.ps1 installs. */
export function machines(board: Board): Machines {
  let last: Promise<unknown> = Promise.resolve();
  let jobs: Job[] = [];
  let count = 0;
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of listeners) listener(); };
  const drop = (id: number) => { jobs = jobs.filter((job) => job.id !== id); tell(); };
  const installed = () => process.platform === "win32" && existsSync(HELPER);
  return {
    installed,
    jobs: () => jobs,
    onChange: (listener) => void listeners.add(listener),
    async act({ action, name, id }) {
      if (action === "dismiss") return drop(Number(id));
      if (!installed()) throw new BoardError("The helper for VMs is not installed.");
      // One at a time, so two new VMs never get the same number.
      const job: Job = { id: ++count, action: String(action), name: action === "add" ? null : String(name), since: board.now(), error: null };
      if (action === "add") jobs = jobs.filter((old) => !old.error);
      jobs = [...jobs, job];
      tell();
      const mine = last.then(async () => {
        if (action === "add") {
          const used = new Set(board.vms().map((vm) => Number(vm.address.split(".")[3])));
          let number = 11;
          while (used.has(number)) number++;
          const vm = `agent-${number - 10}`;
          job.name = vm;
          tell();
          const { address, hostKey } = await ask({ action, name: vm, number, sshKey: await sshKey() });
          appendFileSync(join(KEYS, "known_hosts"), `${address} ${hostKey}\n`);
          return board.addVm(LEADER, { name: vm, address });
        }
        if (action !== "start" && action !== "stop") throw new BoardError("A VM can be added, started or stopped.");
        const vm = board.vms().find((v) => v.name === name);
        if (!vm) throw new BoardError("There is no such VM.");
        await ask({ action, name: vm.name });
        board.log("leader", `vm.${action}`, { vm: vm.name });
        return { vm: vm.name };
      });
      last = mine.then(() => drop(job.id), (error: Error) => {
        if (action !== "add") return drop(job.id);
        job.error = error.message;
        tell();
      });
      return mine;
    },
  };
}
