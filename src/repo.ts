import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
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
  const how = `Run in your clone: board push T-3, with the number of your task - and then hand in again. You may always push your own branch there.`;
  if (!there) throw new Error(`The branch ${branch} is not in ${repo}, so nobody else can reach your work. ${how}`);
  if (commit && !there.startsWith(commit.toLowerCase())) throw new Error(`The branch ${branch} in ${repo} stands at ${there}, not at ${commit}. ${how}`);
  return there;
}

/** The added lines of a diff that speak of this board or of a task on it, each with its file. */
export function boardWords(diff: string): string[] {
  const found: string[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "").trim();
    else if (line.startsWith("+") && line.length < 2000 && /(?<![\w-])T-\d+\b|\bagent-comms\b/.test(line)) found.push(`${file}: ${line.slice(1).trim().slice(0, 160)}`);
  }
  return found;
}

/** Scripts and styles that a change adds to something with a web page, and that nothing there loads. Their name counts only in quotes or as an address, not in a comment. `files` are all files with their text. */
export function unloaded(added: string[], files: { path: string; text: string }[]): string[] {
  const top = (path: string) => (path.includes("/") ? path.split("/")[0]! : "");
  const pages = new Set(files.filter((f) => f.path.endsWith(".html")).map((f) => top(f.path)));
  return added.filter((path) => {
    const name = path.match(/([^/]+)\.(?:m?js|css)$/)?.[1];
    if (!name || !pages.has(top(path)) || /(^|\/)(tests?|tools|scripts|__tests__)\/|\.(test|spec|config)\.|(^|\/)\./.test(path)) return false;
    const plain = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Without its ending it must be a path: "fire" alone is only a word.
    const loads = new RegExp(`(["'\`/]${plain}\\.(m?js|css)(\\?[^"'\`)\\s]*)?|/${plain})["'\`]|url\\([^)"']*${plain}\\.css\\)`);
    return !files.some((f) => f.path !== path && top(f.path) === top(path) && loads.test(f.text));
  });
}

