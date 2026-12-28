import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { BoardError } from "./error.ts";
import { take } from "./release.ts";
import type { Outcome, Step } from "./release.ts";

const NOTE = "AGENT_COMMS_UPDATED";
/** How long a new version may take to start, such as to upgrade a large database, and how long it must stay up. */
const START = 3 * 60_000;
const STAY = 5_000;

/** How the update went that brought up this board, if one did. */
export function outcome(): Outcome | null {
  const note = process.env[NOTE];
  delete process.env[NOTE];
  return note ? (JSON.parse(note) as Outcome) : null;
}

type Run = { child: ChildProcess; running: Promise<void>; ended: Promise<{ code: number; update: Step | null }> };
function start(note: Outcome | null): Run {
  // The page is open already when the board comes back.
  const args = process.argv.slice(1).filter((arg) => !note || arg !== "--open");
  const env = { ...process.env, ...(note ? { [NOTE]: JSON.stringify(note) } : {}) };
  const child = spawn(process.execPath, [...process.execArgv, ...args], { env, windowsHide: true, stdio: ["inherit", "inherit", "inherit", "ipc"] });
  let update: Step | null = null;
  let up = () => {};
  const running = new Promise<void>((resolve) => { up = resolve; });
  child.on("message", (said: { running?: true; update?: Step }) => {
    if (said.running) up();
    if (said.update) update = said.update;
  });
  const ended = new Promise<{ code: number; update: Step | null }>((resolve) => {
    child.once("error", () => resolve({ code: 1, update: null }));
    child.once("exit", (code) => resolve({ code: code ?? 1, update }));
  });
  return { child, running, ended };
}

const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(resolve, ms, value).unref());
/** What is wrong with a new version that was just started, or null when it runs. */
async function trouble({ running, ended }: Run): Promise<string | null> {
  const gone = ended.then(({ code }) => `It stopped by itself (code ${code}). The log says more.`);
  const late = await Promise.race([gone, running.then(() => null), after(START, "It took too long to start.")]);
  return late ?? Promise.race([gone, after(STAY, null)]);
}

/** Runs the board, and puts a newer version in its place when the leader asks for one. If that does not start, the old one comes back with its database. */
export async function keepRunning(database: string): Promise<never> {
  let run = start(null);
  let stopping = false;
  process.on("SIGTERM", () => { stopping = true; run.child.kill("SIGTERM"); });
  // A terminal sends this to the board as well, which waits for its agents.
  process.on("SIGINT", () => {});
  for (;;) {
    const { code, update } = await run.ended;
    if (!update || stopping) process.exit(code);
    const { from, to } = update;
    const back = (why: string) => { console.error(`Version ${to} was not taken: ${why}`); return start({ from, to, failed: why }); };
    console.log(`Updating from ${from} to ${to}`);
    let undo;
    try {
      undo = await take(update, database);
    } catch (error) {
      if (!(error instanceof BoardError)) console.error(error);
      run = back((error as Error).message);
      continue;
    }
    run = start({ from, to });
    const wrong = await trouble(run);
    if (!wrong || stopping) continue;
    run.child.kill("SIGKILL");
    await run.ended;
    try {
      await undo();
    } catch (error) {
      console.error(`Version ${from} could not be put back: ${(error as Error).message}`);
      process.exit(1);
    }
    run = back(wrong);
  }
}
