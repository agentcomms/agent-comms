import assert from "node:assert/strict";
import { test } from "node:test";
import { design, STANDARD } from "../src/vm-design.ts";

const most = { processors: 8, memory: 32, disk: 500, free: 20, total: 64 };
test("a design stays within what the PC has", () => {
  assert.deepEqual(design({}, STANDARD, most), STANDARD);
  assert.equal(design({ processors: 8, memory: 32 }, STANDARD, most).memory, 32);
  for (const bad of [{ processors: 9 }, { processors: 0 }, { memory: 1.5 }, { memory: 64 }, { disk: 40 }, { disk: "x" }]) assert.throws(() => design(bad, STANDARD, most), /Give the VM/);
  assert.throws(() => design({ disk: 60 }, { ...STANDARD, disk: 100 }, most), /100 to 500/);
});
test("a program is only ever the name of a package", () => {
  assert.deepEqual(design({ programs: ["docker", "ffmpeg", "docker"] }, STANDARD, most).programs, ["docker", "ffmpeg"]);
  for (const bad of ["a; rm -rf /", "$(id)", "-y", "../x", "A b"]) assert.throws(() => design({ programs: [bad] }, STANDARD, most), /not the name/);
});
