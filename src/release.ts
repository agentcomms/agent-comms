import { execFile } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardError } from "./error.ts";

export const ROOT = join(import.meta.dirname, "..");
const REPO = "agentcomms/agent-comms";
const DAY = 24 * 60 * 60_000;

/** A version that is out. `notes` says what is new in it, as Markdown. */
export type Release = { version: string; tag: string; notes: string };
/** What an update goes to, and how it went. `failed` says why the old version is back. */
export type Step = { from: string; to: string; tag: string };
export type Outcome = { from: string; to: string; failed?: string };

export const version = (root = ROOT): string => (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
export const changelog = (root = ROOT): string => readFileSync(join(root, "CHANGELOG.md"), "utf8").replaceAll("\r\n", "\n").replace(/^# .*\n+/, "");

/** Whether version `a` is newer than `b`. Both are three numbers. */
export function above(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number)) as [number[], number[]];
  const at = x.findIndex((n, i) => n !== y[i]);
  return at !== -1 && x[at]! > (y[at] ?? 0);
}

/** Every version that is out, newest first. It asks for the public list, and sends nothing about this board. */
export async function released(load: typeof fetch = fetch): Promise<Release[]> {
  const answer = await load(`https://api.github.com/repos/${REPO}/releases?per_page=30`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "agent-comms" }, signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!answer?.ok) throw new BoardError("GitHub did not say which versions there are. Try again later.");
  const all = (await answer.json()) as { tag_name?: string; body?: string | null; draft?: boolean; prerelease?: boolean }[];
  return all.filter((one) => !one.draft && !one.prerelease).flatMap(({ tag_name: tag = "", body }) => {
    const [, number] = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(tag) ?? [];
    return number ? [{ version: number, tag, notes: String(body ?? "").slice(0, 20_000) }] : [];
  }).sort((a, b) => (above(a.version, b.version) ? -1 : 1));
}

type Memory = { releaseCheck(): { on: boolean; at: number }; keepReleases(found: Release[]): void; now(): number };
/** Looks for a new version at most once a day, also when the board starts often, and never when the leader turned it off. */
export function watchReleases(board: Memory, load?: typeof fetch): () => void {
  const look = async () => {
    const { on, at } = board.releaseCheck();
    if (!on || board.now() - at < DAY) return;
    await released(load).then((found) => board.keepReleases(found), () => {});
  };
  const timers = [setTimeout(() => void look(), 60_000), setInterval(() => void look(), 60 * 60_000)];
  return () => timers.forEach((timer) => clearTimeout(timer));
}

function git(root: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: root, windowsHide: true, timeout: 5 * 60_000, maxBuffer: 20_000_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, out, err) => {
      if (!error) return resolve(out.trim());
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      reject(new BoardError(missing ? "Git was not found. An update needs it: https://git-scm.com" : `Git could not do it: ${(err.trim() || error.message).split("\n").slice(-3).join(" ").slice(0, 300)}`));
    });
  });
}
const yes = (work: Promise<unknown>) => work.then(() => true, () => false);

/** Gets the new version, but changes no file yet. Refuses when it could cost somebody their own changes. */
export async function prepare({ version: next, tag }: Release, root = ROOT): Promise<void> {
  // Without this, Git would work on a repository that this folder happens to be in.
  if (!existsSync(join(root, ".git"))) throw new BoardError("This copy was not made with git clone, so it cannot update itself. The guide says how to change to one that can, and keep your data.");
  const branch = await git(root, "branch", "--show-current");
  if (branch !== "main") throw new BoardError(`This copy is ${branch ? `on the branch ${branch}` : "on no branch"}, and only main is updated. Run: git switch main`);
  const own = (await git(root, "status", "--porcelain", "--untracked-files=no")).split("\n").filter(Boolean).map((line) => line.trim().replace(/^\S+\s+/, ""));
  if (own.length) throw new BoardError(`This copy has changes of its own, in ${own.slice(0, 5).join(", ")}${own.length > 5 ? ` and ${own.length - 5} more` : ""}. Commit them on another branch or undo them, then update.`);
  await git(root, "fetch", "--quiet", "--no-tags", `https://github.com/${REPO}.git`, `+refs/tags/${tag}:refs/tags/${tag}`);
  if (!(await yes(git(root, "merge-base", "--is-ancestor", "HEAD", `refs/tags/${tag}`)))) throw new BoardError(`This copy has commits that version ${next} does not have. Put them on another branch, then update.`);
  const { version: inside, engines } = JSON.parse(await git(root, "show", `refs/tags/${tag}:package.json`)) as { version?: string; engines?: { node?: string } };
  if (inside !== next) throw new BoardError(`The release ${next} holds version ${inside}, so it was made wrongly. Nothing was changed.`);
  const node = Number(/\d+/.exec(engines?.node ?? "")?.[0] ?? 0);
  if (node > Number(process.versions.node.split(".")[0])) throw new BoardError(`Version ${next} needs Node ${node} or newer, and this is ${process.versions.node}. Install it first: https://nodejs.org`);
  // Such as a file of the user where the new version has one too.
  await git(root, "read-tree", "--dry-run", "-m", "-u", "HEAD", `refs/tags/${tag}`);
}

/** Keeps a copy of the database and takes the new version. The board must have stopped. Gives what puts both back. */
export async function take({ from, to, tag }: Step, database: string, root = ROOT): Promise<() => Promise<void>> {
  const copy = database.replace(/\.sqlite$/, `-${from}-before-${to}.sqlite`);
  const was = await git(root, "rev-parse", "HEAD");
  const db = new DatabaseSync(database);
  const { busy } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
  db.close();
  // Then the copy would lack the newest work.
  if (busy) throw new BoardError("Another program is using the database.");
  copyFileSync(database, copy);
  await git(root, "merge", "--quiet", "--ff-only", `refs/tags/${tag}`);
  return async () => {
    for (const end of ["-wal", "-shm"]) rmSync(database + end, { force: true });
    copyFileSync(copy, database);
    // Unlike --hard, this never drops what somebody changed in the meantime.
    await git(root, "reset", "--quiet", "--keep", was);
  };
}
