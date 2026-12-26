import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Runs in a VM. Installs an MCP server when it has to be, starts it as an agent would, and says which tools it has. */
type Wire = { name: string; install: string; command?: string; args?: string[]; env?: { name: string; value: string }[]; url?: string; headers?: { name: string; value: string }[] };
const wanted = JSON.parse(readFileSync(0, "utf8")) as Wire;
const answer = (result: { tools?: string[]; version?: string; error?: string }): never => {
  console.log(JSON.stringify(result));
  process.exit(0);
};
const last = (text: string) => text.trim().slice(-600);
const pairs = (list: { name: string; value: string }[] = []) => Object.fromEntries(list.map(({ name, value }) => [name, value]));
const env = { ...process.env, DEBIAN_FRONTEND: "noninteractive", ...(wanted.url ? {} : pairs(wanted.env)) };

if (wanted.install) {
  const folder = join(homedir(), ".agent-comms", "mcp");
  const mark = join(folder, wanted.name);
  const now = createHash("sha256").update(wanted.install).digest("hex");
  if (!existsSync(mark) || readFileSync(mark, "utf8") !== now) {
    const done = spawnSync("bash", ["-e", "-o", "pipefail", "-c", wanted.install], { cwd: homedir(), env, encoding: "utf8", timeout: 20 * 60_000, stdio: ["ignore", "pipe", "pipe"] });
    if (done.status !== 0) answer({ error: `Installing it failed. ${last(done.stderr || done.stdout || String(done.error ?? ""))}` });
    mkdirSync(folder, { recursive: true });
    writeFileSync(mark, now);
  }
}

const HELLO = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent-comms", version: "0.1.0" } };
const found = (hello: any, tools: any) => answer({ tools: (tools?.tools ?? []).map((tool: { name: string }) => tool.name), version: String(hello?.serverInfo?.version ?? "") });

async function remote(): Promise<void> {
  let session: string | null = null;
  const ask = async (id: number | undefined, method: string, params?: unknown) => {
    const reply = await fetch(wanted.url!, { method: "POST", signal: AbortSignal.timeout(30_000), body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}), ...pairs(wanted.headers) } });
    session = reply.headers.get("mcp-session-id") ?? session;
    const text = await reply.text();
    if (reply.status === 401 || reply.status === 403) answer({ error: "It wants a key. Add it under Keys, for example: Authorization=Bearer YOUR-KEY" });
    if (!reply.ok) answer({ error: `It answered ${reply.status}. ${last(text).slice(0, 200)}` });
    if (id === undefined) return undefined;
    const all = /^(event|data|id|:)/m.test(text) && !text.trim().startsWith("{") ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5))) : [JSON.parse(text)];
    const said = all.find((one) => one.id === id);
    if (said?.error) answer({ error: String(said.error.message) });
    return said?.result;
  };
  const hello = await ask(1, "initialize", HELLO);
  await ask(undefined, "notifications/initialized");
  found(hello, await ask(2, "tools/list", {}));
}
function local(): void {
  const child = spawn(wanted.command!, wanted.args ?? [], { env, cwd: join(homedir(), "src"), stdio: "pipe" });
  let [out, err, hello] = ["", "", null as unknown];
  const say = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const end = (result: Parameters<typeof answer>[0]) => { child.kill(); answer(result); };
  // The first start of npx or uvx downloads it.
  setTimeout(() => end({ error: `It started, but gave no answer in 3 minutes. ${last(err)}` }), 180_000);
  child.on("error", (error) => answer({ error: /ENOENT/.test(error.message) ? `There is no program named ${wanted.command} in the VM. Add instructions that say how to install it. This is tried again after that.` : error.message }));
  child.on("close", (code) => answer({ error: `It ended with code ${code}. ${last(err || out)}` }));
  child.stdin.on("error", () => {});
  child.stderr.on("data", (data) => (err += data));
  child.stdout.on("data", (data) => {
    out += data;
    for (let at; (at = out.indexOf("\n")) >= 0; out = out.slice(at + 1)) {
      let line;
      try { line = JSON.parse(out.slice(0, at)); } catch { continue; }
      if (line.error && line.id) end({ error: String(line.error.message) });
      if (line.id === 1) { hello = line.result; say({ method: "notifications/initialized" }); say({ id: 2, method: "tools/list", params: {} }); }
      if (line.id === 2) { child.removeAllListeners("close"); child.kill(); found(hello, line.result); }
    }
  });
  say({ id: 1, method: "initialize", params: HELLO });
}
if (wanted.url) await remote().catch((error: Error) => answer({ error: `It could not be reached. ${error.message}` }));
else local();
