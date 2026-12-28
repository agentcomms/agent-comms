import { SILENT } from "./board.ts";
import type { Board, Seat } from "./board.ts";
import { command } from "./brief.ts";

/** What runs the agents, by the name of the member. */
export type Runner = {
  state(seat: string): Promise<"idle" | "busy">;
  send(seat: string, message: string): Promise<void>;
  /** Whether its last turn broke off before the end. */
  cutOff?(seat: string): boolean;
  /** Ends its process and opens the same conversation again. */
  restart?(seat: string): Promise<void>;
  /** What it runs right now. */
  doing?(seat: string): string;
  /** Whether its program is installed and signed in. Until then there is nobody to wake. */
  reachable?(seat: string): boolean;
  /** Ends the sleep commands in its VM that run longer than a minute. What follows them goes on. */
  endSleep?(vm: string): Promise<void>;
};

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
/** This passes by itself. The others need a new agent. */
const LONG_BUSY = "it is busy but nothing came from it for 45 minutes";
const RECLAIM = "Look with: check NAME. Then restart NAME, or give its seat to a new agent: seat NAME. The leader can also press Restart or Start over on its page.";

export type WakerOptions = { browseMinutes: number; cli: string };

/** Why this seat should be awake now, or null to leave it asleep. */
function reason(board: Board, runner: Runner, seat: Seat, options: WakerOptions): { words: string; forWork: boolean } | null {
  const run = command(options.cli, seat.vm);
  const waiting = board.waiting(seat.name);
  if (waiting) return { words: `You have ${waiting} new board item${waiting === 1 ? "" : "s"}. Run: ${run} inbox - and act on it.`, forWork: false };
  if (runner.cutOff?.(seat.name)) return { words: `Your last turn was cut off. Run: ${run} me - then go on where you stopped.`, forWork: false };
  // Others wait for a review, so it goes before the own work.
  const review = board.toReview(seat.name);
  if (review.length) return { words: `${review.join(", ")} ${review.length > 1 ? "wait" : "waits"} for your review. Run: ${run} read ${review[0]}`, forWork: true };
  const task = board.current(seat.name);
  if (task?.status === "claimed" && !task.blocked_by && !board.waitsFor(task).length) {
    return { words: `You still hold T-${task.id}. Run: ${run} me - then continue from your last checkpoint, and save, submit or report a blocker.`, forWork: true };
  }
  const ready = task ? undefined : board.ready(seat.name);
  if (ready) return { words: `T-${ready.id} is assigned to you and can start now. Run: ${run} claim T-${ready.id}`, forWork: true };
  const last = Math.max(seat.last_seen ?? 0, seat.last_wake ?? 0);
  if (options.browseMinutes > 0 && !task && board.now() - last >= options.browseMinutes * MINUTE && board.openChatSince(seat.name, last)) {
    return { words: `Somebody asks for help. Run: ${run} read help. Reply only if you can help, then stop.`, forWork: false };
  }
  return null;
}

/** An agent that waits with one long sleep would sleep on after the thing it waits for is there, and hears nobody meanwhile. */
async function rouse(board: Board, runner: Runner, seat: Seat): Promise<void> {
  if (!seat.vm || !/\bsleep\s+\d/.test(runner.doing?.(seat.name) ?? "")) return;
  if (board.vms().find((v) => v.name === seat.vm)?.state === "ready") await runner.endSleep?.(seat.vm);
}

async function visit(board: Board, runner: Runner, seat: Seat, options: WakerOptions): Promise<void> {
  const now = board.now();
  if (seat.duty === "off" || !seat.vm || !seat.thread_id || now < seat.next_check) return;
  if (seat.alert && seat.alert !== LONG_BUSY) return;
  if (now - (seat.last_seen ?? 0) < AWAKE) return;
  const why = reason(board, runner, seat, options);
  if (!why) return;
  const vm = board.vms().find((v) => v.name === seat.vm);
  // The board starts the VM of a member on duty by itself: see vm-keeper.ts.
  if (vm && vm.state !== "ready") return;
  if (runner.reachable?.(seat.name) === false) return;
  board.checkAgain(seat.name, now + RECHECK);

  const state = await runner.state(seat.name);
  // Anything may have changed during that wait: look again before acting on it.
  const fresh = board.seat(seat.name);
  if (fresh.duty === "off" || fresh.thread_id !== seat.thread_id || fresh.last_seen !== seat.last_seen) return;
  if (state === "busy") {
    // It may only be starting, so look again in the next round.
    board.checkAgain(seat.name, now);
    if (now - Math.max(seat.last_seen ?? 0, board.lastOutput(seat.name)) > BUSY_TOO_LONG) board.raise(seat.name, LONG_BUSY, "Look with: check NAME. A long command is normal. The leader can open the member in Chat.");
    return;
  }
  if (fresh.silent_wakes >= MAX_SILENT) {
    // A fresh process in the same conversation helps most of the time. Only when it does not is it something for others.
    if (runner.restart && board.revive(seat.name)) return runner.restart(seat.name);
    return board.raise(seat.name, SILENT, RECLAIM);
  }
  if (why.forWork && fresh.work_wakes >= MAX_WORK) return board.raise(seat.name, "it keeps stopping without saving progress", RECLAIM);
  board.noteWake(seat.name, why.forWork);
  await runner.send(seat.name, `[agent-comms board] You are ${seat.name}. ${why.words} All commands: ${command(options.cli, seat.vm)} help`);
}

/** One round over all seats. One seat's failure does not stop the others. */
export async function wakeRound(board: Board, runner: Runner, options: WakerOptions): Promise<void> {
  if (board.paused) {
    // Whoever sleeps could not stop for the pause.
    for (const seat of board.seats()) await rouse(board, runner, seat).catch(() => {});
    return;
  }
  board.raiseQuietTasks();
  board.bringShared();
  board.passOnWork();
  board.offerTasks();
  board.remindChecks();
  board.shareReviews();
  board.remindMerges();
  board.askForWork();
  board.askToSetUp();
  board.askToTidy();
  for (const seat of board.seats()) {
    try {
      await rouse(board, runner, seat);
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
