import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { viewer } from "../src/viewer.ts";

test("the 3D machine shows what its file says, and nothing without a file", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "viewer-")), "viewer.json");
  assert.equal(viewer(file).state(), null);
  assert.equal(await viewer(file).start(), null);
  writeFileSync(file, JSON.stringify({ address: "10.87.0.90", command: "secret-command" }));
  assert.deepEqual(viewer(file).state(), { name: "3D machine", about: "", address: "10.87.0.90", ready: false });
});
