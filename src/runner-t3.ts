import { spawn } from "node:child_process";

export type ThreadState = "idle" | "busy" | "waiting" | "missing";
/** What the board needs from whatever runs the agents. T3 Code is the only one so far. */
export type Runner = {
  /** `vm` is the VM the thread runs in, or null for this PC. */
  state(thread: string, vm: string | null): Promise<ThreadState>;
  send(thread: string, message: string, vm: string | null): Promise<void>;
};

const THREAD_ID = /^[\w:%.-]{1,600}$/;

/** Runs T3 Code's command line on this PC. */
export function t3(cli: string, args: string[], input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    // Windows starts a .cmd file only through its shell. Every argument is a fixed
    // word or a checked thread id; message text goes through stdin.
    const child =
      process.platform === "win32"
        ? spawn(`"${cli}" ${args.join(" ")}`, { shell: true, windowsHide: true })
        : spawn(cli, args);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("T3 Code did not answer in 30 seconds."));
    }, 30_000);
    let out = "";
    let err = "";
    child.stdout!.on("data", (data) => (out += data));
    child.stderr!.on("data", (data) => (err += data));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error((err || out).trim().slice(0, 500) || `T3 Code ended with code ${code}.`));
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

export type InVm = (vm: string, args: string[], input: string) => Promise<string>;
export function t3Runner(cli: string, inVm: InVm): Runner {
  const run = (vm: string | null, args: string[], input = "") => (vm ? inVm(vm, args, input) : t3(cli, args, input));
  const checked = (thread: string) => {
    if (!THREAD_ID.test(thread)) throw new Error("This is not a T3 Code thread id.");
    return thread;
  };
  return {
    async state(id, vm) {
      const { thread } = JSON.parse(await run(vm, ["thread", "show", "--json", checked(id)])) as {
        thread?: { activeRunId: string | null; pendingRequestCount: number; archived: boolean };
      };
      if (!thread || thread.archived) return "missing";
      // A message to a thread that waits for an answer would be taken as that answer.
      if (thread.pendingRequestCount > 0) return "waiting";
      return thread.activeRunId ? "busy" : "idle";
    },
    async send(id, message, vm) {
      await run(vm, ["thread", "send", "--json", checked(id), "-"], message);
    },
  };
}
