import { BoardError } from "./error.ts";

/** An MCP server as people write it down: a command line or a web address, and the keys and settings it needs. */
export type McpServer = { name: string; run: string; env: Record<string, string>; install: string; rule: string };
type Json = Record<string, any>;

/** The words of a command line, as a shell would split them. */
export function split(line: string): string[] {
  return [...line.matchAll(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g)].map(([word]) =>
    word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, double, single) => single ?? double.replace(/\\(["\\$`])/g, "$1")));
}
const join = (words: string[]) => words.map((word) => (/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`)).join(" ");
export const isAddress = (run: string) => /^https?:\/\//i.test(run);

/** How the Agent Client Protocol wants to hear of it. */
export function wire({ name, run, env }: Pick<McpServer, "name" | "run" | "env">): Json {
  const pairs = Object.entries(env).map(([key, value]) => ({ name: key, value }));
  if (isAddress(run)) return { type: "http", name, url: run, headers: pairs };
  const [command, ...args] = split(run);
  return { name, command, args, env: pairs };
}

const server = (name: string, run: string, env: Record<string, string> = {}): McpServer => ({ name: tidy(name), run, env, install: "", rule: "" });
const tidy = (name: string) => name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
/** A name for a command that has none, such as "playwright" for npx -y @playwright/mcp@1.2.0. */
function nameOf(run: string): string {
  if (isAddress(run)) return new URL(run).hostname.replace(/^(mcp|www|api)\./, "").split(".")[0]!;
  const words = split(run).filter((word) => !word.startsWith("-"));
  const what = /^(npx|uvx|bunx|pnpx|node|python3?|docker)$/.test(words[0] ?? "") ? words.findLast((word) => !/^(run|exec)$/.test(word))! : words[0]!;
  const parts = what.replace(/(?<=.)@[^/]*$/, "").replace(/\.\w+$/, "").split("/").map((part) => part.replace(/^@/, ""));
  return parts.findLast((part) => !/^(mcp|server|mcp-server)$/.test(part))!.replace(/^(mcp-server|server|mcp)-|-(mcp|server|mcp-server)$/g, "");
}
function fromJson(all: Json): McpServer[] {
  const list: Json = all.mcpServers ?? all.mcp_servers ?? all.context_servers ?? all.servers ?? all.mcp?.servers ?? all.mcp ?? (typeof all.command === "string" || all.url ? { [all.name ?? ""]: all } : all);
  return Object.entries(list).flatMap(([name, one]) => {
    if (!one || typeof one !== "object") return [];
    const address = one.url ?? one.serverUrl ?? one.httpUrl;
    if (address) return [server(name || nameOf(address), String(address), one.headers ?? {})];
    const words = [one.command, ...(one.args ?? [])].flat();
    return words[0] ? [server(name || nameOf(join(words)), join(words.map(String)), one.env ?? one.environment ?? {})] : [];
  });
}
/** The few lines of TOML in which Codex and Vibe write a server. */
function fromToml(text: string): McpServer[] {
  const servers: Json = {};
  let now: Json | null = null;
  for (const line of text.replace(/\[\s*\n([^\]]*)\]/g, (whole) => whole.replaceAll("\n", " ")).split("\n")) {
    const head = /^\s*\[\[?\s*(.+?)\s*\]\]?\s*$/.exec(line);
    const pair = /^\s*"?([\w-]+)"?\s*=\s*(.+?)\s*$/.exec(line);
    if (head) {
      const [, name, inner] = /^mcp_servers(?:\."?([^".]+)"?)?(?:\.(\w+))?$/.exec(head[1]!) ?? [];
      if (!head[1]!.startsWith("mcp_servers")) { now = null; continue; }
      const one = (servers[name ?? `#${Object.keys(servers).length}`] ??= {});
      now = inner ? (one[inner === "http_headers" ? "headers" : inner] ??= {}) : one;
    } else if (pair && now) {
      const value = pair[2]!.replace(/,\s*\]$/, "]");
      try { now[pair[1]!] = JSON.parse(value.replace(/'([^']*)'/g, (_, inside) => JSON.stringify(inside))); } catch { /* Not a value that a server needs. */ }
    }
  }
  return fromJson({ mcpServers: Object.fromEntries(Object.entries(servers).map(([name, one]) => [one.name ?? name, one])) });
}
/** claude mcp add, codex mcp add, gemini mcp add and vibe mcp add. */
function fromAdd(line: string): McpServer[] {
  const words = split(line.replace(/\\\n/g, " ")).slice(3);
  const env: Record<string, string> = {};
  const rest: string[] = [];
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") { rest.push(...words.slice(i + 1)); break; }
    if (/^(-e|--env|-H|--header)$/.test(word)) {
      const [, key, value] = /^([^=:]+)[=:]\s*(.*)$/s.exec(words[++i] ?? "") ?? [];
      if (key) env[key] = value!;
    } else if (/^(-s|--scope|-t|--transport|--url)$/.test(word)) { if (word === "--url") rest.push(words[i + 1]!); i++; }
    // What comes after the name and the command belongs to the command.
    else if (word.startsWith("-") && rest.length < 2) continue;
    else rest.push(word);
  }
  const [name, ...run] = rest;
  return name && run.length ? [server(name, isAddress(run[0]!) ? run[0]! : join(run), env)] : [];
}

/** Reads one server from what somebody pasted: a snippet from the page of the server, a line that adds it, a command, or an address. */
export function read(text: string): McpServer {
  const words = text.trim().replace(/^```\w*\n|\n```$/g, "").trim();
  let found: McpServer[] = [];
  if (words.startsWith("{") || /^"[^"]+"\s*:\s*\{/.test(words)) {
    const whole = words.startsWith("{") ? words : `{${words.replace(/,\s*$/, "")}}`;
    try { found = fromJson(JSON.parse(whole.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"))); } catch { throw new BoardError("Something is missing in these settings: a bracket, a comma or a quote."); }
  } else if (/^\s*\[\[?mcp_servers/m.test(words)) found = fromToml(words);
  else if (/^(claude|codex|gemini|vibe) mcp add\b/.test(words)) found = fromAdd(words);
  else if (words && !words.includes("\n")) found = [server(nameOf(words.replace(/^\$ /, "")), words.replace(/^\$ /, ""))];
  if (!found.length) throw new BoardError("There is no MCP server in this. Paste the settings from its page, its command, or a link to it on GitHub.");
  return found[0]!;
}

export const repository = (text: string) => /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]\S*)?$/.exec(text.trim())?.slice(1, 3).join("/") ?? null;
type Get = (url: string) => Promise<string | null>;
const get: Get = async (url) => {
  const answer = await fetch(url, { headers: { "user-agent": "mcp-setup" }, signal: AbortSignal.timeout(15_000) });
  if (answer.status === 404) return null;
  if (!answer.ok) throw new BoardError(answer.status === 403 || answer.status === 429 ? "GitHub wants a pause. Try again in some minutes, or paste the settings from its page." : `GitHub answered ${answer.status}.`);
  return answer.text();
};
/** Reads what a repository says about itself: the plugin it has for other agents, or else the settings in its README, and its newest release. */
export async function fromRepository(repo: string, load: Get = get): Promise<McpServer> {
  const file = (path: string) => load(`https://raw.githubusercontent.com/${repo}/HEAD/${path.replace(/^(\.?\/)+/, "").replace(/\/{2,}/g, "/")}`);
  const json = async (path: string): Promise<Json | null> => { try { return JSON.parse(await file(path) ?? "null"); } catch { return null; } };
  const market = await json(".claude-plugin/marketplace.json") ?? await json(".agents/plugins/marketplace.json");
  const source = market?.plugins?.[0]?.source;
  const folder = typeof source === "string" ? source : typeof source?.path === "string" ? source.path : ".";
  let found: McpServer | undefined;
  for (const path of [".claude-plugin/plugin.json", "mcp.json", ".mcp.json", "server.json"]) {
    const plugin = await json(`${folder}/${path}`);
    const servers = typeof plugin?.mcpServers === "string" ? await json(`${folder}/${plugin.mcpServers}`) : plugin?.mcpServers ? plugin : null;
    if ((found = servers ? fromJson(servers)[0] : undefined)) break;
  }
  if (!found) for (const [, block] of (await file("README.md") ?? "").matchAll(/```(?:jsonc?|toml)?\s*\n([\s\S]*?)```/g)) {
    if (!/mcpServers|mcp_servers|"servers"/.test(block!)) continue;
    try { found = read(block!); break; } catch { /* The next one may be whole. */ }
  }
  if (!found) throw new BoardError(`${repo} does not say how to add it. Look on its page for the command or the settings, and paste those.`);
  if (/\$\{|\.\.\//.test(found.run)) throw new BoardError(`${repo} brings its own program along with its plugin. Look on its page for a command that starts it, and paste that.`);
  const skill = await file(`${folder}/skills/${found.name}/SKILL.md`);
  found.rule = /^description:\s*(?:[>|][+-]?\s*\n)?((?:.+\n)(?:[ \t]+.+\n)*)/m.exec(skill?.split(/^---\s*$/m)[1] ?? "")?.[1]?.replace(/\s+/g, " ").trim().replace(/^(["'])(.*)\1$/, "$2") ?? "";
  found.install = await release(repo, found.run, load);
  return found;
}
/** A program from the releases of a repository. The page shows its name, version and source, and the board does the installing. */
type Release = { program: string; version: string; repo: string; url: string; sum: string; /** Whether the leader wants it set up for Vibe. Yes, as long as nothing was said. */ vibe?: boolean };
async function release(repo: string, run: string, load: Get): Promise<string> {
  const program = split(run)[0]!;
  if (isAddress(run) || /[/\\]/.test(program) || /^(npx|uvx|bunx|pnpx|node|python3?|docker|deno|bun)$/.test(program)) return "";
  const newest = JSON.parse(await load(`https://api.github.com/repos/${repo}/releases/latest`) ?? "{}") as { tag_name?: string; assets?: { name: string; browser_download_url: string; digest?: string }[] };
  const [asset] = (newest.assets ?? []).filter(({ name }) => /linux/i.test(name) && /x86_64|amd64|x64/i.test(name) && /\.(tar\.gz|tgz|zip)$/.test(name)).sort((a, b) => Number(/musl/.test(a.name)) - Number(/musl/.test(b.name)));
  if (!asset) return "";
  const found: Release = { program, version: String(newest.tag_name ?? "").replace(/^v(?=\d)/, ""), repo, url: asset.browser_download_url, sum: /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "")?.[1] ?? "" };
  return JSON.stringify(found);
}
export type Update = { version: string; run: string; install: string };
const NPM = /^(?:npx|bunx|pnpx)\s.*?((?:@[\w.-]+\/)?[\w.-]+)@(\d[\w.-]*)(?=\s|$)/;
const above = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true }) > 0;
/** A newer version of a server, from the releases of its repository or from npm. One without a fixed version is always the newest already. */
export async function newer({ run, install }: { run: string; install: string }, load: Get = get): Promise<Update | null> {
  if (install) {
    const now = JSON.parse(install) as Release;
    const found = await release(now.repo, run, load);
    const next = { ...(found ? JSON.parse(found) as Release : { version: "" }), ...("vibe" in now ? { vibe: now.vibe } : {}) };
    return above(next.version, now.version) ? { version: next.version, run, install: JSON.stringify(next) } : null;
  }
  const [, name, now] = NPM.exec(run) ?? [];
  if (!name || !now) return null;
  const { version = "" } = JSON.parse(await load(`https://registry.npmjs.org/${name}/latest`) ?? "{}") as { version?: string };
  return /^\d[\w.-]*$/.test(version) && above(version, now) ? { version, run: run.replace(`${name}@${now}`, `${name}@${version}`), install } : null;
}
/** Looks for newer versions once a day, and when the leader asks. The leader decides when agents get one, because it can work differently. */
export class McpUpdates {
  private readonly found = new Map<string, Update & { from: string }>();
  private readonly servers: () => { id: string; run: string; install: string }[];
  private readonly look: typeof newer;
  constructor(servers: () => { id: string; run: string; install: string }[], look: typeof newer = newer) {
    this.servers = servers;
    this.look = look;
  }
  /** When it looked last, and for which servers that failed. */
  looked: { at: number; failed: { id: string; why: string }[] } | null = null;
  async check(): Promise<void> {
    const failed: { id: string; why: string }[] = [];
    for (const server of this.servers()) {
      // Without an answer from there, what was found before still counts.
      const update = await this.look(server).catch((error: Error) => void failed.push({ id: server.id, why: error.message }));
      if (update) this.found.set(server.id, { ...update, from: `${server.run}\n${server.install}` });
      else if (update === null) this.found.delete(server.id);
    }
    this.looked = { at: Date.now(), failed };
  }
  of(server: { id: string; run: string; install: string }): Update | null {
    const update = this.found.get(server.id);
    return update?.from === `${server.run}\n${server.install}` ? update : null;
  }
  start(): () => void {
    const timers = [setTimeout(() => void this.check(), 60_000), setInterval(() => void this.check(), 24 * 60 * 60_000)];
    return () => timers.forEach((timer) => clearTimeout(timer));
  }
}
/**
 * What a program still needs after installing it, for an agent on `agent`: freeCG writes how to call it into the instructions of Vibe,
 * which hardly uses it otherwise. The versions up to 3.0.2 cannot do that.
 */
export function setUpFor(install: string, agent: string): string {
  if (!install) return "";
  const { repo, version, vibe } = JSON.parse(install) as Release;
  return repo === "getfreecg/freeCG" && agent === "vibe" && vibe !== false && above(version, "3.0.2") ? "freecg setup vibe" : "";
}
/** How to install such a release. It comes back from the page, so every part of it is checked. */
export function commands(install: string): string {
  if (!install) return "";
  let wanted: Release;
  try { wanted = JSON.parse(install); } catch { throw new BoardError("The board does not know this program."); }
  const { program, repo, url, sum } = wanted;
  const plain = [program, repo, url, sum].every((part) => typeof part === "string");
  if (!plain || !/^[\w-][\w.-]*$/.test(program) || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{0,64}$/.test(sum) || !/^https:\/\/github\.com\/[\w.+%\/-]+\.(tar\.gz|tgz|zip)$/.test(url) || !url.startsWith(`https://github.com/${repo}/releases/download/`)) throw new BoardError("The board does not know this program.");
  const [file, home] = [`/tmp/${program}-download`, `/opt/${program}`];
  return [
    `curl -fsSL -o ${file} ${url}`,
    ...(sum ? [`echo "${sum}  ${file}" | sha256sum -c`] : []),
    `sudo rm -rf ${home}`, `sudo mkdir -p ${home}`,
    url.endsWith(".zip") ? `sudo unzip -q ${file} -d ${home}` : `sudo tar -xzf ${file} -C ${home}`,
    `sudo ln -sf "$(find ${home} -type f -name ${program} | head -n 1)" /usr/local/bin/${program}`, `rm ${file}`,
  ].join("\n");
}
