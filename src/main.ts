import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agents } from "./agents.ts";
import { Board, LEADER } from "./board.ts";
import { openDatabase } from "./db.ts";
import { DEFAULT_PORT, HOME, SERVER_FILE } from "./home.ts";
import { keepRunning, outcome } from "./launch.ts";
import { Looked, PICTURE_COMMAND } from "./looked.ts";
import { McpUpdates, wire } from "./mcp.ts";
import { machines, vmHost } from "./machines.ts";
import { checkBranch } from "./leaks.ts";
import { version, watchReleases } from "./release.ts";
import type { Step } from "./release.ts";
import { Results } from "./results.ts";
import { startServer } from "./server.ts";
import { VmKeeper } from "./vm-keeper.ts";
import { viewer } from "./viewer.ts";
import { SignIns } from "./sign-in.ts";
import { inVm, openAgent, openTerminal, startVms } from "./vms.ts";
import { unseal } from "./secret.ts";
import { UsageWatch } from "./usage.ts";
import { startWaker } from "./waker.ts";
import { startWatcher } from "./watcher.ts";

// The board is a child of the program that was started, which can so replace it by a newer version.
if (!process.connected) await keepRunning(join(HOME, "board.sqlite"));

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
board.clearUpQuestions();
board.forgetWakes();
const last = outcome();
if (last) board.noteUpdate(last);
const vmOf = (name: string) => board.vms().find((vm) => vm.name === name)!;
const signIns = new SignIns(async (vm, command, seconds) => inVm(vmOf(vm), command, "", seconds), (vm, command) => openTerminal(vmOf(vm), command), (vm) => agents.signedIn(vm));
const agents = new Agents(board, (name, program, start) => openAgent(vmOf(name), program, start), (name) => vms.deliver(name), undefined,
  async (vm) => Promise.all(board.mcpFor(vm).map(async (s) => wire({ ...s, env: s.sealed ? JSON.parse(await unseal(s.sealed)) : {} }))), undefined, signIns, { looked: new Looked(join(HOME, "looked")), look: async (vm, path) => Buffer.from(await inVm(vmOf(vm), PICTURE_COMMAND, `${path}\n`), "base64") });
const threeD = viewer({ start: (vm) => vmHost.start(vm), driver: vmHost.viewer.driver });
const helper = machines(board, vmHost, threeD, (seat) => agents.idleOrBusy(seat) === "busy");
const keeper = new VmKeeper(board, { act: helper.installed() ? async (action, name) => (await helper.act(action === "add" ? { action, like: name } : { action, name })) as { vm?: string } : null, agents, cli });

const opened = async (kind: "github" | "mistral") => (await Promise.allSettled(board.usedKeys(kind).map(({ sealed }) => unseal(sealed)))).flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
const results = new Results(join(HOME, "results"));
const usage = new UsageWatch();
const updates = new McpUpdates(() => board.mcp());
const stopUpdates = updates.start();
let leaving = false;
/** The version that takes over once the board has stopped. */
let next: Step | null = null;
function whenQuiet(): void {
  leaving = true;
  if (!agents.working().length) void stop(ON_PURPOSE);
}
agents.onOutput(() => {
  // Later, so that the end of the turn is written down first.
  if (leaving) setTimeout(() => { if (leaving && !agents.working().length) void stop(ON_PURPOSE); }, 500);
});
agents.onOutput(() => setTimeout(() => helper.due(), 500));
helper.onChange(() => agents.goAhead());
setInterval(() => helper.due(), 15_000).unref();
// The port also keeps a second copy from starting on the same database.
const server = await startServer(board, {
  port: Number(process.env.AGENT_COMMS_PORT ?? DEFAULT_PORT),
  leaderKey,
  cli,
  machines: helper,
  agents,
  keeper,
  usage,
  signIns,
  updates,
  viewer: threeD,
  leaks: async (repo, base, branch) => {
    const github = await opened("github");
    return checkBranch(repo, base, branch, github, [...github, ...(await opened("mistral")), leaderKey]);
  },
  results: { open: (id, repo, branch, product) => results.open(id, repo, branch, () => opened("github"), product) },
  leave: {
    now: () => { next = null; void stop(ON_PURPOSE); }, whenQuiet: () => { next = null; whenQuiet(); }, stay: () => { leaving = false; next = null; }, get leaving() { return leaving; },
    update: (step, now) => { next = step; if (now) void stop(ON_PURPOSE); else whenQuiet(); }, get updating() { return next?.to ?? null; },
  },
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
  reachable: (seat) => agents.reachable(seat) && !agents.chooses(seat),
  // It finds none when the sleep is still short, and that is fine.
  endSleep: async (vm) => void await inVm(vmOf(vm), "pkill -x -u agent -O 60 sleep || true"),
}, { browseMinutes, cli });
const vms = startVms(board, { viewerPort: await threeD.start(), openPort: server.openPort, keysChanged: (vm) => agents.keysChanged(vm), signIns });
const stopKeeper = keeper.start();
const stopWatcher = startWatcher(board, unseal);
const stopUsage = usage.start(board, unseal, agents);
const stopReleases = watchReleases(board);
showPage(server.port, leaderKey);
console.log(`agent-comms ${version()} is running on http://127.0.0.1:${server.port}`);
console.log("Your link: node src/cli.ts open");
process.send?.({ running: true });

let closing = false;
/** The tray app starts the board again after any other end than this one. */
const ON_PURPOSE = 3;
async function stop(code = 0): Promise<void> {
  if (closing) return;
  closing = true;
  stopWaker();
  stopKeeper();
  stopUpdates();
  stopWatcher();
  stopUsage();
  stopReleases();
  results.close();
  vms.stop();
  threeD.stop();
  signIns.closeAll();
  agents.closeAll();
  // It paused only to stop, so the next start goes on by itself.
  if (leaving) board.pause(LEADER, false);
  await server.close();
  db.close();
  if (next && code === ON_PURPOSE && process.connected) await new Promise((resolve) => process.send!({ update: next }, resolve));
  process.exit(code);
}
process.on("SIGTERM", () => void stop());
process.on("disconnect", () => void stop());
process.on("SIGINT", () => {
  const working = agents.working();
  if (leaving || !working.length) return void stop();
  console.log(`Waiting until ${working.join(", ")} can stop. Press Ctrl+C again to stop at once.`);
  agents.pause(LEADER);
  next = null;
  whenQuiet();
});
