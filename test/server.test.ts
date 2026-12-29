import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { Agents } from "../src/agents.ts";
import { Board, LEADER } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { unseal } from "../src/secret.ts";
import { startServer } from "../src/server.ts";
import { SignIns } from "../src/sign-in.ts";

const home = mkdtempSync(join(tmpdir(), "agent-comms-"));
const source = join(import.meta.dirname, "..", "src");
const env = { ...process.env, AGENT_COMMS_HOME: home, AGENT_COMMS_PORT: "0" };
let server: ChildProcess;
let url = "";
let key = "";

async function start() {
  // With this channel it is the board itself, and not the program that keeps it.
  server = spawn(process.execPath, [join(source, "main.ts")], { env, stdio: ["ignore", "pipe", "inherit", "ipc"] });
  await new Promise<void>((resolve, reject) => {
    server.stdout!.on("data", (data) => String(data).includes("running") && resolve());
    server.once("exit", () => reject(new Error("The board did not start.")));
  });
  const file = JSON.parse(readFileSync(join(home, "server.json"), "utf8"));
  url = `http://127.0.0.1:${file.port}`;
  key = file.leaderKey;
}
const stop = () => new Promise((resolve) => (server.once("exit", resolve), server.kill()));
before(start);
after(async () => {
  await stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

const work = mkdtempSync(join(tmpdir(), "agent-comms-work-"));
function cli(thread: string, ...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(source, "cli.ts"), ...args], { cwd: work, env: { ...env, AGENT_COMMS_THREAD: thread } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}
const codeIn = (brief: string) => /join ([0-9A-F]{10})/.exec(brief)![1]!;
const leader = (action: string, input: object, headers: Record<string, string> = {}) =>
  fetch(`${url}/leader/${action}`, { method: "POST", headers: { cookie: `board=${key}`, ...headers }, body: JSON.stringify(input) });
const ok = async (run: Promise<{ code: number | null; out: string; err: string }>) => {
  const { code, out, err } = await run;
  assert.equal(code, 0, err);
  return out;
};

test("a coordinator builds a team and a dev finishes a task, across a restart", async () => {
  const lead = "thread:lead%3A1";
  const dev = "thread:dev%3A1";
  const joined = await ok(cli(lead, "join", codeIn(await ok(cli("", "start-team")))));
  assert.ok(!joined.includes("token"));
  await ok(cli(dev, "join", codeIn(await ok(cli(lead, "seat", "dev-a")))));
  await ok(cli(lead, "task", "Export", "--summary", "People can save their work.", "--body", "Add it", "--path", "src/export", "--to", "dev-a"));
  assert.match(await ok(cli(dev, "claim", "T-1")), /"status": "claimed"/);
  await stop();
  assert.match((await cli(dev, "inbox")).err, /does not answer/);
  await start();
  assert.equal((await leader("post", { to: "dev-a", text: "use semicolons" })).status, 200);
  assert.match(await ok(cli(dev, "tasks")), /new board item/);
  assert.match(await ok(cli(dev, "save", "T-1", "--done", "one", "--next", "two")), /use semicolons/);
  await ok(cli(dev, "submit", "T-1", "--note", "tests pass"));
  assert.match((await cli(dev, "approve", "T-1", "--note", "x")).err, /other than the author/);
  await ok(cli(lead, "approve", "T-1", "--note", "read it"));
  const wrong = await cli("thread:stranger", "inbox");
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /not joined/);
  assert.match((await cli(dev, "save", "--nope")).err, /^board: /);
});

test("shared files reach an agent's folder and come back, without losing an edit", async () => {
  const brief = async (name: string) => (await (await leader("seat", { name })).json()).code as string;
  await ok(cli("t:x", "join", await brief("dev-x")));
  await ok(cli("t:y", "join", await brief("dev-y")));
  const save = (value: string, base?: number) =>
    leader("file_save", { path: "everyone/bin/tool", base64: Buffer.from(value).toString("base64"), base });
  assert.equal((await save("one")).status, 200);
  assert.match(await ok(cli("t:x", "pull")), /to PATH/);
  const tool = join(work, ".board", "everyone", "bin", "tool");
  assert.equal(readFileSync(tool, "utf8"), "one");
  await save("two", 1);
  await ok(cli("t:x", "pull"));
  assert.equal(readFileSync(tool, "utf8"), "two");
  writeFileSync(tool, "mine");
  await save("three", 2);
  assert.match(await ok(cli("t:x", "pull")), /not_replaced/);
  assert.equal(readFileSync(tool, "utf8"), "mine");
  assert.match((await cli("t:x", "put", tool)).err, /You can write in/);
  const notes = join(work, "notes.md");
  for (const value of ["a", "b"]) {
    writeFileSync(notes, value);
    await ok(cli("t:x", "put", notes));
  }
  await ok(cli("t:y", "pull", "agents/dev-x"));
  assert.equal(readFileSync(join(work, ".board", "agents", "dev-x", "notes.md"), "utf8"), "b");
  const big = await leader("file_save", { path: "big.bin", base64: Buffer.alloc(4_900_000).toString("base64") });
  assert.equal(big.status, 200);
});

test("20 agents that claim at once give one owner", async () => {
  const seat = (name: string) => leader("seat", { name }).then((r) => r.json()).then((s) => s.code as string);
  const tokens: string[] = [];
  for (let i = 0; i < 20; i++) {
    const response = await fetch(`${url}/agent/join`, { method: "POST", body: JSON.stringify({ code: await seat(`w-${i}`) }) });
    tokens.push((await response.json()).token);
  }
  const { id } = await (await leader("task_create", { title: "One", body: "x" })).json();
  const claims = await Promise.all(
    tokens.map((token) =>
      fetch(`${url}/agent/task_update`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ id, action: "claim" }),
      }),
    ),
  );
  assert.equal(claims.filter((c) => c.ok).length, 1);
});

