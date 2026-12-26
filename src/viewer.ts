import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as open, createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PLAYWRIGHT } from "./look.ts";
import { inVm, KEYS, login, SSH } from "./vms.ts";

/** Where the browser of the 3D machine shows up inside each agent's VM. look.ts knows the same number. */
export const VIEWER_PORT = 47601;
/** A machine with a graphics card that all agents share. Each starts a Playwright server on 127.0.0.1:47601. */
export type Viewer = {
  address: string;
  /** One that somebody made by hand: the command that starts its server. */
  command?: string;
  /** What the VMs page calls it, and says about it. */
  name?: string; about?: string;
  /** One that the board made: its VM, what runs in it, the card it shares, and whether the leader stopped it. */
  vm?: string; system?: "windows" | "linux"; card?: string; off?: boolean;
  /** Whether it was ready once. */
  done?: boolean;
};
/** What this PC does for a machine that the board made. */
export type ViewerHost = {
  start(vm: string): Promise<unknown>;
  /** The driver in a Windows VM must be the one of this PC, and must change with it. Linux needs none. */
  driver?: { version(card: string): Promise<string>; /** Its files as a tar archive, relative to the folder of Windows. */ pack(card: string): Promise<NodeJS.ReadableStream> };
};
export type ViewerState = { name: string; about: string; address: string; ready: boolean; /** What it does now, or what is wrong. */ note: string; /** Whether the board made it, so that it can start, stop and delete it. */ made: boolean; off: boolean };
export type ViewerWatch = {
  /** What the VMs page shows, or null when there is no such machine. */
  state(): ViewerState | null;
  machine(): Viewer | null;
  /** Another machine, a change of it, or none. */
  set(machine: Viewer | null): void;
  onChange(listener: () => void): void;
  /** Keeps its browser running. Gives the port on this PC that leads to it, also when a machine comes only later. */
  start(): Promise<number>;
  stop(): void;
};

const FILE = join(KEYS, "viewer.json");
const SCRIPTS = join(import.meta.dirname, "..", "vm");
const HOUR = 3_600_000;
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done);
});
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});

/** Installs what is missing in a machine that the board made. Gives the command that starts its server, or null when it restarts first. */
async function prepare(machine: Viewer, host: ViewerHost, note: (words: string) => void): Promise<string | null> {
  const vm = { name: "The 3D machine", address: machine.address } as Parameters<typeof inVm>[0];
  const script = (name: string) => readFileSync(join(SCRIPTS, name), "utf8").replaceAll("\r\n", "\n");
  const progress = (all: string) => note(/^node (done|v)/m.test(all) ? "Installing the browser" : "Installing Node.js");
  if (machine.system === "linux") {
    await inVm(vm, `PLAYWRIGHT=${PLAYWRIGHT} bash -s`, script("viewer.sh"), 1800, progress);
    return "exec ~/viewer/start";
  }
  const version = await host.driver!.version(machine.card!);
  const run = (more = "") => inVm(vm, `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[IO.File]::WriteAllText('C:\\Users\\agent\\viewer.ps1', [Console]::In.ReadToEnd()); & 'C:\\Users\\agent\\viewer.ps1' -Playwright ${PLAYWRIGHT} -Driver '${version}'${more}; exit $LASTEXITCODE"`, script("viewer.ps1"), 1200, more ? undefined : progress);
  if (/^driver wanted\s*$/m.test(await run())) {
    note("Copying the driver of the graphics card");
    // A copy that broke off must not leave half a driver behind.
    await inVm(vm, '(if exist C:\\viewer\\driver rmdir /s /q C:\\viewer\\driver) & mkdir C:\\viewer\\driver');
    await inVm(vm, "tar -xf - -C C:\\viewer\\driver", await host.driver!.pack(machine.card!), 1800);
    await run(" -NewDriver");
    return null;
  }
  return "C:\\viewer\\start.cmd";
}

