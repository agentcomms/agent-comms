import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Board } from "./board.ts";
import { openDatabase } from "./db.ts";
import { DEFAULT_PORT, HOME, SERVER_FILE } from "./home.ts";
import { t3Runner } from "./runner-t3.ts";
import { startServer } from "./server.ts";
import { startWaker } from "./waker.ts";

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

// The port also keeps a second copy from starting on the same database.
const server = await startServer(board, {
  port: Number(process.env.AGENT_COMMS_PORT ?? DEFAULT_PORT),
  leaderKey,
  cli,
}).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") throw error;
  console.log("The board is already running, so this copy closes.");
  if (known.port && known.leaderKey) showPage(known.port, known.leaderKey);
  process.exit(0);
});
writeFileSync(SERVER_FILE, JSON.stringify({ port: server.port, leaderKey }), { mode: 0o600 });

// Outside a T3 terminal the variable is missing, but T3 keeps its command in a fixed place.
const usual = join(homedir(), ".t3", "bin", process.platform === "win32" ? "t3.cmd" : "t3");
const t3 = process.env.T3CODE_CLI_PATH ?? (existsSync(usual) ? usual : "");
const browseMinutes = Number(process.env.AGENT_COMMS_BROWSE_MINUTES ?? 30);
const stopWaker = t3 ? startWaker(board, t3Runner(t3), { browseMinutes, cli }) : () => {};
showPage(server.port, leaderKey);
console.log(`agent-comms is running on http://127.0.0.1:${server.port}`);
console.log("Your link: node src/cli.ts open");
if (!t3) console.log("The T3 Code command was not found, so agents are not woken. Open T3 Code once, then start the board again.");

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    stopWaker();
    await server.close();
    db.close();
    process.exit(0);
  });
}
