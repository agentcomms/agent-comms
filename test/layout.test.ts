import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's scripts are plain JavaScript.
import { fit, place, resized, restored, swap, tickDiff, ticksAfter, usable, viewsIn, without, zone } from "../web/layout.js";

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
test("a window stays inside the page", () => {
  const area = { w: 1000, h: 600 };
  assert.deepEqual(fit({ x: 900, y: -50, w: 400, h: 300 }, area), { x: 600, y: 0, w: 400, h: 300 });
  assert.deepEqual(fit({ x: 10, y: 10, w: 5000, h: 10 }, area), { x: 0, y: 10, w: 1000, h: 220 });
  assert.deepEqual(fit({ x: 50, y: 50, w: 400, h: 300 }, { w: 200, h: 100 }), { x: 0, y: 0, w: 200, h: 100 });
});
test("resizing moves only the side that is dragged", () => {
  const [area, box] = [{ w: 1000, h: 600 }, { x: 100, y: 100, w: 400, h: 300 }];
  assert.deepEqual(resized(box, "se", 50, 20, area), { x: 100, y: 100, w: 450, h: 320 });
  assert.deepEqual(resized(box, "nw", -500, -20, area), { x: 0, y: 80, w: 500, h: 320 });
  assert.deepEqual(resized(box, "w", 900, 0, area), { x: 180, y: 100, w: 320, h: 300 });
  assert.deepEqual(resized(box, "s", 0, 900, area), { x: 100, y: 100, w: 400, h: 500 });
});
test("a stored arrangement never shows a view twice", () => {
  const box = { x: 1, y: 2, w: 400, h: 300 };
  const floats = [{ view: "chat", ...box }, { view: "tasks", ...box }, { view: "tasks", ...box }, { view: "nope", ...box }, { view: "team", x: "1" }];
  assert.deepEqual(restored({ tree: "chat", floats, boxes: { team: box, nope: box } }, known), { tree: "chat", floats: [{ view: "tasks", ...box }], boxes: { team: box } });
  assert.deepEqual(restored({ tree: { dir: "row", at: 0.5, a: "gone", b: "chat" } }, known)!.tree, "chat");
  assert.equal(restored({ tree: null, floats: [{ view: "chat", ...box }] }, known).floats.length, 1);
  for (const bad of [null, {}, { tree: "nope" }, { tree: null, floats: "x" }]) assert.equal(restored(bad, known), null);
});

test("an override shows what it adds and takes away, and a coordinator does no other work", () => {
  assert.deepEqual(tickDiff([1, 2, 5], [1, 4]), { more: [4], less: [2, 5] });
  assert.deepEqual(tickDiff([1, 2], [1, 2]), { more: [], less: [] });
  assert.deepEqual(ticksAfter([1, 4], 2, true), [1, 2, 4]);
  assert.deepEqual(ticksAfter([1, 2, 4], 2, false), [1, 4]);
  assert.deepEqual(ticksAfter([1, 2, 6], 3, true), [3, 6]);
  assert.deepEqual(ticksAfter([3, 6], 1, true), [1, 6]);
  assert.deepEqual(ticksAfter([3], 6, true), [3, 6]);
});
