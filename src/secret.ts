import { execFile } from "node:child_process";
import { BoardError } from "./error.ts";

/**
 * Keys are encrypted with the Windows account of whoever runs the board. The database alone, or a copy of
 * it on another PC, does not give them away. Programs under the same Windows account can still read them.
 */
function dpapi(action: "Protect" | "Unprotect", input: string): Promise<string> {
  if (process.platform !== "win32") return Promise.reject(new BoardError("The board can keep keys only when it runs on Windows."));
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
export const seal = (value: string) => dpapi("Protect", Buffer.from(value).toString("base64"));
export const unseal = async (sealed: string) => Buffer.from(await dpapi("Unprotect", sealed), "base64").toString();
