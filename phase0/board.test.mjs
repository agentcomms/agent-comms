// node --test phase0/board.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const here = dirname(fileURLToPath(import.meta.url));
const run = mkdtempSync(join(tmpdir(), "board-"));
const env = { ...process.env, BOARD_RUN_DIR: run, BOARD_PORT: "47632" };
let server;

const start = (file, args = [], extra = {}) => spawn(process.execPath, [join(here, file), ...args], { env: { ...env, ...extra } });
const cli = (thread, ...args) =>
  new Promise((resolve) => {
    const child = start("board.mjs", args, { T3CODE_THREAD_ID: thread });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, err, json: out ? JSON.parse(out) : null }));
  });
const admin = async (...args) => (await cli("x", "admin", ...args)).json;

function adapter() {
  const child = start("mcp-adapter.mjs");
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)(message);
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const { result } = await rpc("tools/call", { name, arguments: args });
    const body = result.content[0].text;
    return result.isError ? { error: body } : JSON.parse(body);
  };
  return { rpc, call, stop: () => child.kill() };
}

before(async () => {
  server = start("server.mjs");
  await new Promise((resolve, reject) => {
    server.stdout.once("data", resolve);
    server.once("exit", () => reject(new Error("server did not start")));
  });
});
after(() => {
  server.kill();
  rmSync(run, { recursive: true, force: true });
});

test("two adapters are two agents, and the login is never shown", async () => {
  const a = adapter();
  const b = adapter();
  const codeA = (await admin("seat", "dev-a")).code;
  const codeB = (await admin("seat", "dev-b")).code;
  assert.match((await a.call("board_inbox")).error, /Not joined/);
  const joined = await a.call("board_join", { code: codeA });
  assert.equal(joined.seat, "dev-a");
  assert.equal(joined.token, undefined);
  assert.equal((await b.call("board_join", { code: codeB })).seat, "dev-b");
  assert.match((await b.call("board_join", { code: codeA })).error, /already used/);
  const { posted } = await a.call("board_post", { to: ["dev-b"], text: "hello" });
  assert.equal((await a.call("board_inbox")).messages.length, 0);
  const [message] = (await b.call("board_inbox")).messages;
  assert.deepEqual([message.from, message.id], ["dev-a", posted]);
  assert.equal((await b.call("board_inbox")).messages.length, 0);
  assert.equal((await a.call("board_read", { id: posted })).message.readBy[0], "dev-b");
  // A replaced seat locks out the old login.
  await admin("seat", "dev-a");
  assert.match((await a.call("board_inbox")).error, /Not joined/);
  a.stop();
  b.stop();
});

test("shell clients in one folder are kept apart by thread", async () => {
  const t1 = "thread:delegated-task:command%3Amcp%3A1%3Adelegate-task%3Aa";
  const t2 = "thread:delegated-task:command%3Amcp%3A1%3Adelegate-task%3Ab";
  const one = (await admin("seat", "dev-c")).code;
  const two = (await admin("seat", "dev-d")).code;
  assert.equal((await cli(t1, "join", one)).json.seat, "dev-c");
  assert.equal((await cli(t2, "join", two)).json.seat, "dev-d");
  await admin("post", "dev-c", "only for c", "urgent");
  assert.equal((await cli(t2, "inbox")).json.messages.length, 0);
  const got = (await cli(t1, "inbox")).json.messages;
  assert.deepEqual([got.length, got[0].urgent, got[0].from], [1, true, "human"]);
  assert.equal((await cli("t3", "inbox")).code, 1);
  assert.equal((await cli(t1, "post", "nobody", "x")).code, 1);
});

test("20 parallel joins with one code give one winner", async () => {
  const { code } = await admin("seat", "dev-e");
  const { port } = JSON.parse(readFileSync(join(run, "admin.json"), "utf8"));
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      fetch(`http://127.0.0.1:${port}/tool/board_join`, { method: "POST", body: JSON.stringify({ args: { code } }) }),
    ),
  );
  assert.equal(results.filter((r) => r.ok).length, 1);
});

test("admin calls need the key", async () => {
  const response = await fetch("http://127.0.0.1:47632/admin/state", { method: "POST", body: "{}" });
  assert.equal(response.status, 403);
});
