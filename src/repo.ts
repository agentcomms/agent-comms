import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BoardError } from "./error.ts";

export type Target = { repo: string; branch: string | null };
/** With an upstream, agents push to `repo` (a fork) and pull requests go to the upstream. */
export type Code = Target & { upstream: Target | null };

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
    throw new BoardError("Paste the link to the repository, such as https://github.com/me/game");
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

/** Makes sure that a branch is in the repository, at this commit. Gives the commit that stands there. */
export async function pushed(repo: string, branch: string, commit?: string): Promise<string> {
  const found = await git("ls-remote", "--", repo, `refs/heads/${branchName(branch)}`);
  const there = found.split(/\s/)[0]!;
  const how = `Run in your clone: git push ${repo} HEAD:refs/heads/${branch} - and then hand in again. You may always push your own branch there.`;
  if (!there) throw new Error(`The branch ${branch} is not in ${repo}, so nobody else can reach your work. ${how}`);
  if (commit && !there.startsWith(commit.toLowerCase())) throw new Error(`The branch ${branch} in ${repo} stands at ${there}, not at ${commit}. ${how}`);
  return there;
}

async function addUpstream(folder: string, upstream: Target | null): Promise<void> {
  if (!upstream) return;
  const known = (await git("-C", folder, "remote")).split(/\s+/).includes("upstream");
  await git("-C", folder, "remote", known ? "set-url" : "add", "upstream", upstream.repo);
  await git("-C", folder, "fetch", "upstream");
}

/**
 * Clones the repository to ~/src/<repo>. The agent makes its own branches there. Agents that share a home
 * folder each get their own clone, because two agents in one clone would overwrite each other.
 */
export async function clone(target: Code, seat: string, home = homedir()) {
  const name = target.repo.replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:\\]/).at(-1)!;
  for (const folder of [join(home, "src", name), join(home, "src", `${name}-${seat}`)]) {
    const mark = join(folder, ".git", "agent-comms.json");
    if (existsSync(folder)) {
      const owner = existsSync(mark) ? (JSON.parse(readFileSync(mark, "utf8")) as { seat: string; repo: string }) : null;
      if (owner?.seat !== seat || owner.repo !== target.repo) continue;
      await git("-C", folder, "fetch", "origin");
      await addUpstream(folder, target.upstream);
      return { folder, already_there: true };
    }
    mkdirSync(dirname(folder), { recursive: true });
    await git("clone", ...(target.branch ? ["--branch", target.branch] : []), "--", target.repo, folder);
    writeFileSync(mark, JSON.stringify({ seat, repo: target.repo }));
    await addUpstream(folder, target.upstream);
    return { folder, already_there: false };
  }
  throw new Error(`~/src/${name} and ~/src/${name}-${seat} already hold something else. Clone ${target.repo} yourself, somewhere else.`);
}
