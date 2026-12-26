import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { KEYS, login, SSH } from "./vms.ts";

/** Where the browser of the 3D machine shows up inside each agent's VM. look.ts knows the same number. */
export const VIEWER_PORT = 47601;
/** A machine with a graphics card that all agents share: its address, and the command that starts a Playwright server there on 127.0.0.1:47601. */
type Viewer = { address: string; command: string; /** What the VMs page calls it, and says about it. */ name?: string; about?: string };
const FILE = join(KEYS, "viewer.json");

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});

export type ViewerWatch = {
  /** What the VMs page shows, or null when there is no such machine. */
  state(): { name: string; about: string; address: string; ready: boolean } | null;
  onChange(listener: () => void): void;
  /** Keeps its browser running. Gives the port on this PC that leads to it. */
  start(): Promise<number | null>;
  stop(): void;
};
export function viewer(file = FILE): ViewerWatch {
  const machine = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Viewer : null;
  const listeners = new Set<() => void>();
  let ready = false;
  let stopped = false;
  let again: NodeJS.Timeout | undefined;
  let look: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  return {
    state: () => machine && { name: machine.name ?? "3D machine", about: machine.about ?? "", address: machine.address, ready },
    onChange: (listener) => void listeners.add(listener),
    async start() {
      if (!machine) return null;
      const port = await freePort();
      const connect = () => {
        // It lives as long as this connection, so nothing stays behind on the other side.
        child = spawn(SSH, ["-F", "none", "-tt", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${port}:127.0.0.1:${VIEWER_PORT}`, ...login(), `agent@${machine.address}`, machine.command], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
        child.on("error", () => {});
        child.on("close", () => { if (!stopped) again = setTimeout(connect, 10_000); });
      };
      const check = async () => {
        const now = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(4000) }).then(() => true, () => false);
        if (stopped) return;
        if (now !== ready) { ready = now; for (const listener of listeners) listener(); }
        look = setTimeout(check, ready ? 15_000 : 3000);
      };
      connect();
      void check();
      return port;
    },
    stop() { stopped = true; clearTimeout(again); clearTimeout(look); child?.kill(); },
  };
}
