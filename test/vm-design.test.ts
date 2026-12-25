import assert from "node:assert/strict";
import { test } from "node:test";
import { design, missing, program, STANDARD } from "../src/vm-design.ts";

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
test("packages of Python and npm are checked, and installed after Python itself", () => {
  const good = ["pip:numpy", "pip:uvicorn[standard,x]==0.30.*", "pip:Django>=5", "npm:@angular/cli@18", "npm:typescript", "python:3.13"];
  assert.deepEqual(design({ programs: good }, STANDARD, most).programs, good);
  for (const bad of ["pip:a'b", "pip:-r", "pip:x;y", "pip:git+https://x", "pip:", "npm:../x", "npm:a b", "npm:$(x)", "python:2.7", "python:3x13", "evil:x"]) assert.throws(() => design({ programs: [bad] }, STANDARD, most), /not the name/, bad);
  assert.throws(() => design({ programs: ["python:3.13", "python:3.11"] }, STANDARD, most), /one version/);
  assert.match(program("pip:numpy==2").script, /pip install .*'numpy==2'$/);
  assert.deepEqual(missing(["ffmpeg", "pip:numpy", "python:3.13"], { "ffmpeg": 1, "pip:numpy": 1 }), ["python:3.13", "pip:numpy"]);
  assert.deepEqual(missing(["pip:numpy", "pip:scipy"], { "pip:numpy": 1 }), ["pip:scipy"]);
});
