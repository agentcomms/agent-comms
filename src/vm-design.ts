import { availableParallelism, freemem, totalmem } from "node:os";
import { BoardError } from "./error.ts";

/** What a VM is made of. With dynamic memory it takes what it needs, up to `memory`. Otherwise it always holds all of it. Memory and disk are in GB. Programs are packs from below, packages of Ubuntu, or pip:NAME, npm:NAME and python:VERSION. */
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
/** The versions of Python to choose from. vm/setup.sh makes ~/.python with the first one, so pip works in every VM. */
export const PYTHONS = ["3.12", "3.10", "3.11", "3.13", "3.14"];
const UV = "~/.local/bin/uv";
/** Packages from elsewhere: how such a name looks, and how one is installed. */
const STORES: Record<string, { what: string; name: RegExp; title(name: string): string; script(name: string): string }> = {
  pip: {
    what: "a Python package, such as numpy or numpy==2.1.0",
    name: /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}(\[[A-Za-z0-9,._-]{1,60}\])?((==|>=|<=|~=)[A-Za-z0-9.*+!_-]{1,30})?$/,
    title: (name) => `${name} for Python`, script: (name) => `${UV} pip install --quiet --python ~/.python '${name}'`,
  },
  npm: {
    what: "an npm package, such as typescript or typescript@5",
    name: /^(@[a-z0-9][a-z0-9._-]{0,60}\/)?[a-z0-9][a-z0-9._-]{0,60}(@[a-z0-9][a-z0-9.-]{0,30})?$/,
    title: (name) => `${name} from npm`, script: (name) => `sudo npm install --global --loglevel=error --logs-max=0 '${name}' >/dev/null`,
  },
  python: {
    what: `a version of Python here. There is ${PYTHONS.join(", ")}`,
    name: new RegExp(`^(${PYTHONS.map((v) => v.replace(".", "\\.")).join("|")})$`),
    // The old one goes only when the new one is there.
    title: (name) => `Python ${name}`, script: (name) => `${UV} python install --quiet ${name} && rm -rf ~/.python && ${UV} venv --quiet --seed --python ${name} ~/.python`,
  },
};
const inStore = (name: string) => {
  const at = name.indexOf(":");
  return at > 0 && Object.hasOwn(STORES, name.slice(0, at)) ? { store: STORES[name.slice(0, at)]!, name: name.slice(at + 1) } : null;
};
/** What it is called, and the shell command that installs it. Only checked names come in here. */
export function program(id: string): { title: string; script: string } {
  const from = inStore(id);
  if (from) return { title: from.store.title(from.name), script: from.store.script(from.name) };
  return Object.hasOwn(PACKS, id) ? PACKS[id]! : { title: id, script: apt(id) };
}
/** What still has to be installed, Python itself first. Another Python has none of the packages of the old one. */
export function missing(programs: string[], done: Record<string, 1>): string[] {
  const python = programs.filter((id) => id.startsWith("python:") && !done[id]);
  return [...python, ...programs.filter((id) => !id.startsWith("python:") && (!done[id] || (python.length > 0 && id.startsWith("pip:"))))];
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
    if (!Array.isArray(input.programs) || input.programs.length > 80) throw new BoardError("Give a list of at most 80 programs.");
    programs = [...new Set(input.programs.map(String))];
    for (const from of programs.map(inStore)) if (from && !from.store.name.test(from.name)) throw new BoardError(`"${from.name}" is not the name of ${from.store.what}.`);
    if (programs.filter((id) => id.startsWith("python:")).length > 1) throw new BoardError("Choose one version of Python.");
    const wrong = programs.find((name) => !inStore(name) && !/^[a-z0-9][a-z0-9+.-]{1,60}$/.test(name));
    if (wrong !== undefined) throw new BoardError(`"${wrong}" is not the name of an Ubuntu package. Such a name has small letters, digits and hyphens.`);
  }
  return { processors: number("processors", "processors", 1), memory: number("memory", "GB of memory", 2), dynamic: input.dynamic === undefined ? now.dynamic : input.dynamic === true, disk: number("disk", "GB of disk space", now.disk), programs };
}
