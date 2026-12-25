import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BoardError } from "./error.ts";

export type Target = { repo: string; branch: string | null };

export function branchName(value: string): string {
  const bad = /^[-/.]|[/.]$|\.\.|\/\/|\/\.|@\{|\.lock(\/|$)|[\s~^:?*[\\\u0000-\u001f\u007f]/;
  if (!value || value.length > 200 || bad.test(value)) throw new BoardError(`"${value}" is not a branch name.`);
  return value;
}

/** Reads a link to a branch, or a repository address with an optional #branch. */
export function parseTarget(value: string): Target {
  const link = value.trim();
  const [address, hash] = link.split("#", 2) as [string, string?];
  const ssh = /^(?:ssh:\/\/[\w.-]+@[\w.-]+(?::\d+)?\/|[\w.-]+@[\w.-]+:)[\w./~-]+$/.test(address) && !address.startsWith("-");
  if (ssh) return { repo: address, branch: hash ? branchName(hash) : null };
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new BoardError("Paste the link to the branch, such as https://github.com/me/game/tree/main");
  }
  if (url.protocol !== "https:") throw new BoardError("The link must start with https:// or be an SSH address.");
  if (url.username || url.password) throw new BoardError("Leave the user name and password out of the link: everyone on the team can read it.");
  const [, path, tree] = /^(\/.+?)(?:\/-)?(?:\/tree\/(.+?))?\/?$/.exec(url.pathname) ?? [];
  if (!path) throw new BoardError("This link names no repository.");
  const branch = hash ?? (tree ? decodeURIComponent(tree) : null);
  return { repo: `${url.origin}${path}`, branch: branch ? branchName(branch) : null };
}

const git = async (...args: string[]) => {
  try {
    const { stdout } = await promisify(execFile)("git", args, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 10_000_000 });
    return stdout.trim();
  } catch (error) {
    const { stderr, message } = error as Error & { stderr?: string };
    throw new Error(`git failed: ${(stderr || message).trim()}`);
  }
};

/**
 * Puts the target branch in ~/src/<branch>. Agents that share a home folder each get their own copy,
 * because two agents in one checkout would overwrite each other.
 */
export async function checkout(target: Target, seat: string, home = homedir()) {
  const name = (target.branch ?? target.repo.replace(/\.git$/, "").split(/[/:]/).at(-1)!).replaceAll("/", "-");
  for (const folder of [join(home, "src", name), join(home, "src", `${name}-${seat}`)]) {
    const mark = join(folder, ".git", "agent-comms.json");
    if (existsSync(folder)) {
      const owner = existsSync(mark) ? (JSON.parse(readFileSync(mark, "utf8")) as { seat: string; repo: string }) : null;
      if (owner?.seat !== seat || owner.repo !== target.repo) continue;
      await git("-C", folder, "fetch", "origin");
      return { folder, branch: target.branch, already_there: true };
    }
    mkdirSync(dirname(folder), { recursive: true });
    await git("clone", ...(target.branch ? ["--branch", target.branch] : []), "--", target.repo, folder);
    writeFileSync(mark, JSON.stringify({ seat, repo: target.repo }));
    return { folder, branch: target.branch ?? (await git("-C", folder, "branch", "--show-current")), already_there: false };
  }
  throw new Error(`~/src/${name} and ~/src/${name}-${seat} already hold something else. Clone ${target.repo} yourself, somewhere else.`);
}
