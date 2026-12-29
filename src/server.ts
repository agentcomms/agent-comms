import { createHash, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BoardError, keyValue, LEADER } from "./board.ts";
import type { Actor, Board } from "./board.ts";
import type { LeakCheck } from "./leaks.ts";
import type { UsageWatch } from "./usage.ts";
import type { Agents } from "./agents.ts";
import { brief } from "./brief.ts";
import type { Job } from "./machines.ts";
import { githubPicture, gravatarPicture } from "./picture.ts";
import { changes } from "./changes.ts";
import { commands, fromRepository, read, repository } from "./mcp.ts";
import type { McpUpdates } from "./mcp.ts";
import { above, changelog, prepare, released, version } from "./release.ts";
import type { Release, Step } from "./release.ts";
import { seal, unseal } from "./secret.ts";
import { design, limits, packs, PYTHONS } from "./vm-design.ts";
import type { VmKeeper } from "./vm-keeper.ts";

type Input = Record<string, unknown>;
/** What needs more rights than the board has: making, starting and stopping VMs. */
import type { SignIns } from "./sign-in.ts";
import { programs } from "./programs.ts";
import { PROGRAMS } from "./program.ts";
import type { ProgramId } from "./program.ts";
import type { ViewerWatch } from "./viewer.ts";

export type Machines = { installed(): boolean; outdated(): boolean; act(input: Input): Promise<unknown>; jobs(): Job[]; /** How many more VMs fit on this PC. */ room(): number; /** What a failed job was asked to do. */ again(id: number): Input; /** Makes the changes that waited for an agent to end its turn. */ due(): void; onChange(listener: () => void): void };
export type ServerOptions = { port: number; leaderKey: string; cli: string; machines?: Machines; agents?: Agents; keeper?: VmKeeper; usage?: UsageWatch; signIns?: SignIns; /** Newer versions of the MCP servers. */ updates?: McpUpdates; viewer?: Pick<ViewerWatch, "state" | "onChange">; /** Shows what the agents built. */ /** Looks for keys and passwords in a branch. */ leaks?(repo: string, base: string | null, branch: string): Promise<LeakCheck>; results?: { open(id: string, repo: string, branch: string | null, /** Its folder in a repository that holds several things. */ product?: string): Promise<string> }; /** Ends the board, once everyone has stopped or at once. */ leave?: { now(): void; whenQuiet(): void; stay(): void; readonly leaving: boolean; /** Puts another version in the place of this one, once everyone has stopped or at once. */ update?(step: Step, now: boolean): void; readonly updating?: string | null } };

/** Changes when a file of the web page does, so that an open page can say that it is an old one. */
const pageVersion = () => Math.max(...Object.values(PAGES).map(([file]) => statSync(new URL(`../web/${file}`, import.meta.url), { throwIfNoEntry: false })?.mtimeMs ?? 0));
const PAGES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/commands.js": ["commands.js", "text/javascript"],
  "/dom.js": ["dom.js", "text/javascript"],
  "/editor.js": ["editor.js", "text/javascript"],
  "/faces.js": ["faces.js", "text/javascript"],
  "/layout.js": ["layout.js", "text/javascript"],
  "/load.js": ["load.js", "text/javascript"],
  "/markdown.js": ["markdown.js", "text/javascript"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/screen.js": ["screen.js", "text/javascript"],
  "/device.js": ["device.js", "text/javascript"],
  "/codex.svg": ["codex.svg", "image/svg+xml"],
  "/qr.js": ["qr.js", "text/javascript"],
  "/terminal.js": ["terminal.js", "text/javascript"],
  "/claude.svg": ["claude.svg", "image/svg+xml"],
  "/mistral.svg": ["mistral.svg", "image/svg+xml"],
  "/style.css": ["style.css", "text/css"],
};
const MAX_BODY = 200_000;
/** A 5 MB file grows by a third on the way here. */
const MAX_FILE_BODY = 7_000_000;

