import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Board } from "./board.ts";
import { openDatabase } from "./db.ts";
import { DEFAULT_PORT, HOME, SERVER_FILE } from "./home.ts";
import { t3Runner } from "./runner-t3.ts";
import { startServer } from "./server.ts";
import { startWaker } from "./waker.ts";

mkdirSync(HOME, { recursive: true });
const cli = join(import.meta.dirname, "cli.ts");
const known = existsSync(SERVER_FILE) ? (JSON.parse(readFileSync(SERVER_FILE, "utf8")) as { leaderKey?: string }) : {};
const leaderKey = known.leaderKey ?? randomBytes(24).toString("base64url");
const db = openDatabase(join(HOME, "board.sqlite"));
const board = new Board(db);

// The port also keeps a second copy from starting on the same database.
const server = await startServer(board, {
  port: Number(process.env.AGENT_COMMS_PORT ?? DEFAULT_PORT),
  leaderKey,
  cli,
});
writeFileSync(SERVER_FILE, JSON.stringify({ port: server.port, leaderKey }), { mode: 0o600 });

const t3 = process.env.T3CODE_CLI_PATH;
const browseMinutes = Number(process.env.AGENT_COMMS_BROWSE_MINUTES ?? 30);
const stopWaker = t3 ? startWaker(board, t3Runner(t3), { browseMinutes, cli }) : () => {};
console.log(`agent-comms is running on http://127.0.0.1:${server.port}`);
console.log("Your link: node src/cli.ts open");
if (!t3) console.log("T3CODE_CLI_PATH is not set, so agents are not woken. Start the board from a T3 Code terminal, or set it.");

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