test("other websites, other hosts and agents cannot act as the leader", async () => {
  assert.equal((await leader("state", {}, { origin: "http://evil.test" })).status, 403);
  assert.equal((await leader("state", {}, { cookie: "board=wrong" })).status, 401);
  assert.equal((await fetch(`${url}/leader/events`)).status, 401);
  assert.equal((await leader("constructor", {})).status, 404);
  assert.equal((await leader("post", { to: "general", text: "x".repeat(250_000) })).status, 413);
  const status = await new Promise((resolve) =>
    http.get(url, { headers: { host: "evil.test" } }, (r) => (r.resume(), resolve(r.statusCode))),
  );
  assert.equal(status, 403);
  const state = await (await leader("state", {})).text();
  assert.ok(!/_hash|"token/.test(state));
});

test("the web page is served and its link logs in", async () => {
  const link = (await ok(cli("", "open"))).trim();
  const login = await fetch(`${url}/leader/login`, { method: "POST", body: JSON.stringify({ key: link.split("#")[1] }) });
  assert.match(login.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
  // A second board on this PC leaves its cookie in the same browser.
  const own = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await leader("state", {}, { cookie: `board=other; board-1=other; ${own}` })).status, 200);
  for (const path of ["/", "/app.js", "/dom.js", "/layout.js", "/icon.svg", "/screen.js", "/terminal.js", "/device.js", "/codex.svg", "/claude.svg", "/style.css"]) assert.equal((await fetch(url + path)).status, 200);
});

test("a pasted key is stored encrypted and never comes back", { skip: process.platform !== "win32" }, async () => {
  const value = `github_pat_${"Zz9".repeat(20)}`;
  const saved = await leader("key_save", { name: "Fork", kind: "github", value });
  assert.equal(saved.status, 200);
  const state = await (await leader("state", {})).text();
  assert.ok(state.includes("Fork") && !state.includes(value) && !state.includes("sealed"));
  const db = new DatabaseSync(join(home, "board.sqlite"), { readOnly: true });
  const { sealed } = db.prepare("SELECT sealed FROM keys").get() as { sealed: string };
  db.close();
  assert.ok(!sealed.includes(value) && !Buffer.from(sealed, "base64").includes(value));
  assert.equal(await unseal(sealed), value);
  const wrong = await leader("key_save", { name: "Bad", kind: "github", value: "secret-thing-that-is-no-key" });
  assert.equal(wrong.status, 400);
  assert.ok(!(await wrong.text()).includes("secret-thing"));
});