export function viewer(host: ViewerHost | null = null, file = FILE): ViewerWatch {
  let machine = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Viewer : null;
  const listeners = new Set<() => void>();
  let ready = false;
  let note = "";
  /** Where the tunnel to its browser ends on this PC now. */
  let tunnel = 0;
  let running: AbortController | null = null;
  let started = false;
  const tell = () => { for (const listener of listeners) listener(); };
  const say = (words: string) => { if (words !== note) { note = words; tell(); } };
  const save = () => (machine ? writeFileSync(file, JSON.stringify(machine, null, 2)) : rmSync(file, { force: true }));
  // The agents' VMs keep one address. Without a machine nothing answers there, and never another program that got its port.
  const door = createServer((from) => {
    if (!ready) return void from.destroy();
    const to = open(tunnel, "127.0.0.1");
    from.on("error", () => to.destroy()).on("close", () => to.destroy());
    to.on("error", () => from.destroy()).on("close", () => from.destroy());
    from.pipe(to).pipe(from);
  });

  /** Runs its server as long as the connection lasts, so nothing stays behind on the other side. */
  async function serve(it: Viewer, command: string, signal: AbortSignal): Promise<void> {
    const port = await freePort();
    let over = false;
    const child = spawn(SSH, ["-F", "none", "-tt", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${port}:127.0.0.1:${VIEWER_PORT}`, ...login(), `agent@${it.address}`, command], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    const closed = new Promise<void>((resolve) => { child.on("error", () => resolve()); child.on("close", () => resolve()); }).then(() => { over = true; });
    const kill = () => void child.kill();
    signal.addEventListener("abort", kill);
    try {
      const driver = it.vm && host?.driver && it.card ? await host.driver.version(it.card).catch(() => "") : "";
      for (let checked = Date.now(); !over && !signal.aborted;) {
        const now = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(4000) }).then(() => true, () => false);
        if (over || signal.aborted) break;
        if (now !== ready) {
          tunnel = port;
          ready = now;
          note = now ? "" : note;
          if (now && it.vm && !it.done) { it.done = true; save(); }
          tell();
        }
        if (driver && Date.now() - checked > HOUR) {
          checked = Date.now();
          // This PC has a newer driver. The next round brings it over.
          if (await host!.driver!.version(it.card!).catch(() => driver) !== driver) break;
        }
        await Promise.race([pause(ready ? 15_000 : 3000, signal), closed]);
      }
    } finally {
      signal.removeEventListener("abort", kill);
      kill();
      if (ready) { ready = false; if (!signal.aborted) tell(); }
    }
  }
  async function keep(it: Viewer, signal: AbortSignal): Promise<void> {
    let woken = false;
    while (!signal.aborted) {
      try {
        let command = it.command ?? null;
        if (it.vm) {
          say(it.done ? "Starting" : it.system === "windows" ? "Windows starts for the first time" : "Ubuntu starts for the first time");
          if (!woken) { woken = true; await host!.start(it.vm); }
          await inVm({ name: "The 3D machine", address: it.address } as Parameters<typeof inVm>[0], "exit 0");
          command = await prepare(it, host!, (words) => { if (!signal.aborted) say(words); });
          if (!command) { say("Starting again with the driver"); await pause(20_000, signal); continue; }
        }
        if (command && !signal.aborted) await serve(it, command, signal);
        woken = false;
      } catch (error) {
        const why = (error as Error).message.trim().split("\n").at(-1)!.slice(0, 300);
        // It is still starting, which takes a few minutes the first time.
        if (!signal.aborted && !/timed out|refused|closed|reset|did not answer|No route|unreachable/i.test(why)) say(why);
      }
      await pause(10_000, signal);
    }
  }
  const begin = () => {
    running?.abort();
    running = null;
    ready = false;
    note = "";
    if (!machine || machine.off || !started) return;
    running = new AbortController();
    const { signal } = running;
    void keep(machine, signal);
  };
  return {
    state: () => machine && { name: machine.name ?? "3D machine", about: machine.about ?? "", address: machine.address, ready, note, made: !!machine.vm, off: !!machine.off },
    machine: () => machine,
    set(next) { machine = next; save(); begin(); tell(); },
    onChange: (listener) => void listeners.add(listener),
    async start() {
      await new Promise<void>((resolve, reject) => door.once("error", reject).listen(0, "127.0.0.1", resolve));
      started = true;
      begin();
      return (door.address() as AddressInfo).port;
    },
    stop() { running?.abort(); door.close(); },
  };
}
