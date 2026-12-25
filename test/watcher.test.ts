import assert from "node:assert/strict";
import { test } from "node:test";
import { Board, LEADER } from "../src/board.ts";
import type { Actor } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { GitHub, place } from "../src/github.ts";
import type { Standing } from "../src/github.ts";
import { watchRound } from "../src/watcher.ts";

const LINK = "https://github.com/o/r/pull/5";
const plain = async (value: string) => value;
function setup() {
  const board = new Board(openDatabase(":memory:"));
  const enter = (name: string, role: string): Actor => board.login(board.join({ code: board.openSeat(LEADER, { name, role }).code, thread: `t:${name}` }).token);
  const lead = enter("lead", "coordinator");
  const dev = enter("dev-a", "dev");
  board.createTask(lead, { title: "Proof", summary: "s", body: "x", assignee: "dev-a" });
  board.inbox(dev);
  return { board, lead, dev };
}
/** A GitHub that gives these answers, and notes what was asked. */
function fake(answers: Record<string, unknown>) {
  const asked: { path: string; key: string | null; tag: string | null }[] = [];
  const load = (async (url: string, init: { headers: Record<string, string> }) => {
    const path = url.replace("https://api.github.com/repos/", "");
    asked.push({ path, key: init.headers.authorization ?? null, tag: init.headers["if-none-match"] ?? null });
    if (init.headers.authorization === "Bearer other") return new Response("{}", { status: 403 });
    if (init.headers["if-none-match"]) return new Response(null, { status: 304 });
    return path in answers ? new Response(JSON.stringify(answers[path]), { headers: { etag: "one" } }) : new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { load, asked };
}

test("GitHub says how a pull request or an issue stands", async () => {
  assert.deepEqual(place(`${LINK}/files#x`), { repo: "o/r", number: 5 });
  assert.equal(place("https://github.com/o/r"), null);
  assert.equal(place("https://github.com.evil.example/o/r/pull/5"), null);
  const stand = (issue: unknown, checks = false, more = {}) => new GitHub(fake({ "o/r/issues/5": issue, ...more }).load).standing({ repo: "o/r", number: 5 }, null, checks);
  const open = { state: "open", labels: [], pull_request: { merged_at: null } };
  assert.equal(await stand(open), "open");
  assert.equal(await stand({ ...open, state: "closed" }), "closed");
  assert.equal(await stand({ ...open, state: "closed", pull_request: { merged_at: "2026-01-01" } }), "merged");
  assert.equal(await stand({ ...open, labels: [{ name: "Invalid" }] }), "invalid");
  assert.equal(await stand({ state: "closed", state_reason: "completed" }), "merged");
  assert.equal(await stand({ state: "closed", state_reason: "not_planned" }), "closed");
  // A key without the right to see issues still sees the pull request.
  const hidden = (pull: unknown) => new GitHub(fake({ "o/r/pulls/5": pull }).load).standing({ repo: "o/r", number: 5 }, null, false);
  assert.equal(await hidden({ state: "open", merged_at: null, labels: [] }), "open");
  assert.equal(await hidden({ state: "closed", merged_at: "2026-01-01" }), "merged");
  assert.equal(await hidden({ state: "closed", merged_at: null }), "closed");
  assert.equal(await new GitHub(fake({}).load).standing({ repo: "o/r", number: 5 }, null, false), "unseen");
  const runs = (...all: [string, string | null][]) => ({ "o/r/pulls/5": { head: { sha: "abc" } }, "o/r/commits/abc/check-runs?per_page=100": { check_runs: all.map(([status, conclusion]) => ({ status, conclusion })) } });
  assert.equal(await stand(open, true, runs(["completed", "success"], ["completed", "failure"])), "failing");
  assert.equal(await stand(open, true, runs(["completed", "failure"], ["in_progress", null])), "open", "it can still change");
  assert.equal(await stand(open, false, runs(["completed", "failure"])), "open");
  const { load, asked } = fake({ "o/r/issues/5": open });
  const github = new GitHub(load);
  assert.equal(await github.standing({ repo: "o/r", number: 5 }, "other", false), "open", "a key for something else does not hide a public one");
  assert.equal(await github.standing({ repo: "o/r", number: 5 }, null, false), "open");
  assert.deepEqual(asked.map((a) => [a.key, a.tag]), [["Bearer other", null], [null, null], [null, "one"]]);
});

test("the board watches a pull request, and tells the agents when it is merged", async () => {
  const { board, lead, dev } = setup();
  assert.throws(() => board.addNeed(lead, { id: "T-1", link: "https://example.com/5" }), /pull request or an issue on GitHub/);
  assert.throws(() => board.addNeed(lead, { id: "T-1", link: LINK, until: "toString" }), /--until/);
  board.addNeed(lead, { id: "T-1", link: LINK });
  assert.equal(board.showTask(1).needs[0]!.title, "PR 5 is merged");
  assert.deepEqual(board.watched(), [{ link: LINK, checks: false, member: "dev-a" }]);
  board.inbox(dev);
  const see = async (standing: Standing) => watchRound(board, { standing: async () => standing } as unknown as GitHub, plain);
  await see("open");
  assert.equal(board.waiting("dev-a"), 0);
  assert.equal(board.showTask(1).needs[0]!.stands, "is still open");
  assert.equal(board.ready("dev-a"), undefined);
  await see("merged");
  assert.match(board.inbox(dev).messages.at(-1)!.text, /pull\/5 is merged\. T-1 waited for that\. It waits for nothing more\./);
  assert.equal(board.ready("dev-a")!.id, 1);
  assert.deepEqual(board.watched(), []);
});

test("the board says when what a task waits for will not happen, once", async () => {
  const { board, lead } = setup();
  board.addNeed(lead, { id: "T-1", link: LINK, until: "failed" });
  assert.equal(board.watched()[0]!.checks, true);
  board.inbox(lead);
  board.sawLink(LINK, "merged");
  board.sawLink(LINK, "merged");
  const { messages } = board.inbox(lead);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /will not happen now.*already-done/);
  assert.equal(board.showTask(1).needs[0]!.met, false);
  const other = "https://github.com/o/r/pull/6";
  board.addNeed(lead, { id: "T-1", link: other, until: "failed" });
  board.sawLink(other, "failing");
  assert.equal(board.showTask(1).needs[1]!.met, true);
});

test("the team hears when the pull request of a task itself is merged", () => {
  const { board, lead, dev } = setup();
  const run = (actor: Actor, action: string, more = {}) => board.update(actor, { id: "T-1", action, ...more });
  run(dev, "claim");
  board.save(dev, { id: "T-1", done: "x", next: "y" });
  run(dev, "submit", { note: "ok", branch: "t-1" });
  run(lead, "approve", { note: "ok" });
  run(lead, "pr", { link: LINK });
  assert.deepEqual(board.watched().map((w) => w.link), [LINK]);
  board.inbox(lead);
  board.sawLink(LINK, "open");
  assert.equal(board.waiting("lead"), 0);
  board.sawLink(LINK, "merged");
  assert.match(board.inbox(lead).messages.at(-1)!.text, /The pull request of T-1 is merged.*done T-1/);
  assert.deepEqual(board.watched(), []);
});

test("work that still waits for something is not approved, so nobody opens its pull request too early", () => {
  const { board, lead, dev } = setup();
  const run = (actor: Actor, action: string, more = {}) => board.update(actor, { id: "T-1", action, ...more });
  run(dev, "claim");
  board.save(dev, { id: "T-1", done: "x", next: "y" });
  run(dev, "submit", { note: "ok" });
  board.addNeed(lead, { id: "T-1", title: "The leader agrees" });
  assert.throws(() => run(lead, "approve", { note: "ok" }), /T-1 still waits: The leader agrees/);
  board.meetNeed(lead, { id: board.showTask(1).needs[0]!.id, note: "In the chat" });
  run(lead, "approve", { note: "ok" });
});

test("approving work without code finishes it, and nobody is told to open a pull request", () => {
  const { board, lead, dev } = setup();
  const run = (actor: Actor, action: string, more = {}) => board.update(actor, { id: "T-1", action, ...more });
  run(dev, "claim");
  board.save(dev, { id: "T-1", done: "x", next: "y" });
  run(dev, "submit", { note: "The report is shared.", no_code: true });
  board.inbox(dev);
  run(lead, "approve", { note: "Read it." });
  assert.equal(board.showTask(1).status, "done");
  const { text } = board.inbox(dev).messages.at(-1)!;
  assert.match(text, /approved and done, with no code/);
  assert.doesNotMatch(text, /open the pull request/);
});
