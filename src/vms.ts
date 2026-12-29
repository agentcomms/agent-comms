import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Board, Vm } from "./board.ts";
import { HOME } from "./home.ts";
import { commands, setUpFor, wire } from "./mcp.ts";
import type { ProgramId, Start } from "./program.ts";
import { programs } from "./programs.ts";
import { unseal } from "./secret.ts";
import type { SignIns } from "./sign-in.ts";
import { program } from "./vm-design.ts";
import { GETTING_READY } from "./vm-keeper.ts";
import type { Delivery } from "./vm-keys.ts";

export const KEYS = join(HOME, "vms");
export const SSH = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe") : "ssh";
/** The files of the command line. The rest of the board stays on this PC. */
export const TOOL = ["cli.ts", "error.ts", "files.ts", "home.ts", "leaks.ts", "look.ts", "mcp-check.ts", "repo.ts", "sync.ts", "vm-keys.ts"];
const SETUP = join(import.meta.dirname, "..", "vm", "setup.sh");

export const login = () => [
  "-i", join(KEYS, "id_ed25519"),
  "-o", `UserKnownHostsFile="${join(KEYS, "known_hosts").replaceAll("\\", "/")}"`,
  ...["StrictHostKeyChecking=yes", "BatchMode=yes", "IdentitiesOnly=yes", "ConnectTimeout=8", "ServerAliveInterval=10", "ServerAliveCountMax=3", "ForwardAgent=no"].flatMap((o) => ["-o", o]),
];
const target = (vm: Vm) => `agent@${vm.address}`;

