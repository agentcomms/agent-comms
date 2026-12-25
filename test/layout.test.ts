import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's scripts are plain JavaScript.
import { place, swap, usable, viewsIn, without, zone } from "../web/layout.js";

const known = ["chat", "tasks", "team"];
test("panes move without getting lost or doubled", () => {
  const start = { dir: "row", at: 0.4, a: "chat", b: { dir: "col", at: 0.5, a: "tasks", b: "team" } };
  for (const edge of ["left", "right", "top", "bottom"]) {
    for (const target of [...known, null]) {
      const next = place(start, "chat", target, edge);
      assert.deepEqual(viewsIn(next).sort(), known, `${edge} of ${target}`);
      assert.ok(usable(next, known));
    }
  }
  assert.deepEqual(place(start, "team", "chat", "left").a, { dir: "row", at: 0.5, a: "team", b: "chat" });
  assert.deepEqual(viewsIn(swap(start, "chat", "team")), ["team", "tasks", "chat"]);
  assert.deepEqual(without(start, "tasks"), { dir: "row", at: 0.4, a: "chat", b: "team" });
  assert.equal(without("chat", "chat"), null);
});
test("a broken stored layout is not used", () => {
  for (const bad of [null, "nope", { dir: "row", at: 0.5, a: "chat", b: "chat" }, { dir: "x", at: 0.5, a: "chat", b: "team" }, { dir: "row", at: 2, a: "chat", b: "team" }]) {
    assert.ok(!usable(bad, known));
  }
});
test("the pointer picks an edge or the middle", () => {
  const box = { left: 100, top: 100, width: 200, height: 100 };
  assert.deepEqual([[105, 150], [295, 150], [200, 105], [200, 195], [200, 150]].map(([x, y]) => zone(box, x, y)), ["left", "right", "top", "bottom", "middle"]);
});