function same(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Actions open to agents and to the leader. The board checks the role on each. */
function shared(board: Board, { cli, agents, keeper, machines, leaks }: ServerOptions, settle: (actor: Actor, input: Input) => unknown): Record<string, (actor: Actor, input: Input) => unknown> {
  return {
    post(actor, input) {
      const sent = board.post(actor, input);
      if (actor.role === "leader") for (const name of sent.told) if (name !== actor.name) board.wroteWhileAsked(name);
      return sent;
    },
    read: (actor, input) => board.read(actor, input),
    search: (actor, input) => board.search(actor, input),
    tasks: (_, input) => board.tasks(input),
    finished: (_, input) => board.finished(input),
    task_create: (actor, input) => board.createTask(actor, input),
    async task_update(actor, input) {
      if (leaks && ["submit", "pr", "approve", "publish"].includes(String(input.action)) && !input.no_code) {
        const task = board.showTask(Number(String(input.id).replace(/^T-/i, "")) || 0);
        const branch = typeof input.branch === "string" && input.branch ? input.branch : task.branch;
        if (task.kind === "task" && task.target && branch) board.noteLeaks(actor, input, await leaks(task.target.repo, task.target.branch, branch));
      }
      return board.update(actor, input);
    },
    ask: (actor, input) => board.ask(actor, input),
    task_edit: (actor, input) => board.editTask(actor, input),
    task_log: (_, input) => board.taskLog(input),
    task_mentions: (_, input) => board.mentions(input),
    raise: (actor, input) => board.openQuestion(actor, input),
    stop_asking: (actor, input) => board.stopAsking(actor, input),
    step: (actor, input) => board.addStep(actor, input),
    tick: (actor, input) => board.tick(actor, input),
    need: (actor, input) => board.addNeed(actor, input),
    report: (actor, input) => board.report(actor, input),
    met: (actor, input) => board.meetNeed(actor, input),
    roles: () => board.roles(),
    role_make: (actor, input) => board.makeRole(actor, input),
    projects: () => board.projects(),
    project_save: (actor, input) => board.saveProject(actor, input),
    project_text: (_, input) => board.projectText(input),
    files: () => board.files(),
    file_read: (_, input) => board.readFile(input),
    file_save: (actor, input) => board.saveFile(actor, input),
    file_move: (actor, input) => board.moveFile(actor, input),
    file_delete: (actor, input) => board.deleteFile(actor, input),
    attach: (actor, input) => board.attach(actor, input),
    channel: (actor, input) => board.addChannel(actor, input),
    duty: (actor, input) => board.setDuty(actor, input),
    new_vm(actor, input) {
      if (!keeper) throw new BoardError("This board cannot manage VMs.");
      return keeper.replace(actor, input);
    },
    check: (actor, input) => {
      const seat = String(input.seat ?? "").replace(/^@/, "");
      return board.check(actor, input, agents && board.seat(seat).vm ? agents.of(seat) : null);
    },
    restart(actor, input) {
      if (!agents) throw new BoardError("This board cannot run agents.");
      // While its VM still starts there is nothing to restart: the agent comes back with it. That is an answer, and no alarm.
      agents.mustReach(String(input.seat ?? "").replace(/^@/, ""));
      const seat = board.restarted(actor, input);
      // Not awaited: an agent that hangs in a VM that hangs would keep the caller waiting too.
      agents.restart(seat).catch((error: Error) => board.raise(seat, `it could not be restarted (${error.message.slice(0, 150)})`, `Look with: check ${seat}`));
      return { seat, restarting: true };
    },
    seat(actor, input) {
      const known = board.seats().find((s) => s.name === String(input.name ?? "").replace(/^@/, "").toLowerCase());
      // Another role is no new agent: it goes on in the same conversation.
      if (known && input.role !== undefined && board.role(input.role).id !== known.role_id) {
        const { name, role_name } = board.placeSeat(actor, { name: known.name, role: input.role });
        return { seat: name, brief: `${name} is a ${role_name} from now on, and keeps its conversation and its VM. The board tells it.` };
      }
      if (actor.role === "coordinator" && board.seat(actor.name).vm && !known?.vm && agents && machines?.installed()) {
        const { programs } = design({ programs: input.programs }, board.usualDesign());
        if (machines.room() <= 0) throw new BoardError("No more VMs fit on this PC. Plan with the team that you have, and give each member more than one part. Do not try again.");
        const seat = board.hire(actor, input);
        if (board.vmRule().may === "ask") return { seat, started: false, brief: `The leader decides whether ${seat} gets a VM. It starts by itself when it has one. Until then, plan with the team that you have.` };
        agents.mustHaveKey(seat);
        // Not awaited: it takes minutes, and the coordinator plans on meanwhile.
        machines.act({ action: "add", seat, programs }).then(
          (made) => { if (!board.seat(seat).vm) settle(LEADER, { seat, vm: (made as { vm: string }).vm }); },
        ).catch((error: Error) => board.raise(seat, `it could not get a VM (${error.message.slice(0, 200)})`, `Try again with: seat ${seat} - or go on without it.`));
        return { seat, started: true, brief: `${seat} is on the team. The board makes its VM now, and ${seat} starts to work in a few minutes. Give it tasks already.` };
      }
      const opened = board.openSeat(actor, input);
      const { vm } = board.seat(opened.seat);
      const words = brief(cli, opened.seat, opened.code, vm);
      // In a VM the board starts the agent itself, so there is nothing to pass on.
      if (vm && agents) {
        agents.start(opened.seat, words);
        return { seat: opened.seat, replaced: opened.replaced, started: true, brief: `The board starts ${opened.seat} itself, in its VM ${vm}. You do not need to do anything.` };
      }
      if (actor.role !== "leader" && board.seat(actor.name).vm) {
        return { seat: opened.seat, replaced: opened.replaced, brief: `${opened.seat} exists now, but no agent runs in it yet. Ask the leader to give it a VM. It then starts by itself.` };
      }
      return { ...opened, brief: words };
    },
  };
}

/** The JSON object in a request, or null when it is too long. */
async function readInput(req: http.IncomingMessage, action: string): Promise<Input | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > (action === "file_save" ? MAX_FILE_BODY : MAX_BODY)) return null;
    chunks.push(chunk);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BoardError("Send a JSON object.");
  return parsed as Input;
}

