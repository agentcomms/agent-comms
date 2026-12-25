import { availableParallelism, freemem, totalmem } from "node:os";
import { BoardError } from "./error.ts";

/** What a VM is made of. With dynamic memory it takes what it needs, up to `memory`. Otherwise it always holds all of it. Memory and disk are in GB. Programs are packs from below, packages of Ubuntu, or python:VERSION. */
export type Design = { processors: number; memory: number; dynamic: boolean; disk: number; programs: string[] };
export const STANDARD: Design = { processors: 4, memory: 6, dynamic: true, disk: 60, programs: [] };
/** What always stays free for the PC itself. vm/helper.ps1 enforces it. */
export const KEEP_FREE = 10;

const apt = (packages: string) => `sudo apt-get -qq update && sudo DEBIAN_FRONTEND=noninteractive apt-get -qq -y -o DPkg::Lock::Timeout=300 -o Dpkg::Use-Pty=0 install ${packages} >/dev/null`;
/** Programs that need more than one package, or that people know by another name. */
const PACKS: Record<string, { title: string; script: string }> = {
  docker: { title: "Docker", script: `${apt("docker.io docker-compose-v2")} && sudo usermod -aG docker "$USER"` },
  browser: { title: "Browser for testing web pages", script: "sudo npm install -g playwright >/dev/null && playwright install --with-deps chromium >/dev/null" },
  postgres: { title: "PostgreSQL", script: apt("postgresql") },
  dotnet: { title: ".NET 8", script: apt("dotnet-sdk-8.0") },
  go: { title: "Go", script: apt("golang-go") },
  java: { title: "Java", script: apt("default-jdk") },
  rust: { title: "Rust", script: `${apt("rustup")} && rustup default stable >/dev/null` },
};
export const packs = () => Object.entries(PACKS).map(([id, { title }]) => ({ id, title }));
/** The versions of Python to choose from. vm/setup.sh makes ~/.python with the first one, so pip works in every VM. */
export const PYTHONS = ["3.12", "3.10", "3.11", "3.13", "3.14"];
const PYTHON = /^python:(.+)$/;
/** What it is called, and the shell command that installs it. Only checked names come in here. */
export function program(id: string): { title: string; script: string } {
  const version = PYTHON.exec(id)?.[1];
  // The old one goes only when the new one is there.
  if (version) return { title: `Python ${version}`, script: `~/.local/bin/uv python install --quiet ${version} && rm -rf ~/.python && ~/.local/bin/uv venv --quiet --seed --python ${version} ~/.python` };
  return Object.hasOwn(PACKS, id) ? PACKS[id]! : { title: id, script: apt(id) };
}

/** The number of a new VM. Its address and network cards follow from it, so two boards on one PC must start at different ones. */
export function freeNumber(addresses: string[], first = Number(process.env.AGENT_COMMS_FIRST_VM ?? 11)): number {
  if (!Number.isInteger(first) || first < 11 || first > 250) throw new BoardError("AGENT_COMMS_FIRST_VM must be a number from 11 to 250.");
  const used = new Set(addresses.map((address) => Number(address.split(".")[3])));
  let number = first;
  while (used.has(number)) number++;
  return number;
}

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
    const python = programs.filter((id) => PYTHON.test(id));
    if (python.some((id) => !PYTHONS.includes(PYTHON.exec(id)![1]!))) throw new BoardError(`Choose one of these versions of Python: ${PYTHONS.join(", ")}.`);
    if (python.length > 1) throw new BoardError("Choose one version of Python.");
    const wrong = programs.find((name) => !PYTHON.test(name) && !/^[a-z0-9][a-z0-9+.-]{1,60}$/.test(name));
    if (wrong !== undefined) throw new BoardError(`"${wrong}" is not the name of an Ubuntu package. Such a name has small letters, digits and hyphens.`);
  }
  return { processors: number("processors", "processors", 1), memory: number("memory", "GB of memory", 2), dynamic: input.dynamic === undefined ? now.dynamic : input.dynamic === true, disk: number("disk", "GB of disk space", now.disk), programs };
}