test("the door for a VM leads only to the agents' part, as that VM", async () => {
  const board = new Board(openDatabase(":memory:"));
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.openSeat(LEADER, { name: "dev-a" });
  const { code } = board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" }) as { code: string };
  const running = await startServer(board, { port: 0, leaderKey: "k", cli: "cli.ts" });
  try {
    const door = `http://127.0.0.1:${await running.openPort("agent-1")}`;
    const post = (base: string, path: string, body: object, headers = {}) => fetch(base + path, { method: "POST", body: JSON.stringify(body), headers });
    assert.equal((await fetch(`${door}/`)).status, 404);
    assert.equal((await post(door, "/leader/state", {}, { cookie: "board=k" })).status, 404);
    assert.equal((await post(door, "/leader/login", { key: "k" })).status, 404);
    assert.equal((await post(`http://127.0.0.1:${running.port}`, "/agent/join", { code })).status, 400);
    const { token } = await (await post(door, "/agent/join", { code })).json();
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await post(door, "/agent/me", {}, headers)).status, 200);
    assert.equal((await post(`http://127.0.0.1:${running.port}`, "/agent/me", {}, headers)).status, 400);
  } finally {
    await running.close();
  }
});

test("a member moves into a new VM, or a free one, and starts there", async () => {
  const board = new Board(openDatabase(":memory:"));
  for (const name of ["dev-a", "dev-b", "dev-c"]) board.openSeat(LEADER, { name });
  board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
  const started: string[] = [];
  const agents = {
    drop() {}, onOutput() {}, onChange() {}, due() {}, of: () => ({ state: "off", since: 0, doing: "" }), start: (seat: string, text: string) => void started.push(`${seat} ${/join [0-9A-F]{10}/.test(text)}`),
    mustHaveKey(seat: string) { if (seat === "dev-c") throw new Error("no key"); },
  } as unknown as Agents;
  let made = 0;
  const room = 1;
  const machines = {
    installed: () => true, outdated: () => false, jobs: () => [], room: () => room, again: () => ({ action: "add" }), due() {}, onChange() {},
    async act() { made++; const name = `agent-${made}`; board.addVm(LEADER, { name, address: `10.87.0.${10 + made}` }); return { vm: name }; },
  };
  const running = await startServer(board, { port: 0, leaderKey: "k", cli: "cli.ts", agents, machines });
  const post = (action: string, body: object) => fetch(`http://127.0.0.1:${running.port}/leader/${action}`, { method: "POST", body: JSON.stringify(body), headers: { cookie: "board=k" } });
  try {
    assert.equal((await post("vm", { action: "add", seat: "dev-a" })).status, 200);
    assert.equal(board.seat("dev-a").vm, "agent-1");
    assert.equal(board.seat("dev-a").duty, "on");
    assert.equal((await post("vm", { action: "add", seat: "dev-a" })).status, 400);
    assert.equal((await post("vm", { action: "add", seat: "dev-c" })).ok, false);
    assert.equal(made, 1, "no VM is made for someone who cannot move in");
    await post("vm", { action: "add" });
    assert.equal(board.memberIn("agent-2"), null);
    assert.equal((await post("seat_vm", { seat: "dev-b", vm: "agent-2" })).status, 200);
    assert.deepEqual(started, ["dev-a true", "dev-b true"]);
    await post("seat_vm", { seat: "dev-b", vm: "" });
    assert.equal(board.seat("dev-b").vm, null);
    assert.equal(board.seat("dev-b").duty, "off");
  } finally {
    await running.close();
  }
});

