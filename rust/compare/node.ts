// The Node server on a home, without agents, VMs or network: the same options as rust/src/main.rs.
import { join } from "node:path";
import { Board } from "../../src/board.ts";
import { openDatabase } from "../../src/db.ts";
import { startServer } from "../../src/server.ts";
import { checkBranch } from "../../src/leaks.ts";
import { McpUpdates, newer } from "../../src/mcp.ts";
import { UsageWatch } from "../../src/usage.ts";
globalThis.fetch = (async () => { throw new Error("off"); }) as any;
const board = new Board(openDatabase(join(process.env.AGENT_COMMS_HOME!, "board.sqlite")));
board.tellNewRoles(); board.clearUpQuestions(); board.forgetWakes();
let leaving = false;
await startServer(board, { port: Number(process.env.AGENT_COMMS_PORT), leaderKey: "k", cli: "cli.ts", usage: new UsageWatch(),
  updates: new McpUpdates(() => board.mcp() as any, (s) => newer(s)),
  leaks: (repo, base, branch) => checkBranch(repo, base, branch, [], ["k"]),
  results: async () => { throw new Error("off"); },
  leave: { now() {}, whenQuiet() {}, stay() {}, get leaving() { return leaving; } } } as any);
console.log("running");
