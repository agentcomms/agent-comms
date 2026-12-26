import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { KEYS, login, SSH } from "./vms.ts";

/** Where the browser of the 3D machine shows up inside each agent's VM. look.ts knows the same number. */
export const VIEWER_PORT = 47601;
/** A machine with a graphics card that all agents share: its address, and the command that starts a Playwright server there on 127.0.0.1:47601. */
type Viewer = { address: string; command: string };
const FILE = join(KEYS, "viewer.json");

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});

/** Keeps the browser of the 3D machine running. Gives the port on this PC that leads to it, or null when there is no such machine. */
export async function startViewer(): Promise<{ port: number | null; stop(): void }> {
  if (!existsSync(FILE)) return { port: null, stop() {} };
  const { address, command } = JSON.parse(readFileSync(FILE, "utf8")) as Viewer;
  const port = await freePort();
  let stopped = false;
  let again: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const start = () => {
    // It lives as long as this connection, so nothing stays behind on the other side.
    child = spawn(SSH, ["-F", "none", "-tt", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${port}:127.0.0.1:${VIEWER_PORT}`, ...login(), `agent@${address}`, command], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {});
    child.on("close", () => { if (!stopped) again = setTimeout(start, 10_000); });
  };
  start();
  return { port, stop() { stopped = true; clearTimeout(again); child?.kill(); } };
}
