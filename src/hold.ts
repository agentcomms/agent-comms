import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Keeps the program of an agent running in its VM while the board restarts. It speaks in lines, each with a letter and a number in front:
 *
 * To the board: `h` with { fresh, out, in } when it connects, `o` for a line that the program said, `x` with { code, error } when the program ended.
 * From the board: `i` for a line to the program, `a` for the last `o` or `x` that it has handled, `e` to end the program.
 *
 * What the board has not handled is kept and said again to the next connection. A line that it sends twice reaches the program once.
 */
export const line = (kind: string, at: number, words = ""): string => `${kind}${at}\t${words}\n`;
export function parts(text: string): { kind: string; at: number; words: string } | null {
  const found = /^([a-z])(\d+)\t([^]*)$/.exec(text);
  return found ? { kind: found[1]!, at: Number(found[2]), words: found[3]! } : null;
}
/** Calls back for every whole line of a stream. */
export function eachLine(stream: NodeJS.ReadableStream, heard: (line: string) => void): void {
  let rest = "";
  stream.setEncoding("utf8");
  stream.on("data", (data: string) => {
    const lines = (rest + data).split("\n");
    rest = lines.pop()!;
    for (const one of lines) heard(one);
  });
}

/** Where the holder of this name listens. Only the user of the VM can reach it. */
export const doorOf = (name: string, home = join(homedir(), ".agent-comms", "hold")): string =>
  process.platform === "win32" ? `\\\\.\\pipe\\agent-comms-hold-${name}` : join(home, `${name}.sock`);

/** Runs the program and holds it. It ends once the program has ended and the board knows that. */
export function hold(door: string, command: string): net.Server {
  const child = spawn(command, { stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true, shell: process.platform === "win32" ? true : "bash" });
  let out = 0;
  let got = 0;
  let error = "";
  let over = false;
  let fresh = true;
  let board: net.Socket | null = null;
  const kept: { at: number; text: string }[] = [];
  const keep = (kind: string, words: string) => {
    const text = line(kind, ++out, words);
    kept.push({ at: out, text });
    board?.write(text);
  };
  eachLine(child.stdout, (words) => keep("o", words));
  child.stderr.on("data", (data) => { error = `${error}${data}`.slice(-600); });
  child.stdin.on("error", () => {});
  const ended = (code: number | null) => {
    if (over) return;
    over = true;
    keep("x", JSON.stringify({ code, error }));
  };
  child.once("error", (problem) => { error = problem.message; ended(null); });
  child.once("close", ended);
  const end = () => {
    if (over) return;
    // With everything that it started.
    try { if (process.platform === "win32") child.kill(); else process.kill(-child.pid!, "SIGTERM"); } catch { child.kill(); }
  };
  const server = net.createServer((socket) => {
    // The newest board counts. The one before it is gone, or its connection hangs.
    board?.destroy();
    board = socket;
    socket.on("error", () => {});
    socket.on("close", () => { if (board === socket) board = null; });
    socket.write(line("h", 0, JSON.stringify({ fresh, out, in: got })));
    fresh = false;
    for (const { text } of kept) socket.write(text);
    eachLine(socket, (text) => {
      const said = parts(text);
      if (!said || board !== socket) return;
      if (said.kind === "e") return end();
      if (said.kind === "a") {
        while (kept.length && kept[0]!.at <= said.at) kept.shift();
        if (over && !kept.length) {
          server.close();
          socket.end();
        }
      } else if (said.kind === "i" && said.at > got) {
        got = said.at;
        child.stdin.write(`${said.words}\n`);
      }
    });
  });
  if (process.platform !== "win32") rmSync(door, { force: true });
  server.listen(door);
  return server;
}

/** Connects this process to the holder, and starts one when there is none. */
export async function attach(name: string, command: string): Promise<void> {
  const door = doorOf(name);
  const reach = () => new Promise<net.Socket | null>((done) => {
    const socket = net.connect(door);
    socket.once("connect", () => done(socket));
    socket.once("error", () => done(null));
  });
  let socket = await reach();
  if (!socket) {
    if (process.platform !== "win32") mkdirSync(join(homedir(), ".agent-comms", "hold"), { recursive: true, mode: 0o700 });
    spawn(process.execPath, [fileURLToPath(import.meta.url), "hold", name, command], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    for (let i = 0; i < 100 && !socket; i++) {
      await new Promise((done) => setTimeout(done, 50));
      socket = await reach();
    }
  }
  if (!socket) throw new Error("The agent's program could not be started in its VM.");
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on("error", () => {});
  socket.on("close", () => process.exit(0));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [what, name = "", command = ""] = process.argv.slice(2);
  if (what === "hold") hold(doorOf(name), command);
  else if (what === "attach") await attach(name, command);
}
