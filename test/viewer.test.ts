import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { viewer } from "../src/viewer.ts";

test("the 3D machine shows what its file says, and nothing without a file", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "viewer-")), "viewer.json");
  const none = viewer(null, file);
  assert.equal(none.state(), null);
  // The port is there from the start, so a machine can come later.
  assert.ok(await none.start() > 0);
  none.stop();
  writeFileSync(file, JSON.stringify({ address: "10.87.0.90", command: "secret-command" }));
  assert.deepEqual(viewer(null, file).state(), { name: "3D machine", about: "", address: "10.87.0.90", ready: false, note: "", made: false, off: false });
});
