import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { BoardError, CHOICES } from "./board.ts";
import type { Actor, Board, OutputKind } from "./board.ts";
import type { Looked } from "./looked.ts";
import { PROGRAMS, SignedOut } from "./program.ts";
import type { Plan, Program, ProgramId, Start, Talk } from "./program.ts";
import { programs } from "./programs.ts";
import type { AccessState } from "./sign-in.ts";

type Json = Record<string, unknown>;
type Option = { id: string; name: string; value: string; values: { value: string; name: string }[] };
export type AgentStatus = {
  state: "off" | "starting" | "idle" | "busy";
  since: number;
  waiting: number;
  /** What it does in this turn, in a few words. */
  doing: string;
  options: Option[];
  /** How full the agent's memory of this conversation is. */
  used: number;
  size: number;
};
type Live = {
  vm: string;
  program: Program;
  /** Where in ~/src it works: the project of its task, or "" for ~/src itself. */
  folder: string;
  /** A new conversation, because its work moved to another project. It hears so once. */
  moved: boolean;
  child: ChildProcess;
  talk: Talk;
  session: string;
  ready: Promise<void>;
  /** History that a program repeats while a session opens is already on the board. */
  opening: boolean;
  /** Its key changed while it worked, so it starts again after this turn. */
  stale: boolean;
  /** It heard which GitHub access it has. A changed key starts a new process, so it hears of that too. */
  told: boolean;
  closed: boolean;
  /** Closed on purpose, so the end of its turn is not a failure. */
  stopped: boolean;
  /** It works without a message of the board: Vibe finishes a turn by itself that broke off with the process before it. */
  own: { timer: NodeJS.Timeout; running: Set<string> } | null;
  /** The commands that run in this turn. */
  running: Set<string>;
  /** The board asked it to stop early for a pause, so it has to go on afterwards. */
  held: boolean;
};
type Said = { kind: "you" | "board"; text: string; id?: number; /** It interrupted the turn before it. */ cutIn?: boolean; /** It stands in the chat already. */ shown?: boolean };
const ONLY_WAITS = /^Waiting for /;
const CUT_IN = "\n\n[agent-comms board] The leader interrupted you to say this. Act on it, then go on with what you were doing, unless this changes it.";

