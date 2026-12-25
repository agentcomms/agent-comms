import type { Board, Seat } from "./board.ts";
import { command } from "./brief.ts";
import type { Runner } from "./runner-t3.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** An agent that spoke to the board this recently is awake. */
const AWAKE = 20 * SECOND;
const RECHECK = MINUTE;
/** Wake-ups with no contact afterwards before the seat counts as stuck. */
const MAX_SILENT = 2;
/** Wake-ups to continue a task without any saved progress. */
const MAX_WORK = 4;
const BUSY_TOO_LONG = 45 * MINUTE;
/** These pass by themselves, for example when the leader approves. The others need a new agent. */
const NEEDS_APPROVAL = "it is waiting for an approval or an answer in T3";
const VM_GONE = "its VM does not answer";
const VM_PATIENCE = 5 * MINUTE;
const LONG_BUSY = "it is busy but has not used the board for 45 minutes";
const RECLAIM = "Give its seat to a new agent: seat NAME, then start an agent with the brief it prints.";

export type WakerOptions = { browseMinutes: number; cli: string };

/** Why this seat should be awake now, or null to leave it asleep. */
function reason(board: Board, seat: Seat, options: WakerOptions): { words: string; forWork: boolean } | null {
  const run = command(options.cli, seat.vm);
  const waiting = board.waiting(seat.name);
  if (waiting) return { words: `You have ${waiting} new board item${waiting === 1 ? "" : "s"}. Run: ${run} inbox - and act on it.`, forWork: false };
  const task = board.current(seat.name);
  if (task?.status === "claimed") {
    return { words: `You still hold T-${task.id}. Run: ${run} me - then continue from your last checkpoint, and save, submit or report a blocker.`, forWork: true };
  }
  const ready = task ? undefined : board.ready(seat.name);
  if (ready) return { words: `T-${ready.id} is assigned to you and can start now. Run: ${run} claim T-${ready.id}`, forWork: true };
  const last = Math.max(seat.last_seen ?? 0, seat.last_wake ?? 0);
  if (options.browseMinutes > 0 && !task && board.now() - last >= options.browseMinutes * MINUTE && board.openChatSince(seat.name, last)) {
    return { words: `There are new messages in the open chat. Run: ${run} read general, and ${run} read help. Reply only if you can help, then stop.`, forWork: false };
  }
  return null;
}

async function visit(board: Board, runner: Runner, seat: Seat, options: WakerOptions): Promise<void> {
  const now = board.now();
  if (seat.duty === "off" || !seat.thread_id || now < seat.next_check) return;
  if (seat.alert && seat.alert !== NEEDS_APPROVAL && seat.alert !== LONG_BUSY && seat.alert !== VM_GONE) return;
  if (now - (seat.last_seen ?? 0) < AWAKE) return;
  const why = reason(board, seat, options);
  if (!why) return;
  board.checkAgain(seat.name, now + RECHECK);

  const vm = board.vms().find((v) => v.name === seat.vm);
  if (vm && vm.state !== "ready") {
    if (now - vm.since > VM_PATIENCE) board.raise(seat.name, VM_GONE, "Look at Machines on the Team page.");
    return;
  }

  const state = await runner.state(seat.thread_id, seat.vm);
  // Anything may have changed during that wait: look again before acting on it.
  const fresh = board.seat(seat.name);
  if (fresh.duty === "off" || fresh.thread_id !== seat.thread_id || fresh.last_seen !== seat.last_seen) return;
  if (state === "missing") return board.raise(seat.name, "its T3 thread is gone", RECLAIM);
  if (state === "waiting") return board.raise(seat.name, NEEDS_APPROVAL, "Open its thread in T3 Code.");
  if (state === "busy") {
    if (now - (seat.last_seen ?? 0) > BUSY_TOO_LONG) board.raise(seat.name, LONG_BUSY, "Look at its thread in T3 Code.");
    return;
  }
  if (fresh.silent_wakes >= MAX_SILENT) return board.raise(seat.name, "it does not react to wake-ups", RECLAIM);
  if (why.forWork && fresh.work_wakes >= MAX_WORK) return board.raise(seat.name, "it keeps stopping without saving progress", RECLAIM);
  board.noteWake(seat.name, why.forWork);
  await runner.send(seat.thread_id, `[agent-comms board] You are ${seat.name}. ${why.words} All commands: ${command(options.cli, seat.vm)} help`, seat.vm);
}

/** One round over all seats. One seat's failure does not stop the others. */
export async function wakeRound(board: Board, runner: Runner, options: WakerOptions): Promise<void> {
  board.raiseQuietTasks();
  for (const seat of board.seats()) {
    try {
      await visit(board, runner, seat, options);
    } catch (error) {
      board.log("board", "wake.failed", { seat: seat.name, error: (error as Error).message });
    }
  }
}

export function startWaker(board: Board, runner: Runner, options: WakerOptions): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const loop = async () => {
    try {
      await wakeRound(board, runner, options);
    } catch (error) {
      console.error("Wake round failed:", error);
    }
    if (!stopped) timer = setTimeout(loop, 10 * SECOND);
  };
  timer = setTimeout(loop, SECOND);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
