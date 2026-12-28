import type { Board } from "./board.ts";
import type { Plan, ProgramId, Window } from "./program.ts";

const EVERY = 5 * 60_000;
const API = "https://api.mistral.ai/v1/billing/";

/** One plan of one account, with the keys that use it, or the members that are signed in to it. Mistral has the name of its keys, every other program its own. */
export type Usage = { provider: "mistral" | Exclude<ProgramId, "vibe">; keys: string[]; plan: string | null; windows: Window[]; at: number };
/** The members whose program tells how much of its plan is used, and what it says. */
type Members = { planned(): string[]; plan(seat: string): Promise<Plan | null> };

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null);
const words = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 60) : null);

/** Asks Mistral, as Vibe does, how much of the plan of this key is used. Gives null when it has no such plan, or does not tell this key. */
export async function readMistral(key: string, load: typeof fetch = fetch): Promise<{ plan: string | null; windows: Window[] } | null> {
  const ask = async (path: string) => {
    const answer = await load(`${API}${path}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if ([401, 403, 404].includes(answer.status)) return null;
    if (!answer.ok) throw new Error(`Mistral answered ${answer.status}.`);
    return await answer.json() as Record<string, unknown>;
  };
  const budget = (await ask("budget"))?.vibe_budget as Record<string, unknown> | null | undefined;
  if (!budget || budget.included === false) return null;
  const plan = words((await ask("subscription").catch(() => null))?.plan_name);
  const windows = (Array.isArray(budget.windows) ? budget.windows as Record<string, unknown>[] : []).flatMap((w) => {
    const [name, percent] = [words(w?.name), count(w?.usage_percentage)];
    return name && percent !== null ? [{ name, percent, resets_at: words(w.resets_at) }] : [];
  });
  const month = count(budget.usage_percentage);
  if (!windows.length && month !== null) windows.push({ name: "month", percent: month, resets_at: words(budget.reset_at) });
  // The shortest one runs out first.
  const order = (w: Window) => ["day", "week", "month"].indexOf(w.name);
  return windows.length ? { plan, windows: windows.sort((a, b) => order(a) - order(b)) } : null;
}

/** Two keys or sign-ins of one account share its plan. Their windows then end at the same time, give or take a moment. */
function add(all: Usage[], one: Usage): void {
  const ends = (windows: Window[]) => JSON.stringify(windows.map((w) => [w.name, w.resets_at && Math.round(Date.parse(w.resets_at) / 60_000)]));
  const same = all.find((u) => u.provider === one.provider && u.plan === one.plan && ends(u.windows) === ends(one.windows) && one.windows.some((w) => w.resets_at && w.name !== "month"));
  if (!same) return void all.push(one);
  same.keys.push(...one.keys);
  if (one.at > same.at) Object.assign(same, { windows: one.windows, at: one.at });
}
/** Keeps how much of each plan is used. A key that does not tell is left out. */
export class UsageWatch {
  private known: Usage[] = [];
  private readonly listeners = new Set<() => void>();
  list(): Usage[] { return this.known; }
  onChange(listener: () => void): void { this.listeners.add(listener); }

  async round(board: Board, unseal: (sealed: string) => Promise<string>, load: typeof fetch = fetch, members?: Members): Promise<void> {
    const next: Usage[] = [];
    for (const { name, sealed } of board.usedKeys("mistral")) {
      try {
        const found = await readMistral(await unseal(sealed), load);
        if (!found) continue;
        add(next, { provider: "mistral", keys: [name], ...found, at: Date.now() });
      } catch {
        // Mistral or the network is away. The last answer stays, with its time.
        const old = this.known.find((u) => u.keys.includes(name));
        if (old && !next.some((u) => u.keys.includes(name))) next.push(old);
      }
    }
    await Promise.all(board.seats().map(async ({ name, program, vm }) => {
      if (program === "vibe" || !vm) return;
      const asked = members?.planned().includes(name) ?? false;
      const found = asked ? await members!.plan(name).catch(() => undefined) : undefined;
      if (found) return add(next, { provider: program, keys: [name], ...found, at: Date.now() });
      // It said that there is no plan.
      if (found === null) return;
      // Its program does not run now. What it said last holds until that part of the plan starts again.
      const old = this.known.find((u) => u.provider === program && u.keys.includes(name));
      const windows = old?.windows.filter((w) => w.resets_at && Date.parse(w.resets_at) > Date.now()) ?? [];
      if (old && windows.length) add(next, { ...old, keys: [name], windows });
    }));
    this.known = next;
    for (const listener of this.listeners) listener();
  }

  start(board: Board, unseal: (sealed: string) => Promise<string>, members?: Members): () => void {
    let running = false;
    let keys = "";
    let last = 0;
    // Another key is looked at within seconds, the others every few minutes.
    const timer = setInterval(async () => {
      const now = JSON.stringify([board.usedKeys("mistral"), members?.planned(), board.seats().map((s) => s.program)]);
      if (running || (now === keys && Date.now() - last < EVERY)) return;
      running = true;
      [keys, last] = [now, Date.now()];
      try { await this.round(board, unseal, fetch, members); } catch (error) { console.error("Reading the usage failed:", error); }
      running = false;
    }, 5000);
    return () => clearInterval(timer);
  }
}
