import type { Agents } from "./agents.ts";
import { LEADER } from "./board.ts";
import type { Actor, Board, Vm } from "./board.ts";
import { brief } from "./brief.ts";
import { BoardError } from "./error.ts";

const MINUTE = 60_000;
/** A short break in the connection is no reason to act. */
const BLINK = 15_000;
/** How long a VM gets to answer after it was started. */
const PATIENCE = 4 * MINUTE;
const RETRY = 5 * MINUTE;
/** What the note of a VM starts with while its programs are installed. */
export const GETTING_READY = "Installing";

/** Starts, stops or adds a VM. With "add", the name is the VM that the new one takes after. Null without the helper, or on a system without Hyper-V. */
export type Act = (action: "add" | "start" | "stop", name?: string) => Promise<{ vm?: string }>;
type Outage = { step: "new" | "started" | "restarted" | "problem"; at: number };

/** Keeps the VM of every member on duty running, and moves a member out of one that is broken. */
export class VmKeeper {
  private readonly board: Board;
  private readonly act: Act | null;
  private readonly agents: Agents | null;
  private readonly cli: string;
  private readonly outages = new Map<string, Outage>();
  /** VMs that something is being done to right now. */
  private readonly busy = new Set<string>();

  constructor(board: Board, options: { act: Act | null; agents: Agents | null; cli: string }) {
    this.board = board;
    this.act = options.act;
    this.agents = options.agents;
    this.cli = options.cli;
  }

  async round(): Promise<void> {
    await Promise.all(this.board.vms().map((vm) => this.visit(vm).catch((error) => console.error(`${vm.name}:`, error))));
  }
  private async visit(vm: Vm & { seat: string | null }): Promise<void> {
    const { name, seat } = vm;
    if (this.busy.has(name)) return;
    if (vm.state === "ready") {
      this.outages.delete(name);
      if (seat && this.board.seat(seat).duty === "on") this.agents?.resume(seat);
      return;
    }
    // A new VM is watched until it was ready once, also without a member.
    if (!this.board.isFresh(vm) && (!seat || this.board.seat(seat).duty === "off")) return void this.outages.delete(name);
    const now = this.board.now();
    const outage = this.outages.get(name) ?? { step: "new", at: now };
    this.outages.set(name, outage);
    const waited = now - outage.at;
    if (outage.step === "new" ? waited < BLINK : outage.step === "problem" ? waited < RETRY : waited < PATIENCE) return;
    // It answers already, and installs its programs.
    if (vm.note.startsWith(GETTING_READY)) return;
    const broken = (why: string) => {
      this.outages.set(name, { step: "problem", at: this.board.now() });
      this.board.vmProblem(name, why);
    };
    if (!this.act) return broken("It does not answer. Start it with the program that runs your VMs.");
    if (outage.step === "restarted") return broken(`It runs, but does not answer, also after a restart. ${vm.note}`.trim());
    this.busy.add(name);
    try {
      if (outage.step === "started") await this.act("stop", name);
      await this.act("start", name);
      const step = outage.step === "new" ? "started" : outage.step === "started" ? "restarted" : "problem";
      this.outages.set(name, { step, at: this.board.now() });
    } catch (error) {
      broken(`It could not be started. ${(error as Error).message}`);
    } finally {
      this.busy.delete(name);
    }
  }

  /** Tries a VM again from the start, without waiting for the next try. */
  retry(vm: string): void {
    this.outages.set(vm, { step: "new", at: 0 });
    void this.round();
  }

  /** Moves a member to another VM. It answers at once: making a VM takes minutes. */
  replace(actor: Actor, input: { seat?: unknown; note?: unknown }): { seat: string; moving: true } {
    const { seat, vm, why } = this.board.mayReplaceVm(actor, input);
    // A free VM may be meant for something else. It is taken only when the old one is broken.
    const clean = !this.board.vms().find((v) => v.name === vm)!.problem;
    if (!this.act) throw new BoardError("The helper for VMs is not installed, so the board cannot make one.");
    if (this.busy.has(vm)) throw new BoardError(`The board is busy with ${vm}. Try again in a few minutes.`);
    this.busy.add(vm);
    this.board.replacingVm(actor, seat, vm, why);
    this.move(this.act, seat, vm, clean)
      .catch((error: Error) => this.board.vmProblem(vm, `${seat} could not get a new VM. ${error.message}`))
      .finally(() => this.busy.delete(vm));
    return { seat, moving: true };
  }
  private async move(act: Act, seat: string, old: string, clean: boolean): Promise<void> {
    // It may be past stopping. Its disk stays, so nothing in it is lost.
    await act("stop", old).catch(() => {});
    const free = clean ? undefined : this.board.vms().find((vm) => !vm.seat && !vm.problem && vm.state === "ready")?.name;
    const vm = free ?? (await act("add", old)).vm!;
    // The leader may have moved or removed it during those minutes.
    if (this.board.seat(seat).vm !== old) return;
    const moved = this.board.setVm(LEADER, { seat, vm });
    if ("code" in moved) this.agents?.start(seat, brief(this.cli, seat, moved.code, vm));
  }

  start(): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout;
    const loop = async () => {
      // Not awaited: starting one VM can take minutes, and the others go on.
      void this.round();
      if (!stopped) timer = setTimeout(loop, 5000);
    };
    timer = setTimeout(loop, 3000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }
}