test("a coordinator in a VM takes on a member, and the board makes its VM and starts it", async () => {
  const board = new Board(openDatabase(":memory:"));
  board.openSeat(LEADER, { name: "lead", role: "coordinator" });
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  const { code } = board.setVm(LEADER, { seat: "lead", vm: "agent-1" }) as { code: string };
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "x" });
  const started: string[] = [];
  const agents = { drop() {}, onOutput() {}, pauseNote: () => null, of: () => ({ state: "off", since: 0, doing: "" }), start: (seat: string) => void started.push(seat), mustHaveKey() {} } as unknown as Agents;
  const asked: object[] = [];
  let room = 0;
  const machines = {
    installed: () => true, outdated: () => false, jobs: () => [], room: () => room, again: () => ({ action: "add" }), due() {}, onChange() {},
    async act(input: object) { asked.push(input); board.addVm(LEADER, { name: "agent-2", address: "10.87.0.12" }); return { vm: "agent-2" }; },
  };
  const running = await startServer(board, { port: 0, leaderKey: "k", cli: "cli.ts", agents, machines });
  try {
    const door = `http://127.0.0.1:${await running.openPort("agent-1")}/agent`;
    const { token } = await (await fetch(`${door}/join`, { method: "POST", body: JSON.stringify({ code }) })).json();
    const seat = (body: object) => fetch(`${door}/seat`, { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${token}` } });
    assert.equal((await seat({ name: "dev-a", programs: ["no such; thing"] })).status, 400);
    assert.match(await (await seat({ name: "dev-a", role: "dev" })).text(), /No more VMs fit/);
    assert.equal(board.seats().some((s) => s.name === "dev-a"), false, "nobody without a place to run");
    room = 1;
    assert.match(await (await seat({ name: "dev-a", role: "dev", programs: ["browser"] })).text(), /dev-a is on the team/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(asked, [{ action: "add", seat: "dev-a", programs: ["browser"] }]);
    assert.equal(board.seat("dev-a").vm, "agent-2");
    assert.deepEqual(started, ["dev-a"]);
  } finally {
    await running.close();
  }
});

test("work with a key in it is not handed on", async () => {
  const board = new Board(openDatabase(":memory:"));
  const leaks = [{ what: "a GitHub key", file: "x.js", commit: "abc1234", ours: false }];
  const running = await startServer(board, { port: 0, leaderKey: "k", cli: "cli.ts", leaks: async () => ({ leaks: leaks.splice(0) }) });
  try {
    const { port } = running;
    const lead = board.login(board.join({ code: board.openSeat(LEADER, { name: "lead", role: "coordinator" }).code, thread: "l" }).token);
    const { token } = board.join({ code: board.openSeat(LEADER, { name: "dev", role: "dev" }).code, thread: "d" });
    const dev = board.login(token);
    board.createTask(lead, { summary: "s", title: "Page", body: "x", target: "https://github.com/me/site" });
    board.update(dev, { id: "T-1", action: "claim" });
    board.save(dev, { id: "T-1", done: "x", next: "y", branch: "page" });
    const submit = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/agent/task_update`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ id: "T-1", action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], pushed: true }) });
      return `${response.status} ${await response.text()}`;
    };
    assert.match(await submit(), /^400 .*Not handed on/);
    assert.equal(board.showTask(1).status, "claimed");
    assert.match(await submit(), /^200/);
    assert.equal(board.showTask(1).leaks, "None found in its commits.");
  } finally {
    running.close();
  }
});

test("the demo starts", async () => {
  const demo = spawn(process.execPath, [join(import.meta.dirname, "..", "example", "demo.ts")], { env: { ...process.env, AGENT_COMMS_PORT: String(20_000 + (process.pid % 20_000)) }, windowsHide: true });
  let words = "";
  try {
    await new Promise<void>((resolve) => {
      for (const from of [demo.stdout, demo.stderr]) from.on("data", (part) => { words += part; if (words.includes("Demo: http")) resolve(); });
      demo.once("exit", () => resolve());
    });
    assert.match(words, /Demo: http/);
  } finally {
    demo.kill();
  }
});