const WORK = "/home/agent/src";
/** How long an agent has to save and stop by itself when work is paused. After that the board ends its turn between two commands. */
const GRACE = 60_000;
const OFF: AgentStatus = { state: "off", since: 0, waiting: 0, doing: "", options: [], used: 0, size: 0 };
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n[Shortened here: ${text.length - max} more characters. The agent got all of them.]` : text);
/** What a step was asked to do, without what its title says already. */
function asked(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input !== "object") return String(input);
  if ("command" in input) return "";
  return Object.entries(input).filter(([name]) => !["path", "file_path"].includes(name)).map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n");
}
/** The JSON at the start of a result, and the words that follow it. */
function parts(text: string): [Json, string] | null {
  if (!text.startsWith("{")) return null;
  for (const part of [text, text.slice(0, text.lastIndexOf("}\n") + 1)]) {
    try {
      return [JSON.parse(part) as Json, text.slice(part.length).trim()];
    } catch { /* The next one, or it is no JSON. */ }
  }
  return null;
}
/** The picture that a finished step looked at, when only its path is known. */
function seen(title: string, result: string): string | null {
  const all = parts(result)?.[0];
  const path = typeof all?.content === "string" && all.content.startsWith("Image file (") ? String(all.path) : /^Looked at (\/.+\.(?:png|jpe?g|gif|webp))$/i.exec(title)?.[1];
  return path && !path.includes("\n") ? path : null;
}
/** Vibe reports results as JSON. People want what a command printed, what stood in a file, or what was done. */
function printed(text: string): string {
  const found = parts(text);
  if (!found) return text;
  const [{ stdout, stderr, verb, message, path, content, file_size_bytes: size }, rest] = found;
  if (typeof verb === "string" && typeof message === "string") return message;
  if (typeof path === "string" && typeof content === "string" && size !== undefined) return content;
  return typeof stdout === "string" && !rest ? [stdout, stderr].filter(Boolean).join("\n").trim() || "No output" : text;
}
const words = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(words).filter(Boolean).join("\n");
  if (!content || typeof content !== "object") return "";
  const c = content as Json;
  if (c.type === "diff") return `${c.path}\n${c.newText ?? ""}`;
  return typeof c.text === "string" ? c.text : words(c.content);
};

/** Keeps the pictures that agents look at. `look` reads one in a VM, by its path there. */
type Pictures = { looked: Looked; look(vm: string, path: string): Promise<Buffer> };
type Open = (vm: string, program: ProgramId, start: Start) => ChildProcess;
/** Whether the program of an agent is there and may be used. Vibe always is: it needs a key instead. */
type Access = { of(vm: string, program: ProgramId): AccessState; /** The program said that nobody is signed in. */ lost(vm: string): void };
/** Runs one agent in each VM, without anything else between its program and the board. */
export class Agents {
  private readonly board: Board;
  private readonly open: Open;
  private readonly access: Access;
  private readonly keys: (vm: string) => Promise<void>;
  /** The MCP servers for the agent in a VM. */
  private readonly servers: (vm: string) => Promise<Json[]>;
  /** Nobody hears when a turn ends that the board did not start. After this long without a word or a running command, it has. */
  private readonly quiet: number;
  private readonly live = new Map<string, Live>();
  private readonly status = new Map<string, AgentStatus>();
  private readonly text = new Map<string, { kind: OutputKind; key: string | null; text: string; timer: NodeJS.Timeout }>();
  private readonly queue = new Map<string, Said[]>();
  private count = 0;
  private readonly listeners = new Set<(seat: string) => void>();
  /** The first messages of agents that wait until their VM is up. */
  private readonly briefs = new Map<string, string>();
  /** Agents that are signed in to a plan of the leader, and run nothing before the leader chose a model and pressed Start. The board keeps them, also over a restart. */
  private readonly choosing: Set<string>;
  private readonly resumed = new Map<string, number>();
  /** Tasks that a member took in the middle of a turn elsewhere. It finishes them in that conversation, which knows them. */
  private readonly stays = new Map<string, number>();
  private readonly grace: number;
  private readonly pictures: Pictures | null;
  private pausing: NodeJS.Timeout | undefined;
  private overdue = false;
  /** Work had long enough to stop, so commands are ended too. */
  private tooLong = false;

  /** `open` starts a program in a VM and gives its process here. `keys` makes sure that the VM has the right keys by then. */
  constructor(board: Board, open: Open, keys: (vm: string) => Promise<void> = async () => {}, quiet = 45_000, servers: (vm: string) => Promise<Json[]> = async () => [], grace = GRACE, access: Access = { of: () => "ready", lost() {} }, pictures: Pictures | null = null) {
    this.pictures = pictures;
    this.grace = grace;
    this.access = access;
    this.servers = servers;
    this.quiet = quiet;
    this.board = board;
    this.open = open;
    this.keys = keys;
    this.choosing = new Set(board.awaitingStart());
    for (const [seat, said] of Object.entries(board.takeUnread<Said>())) this.queue.set(seat, said.map((one) => ({ ...one, id: ++this.count })));
  }

  /** Who is in the middle of something. */
  working(): string[] {
    return [...this.live.keys()].filter((seat) => ["busy", "starting"].includes(this.of(seat).state));
  }
  /** No new turn begins. Whoever works can save and stop. Later the board ends the turn, but never in the middle of a command. */
  pause(actor: Actor): void {
    this.board.pause(actor, true);
    if (this.pausing) return;
    this.pausing = setTimeout(() => {
      this.overdue = true;
      for (const seat of this.working()) this.hold(seat);
      this.pausing = setTimeout(() => {
        this.tooLong = true;
        for (const seat of this.working()) this.hold(seat);
      }, 4 * this.grace);
    }, this.grace);
  }
  carryOn(actor: Actor): void {
    this.board.pause(actor, false);
    clearTimeout(this.pausing);
    this.pausing = undefined;
    this.overdue = this.tooLong = false;
    this.goAhead();
  }
  /** What waited, such as for the end of a pause or for a VM with a new size, is said now. */
  goAhead(): void {
    for (const [seat, said] of this.queue) if (said.length && this.vmReady(this.board.seat(seat).vm)) void this.flush(seat);
  }
  /** What a working agent hears from the board while work is paused. */
  pauseNote(seat: string): string | null {
    const live = this.live.get(seat);
    if (!live || !this.board.paused || this.of(seat).state !== "busy") return null;
    live.held = true;
    return "The leader pauses all work for a moment, such as for a restart. Save your task on the board, then end your turn now. Start nothing new, and do not wait. The board wakes you when it goes on, and your files stay as they are.";
  }
  private hold(seat: string): void {
    const live = this.live.get(seat);
    if (!live || !this.overdue || live.opening || this.of(seat).state !== "busy") return;
    // Ending a wait loses nothing. A command gets more time, but one that never ends does not hold up everybody.
    if (live.running.size && !this.tooLong && !(live.running.size === 1 && ONLY_WAITS.test(this.of(seat).doing))) return;
    live.held = true;
    live.talk.notify("session/cancel", { sessionId: live.session });
  }

  onOutput(listener: (seat: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private tell(seat: string): void {
    for (const listener of this.listeners) listener(seat);
  }
  of(seat: string): AgentStatus {
    const status = this.status.get(seat) ?? OFF;
    return { ...status, options: status.options.length ? status.options : this.offered(seat), waiting: this.queue.get(seat)?.length ?? 0 };
  }
  /** Before its program runs, such as after a restart of the board: what that program offered last. */
  private offered(seat: string): Option[] {
    // A member that was just renamed or deleted.
    if (!this.board.seats().some((s) => s.name === seat)) return [];
    const { program, choices } = this.board.agentOf(seat);
    const { models, levels } = this.board.agentMenu(program);
    if (!models.length) return [];
    const model = choices.model ?? models[0]!.value;
    const efforts = levels[model] ?? Object.values(levels)[0] ?? [];
    return [{ id: "model", name: "Model", value: model, values: models }, ...(efforts.length ? [{ id: "thinking", name: "Thinking", value: choices.thinking ?? efforts[0]!.value, values: efforts }] : [])];
  }
  private set(seat: string, change: Partial<AgentStatus>): void {
    const old = this.status.get(seat) ?? OFF;
    const doing = change.state && change.state !== old.state ? "" : old.doing;
    this.status.set(seat, { ...old, doing, ...change, since: change.state && change.state !== old.state ? this.board.now() : old.since });
    this.tell(seat);
  }
  /** Vibe sends text a few letters at a time. They are saved together, a few times per second. */
  private stream(seat: string, kind: OutputKind, key: string | null, text: string): void {
    const now = this.text.get(seat);
    if (now && (now.kind !== kind || now.key !== key)) this.flushText(seat);
    const held = this.text.get(seat);
    if (held) held.text += text;
    else this.text.set(seat, { kind, key, text, timer: setTimeout(() => this.flushText(seat), 250) });
  }
  private flushText(seat: string): void {
    const held = this.text.get(seat);
    if (!held) return;
    clearTimeout(held.timer);
    this.text.delete(seat);
    this.board.addOutput(seat, { kind: held.kind, key: held.key, text: held.text, append: true });
    this.tell(seat);
  }
  private keepPicture(bytes: Buffer): string[] {
    try {
      return this.pictures ? [this.pictures.looked.keep(bytes)] : [];
    } catch {
      return [];
    }
  }
  /** A picture that an agent looked at, for the page. */
  looked(name: string): { base64: string } {
    if (!this.pictures) throw new BoardError("This board keeps no pictures.");
    return this.pictures.looked.read(name);
  }
  private write(seat: string, kind: OutputKind, key: string | null, text: string, more: { title?: string; status?: string } = {}): void {
    this.flushText(seat);
    this.board.addOutput(seat, { kind, key, text, ...more });
    this.tell(seat);
  }

  /** Counts an agent as busy that goes on by itself, so that nobody wakes it in the middle of that. */
  private goesOn(seat: string, update: Json): void {
    const live = this.live.get(seat);
    if (!live || !["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(update.sessionUpdate))) return;
    if (!live.own) {
      if (this.of(seat).state !== "idle") return;
      this.set(seat, { state: "busy" });
    }
    const running = live.own?.running ?? new Set<string>();
    clearTimeout(live.own?.timer);
    const id = String(update.toolCallId ?? "");
    if (["completed", "failed"].includes(String(update.status))) running.delete(id);
    else if (update.sessionUpdate === "tool_call") running.add(id);
    const look = () => {
      if (live.closed) return;
      if (running.size) {
        live.own = { running, timer: setTimeout(look, this.quiet) };
        return;
      }
      live.own = null;
      this.ended(seat, live);
    };
    live.own = { running, timer: setTimeout(look, this.quiet) };
  }
  /** What a message from Vibe adds to the page. */
  private update(seat: string, update: Json): void {
    this.goesOn(seat, update);
    const live = this.live.get(seat);
    if (live && update.toolCallId) {
      const id = String(update.toolCallId);
      if (["completed", "failed"].includes(String(update.status))) {
        live.running.delete(id);
        // After what it printed is written down.
        if (this.overdue) setTimeout(() => this.hold(seat));
      } else live.running.add(id);
    }
    const key = String(update.messageId ?? update.toolCallId ?? "") || null;
    const doing = update.sessionUpdate === "agent_message_chunk" ? "Writing" : update.sessionUpdate === "agent_thought_chunk" ? "Thinking"
      : update.sessionUpdate === "tool_call" && update.title ? cut(String(update.title), 120) : null;
    if (doing && doing !== this.of(seat).doing && this.of(seat).state === "busy") this.set(seat, { doing });
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return this.stream(seat, "agent", key, words(update.content));
      case "agent_thought_chunk":
        return this.stream(seat, "thought", key && `thought-${key}`, words(update.content));
      case "tool_call":
      case "tool_call_update": {
        const result = words(update.content) || (update.rawOutput ? words(update.rawOutput) || JSON.stringify(update.rawOutput) : "");
        const pictures = (Array.isArray(update.content) ? update.content as { content?: Json }[] : []).flatMap(({ content }) => (content?.type === "image" ? this.keepPicture(Buffer.from(String(content.data), "base64")) : []));
        this.write(seat, "tool", key, [cut(result || pictures.length ? printed(result) : asked(update.rawInput), 30_000), ...pictures].filter(Boolean).join("\n"), {
          title: update.title ? cut(String(update.title), 4000) : undefined, status: update.status ? String(update.status) : undefined,
        });
        const path = !pictures.length && update.status === "completed" ? seen(String(update.title ?? ""), result) : null;
        // Gets it out of the VM. When it is gone there, the step stays as it is.
        if (path && key && live) void this.pictures?.look(live.vm, path).then((bytes) => {
          for (const line of this.keepPicture(bytes)) this.board.addOutput(seat, { kind: "tool", key, text: `\n${line}`, append: true });
          this.tell(seat);
        }, () => {});
        return;
      }
      case "plan":
        return this.write(seat, "plan", `plan-${this.live.get(seat)?.session}`, ((update.entries ?? []) as { content: string; status: string }[]).map((e) => `${e.status === "completed" ? "[x]" : e.status === "in_progress" ? "[>]" : "[ ]"} ${e.content}`).join("\n"));
      case "usage_update":
        return this.set(seat, { used: Number(update.used) || 0, size: Number(update.size) || 0 });
      case "config_option_update":
        return this.options(seat, update.configOptions);
    }
  }
  private options(seat: string, found: unknown): void {
    if (!Array.isArray(found)) return;
    this.set(seat, {
      options: (found as { id: string; name: string; currentValue: string; options: { value: string; name: string }[] }[])
        // The mode stays on full access: a VM agent never waits for an approval.
        .filter((o) => CHOICES.includes(o.id) && Array.isArray(o.options))
        .map((o) => ({ id: o.id, name: o.name, value: o.currentValue, values: o.options.map(({ value, name }) => ({ value, name })) })),
    });
    const of = (id: string) => this.of(seat).options.find((o) => o.id === id);
    const model = of("model")?.value;
    if (model) this.board.noteModel(seat, model);
    this.board.noteMenu(of("model"), of("thinking")?.values, this.board.seat(seat).program);
  }

  /** Says why an agent cannot run now, or gives its VM. */
  mustReach(seat: string): string {
    const { vm } = this.board.seat(seat);
    if (!vm) throw new BoardError(`${seat} has no VM.`);
    if (!this.vmReady(vm)) throw new BoardError(`${vm} is not connected yet. Try again in a minute.`);
    this.mustHaveKey(seat);
    const access = this.accessOf(seat);
    const name = PROGRAMS[this.board.seat(seat).program];
    if (access !== "ready") throw new BoardError(access === "out" ? `${seat} is not signed in to ${name}. The leader sees that on the page and decides when, so ask nobody about it. Plan without ${seat} until it starts.` : access === "failed" ? `${name} could not be installed in the VM of ${seat}. Its page says why.` : `${name} is still being installed for ${seat}. Try again in a minute.`);
    return vm;
  }
  private accessOf(seat: string): AccessState {
    const { vm, program } = this.board.seat(seat);
    return vm ? this.access.of(vm, program) : "checking";
  }
  /** Whether it can run as soon as somebody wants something from it. */
  reachable(seat: string): boolean {
    return this.vmReady(this.board.seat(seat).vm) && this.accessOf(seat) === "ready";
  }
  mustHaveKey(seat: string): void {
    // With another program, somebody signs in inside the VM. There may be no VM yet.
    if (this.board.seat(seat).program !== "vibe") return;
    if (!this.board.sealedKeys(seat).mistral) throw new BoardError(`${seat} has no Mistral key. Choose one on the Keys page.`);
  }
  private vmReady(vm: string | null): boolean {
    return this.board.vms().find((v) => v.name === vm)?.state === "ready";
  }
  private async connect(seat: string): Promise<Live> {
    const vm = this.mustReach(seat);
    if (!this.live.has(seat)) await this.keys(vm);
    // Another message may have started it during that wait.
    const live = this.live.get(seat) ?? this.launch(seat, vm);
    await live.ready;
    return live;
  }
  private launch(seat: string, vm: string): Live {
    // A turn that broke off goes on where it was.
    const folder = this.board.turnOpen(seat) ? this.board.folderNow(seat) : this.place(seat);
    const id = this.board.seat(seat).program;
    const program = programs[id];
    const start: Start = { folder, session: this.board.sessionIn(seat, folder), fresh: randomUUID() };
    const child = this.open(vm, id, start);
    let err = "";
    child.stderr?.on("data", (data) => (err = `${err}${data}`.slice(-600)));
    const live: Live = { vm, program, folder, moved: false, child, session: "", opening: true, stale: false, told: false, closed: false, stopped: false, own: null, running: new Set(), held: false, ready: Promise.resolve(),
      talk: program.talk(child.stdout!, child.stdin!, start, (update) => {
        if (!live.closed && (!live.opening || update.sessionUpdate === "usage_update")) this.update(seat, update);
      }) };
    const gone = (why: string) => {
      live.talk.fail(new Error(why));
      if (live.closed) return;
      live.closed = true;
      clearTimeout(live.own?.timer);
      if (this.live.get(seat) === live) this.live.delete(seat);
      this.set(seat, { state: "off" });
    };
    child.on("error", (error) => gone(error.message));
    child.on("close", () => gone(err.trim().split("\n").at(-1) || "The connection to the agent closed."));
    this.live.set(seat, live);
    this.set(seat, { state: "starting" });
    live.ready = this.prepare(seat, live).catch((error) => {
      this.close(seat);
      throw error;
    });
    // Whoever sends the message hears about a failure. This keeps it from counting as unhandled.
    live.ready.catch(() => {});
    return live;
  }
  private async prepare(seat: string, live: Live): Promise<void> {
    const { talk } = live;
    await talk.request("initialize", {
      protocolVersion: 1, clientInfo: { name: "agent-comms", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, 60);
    const session = this.board.sessionIn(seat, live.folder);
    const cwd = live.folder ? `${WORK}/${live.folder}` : WORK;
    const mcpServers = await this.servers(live.vm);
    let opened: Json | undefined;
    if (session) {
      live.session = session;
      opened = await talk.request("session/resume", { sessionId: session, cwd, mcpServers }, 90).catch((error) => {
        this.write(seat, "note", null, `The earlier conversation could not be opened (${error.message}). A new one starts, from the last save on the board.`);
        return undefined;
      });
    }
    if (!opened) {
      opened = await talk.request("session/new", { cwd, mcpServers }, 90);
      live.session = String(opened.sessionId);
      live.moved = !!live.folder && !!this.board.agentOf(seat).session;
    }
    this.board.setSession(seat, live.session, live.folder);
    this.options(seat, opened.configOptions);
    await talk.request("session/set_config_option", { sessionId: live.session, configId: "mode", value: "auto-approve" }, 30);
    await this.fit(seat, live);
    live.opening = false;
    if (!live.closed) this.set(seat, { state: "idle" });
  }
  /** A choice that it should run with and does not yet, for itself or from its role. */
  private misfit(seat: string): [id: string, value: string] | undefined {
    const { choices } = this.board.agentOf(seat);
    for (const id of CHOICES) {
      const option = this.of(seat).options.find((o) => o.id === id);
      const wanted = choices[id];
      if (option && wanted && wanted !== option.value && option.values.some((v) => v.value === wanted)) return [id, wanted];
    }
    return undefined;
  }
  private async fit(seat: string, live: Live): Promise<void> {
    for (let turns = 0; turns < CHOICES.length; turns++) {
      const next = this.misfit(seat);
      if (next) await this.choose(seat, live, ...next);
    }
  }
  private async choose(seat: string, live: Live, id: string, value: string): Promise<void> {
    const answer = await live.talk.request("session/set_config_option", { sessionId: live.session, configId: id, value }, 30);
    this.options(seat, answer.configOptions);
  }

  /** Gives the agent a message. It returns once the agent has it, not when the work is done. */
  async send(seat: string, said: Said): Promise<void> {
    this.mustReach(seat);
    said.id = ++this.count;
    this.queue.set(seat, [...(this.queue.get(seat) ?? []), said]);
    this.tell(seat);
    // It gets it when work goes on.
    if (this.board.paused) return;
    const live = await this.connect(seat).catch((error) => {
      // The sender hears that it failed, so it must not arrive later as a surprise.
      this.queue.set(seat, (this.queue.get(seat) ?? []).filter((one) => one !== said));
      throw error;
    });
    this.pump(seat, live);
  }
  /** The folder that it should work in now. Without a task it stays where it is. */
  private place(seat: string): string {
    const work = this.board.workplace(seat);
    return work && this.stays.get(seat) !== work.task ? work.folder : this.board.folderNow(seat);
  }
  private pump(seat: string, live: Live): void {
    if (live.closed || this.board.paused || this.of(seat).state !== "idle") return;
    // Its VM restarts first, with a new size.
    if (this.board.vmLater()[this.board.seat(seat).vm ?? ""]) return;
    // It changes to another program first. Only what the leader wrote to it goes before that.
    if (this.queue.get(seat)?.[0]?.kind === "board" && this.board.seat(seat).next) return;
    // Every turn begins here, so nothing gets past these two.
    if (this.queue.get(seat)?.length && this.mustChoose(seat)) return;
    if (this.queue.get(seat)?.[0]?.kind === "board" && this.board.seat(seat).duty === "off") return;
    if (this.queue.get(seat)?.length && this.place(seat) !== live.folder) {
      this.close(seat);
      return void this.flush(seat);
    }
    const said = this.queue.get(seat)?.shift();
    if (!said) return;
    if (!said.shown) this.write(seat, said.kind, null, said.text);
    said.shown = true;
    live.running.clear();
    live.held = false;
    this.set(seat, { state: "busy" });
    this.board.noteTurn(live.session, true);
    const prompt = [{ type: "text", text: said.text + (said.cutIn ? CUT_IN : "") }];
    if (live.moved) prompt.push({ type: "text", text: `\n\n[agent-comms board] This is a new conversation, for another project. You are in its folder, ~/src/${live.folder}. Run first: board me - it has your memory, your team and your task. If the folder is empty, board clone puts the code there.` });
    live.moved = false;
    if (!live.told) prompt.push({ type: "text", text: `\n\n[agent-comms board] For your information, no answer needed: ${this.board.githubNote(seat)}` });
    live.told = true;
    const ask = () => live.talk.request("session/prompt", { sessionId: live.session, prompt });
    // The default of its role may have changed since its last turn.
    (this.misfit(seat) ? this.fit(seat, live).then(ask) : ask()).then(
      ({ stopReason }) => {
        if (stopReason === "cancelled") this.write(seat, "note", null, live.held ? "Paused. It goes on from here later." : "Interrupted.");
        else if (stopReason && stopReason !== "end_turn") this.write(seat, "note", null, `The agent stopped: ${String(stopReason).replaceAll("_", " ")}.`);
      },
      (error: Error) => {
        if (live.stopped) return;
        if (error instanceof SignedOut) {
          // It reads the message again once somebody has signed in.
          this.queue.set(seat, [said, ...(this.queue.get(seat) ?? [])]);
          this.write(seat, "note", null, `It is not signed in to ${PROGRAMS[this.board.seat(seat).program]} any more. It goes on once you sign in.`);
          this.close(seat);
          return this.access.lost(live.vm);
        }
        this.write(seat, "note", null, `The turn failed: ${error.message}`);
        // A lost connection passes by itself, and then the board wakes the agent again.
        if (!live.closed) this.board.raise(seat, `its last turn failed (${error.message.slice(0, 150)})`, "Open the member in Chat.");
      },
    ).finally(() => {
      if (!live.stopped) this.ended(seat, live);
    });
  }
  private ended(seat: string, live: Live): void {
    this.flushText(seat);
    this.board.closeOutput(seat);
    if (live.closed) return this.tell(seat);
    live.running.clear();
    // One that stopped early counts as cut off, so that the board wakes it to go on.
    this.board.noteTurn(live.session, live.held);
    const work = this.board.current(seat) && this.board.workplace(seat);
    if (work && work.folder !== live.folder) this.stays.set(seat, work.task);
    if (!this.board.seat(seat).thread_id) this.board.raise(seat, "it ended its first turn without joining the board", "Open the member in Chat, and start a new agent or tell it what to do.");
    this.set(seat, { state: "idle" });
    if (live.stale) this.close(seat);
    if (this.queue.get(seat)?.length) {
      if (live.stale) void this.flush(seat);
      else this.pump(seat, live);
    } else if (!live.closed && this.misfit(seat)) {
      // The leader chose another model during the turn.
      this.fit(seat, live).catch((error: Error) => this.write(seat, "note", null, `The new choice did not work: ${error.message}`));
    }
  }
  /** What the leader wrote that the agent has not read yet. */
  unread(seat: string): { id: number; text: string }[] {
    return (this.queue.get(seat) ?? []).filter((said) => said.kind === "you").map(({ id, text }) => ({ id: id!, text }));
  }
  /** Takes a waiting message back. */
  unsend(seat: string, id: number): void {
    const queue = this.queue.get(seat) ?? [];
    if (!queue.some((said) => said.id === id)) throw new BoardError(`${seat} has already read it.`);
    this.queue.set(seat, queue.filter((said) => said.id !== id));
    this.tell(seat);
  }
  /** An agent takes no message during a turn, so the turn ends first. The conversation goes on with the message. */
  sendNow(seat: string, id: number): void {
    const said = this.queue.get(seat)?.find((one) => one.id === id);
    if (!said) throw new BoardError(`${seat} has already read it.`);
    this.queue.set(seat, [said, ...this.queue.get(seat)!.filter((one) => one !== said)]);
    if (this.board.paused) throw new BoardError("Work is paused. It reads this first when work goes on.");
    if (this.of(seat).state !== "busy") return;
    said.cutIn = true;
    this.interrupt(seat);
  }
  private async flush(seat: string): Promise<void> {
    try {
      this.pump(seat, await this.connect(seat));
    } catch (error) {
      this.write(seat, "note", null, (error as Error).message);
    }
  }

  /** Opens a new conversation for a member. What it knows comes from the board: its task and last save. */
  /** `go` says that the leader pressed Start with the model that it has. */
  start(seat: string, brief: string, go = false): void {
    this.drop(seat);
    if (go) this.awaitStart(seat, false);
    if (!this.vmReady(this.board.seat(seat).vm)) {
      this.briefs.set(seat, brief);
      this.write(seat, "note", null, "It starts as soon as its VM is up.");
      return;
    }
    if (this.accessOf(seat) !== "ready") {
      this.briefs.set(seat, brief);
      this.write(seat, "note", null, `It starts as soon as ${PROGRAMS[this.board.seat(seat).program]} is there and signed in.`);
      return;
    }
    if (this.mustChoose(seat)) {
      this.briefs.set(seat, brief);
      // Opening the conversation runs no model, and tells which ones there are.
      this.connect(seat).catch((error: Error) => this.write(seat, "note", null, `Its models could not be read: ${error.message}`));
      return;
    }
    this.write(seat, "note", null, "A new agent starts.");
    this.send(seat, { kind: "board", text: brief }).catch((error: Error) => {
      this.write(seat, "note", null, `It could not start: ${error.message}`);
      this.board.raise(seat, `it could not start (${error.message.slice(0, 150)})`, "Open the member in Chat.");
    });
  }
  /** Its VM is up: start the agent that waited for that, or open the conversation it has. That runs no model. */
  resume(seat: string): void {
    if (!this.reachable(seat) && this.vmReady(this.board.seat(seat).vm)) return;
    const brief = this.briefs.get(seat);
    if (this.choosing.has(seat) && (this.live.has(seat) || Date.now() - (this.resumed.get(seat) ?? 0) < 5 * 60_000)) return;
    if (brief) {
      if (this.choosing.has(seat)) this.resumed.set(seat, Date.now());
      this.briefs.delete(seat);
      return this.start(seat, brief);
    }
    if (this.live.has(seat) || (!this.board.agentOf(seat).session && !this.queue.get(seat)?.length) || Date.now() - (this.resumed.get(seat) ?? 0) < 5 * 60_000) return;
    this.resumed.set(seat, Date.now());
    // Without a key, or when it fails, the next message says what is wrong.
    this.connect(seat).then((live) => this.pump(seat, live), () => {});
  }
  interrupt(seat: string): void {
    const live = this.live.get(seat);
    if (!live || this.of(seat).state !== "busy") throw new BoardError(`${seat} is not working right now.`);
    live.talk.notify("session/cancel", { sessionId: live.session });
  }
  /** Ends the process and opens the same conversation again, for an agent that hangs. */
  async restart(seat: string): Promise<void> {
    this.close(seat);
    this.write(seat, "note", null, "Restarted. The conversation goes on.");
    this.pump(seat, await this.connect(seat));
  }
  async configure(seat: string, id: string, value: string): Promise<void> {
    if (!value) {
      this.board.setChoice(seat, id, "");
      const live = this.live.get(seat);
      if (live && this.of(seat).state === "idle") await this.fit(seat, live);
      return;
    }
    const option = this.of(seat).options.find((o) => o.id === id);
    if (!option?.values.some((v) => v.value === value)) throw new BoardError("The agent does not have this choice. Start it first.");
    // A turn keeps the model it began with. The next one starts with the new one.
    // One that does not run gets it when it starts.
    if (this.of(seat).state !== "busy" && this.status.get(seat)?.options.length) await this.choose(seat, await this.connect(seat), id, value);
    this.board.setChoice(seat, id, value);
  }
  /** Ends the process. The conversation stays in the VM. */
  close(seat: string): void {
    const live = this.live.get(seat);
    if (!live) return;
    live.closed = live.stopped = true;
    clearTimeout(live.own?.timer);
    this.live.delete(seat);
    this.flushText(seat);
    live.child.kill();
    live.talk.fail(new Error("Stopped."));
    this.board.closeOutput(seat);
    this.set(seat, { state: "off" });
  }
  /** Forgets the agent, when its place goes to a new one or to another machine. */
  drop(seat: string): void {
    this.close(seat);
    this.queue.delete(seat);
    this.briefs.delete(seat);
  }
  private awaitStart(seat: string, waits: boolean): void {
    if (this.choosing.has(seat) === waits) return;
    if (waits) this.choosing.add(seat);
    else this.choosing.delete(seat);
    this.board.keepAwaitingStart([...this.choosing]);
  }
  /** Whether it runs on a plan of the leader, who has not chosen a model and pressed Start yet. */
  private mustChoose(seat: string): boolean {
    if (!programs[this.board.seat(seat).program].signIn) return false;
    if (this.choosing.has(seat)) return true;
    if (this.board.agentOf(seat).choices.model) return false;
    this.awaitStart(seat, true);
    this.write(seat, "note", null, "Choose its model, then press Start. It uses nothing of your plan before that.");
    return true;
  }
  /** The leader has to choose a model before it starts. */
  chooses(seat: string): boolean {
    return !!programs[this.board.seat(seat).program].signIn && this.of(seat).state !== "busy" && (this.choosing.has(seat) || !this.board.agentOf(seat).choices.model);
  }
  /** The leader chose a model for an agent that worked before. It goes on in the same conversation. */
  chosen(seat: string): void {
    this.awaitStart(seat, false);
    this.goOn(seat);
  }
  /** The leader took it off duty: its turn ends now, not when it is done. */
  stop(seat: string): void {
    if (this.of(seat).state === "busy") this.interrupt(seat);
  }
  /** It is on duty again. What the board had for it meanwhile goes to it now. */
  goOn(seat: string): void {
    if (this.queue.get(seat)?.length && this.reachable(seat)) void this.flush(seat);
  }
  /** Forgets the agent and what its old program offered, before it runs on another one. */
  leave(seat: string): boolean {
    if (["busy", "starting"].includes(this.of(seat).state)) throw new BoardError(`${seat} is working right now. Change its program when it is done.`);
    // After a restart of the board, the start stands in the queue.
    const waited = this.briefs.has(seat) || Boolean(this.queue.get(seat)?.length);
    this.drop(seat);
    this.awaitStart(seat, false);
    this.status.delete(seat);
    return waited;
  }
  /** Somebody signed in, so whoever waited for that goes on in the next round. */
  signedIn(vm: string): void {
    const seat = this.board.memberIn(vm);
    if (seat) this.resumed.delete(seat);
  }
  /** Members whose program can say how much of its plan is used, and can be asked now. */
  planned(): string[] {
    return [...this.live].filter(([, live]) => live.talk.plan && !live.opening && !live.closed).map(([seat]) => seat).sort();
  }
  async plan(seat: string): Promise<Plan | null> {
    return await this.live.get(seat)?.talk.plan?.() ?? null;
  }
  /** `apply` changes the name on the board. The conversation opens again under the new name when the next message comes. */
  rename(seat: string, to: string, apply: () => void): void {
    if (this.of(seat).state === "starting") throw new BoardError(`${seat} is just starting. Try again in a minute.`);
    this.close(seat);
    apply();
    for (const map of [this.status, this.queue, this.briefs, this.resumed, this.stays] as Map<string, unknown>[]) {
      if (map.has(seat)) map.set(to, map.get(seat));
      map.delete(seat);
    }
    if (this.choosing.has(seat)) {
      this.awaitStart(to, true);
      this.awaitStart(seat, false);
    }
    this.tell(to);
  }
  /** A program reads its keys and tools when it starts, so a new key needs a new process. */
  keysChanged(vm: string): void {
    for (const [seat, live] of this.live) {
      if (live.vm !== vm) continue;
      if (this.of(seat).state === "busy" || live.opening) live.stale = true;
      else this.close(seat);
    }
  }
  closeAll(): void {
    clearTimeout(this.pausing);
    const unread = new Map(this.queue);
    for (const [seat, text] of this.briefs) unread.set(seat, [{ kind: "board", text }, ...(unread.get(seat) ?? [])]);
    this.board.keepUnread(Object.fromEntries([...unread].filter(([, said]) => said.length)));
    for (const seat of [...this.live.keys()]) this.close(seat);
  }

  /** For the wake-ups. An agent whose process is not running can be woken: that starts it. */
  /** Whether its last turn broke off, such as by a restart of the board, and it did not go on by itself soon after. */
  cutOff(seat: string): boolean {
    const { state, since } = this.of(seat);
    return state === "idle" && this.board.now() - since > this.quiet && this.board.turnOpen(seat);
  }
  idleOrBusy(seat: string): "idle" | "busy" {
    const { state } = this.of(seat);
    // After a turn that was cut off it may go on by itself. Until that is clear, nobody wakes it.
    return state === "busy" || state === "starting" || (state === "idle" && this.board.turnOpen(seat) && !this.cutOff(seat)) ? "busy" : "idle";
  }
}
