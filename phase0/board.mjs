// Shell client for agents and the test operator.
//   node board.mjs join CODE | inbox | post dev-b,human "text" | read M-1
//   node board.mjs admin seat dev-a | admin duty dev-a off | admin post dev-a "text" [urgent] | admin state
// The agent login is filed under T3CODE_THREAD_ID, so agents in one folder stay separate.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const run = process.env.BOARD_RUN_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "run");
const port = Number(process.env.BOARD_PORT ?? 47631);
const [command, ...rest] = process.argv.slice(2);

async function post(path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

async function admin([method, name, value, flag]) {
  const { adminKey } = JSON.parse(readFileSync(join(run, "admin.json"), "utf8"));
  const args =
    method === "post" ? { to: name.split(","), text: value, urgent: flag === "urgent" } : { name, duty: value };
  return post(`admin/${method}`, { args }, { "x-admin-key": adminKey });
}

async function agent() {
  const thread = process.env.T3CODE_THREAD_ID;
  if (!thread) throw new Error("T3CODE_THREAD_ID is not set in this shell.");
  const sessions = join(run, "sessions");
  // Delegated thread ids contain ":" and "%", which are not safe in file names.
  const file = join(sessions, `${createHash("sha256").update(thread).digest("hex")}.json`);
  const meta = { via: "cli", cwd: process.cwd(), thread };
  let token = null;
  try {
    token = JSON.parse(readFileSync(file, "utf8")).token;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const args = {
    join: () => ({ code: rest[0] }),
    inbox: () => ({}),
    post: () => ({ to: (rest[0] ?? "").split(",").filter(Boolean), text: rest[1] }),
    read: () => ({ id: rest[0] }),
  }[command];
  if (!args) throw new Error("Use: join CODE | inbox | post SEATS TEXT | read ID");
  const result = await post(`tool/board_${command}`, { args: args(), token, meta });
  if (result.token) {
    mkdirSync(sessions, { recursive: true });
    writeFileSync(file, JSON.stringify({ token: result.token }), { mode: 0o600 });
    delete result.token;
  }
  return result;
}

try {
  console.log(JSON.stringify(await (command === "admin" ? admin(rest) : agent()), null, 1));
} catch (error) {
  console.error(`board: ${error.message}`);
  process.exitCode = 1;
}
