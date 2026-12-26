import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agents } from "./agents.ts";
import { Board } from "./board.ts";
import { openDatabase } from "./db.ts";
import { DEFAULT_PORT, HOME, SERVER_FILE } from "./home.ts";
import { McpUpdates, wire } from "./mcp.ts";
import { machines } from "./machines.ts";
import { startServer } from "./server.ts";
import { VmKeeper } from "./vm-keeper.ts";
import { viewer } from "./viewer.ts";
import { inVm, openVibe, startVms } from "./vms.ts";
import { unseal } from "./secret.ts";
import { UsageWatch } from "./usage.ts";
import { startWaker } from "./waker.ts";
import { startWatcher } from "./watcher.ts";

/** With --open, for the double-click file: show the page in the browser. */
function showPage(port: number, key: string): void {
  if (!process.argv.includes("--open") || process.platform !== "win32") return;
  spawn("rundll32", ["url.dll,FileProtocolHandler", `http://127.0.0.1:${port}/#${key}`], { detached: true, stdio: "ignore" }).unref();
}

mkdirSync(HOME, { recursive: true });
const cli = join(import.meta.dirname, "cli.ts");
const known = existsSync(SERVER_FILE) ? (JSON.parse(readFileSync(SERVER_FILE, "utf8")) as { port?: number; leaderKey?: string }) : {};
const leaderKey = known.leaderKey ?? randomBytes(24).toString("base64url");
const db = openDatabase(join(HOME, "board.sqlite"));
const board = new Board(db);
board.tellNewRoles();
board.forgetWakes();
const agents = new Agents(board, (name, folder) => openVibe(board.vms().find((vm) => vm.name === name)!, folder), (name) => vms.deliver(name), undefined,
  async (vm) => Promise.all(board.mcpFor(vm).map(async (s) => wire({ ...s, env: s.sealed ? JSON.parse(await unseal(s.sealed)) : {} }))));
const helper = machines(board);
const keeper = new VmKeeper(board, { act: helper.installed() ? async (action, name) => (await helper.act(action === "add" ? { action, like: name } : { action, name })) as { vm?: string } : null, agents, cli });

const usage = new UsageWatch();
const updates = new McpUpdates(() => board.mcp());
const stopUpdates = updates.start();
// The port also keeps a second copy from starting on the same database.
const threeD = viewer();
const server = await startServer(board, {
  port: Number(process.env.AGENT_COMMS_PORT ?? DEFAULT_PORT),
  leaderKey,
  cli,
  machines: helper,
  agents,
  keeper,
  usage,
  updates,
  viewer: threeD,
}).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") throw error;
  console.log("The board is already running, so this copy closes.");
  if (known.port && known.leaderKey) showPage(known.port, known.leaderKey);
  process.exit(0);
});
writeFileSync(SERVER_FILE, JSON.stringify({ port: server.port, leaderKey }), { mode: 0o600 });

const browseMinutes = Number(process.env.AGENT_COMMS_BROWSE_MINUTES ?? 30);
const stopWaker = startWaker(board, {
  state: async (seat) => agents.idleOrBusy(seat),
  send: (seat, text) => agents.send(seat, { kind: "board", text }),
  doing: (seat) => agents.of(seat).doing,
  cutOff: (seat) => agents.cutOff(seat),
  restart: (seat) => agents.restart(seat),
  // It finds none when the sleep is still short, and that is fine.
  endSleep: async (vm) => void await inVm(board.vms().find((v) => v.name === vm)!, "pkill -x -u agent -O 60 sleep || true"),
}, { browseMinutes, cli });
const vms = startVms(board, { viewerPort: await threeD.start(), openPort: server.openPort, keysChanged: (vm) => agents.keysChanged(vm) });
const stopKeeper = keeper.start();
const stopWatcher = startWatcher(board, unseal);
const stopUsage = usage.start(board, unseal);
showPage(server.port, leaderKey);
console.log(`agent-comms is running on http://127.0.0.1:${server.port}`);
console.log("Your link: node src/cli.ts open");

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    stopWaker();
    stopKeeper();
    stopUpdates();
    stopWatcher();
    stopUsage();
    vms.stop();
    threeD.stop();
    agents.closeAll();
    await server.close();
    db.close();
    process.exit(0);
  });
}