/** Runs one shell command in the VM. Input goes through stdin, so no secret shows up in a list of processes. */
export function inVm(vm: Vm, command: string, input: string | NodeJS.ReadableStream = "", seconds = 30, onOutput?: (all: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH, ["-F", "none", ...login(), target(vm), command], { windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${vm.name} did not answer in ${seconds} seconds.`));
    }, seconds * 1000);
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => {
      out += data;
      onOutput?.(out);
    });
    child.stderr.on("data", (data) => (err += data));
    child.on("error", (error) => (clearTimeout(timer), reject(error)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error((err || out).trim().slice(-400) || `The command in ${vm.name} ended with code ${code}.`));
    });
    child.stdin.on("error", () => {});
    if (typeof input === "string") child.stdin.end(input);
    else input.on("error", (error: Error) => { child.kill(); reject(error); }).pipe(child.stdin);
  });
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

/** Installs or updates the software in the VM, when this copy of the board has a newer list of it. */
async function setUp(vm: Vm, note: (what: string) => void): Promise<void> {
  const script = readFileSync(SETUP, "utf8").replaceAll("\r\n", "\n");
  const mark = digest(script);
  if ((await inVm(vm, "cat ~/.agent-comms/setup 2>/dev/null || true")).trim() !== mark) {
    note("Git and build tools");
    await inVm(vm, `set -o pipefail; cat > ~/setup.sh && bash ~/setup.sh 2>&1 | tee ~/setup.log || { tail -n 4 ~/setup.log >&2; exit 1; }; echo ${mark} > ~/.agent-comms/setup`, script, 1500, (all) => {
      // setup.sh says when each part is done.
      if (/^node v/m.test(all)) note(/^vibe /m.test(all) ? "the board's command" : "Vibe");
      else if (/^tools done$/m.test(all)) note("Node.js");
    });
  }
  const files = TOOL.map((name) => `base64 -d > /opt/agent-comms/src/${name} <<'END'\n${readFileSync(join(import.meta.dirname, name)).toString("base64")}\nEND\n`);
  await inVm(vm, "sudo sh", `set -e\nmkdir -p /opt/agent-comms/src\necho '{"type":"module"}' > /opt/agent-comms/package.json\n${files.join("")}`);
}

/** What the note about a VM's programs starts with when some are missing. Saving its settings tries them again. */
export const MISSING = "Not installed:";
const programsMark = (vm: Vm) => digest(JSON.stringify([...vm.programs].sort()));
/** Installs the programs that the leader chose for this VM. One that fails does not stop the others. */
async function installPrograms(board: Board, name: string, note: (what: string) => void): Promise<void> {
  const vm = board.vms().find((v) => v.name === name)!;
  if (!vm.programs.length || vm.programs_note.startsWith(MISSING)) return;
  const mark = programsMark(vm);
  const done = JSON.parse((await inVm(vm, "cat ~/.agent-comms/programs 2>/dev/null || true")).trim() || "{}") as Record<string, 1>;
  const failed: string[] = [];
  for (const id of vm.programs.filter((id) => !done[id])) {
    const { title, script } = program(id);
    note(title);
    try {
      await inVm(vm, `set -e; export DEBIAN_FRONTEND=noninteractive; ${script}`, "", 1200);
      if (id.startsWith("python:")) for (const old of Object.keys(done)) if (old.startsWith("python:")) delete done[old];
      done[id] = 1;
      await inVm(vm, "cat > ~/.agent-comms/programs", JSON.stringify(done));
    } catch (error) {
      // It says why from the first error on, or else in the last line. SSH's own words about a lost connection end up here too.
      const words = (error as Error).message.split("\n").map((line) => line.replace(/^[\s\u2500-\u25ff\u00d7]+/, "").trim()).filter(Boolean);
      const start = words.findIndex((line) => /error|^E: |no solution/i.test(line));
      failed.push(`${title} (${words.slice(start).join(" ").slice(0, 220)})`);
    }
  }
  // The leader may have changed the list meanwhile. Then the next round does the rest.
  const now = board.vms().find((v) => v.name === name)!;
  if (programsMark(now) === mark) board.noteProgramsOf(name, failed.length ? `${MISSING} ${failed.join(", ")}` : "");
}

/** Installs and starts an MCP server in the VM as its agent would. The agent gets it only when it answers. */
async function tryMcp(board: Board, vm: Vm, changed: () => void): Promise<void> {
  const server = board.startMcp(vm.name);
  if (!server) return;
  try {
    const env = server.sealed ? JSON.parse(await unseal(server.sealed)) as Record<string, string> : {};
    const member = board.memberIn(vm.name);
    const install = `${commands(server.install)}\n${setUpFor(server.install, member ? board.seat(member).program : "")}`.trim();
    const said = await inVm(vm, 'PATH="$HOME/.python/bin:$HOME/.local/bin:$PATH" node /opt/agent-comms/src/mcp-check.ts', JSON.stringify({ ...wire({ ...server, env }), install }), 1500);
    const { tools, version, error } = JSON.parse(said.trim().split("\n").at(-1)!) as { tools?: string[]; version?: string; error?: string };
    board.endMcp(server, vm.name, error ? { ready: false, note: error } : { ready: true, note: `${version ? `Version ${version}, ` : ""}${tools!.length} tool${tools!.length === 1 ? "" : "s"}` });
    if (!error) changed();
  } catch {
    board.endMcp(server, vm.name, null);
  }
}

type Link = { stop(): void; closed: Promise<string> };
/** The only way from the VM to this PC: the agents' part of the board, and the browser of the 3D machine when there is one. */
function connect(vm: Vm, boardPort: number, viewerPort: number | null): Link {
  const child: ChildProcess = spawn(SSH, ["-F", "none", "-N", "-o", "ExitOnForwardFailure=yes",
    "-R", `127.0.0.1:47600:127.0.0.1:${boardPort}`, ...(viewerPort ? ["-R", `127.0.0.1:47601:127.0.0.1:${viewerPort}`] : []), ...login(), target(vm)], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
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
  const files = member ? board.guide(member) : {};
  const wanted = digest(JSON.stringify([member, sealed, files]));
  if (wanted === sent) return sent;
  const open = (value: string | null) => (value ? unseal(value) : null);
  const delivery: Delivery = { member, github: await open(sealed.github), mistral: await open(sealed.mistral), files };
  await inVm(vm, "node /opt/agent-comms/src/vm-keys.ts", JSON.stringify(delivery));
  return wanted;
}

export type VmOptions = {
  openPort: (vm: string) => Promise<number>;
  /** Leads to the browser of the 3D machine, or null without one. */
  viewerPort?: number | null;
  /** Called after the keys in a VM changed. */
  keysChanged?: (vm: string) => void;
  /** Installs the program of the member in a VM, and looks whether somebody is signed in to it. */
  signIns?: SignIns;
};

const PATHS = 'PATH="$HOME/.python/bin:$HOME/.local/bin:$PATH"';
/** Starts the program of an agent in its VM. The board talks to it over this process's input and output. Tools other than git and gh look for the GitHub key in these variables. */
export const openAgent = (vm: Vm, id: ProgramId, start: Start): ChildProcess =>
  spawn(SSH, ["-F", "none", "-T", ...login(), target(vm), `key="$HOME/.agent-comms/github"; if [ -s "$key" ]; then GH_TOKEN="$(cat "$key")"; GITHUB_TOKEN="$GH_TOKEN"; export GH_TOKEN GITHUB_TOKEN; fi; mkdir -p ~/src/${/^[a-z0-9-]*$/.test(start.folder) ? start.folder : ""} && cd ~/src && export ${PATHS} AGENT_COMMS_THREAD=${id} AGENT_COMMS_PROGRAM=${id} && ${programs[id].command(start)}`], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
/** Runs one command in a VM with a terminal around it. `script` makes the terminal, and /dev/null is where it would write down what goes through. Nobody waits longer than a quarter of an hour for a sign-in. */
export const terminalCommand = (command: string): string => `cd ~ && export ${PATHS} TERM=xterm-256color && exec timeout 900 script -qefc 'stty cols ${SCREEN.cols} rows ${SCREEN.rows}; ${command}' /dev/null`;
/** The page draws this many columns and lines: see web/screen.js. */
const SCREEN = { cols: 90, rows: 24 };
export const openTerminal = (vm: Vm, command: string): ChildProcess =>
  spawn(SSH, ["-F", "none", "-T", ...login(), target(vm), terminalCommand(command)], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });

/** Keeps every VM connected, set up, and in step with the keys on the Keys page. */
export function startVms(board: Board, options: VmOptions): { stop(): void; deliver(vm: string): Promise<void> } {
  const stopping = new AbortController();
  const known = new Set<string>();
  const { signal } = stopping;
  /** Brings the keys of one connected VM up to date. */
  const push = new Map<string, () => Promise<void>>();

  async function look(vm: Vm) {
    const port = await options.openPort(vm.name);
    const exists = () => board.vms().some((v) => v.name === vm.name && v.address === vm.address);
    while (!signal.aborted && exists()) {
      let link: Link | undefined;
      try {
        await inVm(vm, "true");
        if (board.vms().find((v) => v.name === vm.name)?.state === "offline") board.noteVm(vm.name, "offline", GETTING_READY);
        await setUp(vm, (what) => board.noteVm(vm.name, "offline", `${GETTING_READY} ${what}`));
        // A new VM gets its programs before an agent starts to work in it.
        const now = board.vms().find((v) => v.name === vm.name)!;
        let installed = "";
        if (board.isFresh(now)) {
          await installPrograms(board, vm.name, (what) => board.noteVm(vm.name, "offline", `${GETTING_READY} ${what}`));
          installed = programsMark(now);
        }
        let installing = false;
        let trying = false;
        const installChosen = () => {
          const { programs_note: said, ...latest } = board.vms().find((v) => v.name === vm.name)!;
          if (installing || said.startsWith(MISSING) || programsMark({ ...latest, programs_note: said }) === installed) return;
          installing = true;
          const mark = programsMark({ ...latest, programs_note: said });
          installPrograms(board, vm.name, (what) => board.noteProgramsOf(vm.name, `${GETTING_READY} ${what}`))
            .then(() => (installed = mark), (error: Error) => console.error(`${vm.name}:`, error.message))
            .finally(() => (installing = false));
        };
        link = connect(vm, port, options.viewerPort ?? null);
        let over = "";
        void link.closed.then((why) => (over = why));
        let sent = "";
        let last: Promise<void> = Promise.resolve();
        // One at a time, so an older set of keys never lands after a newer one.
        const keys = () => (last = last.catch(() => {}).then(async () => {
          const now = await deliver(board, vm, sent);
          if (sent && now !== sent) options.keysChanged?.(vm.name);
          sent = now;
        }));
        push.set(vm.name, keys);
        for (let first = true; !signal.aborted; first = false) {
          await wait(first ? 1500 : 3000, signal);
          if (signal.aborted || !exists()) break;
          if (over) throw new Error(over);
          await keys();
          if (first && !(await boardAnswers(vm))) throw new Error("The VM cannot reach the board.");
          board.noteVm(vm.name, "ready");
          installChosen();
          const member = board.memberIn(vm.name);
          // Not awaited: installing takes a minute, and the connection has to be watched meanwhile.
          if (member) void options.signIns?.look(vm.name, board.seat(member).program);
          if (!trying) {
            trying = true;
            // An agent gets a new server when its program starts.
            tryMcp(board, vm, () => options.keysChanged?.(vm.name)).catch((error: Error) => console.error(`${vm.name}:`, error.message)).finally(() => (trying = false));
          }
        }
      } catch (error) {
        if (!signal.aborted) board.noteVm(vm.name, "offline", (error as Error).message.split("\n").at(-1)!.slice(0, 300));
      } finally {
        link?.stop();
        push.delete(vm.name);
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
      look(vm).catch((error) => console.error(`${vm.name}:`, error)).finally(() => known.delete(vm.name));
    }
  };
  board.forgetMcp();
  watch();
  const timer = setInterval(watch, 5000);
  return {
    stop() {
      clearInterval(timer);
      stopping.abort();
    },
    deliver: async (vm) => push.get(vm)?.(),
  };
}