export async function startServer(board: Board, options: ServerOptions) {
  const { agents } = options;
  /** Enough to say on every page what an agent does. */
  const glance = (seat: string) => {
    const { state, since, doing } = agents!.of(seat);
    return { state, since, doing };
  };
  /** Whether the program of a member is there and signed in, for the page. */
  const accessOf = (seat: { vm: string | null; program: ProgramId }) => {
    const state = seat.vm && options.signIns ? options.signIns.of(seat.vm, seat.program) : "ready";
    return { state, note: state === "failed" ? options.signIns!.note(seat.vm!) : "" };
  };
  const common = shared(board, options, (actor, input) => settle(actor, input));
  const running = () => {
    if (!agents) throw new BoardError("This board cannot run agents.");
    return agents;
  };
  /** Moves a member. In its new VM a new agent starts at once. */
  const settle = (actor: Actor, input: Input) => {
    const moved = board.setVm(actor, input);
    const { seat, vm } = moved;
    if (!("code" in moved)) return { seat, vm };
    agents?.drop(seat);
    if (!vm && board.seat(seat).duty === "on") board.setDuty(actor, { seat, duty: "off" });
    if (vm && agents) {
      agents.mustHaveKey(seat);
      if (board.seat(seat).duty === "off") board.setDuty(actor, { seat, duty: "on" });
      agents.start(seat, brief(options.cli, seat, moved.code, vm));
    }
    return { seat, vm };
  };
  // Read once: after an update by hand, the files are newer than what runs.
  const current = version();
  const look = async () => board.keepReleases(await released());
  /** Two presses at once would stop the board in the middle of the first. */
  let preparing = false;
  const agent: typeof common = {
    ...common,
    me: (actor) => board.briefing(actor.name),
    inbox: (actor) => board.inbox(actor),
    save: (actor, input) => board.save(actor, input),
    pull: (actor, input) => board.pull(actor, input),
    note: (actor, input) => board.note(actor, input),
    setup(actor, input) {
      const said = board.reportSetup(actor, input);
      // An agent finds new tools only when its program starts.
      if (said.state === "done") agents?.keysChanged(board.seat(actor.name).vm!);
      return said;
    },
  };
  let changing = false;
  /** Agents whose turn is over change to the program that a saved setup gave them. */
  async function nextPrograms(): Promise<void> {
    if (changing) return;
    changing = true;
    try {
      for (const seat of board.seats()) {
        // What the leader wrote to it is for the agent that is there now.
        if (!seat.next || (agents && (["busy", "starting"].includes(agents.of(seat.name).state) || agents.unread?.(seat.name)?.length))) continue;
        try { await leader.agent_program!(LEADER, { ...JSON.parse(seat.next), seat: seat.name }); }
        // It began a turn just now, so it comes later.
        catch (error) { if (!board.seat(seat.name).next) board.nextFailed(seat.name, (error as Error).message); }
      }
    } finally { changing = false; }
  }
  const leader: typeof common = {
    ...common,
    instructions: (actor, input) => board.setInstructions(actor, input),
    role_copy: (actor, input) => board.copyRole(actor, input),
    role_edit: (actor, input) => board.editRole(actor, input),
    role_delete: (actor, input) => board.deleteRole(actor, input),
    answer: (actor, input) => board.answer(actor, input),
    unclear: (actor, input) => board.unclear(actor, input),
    overrule: (actor, input) => board.overrule(actor, input),
    dismiss_all: (actor, input) => board.dismissAll(actor, input),
    seat_place: (actor, input) => board.placeSeat(actor, input),
    lineup_save: (actor, input) => board.saveLineup(actor, input),
    lineup_delete: (actor, input) => board.deleteLineup(actor, input),
    async lineup_use(actor, input) {
      for (const name of board.useLineup(actor, input).on) {
        const seat = board.seat(name);
        if (!agents || seat.next || !seat.vm) continue;
        if (seat.thread_id && !board.agentOf(name).session) {
          try { await leader.agent_start!(actor, { seat: name }); } catch (error) { board.nextFailed(name, (error as Error).message); }
        } else agents.goOn?.(name);
      }
      await nextPrograms();
      return { waits: board.seats().filter((seat) => seat.next).map((seat) => seat.name) };
    },
    works: (actor, input) => board.setWorks(actor, input),
    work_save: (actor, input) => board.saveWorkKind(actor, input),
    work_delete: (actor, input) => board.deleteWorkKind(actor, input),
    seat_rename(actor, input) {
      const { name, to } = board.newName(actor, input);
      if (name === to) return { seat: to };
      if (options.machines?.jobs().some((job) => job.seat === name && !job.error)) throw new BoardError(`A VM is being made for ${name}. Rename it when that is done.`);
      if (agents) agents.rename(name, to, () => board.renameSeat(actor, { name, to }));
      else board.renameSeat(actor, { name, to });
      return { seat: to };
    },
    picture: (actor, input) => board.setPicture(actor, input),
    picture_github: async (actor, input) => board.setPicture(actor, { name: LEADER.name, picture: await githubPicture(input.account) }),
    picture_gravatar: async (actor, input) => board.setPicture(actor, { name: LEADER.name, picture: await gravatarPicture(input.email) }),
    seat_delete(actor, input) {
      const gone = board.removeSeat(actor, input);
      agents?.drop(gone.deleted);
      return gone;
    },
    seat_vm(actor, input) {
      return settle(actor, input);
    },
    duty(actor, input) {
      const set = board.setDuty(actor, input);
      if (set.duty === "off") agents?.stop?.(set.seat);
      else agents?.goOn?.(set.seat);
      return set;
    },
    agent_start(actor, input) {
      const { name: seat, duty } = board.seat(String(input.seat));
      running().mustHaveKey(seat);
      const goesOn = !!input.choices && !!board.seat(seat).thread_id && !!board.agentOf(seat).session && running().chooses(seat);
      // On duty, the board also gets its VM to run.
      if (duty === "off") board.setDuty(actor, { seat, duty: "on" });
      const choices = (input.choices ?? {}) as Record<string, unknown>;
      for (const id of ["model", "thinking"]) if (typeof choices[id] === "string") board.setChoice(seat, id, choices[id]);
      // It worked before and only had no model: nothing is lost, so it goes on where it stopped.
      if (goesOn && board.agentOf(seat).choices.model) return running().chosen(seat);
      const { code } = board.openSeat(actor, { name: seat });
      running().start(seat, brief(options.cli, seat, code, board.seat(seat).vm), !!board.agentOf(seat).choices.model);
    },
    async agent_say(_, input) {
      const words = String(input.text ?? "").trim();
      if (!words) throw new BoardError("Write a message first.");
      const seat = board.seat(String(input.seat));
      if (!seat.thread_id && !board.agentOf(seat.name).session) throw new BoardError(`Start ${seat.name} first.`);
      if (running().chooses(seat.name)) throw new BoardError(`Choose a model for ${seat.name} and press Start first.`);
      await running().send(seat.name, { kind: "you", text: words });
      board.wroteWhileAsked(seat.name);
    },
    agent_send_now: (_, input) => running().sendNow(board.seat(String(input.seat)).name, Number(input.id)),
    agent_unsend: (_, input) => running().unsend(board.seat(String(input.seat)).name, Number(input.id)),
    agent_interrupt: (_, input) => running().interrupt(board.seat(String(input.seat)).name),
    agent_restart: (actor, input) => running().restart(board.restarted(actor, input)),
    /** Another program knows nothing of the conversation, so a new agent goes on from the last save on the board. */
    agent_program(actor, input) {
      const seat = board.seat(String(input.seat));
      let begun = !!seat.thread_id || !!board.agentOf(seat.name).session;
      // One that still waits to start on the old program starts on the new one.
      if (input.program !== seat.program && agents?.leave(seat.name)) begun = true;
      if (!board.setProgram(actor, { seat: seat.name, program: input.program, choices: input.choices })) return;
      if (seat.vm) options.signIns?.again(seat.vm);
      if (begun && seat.vm && seat.duty === "on" && agents) return leader.agent_start!(actor, { seat: seat.name });
    },
    /** Looks at once whether the program is there and signed in, for Try again. */
    access_look(_, input) {
      const seat = board.seat(String(input.seat));
      if (!seat.vm || !options.signIns) return;
      options.signIns.again(seat.vm);
      return options.signIns.look(seat.vm, seat.program);
    },
    access_end(_, input) {
      const seat = board.seat(String(input.seat));
      if (!seat.vm || !options.signIns) throw new BoardError(`${seat.name} has no VM.`);
      if (agents && ["busy", "starting"].includes(agents.of(seat.name).state)) throw new BoardError(`${seat.name} is working right now. Sign it out when it is done.`);
      // Its process still has the login in its memory.
      agents?.close(seat.name);
      return options.signIns.signOut(seat.vm, seat.program);
    },
    terminal_keys: (_, input) => options.signIns?.type(String(input.id), String(input.keys ?? "")),
    agent_configure: (_, input) => running().configure(board.seat(String(input.seat)).name, String(input.id), String(input.value)),
    agent_output: (_, input) => ({ rows: board.output(input), agent: agents ? { ...agents.of(board.seat(String(input.seat)).name), unread: agents.unread(board.seat(String(input.seat)).name) } : null }),
    agent_looked: (_, input) => running().looked(String(input.name)),
    agent_events: (_, input) => board.eventsOf(input),
    async vm(actor, input) {
      if (!options.machines) throw new BoardError("This board cannot manage VMs.");
      if (input.action === "rename") return board.renameVm(actor, input);
      if (input.action === "again") input = options.machines.again(Number(input.id));
      if (input.action === "retry") return options.keeper?.retry(String(input.name));
      // Otherwise the board would start it again at once.
      const member = (input.action === "stop" || input.action === "delete") && board.memberIn(String(input.name));
      if (member && board.seat(member).duty === "on") board.setDuty(actor, { seat: member, duty: "off" });
      // Who moves into the new VM. The page may be closed by the time it is ready.
      const mover = input.action === "add" && input.seat ? board.seat(String(input.seat)) : null;
      if (mover?.vm) throw new BoardError(`${mover.name} already has a VM.`);
      if (mover) agents?.mustHaveKey(mover.name);
      const done = await options.machines.act(input);
      const made = (done as { vm?: string } | undefined)?.vm;
      if (mover && made && !board.seat(mover.name).vm) settle(actor, { seat: mover.name, vm: made });
      if (member && input.action === "delete") agents?.drop(member);
      return done;
    },
    vm_rule: (actor, input) => board.setVmRule(actor, input),
    key_save: async (actor, input) => board.saveKey(actor, { id: input.id, name: input.name, kind: input.kind, sealed: await seal(keyValue(input.kind, input.value)) }),
    key_delete: (actor, input) => board.deleteKey(actor, input),
    setup_save: (actor, input) => board.saveSetup(actor, input),
    setup_delete: (actor, input) => board.deleteSetup(actor, input),
    setup_retry: (actor, input) => board.retrySetup(actor, input),
    /** Fills in the form from a link, or from settings that somebody pasted. Nothing is saved yet. */
    mcp_read: (_, input) => { const repo = repository(String(input.text)); return repo ? fromRepository(repo) : read(String(input.text ?? "")); },
    async mcp_save(actor, input) {
      const old = input.id ? board.mcpServer(input.id) : null;
      const before = old?.sealed ? JSON.parse(await unseal(old.sealed)) as Record<string, string> : {};
      const env: Record<string, string> = {};
      for (const line of String(input.env ?? "").split("\n").filter((l) => l.trim())) {
        const [, name, value] = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
        if (!name) throw new BoardError(`Write each setting as NAME=value, not: ${line.slice(0, 20)}`);
        // The page never gets a value back, so an empty one means that it stays.
        env[name] = value || before[name] || "";
        if (!env[name]) throw new BoardError(`${name} has no value.`);
      }
      const names = Object.keys(env);
      const same = JSON.stringify(env) === JSON.stringify(before);
      if (input.install) commands(String(input.install));
      const saved = board.saveMcp(actor, { ...input, ...(same ? {} : { names, sealed: names.length ? await seal(JSON.stringify(env)) : "" }) });
      // A server that changed has to be found good again before agents get it.
      for (const vm of board.vms()) agents?.keysChanged(vm.name);
      return saved;
    },
    mcp_check: () => options.updates?.check(),
    /** To the version that the card offers. The page cannot name another one. */
    mcp_update(actor, input) {
      const server = board.mcp().find((s) => s.id === input.id);
      const update = server && options.updates?.of(server);
      if (!update) throw new BoardError("There is no newer version.");
      board.saveMcp(actor, { id: server.id, name: server.name, rule: server.rule, run: update.run, install: update.install });
      for (const vm of board.vms()) agents?.keysChanged(vm.name);
    },
    mcp_delete(actor, input) {
      board.deleteMcp(actor, input);
      for (const vm of board.vms()) agents?.keysChanged(vm.name);
    },
    mcp_retry: (actor, input) => board.retryMcp(actor, input),
    key_use: (actor, input) => board.useKey(actor, input),
    channel_edit: (actor, input) => board.editChannel(actor, input),
    pause(actor) {
      if (!agents) throw new BoardError("This board cannot run agents.");
      agents.pause(actor);
      return { working: agents.working() };
    },
    continue(actor) {
      if (!agents) throw new BoardError("This board cannot run agents.");
      options.leave?.stay();
      agents.carryOn(actor);
    },
    shut_down(actor, input) {
      if (!agents || !options.leave) throw new BoardError("This board cannot stop itself.");
      if (input.now !== true) agents.pause(actor);
      const working = agents.working();
      // After this answer is out.
      setTimeout(input.now === true ? options.leave.now : options.leave.whenQuiet, 100);
      return { working };
    },
    changes: () => ({ text: changelog() }),
    release_look: look,
    release_check: (actor, input) => board.setReleaseCheck(actor, input),
    release_seen: (actor) => board.seenUpdate(actor),
    /** Goes to the version that the page shows, or to the newest one. */
    async update(actor, input) {
      if (!agents || !options.leave?.update) throw new BoardError("This board cannot update itself.");
      if (preparing || options.leave.updating) throw new BoardError("An update is on its way already.");
      preparing = true;
      try {
        if (!input.version) await look();
        const to: Release | undefined = board.newerThan(current).find((one) => !input.version || one.version === input.version);
        if (!to) throw new BoardError(`There is no newer version than ${current}.`);
        const onDisk = version();
        if (onDisk !== current) throw new BoardError(above(onDisk, current) ? `Version ${onDisk} is here already. Restart the board to use it.` : `The files are version ${onDisk}, but ${current} runs. Restart the board first.`);
        await prepare(to);
        board.seenUpdate(actor);
        if (input.now !== true) agents.pause(actor);
        const working = agents.working();
        const step = { from: current, to: to.version, tag: to.tag };
        // After this answer is out.
        setTimeout(() => options.leave!.update!(step, input.now === true), 100);
        return { ...step, working };
      } finally {
        preparing = false;
      }
    },
    history: (_, input) => board.history(String(input.place)),
    /** The address where the leader can try what a goal or a task made. */
    async result_open(_, input) {
      const task = board.showTask(Number(String(input.id).replace(/^T-/i, "")) || 0, true);
      if (!options.results || !task.target) throw new BoardError("This has no repository, so there is nothing to open.");
      // What is not merged yet stands on a branch of its own.
      return { url: await options.results.open(task.id, task.target.repo, task.kind === "task" && task.branch && task.status !== "done" ? task.branch : task.target.branch, task.project?.files?.split("/")[1]) };
    },
    glimpses: (_, input) => board.glimpses(input),
    find: (_, input) => board.find(input),
    seen: (_, input) => board.markRead(input.all === true ? null : String(input.place)),
    state: () => board.reading(() => ({
      page: pageVersion(),
      watches: true,
      opens: Boolean(options.results),
      seats: board.seats().map((seat) => ({ ...seat, resting: seat.role === "coordinator" ? board.resting(seat.name) : null, idle: board.idle(seat.name), chooses: agents?.chooses?.(seat.name) ?? false, reviews: board.reviewing(seat.name), role_text: board.roleText(seat.name), does: board.does(seat), works_from: board.worksFrom(seat), model: board.modelOf(seat.name), unread: board.unread(seat.name), access: accessOf(seat), agent: seat.vm && agents ? { ...glance(seat.name), options: agents.of(seat.name).options } : null, started: !!board.agentOf(seat.name).session && !agents?.chooses?.(seat.name), own_choices: board.agentOf(seat.name).own, task: board.current(seat.name)?.id ?? null })),
      tasks: board.tasks({ all: true }).map(light),
      channels: board.channels(),
      places: board.places(),
      files: board.files(),
      notifications: board.notifications(),
      theme: board.setting("theme"),
      paused: board.paused ? { leaving: options.leave?.leaving ?? false, updating: options.leave?.updating ?? null } : null,
      release: { version: current, check: board.releaseCheck(), newer: board.newerThan(current), last: board.lastUpdate(), updates: Boolean(options.leave?.update) },
      pictures: board.pictures(),
      roles: board.roles(),
      work_kinds: board.workKinds(),
      model_works: board.modelWorks(),
      lineups: board.lineups(),
      /** What each agent program offered last, and the ways to sign in to it. */
      programs: Object.fromEntries(Object.entries(PROGRAMS).map(([id, name]) => [id, { name, menu: board.agentMenu(id as ProgramId), ways: (programs[id as ProgramId].signIn?.ways ?? []).map(({ command, ...way }) => way) }])),
      projects: board.projects(),
      project_versions: board.projectVersions(),
      keys: board.keys(),
      usage: options.usage?.list() ?? [],
      // `fresh` until it was ready for the first time.
      vms: board.vms().map((vm) => ({ ...vm, fresh: board.isFresh(vm) })),
      setups: board.setups(),
      mcp: board.mcp().map((s) => ({ ...s, newer: options.updates?.of(s)?.version ?? null })),
      mcp_looked: options.updates?.looked ?? null,
      viewer: options.viewer?.state() ?? null,
      vm_jobs: options.machines?.jobs() ?? [],
      vm_later: board.vmLater(),
      vm_helper: options.machines?.installed() ?? false,
      vm_helper_old: options.machines?.outdated() ?? false,
      vm_rule: board.vmRule(),
      vm_design: { usual: board.usualDesign(), limits: limits(), packs: packs(), pythons: PYTHONS },
      events: board.events(100),
    })),
  };

  const { state: whole } = leader;
  leader.state = async (actor, input) => {
    const now = await whole!(actor, input);
    return input.have ? changes(now as Parameters<typeof changes>[0], input.have) : now;
  };

  const streams = new Set<http.ServerResponse>();
  /** The page gets every task each time something changes. The long texts of a finished one come when somebody opens it. */
  function light<T extends { kind: string; status: string; evidence: unknown }>(task: T) {
    return task.kind === "task" && ["done", "cancelled"].includes(task.status) ? { ...task, body: "", checks: "", last_checkpoint: null, evidence: task.evidence ? "..." : null, light: true } : task;
  }
  const changed = () => {
    for (const stream of streams) stream.write("data: changed\n\n");
  };
  const stopListening = board.onChange(changed);
  options.machines?.onChange(changed);
  options.usage?.onChange(changed);
  options.signIns?.onChange(changed);
  options.viewer?.onChange(changed);
  const stopOutput = agents?.onOutput((seat) => {
    for (const stream of streams) stream.write(`event: agent\ndata: ${JSON.stringify({ seat, ...glance(seat) })}\n\n`);
  });
  const turnsOver = setInterval(() => void nextPrograms(), 15_000);
  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.write(": still here\n\n");
    // Whoever found this PC full moves in as soon as there is room.
    const { machines } = options;
    const next = machines?.jobs().find((job) => job.action === "add" && job.seat && /^There are already \d+ agent VMs/.test(job.error ?? "") && board.seats().some((s) => s.name === job.seat && !s.vm));
    if (next && machines!.room() > 0) Promise.resolve(leader.vm!(LEADER, { action: "again", id: next.id })).catch(() => {});
  }, 25_000);

  const listen = (work: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>) => http.createServer((req, res) => {
    work(req, res).catch((error) => {
      const mistake = error instanceof BoardError || error instanceof SyntaxError;
      if (!mistake) console.error(error);
      if (res.headersSent) return res.destroy();
      send(res, mistake ? 400 : 500, { error: mistake ? error.message : "The board had an internal error. See its log." });
    });
  });
  const server = listen(handle);
  const doors = new Map<string, http.Server>();
  const send = (res: http.ServerResponse, status: number, body: unknown, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const { port } = server.address() as AddressInfo;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    // Other websites open in the user's browser must not be able to use the board.
    if (!hosts.includes(req.headers.host ?? "")) return send(res, 403, { error: "Wrong host." });
    if (req.headers.origin && !hosts.some((host) => req.headers.origin === `http://${host}`)) {
      return send(res, 403, { error: "Wrong origin." });
    }
    const path = new URL(req.url ?? "/", "http://board").pathname;
    // Browsers share cookies between ports, so each board has its own name for it. Pages from before that have the plain one.
    const isLeader = [`board-${port}`, "board"].some((name) => same(new RegExp(`(?:^|; )${name}=([\\w-]+)`).exec(req.headers.cookie ?? "")?.[1] ?? "", options.leaderKey));

    if (req.method === "GET") {
      const page = PAGES[path];
      if (page) {
        const body = await readFile(new URL(`../web/${page[0]}`, import.meta.url));
        res.writeHead(200, {
          "content-type": `${page[1]}; charset=utf-8`,
          "cache-control": "no-store",
          "content-security-policy": "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'",
          "x-content-type-options": "nosniff",
        });
        return res.end(body);
      }
      if (path === "/leader/events" && isLeader) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.write("data: changed\n\n");
        streams.add(res);
        res.on("close", () => streams.delete(res));
        return;
      }
      return send(res, path === "/leader/events" ? 401 : 404, { error: "Not found." });
    }
    if (req.method !== "POST") return send(res, 405, { error: "Use POST." });

    const [, scope, action = ""] = path.split("/");
    const input = await readInput(req, action);
    if (!input) return send(res, 413, { error: "Too long." });

    if (path === "/leader/login") {
      if (!same(String(input.key ?? ""), options.leaderKey)) return send(res, 401, { error: "Wrong key." });
      return send(res, 200, { ok: true }, {
        "set-cookie": `board-${port}=${options.leaderKey}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      });
    }
    if (scope === "leader") {
      if (!isLeader) return send(res, 401, { error: "Open the board with the link that `node src/cli.ts open` prints." });
      if (action === "terminal") return terminal(input, res);
      if (!Object.hasOwn(leader, action)) return send(res, 404, { error: "Unknown action." });
      return send(res, 200, (await leader[action]!(LEADER, input)) ?? {});
    }
    if (scope === "agent") {
      const { status, body } = await forAgent(action, input, req, null);
      return send(res, status, body);
    }
    return send(res, 404, { error: "Not found." });
  }
  /** What the terminal of a sign-in shows, straight from the VM to the leader's page. Nothing of it is looked at, logged or kept here. When the page goes away, the terminal ends. */
  function terminal(input: Input, res: http.ServerResponse): void {
    const { signIns } = options;
    const seat = board.seat(String(input.seat));
    if (!signIns || !seat.vm) throw new BoardError(`${seat.name} has no VM to sign in in.`);
    const { id, child } = signIns.open(seat.vm, seat.program, String(input.way));
    res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-terminal": id });
    res.flushHeaders();
    for (const from of [child.stdout, child.stderr]) from?.on("data", (data: Buffer) => { if (!res.writableEnded) res.write(data); });
    child.on("close", () => res.end());
    child.on("error", () => res.end());
    res.on("close", () => signIns.close(id));
  }
  /** `from` is the VM the call came from, or null for this PC. */
  async function forAgent(action: string, input: Input, req: http.IncomingMessage, from: string | null): Promise<{ status: number; body: unknown }> {
    if (action === "join") return { status: 200, body: board.join(input, from) };
    if (!Object.hasOwn(agent, action)) return { status: 404, body: { error: "Unknown action." } };
    const actor = board.login(/^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "", from);
    const result = await agent[action]!(actor, input);
    // Every answer says whether something is waiting, so a busy agent finds out early.
    const waiting = board.waiting(actor.name);
    const notice = agents?.pauseNote(actor.name) ?? (waiting ? `You have ${waiting} new board item(s). Run inbox.` : null);
    return { status: 200, body: notice ? { result, notice } : { result } };
  }
  /** What a VM sees of the board: the agents' actions, and nothing of the leader's. */
  async function handleVm(req: http.IncomingMessage, res: http.ServerResponse, vm: string) {
    const [, scope, action = ""] = (req.url ?? "").split("/");
    if (req.method !== "POST" || scope !== "agent" || req.headers.origin) return send(res, 404, { error: "Not found." });
    const input = await readInput(req, action);
    if (!input) return send(res, 413, { error: "Too long." });
    const { status, body } = await forAgent(action, input, req, vm);
    return send(res, status, body);
  }

  const open = (at: http.Server, port: number) => new Promise<number>((resolve, reject) => {
    at.once("error", reject);
    at.listen(port, "127.0.0.1", () => resolve((at.address() as AddressInfo).port));
  });
  return {
    port: await open(server, options.port),
    /** The door for one VM. Its port is what tells that VM's calls apart from all others. */
    async openPort(vm: string): Promise<number> {
      const known = doors.get(vm);
      if (known) return (known.address() as AddressInfo).port;
      const door = listen((req, res) => handleVm(req, res, vm));
      doors.set(vm, door);
      return open(door, 0);
    },
    async close() {
      stopListening();
      stopOutput?.();
      clearInterval(heartbeat);
      clearInterval(turnsOver);
      for (const stream of streams) stream.end();
      await Promise.all([server, ...doors.values()].map((one) => {
        one.closeAllConnections();
        return new Promise((resolve) => one.close(resolve));
      }));
    },
  };
}
