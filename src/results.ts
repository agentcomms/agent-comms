import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BoardError } from "./board.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".mp4": "video/mp4", ".wasm": "application/wasm", ".glb": "model/gltf-binary", ".woff2": "font/woff2", ".txt": "text/plain", ".md": "text/plain",
};
/** Where a finished page stands in a repository, the likeliest place first. */
const PLACES = ["", "dist", "build", "public", "docs"];
const TAR = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/** The page that opens, as a path in the folder. A repository that holds several things has a folder for each, so `product` is looked at first, and without a page at the top the only one in a folder. A page that must be built first would stay empty, so that is said. */
export function startPage(folder: string, product = ""): string {
  const pages = (base: string) => PLACES.map((place) => [base, place, "index.html"].filter(Boolean).join("/")).filter((path) => existsSync(join(folder, path)));
  const at = [...(product ? pages(product) : []), ...pages("")];
  if (!at.length) {
    const each = readdirSync(folder, { withFileTypes: true }).filter((one) => one.isDirectory() && !one.name.startsWith(".")).map((one) => pages(one.name)).filter((found) => found.length);
    if (each.length === 1) at.push(...each[0]!);
  }
  const found = at.find((path) => !/<script[^>]+src=["'][^"']+\.(?:tsx?|jsx)["']/i.test(readFileSync(join(folder, path), "utf8")));
  if (found) return found;
  if (at.length) throw new BoardError("This page must be built before it opens, so the board cannot show it. How to open it stands in its report.");
  throw new BoardError("There is no index.html, so this is nothing that opens in a browser by itself. How to open it stands in its report.");
}

/** Gets what the agents built from GitHub and shows it, so that it can be tried without publishing it or knowing Git. */
export class Results {
  private readonly shown = new Map<string, string>();
  private server: http.Server | null = null;
  private readonly home: string;
  private readonly load: typeof fetch;
  constructor(home: string, load: typeof fetch = fetch) {
    this.home = home;
    this.load = load;
    // They are only copies, and nobody looks at the ones from before.
    rmSync(home, { recursive: true, force: true });
  }

  /** Gives the address of the page. `keys` are tried one after another, because each may see other repositories. */
  async open(id: string, repo: string, branch: string | null, keys: () => Promise<string[]>, product = ""): Promise<string> {
    const name = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo)?.[1];
    if (!name) throw new BoardError("The board can only open what is on GitHub.");
    const host = id.toLowerCase();
    if (!/^t-\d+$/.test(host)) throw new BoardError("There is no such task.");
    const folder = join(this.home, `${host}-${Date.now()}`);
    mkdirSync(folder, { recursive: true });
    try {
      await this.fetch(`https://api.github.com/repos/${name}/tarball${branch ? `/${branch.split("/").map(encodeURIComponent).join("/")}` : ""}`, keys, folder);
      const page = startPage(folder, product);
      const old = this.shown.get(host);
      this.shown.set(host, folder);
      if (old) rmSync(old, { recursive: true, force: true });
      // Each has an address of its own, away from the board: the page is no part of it, and cannot act for the leader.
      return `http://${host}.localhost:${await this.port()}/${page}`;
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }
  private async fetch(address: string, keys: () => Promise<string[]>, folder: string): Promise<void> {
    const ask = (key: string | null) => this.load(address, { headers: { accept: "application/vnd.github+json", "user-agent": "agent-comms", ...(key ? { authorization: `Bearer ${key}` } : {}) }, signal: AbortSignal.timeout(120_000) });
    let answer = await ask(null);
    if (!answer.ok) for (const key of await keys()) if ((answer = await ask(key)).ok) break;
    if (!answer.ok || !answer.body) throw new BoardError([401, 403, 404].includes(answer.status) ? "GitHub does not show this branch. Is there a GitHub key that may read the repository?" : `GitHub answered ${answer.status}. Try again in a moment.`);
    const tar = spawn(TAR, ["-xzf", "-", "-C", folder, "--strip-components=1"], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let words = "";
    tar.stderr.on("data", (part) => { words += part; });
    const ended = new Promise<number | null>((resolve, reject) => { tar.once("error", reject); tar.once("close", resolve); });
    const [sent, code] = await Promise.allSettled([pipeline(Readable.fromWeb(answer.body as import("node:stream/web").ReadableStream), tar.stdin), ended]);
    // A link that Windows cannot make is no reason to show nothing.
    if (sent.status === "rejected" || code.status === "rejected" || !readdirSync(folder).length) throw new BoardError(`What GitHub sent could not be unpacked. ${words.trim().slice(0, 200)}`);
  }
  private async port(): Promise<number> {
    if (!this.server) {
      const server = http.createServer((req, res) => this.answer(req, res));
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      this.server = server;
    }
    return (this.server.address() as AddressInfo).port;
  }
  private answer(req: http.IncomingMessage, res: http.ServerResponse): void {
    const end = (status: number, body: string | Buffer, type = "text/plain") => {
      res.writeHead(status, { "content-type": `${type}${type.startsWith("text/") ? "; charset=utf-8" : ""}`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const folder = this.shown.get(/^(t-\d+)\.localhost:\d+$/.exec(req.headers.host ?? "")?.[1] ?? "");
    if (!folder) return end(404, "This is not open any more. Press \"Playtest it\" on the board again.");
    if (req.method !== "GET" && req.method !== "HEAD") return end(405, "This only shows files.");
    try {
      const root = realpathSync(folder);
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
      // A link in the repository may point at any file of this PC.
      const file = realpathSync(join(root, path.endsWith("/") ? `${path}index.html` : path));
      if (!file.startsWith(root + sep)) return end(404, "Not found.");
      end(200, readFileSync(file), TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
    } catch {
      end(404, "Not found.");
    }
  }
  close(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    rmSync(this.home, { recursive: true, force: true });
  }
}
