import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's scripts are plain JavaScript.
import { differs, exceptionWords, fit, permissionLayers, place, resized, restored, roleWords, swap, usable, viewsIn, without, zone } from "../web/layout.js";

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

const KINDS = [[1, "Coding"], [2, "Reviews"], [3, "Planning"], [4, "Hard tasks"], [5, "3D tasks"], [6, "Upstream pull requests"]].map(([id, name]) => ({ id, name }));
test("what a role does is said in words", () => {
  assert.equal(roleWords(KINDS, [1, 4, 5]), "All coding, including hard tasks and 3D tasks");
  assert.equal(roleWords(KINDS, [1, 2, 4, 5]), "All coding, including hard tasks and 3D tasks; reviews");
  assert.equal(roleWords(KINDS, [1, 5]), "Coding, 3D tasks");
  assert.equal(roleWords(KINDS, [2, 6]), "Reviews, upstream pull requests");
  assert.equal(roleWords(KINDS, [3, 6]), "Plans and hands out work, upstream pull requests");
  assert.deepEqual(["first", "no", "yes"].map((value) => exceptionWords("3D tasks", value)), ["gets 3D tasks first", "no 3D tasks", "also 3D tasks"]);
});

test("the page shows why an agent does something, and what another level changed", () => {
  const does = (all: Record<number, [string, string]>) => KINDS.map(({ id }) => ({ id, value: all[id as number]?.[0] ?? "no", from: all[id as number]?.[1] ?? "role" }));
  // The model gets no 3D tasks, but this agent gets them first.
  const result = does({ 1: ["yes", "role"], 4: ["yes", "role"], 5: ["first", "agent"] });
  const why = permissionLayers(result, [1, 4, 5], { 5: "no" }, { 5: "first" });
  assert.deepEqual(why.role.map((one: { id: number }) => one.id), [1, 4, 5, 2, 6], "tasks go first, and planning only for who plans");
  assert.deepEqual(why.role[2], { id: 5, value: "yes", by: "agent" });
  assert.deepEqual([why.model, why.agent], [[{ id: 5, value: "no", by: "agent" }], [{ id: 5, value: "first", by: null }]]);
  assert.deepEqual(differs(result, [1, 4, 5]).map((one: { id: number }) => one.id), [5]);
  assert.deepEqual(differs(does({ 1: ["yes", "agent"] }), [1]), [], "an exception that says the same as the role changes nothing");
  // A coordinator does no tasks, whatever its model does.
  const lead = permissionLayers(does({ 3: ["yes", "role"], 6: ["no", "model"] }), [3, 6], { 5: "first", 6: "no" }, {});
  assert.deepEqual(lead.model, [{ id: 6, value: "no", by: null }]);
  assert.deepEqual(lead.role.at(-1), { id: 6, value: "yes", by: "model" });
});
