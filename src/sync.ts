import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { cleanPath, EVERYONE } from "./files.ts";

type Known = Record<string, { version: number; hash: string }>;
export type Pulled = { path: string; version: number; base64: string };

const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
/** Shared files live here: in ~/src for an agent that works anywhere in it, so that every project uses the same copy, and otherwise in the folder the agent works in. Git ignores it. */
const root = () => {
  const [here, src] = [process.cwd(), join(homedir(), "src")];
  return join(relative(src, here).startsWith("..") || /^[a-z]:/i.test(relative(src, here)) ? here : src, ".board");
};
const listFile = () => join(root(), ".versions.json");
function known(): Known {
  return existsSync(listFile()) ? JSON.parse(readFileSync(listFile(), "utf8")) : {};
}
function remember(list: Known): void {
  mkdirSync(root(), { recursive: true });
  writeFileSync(join(root(), ".gitignore"), "*\n");
  writeFileSync(listFile(), JSON.stringify(list, null, 1));
}

/** The board files that are here, with their versions, so that the board can send the newer ones. */
export function holding(): Record<string, number> {
  return Object.fromEntries(Object.entries(known()).filter(([path]) => existsSync(join(root(), path))).map(([path, { version }]) => [path, version]));
}

/** Writes the pulled files, but never over a local change that was not put on the board. */
export function store(files: Pulled[]) {
  const list = known();
  const kept: string[] = [];
  for (const file of files) {
    const path = cleanPath(file.path);
    const target = join(root(), path);
    const data = Buffer.from(file.base64, "base64");
    const now = existsSync(target) ? hash(readFileSync(target)) : null;
    if (now && now !== hash(data) && now !== list[path]?.hash) {
      kept.push(path);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data, { mode: path.includes("/bin/") ? 0o755 : 0o644 });
    list[path] = { version: file.version, hash: hash(data) };
  }
  remember(list);
  const bin = files.some((f) => f.path.startsWith(`${EVERYONE}/bin/`));
  return {
    folder: root(),
    files: files.map((f) => f.path),
    ...(kept.length ? { not_replaced: kept, why: "You changed these here. Put them on the board, or delete your copy and pull again." } : {}),
    ...(bin ? { tools: `Add ${join(root(), EVERYONE, "bin")} to PATH.` } : {}),
  };
}

/** What to send for a local file: its board path, its bytes and the version it was made from. */
export function prepare(file: string, to?: string) {
  const inside = relative(root(), resolve(file)).replaceAll("\\", "/");
  const path = to ?? (inside.startsWith("..") || /^[a-z]:/i.test(inside) ? `~/${resolve(file).replaceAll("\\", "/").split("/").at(-1)}` : inside);
  const base = (own: string) => known()[path.replace(/^~\//, `agents/${own}/`)]?.version;
  return { path, base, base64: readFileSync(file).toString("base64") };
}
export function noteSaved(path: string, version: number, file: string): void {
  remember({ ...known(), [path]: { version, hash: hash(readFileSync(file)) } });
}