/** The links in a text that do not open for somebody without a login. A repository on GitHub may be private, so it does not count. */
export async function deadLinks(words: string, load: typeof fetch = fetch): Promise<string[]> {
  const links = [...new Set((words.match(/https:\/\/[^\s<>"'`)\]]+/g) ?? []).map((link) => link.replace(/[.,;:!?*]+$/, "")))].filter((link) => URL.canParse(link) && new URL(link).hostname !== "github.com").slice(0, 20);
  const tried = await Promise.all(links.map(async (link) => {
    const status = await load(link, { signal: AbortSignal.timeout(20_000) }).then((answer) => answer.status, () => 0);
    // A site may turn programs away with 401, 403 or 429, and still open for a person.
    return !status || status === 404 || status === 410 || status >= 500 ? `${link} (${status || "no answer"})` : null;
  }));
  return tried.filter((one) => one !== null);
}

/** OWNER/NAME of a repository on GitHub. */
const onGitHub = (repo: string) => /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo)?.[1] ?? null;
const gh = async (...args: string[]) => (await promisify(execFile)("gh", args, { timeout: 60_000 })).stdout.trim();

/** Brings the main branch of a fork up to date with its original. A push from an old fork would have to send everything it misses. */
async function freshFork(target: Code): Promise<string | null> {
  const [fork, original] = [onGitHub(target.repo), target.upstream && onGitHub(target.upstream.repo)];
  if (!fork || !original) return null;
  try {
    await gh("repo", "sync", fork, "--source", original, ...(target.upstream!.branch ? ["--branch", target.upstream!.branch] : []));
    return null;
  } catch (error) {
    return `The fork ${fork} could not be brought up to date: ${((error as { stderr?: string }).stderr || (error as Error).message).trim().slice(0, 200)}`;
  }
}
const HUGE_KB = 500_000;
/** Whether a repository is too big to copy with its whole history. */
async function huge(repo: string): Promise<boolean> {
  const name = onGitHub(repo);
  if (!name) return false;
  return Number(await gh("api", `repos/${name}`, "--jq", ".size").catch(() => 0)) > HUGE_KB;
}
const LIGHT = ["--depth", "1", "--filter=blob:none"];
const MANY_FILES = 20_000;
/** Puts the files of a light copy in its folder. When there are very many, only those at the top, and the agent adds what it needs. */
async function fill(folder: string): Promise<string> {
  const files = (await git("-C", folder, "ls-tree", "-r", "--name-only", "HEAD")).split("\n").length;
  if (files > MANY_FILES) await git("-C", folder, "sparse-checkout", "set", "--cone");
  await git("-C", folder, "checkout");
  return `This repository is very big, so you have only its newest state, without the history.${files > MANY_FILES ? ` It has ${files} files, and your folder holds only those at the top. Add a small folder that you need with: git sparse-checkout add FOLDER. From a very big folder, read one file with: git show HEAD:PATH - and commit a new file with: git add --sparse PATH` : ""}`;
}

async function addUpstream(folder: string, upstream: Target | null, light = false): Promise<void> {
  if (!upstream) return;
  const known = (await git("-C", folder, "remote")).split(/\s+/).includes("upstream");
  await git("-C", folder, "remote", known ? "set-url" : "add", "upstream", upstream.repo);
  await git("-C", folder, "fetch", ...(light ? [...LIGHT, "--no-tags", "upstream", upstream.branch ?? "HEAD"] : ["upstream"]));
}

/**
 * Where the work in a light copy started, or null for a full one. Git sends only new work when it knows a commit that GitHub has.
 * Once the main branch there has moved on, a light copy knows none, and downloads every file it lacks to send it back, until
 * GitHub refuses. A branch that is first made at this commit tells it.
 */
export async function startOf(folder: string): Promise<string | null> {
  if ((await git("-C", folder, "rev-parse", "--is-shallow-repository")) === "true") return (await git("-C", folder, "rev-list", "--max-parents=0", "HEAD")).split("\n")[0]!;
  if (!(await git("-C", folder, "config", "--get-regexp", "^remote\\..*\\.promisor$").catch(() => ""))) return null;
  return /^-(\w+)$/m.exec(await git("-C", folder, "rev-list", "--boundary", "HEAD", "--not", "--remotes"))?.[1] ?? null;
}

/** Makes the branch that several tasks share, from the main branch, when it is not there yet. */
async function readyBranch(target: Code): Promise<void> {
  const name = onGitHub(target.repo);
  if (!name || !target.branch || await git("ls-remote", "--", target.repo, `refs/heads/${target.branch}`)) return;
  const start = (await git("ls-remote", "--", target.repo, "HEAD")).split(/\s/)[0]!;
  // Another member may make it at the same moment.
  await gh("api", `repos/${name}/git/refs`, "-f", `ref=refs/heads/${target.branch}`, "-f", `sha=${start}`).catch(() => {});
}
/** Texts on GitHub stand on their own, so they do not name the tasks of the board. */
const forGitHub = (words: string) => words.replace(/\s*\(?\b[TMS]-\d+\b\)?/g, "").trim();
/** The open pull request of a branch, made when there is none. Null when the repository is not on GitHub or belongs to somebody else's project. */
export async function openPull(target: Code, branch: string, title: string, body: string): Promise<string | null> {
  const name = onGitHub(target.repo);
  if (!name || target.upstream) return null;
  const open = await gh("pr", "list", "-R", name, "--head", branch, "--state", "open", "--json", "url", "-q", ".[0].url");
  if (open) return open;
  await readyBranch(target);
  const said = await gh("pr", "create", "-R", name, "--head", branch, "--base", target.branch ?? await gh("api", `repos/${name}`, "-q", ".default_branch"), "--title", forGitHub(title) || branch, "--body", forGitHub(body) || "-");
  return said.match(/https:\/\/\S+\/pull\/\d+/)?.[0] ?? null;
}
/** What the reviewer says, on the pull request too. GitHub lets nobody approve what the same account opened, so then it is a comment. */
export async function sayOnPull(link: string, good: boolean, words: string): Promise<void> {
  const body = `${good ? "Approved" : "Needs changes"}. ${forGitHub(words)}`;
  await gh("pr", "review", link, good ? "--approve" : "--request-changes", "--body", body).catch(() => gh("pr", "comment", link, "--body", body)).catch(() => {});
}
const newestMain = (main: string, task: string) => `Bring the newest main branch into yours: git fetch origin && git merge origin/${main}. Solve what clashes, test it, push ${task}`;
/** Refuses work that does not fit the main branch any more, before a reviewer spends time on it. GitHub needs some seconds to find out. */
export async function fitsMain(link: string, task: string, wait = 3000): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const pull = JSON.parse(await gh("pr", "view", link, "--json", "mergeable,baseRefName").catch(() => "{}")) as { mergeable?: string; baseRefName?: string };
    if (pull.mergeable === "CONFLICTING") throw new Error(`Not handed in: it clashes with what others merged meanwhile, so a reviewer would test something that cannot go in. ${newestMain(pull.baseRefName!, task)}, then hand in again.`);
    if (pull.mergeable !== "UNKNOWN") return;
    await new Promise((done) => setTimeout(done, wait));
  }
}
/** The files that this branch and the main branch both changed since they parted. */
export function bothChanged(mine: string[], theirs: string[]): string[] {
  const other = new Set(theirs);
  return mine.filter((file) => other.has(file));
}
/** Merges an approved pull request. When others changed the same files meanwhile, it must be tried together with theirs first. */
export async function mergePull(link: string, task: string): Promise<void> {
  const pull = JSON.parse(await gh("pr", "view", link, "--json", "state,headRefOid,baseRefName,url")) as { state: string; headRefOid: string; baseRefName: string; url: string };
  if (pull.state === "MERGED") return;
  if (pull.state !== "OPEN") throw new Error(`${link} was closed without a merge. Find out why.`);
  const name = pull.url.split("/").slice(3, 5).join("/");
  const files = async (from: string, to: string) => (await gh("api", `repos/${name}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`, "-q", ".files[].filename")).split("\n").filter(Boolean);
  const again = `${newestMain(pull.baseRefName, task)}, then again: merge ${task}.`;
  const both = bothChanged(await files(pull.baseRefName, pull.headRefOid), await files(pull.headRefOid, pull.baseRefName));
  if (both.length) throw new Error(`Not merged. Others changed the same files meanwhile: ${both.slice(0, 8).join(", ")}. ${again}`);
  await gh("pr", "merge", link, "--merge", "--match-head-commit", pull.headRefOid).catch((error: Error) => { throw new Error(`GitHub did not merge it: ${error.message.split("\n").slice(1).join(" ").trim().slice(0, 300) || error.message.slice(0, 300)}. ${again}`); });
}
/** Pushes the branch that is checked out to the repository of a task, and makes sure that it is there. */
export async function push(target: Code, folder: string, wanted?: string) {
  const branch = wanted ? branchName(wanted) : await git("-C", folder, "branch", "--show-current");
  const main = (await git("ls-remote", "--symref", "--", target.repo, "HEAD")).match(/refs\/heads\/(\S+)/)?.[1];
  if (!branch) throw new Error("No branch is checked out here. Make one first: git switch -c NAME");
  if (branch === main || branch === target.branch) throw new Error(`${branch} is the main branch. Make one of your own for the task: git switch -c NAME`);
  if (await git("-C", folder, "status", "--porcelain", "--untracked-files=no")) throw new Error("There are changes that you did not commit. Commit them first, or put them back.");
  const note = await freshFork(target);
  const name = onGitHub(target.repo);
  const start = name ? await startOf(folder) : null;
  if (start && !(await git("ls-remote", "--", target.repo, `refs/heads/${branch}`)))
    await gh("api", `repos/${name}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${start}`).catch(() => {});
  await git("-C", folder, "push", "--", target.repo, `HEAD:refs/heads/${branch}`);
  const commit = await pushed(target.repo, branch, await git("-C", folder, "rev-parse", "HEAD"));
  return { branch, commit, repo: target.repo, ...(note ? { note } : {}) };
}

/**
 * Clones the repository into the folder of its project, ~/src/<project>, or to ~/src/<repo> without one. The agent makes its own branches there. A second
 * repository of the project, and a second agent that shares the home folder, get a folder beside it: two agents in one clone would overwrite each other.
 */
export async function clone(target: Code, seat: string, home = homedir(), project: string | null = null) {
  await readyBranch(target);
  const note = await freshFork(target);
  const light = await huge(target.repo);
  const name = target.repo.replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:\\]/).at(-1)!;
  const src = join(home, "src");
  const base = project ?? name;
  const folders = [base, ...(project ? [`${base}-${name}`] : []), `${base}-${seat}`].map((one) => join(src, one));
  // It stood deeper before, or outside the folder of its project.
  const before = project ? [join(src, "projects", project, name), join(src, "projects", project, `${name}-${seat}`), join(src, name)] : [];
  const ownerOf = (folder: string) => {
    const mark = join(folder, ".git", "agent-comms.json");
    return existsSync(mark) ? (JSON.parse(readFileSync(mark, "utf8")) as { seat: string; repo: string }) : null;
  };
  const mine = (folder: string) => ownerOf(folder)?.seat === seat && ownerOf(folder)?.repo === target.repo;
  const there = folders.find(mine);
  const old = there ? undefined : before.find(mine);
  for (const folder of there ? [there] : folders) {
    // The agent may have started in it already, while it was empty.
    if (existsSync(folder) && !readdirSync(folder).length && old) rmdirSync(folder);
    if (old && !existsSync(folder)) renameSync(old, folder);
    if (existsSync(folder) && readdirSync(folder).length) {
      if (!mine(folder)) continue;
      await git("-C", folder, "fetch", ...(light ? [...LIGHT, "--no-tags"] : []), "origin");
      await addUpstream(folder, target.upstream, light);
      return { folder, already_there: true, ...(note ? { note } : {}) };
    }
    mkdirSync(dirname(folder), { recursive: true });
    await git("clone", ...(light ? [...LIGHT, "--no-tags", "--no-checkout"] : []), ...(target.branch ? ["--branch", target.branch] : []), "--", target.repo, folder);
    writeFileSync(join(folder, ".git", "agent-comms.json"), JSON.stringify({ seat, repo: target.repo }));
    // Where the look command puts its picture. It is no part of the work.
    appendFileSync(join(folder, ".git", "info", "exclude"), "/look.png\n");
    const about = light ? await fill(folder) : null;
    await addUpstream(folder, target.upstream, light);
    return { folder, already_there: false, ...(about ? { about } : {}), ...(note ? { note } : {}) };
  }
  throw new Error(`${folders.join(" and ")} already hold something else. Clone ${target.repo} yourself, somewhere else.`);
}
