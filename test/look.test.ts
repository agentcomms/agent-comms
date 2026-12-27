import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { freshEyes, localFile, serve } from "../src/look.ts";

test("a file:// address is read from this machine, also for the 3D machine", () => {
  const path = join(tmpdir(), "my game", "index.html");
  assert.equal(localFile(`${pathToFileURL(path).href}?day=1#top`), path);
  assert.equal(localFile("http://localhost:8761/"), "http://localhost:8761/");
});
test("a page for the 3D machine comes with the files of its repository, and no others", async () => {
  const folder = mkdtempSync(join(tmpdir(), "look-test-"));
  try {
    mkdirSync(join(folder, "repo", ".git"), { recursive: true });
    mkdirSync(join(folder, "repo", "my game"));
    writeFileSync(join(folder, "secret.txt"), "no");
    writeFileSync(join(folder, "repo", "shared.js"), "1");
    writeFileSync(join(folder, "repo", "my game", "index.html"), "<p>hi");
    const site = await serve(join(folder, "repo", "my game", "index.html"));
    try {
      const page = await fetch(site.url);
      assert.equal(await page.text(), "<p>hi");
      assert.equal(page.headers.get("content-type"), "text/html");
      assert.equal((await fetch(new URL("../shared.js", site.url))).headers.get("content-type"), "text/javascript");
      assert.equal((await fetch(new URL("/..%2fsecret.txt", site.url))).status, 404);
    } finally { site.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("fresh eyes come from the program of the agent, and can only read", () => {
  const [vibe, claude] = [freshEyes(undefined, "/tmp/x", "-look"), freshEyes("claude", "/tmp/x", "-look")];
  assert.deepEqual([vibe[0], vibe[1].slice(-2)], ["vibe", ["-p", "-look"]]);
  assert.deepEqual([claude[0], claude[1].slice(-2)], ["claude", ["--", "-look"]]);
  assert.equal(claude[1][claude[1].indexOf("--tools") + 1], "Read");
  const codex = freshEyes("codex", "/tmp/x", "-look");
  assert.deepEqual([codex[0], codex[1].slice(-2)], ["codex", ["--", "-look"]]);
  assert.equal(codex[1][codex[1].indexOf("--sandbox") + 1], "read-only");
});
