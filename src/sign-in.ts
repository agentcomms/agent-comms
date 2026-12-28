import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { BoardError } from "./error.ts";
import type { ProgramId } from "./program.ts";
import { programs } from "./programs.ts";

/** Whether the program of an agent is there and somebody is signed in: "out" waits for the leader. */
export type AccessState = "checking" | "installing" | "failed" | "out" | "ready";
type Known = { program: ProgramId; state: AccessState; /** Why it failed. */ note: string; next: number; busy: boolean; /** The program refused the sign-in that its status command found good. */ refused: boolean };
/** Runs a command in a VM and gives what it printed. */
type Run = (vm: string, command: string, seconds: number) => Promise<string>;
/** Starts a command in a VM with a terminal of its own, whose keys and screen are the input and output of the process here. */
type OpenTerminal = (vm: string, command: string) => ChildProcess;

const SOON = 15_000;
const LATER = 5 * 60_000;
/** So long the terminal gets to end by itself after Ctrl+C. */
const GOODBYE = 1000;

/**
 * Installs the program of an agent in its VM, and knows whether somebody is signed in there.
 * The user signs in to the unmodified program, in a terminal that leads straight into the VM. What goes through it is never kept, logged or looked at.
 */
export class SignIns {
  private readonly run: Run;
  private readonly openTerminal: OpenTerminal;
  private readonly now: () => number;
  private readonly known = new Map<string, Known>();
  private readonly terminals = new Map<string, { vm: string; child: ChildProcess }>();
  private readonly listeners = new Set<() => void>();
  /** Called when a program can be used from now on. */
  private readonly ready: (vm: string) => void;

  constructor(run: Run, openTerminal: OpenTerminal, ready: (vm: string) => void = () => {}, now: () => number = Date.now) {
    this.run = run;
    this.openTerminal = openTerminal;
    this.ready = ready;
    this.now = now;
  }
  onChange(listener: () => void): void { this.listeners.add(listener); }

  of(vm: string, program: ProgramId): AccessState {
    if (!programs[program].install && !programs[program].signIn) return "ready";
    const known = this.known.get(vm);
    return known?.program === program ? known.state : "checking";
  }
  note(vm: string): string { return this.known.get(vm)?.note ?? ""; }
  private set(vm: string, known: Known, state: AccessState, note = ""): void {
    if (known.state === state && known.note === note) return;
    Object.assign(known, { state, note });
    if (state === "ready") this.ready(vm);
    for (const listener of this.listeners) listener();
  }

  /** Called often while a VM is connected. It does something only when it is time to. */
  async look(vm: string, program: ProgramId): Promise<void> {
    const { install, signIn } = programs[program];
    if (!install && !signIn) return void this.known.delete(vm);
    let known = this.known.get(vm);
    if (known?.program !== program) this.known.set(vm, known = { program, state: "checking", note: "", next: 0, busy: false, refused: false });
    if (known.busy || this.now() < known.next) return;
    known.busy = true;
    try {
      if (install && ["checking", "installing", "failed"].includes(known.state)) {
        this.set(vm, known, "installing");
        await this.run(vm, install, 900);
      }
      const inside = !signIn || (signIn.signedIn(await this.run(vm, signIn.status, 60)) && !known.refused);
      this.set(vm, known, inside ? "ready" : "out");
      known.next = this.now() + (inside ? LATER : SOON);
    } catch (error) {
      // A lost connection says nothing about a sign-in that was good before.
      if (known.state !== "ready" && known.state !== "out") this.set(vm, known, "failed", (error as Error).message.split("\n").at(-1)!.slice(0, 300));
      known.next = this.now() + LATER;
    } finally {
      known.busy = false;
    }
  }
  /** Looks again at once, such as after somebody signed in, or when the leader presses Try again. */
  again(vm: string): void {
    const known = this.known.get(vm);
    if (known) Object.assign(known, { next: 0, refused: false });
  }
  /** The program itself said that nobody is signed in. */
  lost(vm: string): void {
    const known = this.known.get(vm);
    if (!known) return;
    known.refused = true;
    this.set(vm, known, "out");
  }

  /** Takes the login out of the VM, with the program's own command. */
  async signOut(vm: string, program: ProgramId): Promise<void> {
    const { signIn } = programs[program];
    if (!signIn || this.of(vm, program) !== "ready") throw new BoardError("Nobody is signed in here.");
    await this.run(vm, signIn.out, 60);
    this.again(vm);
    await this.look(vm, program);
  }

  /** Runs the program's own sign-in in a terminal. `way` is one of those that the program has, so nobody can run anything else here. */
  open(vm: string, program: ProgramId, way: string): { id: string; child: ChildProcess } {
    const chosen = programs[program].signIn?.ways.find((one) => one.id === way);
    if (!chosen) throw new BoardError("This program has no such way to sign in.");
    if (["checking", "installing", "failed"].includes(this.of(vm, program))) throw new BoardError("The program is not installed yet. Try again in a minute.");
    for (const [id, one] of this.terminals) if (one.vm === vm) this.close(id);
    const id = randomUUID();
    const child = this.openTerminal(vm, chosen.command);
    this.terminals.set(id, { vm, child });
    child.stdin?.on("error", () => {});
    const over = () => {
      if (!this.terminals.delete(id)) return;
      this.again(vm);
      void this.look(vm, program);
    };
    child.on("error", over);
    child.on("close", over);
    return { id, child };
  }
  type(id: string, keys: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new BoardError("This terminal is closed.");
    if (keys.length > 10_000) throw new BoardError("That is too much at once.");
    terminal.child.stdin?.write(keys);
  }
  close(id: string): void {
    const child = this.terminals.get(id)?.child;
    if (!child) return;
    // The program in the VM ends by itself. Without this it would wait there for a code that never comes.
    child.stdin?.end("\u0003");
    setTimeout(() => child.kill(), GOODBYE).unref();
  }
  closeAll(): void {
    for (const id of [...this.terminals.keys()]) this.terminals.get(id)!.child.kill();
  }
}
