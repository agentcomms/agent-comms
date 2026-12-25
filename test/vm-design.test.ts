import assert from "node:assert/strict";
import { test } from "node:test";
import { steps } from "../src/look.ts";
import { design, freeNumber, STANDARD } from "../src/vm-design.ts";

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
test("a VM has one version of Python, from the list", () => {
  assert.deepEqual(design({ programs: ["docker", "python:3.13"] }, STANDARD, most).programs, ["docker", "python:3.13"]);
  for (const bad of ["python:2.7", "python:3x13", "python:3.13; ls"]) assert.throws(() => design({ programs: [bad] }, STANDARD, most), /versions of Python/);
  assert.throws(() => design({ programs: ["python:3.13", "python:3.11"] }, STANDARD, most), /one version/);
  assert.throws(() => design({ programs: ["pip:numpy"] }, STANDARD, most), /not the name/);
});

test("a new VM gets the first free number, from where this board starts", () => {
  assert.equal(freeNumber([], 11), 11);
  assert.equal(freeNumber(["10.87.0.11", "10.87.0.13"], 11), 12);
  assert.equal(freeNumber(["10.87.0.101"], 101), 102);
  assert.throws(() => freeNumber([], 5), /11 to 250/);
});

test("look reads what a person does on a page", () => {
  assert.deepEqual(steps("click #start; hold ArrowUp+ArrowLeft 800; type #name Ann B; "), [
    { act: "click", what: "#start", more: "" }, { act: "hold", what: "ArrowUp+ArrowLeft", more: "800" }, { act: "type", what: "#name", more: "Ann B" }]);
  assert.throws(() => steps("jump high"), /not something to do/);
});
