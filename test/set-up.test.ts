import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "..", "vm", "set-up.ps1");
/** Runs only what changes nothing: `-Check`, or a folder that is refused before the first step. */
function setUp(...args: string[]) {
  const { status, stdout } = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
    { encoding: "utf8", input: "", windowsHide: true });
  return { status, stdout };
}

test("the setup checks a folder for the VMs, and changes nothing", { skip: process.platform !== "win32" }, () => {
  const folder = mkdtempSync(join(tmpdir(), "setup-"));
  const config = join(folder, "config.json");
  try {
    for (const wrong of ["D:\\", "D:\\Agent VMs", "\\\\server\\share", ""]) {
      const { status, stdout } = setUp("-Root", wrong);
      assert.equal(status, 1, wrong);
      assert.match(stdout, /Give a folder of its own/, wrong);
    }
    const used = join(folder, "used");
    mkdirSync(used);
    writeFileSync(join(used, "a.txt"), "");
    const other = setUp("-Check", "-Config", config, "-Root", used);
    // The path of a temporary folder can hold what is refused earlier, such as RUNNER~1.
    assert.match(other.stdout, /MISSING {2}Folder for the VMs: .*(holds other files|Give a folder of its own)/);
    assert.equal(other.status, 1);
    assert.match(setUp("-Check", "-Config", config).stdout, /to do {4}The VM helper is not installed\.[^]*Nothing was changed\./);
    writeFileSync(config, JSON.stringify({ root: "D:\\Mine" }));
    assert.match(setUp("-Check", "-Config", config).stdout, /ok {7}The VM helper is installed\. The VMs are in D:\\Mine\./);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the instructions for agents stay a plain file that the website copies as it is", () => {
  const text = readFileSync(join(import.meta.dirname, "..", "docs", "llms.txt"), "utf8");
  // With front matter, Jekyll would work on it.
  assert.ok(text.startsWith("# agent-comms"));
  assert.match(text, /^[\x20-\x7e\r\n]*$/);
});
