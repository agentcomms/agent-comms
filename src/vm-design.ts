import { availableParallelism, freemem, totalmem } from "node:os";
import { BoardError } from "./error.ts";

/** What a VM is made of. With dynamic memory it takes what it needs, up to `memory`. Otherwise it always holds all of it. Memory and disk are in GB. Programs are packs from below, or packages of Ubuntu. */
export type Design = { processors: number; memory: number; dynamic: boolean; disk: number; programs: string[] };
export const STANDARD: Design = { processors: 4, memory: 6, dynamic: true, disk: 60, programs: [] };
/** What always stays free for the PC itself. vm/helper.ps1 enforces it. */
export const KEEP_FREE = 10;

const apt = (packages: string) => `sudo apt-get -qq update && sudo DEBIAN_FRONTEND=noninteractive apt-get -qq -y -o DPkg::Lock::Timeout=300 -o Dpkg::Use-Pty=0 install ${packages} >/dev/null`;
/** Programs that need more than one package, or that people know by another name. */
const PACKS: Record<string, { title: string; script: string }> = {
  docker: { title: "Docker", script: `${apt("docker.io docker-compose-v2")} && sudo usermod -aG docker "$USER"` },
  browser: { title: "Browser for testing web pages", script: "npx -y playwright install --with-deps chromium >/dev/null" },
  postgres: { title: "PostgreSQL", script: apt("postgresql") },
  dotnet: { title: ".NET 8", script: apt("dotnet-sdk-8.0") },
  go: { title: "Go", script: apt("golang-go") },
  java: { title: "Java", script: apt("default-jdk") },
  rust: { title: "Rust", script: `${apt("rustup")} && rustup default stable >/dev/null` },
};
export const packs = () => Object.entries(PACKS).map(([id, { title }]) => ({ id, title }));
/** What it is called, and the shell command that installs it. Only checked names come in here. */
export const program = (name: string) => (Object.hasOwn(PACKS, name) ? PACKS[name]! : { title: name, script: apt(name) });

const gigabytes = (bytes: number) => Math.floor(bytes / 2 ** 30);
/** How big one VM can be on this PC. */
export const limits = () => ({
  processors: availableParallelism(),
  memory: Math.max(2, Math.min(64, gigabytes(totalmem()) - KEEP_FREE)),
  disk: 500,
  free: gigabytes(freemem()),
  total: gigabytes(totalmem()),
});

/** Checks what was asked for. What is left out stays as in `now`. A disk only grows, or its files would be lost. */
export function design(input: { processors?: unknown; memory?: unknown; dynamic?: unknown; disk?: unknown; programs?: unknown }, now: Design, most = limits()): Design {
  const number = (key: "processors" | "memory" | "disk", words: string, low: number) => {
    const value = input[key] === undefined ? now[key] : Number(input[key]);
    if (value !== now[key] && (!Number.isInteger(value) || value < low || value > most[key])) throw new BoardError(`Give the VM ${low} to ${most[key]} ${words}.`);
    return value;
  };
  let { programs } = now;
  if (input.programs !== undefined) {
    if (!Array.isArray(input.programs) || input.programs.length > 40) throw new BoardError("Give a list of at most 40 programs.");
    programs = [...new Set(input.programs.map(String))];
    const wrong = programs.find((name) => !/^[a-z0-9][a-z0-9+.-]{1,60}$/.test(name));
    if (wrong !== undefined) throw new BoardError(`"${wrong}" is not the name of an Ubuntu package. Such a name has small letters, digits and hyphens.`);
  }
  return { processors: number("processors", "processors", 1), memory: number("memory", "GB of memory", 2), dynamic: input.dynamic === undefined ? now.dynamic : input.dynamic === true, disk: number("disk", "GB of disk space", now.disk), programs };
}