test("only the leader opens the terminal of a sign-in, and nothing of it is kept", async () => {
  const board = new Board(openDatabase(":memory:"));
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.openSeat(LEADER, { name: "dev-a", program: "claude" });
  board.openSeat(LEADER, { name: "dev-b" });
  const { code } = board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" }) as { code: string };
  const ECHO = "process.stdout.write('visit SECRET-LINK'); process.stdin.on('data', (d) => { process.stdout.write('typed ' + d); if (String(d).includes('\\r')) process.exit(0); })";
  const signIns = new SignIns(async () => '{"loggedIn": false}', () => spawn(process.execPath, ["-e", ECHO], { stdio: "pipe" }));
  await signIns.look("agent-1", "claude");
  const running = await startServer(board, { port: 0, leaderKey: "k", cli: "cli.ts", signIns });
  const base = `http://127.0.0.1:${running.port}`;
  const post = (path: string, body: object, headers: Record<string, string> = { cookie: "board=k" }, to = base) => fetch(to + path, { method: "POST", body: JSON.stringify(body), headers });
  const printed: string[] = [];
  const real = [console.log, console.error] as const;
  try {
    const door = `http://127.0.0.1:${await running.openPort("agent-1")}`;
    const { token } = await (await post("/agent/join", { code }, {}, door)).json();
    const agent = { authorization: `Bearer ${token}` };
    const wanted = { seat: "dev-a", way: "plan" };
    assert.equal((await post("/leader/terminal", wanted, {})).status, 401);
    assert.equal((await post("/leader/terminal", wanted, agent)).status, 401);
    assert.equal((await post("/leader/terminal", wanted, { cookie: "board=k" }, door)).status, 404);
    assert.equal((await post("/leader/terminal", wanted, { cookie: "board=k", origin: "http://evil.test" })).status, 403);
    assert.equal((await post("/agent/terminal", wanted, agent, door)).status, 404);
    assert.equal((await post("/leader/terminal", { seat: "dev-b", way: "plan" })).status, 400);
    assert.equal((await post("/leader/terminal", { seat: "dev-a", way: "bash" })).status, 400);

    console.log = console.error = (...words: unknown[]) => void printed.push(words.join(" "));
    const open = await post("/leader/terminal", wanted);
    assert.equal(open.headers.get("cache-control"), "no-store");
    const id = open.headers.get("x-terminal")!;
    assert.equal((await post("/leader/terminal_keys", { id, keys: "SECRET-CODE" }, agent)).status, 401);
    assert.equal((await post("/leader/terminal_keys", { id, keys: "SECRET-CODE\r" })).status, 200);
    const text = await open.text();
    assert.ok(text.includes("SECRET-LINK") && text.includes("SECRET-CODE"), text);
    assert.equal((await post("/leader/terminal_keys", { id, keys: "x" })).status, 400);

    const state = await (await post("/leader/state", {})).json();
    assert.deepEqual(state.seats[0].access, { state: "out", note: "" });
    assert.equal(state.programs.claude.ways.length, 3);
    assert.equal(state.programs.claude.ways[0].command, undefined);
    const kept = board.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => JSON.stringify(board.db.prepare(`SELECT * FROM "${t.name}"`).all()));
    assert.doesNotMatch([JSON.stringify(state), ...kept, ...printed].join(), /SECRET/);
  } finally {
    [console.log, console.error] = real;
    signIns.closeAll();
    await running.close();
  }
});

test("a member goes to another program and begins anew there", async () => {
  const board = new Board(openDatabase(":memory:"));
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.openSeat(LEADER, { name: "dev-a" });
  board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" });
  const done: string[] = [];
  let waits = false;
  const agents = { drop() {}, onOutput() {}, of: () => ({ state: "off", since: 0, doing: "" }), leave: (seat: string) => { done.push(`leave ${seat}`); return waits; }, start: (seat: string) => void done.push(`start ${seat}`), mustHaveKey() {} } as unknown as Agents;
  const running = await startServer(board, { port: 0, leaderKey: "k", cli: "cli.ts", agents });
  const change = (program: string) => fetch(`http://127.0.0.1:${running.port}/leader/agent_program`, { method: "POST", body: JSON.stringify({ seat: "dev-a", program }), headers: { cookie: "board=k" } });
  try {
    assert.equal((await change("claude")).status, 200);
    assert.deepEqual(done, ["leave dev-a"], "it never began, so nothing starts");
    board.setSession("dev-a", "s-1");
    assert.equal((await change("claude")).status, 200);
    assert.equal(done.length, 1);
    assert.equal((await change("vibe")).status, 200);
    assert.deepEqual(done.slice(1), ["leave dev-a", "start dev-a"]);
    assert.equal((await change("other")).status, 400);
    assert.equal(board.seat("dev-a").program, "vibe");
    // Changed again before it started there: it starts on the last one.
    board.db.exec("UPDATE seats SET session_id = NULL, sessions = '{}', thread_id = NULL");
    waits = true;
    assert.equal((await change("codex")).status, 200);
    assert.deepEqual(done.slice(-2), ["leave dev-a", "start dev-a"]);
  } finally {
    await running.close();
  }
});
