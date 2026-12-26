import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./home.ts";

/**
 * Keys are encrypted with the Windows account of whoever runs the board. The database alone, or a copy of
 * it on another PC, does not give them away. Programs under the same Windows account can still read them.
 * On other systems a file beside the database takes the place of the account. Only its owner may read it.
 */
function dpapi(action: "Protect" | "Unprotect", input: string): Promise<string> {
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security
$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${action}($data, $null, 'CurrentUser'))`;
  return new Promise((resolve, reject) => {
    // The key goes through stdin: a command line can be read by other programs.
    const child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20_000 }, (error, out) =>
      error ? reject(new Error(`Windows could not ${action === "Protect" ? "encrypt" : "decrypt"} a key.`)) : resolve(out.trim()));
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

function fileKey(): Buffer {
  const file = join(HOME, "secret.key");
  if (!existsSync(file)) {
    mkdirSync(HOME, { recursive: true });
    writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  }
  return readFileSync(file);
}
/** Twelve bytes that are never used twice, sixteen that show whether it was changed, and the secret. */
export function lock(value: string): string {
  const once = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", fileKey(), once);
  const hidden = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([once, cipher.getAuthTag(), hidden]).toString("base64");
}
export function unlock(sealed: string): string {
  const all = Buffer.from(sealed, "base64");
  const cipher = createDecipheriv("aes-256-gcm", fileKey(), all.subarray(0, 12), { authTagLength: 16 }).setAuthTag(all.subarray(12, 28));
  return Buffer.concat([cipher.update(all.subarray(28)), cipher.final()]).toString("utf8");
}

const windows = process.platform === "win32";
export const seal = async (value: string) => (windows ? dpapi("Protect", Buffer.from(value).toString("base64")) : lock(value));
export const unseal = async (sealed: string) => (windows ? Buffer.from(await dpapi("Unprotect", sealed), "base64").toString() : unlock(sealed));
