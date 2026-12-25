import { BoardError } from "./error.ts";

/** Everyone gets this folder. Only the leader and the coordinator write in it. */
export const EVERYONE = "everyone";
export const RULES_FILE = `${EVERYONE}/AGENTS.md`;
export const PACKAGES_FILE = `${EVERYONE}/packages.md`;
export const MAX_FILE = 5_000_000;

/** A path inside the board's shared files. It must be safe to write on Windows and Linux. */
export function cleanPath(value: unknown): string {
  const path = String(value ?? "").trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const parts = path.split("/");
  const bad = (part: string) =>
    part === "" ||
    part.length > 100 ||
    /[\u0000-\u001f<>:"|?*]/.test(part) ||
    /^[ ]|[ .]$/.test(part) ||
    /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);
  if (path.length > 240 || parts.length > 10 || parts.some(bad)) {
    throw new BoardError("Use a path such as design/colours.md, without \"..\" or special characters.");
  }
  return path;
}

/** Whether a file is this path, or lies in this folder. */
export function within(file: string, path: string): boolean {
  const [a, b] = [file.toLowerCase(), path.toLowerCase()];
  return a === b || a.startsWith(`${b}/`);
}
