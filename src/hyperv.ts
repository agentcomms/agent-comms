/** Makes the VMs with Hyper-V on this PC, through the helper that vm/install-helper.ps1 installs. */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { BoardError } from "./error.ts";
import type { Card, VmHost } from "./machines.ts";

const EXCHANGE = join(process.env.ProgramData ?? "C:\\ProgramData", "agent-comms");
const HELPER = join(process.env.ProgramFiles ?? "C:\\Program Files", "agent-comms", "helper.ps1");
const VM_FOLDER = join(import.meta.dirname, "..", "vm");
const run = promisify(execFile);
/** vm/helper.ps1 enforces it, over all boards on this PC. */
const MOST = 50;
/** How many more VMs fit on this PC. Every VM has a folder, also those of other boards. */
function room(): number {
  try {
    const { root } = JSON.parse(readFileSync(join(HELPER, "..", "config.json"), "utf8").replace(/^\uFEFF/, "")) as { root: string };
    return MOST - readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "images").length;
  } catch {
    return MOST; // The helper says it when there is none.
  }
}

/** Whether the installed helper is older than the one that came with this board. */
function outdated(): boolean {
  const plain = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  return plain(HELPER) !== plain(join(VM_FOLDER, "helper.ps1"));
}
/** Replaces the installed helper. Windows asks the leader, because only an administrator may do that. */
async function updateHelper(): Promise<void> {
  const file = join(VM_FOLDER, "install-helper.ps1").replaceAll("'", "''");
  const start = `$ErrorActionPreference = 'Stop'; Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File "${file}" -HelperOnly'`;
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", start], { windowsHide: true }).catch(() => {
    throw new BoardError("Windows did not get your approval, so the helper stays as it was.");
  });
  if (outdated()) throw new BoardError(`The helper was not updated. ${readFileSync(join(EXCHANGE, "results", "install.txt"), "utf8").trim()}`);
}

/** Leaves a request for the helper, starts it, and waits for its answer. */
async function ask(request: object, minutes = 3): Promise<Record<string, string>> {
  const id = randomUUID();
  const file = join(EXCHANGE, "requests", id);
  writeFileSync(`${file}.new`, JSON.stringify(request));
  renameSync(`${file}.new`, `${file}.json`);
  await run("schtasks", ["/run", "/tn", "agent-comms VMs"], { windowsHide: true });
  const answer = join(EXCHANGE, "results", `${id}.json`);
  for (let i = 0; i < minutes * 120; i++) {
    if (existsSync(answer)) {
      const { ok, result, error } = JSON.parse(readFileSync(answer, "utf8"));
      if (!ok) throw new BoardError(error);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new BoardError(`Windows did not finish this in ${minutes} minutes. Look in Hyper-V Manager.`);
}

/** Asks Windows something that needs no rights. Its answer comes as JSON. */
async function windows<T extends unknown[]>(script: string): Promise<T> {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(${script})`], { windowsHide: true, maxBuffer: 2 ** 24 });
  return JSON.parse(stdout) as T;
}
/** Only a card in a slot can be shared, not one that a program made up. Windows writes the size of its memory only here. */
const CARDS = `$sizes = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue
Get-CimInstance Win32_VideoController | Where-Object PNPDeviceID -like 'PCI\\*' | ForEach-Object { $one = $_; [pscustomobject]@{ id = $one.PNPDeviceID; name = $one.Name; version = $one.DriverVersion; bytes = ($sizes | Where-Object { $_.DriverDesc -eq $one.Name } | Select-Object -First 1).'HardwareInformation.qwMemorySize' } }`;
const cards = () => windows<(Card & { version: string; bytes: number | null })[]>(`& { ${CARDS} }`);
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
/** The driver of a card, as the VM needs it: its folders in the store of Windows, and the libraries that programs look for by name. */
async function packDriver(card: string): Promise<NodeJS.ReadableStream> {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const found = await windows<string[]>(`Get-CimInstance Win32_VideoController | Where-Object PNPDeviceID -eq ${quoted(card)} | ForEach-Object { $_.InstalledDisplayDrivers -split ',' }`);
  const folders = new Set(found.map((file) => /\\FileRepository\\([^\\]+)\\/i.exec(file)?.[1]).filter((name) => name !== undefined));
  const parts = [...folders].map((name) => `System32/DriverStore/FileRepository/${name}`);
  const size = (file: string) => statSync(file, { throwIfNoEntry: false })?.size;
  // Windows put a copy of these where every program finds them.
  const libraries = new Set(parts.flatMap((part) => readdirSync(join(root, part)).filter((name) => /\.dll$/i.test(name)).flatMap((name) =>
    ["System32", "SysWOW64"].filter((place) => size(join(root, place, name)) === size(join(root, part, name))).map((place) => `${place}/${name}`))));
  if (!parts.length) throw new BoardError("The driver of the graphics card was not found on this PC.");
  const tar = spawn(join(root, "System32", "tar.exe"), ["-cf", "-", "-C", root, ...parts, ...libraries], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let wrong = "";
  tar.stderr.on("data", (data) => (wrong = `${wrong}${data}`.slice(-300)));
  tar.on("error", (error) => tar.stdout.destroy(error));
  tar.on("exit", (code) => { if (code) tar.stdout.destroy(new Error(`The driver could not be packed. ${wrong.trim()}`)); });
  return tar.stdout;
}

export const hyperV: VmHost = {
  installed: () => process.platform === "win32" && existsSync(HELPER),
  outdated,
  update: updateHelper,
  room,
  add: async (vm) => (await ask({ action: "add", ...vm })) as { address: string; hostKey: string },
  change: (name, sizes) => ask({ action: "change", name, ...sizes }),
  start: (name) => ask({ action: "start", name }),
  stop: (name) => ask({ action: "stop", name }),
  delete: (name) => ask({ action: "delete", name }),
  viewer: {
    system: "windows",
    cards: async () => (await cards()).map(({ id, name, bytes }) => ({ id, name, memory: bytes ? Math.round(bytes / 2 ** 30) : null })),
    // Writing Windows to a slow disk takes long.
    add: async (order) => (await ask({ action: "add-3d", ...order }, 45)) as { address: string; hostKey: string },
    driver: {
      async version(card) {
        const found = (await cards()).find((one) => one.id === card);
        if (!found) throw new BoardError("The graphics card that the 3D machine shares is not in this PC any more.");
        return found.version;
      },
      pack: packDriver,
    },
  },
};
