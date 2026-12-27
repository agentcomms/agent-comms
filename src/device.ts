import type { ChildProcess } from "node:child_process";

/** A sign-in with a link and a one-time code, as the leader's page shows it. */
export type Device = { state: "none" | "starting" | "open" | "done" | "failed"; link?: string; code?: string; /** When the code stops working. */ until?: number; note?: string };
type Run = { child: ChildProcess; timer: NodeJS.Timeout; shown: Device };

/** How long such a code works. */
const LIFE = 15 * 60_000;
const NOT_ALLOWED = "If you have not done so, allow device sign-in in ChatGPT under Settings, Security. Then try again.";

const bare = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replaceAll("\r", "");
/** Finds the link and the code in what `codex login --device-auth` prints. Only a page of OpenAI counts, because the words come from the VM of an agent. */
export function deviceCode(output: string): { link: string; code: string } | null {
  const text = bare(output);
  const link = /https:\/\/auth\.openai\.com\/[\w./-]*(?=\s)/.exec(text)?.[0];
  const code = /^\s*([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8})+)\s*\n/m.exec(text)?.[1];
  return link && code ? { link, code } : null;
}

/**
 * Runs the sign-in of a program in the VM of a member. The link and the code stay in this object until the sign-in ends:
 * they go to the leader's page, and never into the database, the events, the chat or a log.
 */
export class DeviceSignIns {
  private readonly runs = new Map<string, Run>();
  private readonly open: (seat: string) => ChildProcess;
  private readonly signedIn: (seat: string) => Promise<boolean>;
  private readonly life: number;

  /** `open` starts the program's own sign-in. `signedIn` asks the program itself how that went. */
  constructor(open: (seat: string) => ChildProcess, signedIn: (seat: string) => Promise<boolean>, life = LIFE) {
    this.open = open;
    this.signedIn = signedIn;
    this.life = life;
  }

  of(seat: string): Device {
    return this.runs.get(seat)?.shown ?? { state: "none" };
  }
  /** Begins, or begins again with a new code. */
  start(seat: string): Device {
    this.cancel(seat);
    const child = this.open(seat);
    let output = "";
    let over = false;
    const run: Run = { child, shown: { state: "starting" }, timer: setTimeout(() => finish("The code has run out. Try again for a new one."), this.life) };
    const finish = (note: string) => {
      if (over) return;
      over = true;
      clearTimeout(run.timer);
      child.kill();
      const shown = run.shown.state;
      // The program says itself whether it worked. Its words are not passed on, because the code can stand in them.
      this.signedIn(seat).catch(() => false).then((yes) => {
        run.shown = yes ? { state: "done" } : { state: "failed", note: shown === "starting" ? `Codex gave no code. ${NOT_ALLOWED}` : note };
      });
    };
    const read = (data: unknown) => {
      if (over || run.shown.state !== "starting") return;
      output = `${output}${data}`.slice(-8000);
      const found = deviceCode(output);
      if (found) run.shown = { state: "open", ...found, until: Date.now() + this.life };
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("error", () => finish("The VM does not answer. Try again in a minute."));
    child.on("close", () => finish(`The sign-in ended before it was done. ${NOT_ALLOWED}`));
    this.runs.set(seat, run);
    return run.shown;
  }
  cancel(seat: string): void {
    const run = this.runs.get(seat);
    if (!run) return;
    this.runs.delete(seat);
    clearTimeout(run.timer);
    run.child.kill();
  }
  stop(): void {
    for (const seat of [...this.runs.keys()]) this.cancel(seat);
  }
}
