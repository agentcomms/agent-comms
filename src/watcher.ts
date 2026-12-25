import type { Board } from "./board.ts";
import { GitHub, place } from "./github.ts";

const EVERY = 3 * 60_000;

/** Looks at each pull request and issue that a task waits for or has handed in, and tells the board how it stands. */
export async function watchRound(board: Board, github: GitHub, open: (sealed: string) => Promise<string>): Promise<void> {
  for (const { link, checks, member } of board.watched()) {
    const where = place(link);
    if (!where) continue;
    try {
      const sealed = member ? board.sealedKeys(member).github : null;
      board.sawLink(link, await github.standing(where, sealed ? await open(sealed) : null, checks));
    } catch {
      // GitHub or the network is away. The next round asks again.
    }
  }
}

export function startWatcher(board: Board, unseal: (sealed: string) => Promise<string>): () => void {
  const github = new GitHub();
  const opened = new Map<string, Promise<string>>();
  const open = (sealed: string) => {
    if (!opened.has(sealed)) opened.set(sealed, unseal(sealed));
    opened.get(sealed)!.catch(() => opened.delete(sealed));
    return opened.get(sealed)!;
  };
  let stopped = false;
  let running = false;
  let known = "";
  let last = 0;
  // A new link is looked at within seconds, the others every few minutes.
  const timer = setInterval(async () => {
    if (running || stopped) return;
    const links = JSON.stringify(board.watched());
    if (links === known && Date.now() - last < EVERY) return;
    running = true;
    known = links;
    last = Date.now();
    try { await watchRound(board, github, open); } catch (error) { console.error("Looking at GitHub failed:", error); }
    running = false;
  }, 5000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
