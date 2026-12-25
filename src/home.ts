import { join, resolve } from "node:path";

/** Where the database, the logins and the leader's key are kept. */
export const HOME = resolve(process.env.AGENT_COMMS_HOME ?? join(import.meta.dirname, "..", "data"));
/** Written by the running server: { port, leaderKey }. */
export const SERVER_FILE = join(HOME, "server.json");
export const DEFAULT_PORT = 47600;
