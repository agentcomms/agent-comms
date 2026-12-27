import assert from "node:assert/strict";
import { test } from "node:test";
import { changes } from "../src/changes.ts";
// It listens to the page as soon as it is there.
Object.assign(globalThis, { addEventListener() {} });
// @ts-expect-error The page's scripts are plain JavaScript.
const { have, merged, nothingYet } = await import("../web/dom.js");

test("the page gets only what changed, and still has all of it", () => {
  const kept = nothingYet();
  const sent = (state: Parameters<typeof changes>[0]) => {
    const answer = JSON.parse(JSON.stringify(changes(state, JSON.parse(JSON.stringify(have(kept))))));
    return { answer, now: merged(kept, answer) };
  };
  const first = { theme: "dark", paused: null, tasks: [{ id: "T-2", title: "b" }, { id: "T-1", title: "a" }] };
  assert.deepEqual(sent(first).now, first);
  assert.deepEqual(sent(first).answer, { tags: {}, parts: {}, tasks: { order: ["T-2", "T-1"], changed: [] } });
  const next = { theme: "dark", paused: { leaving: true }, tasks: [{ id: "T-3", title: "c" }, { id: "T-1", title: "A" }] };
  const { answer, now } = sent(next);
  assert.deepEqual(now, next, "one is new, one is different, one is gone");
  assert.deepEqual([Object.keys(answer.parts), answer.tasks.changed.map((c: { task: { id: string } }) => c.task.id)], [["paused"], ["T-3", "T-1"]]);
  assert.deepEqual(sent(first).now, first, "and back again");
  assert.deepEqual(merged(nothingYet(), first), first, "a board from before this sends everything");
});
