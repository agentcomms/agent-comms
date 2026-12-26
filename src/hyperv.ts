/** Makes the VMs with Hyper-V on this PC, through the helper that vm/install-helper.ps1 installs. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { BoardError } from "./error.ts";
import type { VmHost } from "./machines.ts";

const EXCHANGE = join(process.env.ProgramData ?? "C:\\ProgramData", "agent-comms");
const HELPER = join(process.env.ProgramFiles ?? "C:\\Program Files", "agent-comms", "helper.ps1");
const VM_FOLDER = join(import.meta.dirname, "..", "vm");
const run = promisify(execFile);
/** vm/helper.ps1 enforces it, over all boards on this PC. */
const MOST = 10;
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
async function ask(request: object): Promise<Record<string, string>> {
  const id = randomUUID();
  const file = join(EXCHANGE, "requests", id);
  writeFileSync(`${file}.new`, JSON.stringify(request));
  renameSync(`${file}.new`, `${file}.json`);
  await run("schtasks", ["/run", "/tn", "agent-comms VMs"], { windowsHide: true });
  const answer = join(EXCHANGE, "results", `${id}.json`);
  for (let i = 0; i < 360; i++) {
    if (existsSync(answer)) {
      const { ok, result, error } = JSON.parse(readFileSync(answer, "utf8"));
      if (!ok) throw new BoardError(error);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new BoardError("Windows did not finish this in three minutes. Look in Hyper-V Manager.");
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
};
