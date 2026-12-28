import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's scripts are plain JavaScript.
import { area } from "../web/layout.js";

test("a graph leaves a gap where nobody measured", () => {
  const samples = [0, 2000, 60_000, 62_000].map((at) => ({ at, part: 0.5 }));
  const path = area(samples, 300_000, 300_000, () => 0, (s: { part: number }) => s.part);
  assert.equal(path, "M0.00 50.00L0.67 50.00L0.67 100.00L0.00 100.00ZM20.00 50.00L20.67 50.00L20.67 100.00L20.00 100.00Z");
});
