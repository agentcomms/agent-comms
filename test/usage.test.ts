import assert from "node:assert/strict";
import { test } from "node:test";
import { Board, LEADER } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { readMistral, UsageWatch } from "../src/usage.ts";

const answers = (budget: unknown, status = 200) => (async (url: string | URL | Request) =>
  new Response(JSON.stringify(String(url).endsWith("budget") ? budget : { plan_name: "MAX" }), { status })) as typeof fetch;
const month = { name: "month", usage_percentage: 4.2, resets_at: "2027-01-25T00:00:00Z" };
const week = { name: "week", usage_percentage: 12.7, resets_at: null };

test("reads how much of the week and the month is used", async () => {
  assert.deepEqual(await readMistral("k", answers({ vibe_budget: { included: true, windows: [month, { name: 3 }, week] } })), {
    plan: "MAX", windows: [{ name: "week", percent: 12.7, resets_at: null }, { name: "month", percent: 4.2, resets_at: "2027-01-25T00:00:00Z" }],
  });
  assert.deepEqual((await readMistral("k", answers({ vibe_budget: { usage_percentage: 9, reset_at: "x" } })))!.windows, [{ name: "month", percent: 9, resets_at: "x" }]);
  assert.equal(await readMistral("k", answers({ vibe_budget: { included: false, windows: [week] } })), null);
  assert.equal(await readMistral("k", answers({}, 403)), null);
  await assert.rejects(readMistral("k", answers({}, 500)));
});

test("keeps the last answer while Mistral is away, and never gives the key away", async () => {
  const board = new Board(openDatabase(":memory:"));
  const { id } = board.saveKey(LEADER, { name: "Team", kind: "mistral", sealed: "SEALED" }) as { id: number };
  const usage = new UsageWatch();
  const open = async () => "secret";
  await usage.round(board, open, answers({ vibe_budget: { windows: [week] } }));
  assert.deepEqual(usage.list(), [], "nobody uses the key");
  board.useKey(LEADER, { kind: "mistral", scope: "everyone", key: id });
  await usage.round(board, open, answers({ vibe_budget: { windows: [week] } }));
  assert.equal(usage.list()[0]!.windows[0]!.percent, 12.7);
  await usage.round(board, open, answers({}, 500));
  assert.equal(usage.list()[0]!.key, "Team");
  assert.doesNotMatch(JSON.stringify(usage.list()), /secret|SEALED/);
});
