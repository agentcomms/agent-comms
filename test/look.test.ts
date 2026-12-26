import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../src/look.ts";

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
