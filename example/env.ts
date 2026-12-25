import { join } from "node:path";

// Import this before anything of the board. It keeps the example apart from the leader's own board.
process.env.AGENT_COMMS_HOME ??= join(import.meta.dirname, "..", "data", "example");
process.env.AGENT_COMMS_PORT ??= "47700";
process.env.AGENT_COMMS_FIRST_VM ??= "101";
