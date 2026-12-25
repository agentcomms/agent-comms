import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Board, Vm } from "./board.ts";
import { BoardError } from "./error.ts";
import { HOME } from "./home.ts";
import { unseal } from "./secret.ts";
import type { Delivery } from "./vm-keys.ts";

const KEYS = join(HOME, "vms");
const SSH = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe") : "ssh";
/** The files of the command line. The rest of the board stays on this PC. */
const TOOL = ["cli.ts", "error.ts", "files.ts", "home.ts", "repo.ts", "sync.ts", "vm-keys.ts"];
const SETUP = join(import.meta.dirname, "..", "vm", "setup.sh");

/** T3 Code in the VM with address 10.87.0.11 is reachable on this PC at port 3801. */
export const t3Port = (vm: Vm) => 3790 + Number(vm.address.split(".")[3]);

const login = (vm: Vm) => [
  "-i", join(KEYS, "id_ed25519"),
  "-o", `UserKnownHostsFile="${join(KEYS, "known_hosts").replaceAll("\\", "/")}"`,
  ...["StrictHostKeyChecking=yes", "BatchMode=yes", "IdentitiesOnly=yes", "ConnectTimeout=8", "ServerAliveInterval=10", "ServerAliveCountMax=3", "ForwardAgent=no"].flatMap((o) => ["-o", o]),
];
const target = (vm: Vm) => `agent@${vm.address}`;

/** Runs one shell command in the VM. Input goes through stdin, so no secret shows up in a list of processes. */
export function inVm(vm: Vm, command: string, input = "", seconds = 30): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH, ["-F", "none", ...login(vm), target(vm), command], { windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${vm.name} did not answer in ${seconds} seconds.`));
    }, seconds * 1000);
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (err += data));
    child.on("error", (error) => (clearTimeout(timer), reject(error)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error((err || out).trim().slice(-400) || `The command in ${vm.name} ended with code ${code}.`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Installs or updates the software in the VM, when this copy of the board has a newer list of it. */
async function setUp(vm: Vm): Promise<void> {
  const script = readFileSync(SETUP, "utf8").replaceAll("\r\n", "\n");
  const mark = digest(script);
  if ((await inVm(vm, "cat ~/.agent-comms/setup 2>/dev/null || true")).trim() !== mark) {
    await inVm(vm, `cat > ~/setup.sh && bash ~/setup.sh > ~/setup.log 2>&1 || { tail -n 4 ~/setup.log >&2; exit 1; }; echo ${mark} > ~/.agent-comms/setup`, script, 1500);
  }
  const files = TOOL.map((name) => `base64 -d > /opt/agent-comms/src/${name} <<'END'\n${readFileSync(join(import.meta.dirname, name)).toString("base64")}\nEND\n`);
  await inVm(vm, "sudo sh", `set -e\nmkdir -p /opt/agent-comms/src\necho '{"type":"module"}' > /opt/agent-comms/package.json\n${files.join("")}`);
}

type Link = { stop(): void; closed: Promise<string> };
/** The only two ways between this PC and the VM: T3 Code there, and the agents' part of the board here. */
function connect(vm: Vm, boardPort: number): Link {
  const child: ChildProcess = spawn(SSH, ["-F", "none", "-N", "-o", "ExitOnForwardFailure=yes",
    "-L", `127.0.0.1:${t3Port(vm)}:127.0.0.1:3773`, "-R", `127.0.0.1:47600:127.0.0.1:${boardPort}`, ...login(vm), target(vm)], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr!.on("data", (data) => (err = `${err}${data}`.slice(-400)));
  return {
    stop: () => void child.kill(),
    closed: new Promise((resolve) => {
      child.on("error", (error) => resolve(error.message));
      child.on("close", () => resolve(err.trim() || "The connection closed."));
    }),
  };
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done);
});

/** Whether the board's command in the VM reaches this board. Without a login the right answer is a refusal. */
async function boardAnswers(vm: Vm): Promise<boolean> {
  return (await inVm(vm, "curl -s -m 5 -X POST -d '{}' http://127.0.0.1:47600/agent/me || true")).includes("not joined");
}

async function deliver(board: Board, vm: Vm, sent: string): Promise<string> {
  const member = board.memberIn(vm.name);
  const sealed = member ? board.sealedKeys(member) : { github: null, mistral: null };
  const wanted = digest(JSON.stringify([member, sealed]));
  if (wanted === sent) return sent;
  const open = (value: string | null) => (value ? unseal(value) : null);
  const delivery: Delivery = { member, github: await open(sealed.github), mistral: await open(sealed.mistral) };
  await inVm(vm, "node /opt/agent-comms/src/vm-keys.ts", JSON.stringify(delivery));
  return wanted;
}

export type VmOptions = {
  openPort: (vm: string) => Promise<number>;
  /** Makes the VM known to T3 Code on this PC. Each line is an address and a pairing code. */
  link?: (lines: string) => Promise<string>;
};

/** Once per VM. The code works for five minutes and is never stored. */
async function linkT3(vm: Vm, link: NonNullable<VmOptions["link"]>): Promise<void> {
  if ((await inVm(vm, "cat ~/.agent-comms/linked 2>/dev/null || true")).trim()) return;
  const made = JSON.parse(await t3InVm(vm, ["auth", "pairing", "create", "--ttl", "5m", "--label", "agent-comms", "--json"], "")) as Record<string, unknown>;
  const code = made.credential ?? made.token ?? made.pairingCode;
  if (typeof code !== "string") throw new Error("T3 Code in the VM gave no pairing code.");
  await link(`http://127.0.0.1:${t3Port(vm)} ${code}\n`);
  await inVm(vm, "date > ~/.agent-comms/linked");
  // The leader wants a new VM in the T3 Code window without asking for it. T3 Code itself asks to confirm, once.
  await showInT3(vm);
}

