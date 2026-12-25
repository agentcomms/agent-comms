import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { overlaps } from "./paths.ts";

export type Role = "coordinator" | "dev" | "pr";
export type Actor = { name: string; role: Role | "leader" };
export const LEADER: Actor = { name: "leader", role: "leader" };

export type Seat = {
  name: string;
  role: Role;
  instructions: string;
  duty: "on" | "off";
  thread_id: string | null;
  cwd: string | null;
  last_seen: number | null;
  last_wake: number | null;
  next_check: number;
  silent_wakes: number;
  work_wakes: number;
  alert: string | null;
};
type TaskStatus = "open" | "claimed" | "blocked" | "submitted" | "approved" | "done" | "cancelled";
type TaskRow = {
  id: number;
  title: string;
  body: string;
  paths: string;
  depends_on: string;
  allow_overlap: number;
  status: TaskStatus;
  assignee: string | null;
  owner: string | null;
  claimed_at: number | null;
  saved_at: number | null;
  commit_id: string | null;
  evidence: string | null;
  link: string | null;
  updated_at: number;
};
type MessageRow = {
  id: number;
  place: string;
  sender: string;
  text: string;
  reply_to: number | null;
  urgent: number;
  created_at: number;
};

/** A mistake by the caller. Its text is shown to the agent, so it says what to do. */
export class BoardError extends Error {}

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const RESERVED = new Set(["leader", "human", "all", "board", "everyone", "general", "help", "alerts"]);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const taskRef = (id: number) => `T-${id}`;
const messageRef = (id: number) => `M-${id}`;
const QUIET_MS = 45 * 60_000;

function text(value: unknown, field: string, max = 20_000): string {
  if (typeof value !== "string" || value.trim() === "") throw new BoardError(`\`${field}\` is required.`);
  if (value.length > max) throw new BoardError(`\`${field}\` is over ${max} characters. Share a file or commit instead.`);
  return value.trim();
}
const optional = (value: unknown, field: string) =>
  value === undefined || value === null || value === "" ? null : text(value, field);
function ref(value: unknown, letter: "T" | "M"): number {
  const match = new RegExp(`^${letter}-(\\d{1,12})$`, "i").exec(String(value ?? "").trim());
  if (!match) throw new BoardError(`Give an id such as ${letter}-3.`);
  return Number(match[1]);
}
function list(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 100 || value.some((v) => typeof v !== "string" || v.trim() === "")) {
    throw new BoardError(`\`${field}\` must be a list of text values.`);
  }
  return value;
}

export class Board {
  readonly db: DatabaseSync;
  readonly now: () => number;
  private readonly listeners = new Set<() => void>();

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  // ---- plumbing ----

