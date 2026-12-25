// Stdio MCP adapter: one login per process, held in memory only.
// `meta` lets the test see whether two agents share one adapter process.
import readline from "node:readline";

const port = Number(process.env.BOARD_PORT ?? 47631);
let token = null;
const meta = {
  via: "mcp",
  pid: process.pid,
  ppid: process.ppid,
  cwd: process.cwd(),
  thread: process.env.T3CODE_THREAD_ID ?? null,
};

const text = { type: "string" };
const schema = (properties) => ({ type: "object", properties, required: Object.keys(properties) });
const tools = [
  { name: "board_join", description: "Log in to the team board with your one-time code. Do this first.", inputSchema: schema({ code: text }) },
  { name: "board_inbox", description: "Read new messages addressed to you. Call it between work steps.", inputSchema: schema({}) },
  { name: "board_post", description: "Send a message. `to` lists seats, or [\"all\"], or [\"human\"].", inputSchema: schema({ to: { type: "array", items: text }, text }) },
  { name: "board_read", description: "Read any message by id, such as M-3.", inputSchema: schema({ id: text }) },
];

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

async function call(name, args) {
  const response = await fetch(`http://127.0.0.1:${port}/tool/${name}`, {
    method: "POST",
    body: JSON.stringify({ args, token, meta }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  if (result.token) {
    token = result.token;
    delete result.token; // The agent never sees its login.
  }
  return result;
}

async function handle({ id, method, params }) {
  if (id === undefined) return;
  if (method === "initialize") {
    return send({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-comms-phase0", version: "0.0.0" },
      },
    });
  }
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/list") return send({ id, result: { tools } });
  if (method === "tools/call") {
    try {
      if (!tools.some((t) => t.name === params.name)) throw new Error(`Unknown tool ${params.name}`);
      const result = await call(params.name, params.arguments ?? {});
      return send({ id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
    } catch (error) {
      return send({ id, result: { isError: true, content: [{ type: "text", text: error.message }] } });
    }
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  try {
    handle(JSON.parse(line));
  } catch {
    send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
}