/** Keeps every VM connected, set up, and in step with the keys on the Keys page. */
export function startVms(board: Board, options: VmOptions): () => void {
  const stopping = new AbortController();
  const known = new Set<string>();
  const { signal } = stopping;

  async function look(vm: Vm) {
    const port = await options.openPort(vm.name);
    while (!signal.aborted) {
      let link: Link | undefined;
      try {
        await inVm(vm, "true");
        if (board.vms().find((v) => v.name === vm.name)?.state === "offline") board.noteVm(vm.name, "offline", "Getting it ready. The first time takes a few minutes.");
        await setUp(vm);
        link = connect(vm, port);
        let over = "";
        void link.closed.then((why) => (over = why));
        let sent = "";
        let problem = "";
        for (let first = true; !signal.aborted; first = false) {
          await wait(first ? 1500 : 3000, signal);
          if (signal.aborted) break;
          if (over) throw new Error(over);
          sent = await deliver(board, vm, sent);
          if (first && !(await boardAnswers(vm))) throw new Error("The VM cannot reach the board.");
          if (first && options.link) await linkT3(vm, options.link).catch((error) => { problem = `Not linked to T3 Code: ${(error as Error).message.slice(0, 200)}`; });
          board.noteVm(vm.name, "ready", problem);
        }
      } catch (error) {
        if (!signal.aborted) board.noteVm(vm.name, "offline", (error as Error).message.split("\n").at(-1)!.slice(0, 300));
      } finally {
        link?.stop();
      }
      await wait(10_000, signal);
    }
  }
  const watch = () => {
    // The key that opens the VMs is made together with the first one.
    if (!existsSync(join(KEYS, "id_ed25519"))) return;
    for (const vm of board.vms()) {
      if (known.has(vm.name)) continue;
      known.add(vm.name);
      board.noteVm(vm.name, "offline", "Connecting.");
      look(vm).catch((error) => { known.delete(vm.name); console.error(`${vm.name}:`, error); });
    }
  };
  watch();
  const timer = setInterval(watch, 5000);
  return () => {
    clearInterval(timer);
    stopping.abort();
  };
}

/** A link that adds the VM to the leader's own T3 Code window. It works once, for ten minutes. */
export async function pairLink(vm: Vm): Promise<string> {
  const base = `http://127.0.0.1:${t3Port(vm)}`;
  const made = JSON.parse(await t3InVm(vm, ["auth", "pairing", "create", "--ttl", "10m", "--label", "leader", "--base-url", base, "--json"], "")) as { credential: string };
  return `${base}/pair#token=${made.credential}`;
}

/** Hands the VM to the T3 Code app on this PC, which adds it to its environments. */
export async function showInT3(vm: Vm): Promise<void> {
  if (process.platform !== "win32") throw new BoardError("This works only when the board runs on Windows.");
  const link = `t3code://pair?${new URLSearchParams({ pairingUrl: await pairLink(vm) })}`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn("rundll32", ["url.dll,FileProtocolHandler", link], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", () => resolve());
  });
}

/** Runs T3 Code's command line inside a VM. */
export const t3InVm = (vm: Vm, args: string[], input: string) => inVm(vm, `~/.local/bin/t3 ${args.map(quote).join(" ")}`, input);
