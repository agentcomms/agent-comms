// Phase 0 throwaway board: in-memory state, event log on disk, no dependencies.
// Identity always comes from the token. No tool accepts a "who am I" field.
import http from "node:http";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const run = process.env.BOARD_RUN_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "run");
const port = Number(process.env.BOARD_PORT ?? 47631);
mkdirSync(run, { recursive: true });
const adminKey = randomBytes(16).toString("hex");
const eventsFile = join(run, "events.jsonl");

const seats = new Map(); // name -> { duty, code, token }
const messages = []; // { id, from, to, text, urgent, at, readBy }
const log = (event) =>
  appendFileSync(eventsFile, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");

class BoardError extends Error {}
const seatByToken = (token) => {
  for (const [name, seat] of seats) if (token && seat.token === token) return name;
  throw new BoardError("Not joined. Call board_join with the one-time code from your brief.");
};
const unread = (name) => messages.filter((m) => m.to.includes(name) && !m.readBy.includes(name));

function addMessage(from, to, text, urgent = false) {
  if (!Array.isArray(to) || to.length === 0) throw new BoardError("`to` needs at least one seat.");
  const targets = to.includes("all") ? [...seats.keys()].filter((n) => n !== from) : to;
  for (const n of targets) {
    if (n !== "human" && !seats.has(n)) throw new BoardError(`Unknown seat: ${n}`);
  }
  if (typeof text !== "string" || !text.trim()) throw new BoardError("`text` is empty.");
  const message = {
    id: `M-${messages.length + 1}`,
    from,
    to: targets,
    text,
    urgent,
    at: new Date().toISOString(),
    readBy: [],
  };
  messages.push(message);
  return message;
}

const tools = {
  board_join({ code }) {
    for (const [name, seat] of seats) {
      if (code && seat.code === code) {
        seat.code = null;
        seat.token = randomBytes(24).toString("hex");
        return { token: seat.token, seat: name, duty: seat.duty, unread: unread(name).length };
      }
    }
    throw new BoardError("Code is unknown or already used.");
  },
  board_inbox(_args, name) {
    const items = unread(name).map(({ id, from, text, urgent, at }) => ({ id, from, text, urgent, at }));
    for (const m of unread(name)) m.readBy.push(name);
    return { seat: name, duty: seats.get(name).duty, messages: items };
  },
  board_post({ to, text }, name) {
    return { seat: name, posted: addMessage(name, to, text).id };
  },
  board_read({ id }, name) {
    const m = messages.find((x) => x.id === id);
    if (!m) throw new BoardError(`No message ${id}`);
    return { seat: name, message: m };
  },
};

const admin = {
  seat({ name }) {
    // A new code cancels the previous login of this seat.
    const code = randomBytes(3).toString("hex").toUpperCase();
    seats.set(name, { duty: "on", code, token: null });
    return { name, code };
  },
  duty({ name, duty }) {
    if (!seats.has(name)) throw new BoardError(`Unknown seat: ${name}`);
    seats.get(name).duty = duty;
    return { name, duty };
  },
  post: ({ to, text, urgent }) => addMessage("human", to, text, urgent),
  state: () => ({
    seats: [...seats].map(([name, s]) => ({ name, duty: s.duty, joined: !!s.token, unread: unread(name).length })),
    messages,
  }),
};

const server = http.createServer(async (req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST" || req.headers.origin) return reply(403, { error: "POST without Origin only" });
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) return reply(413, { error: "too large" });
  }
  let seat = null;
  let name = null;
  let meta;
  try {
    const body = JSON.parse(raw || "{}");
    meta = body.meta;
    const args = body.args ?? {};
    const [, scope, method] = req.url.split("/");
    name = method;
    let result;
    if (scope === "admin" && Object.hasOwn(admin, method)) {
      if (req.headers["x-admin-key"] !== adminKey) return reply(403, { error: "bad admin key" });
      result = admin[method](args);
      if (method !== "state") log({ kind: "admin", method, name: args.name, duty: args.duty, to: args.to });
    } else if (scope === "tool" && Object.hasOwn(tools, method)) {
      if (method !== "board_join") seat = seatByToken(body.token);
      result = tools[method](args, seat);
      if (method === "board_join") seat = result.seat;
      else result.unread = unread(seat).length;
      const ids = result.messages?.map((m) => m.id) ?? result.posted;
      log({ kind: "tool", method, seat, ids, meta });
    } else return reply(404, { error: "unknown method" });
    reply(200, result);
  } catch (error) {
    const known = error instanceof BoardError || error instanceof SyntaxError;
    log({ kind: "error", method: name, seat, error: error.message, meta });
    reply(known ? 400 : 500, { error: error.message });
  }
});

server.listen(port, "127.0.0.1", () => {
  writeFileSync(join(run, "admin.json"), JSON.stringify({ port: server.address().port, adminKey, pid: process.pid }));
  log({ kind: "start", port: server.address().port });
  console.log(`board on 127.0.0.1:${server.address().port} pid ${process.pid}`);
});