  private get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  private run(sql: string, ...args: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  /** Runs one change as a whole or not at all, then tells the web page. */
  private change<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    for (const listener of this.listeners) listener();
    return result;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  log(actor: string, kind: string, detail: Record<string, unknown> = {}): void {
    this.run("INSERT INTO events (at, actor, kind, detail) VALUES (?, ?, ?, ?)", this.now(), actor, kind, JSON.stringify(detail));
  }

  private lead(actor: Actor): void {
    if (actor.role !== "coordinator" && actor.role !== "leader") throw new BoardError("Only the coordinator or the leader can do this.");
  }
  private leader(actor: Actor): void {
    if (actor.role !== "leader") throw new BoardError("Only the leader can do this.");
  }
  private names(role: Role): string[] {
    return this.all<{ name: string }>("SELECT name FROM seats WHERE role = ? ORDER BY name", role).map((s) => s.name);
  }
  seat(name: string): Seat {
    const seat = this.get<Seat>(
      `SELECT name, role, instructions, duty, thread_id, cwd, last_seen, last_wake, next_check,
         silent_wakes, work_wakes, alert FROM seats WHERE name = ?`,
      name,
    );
    if (!seat) throw new BoardError(`There is no seat named "${name}".`);
    return seat;
  }
  seats(): Seat[] {
    return this.all<{ name: string }>("SELECT name FROM seats ORDER BY role = 'coordinator' DESC, name").map((s) => this.seat(s.name));
  }
  setting(key: string): string {
    return this.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value ?? "";
  }

  // ---- seats and login ----

  /** Creates a seat, or gives an existing one a new code. A new code locks out the old agent. */
  openSeat(actor: Actor, input: { name?: unknown; role?: unknown; instructions?: unknown }) {
    this.lead(actor);
    const name = String(input.name ?? "").replace(/^@/, "").toLowerCase();
    if (!NAME.test(name) || RESERVED.has(name)) throw new BoardError("Use a short name such as dev-a: letters, digits and hyphens.");
    return this.change(() => {
      const code = randomBytes(5).toString("hex").toUpperCase();
      const known = this.get<{ role: Role }>("SELECT role FROM seats WHERE name = ?", name);
      if (known) {
        if (known.role === "coordinator") this.leader(actor);
        this.run(
          `UPDATE seats SET code_hash = ?, token_hash = NULL, thread_id = NULL, cwd = NULL, last_seen = NULL,
             last_wake = NULL, silent_wakes = 0, work_wakes = 0, next_check = 0, alert = NULL WHERE name = ?`,
          hash(code),
          name,
        );
        // Items the old agent was handed but may not have acted on go to the new one.
        this.run("UPDATE inbox SET delivered_at = NULL WHERE recipient = ? AND read_at IS NULL", name);
      } else {
        const role = String(input.role ?? "dev");
        if (role !== "coordinator" && role !== "dev" && role !== "pr") throw new BoardError("`role` is coordinator, dev or pr.");
        if (role === "coordinator") this.leader(actor);
        if (this.isChannel(name)) throw new BoardError("A channel has this name. Pick another one.");
        this.run(
          "INSERT INTO seats (name, role, instructions, code_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          name,
          role,
          optional(input.instructions, "instructions") ?? "",
          hash(code),
          this.now(),
        );
      }
      this.log(actor.name, known ? "seat.replaced" : "seat.created", { seat: name });
      return { seat: name, code, replaced: !!known };
    });
  }

  join(input: { code?: unknown; thread?: unknown; cwd?: unknown }) {
    const code = String(input.code ?? "").trim().toUpperCase();
    return this.change(() => {
      const found = this.get<{ name: string }>("SELECT name FROM seats WHERE code_hash = ?", hash(code));
      if (!found) throw new BoardError("This code is unknown or was already used. Ask the coordinator for a new one.");
      const token = randomBytes(32).toString("base64url");
      this.run(
        "UPDATE seats SET code_hash = NULL, token_hash = ?, thread_id = ?, cwd = ?, last_seen = ? WHERE name = ?",
        hash(token),
        optional(input.thread, "thread"),
        optional(input.cwd, "cwd"),
        this.now(),
        found.name,
      );
      this.log(found.name, "seat.joined", {});
      return { token, ...this.briefing(found.name) };
    });
  }

  /** The seat a login belongs to. Every contact also counts as a sign of life. */
  login(token: string): Actor {
    const seat = token && this.get<Actor>("SELECT name, role FROM seats WHERE token_hash = ?", hash(token));
    if (!seat) throw new BoardError("You are not joined, or this seat was given to a new agent. If you have a code, run: join CODE. If not, stop work.");
    this.run("UPDATE seats SET last_seen = ?, silent_wakes = 0, alert = NULL WHERE name = ?", this.now(), seat.name);
    return { name: seat.name, role: seat.role };
  }

  setDuty(actor: Actor, input: { seat?: unknown; duty?: unknown }) {
    this.lead(actor);
    const seat = this.seat(String(input.seat ?? "").replace(/^@/, ""));
    const duty = input.duty;
    if (duty !== "on" && duty !== "off") throw new BoardError("`duty` is on or off.");
    return this.change(() => {
      this.run("UPDATE seats SET duty = ?, silent_wakes = 0, work_wakes = 0, next_check = 0, alert = NULL WHERE name = ?", duty, seat.name);
      this.log(actor.name, "seat.duty", { seat: seat.name, duty });
      const words =
        duty === "on"
          ? "You are on duty. Check the board and carry on with your work."
          : "You are off duty. Save your progress, then stop. You will not be woken until you are back on duty.";
      if (seat.duty === duty || seat.name === actor.name) return { seat: seat.name, duty };
      // An older duty notice that was never seen would contradict this one.
      this.run(
        `UPDATE inbox SET delivered_at = ?1, read_at = ?1 WHERE recipient = ?2 AND delivered_at IS NULL
           AND message_id IN (SELECT id FROM messages WHERE text LIKE 'You are o% duty. %')`,
        this.now(),
        seat.name,
      );
      this.store(actor, `dm:${[actor.name, seat.name].sort().join("+")}`, words, [seat.name], { urgent: true });
      return { seat: seat.name, duty };
    });
  }

  setInstructions(actor: Actor, input: { key?: unknown; seat?: unknown; text?: unknown }) {
    this.leader(actor);
    const value = String(input.text ?? "").slice(0, 20_000);
    return this.change(() => {
      if (input.seat) {
        this.run("UPDATE seats SET instructions = ? WHERE name = ?", value, this.seat(String(input.seat)).name);
      } else {
        const key = String(input.key);
        if (!["theme", "role:coordinator", "role:dev", "role:pr"].includes(key)) throw new BoardError("Unknown page.");
        this.run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
      }
      this.log(actor.name, "instructions.changed", { page: input.seat ?? input.key });
      return { saved: true };
    });
  }

  /** What an agent needs to start, or to take over from another agent. */
  briefing(name: string) {
    const seat = this.seat(name);
    const task = this.current(name);
    return {
      seat: name,
      role: seat.role,
      duty: seat.duty,
      theme: this.setting("theme"),
      role_instructions: this.setting(`role:${seat.role}`),
      your_instructions: seat.instructions,
      team: this.seats().map((s) => `${s.name} (${s.role}, ${s.duty} duty)`),
      current_task: task ? this.showTask(task.id) : null,
      takeover: task?.saved_at
        ? "This task was already started. Compare the last checkpoint with the real files before you continue, and do not redo finished steps."
        : null,
      unread: this.unread(name),
    };
  }

  // ---- messages ----

  private store(
    actor: Actor,
    place: string,
    body: string,
    to: Iterable<string>,
    extra: { reply_to?: number | null; urgent?: boolean; key?: string | null } = {},
  ): { id: string; told: string[] } {
    const known = new Set([...this.seats().map((s) => s.name), "leader"]);
    const told = new Set(to);
    for (const [, name] of body.matchAll(/(?:^|[^\w@])@([a-z][a-z0-9-]*)/g)) if (known.has(name!)) told.add(name!);
    // Whatever the leader says, the coordinator hears it too.
    if (actor.role === "leader") for (const coordinator of this.names("coordinator")) told.add(coordinator);
    told.delete(actor.name);
    const { id } = this.get<{ id: number }>(
      `INSERT INTO messages (place, sender, text, reply_to, urgent, client_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      place,
      actor.name,
      body,
      extra.reply_to ?? null,
      extra.urgent ? 1 : 0,
      extra.key ?? null,
      this.now(),
    )!;
    for (const name of told) this.run("INSERT INTO inbox (message_id, recipient) VALUES (?, ?)", id, name);
    this.log(actor.name, "message", { id: messageRef(id), place, told: [...told] });
    return { id: messageRef(id), told: [...told] };
  }

  post(actor: Actor, input: { to?: unknown; text?: unknown; urgent?: unknown; key?: unknown }) {
    const body = text(input.text, "text");
    const to = String(input.to ?? "").trim();
    const key = optional(input.key, "key");
    const urgent = input.urgent === true;
    if (urgent) this.lead(actor);
    return this.change(() => {
      const repeat = key && this.get<{ id: number }>("SELECT id FROM messages WHERE sender = ? AND client_key = ?", actor.name, key);
      if (repeat) return { id: messageRef(repeat.id), told: [], repeated: true };
      const extra = { urgent, key };
      if (to === "all") {
        this.lead(actor);
        return this.store(actor, "#general", body, this.seats().map((s) => s.name), extra);
      }
      // A shell reads "#general" as a comment, so the plain name works too.
      if (to.startsWith("#") || this.isChannel(to)) {
        const channel = to.replace(/^#/, "").toLowerCase();
        if (!this.isChannel(channel)) {
          throw new BoardError(`No channel ${to}. Channels: ${this.channels().map((c) => `#${c.name}`).join(", ")}.`);
        }
        return this.store(actor, `#${channel}`, body, [], extra);
      }
      if (/^M-\d+$/i.test(to)) {
        const parent = this.message(ref(to, "M"));
        const pair = parent.place.startsWith("dm:") ? parent.place.slice(3).split("+") : [];
        return this.store(actor, parent.place, body, [parent.sender, ...pair], { ...extra, reply_to: parent.id });
      }
      if (/^T-\d+$/i.test(to)) {
        const task = this.task(ref(to, "T"));
        const told = [task.owner ?? task.assignee, ...this.names("coordinator")].filter((n) => n !== null);
        return this.store(actor, `task:${task.id}`, body, told, extra);
      }
      const name = to.replace(/^@/, "");
      if (name !== "leader") this.seat(name);
      if (name === actor.name) throw new BoardError("You cannot message yourself.");
      return this.store(actor, `dm:${[actor.name, name].sort().join("+")}`, body, [name], extra);
    });
  }

  private message(id: number): MessageRow {
    const row = this.get<MessageRow>("SELECT * FROM messages WHERE id = ?", id);
    if (!row) throw new BoardError(`There is no message ${messageRef(id)}.`);
    return row;
  }
  private showMessage(row: MessageRow) {
    return {
      id: messageRef(row.id),
      place: row.place.replace(/^task:/, "T-"),
      from: row.sender,
      text: row.text,
      ...(row.reply_to ? { reply_to: messageRef(row.reply_to) } : {}),
      ...(row.urgent ? { urgent: true } : {}),
      at: new Date(row.created_at).toISOString(),
    };
  }

  unread(name: string): number {
    return this.get<{ n: number }>("SELECT count(*) n FROM inbox WHERE recipient = ? AND read_at IS NULL", name)!.n;
  }
  /** Unread items the current agent has not been handed yet. Only these are worth waking it for. */
  waiting(name: string): number {
    return this.get<{ n: number }>("SELECT count(*) n FROM inbox WHERE recipient = ? AND delivered_at IS NULL", name)!.n;
  }

  /** Counts the items handed over last time as read, and hands over the next ones. */
  private take(name: string) {
    this.run("UPDATE inbox SET read_at = ? WHERE recipient = ? AND delivered_at IS NOT NULL AND read_at IS NULL", this.now(), name);
    const rows = this.all<MessageRow>(
      `SELECT m.* FROM inbox i JOIN messages m ON m.id = i.message_id
         WHERE i.recipient = ? AND i.read_at IS NULL ORDER BY m.urgent DESC, m.sender = 'leader' DESC, m.id LIMIT 20`,
      name,
    );
    for (const row of rows) {
      this.run("UPDATE inbox SET delivered_at = ? WHERE recipient = ? AND message_id = ?", this.now(), name, row.id);
    }
    return rows.map((row) => this.showMessage(row));
  }

  inbox(actor: Actor) {
    return this.change(() => {
      const messages = this.take(actor.name);
      if (messages.length) this.log(actor.name, "inbox", { ids: messages.map((m) => m.id) });
      return { messages, more: this.waiting(actor.name) };
    });
  }

  /** The web page shows messages without a hand-over, so the leader marks them read by place. */
  markRead(place: string): void {
    this.change(() =>
      this.run(
        `UPDATE inbox SET delivered_at = ?1, read_at = ?1 WHERE recipient = 'leader' AND read_at IS NULL
           AND message_id IN (SELECT id FROM messages WHERE place = ?2)`,
        this.now(),
        place,
      ),
    );
  }

  private isChannel(name: string): boolean {
    return !!this.get("SELECT 1 FROM channels WHERE name = ?", name.toLowerCase());
  }
  channels() {
    return this.all<{ name: string; topic: string }>("SELECT name, topic FROM channels ORDER BY name");
  }
  addChannel(actor: Actor, input: { name?: unknown; topic?: unknown }) {
    this.lead(actor);
    const name = String(input.name ?? "").replace(/^#/, "").toLowerCase();
    if (!NAME.test(name) || this.seats().some((s) => s.name === name)) {
      throw new BoardError("Use a short channel name that no seat has: letters, digits and hyphens.");
    }
    return this.change(() => {
      this.run("INSERT INTO channels VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET topic = excluded.topic", name, optional(input.topic, "topic") ?? "");
      return { channel: `#${name}` };
    });
  }

  private place(value: unknown): string {
    const place = String(value ?? "").trim();
    if (/^T-\d+$/i.test(place)) return `task:${ref(place, "T")}`;
    if (place === "alerts" || this.isChannel(place)) return `#${place.toLowerCase()}`;
    // "dev-a+dev-b" is the conversation between those two.
    return /^[\w-]+\+[\w-]+$/.test(place) ? `dm:${place.split("+").sort().join("+")}` : place;
  }
  /** Opens a message with its replies, a task, or the latest messages of a channel or conversation. */
  read(input: { id?: unknown; before?: unknown }) {
    const id = String(input.id ?? "").trim();
    if (/^M-/i.test(id)) {
      const row = this.message(ref(id, "M"));
      const replies = this.all<MessageRow>("SELECT * FROM messages WHERE reply_to = ? ORDER BY id LIMIT 50", row.id);
      return { message: this.showMessage(row), replies: replies.map((r) => this.showMessage(r)) };
    }
    if (/^T-/i.test(id)) return { task: this.showTask(ref(id, "T")), messages: this.history(this.place(id)) };
    const place = this.place(id);
    return { place, messages: this.history(place, input.before ? ref(input.before, "M") : undefined) };
  }
  history(place: string, before = Number.MAX_SAFE_INTEGER, limit = 30) {
    const rows = this.all<MessageRow>("SELECT * FROM messages WHERE place = ? AND id < ? ORDER BY id DESC LIMIT ?", place, before, limit);
    return rows.reverse().map((row) => this.showMessage(row));
  }
  places() {
    return this.all<{ place: string; last: number; unread: number }>(
      `SELECT place, max(id) last, (SELECT count(*) FROM inbox i JOIN messages u ON u.id = i.message_id
         WHERE i.recipient = 'leader' AND i.read_at IS NULL AND u.place = messages.place) unread
       FROM messages GROUP BY place ORDER BY last DESC LIMIT 200`,
    );
  }
  search(input: { text?: unknown }) {
    const like = `%${text(input.text, "text", 200).replace(/[\\%_]/g, "\\$&")}%`;
    const messages = this.all<MessageRow>("SELECT * FROM messages WHERE text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 20", like);
    const tasks = this.all<TaskRow>("SELECT * FROM tasks WHERE title LIKE ?1 ESCAPE '\\' OR body LIKE ?1 ESCAPE '\\' ORDER BY id DESC LIMIT 20", like);
    return {
      tasks: tasks.map((t) => ({ id: taskRef(t.id), title: t.title, status: t.status })),
      messages: messages.map((m) => ({ ...this.showMessage(m), text: m.text.slice(0, 200) })),
    };
  }

  // ---- tasks ----

  private task(id: number): TaskRow {
    const row = this.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
    if (!row) throw new BoardError(`There is no task ${taskRef(id)}.`);
    return row;
  }
  current(name: string): TaskRow | undefined {
    return this.get<TaskRow>("SELECT * FROM tasks WHERE owner = ? AND status IN ('claimed', 'blocked') ORDER BY id LIMIT 1", name);
  }
  /** Work this seat could start now. */
  ready(name: string): TaskRow | undefined {
    return this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'open' AND assignee = ? ORDER BY id", name).find(
      (task) => this.obstacles(task).length === 0,
    );
  }
  showTask(id: number) {
    const task = this.task(id);
    const last = this.get<{ seat: string; done: string; next: string; blocker: string | null; commit_id: string | null; created_at: number }>(
      "SELECT seat, done, next, blocker, commit_id, created_at FROM checkpoints WHERE task_id = ? ORDER BY id DESC LIMIT 1",
      id,
    );
    return {
      id: taskRef(id),
      title: task.title,
      body: task.body,
      status: task.status,
      assignee: task.assignee,
      owner: task.owner,
      paths: JSON.parse(task.paths) as string[],
      depends_on: (JSON.parse(task.depends_on) as number[]).map(taskRef),
      commit: task.commit_id,
      evidence: task.evidence,
      link: task.link,
      last_checkpoint: last
        ? { by: last.seat, done: last.done, next: last.next, blocker: last.blocker, commit: last.commit_id, at: new Date(last.created_at).toISOString() }
        : null,
    };
  }
  tasks(input: { all?: unknown } = {}) {
    const rows = this.all<{ id: number }>(
      `SELECT id FROM tasks ${input.all ? "" : "WHERE status NOT IN ('done', 'cancelled')"} ORDER BY id DESC LIMIT 200`,
    );
    return rows.map((r) => this.showTask(r.id));
  }

  createTask(
    actor: Actor,
    input: { title?: unknown; body?: unknown; paths?: unknown; depends_on?: unknown; assignee?: unknown; allow_overlap?: unknown },
  ) {
    this.lead(actor);
    const title = text(input.title, "title", 200);
    const body = text(input.body, "body");
    const paths = list(input.paths, "paths");
    return this.change(() => {
      const depends = [...new Set(list(input.depends_on, "depends_on").map((id) => this.task(ref(id, "T")).id))];
      const { id } = this.get<{ id: number }>(
        `INSERT INTO tasks (title, body, paths, depends_on, allow_overlap, created_by, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) RETURNING id`,
        title,
        body,
        JSON.stringify(paths),
        JSON.stringify(depends),
        input.allow_overlap === true ? 1 : 0,
        actor.name,
        this.now(),
      )!;
      this.log(actor.name, "task.created", { id: taskRef(id) });
      if (input.assignee) this.giveTo(actor, id, String(input.assignee));
      return this.showTask(id);
    });
  }

  private set(id: number, status: TaskStatus, more: Record<string, SQLInputValue> = {}): void {
    const fields = { status, updated_at: this.now(), ...more };
    const keys = Object.keys(fields);
    this.run(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...Object.values(fields), id);
  }
  private tell(actor: Actor, id: number, words: string, to: (string | null)[]): void {
    this.store(actor, `task:${id}`, words, to.filter((n) => n !== null));
  }

  private giveTo(actor: Actor, id: number, who: string): void {
    const seat = this.seat(who.replace(/^@/, ""));
    this.run("UPDATE tasks SET assignee = ?, updated_at = ? WHERE id = ?", seat.name, this.now(), id);
    this.log(actor.name, "task.assigned", { id: taskRef(id), to: seat.name });
    this.tell(actor, id, `${taskRef(id)} is assigned to @${seat.name}: ${this.task(id).title}`, [seat.name]);
  }

  private obstacles(task: TaskRow): string[] {
    const found = (JSON.parse(task.depends_on) as number[])
      .map((id) => this.task(id))
      .filter((t) => t.status !== "done")
      .map((t) => `${taskRef(t.id)} must be done first (it is ${t.status})`);
    if (!task.allow_overlap) {
      const mine = JSON.parse(task.paths) as string[];
      const active = this.all<TaskRow>("SELECT * FROM tasks WHERE status IN ('claimed', 'blocked', 'submitted', 'approved') AND id <> ?", task.id);
      for (const other of active) {
        const shared = mine.filter((a) => (JSON.parse(other.paths) as string[]).some((b) => overlaps(a, b)));
        if (shared.length) found.push(`${taskRef(other.id)} (${other.owner}) is already changing ${shared.join(", ")}`);
      }
    }
    return found;
  }

  private mine(actor: Actor, id: number, statuses: TaskStatus[]): TaskRow {
    const task = this.task(id);
    if (task.owner !== actor.name) throw new BoardError(`${taskRef(id)} is not yours: it is ${task.status}${task.owner ? `, held by ${task.owner}` : ""}. Stop work on it.`);
    if (!statuses.includes(task.status)) throw new BoardError(`${taskRef(id)} is ${task.status}, so this is not possible now.`);
    return task;
  }
  private savedSinceClaim(task: TaskRow): void {
    if (!task.saved_at || task.saved_at < (task.claimed_at ?? 0)) throw new BoardError(`Save your progress first: save ${taskRef(task.id)} --done "..." --next "..."`);
  }

  /** Every way a task can move on. The board decides; nobody edits a status by hand. */
  update(
    actor: Actor,
    input: { id?: unknown; action?: unknown; note?: unknown; commit?: unknown; link?: unknown; to?: unknown },
  ) {
    const id = ref(input.id, "T");
    const note = optional(input.note, "note");
    const coordinators = () => this.names("coordinator");
    return this.change(() => {
      const task = this.task(id);
      const name = taskRef(id);
      switch (input.action) {
        case "assign":
          this.lead(actor);
          if (task.status !== "open") throw new BoardError(`${name} is ${task.status}. Reclaim it first.`);
          this.giveTo(actor, id, String(input.to ?? ""));
          break;
        case "claim": {
          if (actor.role === "leader") throw new BoardError("Only agents claim tasks.");
          if (task.status !== "open") throw new BoardError(`${name} is ${task.status}${task.owner ? ` (${task.owner})` : ""}. Pick another task.`);
          if (task.assignee && task.assignee !== actor.name) throw new BoardError(`${name} is assigned to ${task.assignee}.`);
          if (this.seat(actor.name).duty === "off") throw new BoardError("You are off duty, so you cannot claim work.");
          const held = this.current(actor.name);
          if (held) throw new BoardError(`Finish or release ${taskRef(held.id)} first: one task at a time.`);
          const obstacles = this.obstacles(task);
          if (obstacles.length) throw new BoardError(`${name} cannot start yet: ${obstacles.join("; ")}.`);
          this.set(id, "claimed", { owner: actor.name, claimed_at: this.now(), saved_at: null, quiet_alert: 0 });
          this.tell(actor, id, note ?? `${actor.name} claimed ${name}.`, coordinators());
          break;
        }
        case "release":
          this.savedSinceClaim(this.mine(actor, id, ["claimed", "blocked"]));
          this.set(id, "open", { owner: null, assignee: null });
          this.tell(actor, id, `${actor.name} released ${name}. ${note ?? ""}`, coordinators());
          break;
        case "submit": {
          const own = this.mine(actor, id, ["claimed", "blocked"]);
          this.savedSinceClaim(own);
          if (!note) throw new BoardError("Say how you checked it: --note \"tests run and their result\".");
          this.set(id, "submitted", { commit_id: optional(input.commit, "commit"), evidence: note });
          this.tell(actor, id, `${name} is ready for review.${input.commit ? ` Commit ${input.commit}.` : ""} ${note}`, coordinators());
          break;
        }
        case "approve":
        case "reject": {
          if (task.status !== "submitted") throw new BoardError(`${name} is ${task.status}, not submitted.`);
          if (task.owner === actor.name) throw new BoardError("Someone other than the author must review it.");
          if (!note) throw new BoardError("Say what you checked or what must change: --note \"...\".");
          const good = input.action === "approve";
          if (!good && this.current(task.owner!)) {
            // The author has moved on, so the work waits for them instead of doubling their load.
            this.set(id, "open", { assignee: task.owner, owner: null });
          } else this.set(id, good ? "approved" : "claimed", good ? {} : { claimed_at: this.now(), saved_at: null, quiet_alert: 0 });
          this.tell(actor, id, `${name} ${good ? "is approved" : "needs changes"}: ${note}`, [task.owner, ...coordinators(), ...(good ? this.names("pr") : [])]);
          break;
        }
        case "done": {
          if (actor.role === "dev") throw new BoardError("The PR author, the coordinator or the leader closes tasks.");
          if (task.status !== "approved") throw new BoardError(`${name} is ${task.status}. It must be approved first.`);
          this.set(id, "done", { link: optional(input.link, "link") });
          this.tell(actor, id, `${name} is done.${input.link ? ` ${input.link}` : ""} ${note ?? ""}`, [task.owner, ...coordinators()]);
          break;
        }
        case "reclaim":
          this.lead(actor);
          if (!task.owner || ["done", "cancelled"].includes(task.status)) throw new BoardError(`${name} is ${task.status}.`);
          this.set(id, "open", { owner: null, assignee: null });
          this.tell(actor, id, `${name} was taken back from @${task.owner}. Stop work on it. ${note ?? ""}`, [task.owner]);
          break;
        case "cancel":
          this.lead(actor);
          if (["done", "cancelled"].includes(task.status)) throw new BoardError(`${name} is ${task.status}.`);
          this.set(id, "cancelled");
          this.tell(actor, id, `${name} is cancelled. ${note ?? ""}`, [task.owner ?? task.assignee]);
          break;
        default:
          throw new BoardError("`action` is assign, claim, release, submit, approve, reject, done, reclaim or cancel.");
      }
      this.log(actor.name, `task.${String(input.action)}`, { id: name });
      return this.showTask(id);
    });
  }

  /** Saves progress. The answer carries new messages, so an agent that saves cannot miss them. */
  save(actor: Actor, input: { id?: unknown; done?: unknown; next?: unknown; blocker?: unknown; commit?: unknown }) {
    const id = ref(input.id, "T");
    const done = text(input.done, "done");
    const next = text(input.next, "next");
    const blocker = optional(input.blocker, "blocker");
    return this.change(() => {
      const task = this.mine(actor, id, ["claimed", "blocked"]);
      this.run(
        "INSERT INTO checkpoints (task_id, seat, done, next, blocker, commit_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id,
        actor.name,
        done,
        next,
        blocker,
        optional(input.commit, "commit"),
        this.now(),
      );
      this.set(id, blocker ? "blocked" : "claimed", { saved_at: this.now(), quiet_alert: 0 });
      this.run("UPDATE seats SET work_wakes = 0 WHERE name = ?", actor.name);
      if (blocker && task.status !== "blocked") this.tell(actor, id, `${taskRef(id)} is blocked: ${blocker}`, this.names("coordinator"));
      this.log(actor.name, "task.saved", { id: taskRef(id) });
      return { saved: taskRef(id), messages: this.take(actor.name) };
    });
  }

  // ---- alerts and waking ----

  /** Marks a seat for attention, once, and tells the coordinator and the leader. */
  raise(name: string, alert: string, advice: string): void {
    if (this.seat(name).alert === alert) return;
    this.change(() => {
      this.run("UPDATE seats SET alert = ? WHERE name = ?", alert, name);
      this.log("board", "alert", { seat: name, alert });
      const to = ["leader", ...this.names("coordinator").filter((n) => n !== name)];
      this.store({ name: "board", role: "leader" }, "#alerts", `${name}: ${alert}. ${advice}`, to);
    });
  }
  /** Tells the coordinator about claimed work with no saved progress for a long time. */
  raiseQuietTasks(): void {
    const limit = this.now() - QUIET_MS;
    const quiet = this.all<TaskRow>(
      "SELECT * FROM tasks WHERE status = 'claimed' AND quiet_alert = 0 AND max(claimed_at, coalesce(saved_at, 0)) < ?",
      limit,
    );
    for (const task of quiet) {
      this.change(() => {
        this.run("UPDATE tasks SET quiet_alert = 1 WHERE id = ?", task.id);
        this.store({ name: "board", role: "leader" }, "#alerts", `${taskRef(task.id)} (${task.owner}) has no saved progress for 45 minutes.`, [
          "leader",
          ...this.names("coordinator"),
        ]);
      });
    }
  }
  noteWake(name: string, forWork: boolean): void {
    this.change(() => {
      this.run(
        "UPDATE seats SET last_wake = ?, alert = NULL, silent_wakes = silent_wakes + 1, work_wakes = work_wakes + ? WHERE name = ?",
        this.now(),
        forWork ? 1 : 0,
        name,
      );
      this.log("board", "wake", { seat: name, forWork });
    });
  }
  checkAgain(name: string, at: number): void {
    this.run("UPDATE seats SET next_check = ? WHERE name = ?", at, name);
  }
  /** Messages in open channels, by others, since a time. */
  openChatSince(name: string, since: number): number {
    return this.get<{ n: number }>(
      "SELECT count(*) n FROM messages WHERE place IN ('#general', '#help') AND sender <> ? AND created_at > ?",
      name,
      since,
    )!.n;
  }
  events(limit = 100) {
    return this.all<{ seq: number; at: number; actor: string; kind: string; detail: string }>("SELECT * FROM events ORDER BY seq DESC LIMIT ?", limit);
  }
}
