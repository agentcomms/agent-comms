import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's scripts are plain JavaScript.
import { area as shape, differs, exceptionWords, fit, paceOf, permissionLayers, pickChoices, place, plansAtTop, resized, restored, roleWords, swap, usable, viewsIn, without, zone } from "../web/layout.js";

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

test("a graph has a gap only where nothing was measured for a while", () => {
  const runs = (...seconds: number[]) => shape(seconds.map((at) => ({ at: at * 1000 })), 3_600_000, 3_600_000, () => 0, () => 1).split("M").length - 1;
  assert.equal(runs(0, 5, 10, 25), 1);
  assert.equal(runs(0, 5, 600, 605), 2);
});
test("a limit says whether it is used faster than its time goes, and where that ends", () => {
  const at = (text: string) => Date.parse(text);
  const week = { name: "week", resets_at: "2027-01-08T00:00:00Z" };
  assert.deepEqual(paceOf({ ...week, percent: 25 }, at("2027-01-04T12:00:00Z")), { word: "under", gone: 0.5, end: 50, out: null });
  assert.deepEqual(paceOf({ ...week, percent: 80 }, at("2027-01-04T12:00:00Z")), { word: "ahead", gone: 0.5, end: null, out: at("2027-01-05T09:00:00Z") });
  assert.equal(paceOf({ ...week, percent: 54 }, at("2027-01-04T12:00:00Z"))?.word, "on");
  // Just after the start it says no end, and a limit of one model or of an odd length counts too.
  assert.deepEqual(paceOf({ ...week, name: "This week, Fable", percent: 3 }, at("2027-01-01T01:00:00Z"))?.end, null);
  assert.equal(paceOf({ name: "2 hours", percent: 50, resets_at: "2027-01-01T02:00:00Z" }, at("2027-01-01T01:00:00Z"))?.gone, 0.5);
  assert.equal(paceOf({ name: "month", percent: 50, resets_at: "2027-03-31T00:00:00Z" }, at("2027-03-15T12:00:00Z"))?.gone, 0.5);
  // Without a known length or end, or when it is over, there is nothing to say.
  for (const one of [{ name: "plan", resets_at: week.resets_at }, { name: "week", resets_at: null }, { name: "week", resets_at: "2027-01-01T00:00:00Z" }]) assert.equal(paceOf({ ...one, percent: 5 }, at("2027-01-04T12:00:00Z")), null);
});
test("the top shows each plan, and only one that runs out early or is used up is in trouble", () => {
  const now = Date.parse("2027-01-01T15:45:00Z"), at = (time: string) => `2027-01-01T${time}:00Z`;
  const plan = (provider: string, ...windows: [string, number, string | null][]) => ({ provider, windows: windows.map(([name, percent, resets_at]) => ({ name, percent, resets_at })) });
  const first = (...windows: [string, number, string | null][]) => plansAtTop([plan("claude", ...windows)], now, 5)[0].accounts[0].worst;
  // Nearly used, but it starts again in a quarter of an hour.
  assert.equal(first(["session", 91, at("16:00")]).state, "ok");
  // Halfway through the 5 hours with three quarters used: 50 minutes are left.
  const early = first(["week", 80, "2027-01-02T00:00:00Z"], ["session", 75, at("18:15")]);
  assert.deepEqual([early.state, early.percent, early.at], ["early", 75, now + 50 * 60_000]);
  assert.deepEqual([first(["session", 100, at("19:00")]).state, first(["session", 100, at("19:00")]).at], ["full", Date.parse(at("19:00"))]);
  assert.equal(first(["session", 30, at("20:00")]).state, "ok", "a busy start is no trouble yet");
  assert.deepEqual([first(["session", 100, at("15:00")]).state, first(["session", 100, at("15:00")]).percent], ["ok", 0], "it started again meanwhile");
  assert.equal(first(["plan", 95, null]).state, "early");
  // Of many accounts the worst go first, and the rest is a number.
  const many = plansAtTop([plan("codex", ["week", 10, "2027-01-02T00:00:00Z"]), plan("mistral", ["session", 5, at("18:15")]), plan("codex", ["session", 100, at("19:00")]), plan("codex", ["session", 75, at("18:15")]), plan("codex")], now, 2);
  type Shown = { provider: string; accounts: { worst: { state: string } }[]; more: number };
  assert.deepEqual(many.map((one: Shown) => [one.provider, one.accounts.map((own) => own.worst.state), one.more]), [["codex", ["full", "early"], 1], ["mistral", ["ok"], 0]]);
  // Each limit has its bar, in the order of the program.
  const claude = plansAtTop([plan("claude", ["session", 20, at("18:15")], ["week", 85, "2027-01-02T00:00:00Z"], ["This week, Fable", 0, "2027-01-02T00:00:00Z"])], now, 3)[0].accounts[0];
  assert.deepEqual(claude.limits.map((one: { name: string; percent: number }) => [one.name, one.percent]), [["session", 20], ["week", 85], ["This week, Fable", 0]]);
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

test("what the team chose shows the newest first, and can be searched and ordered", () => {
  const all = [{ question: "Is the gun loud?", choice: "Quiet", by: "ann", at: "T-9" }, { question: "Can you go in?", choice: "Only shops", scene: "You stand at a door.", by: "bob", at: "T-2" }, { question: "How far?", choice: "6 m", by: "ann", at: "T-9" }];
  const seen = (how: object) => pickChoices(all, how).map((q: { choice: string }) => q.choice);
  assert.deepEqual(seen({}), ["6 m", "Only shops", "Quiet"]);
  assert.deepEqual(seen({ order: "old" }), ["Quiet", "Only shops", "6 m"]);
  assert.deepEqual(seen({ order: "task" }), ["6 m", "Quiet", "Only shops"]);
  assert.deepEqual([seen({ who: "ann", find: "GUN" }), seen({ find: "door shops" }), seen({ who: "bob", find: "gun" })], [["Quiet"], ["Only shops"], []]);
  assert.equal(all[0]!.choice, "Quiet", "the list itself stays as it is");
});
