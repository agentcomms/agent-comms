import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Board, keyValue, LEADER } from "../src/board.ts";
import type { Actor } from "../src/board.ts";
import { openDatabase, UPGRADES } from "../src/db.ts";
import { overlaps } from "../src/paths.ts";
import { clone, parseTarget } from "../src/repo.ts";
import { applyKeys } from "../src/vm-keys.ts";
import { wakeRound } from "../src/waker.ts";

function setup() {
  let clock = 1_000_000_000_000;
  const db = openDatabase(":memory:");
  const board = new Board(db, () => clock);
  const enter = (name: string, role = "dev"): Actor => {
    const { code } = board.openSeat(LEADER, { name, role });
    return board.login(board.join({ code, thread: `thread:${name}` }).token);
  };
  return { db, board, enter, lead: enter("lead", "coordinator"), a: enter("dev-a"), b: enter("dev-b"), pass: (minutes: number) => (clock += minutes * 60_000) };
}
const texts = (messages: { text: string }[]) => messages.map((m) => m.text);

test("path overlap errs towards yes", () => {
  for (const [a, b, expected] of [
    ["src/api", "src/api/users.ts", true],
    ["src/api/**", "SRC\\api\\x.ts", true],
    ["src/api", "src/apis", false],
    ["src/a.ts", "src/b.ts", false],
    ["**/*.ts", "docs", true],
    [".", "docs", true],
  ] as const) {
    assert.equal(overlaps(a, b), expected, `${a} ${b}`);
    assert.equal(overlaps(b, a), expected, `${b} ${a}`);
  }
});

test("everyone can read a conversation, only the addressee is told", () => {
  const { board, lead, a, b } = setup();
  const { id, told } = board.post(a, { to: "dev-b", text: "which date format?" });
  assert.deepEqual(told, ["dev-b"]);
  assert.equal(board.waiting("lead"), 0);
  assert.equal(board.read(LEADER, { id: "dev-b+dev-a" }).messages!.length, 1);
  assert.deepEqual(board.post(b, { to: id, text: "ISO" }).told, ["dev-a"]);
  assert.equal(board.read(LEADER, { id }).replies!.length, 1);
  assert.deepEqual(board.post(a, { to: "general", text: "hello" }).told, []);
  assert.deepEqual(board.post(a, { to: "#help", text: "can @dev-b look? not mail@lead" }).told, ["dev-b"]);
  assert.deepEqual(board.post(lead, { to: "all", text: "rules" }).told.sort(), ["dev-a", "dev-b"]);
  assert.throws(() => board.post(a, { to: "all", text: "x" }), /Only the coordinator/);
  assert.throws(() => board.post(a, { to: "dev-b", text: "x", urgent: true }), /Only the coordinator/);
  assert.throws(() => board.post(a, { to: "nobody", text: "x" }), /no seat/);
  assert.deepEqual(board.post(LEADER, { to: "dev-a", text: "use semicolons" }).told.sort(), ["dev-a", "lead"]);
});

test("a repeated send leaves one message", () => {
  const { board, a } = setup();
  const first = board.post(a, { to: "dev-b", text: "once", key: "k1" });
  assert.equal(board.post(a, { to: "dev-b", text: "once", key: "k1" }).id, first.id);
  assert.equal(board.waiting("dev-b"), 1);
});

test("a message handed to an agent that vanished goes to its replacement", () => {
  const { board, a, b } = setup();
  board.post(a, { to: "dev-b", text: "one" });
  assert.deepEqual(texts(board.inbox(b).messages), ["one"]);
  const { code, replaced } = board.openSeat(LEADER, { name: "dev-b" });
  assert.equal(replaced, true);
  const next = board.login(board.join({ code }).token);
  assert.deepEqual(texts(board.inbox(next).messages), ["one"]);
  assert.deepEqual(board.inbox(next).messages, []);
  assert.equal(board.unread("dev-b"), 0);
});

/** The exceptions with which an agent does only these kinds of work. */
const just = (...works: number[]) => Object.fromEntries([1, 2, 4, 5, 6, ...works].map((id) => [id, works.includes(id) ? "yes" : "no"]));

test("a code works once and a new code locks out the old agent", () => {
  const { board, lead, a } = setup();
  const first = board.openSeat(lead, { name: "dev-c" });
  const { token } = board.join({ code: first.code });
  assert.throws(() => board.join({ code: first.code }), /already used/);
  board.openSeat(lead, { name: "dev-c" });
  assert.throws(() => board.login(token), /new agent/);
  assert.throws(() => board.login(""), /not joined/);
  assert.throws(() => board.openSeat(a, { name: "dev-d" }), /Only the coordinator/);
  assert.throws(() => board.openSeat(lead, { name: "boss", role: "coordinator" }), /Only the leader/);
  assert.throws(() => board.openSeat(lead, { name: "x", role: "boss" }), /Roles: Coordinator, Coder, Reviewer/);
  assert.throws(() => board.openSeat(lead, { name: "leader" }), /short name/);
});

test("one task moves from claim to done, and nothing skips a step", () => {
  const { board, enter, lead, a, b } = setup();
  const pr = enter("pr-1", "pr");
  assert.throws(() => board.createTask(a, { summary: "s", title: "x", body: "y" }), /Only the coordinator/);
  board.createTask(lead, { summary: "s", title: "Export", body: "Add CSV", paths: ["src/export"], assignee: "dev-a" });
  board.createTask(lead, { summary: "s", title: "Button", body: "Add it", paths: ["src/ui"], depends_on: ["T-1"] });
  const go = (who: Actor, action: string, more = {}, id = "T-1") => board.update(who, { id, action, ...more });
  assert.throws(() => go(b, "claim"), /assigned to dev-a/);
  assert.throws(() => go(b, "claim", {}, "T-2"), /T-1 must be done first/);
  go(a, "claim");
  assert.throws(() => go(a, "submit", { note: "tests pass" }), /Save your progress first/);
  assert.throws(() => board.save(b, { id: "T-1", done: "x", next: "y" }), /not yours/);
  board.save(a, { id: "T-1", done: "all", next: "review" });
  assert.throws(() => go(a, "submit"), /how you checked/);
  assert.throws(() => go(a, "submit", { commit: "abc", note: "12 tests pass" }), /which branch/);
  go(a, "submit", { branch: "t-1-export", commit: "abc", note: "12 tests pass" });
  assert.throws(() => go(a, "approve", { note: "fine" }), /other than the author/);
  assert.throws(() => go(pr, "done"), /dev-a merges T-1, not you/);
  go(b, "reject", { note: "empty file fails" });
  assert.throws(() => go(a, "submit", { note: "fixed" }), /Save your progress first/);
  board.save(a, { id: "T-1", done: "fixed", next: "review" });
  go(a, "submit", { commit: "def", note: "13 tests pass" });
  board.inbox(pr);
  go(b, "approve", { note: "ran the tests" });
  assert.equal(board.waiting("pr-1"), 0, "only who merges it hears of it");
  assert.match(texts(board.inbox(a).messages).join("\n"), /Merge T-1 now/);
  assert.throws(() => go(b, "done"), /when a reviewer approved it/);
  assert.throws(() => go(pr, "pr", { link: "https://example.test/1" }), /dev-a opens the pull request/);
  assert.throws(() => go(a, "done", { link: "javascript:alert(1)" }), /https/);
  const closed = go(a, "done", { link: "https://example.test/1" });
  assert.deepEqual([closed.status, closed.link, closed.branch, closed.reviewer], ["done", "https://example.test/1", "t-1-export", "dev-b"]);
  assert.deepEqual(board.taskLog({ id: "T-1" }).map((e) => e.kind.slice(5)).filter((k) => !["saved", "created", "assigned"].includes(k)), [
    "claim", "submit", "reject", "submit", "approve", "done",
  ]);
  assert.equal(go(b, "claim", {}, "T-2").owner, "dev-b");
});

test("overlapping work is refused until the first task is finished", () => {
  const { board, lead, a, b } = setup();
  for (const [title, allow_overlap] of [["one", false], ["two", false], ["three", true]] as const) {
    board.createTask(lead, { summary: "s", title, body: "x", paths: ["src/api/**"], allow_overlap });
  }
  board.update(a, { id: "T-1", action: "claim" });
  assert.throws(() => board.update(a, { id: "T-3", action: "claim" }), /one task at a time/);
  assert.throws(() => board.update(b, { id: "T-2", action: "claim" }), /T-1 \(dev-a\) is already changing/);
  board.update(b, { id: "T-3", action: "claim" });
  board.update(lead, { id: "T-1", action: "reclaim" });
  assert.throws(() => board.save(a, { id: "T-1", done: "x", next: "y" }), /not yours/);
});

test("saving hands over new messages, and a replacement gets the last checkpoint", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { summary: "s", title: "Six steps", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.inbox(a);
  board.post(LEADER, { to: "dev-a", text: "six colours" });
  assert.deepEqual(texts(board.save(a, { id: "T-1", done: "steps 1-2", next: "step 3" }).messages), ["six colours"]);
  const { code } = board.openSeat(lead, { name: "dev-a" });
  const briefing = board.join({ code });
  assert.equal(briefing.current_task!.last_checkpoint!.next, "step 3");
  assert.match(briefing.takeover!, /do not redo/);
  board.save(board.login(briefing.token), { id: "T-1", done: "all", next: "nothing", blocker: "no access" });
  assert.equal(board.showTask(1).status, "blocked");
});

test("a failed change leaves nothing behind", () => {
  const { board, lead } = setup();
  assert.throws(() => board.createTask(lead, { summary: "s", title: "x", body: "y", assignee: "nobody" }), /no seat/);
  assert.equal(board.tasks().length, 0);
});

test("only the leader edits instructions", () => {
  const { board, lead, a } = setup();
  assert.throws(() => board.setInstructions(lead, { key: "theme", text: "x" }), /Only the leader/);
  board.setInstructions(LEADER, { key: "theme", text: "Ship the exporter" });
  board.setInstructions(LEADER, { seat: "dev-a", text: "You like tests" });
  assert.equal(board.briefing(a.name).theme, "Ship the exporter");
  assert.equal(board.briefing(a.name).your_instructions, "You like tests");
});

/** The same team, with everyone in a VM that runs. */
function housed() {
  const team = setup();
  ["lead", "dev-a", "dev-b"].forEach((seat, i) => {
    const vm = `agent-${i + 1}`;
    team.board.addVm(LEADER, { name: vm, address: `10.87.0.${11 + i}` });
    const { code } = team.board.setVm(LEADER, { seat, vm }) as { code: string };
    team.board.noteVm(vm, "ready");
    team.board.login(team.board.join({ code, thread: "vibe" }, vm).token, vm);
  });
  return team;
}
function runner(states: Record<string, "idle" | "busy"> = {}) {
  const sent: string[] = [];
  return {
    sent,
    states,
    state: async (seat: string) => states[seat] ?? "idle",
    send: async (seat: string, message: string) => void sent.push(`${seat}: ${message}`),
  };
}
const options = { browseMinutes: 30, cli: "C:/board/cli.ts" };

test("only idle agents with something to do are woken", async () => {
  const { board, a, pass } = housed();
  const runs = runner({ lead: "busy" });
  board.post(a, { to: "dev-b", text: "hi" });
  board.post(a, { to: "lead", text: "hi" });
  await wakeRound(board, runs, options);
  assert.deepEqual(runs.sent, [], "everyone spoke a moment ago");
  pass(1);
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1);
  assert.match(runs.sent[0]!, /^dev-b: .*You are dev-b.*1 new board item.*Run: board inbox/);
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1, "no second wake while it reacts");
});

test("nobody wakes an agent whose program is not signed in", async () => {
  const { board, a, pass } = housed();
  let inside = false;
  const runs = { ...runner({ lead: "busy" }), reachable: () => inside };
  board.post(a, { to: "dev-b", text: "hi" });
  pass(5);
  await wakeRound(board, runs, options);
  assert.deepEqual(runs.sent, []);
  inside = true;
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1);
});

test("an off duty agent is left alone, and wakes when back on duty", async () => {
  const { board, a, pass } = housed();
  const runs = runner({ lead: "busy" });
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  board.post(a, { to: "dev-b", text: "hi" });
  pass(5);
  await wakeRound(board, runs, options);
  assert.deepEqual(runs.sent, []);
  board.setDuty(LEADER, { seat: "dev-b", duty: "on" });
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1);
  assert.match(runs.sent[0]!, /^dev-b: /);
});

test("an agent that never answers is reported once, not woken for ever", async () => {
  const { board, a, pass } = housed();
  const runs = runner({ lead: "busy" });
  board.post(a, { to: "dev-b", text: "hi" });
  for (let i = 0; i < 8; i++) {
    pass(2);
    await wakeRound(board, runs, options);
  }
  assert.equal(runs.sent.length, 2);
  assert.match(board.seat("dev-b").alert!, /does not react/);
  board.forgetWakes();
  assert.equal(board.seat("dev-b").silent_wakes, 0);
  assert.equal(board.history("#alerts").length, 1);
  assert.equal(board.waiting("leader"), 1);
});

test("a silent agent is restarted by the board first, and reported only when that does not help", async () => {
  const { board, a, pass } = housed();
  const restarted: string[] = [];
  const runs = { ...runner({ lead: "busy" }), restart: async (seat: string) => void restarted.push(seat) };
  board.post(a, { to: "dev-b", text: "hi" });
  for (let i = 0; i < 3; i++) { pass(2); await wakeRound(board, runs, options); }
  assert.deepEqual([restarted, runs.sent.length, board.seat("dev-b").alert], [["dev-b"], 2, null]);
  for (let i = 0; i < 6; i++) { pass(2); await wakeRound(board, runs, options); }
  assert.deepEqual([restarted.length, runs.sent.length], [1, 4]);
  assert.match(board.seat("dev-b").alert!, /does not react/);
  board.forgetWakes();
  assert.equal(board.seat("dev-b").alert, null);
});

test("a claimed task is continued, but not without progress for ever", async () => {
  const { board, lead, a, pass } = housed();
  const runs = runner({ lead: "busy" });
  board.createTask(lead, { summary: "s", title: "Long", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.inbox(a);
  const { code } = board.openSeat(LEADER, { name: "dev-a" });
  const { token } = board.join({ code, thread: "vibe" }, "agent-2");
  board.inbox(board.login(token, "agent-2"));
  for (let i = 0; i < 8; i++) {
    pass(2);
    await wakeRound(board, runs, options);
    board.login(token, "agent-2");
  }
  assert.equal(runs.sent.length, 4);
  assert.match(runs.sent[0]!, /still hold T-1/);
  assert.equal(board.history("#alerts").length > 0, true);
});

test("a reviewer is woken for what was handed in, also after it read the message", async () => {
  const { board, lead, a, pass } = housed();
  const { code } = board.openSeat(LEADER, { name: "rev", role: "pr" });
  board.addVm(LEADER, { name: "agent-9", address: "10.87.0.19" });
  board.join({ code: (board.setVm(LEADER, { seat: "rev", vm: "agent-9" }) as { code: string }).code ?? code, thread: "vibe" }, "agent-9");
  board.noteVm("agent-9", "ready");
  const rev: Actor = { name: "rev", role: "pr" };
  const runs = runner({ lead: "busy", "dev-a": "busy", "dev-b": "busy" });
  board.createTask(lead, { summary: "s", title: "Long", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.save(a, { id: "T-1", done: "all", next: "hand in" });
  board.update(a, { id: "T-1", action: "submit", note: "ran it" });
  board.inbox(rev);
  pass(2);
  await wakeRound(board, runs, options);
  assert.match(runs.sent[0]!, /^rev: .*T-1 waits for your review/);
  board.update(rev, { id: "T-1", action: "reject", note: "it falls over" });
  pass(2);
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1);
});

test("only reviewers review: they share the queue, and the coordinator hears when it stays too long", () => {
  const { board, lead, a, b, pass } = housed();
  const house = (name: string, vm: string, address: string) => {
    board.openSeat(LEADER, { name, role: "pr", reports_to: "lead" });
    board.addVm(LEADER, { name: vm, address });
    board.join({ code: (board.setVm(LEADER, { seat: name, vm }) as { code: string }).code, thread: "vibe" }, vm);
    board.noteVm(vm, "ready");
  };
  house("rev", "agent-9", "10.87.0.19");
  const rev: Actor = { name: "rev", role: "pr" };
  const handIn = (who: Actor, title: string) => {
    const { id } = board.createTask(lead, { summary: "s", title, body: "x", assignee: who.name, allow_overlap: true });
    board.update(who, { id, action: "claim" });
    board.save(who, { id, done: "all", next: "hand in" });
    board.update(who, { id, action: "submit", note: "ran it", branch: `b-${id}` });
    pass(1);
    return id;
  };
  const first = handIn(a, "One");
  const second = handIn(a, "Two");
  board.addOutput("rev", { kind: "tool", key: "k", title: `bash: git checkout b-${second}`, text: "" });
  board.inbox(lead);
  board.shareReviews();
  assert.deepEqual([board.toReview("rev"), board.toReview("dev-b")], [[first, second], []], "a developer gets no review");
  assert.match(board.inbox(lead).messages.map((m) => m.text).join("\n"), /T-1 waits for rev, who is busy with T-2[^]*seat dev-[ab] --role reviewer/);
  board.shareReviews();
  assert.equal(board.inbox(lead).messages.length, 0, "it says so once");
  assert.throws(() => board.update(b, { id: first, action: "pr", link: "https://github.com/a/b/pull/1", note: "used it" }), /reviewer, the coordinator/);
  board.placeSeat(lead, { name: "dev-b", role: "pr" });
  const second2: Actor = { name: "dev-b", role: "pr" };
  board.inbox(second2);
  board.shareReviews();
  assert.deepEqual([board.toReview("rev"), board.toReview("dev-b")], [[second], [first]], "the reviewer keeps the one it is at");
  assert.match(board.inbox(second2).messages[0]!.text, /you review T-1 by dev-a[^]*approve T-1 --note/);
  assert.throws(() => board.update(rev, { id: first, action: "reject", note: "no" }), /dev-b reviews T-1/);
  board.post(lead, { to: "rev", text: "yes, take the T-1 review" });
  assert.match(board.inbox(rev).messages.at(-1)!.text, /Board: dev-b reviews T-1\. Work only on what the board gives you/, "a message moves no review");
  board.addOutput("dev-b", { kind: "tool", key: "k", title: `bash: git checkout b-${first}`, text: "" });
  assert.throws(() => board.update(lead, { id: first, action: "assign", to: "rev" }), /dev-b reviews T-1 right now/);
  assert.throws(() => board.update(lead, { id: second, action: "assign", to: "dev-a" }), /dev-a cannot review T-2/);
  pass(6);
  board.update(lead, { id: first, action: "assign", to: "rev" });
  assert.deepEqual(board.toReview("rev").sort(), [first, second]);
  assert.match(board.inbox(rev).messages.at(-1)!.text, /rev, you review T-1 by dev-a/);
  board.update(lead, { id: first, action: "assign", to: "dev-b" });
  board.update(second2, { id: first, action: "reject", note: "no" });
  board.save(a, { id: first, done: "all", next: "hand in" });
  board.update(a, { id: first, action: "submit", note: "ran it" });
  assert.deepEqual(board.toReview("dev-b"), [first], "who sent it back checks it again");
  board.placeSeat(lead, { name: "dev-b", role: "dev" });
  board.shareReviews();
  assert.deepEqual(board.toReview("rev").sort(), [first, second], "a developer again, so its review goes back");
});

test("a coordinator makes a developer of its team a reviewer, and back", () => {
  const { board, lead, a, b } = housed();
  const { id } = board.createTask(lead, { summary: "s", title: "One", body: "x", assignee: "dev-a" });
  const wait = board.createTask(lead, { summary: "s", title: "Two", body: "x", assignee: "dev-b" });
  board.update(a, { id, action: "claim" });
  assert.throws(() => board.placeSeat(lead, { name: "dev-a", role: "pr" }), /still works on T-1/);
  assert.throws(() => board.placeSeat(lead, { name: "dev-b", role: "coordinator" }), /Only the leader/);
  assert.throws(() => board.placeSeat(a, { name: "dev-b", role: "pr" }));
  assert.equal(board.placeSeat(lead, { name: "dev-b", role: "pr" }).role, "pr");
  assert.equal(board.tasks().find((t) => t.id === wait.id)!.assignee, null);
  assert.match(board.guide("dev-b")["AGENTS.md"]!, /You are dev-b, the reviewer/);
  board.save(a, { id, done: "all", next: "hand in" });
  board.update(a, { id, action: "submit", note: "ran it" });
  assert.deepEqual(board.toReview("dev-b"), [id]);
  assert.equal(board.placeSeat(lead, { name: b.name, role: "dev" }).role, "dev");
});

test("a coordinator makes the roles that its goal needs, which may do no more than those they are like", () => {
  const { board, lead, a } = housed();
  assert.throws(() => board.makeRole(a, { name: "Level designer", text: "x" }));
  assert.throws(() => board.makeRole(lead, { name: "Boss", like: "coordinator", text: "x" }), /Only the leader/);
  assert.throws(() => board.makeRole(lead, { name: "Reviewer", text: "x" }), /leader decides/);
  assert.equal(board.makeRole(lead, { name: "Level designer", like: "dev", text: "Each hole has its own idea." }).kind, "dev");
  assert.equal(board.placeSeat(lead, { name: "dev-a", role: "level designer" }).role, "dev");
  assert.match(board.guide("dev-a")["AGENTS.md"]!, /Role: Level designer[^]*You are dev-a, a developer[^]*Each hole has its own idea/);
  board.makeRole(lead, { name: "Level designer", text: "Fewer walls." });
  assert.match(board.roleText("dev-a"), /Fewer walls/);
  assert.doesNotMatch(board.roleText("dev-a"), /its own idea/);
  board.copyRole(LEADER, { name: "Artist", from: "dev" });
  assert.throws(() => board.makeRole(lead, { name: "Artist", text: "x" }), /leader decides/);
});

test("work that waits for another task is not handed in", () => {
  const { board, lead, a, b } = housed();
  const { id } = board.createTask(lead, { summary: "s", title: "Publish", body: "x", assignee: "dev-a" });
  board.update(a, { id, action: "claim" });
  board.save(a, { id, done: "all", next: "hand in" });
  const fix = board.createTask(lead, { summary: "s", title: "Fix", body: "x", assignee: "dev-b", allow_overlap: true });
  board.editTask(lead, { id, depends_on: [fix.id] });
  assert.throws(() => board.update(a, { id, action: "submit", note: "ran it" }), /T-1 waits for T-2/);
  board.update(b, { id: fix.id, action: "claim" });
  board.update(LEADER, { id: fix.id, action: "done" });
  assert.equal(board.update(a, { id, action: "submit", note: "ran it" }).status, "submitted");
});

test("work that was handed in once goes in before new wishes, and its second review is short", () => {
  const { board, lead, a, enter } = housed();
  const rev = enter("rev", "pr");
  const { id } = board.createTask(lead, { summary: "s", title: "Missions", body: "x", assignee: "dev-a" });
  board.update(a, { id, action: "claim" });
  board.save(a, { id, done: "all", next: "hand in" });
  board.update(a, { id, action: "submit", note: "ran it", branch: "missions" });
  const said = () => board.read(rev, { id }).messages!.map((m) => m.text).join("\n");
  assert.doesNotMatch(said(), /sent this back before/);
  board.update(rev, { id, action: "reject", note: "no text" });
  const more = board.createTask(lead, { summary: "s", title: "Markers", body: "x" });
  assert.throws(() => board.editTask(lead, { id, depends_on: [more.id] }), /goes in first: do not make it wait for T-2/);
  board.editTask(lead, { id: more.id, depends_on: [id] });
  board.save(a, { id, done: "all", next: "hand in" });
  board.update(a, { id, action: "submit", note: "text is there", branch: "missions" });
  assert.match(said(), /You sent this back before/);
});

test("an agent that goes on step by step raises no alarm, unless it takes much too long", () => {
  const { board, lead, a, pass } = housed();
  const { id } = board.createTask(lead, { summary: "s", title: "Camera", body: "x", assignee: "dev-a" });
  board.update(a, { id, action: "claim" });
  const alarms = () => { board.raiseQuietTasks(); return board.history("#alerts").filter((m) => /no saved progress/.test(m.text)).length; };
  const step = () => board.addOutput("dev-a", { kind: "tool", key: String(board.now()), title: "bash: ls", text: "" });
  pass(46);
  step();
  assert.equal(alarms(), 0);
  pass(11);
  assert.equal(alarms(), 1, "it went silent");
  const other = housed();
  const { id: next } = other.board.createTask(other.lead, { summary: "s", title: "Camera", body: "x", assignee: "dev-a" });
  other.board.update(other.a, { id: next, action: "claim" });
  other.pass(91);
  other.board.addOutput("dev-a", { kind: "tool", key: "k", title: "bash: ls", text: "" });
  other.board.raiseQuietTasks();
  assert.equal(other.board.history("#alerts").length, 0, "it works, so the leader hears nothing");
  assert.match(other.board.history(`task:${next.slice(2)}`).at(-1)!.text, /for 91 minutes without a save/);
});

test("only a new question in help wakes an agent, and only when it has no work", async () => {
  const { board, a, pass } = housed();
  const runs = runner({ lead: "busy", "dev-a": "busy" });
  pass(40);
  await wakeRound(board, runs, options);
  assert.deepEqual(runs.sent, []);
  board.post(a, { to: "general", text: "SQLite is nice" });
  pass(1);
  await wakeRound(board, runs, options);
  assert.deepEqual(runs.sent, [], "talk is no reason");
  board.post(a, { to: "help", text: "anyone know SQLite?" });
  pass(1);
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1);
  assert.match(runs.sent[0]!, /asks for help/);
});

test("a member without a VM is not woken", async () => {
  const { board, a, pass } = setup();
  const runs = runner();
  board.post(a, { to: "dev-b", text: "hi" });
  pass(5);
  await wakeRound(board, runs, options);
  assert.deepEqual(runs.sent, []);
  assert.equal(board.seat("dev-b").alert, null);
});

test("a link names the repository, and tasks take it from their goal", () => {
  for (const [link, repo, branch] of [
    ["https://github.com/me/game/tree/feature/cars", "https://github.com/me/game", "feature/cars"],
    ["https://gitlab.com/a/b/game/-/tree/dev", "https://gitlab.com/a/b/game", "dev"],
    ["https://github.com/me/game.git#dev", "https://github.com/me/game.git", "dev"],
    ["https://github.com/me/game", "https://github.com/me/game", null],
    ["git@github.com:me/game.git#dev", "git@github.com:me/game.git", "dev"],
  ] as const) assert.deepEqual(parseTarget(link), { repo, branch }, link);
  for (const link of ["ext::sh -c x", "--upload-pack=x", "http://x.test/a", "https://me:key@x.test/a", "file:///c/x", "https://x.test/a#-b", "https://x.test/a#a..b", "x"]) {
    assert.throws(() => parseTarget(link), /./, link);
  }
  const { board, lead } = setup();
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "x", target: "https://github.com/me/game/tree/main" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Car", body: "x" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Site", body: "x", target: "https://github.com/me/site#dev" });
  assert.deepEqual(board.showTask(2).target, { repo: "https://github.com/me/game", branch: "main", upstream: null });
  assert.equal(board.showTask(3).target!.branch, "dev");
  assert.equal(board.editTask(lead, { id: "T-3", target: "" }).target!.branch, "main");
});

test("each agent gets its own clone, and keeps its branches in it", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-comms-home-"));
  const repo = join(home, "game");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "start");
  const target = { repo, branch: null, upstream: null };
  const first = await clone(target, "dev-a", home);
  assert.deepEqual([first.folder, first.already_there], [join(home, "src", "game"), false]);
  git("-C", first.folder, "switch", "-q", "-c", "wheels");
  assert.equal((await clone(target, "dev-a", home)).already_there, true);
  assert.equal(git("-C", first.folder, "branch", "--show-current"), "wheels");
  const original = join(home, "original");
  git("clone", "-q", repo, original);
  for (let round = 0; round < 2; round++) await clone({ ...target, upstream: { repo: original, branch: null } }, "dev-a", home);
  assert.equal(git("-C", first.folder, "remote", "get-url", "upstream"), original);
  assert.match(git("-C", first.folder, "branch", "--remotes"), /upstream\/main/);
  assert.equal((await clone(target, "dev-b", home)).folder, join(home, "src", "game-dev-b"));
  await assert.rejects(clone({ ...target, repo: join(home, "none") }, "dev-a", home), /git failed/);
  const moved = await clone(target, "dev-a", home, "shop");
  assert.deepEqual([moved.folder, moved.already_there], [join(home, "src", "shop"), true]);
  assert.equal(git("-C", moved.folder, "branch", "--show-current"), "wheels", "it moved with all its work");
  // Its agent may have started in the folder of the project before the code was there.
  mkdirSync(join(home, "src", "cars"));
  assert.deepEqual((({ folder, already_there }) => [folder, already_there])(await clone(target, "dev-c", home, "cars")), [join(home, "src", "cars"), false]);
  rmSync(home, { recursive: true, force: true });
});

test("work in a fork goes to the upstream repository", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("pr-1", "pr");
  const [fork, original] = ["https://github.com/me/game", "https://github.com/them/game"];
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "x", target: fork, upstream: `${original}/tree/dev` });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Car", body: "x" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Site", body: "x", target: "https://github.com/me/site" });
  assert.deepEqual(board.showTask(2).target, { repo: fork, branch: null, upstream: { repo: original, branch: "dev" } });
  assert.equal(board.showTask(3).target!.upstream, null);
  assert.throws(() => board.editTask(lead, { id: "T-2", upstream: "ext::x" }), /./);
  board.update(a, { id: "T-2", action: "claim" });
  board.save(a, { id: "T-2", done: "x", next: "y", branch: "car" });
  assert.throws(() => board.update(a, { id: "T-2", action: "submit", note: "ok" }), /must be on GitHub first/);
  board.update(a, { id: "T-2", action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], pushed: true });
  board.update(lead, { id: "T-2", action: "approve", note: "ok" });
  assert.match(board.inbox(pr).messages.at(-1)!.text, /goes to https:\/\/github\.com\/them\/game, dev/);
});

test("what goes online when it is merged waits for the leader", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("pr-1", "pr");
  const link = "https://github.com/me/site/pull/1";
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  const project = board.saveProject(LEADER, { name: "Site", target: "https://github.com/me/site", live: true });
  assert.equal(board.projects()[0]!.live, true);
  assert.throws(() => board.saveProject(lead, { id: project.id, live: false }), /leader/);
  board.createTask(LEADER, { kind: "goal", title: "Site", body: "x", project: project.id });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Page", body: "x" });
  const go = (actor: Actor, action: string, more = {}) => board.update(actor, { id: "T-2", action, note: "tried it", ...more });
  const handIn = () => {
    board.save(a, { id: "T-2", done: "x", next: "y", branch: "page" });
    go(a, "submit", { odd: "nothing", decided: ["nothing"], pushed: true });
  };
  go(a, "claim");
  handIn();
  assert.match(told(pr), /Do not merge it/);
  assert.throws(() => go(pr, "approve", { link }), /last task of T-1.*--compared/);
  assert.throws(() => go(pr, "approve", { link, compared: "The page is there, and a stranger would call it a page." }), /--changes/);
  assert.throws(() => go(pr, "done", { link }), /dev-a merges T-2/);
  assert.throws(() => go(LEADER, "publish"), /does not wait/);
  assert.equal(go(pr, "approve", { link, changes: "a new page", compared: "The page is there, and a stranger would call it a page." }).to_publish, true);
  assert.match(told(pr), /do not merge T-2/);
  assert.match(texts(board.read(LEADER, { id: "task:2" }).messages!).join("\n"), /ready to go online/);
  board.remindMerges();
  assert.doesNotMatch(told(pr), /merge/i);
  assert.throws(() => go(a, "done"), /has not said yes/);
  assert.throws(() => go(lead, "done"), /has not said yes/);
  assert.throws(() => go(pr, "publish"), /leader/);
  // Sent back, it needs a new yes.
  assert.equal(go(LEADER, "publish").to_publish, false);
  assert.match(told(a), /says yes to T-2: put it online now\. Merge it: merge T-2/, "who made it merges it");
  go(LEADER, "reject");
  if (board.showTask(2).status === "open") go(a, "claim");
  handIn();
  assert.throws(() => go(pr, "done", { link }), /dev-a merges T-2/);
  go(pr, "approve", { link, changes: "a better page", compared: "The page is there, and a stranger would call it a page." });
  go(LEADER, "publish");
  assert.throws(() => go(a, "done", { note: "" }), /where it is online/);
  assert.equal(go(a, "done").status, "done");
});

test("a project says how to try its work and how to publish it", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("pr-1", "pr");
  const link = "https://github.com/me/site/pull/1";
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  const project = board.saveProject(LEADER, { name: "Site", target: "https://github.com/me/site", live: true, preview: "Push it to the branch preview.", publish: "Merge it, then make a release." });
  assert.throws(() => board.saveProject(lead, { id: project.id, publish: "Just merge." }), /leader/);
  board.createTask(LEADER, { kind: "goal", title: "Site", body: "x", project: project.id });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Page", body: "x" });
  const go = (actor: Actor, action: string, more = {}) => board.update(actor, { id: "T-2", action, note: "tried it", ...more });
  go(a, "claim");
  board.save(a, { id: "T-2", done: "x", next: "y", branch: "page" });
  go(a, "submit", { odd: "nothing", decided: ["nothing"], pushed: true });
  const asked = told(pr);
  assert.match(asked, /--preview URL/);
  assert.match(asked, /Push it to the branch preview\./);
  assert.doesNotMatch(asked, /make a release/);
  assert.throws(() => go(pr, "approve", { link, changes: "a page", compared: "The page is there, and a stranger would call it a page." }), /--preview URL/);
  assert.throws(() => go(pr, "approve", { link, changes: "a page", preview: "javascript:alert(1)", compared: "The page is there, and a stranger would call it a page." }), /https/);
  assert.equal(go(pr, "approve", { link, changes: "a page", preview: "https://example.test/preview/", compared: "The page is there, and a stranger would call it a page." }).preview, "https://example.test/preview/");
  assert.match(texts(board.read(LEADER, { id: "task:2" }).messages!).join("\n"), /Try it: https:\/\/example\.test\/preview\/[^]*What is new: a page/);
  go(LEADER, "publish");
  assert.match(told(a), /Merge it, then make a release\./);
});

test("a key in the work stops it, and one of the team also reaches the leader", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { summary: "s", title: "Page", body: "x" });
  const leak = (ours: boolean) => ({ leaks: [{ what: "a GitHub key", file: "x.js", commit: "abc1234", ours }] });
  const alerts = () => texts(board.read(LEADER, { id: "task:1" }).messages!).filter((t) => /A key of your team/.test(t)).length;
  const input = { id: "T-1", action: "submit" };
  assert.throws(() => board.noteLeaks(a, input, leak(false)), /Not handed on.*x\.js \(commit abc1234\)/);
  board.noteLeaks(a, { ...input, not_secret: "an example from the manual" }, leak(false));
  assert.match(board.showTask(1).leaks, /an example from the manual/);
  assert.equal(alerts(), 0);
  for (let i = 0; i < 2; i++) assert.throws(() => board.noteLeaks(a, { ...input, not_secret: "really" }, leak(true)), /Not handed on/);
  assert.equal(alerts(), 1);
  board.noteLeaks(a, input, { leaks: [], missed: "GitHub did not answer" });
  assert.match(board.showTask(1).leaks, /Not searched/);
});

test("a branch shows on the board as soon as it is saved", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { summary: "s", title: "Car", body: "x" });
  board.update(a, { id: "T-1", action: "claim" });
  assert.throws(() => board.save(a, { id: "T-1", done: "x", next: "y", branch: "-x" }), /not a branch name/);
  board.save(a, { id: "T-1", done: "x", next: "y", branch: "wheels" });
  board.save(a, { id: "T-1", done: "x", next: "y" });
  assert.equal(board.update(a, { id: "T-1", action: "submit", note: "ok", commit: "abc" }).branch, "wheels");
});

const bytes = (value: string) => Buffer.from(value).toString("base64");

test("each level is closed by the one who set it", () => {
  const { board, lead, a, b } = setup();
  assert.throws(() => board.createTask(lead, { summary: "s", kind: "goal", title: "Game", body: "x" }), /Only the leader/);
  board.createTask(LEADER, { kind: "goal", title: "Create a racing game", body: "x" });
  assert.equal(board.waiting("lead"), 1);
  assert.throws(() => board.update(a, { id: "T-1", action: "claim" }), /is a goal/);
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Create a car", body: "x", steps: ["add wheels"], assignee: "dev-a" });
  board.update(a, { id: "T-2", action: "claim" });
  const { step } = board.addStep(a, { id: "T-2", title: "add doors" });
  assert.throws(() => board.addStep(b, { id: "T-2", title: "x" }), /Only the coordinator/);
  assert.throws(() => board.tick(b, { id: step }), /Only the coordinator/);
  board.save(a, { id: "T-2", done: "x", next: "y" });
  board.tick(a, { id: step });
  assert.throws(() => board.update(a, { id: "T-2", action: "submit", note: "ok" }), /S-1 add wheels/);
  board.tick(a, { id: "S-1" });
  board.update(a, { id: "T-2", action: "submit", note: "ok" });
  assert.throws(() => board.tick(a, { id: step, done: false }), /submitted/);
  assert.throws(() => board.update(lead, { id: "T-1", action: "submit", note: "all" }), /T-2/);
  assert.throws(() => board.update(lead, { id: "T-2", action: "done" }), /without a review/);
  assert.equal(board.update(lead, { id: "T-2", action: "done", note: "I read it" }).status, "done");
  assert.throws(() => board.update(lead, { id: "T-1", action: "done" }), /Only the leader/);
  assert.throws(() => board.update(lead, { id: "T-1", action: "cancel" }), /Only the leader/);
  board.update(lead, { id: "T-1", action: "submit", note: "drives", short: "nothing" });
  assert.match(board.notifications()[0]!.text, /T-1 looks reached/);
  board.update(LEADER, { id: "T-1", action: "reject", note: "no sound" });
  assert.equal(board.update(LEADER, { id: "T-1", action: "done" }).status, "done");
  assert.throws(() => board.createTask(lead, { summary: "s", goal: "T-1", title: "x", body: "x" }), /goal T-1 is done/);
});

test("the coordinator cannot close its own unreviewed work or that of the leader", () => {
  const { board, lead } = setup();
  board.createTask(lead, { summary: "s", title: "own", body: "x" });
  board.createTask(LEADER, { title: "his", body: "x" });
  board.update(lead, { id: "T-1", action: "claim" });
  board.save(lead, { id: "T-1", done: "x", next: "y" });
  board.update(lead, { id: "T-1", action: "submit", note: "ok", short: "nothing" });
  assert.throws(() => board.update(lead, { id: "T-1", action: "done", note: "ok" }), /approved first/);
  assert.throws(() => board.update(lead, { id: "T-2", action: "done", note: "ok" }), /approved first/);
});

test("a task can be edited, but not into a circle or onto other work", () => {
  const { board, lead, a, b } = setup();
  board.createTask(lead, { summary: "s", title: "one", body: "x", paths: ["src/a"] });
  board.createTask(lead, { summary: "s", title: "two", body: "x", paths: ["src/b"], depends_on: ["T-1"] });
  board.createTask(lead, { summary: "s", title: "three", body: "x", paths: ["src/c"] });
  assert.throws(() => board.editTask(lead, { id: "T-1", depends_on: ["T-2"] }), /wait for each other/);
  assert.throws(() => board.editTask(a, { id: "T-1", title: "x" }), /Only the coordinator/);
  board.update(a, { id: "T-1", action: "claim" });
  board.update(b, { id: "T-3", action: "claim" });
  assert.throws(() => board.editTask(lead, { id: "T-3", paths: ["src/a/x.ts"] }), /T-1 \(dev-a\)/);
  const edited = board.editTask(lead, { id: "T-1", title: "new", checks: "tests pass" });
  assert.deepEqual([edited.title, edited.body, edited.checks, edited.status], ["new", "x", "tests pass", "claimed"]);
  assert.match(board.inbox(a).messages.at(-1)!.text, /The title: new \(was one\)\.\nDone when: Added: "tests pass"\./);
});

test("shared files have a place, a history and an owner", () => {
  const { board, lead, a, b } = setup();
  const save = (who: Actor, path: string, value: string, base?: number) => board.saveFile(who, { path, base64: bytes(value), base });
  for (const path of ["../x", "a/../b", "/", "a//b", "c:/x", "nul.txt", "a/b.", "x".repeat(101)]) {
    assert.throws(() => save(LEADER, path, "x"), /Use a path/, path);
  }
  save(lead, "design/colours.md", "red");
  assert.throws(() => save(a, "design/colours.md", "blue", 1), /You can write in agents\/dev-a/);
  assert.throws(() => save(a, "everyone/bin/tool", "x"), /You can write/);
  assert.equal(save(a, "~/notes.md", "hi").path, "agents/dev-a/notes.md");
  assert.throws(() => save(b, "agents/dev-a/notes.md", "x", 1), /You can write/);
  assert.throws(() => save(lead, "design/colours.md", "blue"), /already exists/);
  assert.throws(() => save(lead, "design/colours.md/x", "blue"), /in the way/);
  assert.equal(save(LEADER, "Design/Colours.md", "blue", 1).version, 2);
  assert.throws(() => save(lead, "design/colours.md", "green", 1), /version 2 by leader/);
  assert.equal(board.readFile({ path: "design/colours.md", version: 1 }).base64, bytes("red"));
  board.inbox(a);
  save(lead, "everyone/AGENTS.md", "Never push to main.", 1);
  assert.equal(board.briefing("dev-a").rules_for_everyone, "Never push to main.");
  assert.match(board.inbox(a).messages[0]!.text, /rules for everyone changed/);
});

test("a folder serves many tasks, and stays attached when it moves", () => {
  const { board, lead, a } = setup();
  const put = (path: string) => board.saveFile(lead, { path, base64: bytes(path) });
  put("art/car.txt");
  put("art/road.txt");
  put("goal.txt");
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "x", attach: ["goal.txt"] });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Car", body: "x", attach: ["art"] });
  board.createTask(lead, { summary: "s", title: "Road", body: "x", attach: ["art/road.txt"] });
  assert.throws(() => board.attach(a, { id: "T-2", path: "goal.txt" }), /Only the coordinator/);
  assert.throws(() => board.attach(lead, { id: "T-2", path: "nothing" }), /no file/);
  board.moveFile(LEADER, { path: "art", to: "assets/art" });
  assert.throws(() => board.moveFile(LEADER, { path: "assets", to: "assets/x" }), /into itself/);
  assert.throws(() => board.moveFile(a, { path: "goal.txt", to: "agents/dev-a/goal.txt" }), /You can write/);
  const names = (what?: string) => board.pull(a, { what }).files.map((f) => f.path);
  const always = ["everyone/AGENTS.md", "everyone/packages.md"];
  assert.deepEqual(names(), always);
  assert.deepEqual(names("T-2"), ["assets/art/car.txt", "assets/art/road.txt", ...always, "goal.txt"]);
  assert.deepEqual(names("T-3"), ["assets/art/road.txt", ...always]);
  board.update(a, { id: "T-3", action: "claim" });
  board.saveFile(a, { path: "tasks/T-3/result.txt", base64: bytes("x") });
  assert.throws(() => board.saveFile(a, { path: "tasks/T-2/result.txt", base64: bytes("x") }), /You can write/);
  assert.ok(names().includes("tasks/T-3/result.txt"));
  board.deleteFile(LEADER, { path: "assets" });
  assert.deepEqual(board.showTask(2).attached, []);
});

test("a database from before goals and files is upgraded and keeps its data", () => {
  const folder = mkdtempSync(join(tmpdir(), "agent-comms-db-"));
  const file = join(folder, "board.sqlite");
  const old = new DatabaseSync(file);
  old.exec(UPGRADES[0]!);
  old.exec(`PRAGMA user_version = 1;
    INSERT INTO tasks (title, body, created_by, created_at, updated_at) VALUES ('Old', 'x', 'leader', 1, 1);
    INSERT INTO seats (name, role, created_at) VALUES ('pr-1', 'pr', 1);
    INSERT INTO settings VALUES ('role:pr', 'Be kind.')`);
  old.close();
  for (let round = 0; round < 2; round++) {
    const db = openDatabase(file);
    const board = new Board(db);
    assert.deepEqual([board.showTask(1).title, board.showTask(1).kind, board.files().length], ["Old", "task", 2]);
    assert.deepEqual([board.seat("pr-1").role_name, board.briefing("pr-1").role_instructions!.split("\n\n## ")[0]], ["Reviewer", "Be kind."]);
    db.close();
  }
  rmSync(folder, { recursive: true, force: true });
});

test("a role can be copied, changed, restored and deleted", () => {
  const { board, lead, a } = setup();
  assert.throws(() => board.copyRole(lead, { name: "x", from: "dev" }), /Only the leader/);
  const mine = board.copyRole(LEADER, { name: "Team coord", from: "coordinator" });
  assert.deepEqual([mine.kind, mine.builtin, mine.text], ["coordinator", false, board.roles()[0]!.text]);
  for (const name of ["team COORD", "Dev", "pr", "7"]) assert.throws(() => board.copyRole(LEADER, { name, from: "dev" }), /Another role/);
  board.editRole(LEADER, { id: mine.id, name: "Squad lead", text: "You are {name} and report to {boss}. Team: {team}." });
  assert.throws(() => board.editRole(LEADER, { id: mine.id, restore: true }), /built-in/);
  board.openSeat(LEADER, { name: "red", role: "squad lead", reports_to: "lead" });
  board.openSeat(LEADER, { name: "red-1", reports_to: "red" });
  assert.match(board.briefing("red").role_instructions!, /^You are red and report to lead\. Team: red-1\.\n\n## /);
  assert.throws(() => board.deleteRole(LEADER, { id: mine.id }), /red still has/);
  assert.throws(() => board.deleteRole(LEADER, { id: "dev" }), /built-in/);
  board.inbox(a);
  board.editRole(LEADER, { id: "dev", text: "Short." });
  assert.equal(board.roles()[1]!.changed, true);
  assert.match(texts(board.inbox(a).messages).at(-1)!, /Run: me/);
  assert.match(board.briefing("dev-a").role_instructions!, /^Short\.\n\n## /);
  board.editRole(LEADER, { id: "dev", restore: true });
  assert.match(board.briefing("dev-a").role_instructions!, /You are dev-a, a developer\. You report to lead/);
  assert.equal(board.roles()[1]!.changed, false);
});

test("a team coordinator directs its own team only, and hears only about it", () => {
  const { board, enter, lead, a } = setup();
  const red = enter("red", "coordinator");
  board.placeSeat(LEADER, { name: "red", reports_to: "lead" });
  const { code } = board.openSeat(red, { name: "red-1" });
  const dev = board.login(board.join({ code }).token);
  assert.equal(board.seat("red-1").reports_to, "red");
  assert.throws(() => board.setDuty(red, { seat: "dev-a", duty: "off" }), /not in your team/);
  assert.throws(() => board.openSeat(red, { name: "dev-a" }), /not in your team/);
  assert.throws(() => board.openSeat(red, { name: "new", reports_to: "lead" }), /not in your team/);
  assert.throws(() => board.placeSeat(LEADER, { name: "lead", reports_to: "red" }), /in the team of lead/);
  assert.throws(() => board.placeSeat(LEADER, { name: "red", role: "dev" }), /still reports to red/);
  assert.throws(() => board.placeSeat(LEADER, { name: "red-1", reports_to: "dev-a" }), /not a coordinator/);
  board.createTask(lead, { summary: "s", title: "Other", body: "x", assignee: "dev-a" });
  board.createTask(red, { summary: "s", title: "Ours", body: "x", assignee: "red-1" });
  assert.throws(() => board.createTask(red, { summary: "s", title: "x", body: "x", assignee: "dev-a" }), /not in your team/);
  assert.throws(() => board.update(red, { id: "T-1", action: "cancel" }), /another team/);
  for (const who of [lead, red]) while (board.inbox(who).messages.length);
  board.update(dev, { id: "T-2", action: "claim", note: "I start with the door." });
  assert.deepEqual([board.waiting("red"), board.waiting("lead")], [1, 0]);
  board.update(a, { id: "T-1", action: "claim", note: "I start with the roof." });
  assert.deepEqual([board.waiting("red"), board.waiting("lead")], [1, 1]);
  board.raise("red-1", "it is stuck", "Look.");
  assert.deepEqual([board.waiting("red"), board.waiting("lead")], [2, 1]);
  assert.equal(board.setDuty(lead, { seat: "red-1", duty: "off" }).duty, "off");
  assert.equal(board.openSeat(lead, { name: "red" }).replaced, true);
});

test("a member's own key goes before that of its role, and that before everyone's", () => {
  const { board, a, lead } = setup();
  const add = (name: string, kind = "github") => board.saveKey(LEADER, { name, kind, sealed: `sealed ${name}` }).id;
  const [all, dev, own, mistral] = [add("all"), add("dev"), add("own"), add("m", "mistral")];
  const role = board.seat("dev-a").role_id;
  const use = (scope: string, target: unknown, key: unknown, kind = "github") => board.useKey(LEADER, { scope, target, kind, key });
  const github = () => board.sealedKeys("dev-a").github;
  assert.equal(github(), null);
  use("everyone", "", all);
  assert.equal(github(), "sealed all");
  use("role", role, dev);
  assert.equal(github(), "sealed dev");
  assert.equal(board.sealedKeys("lead").github, "sealed all");
  use("seat", "dev-a", own);
  assert.equal(github(), "sealed own");
  use("seat", "dev-a", "none");
  assert.equal(github(), null);
  use("seat", "dev-a", "");
  assert.equal(github(), "sealed dev");
  board.saveKey(LEADER, { id: dev, kind: "github", sealed: "new" });
  assert.equal(github(), "new");
  board.deleteKey(LEADER, { id: dev });
  assert.equal(github(), "sealed all");
  assert.equal(board.sealedKeys("dev-a").mistral, null);
  assert.throws(() => use("everyone", "", mistral), /mistral key/);
  for (const who of [a, lead]) {
    assert.throws(() => board.saveKey(who, { name: "x", kind: "github", sealed: "x" }), /Only the leader/);
    assert.throws(() => board.useKey(who, { scope: "everyone", kind: "github", key: own }), /Only the leader/);
    assert.throws(() => board.deleteKey(who, { id: own }), /Only the leader/);
  }
  assert.ok(!JSON.stringify([board.keys(), board.events()]).includes("sealed"));
});

test("only something that looks like a key is accepted", () => {
  const good = `github_pat_${"a".repeat(40)}`;
  assert.equal(keyValue("github", ` ${good}\n`), good);
  assert.throws(() => keyValue("mistral", good), /GitHub key/);
  assert.throws(() => keyValue("github", "x".repeat(32)), /starts with/);
  assert.throws(() => keyValue("mistral", `${"x".repeat(32)}\nPATH=/tmp`), /look like a key/);
  assert.throws(() => keyValue("other", good), /for GitHub or/);
});

test("keys land in the VM's own files and leave them again", () => {
  const home = mkdtempSync(join(tmpdir(), "agent-comms-vm-"));
  const read = (...path: string[]) => readFileSync(join(home, ...path), "utf8");
  try {
    mkdirSync(join(home, ".vibe"));
    writeFileSync(join(home, ".vibe", ".env"), "OTHER=1\nMISTRAL_API_KEY=old\n");
    applyKeys({ member: "dev-a", github: "g", mistral: "m", files: { "AGENTS.md": "Hello", "projects/shop/project.md": "Cars" } }, home);
    assert.deepEqual([read("src", "AGENTS.md"), read("src", "projects", "shop", "project.md")], ["Hello", "Cars"]);
    assert.equal(read(".agent-comms", "github"), "g");
    assert.equal(read(".vibe", ".env"), "OTHER=1\nMISTRAL_API_KEY=m\n");
    assert.match(read(".agent-comms", "gitconfig"), /name = dev-a\n\temail = dev-a@agents\.invalid[^]*proactiveAuth/);
    applyKeys({ member: null, github: null, mistral: null }, home);
    assert.equal(read(".vibe", ".env"), "OTHER=1\n");
    assert.equal(existsSync(join(home, ".agent-comms", "github")), false);
    assert.doesNotMatch(read(".agent-comms", "gitconfig"), /name|proactiveAuth/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a member of a VM is only itself there", async () => {
  const { board, a, lead } = setup();
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  assert.throws(() => board.addVm(LEADER, { name: "agent-2", address: "192.168.1.1" }), /address/);
  assert.throws(() => board.addVm(LEADER, { name: "agent-2", address: "10.87.0.11" }), /already/);
  assert.throws(() => board.setVm(lead, { seat: "dev-a", vm: "agent-1" }), /Only the leader/);
  const moved = board.setVm(LEADER, { seat: a.name, vm: "agent-1" }) as { code: string };
  assert.equal(board.seat("dev-a").thread_id, null);
  assert.throws(() => board.setVm(LEADER, { seat: "dev-b", vm: "agent-1" }), /already used by dev-a/);
  assert.throws(() => board.join({ code: moved.code }), /belongs in the VM/);
  const { token } = board.join({ code: moved.code, thread: "t" }, "agent-1");
  assert.throws(() => board.login(token), /belongs in the VM/);
  assert.throws(() => board.login(token, "agent-2"), /belongs in the VM/);
  assert.equal(board.login(token, "agent-1").name, "dev-a");
  const { code } = board.openSeat(LEADER, { name: "dev-b" });
  assert.throws(() => board.join({ code }, "agent-1"), /does not belong/);
});

test("an agent in a VM is woken there, and only while the VM answers", async () => {
  const { board, a, pass } = setup();
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  const { code } = board.setVm(LEADER, { seat: a.name, vm: "agent-1" }) as { code: string };
  board.join({ code, thread: "t" }, "agent-1");
  board.post(LEADER, { to: "dev-a", text: "hi" });
  const sent: string[] = [];
  const runner = { state: async () => "idle" as const, send: async (_: string, words: string) => void sent.push(words) };
  const round = () => wakeRound(board, runner, { browseMinutes: 0, cli: "C:/cli.ts" });
  pass(1);
  await round();
  assert.equal(sent.length, 0);
  pass(10);
  await round();
  assert.equal(sent.length, 0);
  board.noteVm("agent-1", "ready");
  pass(2);
  await round();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Run: board inbox/);
});

test("an agent in a VM without a task gets no note about its duty", () => {
  const { board, a } = setup();
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.setVm(LEADER, { seat: a.name, vm: "agent-1" });
  board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
  board.setDuty(LEADER, { seat: "dev-a", duty: "on" });
  assert.equal(board.waiting("dev-a"), 0);
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  assert.equal(board.history("dm:dev-b+leader").at(-1)!.from, "board");
});

test("the activity of a member holds what it did and what was done to it", () => {
  const { board, a } = setup();
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  board.post(a, { to: "general", text: "hi" });
  board.inbox(a);
  const { id } = board.createTask(LEADER, { title: "Wheels", body: "Round", assignee: "dev-a" }) as { id: string };
  const kinds = board.eventsOf({ seat: "dev-a" }).map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === "message").length, 1);
  assert.ok(!kinds.includes("inbox") && !kinds.includes("seat.duty"));
  assert.equal(id.slice(0, 2), "T-");
  assert.equal(board.eventsOf({ seat: "dev-b" })[0]!.kind, "seat.duty");
});
test("news goes to its own channel, from the board, and only leads write there", () => {
  const { board, a: dev } = setup();
  const { version } = board.files().find((f) => f.path === "everyone/AGENTS.md")!;
  board.saveFile(LEADER, { path: "everyone/AGENTS.md", base64: Buffer.from("New.").toString("base64"), base: version });
  const [news] = board.history("#announcements");
  assert.match(news!.text, /The rules for everyone changed/);
  assert.equal(news!.from, "board");
  assert.throws(() => board.post(dev, { to: "announcements", text: "Hi" }), /not write there/);
  board.post(LEADER, { to: "all", text: "Hello" });
  assert.equal(board.history("#announcements").length, 2);
});
test("a VM keeps its design, and a deleted one leaves its member on the team", () => {
  const { board } = setup();
  const small = { processors: 2, memory: 4, dynamic: false, disk: 60, programs: ["docker"] };
  board.setUsualDesign(LEADER, small);
  assert.deepEqual(board.usualDesign(), small);
  assert.match(board.nameForVm(undefined), /^agent-[a-z2-9]{5}$/);
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11", design: small });
  assert.equal(board.vms()[0]!.memory, 4);
  assert.equal(board.vms()[0]!.dynamic, false);
  assert.deepEqual(board.vms()[0]!.programs, ["docker"]);
  assert.throws(() => board.nameForVm("agent-1"), /already/);
  assert.throws(() => board.nameForVm("Bad name"), /small letter/);
  board.renameVm(LEADER, { name: "agent-1", label: "Big one" });
  assert.equal(board.vms()[0]!.label, "Big one");
  assert.throws(() => board.renameVm(LEADER, { name: "agent-1", label: " " }));
  board.noteVm("agent-1", "ready");
  board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" });
  board.removeVm(LEADER, "agent-1");
  assert.equal(board.vms().length, 0);
  assert.equal(board.seat("dev-a").vm, null);
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  assert.equal(board.isFresh(board.vms()[0]!), true);
});
test("the leader decides who reads and writes in a channel", () => {
  const { board, lead, a, b } = setup();
  board.addChannel(LEADER, { name: "plans" });
  board.editChannel(LEADER, { name: "plans", writers: ["coordinators"], readers: ["dev-a"] });
  const { id, told } = board.post(LEADER, { to: "plans", text: "Secret @dev-a @dev-b" });
  assert.deepEqual(told.sort(), ["dev-a", "lead"]);
  assert.equal(board.read(a, { id: "plans" }).messages!.length, 1);
  assert.throws(() => board.post(a, { to: "plans", text: "Hi" }), /not write there/);
  assert.throws(() => board.post(a, { to: id, text: "Hi" }), /not write there/);
  board.post(lead, { to: "plans", text: "Secret too" });
  for (const look of [() => board.read(b, { id: "plans" }), () => board.read(b, { id: "#plans" }), () => board.read(b, { id }), () => board.post(b, { to: id, text: "x" })]) assert.throws(look, /may not read/);
  assert.equal(board.search(b, { text: "Secret" }).messages.length, 0);
  assert.equal(board.search(a, { text: "Secret" }).messages.length, 2);
  assert.throws(() => board.editChannel(lead, { name: "plans", readers: ["everyone"] }));
  assert.throws(() => board.editChannel(LEADER, { name: "plans", readers: ["nobody"] }));
  board.addChannel(lead, { name: "plans", topic: "Later" });
  assert.deepEqual(board.channels().find((c) => c.name === "plans")!.readers, ["dev-a"]);
});
test("a task gets its repository, background and files from its project", () => {
  const { board, lead, a } = setup();
  const game = board.saveProject(LEADER, { name: "Racing game", about: "Cars.", target: "https://github.com/me/game" });
  assert.throws(() => board.saveProject(lead, { name: "Mine" }), /leader/);
  assert.throws(() => board.saveProject(LEADER, { name: "racing GAME" }), /already/);
  board.saveFile(LEADER, { path: `${game.files}/map.md`, base64: Buffer.from("x").toString("base64") });
  const goal = board.createTask(LEADER, { kind: "goal", title: "Race", body: "b", project: "P-1" });
  const task = board.createTask(lead, { summary: "s", title: "Car", body: "b", goal: goal.id, assignee: "dev-a" });
  assert.equal(task.target!.repo, "https://github.com/me/game");
  assert.equal(task.project!.name, "Racing game");
  assert.equal(board.createTask(lead, { summary: "s", title: "Own", body: "b", project: "racing game", target: "https://github.com/me/other" }).target!.repo, "https://github.com/me/other");
  board.update(a, { id: task.id, action: "claim" });
  assert.equal(board.briefing("dev-a").current_task!.project!.about, "Cars.");
  assert.ok(board.pull(a, {}).files.some((f) => f.path === "projects/racing-game/map.md"));
  board.saveProject(lead, { id: "P-1", target: "https://github.com/me/new" });
  assert.equal(board.showTask(2).target!.repo, "https://github.com/me/new");
  assert.throws(() => board.saveProject(LEADER, { id: "P-1", closed: true }), /open goals/);
});
test("a pull brings the newer version of what an agent already holds, also without a task", () => {
  const { board, lead, a } = setup();
  const save = (text: string, base?: number) => board.saveFile(lead, { path: "projects/game/plan.md", base, base64: Buffer.from(text).toString("base64") });
  save("one");
  const got = (have: Record<string, number>, what?: string) => board.pull(a, { have, what }).files.filter((f) => f.path === "projects/game/plan.md").map((f) => f.version);
  assert.deepEqual(got({}), []);
  assert.deepEqual(got({ "projects/game/plan.md": 1 }), []);
  save("two", 1);
  assert.deepEqual(got({ "projects/game/plan.md": 1 }), [2]);
  assert.deepEqual(got({}), []);
});
test("one agent tries a setup first, and the others follow when it works", () => {
  const { board, lead, a, b, pass } = housed();
  assert.throws(() => board.saveSetup(lead, { name: "X", text: "y" }), /leader/);
  const { id } = board.saveSetup(LEADER, { name: "Graph", text: "Install graph. Ask me how to use it.", rule: "Ask graph first." });
  const states = () => board.setups()[0]!.vms.map((v) => v.state).sort();
  const people = { lead, "dev-a": a, "dev-b": b } as Record<string, Actor>;
  const who = () => people[board.setups()[0]!.vms.find((v) => v.state === "asked")!.seat!]!;
  assert.throws(() => board.reportSetup(a, { id, done: "ok" }), /did not ask/);
  board.askToSetUp();
  board.askToSetUp();
  assert.deepEqual(states(), ["asked", "waits", "waits"]);
  const first = who();
  assert.ok(texts(board.inbox(first).messages).some((t) => t.includes("Install graph")));
  board.reportSetup(first, { id, failed: "First or as needed? I would choose first." });
  board.askToSetUp();
  assert.deepEqual(states(), ["failed", "waits", "waits"]);
  // Other words make a new version, and that is tried again. Another rule does not.
  assert.equal(board.saveSetup(LEADER, { id, name: "Graph", text: "Install graph. Use it first.", rule: "Ask graph first." }).again, true);
  board.askToSetUp();
  assert.deepEqual(states(), ["asked", "waits", "waits"]);
  const again = who();
  assert.ok(texts(board.inbox(again).messages).some((t) => t.includes("Use it first.")));
  assert.doesNotMatch(board.guide(again.name)["AGENTS.md"]!, /Ask graph first/);
  board.reportSetup(again, { id, done: "It answers" });
  assert.match(board.guide(again.name)["AGENTS.md"]!, /Ask graph first/);
  for (const actor of Object.values(people)) board.inbox(actor);
  board.askToSetUp();
  assert.deepEqual(states(), ["asked", "asked", "done"]);
  // The others hear how the first one did it, so that all VMs are the same.
  for (const other of Object.values(people).filter((p) => p !== again)) assert.ok(texts(board.inbox(other).messages).some((m) => m.includes("It answers") && m.includes("the same version")));
  pass(60);
  board.askToSetUp();
  assert.deepEqual(states(), ["done", "failed", "failed"]);
  board.retrySetup(LEADER, { id });
  assert.deepEqual(states(), ["done", "waits", "waits"]);
  board.deleteSetup(LEADER, { id });
  assert.deepEqual(board.setups(), []);
});
test("every VM tries an MCP server before its agent gets it", () => {
  const { board, lead } = housed();
  const add = { name: "graph", run: "graph mcp", rule: "Ask graph first." };
  assert.throws(() => board.saveMcp(lead, add), /leader/);
  assert.throws(() => board.saveMcp(LEADER, { ...add, name: "My graph" }), /small letters/);
  const { id } = board.saveMcp(LEADER, add);
  assert.throws(() => board.saveMcp(LEADER, add), /already/);
  const states = () => board.mcp()[0]!.vms.map((v) => v.state);
  const guide = () => board.guide("lead")["AGENTS.md"]!;
  const first = board.startMcp("agent-1")!;
  assert.equal(board.startMcp("agent-1"), null);
  assert.deepEqual([states(), board.mcpFor("agent-1").length], [["busy", "waits", "waits"], 0]);
  board.endMcp(first, "agent-1", null);
  board.endMcp(board.startMcp("agent-1")!, "agent-1", { ready: true, note: "8 tools" });
  board.endMcp(board.startMcp("agent-2")!, "agent-2", { ready: false, note: "no such program" });
  assert.deepEqual([states(), board.mcpFor("agent-1").length, board.mcpFor("agent-2").length], [["ready", "failed", "waits"], 1, 0]);
  assert.match(guide(), /Ask graph first/);
  board.retryMcp(LEADER, { id });
  assert.deepEqual(states(), ["ready", "waits", "waits"]);
  // An agent on another program may need something else.
  board.setProgram(LEADER, { seat: board.mcp()[0]!.vms[0]!.seat, program: "codex" });
  assert.deepEqual(states(), ["waits", "waits", "waits"]);
  board.endMcp(board.startMcp("agent-1")!, "agent-1", { ready: true, note: "8 tools" });
  // Another rule tries nothing again. Another command does.
  board.saveMcp(LEADER, { ...add, id, rule: "Ask it." });
  assert.deepEqual(states(), ["ready", "waits", "waits"]);
  board.saveMcp(LEADER, { ...add, id, run: "graph serve" });
  assert.deepEqual([states(), board.mcpFor("agent-1").length], [["waits", "waits", "waits"], 0]);
  // What was tried before the change says nothing about it now.
  board.endMcp(first, "agent-1", { ready: true, note: "old" });
  assert.deepEqual(states(), ["waits", "waits", "waits"]);
  board.deleteMcp(LEADER, { id });
  assert.deepEqual([board.mcp(), /Ask it/.test(guide())], [[], false]);
});
test("nobody waits for an answer that is already in the inbox", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { summary: "s", title: "Dates", body: "b", assignee: "dev-a" });
  board.inbox(a);
  board.update(a, { id: "T-1", action: "claim" });
  board.post(lead, { to: "T-1", text: "Show 90 days." });
  assert.throws(() => board.addNeed(a, { id: "T-1", title: "how many days" }), /Run inbox first/);
  board.inbox(a);
  assert.equal(board.addNeed(a, { id: "T-1", title: "something else" }).met, false);
});
test("after the review of the last task the coordinator is told to hand the goal in, not to try it again", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("rev", "pr");
  board.createTask(LEADER, { kind: "goal", title: "App", body: "b" });
  for (const title of ["One", "Two"]) board.createTask(lead, { summary: "s", title, body: "b", goal: "T-1", assignee: "dev-a" });
  const finish = (id: string) => {
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "all", next: "hand in" });
    board.update(a, { id, action: "submit", note: "ready", odd: "nothing", decided: ["nothing"] });
    board.update(pr, { id, action: "done", note: "used it" });
    return board.read(LEADER, { id }).messages!.at(-1)!.text;
  };
  assert.doesNotMatch(finish("T-2"), /last task/);
  assert.match(finish("T-3"), /last task of T-1.*submit T-1 now/s);
});
test("the agent, the coordinator and the leader can block a task, and say why", () => {
  const { board, enter, lead, a } = setup();
  const b = enter("dev-z");
  const first = board.createTask(lead, { summary: "s", title: "Car", body: "b", assignee: "dev-a" }).id;
  const run = (actor: Parameters<Board["update"]>[0], action: string, note?: string) => board.update(actor, { id: first, action, note, ...(action === "block" ? { as: "problem" } : {}) });
  assert.throws(() => run(lead, "block"), /why/);
  assert.throws(() => run(b, "block", "No"), /coordinator/);
  run(lead, "block", "No wheels yet");
  assert.deepEqual(board.showTask(1).blocked, { by: "lead", as: "problem", why: "No wheels yet" });
  assert.match(JSON.stringify(board.notifications()), /No wheels yet/);
  assert.equal(board.ready("dev-a"), undefined);
  assert.throws(() => run(a, "claim"), /lead blocked it: No wheels yet/);
  assert.throws(() => run(a, "unblock"), /coordinator/);
  run(LEADER, "unblock");
  run(a, "claim");
  run(a, "block", "No key");
  assert.deepEqual([board.showTask(1).status, board.showTask(1).blocked!.by], ["blocked", "dev-a"]);
  board.save(a, { id: first, done: "x", next: "y" });
  assert.deepEqual([board.showTask(1).status, board.showTask(1).blocked], ["claimed", null]);
  run(lead, "block", "Wait");
  board.save(a, { id: first, done: "x", next: "y" });
  assert.deepEqual([board.showTask(1).status, board.showTask(1).blocked!.by], ["blocked", "lead"]);
  assert.throws(() => run(a, "submit", "ok"), /lead blocked/);
  run(lead, "unblock");
  run(a, "submit", "ok");
  assert.equal(board.showTask(1).status, "submitted");
});
test("a renamed agent keeps its login, work, conversations and files", () => {
  const { board, lead, a } = setup();
  const task = board.createTask(lead, { summary: "s", title: "Car", body: "b", assignee: "dev-a" });
  board.update(a, { id: task.id, action: "claim" });
  board.post(LEADER, { to: "@dev-a", text: "Hi" });
  board.saveFile(a, { path: "agents/dev-a/memory.md", base64: Buffer.from("I know").toString("base64") });
  board.addOutput("dev-a", { kind: "agent", key: "a", text: "one" });
  board.addChannel(lead, { name: "plans", topic: "x" });
  board.editChannel(LEADER, { name: "plans", readers: ["dev-a"] });
  assert.throws(() => board.renameSeat(lead, { name: "dev-a", to: "ann" }), /Only the leader/);
  assert.throws(() => board.renameSeat(LEADER, { name: "dev-a", to: "lead" }), /already/);
  for (const to of ["leader", "Two words", "general", ""]) assert.throws(() => board.renameSeat(LEADER, { name: "dev-a", to }));
  assert.throws(() => board.setPicture(lead, { name: "dev-a", picture: "" }), /Only the leader/);
  assert.throws(() => board.setPicture(LEADER, { name: "nobody", picture: "" }));
  board.setPicture(LEADER, { name: "leader", picture: "face:x" });
  board.renameSeat(LEADER, { name: "dev-a", to: "Ann" });
  assert.deepEqual(board.pictures(), { leader: "face:x", ann: "face:dev-a" });
  assert.throws(() => board.seat("dev-a"));
  const ann = { name: "ann", role: "dev" } as const;
  const me = board.briefing("ann");
  assert.equal(me.current_task!.id, task.id);
  assert.match(JSON.stringify(me.your_memory), /I know/);
  assert.ok(texts(board.history("dm:ann+leader")).includes("Hi"));
  assert.match(texts(board.inbox(ann).messages).join(), /Your name is now ann/);
  assert.match(texts(board.inbox(lead).messages).join(), /dev-a is now called ann/);
  assert.equal(board.output({ seat: "ann" }).length, 1);
  assert.deepEqual(board.channels().find((c) => c.name === "plans")!.readers, ["ann"]);
  board.saveFile(ann, { path: "~/new.md", base64: "" });
  board.openSeat(LEADER, { name: "dev-a" });
  assert.throws(() => board.renameSeat(LEADER, { name: "dev-a", to: "ann" }), /already/);
});
test("every text of a project is kept and can be brought back", () => {
  const { board, lead } = setup();
  board.saveProject(LEADER, { name: "Empty" });
  board.saveProject(LEADER, { name: "Game", about: "Cars." });
  board.saveProject(lead, { id: "P-2", about: "Boats." });
  board.saveProject(lead, { id: "P-2", about: "Boats.", target: "https://github.com/me/game" });
  const versions = () => board.projectVersions().map((v) => [v.project, v.version, v.by]);
  assert.deepEqual(versions(), [["P-2", 2, "lead"], ["P-2", 1, "leader"]]);
  board.saveProject(LEADER, { id: "P-2", about: board.projectText({ id: "P-2", version: 1 }).text });
  assert.equal(board.projects().find((p) => p.id === "P-2")!.about, "Cars.");
  assert.equal(versions().length, 3);
  assert.throws(() => board.projectText({ id: "P-2", version: 9 }), /no version 9/);
});
test("agents share files in the folder of the project they work on, and only there", () => {
  const { board, lead, a } = setup();
  const base64 = Buffer.from("x").toString("base64");
  board.saveProject(LEADER, { name: "Game" });
  board.saveProject(LEADER, { name: "Game two" });
  const goal = board.createTask(LEADER, { kind: "goal", title: "Race", body: "b", project: "Game" });
  const task = board.createTask(lead, { summary: "s", title: "Car", body: "b", goal: goal.id, assignee: "dev-a" });
  const path = "projects/game/notes.md";
  assert.throws(() => board.saveFile(a, { path, base64 }), /You can write/);
  board.update(a, { id: task.id, action: "claim" });
  board.saveFile(a, { path, base64 });
  assert.throws(() => board.saveFile(a, { path: "projects/game-two/notes.md", base64 }), /You can write/);
  assert.throws(() => board.deleteFile(a, { path }), /Only the coordinator/);
  assert.throws(() => board.moveFile(a, { path, to: "agents/dev-a/notes.md" }), /Only the coordinator/);
  board.deleteFile(lead, { path });
});
test("the text that a project had before versions becomes its first version", () => {
  const folder = mkdtempSync(join(tmpdir(), "agent-comms-db-"));
  const old = new DatabaseSync(join(folder, "board.sqlite"));
  for (const upgrade of UPGRADES.slice(0, 9)) old.exec(upgrade);
  old.exec("PRAGMA user_version = 9; INSERT INTO projects (name, folder, about) VALUES ('Game', 'game', 'Cars.'), ('Empty', 'empty', '')");
  old.close();
  const db = openDatabase(join(folder, "board.sqlite"));
  const board = new Board(db);
  assert.equal(board.projectVersions().length, 1);
  assert.equal(board.projectText({ id: "P-1", version: 1 }).text, "Cars.");
  db.close();
  rmSync(folder, { recursive: true, force: true });
});
test("a free developer first gets what other tasks wait for", () => {
  const { board, lead, a, pass } = setup();
  board.update(a, { id: board.createTask(lead, { summary: "s", title: "Busy", body: "b", assignee: "dev-a" }).id, action: "claim" });
  const small = board.createTask(lead, { summary: "s", title: "Small", body: "b" });
  const key = board.createTask(lead, { summary: "s", title: "Key", body: "b" });
  board.createTask(lead, { summary: "s", title: "Later", body: "b", depends_on: [key.id] });
  pass(6);
  board.offerTasks();
  assert.deepEqual([small.id, key.id].map((id) => board.showTask(Number(id.slice(2))).assignee), [null, "dev-b"]);
});

test("a free developer gets a task of any project, but only after the coordinator had time", () => {
  const { board, lead, a, pass } = setup();
  board.saveProject(LEADER, { name: "One", target: "https://github.com/me/one" });
  board.saveProject(LEADER, { name: "Two", target: "https://github.com/me/two" });
  const first = board.createTask(lead, { summary: "s", title: "First", body: "b", project: "One", paths: ["src"], assignee: "dev-a" });
  board.update(a, { id: first.id, action: "claim" });
  const second = board.createTask(lead, { summary: "s", title: "Second", body: "b", project: "Two", paths: ["src"] });
  const third = board.createTask(lead, { summary: "s", title: "Third", body: "b", project: "Two", depends_on: [second.id] });
  board.offerTasks();
  assert.equal(board.showTask(2).assignee, null);
  pass(6);
  board.offerTasks();
  // The same folder in another repository is no reason to wait, and who is busy gets nothing.
  assert.equal(board.showTask(2).assignee, "dev-b");
  assert.equal(board.showTask(3).assignee, null, third.id);
});

test("a reviewer with nothing to do takes a task that waits, and what it approved gets merged", () => {
  const { board, lead, a, b, pass } = housed();
  for (const [n, name] of ["rev-a", "rev-b", "rev-c"].entries()) {
    board.openSeat(LEADER, { name, role: "pr", reports_to: "lead" });
    board.addVm(LEADER, { name: `agent-${n + 20}`, address: `10.87.0.${n + 20}` });
    board.join({ code: (board.setVm(LEADER, { seat: name, vm: `agent-${n + 20}` }) as { code: string }).code, thread: "vibe" }, `agent-${n + 20}`);
    board.noteVm(`agent-${n + 20}`, "ready");
  }
  board.saveProject(LEADER, { name: "One", target: "https://github.com/me/one" });
  const add = (title: string, assignee?: string) => board.createTask(lead, { summary: "s", title, body: "x", project: "One", assignee, allow_overlap: true }).id;
  const first = add("One", "dev-a");
  for (const [who, id] of [[a, first], [b, add("Two", "dev-b")]] as const) board.update(who, { id, action: "claim" });
  board.save(a, { id: first, done: "all", next: "hand in" });
  board.update(a, { id: first, action: "submit", note: "ran it", branch: "b-1", pushed: true, odd: "nothing", decided: ["nothing"] });
  const reviewer = board.showTask(1).reviewer!;
  const rev: Actor = { name: reviewer, role: "pr" };
  board.update(rev, { id: first, action: "approve", link: "https://github.com/me/one/pull/1", note: "used it" });
  board.inbox(rev);
  add("Three", "dev-a");
  const waits = add("Four");
  const roles = () => board.seats().filter((s) => s.role === "pr").map((s) => s.name);
  pass(2);
  assert.match(board.idle("dev-a")!.why, /T-1 is approved, and it still has to merge it/);
  board.inbox(a);
  board.remindMerges();
  assert.match(texts(board.inbox(a).messages).join(), /T-1 is approved and not merged yet/);
  board.remindMerges();
  assert.equal(board.inbox(a).messages.length, 0, "it says so once");
  board.offerTasks();
  const taken = board.showTask(4).assignee!;
  assert.ok(taken.startsWith("rev-"), waits);
  assert.equal(board.seat(taken).role, "dev");
  board.update(a, { id: first, action: "done" });
  add("Five");
  pass(1);
  board.offerTasks();
  assert.notEqual(board.showTask(5).assignee, null, "with nothing to review, one is enough");
  assert.equal(roles().length, 1);
  add("Six");
  pass(2);
  board.offerTasks();
  assert.equal(roles().length, 1, "the last one stays");
});

test("the leader sees the text of a role as the member gets it", () => {
  const { board } = setup();
  assert.match(board.roleText("dev-a"), /You are dev-a, a developer\. You report to lead\./);
  assert.equal(board.briefing("dev-a").role_instructions, board.roleText("dev-a"));
});

test("a deleted agent leaves its work and its words behind", () => {
  const { board, enter, lead, a, b } = setup();
  const boss = enter("boss-b", "coordinator");
  board.placeSeat(LEADER, { name: "boss-b", reports_to: "lead" });
  board.placeSeat(LEADER, { name: "dev-b", reports_to: "boss-b" });
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" });
  board.editChannel(LEADER, { name: "help", writers: ["dev-a", "dev-b"] });
  const { id: words } = board.post(a, { to: "lead", text: "hello" });
  board.createTask(lead, { summary: "s", title: "Handed in", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.save(a, { id: "T-1", done: "all", next: "none" });
  board.update(a, { id: "T-1", action: "submit", note: "tested" });
  board.createTask(lead, { summary: "s", title: "Half", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-2", action: "claim" });
  assert.throws(() => board.removeSeat(lead, { name: "dev-a" }), /Only the leader/);
  board.removeSeat(LEADER, { name: "dev-a" });
  assert.ok(!board.seats().some((s) => s.name === "dev-a"));
  assert.equal(board.memberIn("agent-1"), null);
  assert.deepEqual(board.channels().find((c) => c.name === "help")!.writers, ["dev-b"]);
  assert.match(texts(board.inbox(lead).messages).join(), /T-2 is free again/);
  board.post(lead, { to: words, text: "bye" });
  board.update(b, { id: "T-2", action: "claim" });
  board.update(lead, { id: "T-1", action: "reject", note: "wrong" });
  assert.equal((board.read(lead, { id: "T-1" }) as { task: { status: string } }).task.status, "open");
  board.removeSeat(LEADER, { name: boss.name });
  assert.equal(board.seat("dev-b").reports_to, "lead");
  board.removeSeat(LEADER, { name: "lead" });
  assert.equal(board.seat("dev-b").reports_to, null);
  assert.equal(enter("dev-a").name, "dev-a", "the name is free again");
});

test("members hear once about a new text of their built-in role", () => {
  const { board } = setup();
  const count = () => board.unread("dev-a");
  const before = count();
  const wakes = board.waiting("dev-a");
  board.tellNewRoles();
  assert.equal(count(), before + 1);
  assert.equal(board.waiting("dev-a"), wakes, "it hears that when it works again");
  board.tellNewRoles();
  assert.equal(count(), before + 1);
});

test("a sleeping agent does not count as one that hangs", () => {
  const { board, lead, pass } = setup();
  board.inbox({ name: "dev-a", role: "dev" });
  pass(10);
  assert.match(board.check(lead, { seat: "dev-a" }, null).advice, /nothing to do/);
  const before = board.waiting("lead");
  pass(6);
  board.remindChecks();
  assert.equal(board.waiting("lead"), before);
});

test("a member gets its memory back, also a new agent in its place", () => {
  const { board, a, b } = setup();
  const save = (words: string, base?: number) => board.saveFile(a, { path: "agents/dev-a/memory.md", base64: Buffer.from(words).toString("base64"), base });
  assert.match(board.briefing("dev-a").your_memory, /Nothing yet/);
  save("Tests need Docker.");
  const { code } = board.openSeat(LEADER, { name: "dev-a" });
  assert.equal(board.join({ code, thread: "new" }).your_memory, "Tests need Docker.");
  assert.ok(board.pull(a, {}).files.some((f) => f.path === "agents/dev-a/memory.md"));
  assert.ok(!board.pull(b, {}).files.some((f) => f.path === "agents/dev-a/memory.md"));
  assert.throws(() => board.saveFile(b, { path: "agents/dev-a/memory.md", base64: "eA==", base: 1 }), /You can write in/);
  save("x".repeat(20_000), 1);
  assert.ok(board.briefing("dev-a").your_memory.length < 12_200);
});

test("notes go into a history by month, and old ones are to be summed up once a week", () => {
  const { board, pass } = housed();
  const dev = { name: "dev-a", role: "dev" as const };
  const { path } = board.note(dev, { text: "Port 80\nis taken" });
  board.note(dev, { text: "x".repeat(900) });
  board.note(dev, { text: "y".repeat(900) });
  assert.match(path, /^agents\/dev-a\/history\/\d{4}-\d\d\.md$/);
  const read = () => Buffer.from(board.readFile({ path }).base64, "base64").toString();
  assert.match(read(), /^# \d{4}-\d\d\n\n- \d{4}-\d\d-\d\d: Port 80 is taken\n- /);
  assert.deepEqual(board.briefing("dev-a").your_history, [path]);
  const clear = () => { board.inbox(dev); board.inbox(dev); };
  clear();
  board.askToTidy();
  assert.equal(board.unread("dev-a"), 0, "this month is still open");
  pass(65 * 24 * 60);
  board.askToTidy();
  board.askToTidy();
  assert.equal(board.waiting("dev-a"), 0, "tidying alone is not worth a run");
  assert.match(texts(board.inbox(dev).messages).join(), /Sum up these old months/);
  clear();
  pass(8 * 24 * 60);
  board.askToTidy();
  assert.equal(board.unread("dev-a"), 1, "asked again, because it did nothing");
  clear();
  board.saveFile(dev, { path, base: 3, base64: Buffer.from(`# Summary of it\n${"z".repeat(2000)}`).toString("base64") });
  pass(8 * 24 * 60);
  board.askToTidy();
  assert.equal(board.waiting("dev-a"), 0);
  assert.equal(board.readFile({ path, version: 3 }).version, 3, "the full month can still be read");
});

test("a task that nobody has to work on is closed with a reason, and can come back", () => {
  const { board, lead, a, b } = setup();
  board.createTask(lead, { summary: "s", title: "Proof", body: "x" });
  board.createTask(lead, { summary: "s", title: "Next", body: "x", depends_on: ["T-1"] });
  board.createTask(lead, { summary: "s", title: "Last", body: "x", depends_on: ["T-2"] });
  board.update(lead, { id: "T-1", action: "block", as: "problem", note: "Already on main" });
  assert.throws(() => board.update(a, { id: "T-1", action: "close", as: "already-done", note: "x" }));
  assert.throws(() => board.update(lead, { id: "T-1", action: "close", note: "x" }), /how it ends/);
  assert.throws(() => board.update(lead, { id: "T-1", action: "close", as: "toString", note: "x" }), /how it ends/);
  assert.throws(() => board.update(lead, { id: "T-1", action: "close", as: "already-done" }), /in the note why/);
  assert.throws(() => board.update(b, { id: "T-2", action: "claim" }), /must be done first/);
  const ended = board.update(lead, { id: "T-1", action: "close", as: "already-done", note: "proofs/a.lean is on main" }) as ReturnType<typeof board.showTask>;
  assert.equal(ended.status, "done");
  assert.equal(ended.blocked, null);
  assert.deepEqual(ended.closed, { as: "already_done", by: "lead", why: "proofs/a.lean is on main" });
  board.update(b, { id: "T-2", action: "claim" });
  board.update(LEADER, { id: "T-2", action: "close", as: "not-possible" });
  assert.equal(board.showTask(2).status, "cancelled");
  assert.match(board.history("task:2").at(-1)!.text, /T-3 still waits/);
  board.update(lead, { id: "T-2", action: "reopen" });
  assert.deepEqual([board.showTask(2).status, board.showTask(2).closed, board.showTask(2).owner], ["open", null, null]);
  assert.throws(() => board.update(lead, { id: "T-2", action: "reopen" }), /can be opened again/);
});

test("work that was closed as done or impossible is not made again by accident", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { summary: "s", title: "Prove R2.H1", body: "x", paths: ["proofs/a.lean"] });
  board.createTask(lead, { summary: "s", title: "Paint the red car", body: "x" });
  board.createTask(lead, { summary: "s", title: "Write the manual", body: "x" });
  board.update(lead, { id: "T-1", action: "close", as: "already-done", note: "proofs/a.lean is on main" });
  board.update(lead, { id: "T-2", action: "close", as: "not-possible", note: "100% no paint" });
  board.update(lead, { id: "T-3", action: "cancel", note: "later" });
  assert.throws(() => board.createTask(lead, { summary: "s", title: "Look into R2.H1 again", body: "x" }), /T-1 "Prove R2\.H1" was closed as already done: proofs\/a\.lean is on main.*--anyway/);
  assert.throws(() => board.createTask(lead, { summary: "s", title: "Paint a red car", body: "x" }), /not possible/);
  assert.throws(() => board.createTask(lead, { summary: "s", title: "Prove it", body: "x", paths: ["proofs/a.lean"] }), /T-1/);
  board.createTask(lead, { summary: "s", title: "Paint the house", body: "x" });
  board.createTask(lead, { summary: "s", title: "Write the manual", body: "x" });
  board.createTask(lead, { summary: "s", title: "Clean up R2.H1", body: "x", anyway: true });
  board.createTask(LEADER, { title: "Prove R2.H1", body: "x" });
  assert.deepEqual(board.finished({}).map((t) => t.id).sort(), ["T-1", "T-2", "T-3"]);
  assert.deepEqual(board.finished({ text: "r2.h1 MAIN" }).map((t) => [t.id, t.ended, t.why, t.by]), [["T-1", "already done", "proofs/a.lean is on main", "lead"]]);
  assert.deepEqual(board.finished({ text: "100%" }).map((t) => t.id), ["T-2"]);
  assert.deepEqual(board.finished({ text: "_" }), []);
  board.update(lead, { id: "T-1", action: "reopen" });
  assert.equal(board.finished({ text: "R2.H1" }).length, 0);
  assert.equal(board.tasks({}).length, 5);
  assert.ok(a);
});

test("the leader sees that agents said something new to each other", () => {
  const { board, lead, a } = setup();
  const unread = (place: string) => board.places().find((p) => p.place === place)?.unread;
  board.post(a, { to: "lead", text: "Done with the car" });
  const { id } = board.post(lead, { to: "dev-a", text: "Good" });
  assert.equal(unread("dm:dev-a+lead"), 2);
  assert.equal(board.notifications().filter((n) => n.unread).length, 0, "it is no alert");
  board.markRead("dm:dev-a+lead");
  assert.equal(unread("dm:dev-a+lead"), 0);
  board.post(LEADER, { to: id, text: "Hello" });
  assert.equal(unread("dm:dev-a+lead"), 0, "what the leader says is not new to the leader");
});

test("what is said about a task in other chats is found with the task", () => {
  const { board, lead, a } = setup();
  for (let i = 0; i < 12; i++) board.createTask(lead, { summary: "s", title: `Job number${i}`, body: "x" });
  board.post(LEADER, { to: "general", text: "T-1 comes first" });
  const { id } = board.post(LEADER, { to: "dev-a", text: "how is t-1?" });
  board.post(a, { to: id, text: "Nearly there" });
  board.post(a, { to: "T-1", text: "T-1 has its own comments" });
  board.post(LEADER, { to: "general", text: "T-12 and NOT-1 are others" });
  const say = (kind: "you" | "agent" | "tool", text: string) => board.addOutput("dev-a", { kind, key: null, text });
  say("you", "Look at T-1");
  say("agent", "I open T-1 now");
  say("tool", "T-1");
  say("agent", "T-1 is fine");
  say("you", "Thanks");
  assert.deepEqual(texts(board.mentions({ id: "T-1" })).sort(), ["Look at T-1", "Nearly there", "T-1 comes first", "T-1 is fine", "how is t-1?"]);
  assert.deepEqual(texts(board.mentions({ id: "T-12" })), ["T-12 and NOT-1 are others"]);
  assert.throws(() => board.mentions({ id: "T-99" }));
});

test("what a task needs first is apart from what blocks it", () => {
  const { board, lead, a, b } = setup();
  board.createTask(lead, { summary: "s", title: "Proof", body: "x", assignee: "dev-a" });
  const run = (actor: Actor, action: string, more = {}) => board.update(actor, { id: "T-1", action, ...more });
  assert.throws(() => run(lead, "block", { note: "It waits" }), /need T-1.*already-done/);
  assert.throws(() => run(a, "block", { note: "x", as: "stopped" }), /what kind/);
  assert.throws(() => run(lead, "block", { note: "x", as: "toString" }), /what kind/);
  assert.throws(() => board.addNeed(b, { id: "T-1", title: "x" }), /Only the coordinator/);
  board.addNeed(lead, { id: "T-1", title: "The reduction is merged", met: "https://github.com/o/r/pull/5" });
  const { need } = board.addNeed(lead, { id: "T-1", title: "The library is out" });
  assert.equal(board.showTask(1).blocked, null, "waiting is no block");
  assert.deepEqual(board.showTask(1).needs.map((n) => n.met), [true, false]);
  assert.equal(board.ready("dev-a"), undefined);
  assert.throws(() => run(a, "claim"), /The library is out \(N-2\) must be there first/);
  assert.throws(() => board.meetNeed(a, { id: need }), /where you saw/);
  assert.deepEqual(board.meetNeed(a, { id: need, note: "It is on the site" }).waits_for, []);
  run(a, "claim");
  run(LEADER, "block", { note: "Wait" });
  assert.deepEqual(board.showTask(1).blocked, { by: "leader", as: "stopped", why: "Wait" });
  run(LEADER, "unblock");
  run(lead, "block", { as: "decision", note: "Which one?" });
  assert.match(board.history("task:1").at(-1)!.text, /T-1 needs a decision: Which one\?/);
});

test("agents write short on a task, and a change says what changed", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { summary: "s", title: "Car", body: "Build it. Paint it red.", assignee: "dev-a" });
  assert.throws(() => board.post(a, { to: "T-1", text: "y".repeat(751) }), /751 characters, and 500/);
  const { id } = board.post(a, { to: "T-1", text: "Short" });
  assert.throws(() => board.post(a, { to: id, text: "y".repeat(751) }), /Too long/);
  board.post(LEADER, { to: "T-1", text: "y".repeat(3000) });
  board.post(a, { to: "lead", text: "y".repeat(3000) });
  assert.throws(() => board.update(lead, { id: "T-1", action: "block", as: "decision", note: "y".repeat(361) }), /Too long/);
  board.editTask(lead, { id: "T-1", body: "Build it. Paint it blue.", paths: ["src/a"] });
  assert.equal(board.history("task:1").at(-1)!.text, 'T-1 was changed. The details: Added: "Paint it blue.". Removed: "Paint it red.".\nThe files it changes: src/a (was nothing).');
  const before = board.history("task:1").length;
  board.editTask(lead, { id: "T-1", paths: ["src/a"] });
  assert.equal(board.history("task:1").length, before, "nothing changed, nothing said");
});

test("an agent says in plain words what a task is about, for the leader", () => {
  const { board, lead } = setup();
  assert.throws(() => board.createTask(lead, { title: "Car", body: "x" }), /for the leader/);
  assert.throws(() => board.createTask(lead, { title: "Car", summary: "y".repeat(601), body: "x" }), /Too long/);
  board.createTask(lead, { title: "Car", summary: "A red car.", body: "x" });
  assert.equal(board.showTask(1).summary, "A red car.");
  board.editTask(lead, { id: "T-1", summary: "A blue car." });
  assert.throws(() => board.editTask(lead, { id: "T-1", summary: "" }), /for the leader/);
  assert.match(board.history("task:1").at(-1)!.text, /In short: Added: "A blue car\."/);
  assert.equal(board.createTask(LEADER, { title: "House", body: "x" }).summary, "");
});

test("the page can show how a message starts instead of its number", () => {
  const { board, a } = setup();
  const { id } = board.post(a, { to: "lead", text: `Hello ${"x".repeat(900)}` });
  const [one, ...rest] = board.glimpses({ ids: [id, "M-999"] });
  assert.deepEqual([one!.id, one!.from, one!.text.length, rest.length], [id, "dev-a", 400, 0]);
});

test("agents use paragraphs in what the leader reads", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { title: "Car", summary: "s", body: "x", assignee: "dev-a" });
  const long = "word ".repeat(50).trim();
  for (const to of ["T-1", "leader"]) {
    assert.throws(() => board.post(a, { to, text: `${long} ${long}` }), /Hard to read/);
    const { id } = board.post(a, { to, text: `${long}\n\n${long}` });
    assert.throws(() => board.post(a, { to: id, text: `${long} ${long}` }), /Hard to read/);
  }
  board.post(a, { to: "lead", text: `${long} ${long}` });
  board.post(LEADER, { to: "T-1", text: `${long} ${long}` });
});

test("a task moves between agents on the board, and a message gives nobody a task", () => {
  const { board, lead, a, b } = setup();
  board.createTask(lead, { title: "Car", summary: "s", body: "x", assignee: "dev-a" });
  const give = (to: string) => board.update(lead, { id: "T-1", action: "assign", to });
  board.update(a, { id: "T-1", action: "claim" });
  assert.throws(() => give("dev-a"), /already/);
  assert.throws(() => give("nemo"), /no seat/);
  assert.equal(board.showTask(1).owner, "dev-a", "a wrong name takes nothing away");
  give("dev-b");
  assert.deepEqual([board.showTask(1).status, board.showTask(1).owner, board.showTask(1).assignee], ["open", null, "dev-b"]);
  assert.match(texts(board.inbox(a).messages).join(), /taken back from @dev-a/);
  board.post(lead, { to: "dev-a", text: "Please take T-1" });
  assert.match(board.inbox(a).messages.at(-1)!.text, /T-1 is assigned to dev-b\. Work only on what the board assigns/);
  board.post(lead, { to: "dev-b", text: "T-1 is yours" });
  assert.equal(board.inbox(b).messages.at(-1)!.text, "T-1 is yours");
  give("nobody");
  assert.equal(board.showTask(1).assignee, null);
});

test("a change that is told never cuts a link in two", () => {
  const { board, lead } = setup();
  const link = `https://github.com/o/r/blob/main/${"long/".repeat(40)}file.lean`;
  board.createTask(lead, { title: "Proof", summary: "s", body: "x" });
  board.editTask(lead, { id: "T-1", body: `The statement is in ${link} and more words follow it here` });
  assert.ok(board.history("task:1").at(-1)!.text.includes(`"The statement is in ${link} ..."`));
  board.editTask(lead, { id: "T-1", body: "word ".repeat(60) });
  assert.match(board.history("task:1").at(-1)!.text, /Added: "(word )+\.\.\."/);
});

test("the coordinator is woken when its developers have nothing to do, and less often while nothing changes", () => {
  const { board, pass } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  const clear = () => { for (const name of ["lead", "dev-a", "dev-b"]) { const who = { name, role: name === "lead" ? "coordinator" as const : "dev" as const }; board.inbox(who); board.inbox(who); } };
  const asked = () => { board.askForWork(); const n = board.waiting("lead"); const words = texts(board.inbox(lead).messages).join(); clear(); return n ? words : null; };
  clear();
  pass(5);
  assert.equal(asked(), null, "there is no project to work on");
  board.saveProject(LEADER, { name: "Shop" });
  board.createTask(LEADER, { title: "Wheels", body: "Make them.", assignee: "dev-a" });
  clear();
  assert.equal(asked(), null, "it just happened");
  pass(1);
  assert.match(asked()!, /^dev-b has no assigned work\./);
  pass(1);
  assert.equal(asked(), null, "asked a moment ago");
  pass(5);
  assert.match(asked()!, /no assigned work/, "it neither gave work nor reported");
  const report = (as: string, looked?: string) => board.report(lead, { as, note: "Nothing goes on.", looked });
  assert.throws(() => report("complete"), /Not everything is finished: T-1/);
  assert.throws(() => report("blocked"), /T-1 can start/);
  assert.throws(() => board.report({ name: "dev-a", role: "dev" }, { as: "blocked", note: "x" }), /Only the coordinator/);
  board.update(LEADER, { id: "T-1", action: "block", note: "Wait." });
  clear();
  pass(1);
  assert.match(asked()!, /^dev-a and dev-b have no assigned work/, "something changed, so it is asked soon again");
  assert.throws(() => report("waiting"), /sees nothing to wait for/);
  assert.throws(() => report("blocked"), /dev-a and dev-b have nothing to do.*--looked/);
  report("blocked", "The whole shop. It is all built.");
  assert.equal(board.resting("lead"), "Nothing goes on.");
  assert.match(texts(board.inbox(LEADER).messages).join(), /Everything is blocked: Nothing goes on\.\n\nLooked for other work: The whole shop/);
  for (let day = 0; day < 7; day++) {
    pass(24 * 60);
    assert.equal(asked(), null, "it said that there is none, and nothing changed");
  }
  const add = (title: string) => board.createTask(lead, { title, body: "Do it.", summary: "It helps." });
  for (const title of ["Doors", "Seats", "Lamps"]) add(title);
  pass(1);
  board.offerTasks();
  clear();
  assert.deepEqual(["dev-a", "dev-b"].map((name) => board.ready(name)?.title), ["Doors", "Seats"], "whoever is free gets the next one at once");
  assert.equal(asked(), null, "enough tasks are lined up");
  for (const [name, id] of [["dev-a", "T-2"], ["dev-b", "T-3"]] as const) board.update({ name, role: "dev" }, { id, action: "claim" });
  clear();
  pass(1);
  assert.match(asked()!, /^1 task is lined up for 2 developers/, "before anybody stands still");
  pass(20);
  assert.equal(asked(), null, "once is enough while everybody works");
  report("waiting", "The whole shop.");
  assert.equal(board.resting("lead"), "Nothing goes on.");
  pass(300);
  assert.equal(asked(), null, "it sleeps long");
  board.save({ name: "dev-a", role: "dev" }, { id: "T-2", done: "x", next: "y" });
  board.update({ name: "dev-a", role: "dev" }, { id: "T-2", action: "submit", note: "ok" });
  clear();
  assert.equal(board.resting("lead"), "Nothing goes on.", "others still work, so it sleeps on");
  pass(1);
  assert.equal(asked(), null);
  board.update(LEADER, { id: "T-2", action: "done" });
  board.update(LEADER, { id: "T-3", action: "done" });
  board.update(LEADER, { id: "T-4", action: "done" });
  clear();
  assert.equal(board.resting("lead"), null);
  pass(1);
  assert.match(asked()!, /lined up|no assigned work/, "nothing goes on any more");
  for (const seat of ["dev-a", "dev-b"]) board.setDuty(LEADER, { seat, duty: "off" });
  clear();
  pass(100);
  assert.equal(asked(), null, "nobody is there to work");
});

test("nobody is woken while the leader has something to answer, and the answer wakes the coordinator", async () => {
  const { board, lead, a, pass } = housed();
  const runs = runner();
  const everybody = () => { for (const { name, role } of board.seats()) for (let i = 0; i < 2; i++) board.inbox({ name, role }); };
  board.saveProject(LEADER, { name: "Shop", about: "Sell cars." });
  const { id } = board.createTask(LEADER, { kind: "goal", title: "Shop", body: "Make a shop.", ask: true });
  board.ask(lead, { id, questions: ["What does it sell? | Cars"] });
  everybody();
  for (let hour = 0; hour < 7 * 24; hour++) {
    pass(60);
    await wakeRound(board, runs, options);
  }
  assert.deepEqual(runs.sent, []);
  board.answer(LEADER, { id, answers: ["Cars"] });
  await wakeRound(board, runs, options);
  assert.equal(runs.sent.length, 1);
  assert.match(runs.sent.join(), /^lead: /);
  everybody();
  runs.sent.splice(0);
  board.ask(lead, { id, leaves: ["nothing"] });
  const task = board.createTask(lead, { title: "Part", summary: "s", body: "x", goal: id, assignee: "dev-a" });
  board.update(a, { id: task.id, action: "claim" });
  board.update(LEADER, { id: task.id, action: "done" });
  assert.equal(board.waiting("dev-a"), 1, "it was given the task");
  everybody();
  board.update(lead, { id, action: "submit", note: "It sells.", short: "nothing" });
  board.report(lead, { as: "complete", note: "It sells." });
  board.update(LEADER, { id, action: "done" });
  for (let hour = 0; hour < 7 * 24; hour++) {
    pass(60);
    await wakeRound(board, runs, options);
  }
  assert.deepEqual(runs.sent, [], "a goal that the leader closed asks nothing of anybody");
});

test("a coordinator that neither gives work nor reports is asked twice, and then the leader hears of it once", () => {
  const { board, lead, pass } = housed();
  board.saveProject(LEADER, { name: "Shop", about: "Sell cars." });
  let asked = 0;
  for (let i = 0; i < 500; i++) {
    board.inbox(lead);
    board.inbox(lead);
    pass(6);
    board.askForWork();
    asked += board.waiting("lead");
  }
  assert.equal(asked, 2);
  assert.equal(board.history("#alerts").filter((m) => /asked for work/.test(m.text)).length, 1);
});

test("a long sleep of an agent is ended, and nothing else", async () => {
  const { board } = housed();
  const ended: string[] = [];
  const runs = { ...runner({ "dev-a": "busy", "dev-b": "busy" }), doing: (seat: string) => (seat === "dev-a" ? "bash: sleep 280; tail push.log" : "bash: npm test"), endSleep: async (vm: string) => void ended.push(vm) };
  await wakeRound(board, runs, options);
  assert.deepEqual(ended, ["agent-2"]);
});

test("everybody has the text of the project, and hears when it changes", () => {
  const { board, pass } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  board.saveProject(LEADER, { name: "Shop", about: "Goal: sell cars.\n\nRules: be kind." });
  const { "AGENTS.md": main, ...others } = board.guide("dev-a");
  assert.match(main!, /^# You are dev-a[^]*\n## Overall instructions[^]*\n## Your role[^]*\n## Projects[^]*### Shop\n\nGoal: sell cars\.\n\nRules: be kind\.[^]*about\/shop\.md[^]*agents\/dev-a\/memory\.md/);
  assert.match(others[".board/about/shop.md"]!, /^# Shop\n\nGoal: sell cars/);
  assert.equal(board.briefing("dev-a").role_instructions, undefined, "it has them in front of it already");
  const calm = board.guide("dev-a")["AGENTS.md"];
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  assert.equal(board.guide("dev-a")["AGENTS.md"], calm, "a new text starts the agent again, so it changes only with its instructions");
  board.setDuty(LEADER, { seat: "dev-b", duty: "on" });
  board.saveProject(LEADER, { name: "Big", about: "word ".repeat(2000) });
  assert.match(board.guide("dev-a")["AGENTS.md"]!, /Read ~\/src\/\.board\/about\/shop\.md first/);
  board.saveProject(LEADER, { id: "P-2", closed: true });
  board.inbox(lead);
  pass(1);
  board.askForWork();
  const words = texts(board.inbox(lead).messages).join();
  assert.match(words, /Shop: Goal: sell cars\.\n\nOnly what those texts ask for is work/);
  const [before, wakes, boss] = [board.unread("dev-a"), board.waiting("dev-a"), board.waiting("lead")];
  board.saveProject(LEADER, { id: "P-1", about: "Goal: sell bikes." });
  assert.equal(board.unread("dev-a"), before + 1);
  assert.equal(board.waiting("dev-a"), wakes, "only the coordinator has to do something with it now");
  assert.equal(board.waiting("lead"), boss + 1);
  board.saveProject(LEADER, { id: "P-1", about: "Goal: sell bikes." });
  assert.equal(board.unread("dev-a"), before + 1, "nothing changed");
});

test("a member without a task is told to wait for one, and not to start on a goal", () => {
  const { board, lead, a } = setup();
  const goal = board.createTask(LEADER, { kind: "goal", title: "Game", summary: "s", body: "x" });
  assert.match(board.briefing("dev-a").now!, /End your turn/);
  assert.equal(board.briefing("lead").now, undefined);
  assert.throws(() => board.update(a, { id: goal.id, action: "claim" }), /the coordinator splits it/);
  assert.throws(() => board.update(lead, { id: goal.id, action: "claim" }), /Split it into tasks/);
  board.createTask(lead, { title: "Rules", summary: "s", body: "x", goal: goal.id, assignee: "dev-a" });
  assert.equal(board.briefing("dev-a").now, undefined);
});

test("who made it merges what was approved, but not in somebody else's repository", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("pr", "pr");
  const approve = (upstream?: string) => {
    const { id } = board.createTask(lead, { title: `Part ${upstream ?? "own"}`, summary: "s", body: "x", assignee: "dev-a", target: "https://github.com/me/game", upstream });
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "it", next: "nothing" });
    board.update(a, { id, action: "submit", note: "tests pass", odd: "nothing", decided: ["nothing"], branch: "part", commit: "abc1234", pushed: true });
    board.update(lead, { id, action: "approve", note: "good" });
    return [texts(board.inbox(pr).messages).join("\n"), texts(board.inbox(a).messages).join("\n")];
  };
  const [reviewer, author] = approve();
  assert.match(author!, /Merge T-1 now/, "who made it merges it, also when the coordinator approved it");
  assert.doesNotMatch(reviewer!, /Open its pull request/);
  board.update(a, { id: "T-1", action: "done", link: "https://github.com/me/game/pull/1" });
  assert.match(approve("https://github.com/them/game")[0]!, /Open its pull request/);
  assert.doesNotMatch(approve("https://github.com/them/game")[0]!, /merge it/);
});

test("the reviewer checks and merges what is handed in, in one go", () => {
  const { board, enter, lead, a } = setup();
  const reviewer = enter("rev", "reviewer");
  assert.equal(reviewer.role, "pr");
  const handIn = (title: string, more = {}) => {
    const { id } = board.createTask(lead, { title, summary: "s", body: "x", assignee: "dev-a", target: "https://github.com/me/game" });
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "it", next: "nothing" });
    board.inbox(lead);
    board.inbox(reviewer);
    board.update(a, { id, action: "submit", note: "tests pass", odd: "The car sticks to walls.", ...more });
    return id;
  };
  const id = handIn("Track", { branch: "track", commit: "abc1234", pushed: true });
  assert.match(texts(board.inbox(reviewer).messages)[0]!, /ready for review[^]*The car sticks to walls[^]*reject T-1[^]*approve T-1 --note [^]*The board then says who merges it/);
  assert.equal(board.waiting("lead"), 0, "the coordinator does not review it too");
  assert.throws(() => board.createTask(lead, { title: `Merge ${id}`, summary: "s", body: "x", assignee: "rev" }), /No task is needed/);
  assert.throws(() => board.update(a, { id, action: "pr", link: "https://github.com/me/game/pull/1" }), /The reviewer/);
  board.update(reviewer, { id, action: "reject", note: "the car leaves the road" });
  assert.equal(board.waiting("lead"), 0);
  board.save(a, { id, done: "it", next: "nothing" });
  assert.throws(() => board.update(reviewer, { id, action: "approve", link: "https://github.com/me/game/pull/1", note: "I was wrong." }), /is claimed/, "the author works on it again");
  board.update(a, { id, action: "submit", note: "fixed", odd: "nothing", decided: ["nothing"], branch: "track", commit: "abc1235", pushed: true });
  assert.equal(board.update(reviewer, { id, action: "approve", link: "https://github.com/me/game/pull/1", note: "Drove three laps, and into each wall. The horn is quiet." }).status, "approved");
  assert.equal(board.waiting("lead"), 0);
  const done = board.update(a, { id, action: "done" });
  assert.deepEqual([done.status, done.reviewer], ["done", "rev"]);
  assert.equal(board.waiting("lead"), 1);
  board.createTask(lead, { title: "Next", summary: "s", body: "x", depends_on: [id] });
  const [next] = board.tasks().filter((t) => t.title === "Next");
  assert.ok(next);
  const after = board.createTask(lead, { title: "Last", summary: "s", body: "x", depends_on: [next.id] });
  assert.throws(() => board.addNeed(lead, { id: after.id, title: `${next.id} merged` }), /starts by itself/);
  const plain = handIn("Look it up", { no_code: true });
  assert.throws(() => board.update(reviewer, { id: plain, action: "done" }), /what you checked/);
  assert.equal(board.update(reviewer, { id: plain, action: "done", note: "read it" }).status, "done");
});

test("who made it opens the pull request, a reviewer approves it, and who made it merges it", () => {
  const { board, enter, lead, a } = setup();
  const rev = enter("rev", "reviewer");
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  const link = "https://github.com/me/game/pull/1";
  board.createTask(LEADER, { kind: "goal", title: "Real Car", body: "x", target: "https://github.com/me/game" });
  const make = (title: string) => board.createTask(lead, { goal: "T-1", title, summary: "s", body: "x" }).id;
  const id = make("Real Car assets: packed vehicle and character models with headlights");
  make("Police");
  const branch = "T-1-real-car/T-2-assets-packed-vehicle-and-character";
  assert.equal(board.showTask(2).work_branch, branch, "every goal has its own folder of branches");
  assert.equal(board.showTask(1).work_branch, null);
  const handIn = () => {
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "x", next: "y" });
    return board.update(a, { id, action: "submit", note: "drove it", odd: "nothing", decided: ["nothing"], pushed: true, branch, link });
  };
  assert.equal(handIn().link, link);
  assert.match(told(rev), /approve T-2 --note [^]*The board then says who merges it/);
  assert.throws(() => board.update(a, { id, action: "done" }), /when a reviewer approved it/);
  assert.throws(() => board.update(a, { id, action: "approve", note: "good" }), /author|reviewer/i);
  board.update(rev, { id, action: "reject", note: "no lights" });
  if (board.showTask(2).status === "open") handIn();
  else board.save(a, { id, done: "lights", next: "hand in" });
  if (board.showTask(2).status === "claimed") board.update(a, { id, action: "submit", note: "lights", odd: "nothing", decided: ["nothing"], pushed: true, branch, link });
  told(a);
  assert.deepEqual([board.update(rev, { id, action: "approve", note: "Drove at night." }).status, board.showTask(2).link], ["approved", link]);
  assert.match(told(a), /dev-a, rev approved T-2\. Drove at night\.[^]*merge T-2/);
  const later = board.createTask(LEADER, { title: "Horn", body: "x", allow_overlap: true });
  assert.throws(() => board.update(a, { id: later.id, action: "claim" }), /T-2 is approved, so merge it first: merge T-2/);
  board.update(LEADER, { id: later.id, action: "cancel", note: "test" });
  assert.equal(board.update(a, { id, action: "done", link }).status, "done");
  // When who made it is gone, the reviewer merges.
  const other = make("Weather");
  board.update(a, { id: other, action: "claim" });
  board.save(a, { id: other, done: "x", next: "y" });
  board.update(a, { id: other, action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], pushed: true, branch: "x", link });
  board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
  board.update(rev, { id: other, action: "approve", note: "It rains." });
  assert.match(board.idle("rev")!.why, /T-5 is approved, and it still has to merge it/);
});

test("the reviewer merges at once when who made it is at other work already", () => {
  const { board, enter, lead, a } = setup();
  const rev = enter("rev", "reviewer");
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  const link = "https://github.com/me/game/pull/1";
  const make = (title: string) => board.createTask(lead, { title, summary: "s", body: "x", target: "https://github.com/me/game", allow_overlap: true }).id;
  const handIn = (id: string) => {
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "x", next: "y" });
    board.update(a, { id, action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], pushed: true, branch: id, link });
  };
  const [rain, horn, map] = [make("Rain"), make("Horn"), make("Map")];
  handIn(rain);
  board.update(a, { id: horn, action: "claim" });
  told(a), told(rev);
  assert.equal(board.update(rev, { id: rain, action: "approve", note: "It rains." }).merger, "rev");
  assert.match(told(rev), /rev, dev-a cannot merge T-1 now, so you do it, before you go on: merge T-1/);
  assert.doesNotMatch(told(a), /merge T-1/);
  assert.match(board.idle("rev")!.why, /T-1 is approved, and it still has to merge it/);
  // Who made it got free meanwhile. The reviewer has merged it already, so that counts.
  board.save(a, { id: horn, done: "x", next: "y" });
  board.update(a, { id: horn, action: "release", note: "later" });
  assert.equal(board.showTask(1).merger, "dev-a");
  assert.equal(board.update(rev, { id: rain, action: "done", link }).status, "done");
  // Who has nothing else to do merges it, as before.
  handIn(map);
  told(rev);
  assert.equal(board.update(rev, { id: map, action: "approve", note: "Good." }).merger, "dev-a");
  assert.match(told(a), /dev-a, rev approved T-3[^]*merge T-3/);
  assert.doesNotMatch(told(rev), /you do it/);
});

test("when the work of a goal moves to another branch, everybody who is at it hears it", () => {
  const { board, lead, a, b } = setup();
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "x", target: "https://github.com/me/games#game" });
  board.createTask(lead, { goal: "T-1", title: "Track", summary: "s", body: "x" });
  board.update(a, { id: "T-2", action: "claim" });
  for (const one of [lead, a, b]) told(one);
  board.editTask(LEADER, { id: "T-1", title: "Racing game" });
  assert.doesNotMatch(told(a), /now goes into/);
  board.editTask(LEADER, { id: "T-1", target: "https://github.com/me/games" });
  assert.match(told(a), /now goes into https:\/\/github\.com\/me\/games, its main branch[^]*git merge origin\/main/);
  assert.match(told(lead), /correct the plan/);
  assert.equal(told(b), "", "who does not work on it is left alone");
});

test("tasks that need each other share a branch, and the board has it brought into the main branch", () => {
  const { board, enter, lead, a, b } = setup();
  const rev = enter("rev", "reviewer");
  board.createTask(LEADER, { kind: "goal", title: "Real Car", body: "x", target: "https://github.com/me/games" });
  const make = (title: string, more = {}) => board.createTask(lead, { goal: "T-1", title, summary: "s", body: "x", ...more }).id;
  assert.throws(() => board.createTask(lead, { title: "Alone", summary: "s", body: "x", shared: "x" }), /tasks of a goal/);
  make("Police", { shared: "Police and weapons" });
  make("Weapons");
  board.editTask(lead, { id: "T-3", shared: "police and weapons" });
  const shared = "T-1-real-car/police-and-weapons";
  assert.deepEqual([2, 3].map((n) => board.showTask(n).target!.branch), [shared, shared]);
  const finish = (who: Actor, id: string, branch: string) => {
    board.update(who, { id, action: "claim" });
    board.save(who, { id, done: "x", next: "y" });
    board.update(who, { id, action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], pushed: true, branch });
    board.update(rev, { id, action: "approve", note: "Tried it.", compared: "Everything that was asked is there, and works together." });
    board.update(who, { id, action: "done", link: "https://github.com/me/games/pull/1" });
  };
  finish(a, "T-2", "p");
  board.bringShared();
  assert.equal(board.tasks().length, 2, "the other part is not ready");
  finish(b, "T-3", "w");
  board.bringShared();
  board.bringShared();
  const join = board.tasks().filter((t) => /^Bring police and weapons/.test(t.title));
  assert.equal(join.length, 1);
  assert.deepEqual([join[0]!.work_branch, join[0]!.target!.branch, join[0]!.assignee], [shared, null, "dev-b"]);
  finish(b, "T-4", shared);
  board.bringShared();
  assert.equal(board.tasks().length, 1, "it is in the main branch now");
  assert.equal(board.editTask(lead, { id: make("Later", { shared: "x" }), shared: "none" }).target!.branch, null);
});

test("the leader searches everything, or one conversation", () => {
  const { board, lead, a } = setup();
  board.createTask(lead, { title: "Windmill hole", summary: "The sails turn.", body: "x" });
  board.post(lead, { to: "general", text: "The windmill turns too fast." });
  board.addOutput("dev-a", { kind: "agent", key: null, text: "I slowed the Windmill down." });
  board.addOutput("dev-a", { kind: "thought", key: null, text: "windmill, hm" });
  board.saveFile(a, { path: "agents/dev-a/notes.md", base64: Buffer.from("100% windmill").toString("base64") });
  const all = board.find({ text: "WINDMILL" });
  assert.deepEqual([all.tasks.length, all.talk.length, all.files.map((f) => f.path)], [1, all.talk.length, ["agents/dev-a/notes.md"]]);
  assert.ok(all.talk.some((m) => m.text === "I slowed the Windmill down.") && all.talk.some((m) => m.text === "The windmill turns too fast.") && !all.talk.some((m) => m.text.includes("hm")));
  assert.deepEqual(board.find({ text: "windmill", place: "dm:dev-a+leader" }).talk.map((m) => m.from), ["dev-a"]);
  board.post(lead, { to: "T-1", text: "Is the windmill red?" });
  const by = board.find({ text: "windmill", by: "dev-a" });
  assert.deepEqual([by.tasks.length, by.talk.map((m) => m.from), by.files.length], [0, ["dev-a"], 1]);
  const tasks = board.find({ text: "windmill", only: "tasks" });
  assert.deepEqual([tasks.tasks.length, tasks.talk.map((m) => m.place), tasks.files.length], [1, ["task:1"], 0]);
  assert.equal(board.find({ text: "t-1", only: "tasks" }).tasks[0]!.id, "T-1");
  const files = board.find({ text: "windmill", only: "files" });
  assert.deepEqual([files.tasks.length, files.talk.length, files.files.length], [0, 0, 1]);
  assert.equal(board.find({ text: "100%" }).files.length, 1);
  assert.equal(board.find({ text: "1%0" }).files.length, 0);
});

test("the page shows which messages woke a member", () => {
  const { board, lead, a } = setup();
  board.inbox(a);
  board.post(lead, { to: "dev-a", text: "Please look at the map." });
  board.addOutput("dev-a", { kind: "board", key: null, text: "[agent-comms board] You are dev-a. You have 1 new board item. Run: board inbox - and act on it." });
  board.inbox(a);
  const row = () => board.output({ seat: "dev-a" }).at(-1) as { about?: { from: string; text: string }[] };
  assert.deepEqual(row().about?.map((m) => [m.from, m.text]), [["lead", "Please look at the map."]]);
});

test("a reviewer can take a rejection back while nothing happened since", () => {
  const { board, enter, lead, a } = setup();
  const reviewer = enter("rev", "reviewer");
  const { id } = board.createTask(lead, { title: "Page", summary: "s", body: "x", assignee: "dev-a", target: "https://github.com/me/game" });
  board.update(a, { id, action: "claim" });
  board.save(a, { id, done: "it", next: "nothing" });
  board.update(a, { id, action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], branch: "page", commit: "abc1234", pushed: true });
  board.inbox(lead);
  board.post(a, { to: id, text: "Checked it against the plan, it matches." });
  assert.equal(board.waiting("lead"), 0, "that asks nothing of anybody");
  board.post(a, { to: id, text: "Is one row enough?" });
  assert.equal(board.waiting("lead"), 1);
  board.update(reviewer, { id, action: "reject", note: "the stub is wrong" });
  assert.throws(() => board.update(enter("rev-b", "reviewer"), { id, action: "approve", link: "https://github.com/me/game/pull/1", note: "fine" }), /is claimed/);
  assert.equal(board.update(reviewer, { id, action: "approve", link: "https://github.com/me/game/pull/1", note: "The stub goes anyway." }).status, "approved");
});

test("a goal is measured by the words of the leader before it is handed in", () => {
  const { board, lead, a } = setup();
  const { id: goal } = board.createTask(LEADER, { kind: "goal", title: "Meals", body: "A week of dinners we like." });
  const { id } = board.createTask(lead, { goal, title: "Page", summary: "s", body: "x", assignee: "dev-a" });
  board.update(a, { id, action: "claim" });
  board.save(a, { id, done: "it", next: "nothing" });
  board.update(a, { id, action: "submit", note: "ok", odd: "The same dinner every day. It is not in the plan." });
  board.update(lead, { id, action: "approve", note: "ok" });
  assert.throws(() => board.update(lead, { id: goal, action: "submit", note: "Open it." }), /A week of dinners we like[^]*T-2: The same dinner every day/);
  assert.match(board.update(lead, { id: goal, action: "submit", note: "Open it.", short: "No search on the internet." })!.evidence!, /Missing, different or odd: No search on the internet/);
  assert.match(board.history("task:1").at(-1)!.text, /No search on the internet/);
});

test("the coordinator asks what a short brief leaves open, before anybody starts", () => {
  const { board, lead } = setup();
  const brief = "Make a car game.";
  const { id } = board.createTask(LEADER, { kind: "goal", title: "Game", body: brief, ask: true });
  const plan = () => board.createTask(lead, { title: "Track", summary: "s", body: "x", goal: id });
  assert.throws(plan, /Ask the leader first/);
  assert.throws(() => board.ask(lead, { id, none: "All clear." }), /too short to be clear/);
  assert.throws(() => board.ask(lead, { id, questions: ["How long is a race?"] }), /what you would choose/);
  assert.throws(() => board.ask(lead, { id, questions: ["Seen from where? | From above, or from behind"] }), /leaves it open again/);
  assert.throws(() => board.ask(lead, { id, questions: ["Seen from where? | From above | From behind"] }), /leaves it open again/);
  board.ask(lead, { id, questions: ["Seen from where? | From above", "How long is a race? | I would choose: two minutes"] });
  assert.deepEqual(board.showTask(1).questions!.list.map((q) => q.choice), ["From above", "Two minutes"]);
  assert.throws(plan, /has not answered/);
  assert.throws(() => board.ask(lead, { id, questions: ["Music? | None"] }), /has not answered/);
  assert.throws(() => board.answer(lead, { id, answers: [] }), /leader/);
  assert.throws(() => board.answer(LEADER, { id, answers: ["From behind the car", " "] }), /Still empty: How long is a race\?/);
  const goal = board.answer(LEADER, { id, answers: ["From behind the car", "Two minutes"] });
  assert.match(goal.body, /Make a car game\.[^]*Seen from where\? From behind the car\n- How long is a race\? Two minutes/);
  assert.equal(goal.questions!.answered, true);
  assert.match(texts(board.inbox(lead).messages).join(), /My answers[^]*Before you plan it, ask what they leave open[^]*--none/);
  // The first answer was not the suggestion, so the coordinator has to look at it before it plans.
  assert.match(texts(board.inbox(LEADER).messages).join(), /Before I plan T-1/);
  assert.throws(plan, /First look at what the leader answered[^]*--question[^]*--none/);
  assert.throws(() => board.ask(lead, { id, questions: ["how long is a race | One hour"] }), /answered "How long is a race\?" already: "Two minutes"/);
  board.ask(lead, { id, questions: ["Opponents? | Three", "Does the camera turn? | Yes, slowly"] });
  assert.equal(board.showTask(1).questions!.round, 2);
  assert.match(texts(board.inbox(LEADER).messages).join(), /2 more questions about T-1/);
  assert.throws(plan, /has not answered/);
  const second = board.answer(LEADER, { id, answers: ["Three", "Never"] });
  assert.match(second.body, /Seen from where\? From behind the car[^]*follow-up questions:\n- Opponents\? Three\n- Does the camera turn\? Never/);
  assert.throws(() => board.ask(lead, { id, questions: ["Seen from where? | From above"] }), /already/, "the first round is not forgotten");
  assert.throws(plan, /First look/);
  assert.throws(() => board.ask(lead, { id, none: "All clear." }), /how you understood/);
  const words = "Three opponents, seen from behind the car with a camera that never turns.";
  assert.equal(board.ask(lead, { id, none: words }).questions!.understood, words);
  assert.match(JSON.stringify(board.taskLog({ id })), /never turns/);
  assert.throws(plan, /beside every sentence[^]*--leaves-out nothing/);
  board.ask(lead, { id, leaves: ["No sound"] });
  assert.match(texts(board.inbox(LEADER).messages).join(), /would leave this out[^]*No sound/);
  assert.throws(plan, /has not answered/);
  assert.match(board.answer(LEADER, { id, answers: ["No, it needs sound"] }).body, /No sound No, it needs sound/);
  assert.throws(plan, /First look/);
  board.ask(lead, { id, none: "Three opponents, and it has the sound of engines." });
  plan();
  assert.throws(() => board.ask(lead, { id, questions: ["Music? | None"] }), /over/);
  const clear = board.createTask(LEADER, { kind: "goal", title: "Clear", body: "Every detail. ".repeat(20), ask: true });
  assert.throws(() => board.ask(lead, { id: clear.id, leaves: ["nothing"] }), /Ask the leader first/);
  board.ask(lead, { id: clear.id, none: "It names all of it.", leaves: ["nothing"] });
  board.createTask(lead, { title: "Part", summary: "s", body: "x", goal: clear.id });
});

test("suggestions taken over as they stand need no second look, and neither do goals from before that rule", () => {
  const { board, lead, db } = setup();
  const goal = () => {
    const { id } = board.createTask(LEADER, { kind: "goal", title: "Game", body: "Make a game.", ask: true });
    board.ask(lead, { id, questions: ["Music? | None"] });
    return id;
  };
  const plan = (id: string) => board.createTask(lead, { title: `Part of ${id}`, summary: "s", body: "x", goal: id, anyway: true });
  const same = goal();
  board.answer(LEADER, { id: same, answers: ["None"] });
  assert.match(texts(board.inbox(lead).messages).join(), /so plan it/);
  board.ask(lead, { id: same, leaves: ["nothing"] });
  plan(same);
  // Later it is news, and nobody stops for it.
  board.ask(lead, { id: same, leaves: ["No phones"] });
  assert.match(texts(board.inbox(LEADER).messages).join(), /leaves this out or limits it[^]*No phones/);
  board.createTask(lead, { title: "Another", summary: "s", body: "x", goal: same });
  board.ask(lead, { id: same, leaves: ["No tablets"] });
  assert.deepEqual(board.showTask(Number(same.slice(2))).questions!.list.map((q) => q.answer), ["", ""], "both wait for one answer");
  assert.match(board.answer(LEADER, { id: same, answers: ["No, it needs phones", "Yes, that is all right"] }).body, /No phones No, it needs phones/);
  assert.match(texts(board.inbox(lead).messages).join(), /chose otherwise here[^]*No phones[^]*change the plan/);
  board.createTask(lead, { title: "Third", summary: "s", body: "x", goal: same });
  // A goal without questions gets them too.
  const quiet = board.createTask(LEADER, { kind: "goal", title: "Quiet", body: "x" }).id;
  board.ask(lead, { id: quiet, leaves: ["No sound"] });
  board.createTask(lead, { title: "Fourth", summary: "s", body: "x", goal: quiet });
  assert.match(board.answer(LEADER, { id: quiet, answers: ["Yes, that is all right"] }).body, /No sound/);
  const old = goal();
  board.answer(LEADER, { id: old, answers: ["Loud"] });
  assert.throws(() => plan(old), /First look/);
  db.prepare("UPDATE tasks SET questions = json_remove(questions, '$.decided', '$.before') WHERE id = ?").run(Number(old.slice(2)));
  board.ask(lead, { id: old, leaves: ["nothing"] });
  plan(old);
});

test("after five rounds the coordinator says how it understood the leader, and plans", () => {
  const { board, lead } = setup();
  const { id } = board.createTask(LEADER, { kind: "goal", title: "Game", body: "Make a game.", ask: true });
  // A task of the leader's own does not end the time for questions.
  board.createTask(LEADER, { title: "Logo", body: "x", goal: id });
  for (let round = 1; round <= 5; round++) {
    board.ask(lead, { id, questions: [`Level ${round}? | A forest`] });
    board.answer(LEADER, { id, answers: ["Something else"] });
  }
  assert.throws(() => board.ask(lead, { id, questions: ["Level 6? | A forest"] }), /over[^]*--none/);
  assert.throws(() => board.createTask(lead, { title: "Track", summary: "s", body: "x", goal: id }), /asked 5 times/);
  board.ask(lead, { id, none: "Five levels, and none of them is a forest.", leaves: ["nothing"] });
  board.createTask(lead, { title: "Track", summary: "s", body: "x", goal: id });
});

test("a new VM gets a name that no other board has", () => {
  const { board } = setup();
  const name = board.nameForVm("", "dev-a");
  assert.match(name, /^dev-a-[a-z2-9]{5}$/);
  assert.notEqual(board.nameForVm("", "dev-a"), name);
  assert.match(board.nameForVm("", "a-very-long-name"), /^[a-z][a-z0-9-]{0,14}$/);
  assert.match(board.nameForVm(undefined, "9lives"), /^agent-/);
});

test("the size of a goal says how many agents the coordinator may take on", () => {
  const board = new Board(openDatabase(":memory:"));
  const lead = board.login(board.join({ code: board.openSeat(LEADER, { name: "lead", role: "coordinator" }).code, thread: "t" }).token);
  assert.throws(() => board.hire(lead, { name: "dev-a" }), /no open goal/);
  assert.throws(() => board.createTask(LEADER, { kind: "goal", title: "Game", body: "x", scale: "huge" }), /quick, normal, thorough/);
  const goal = board.createTask(LEADER, { kind: "goal", title: "Game", body: "x", scale: "quick" });
  assert.match(goal.size!, /at most 2 agents/);
  assert.equal(board.hire(lead, { name: "dev-a" }), "dev-a");
  assert.equal(board.hire(lead, { name: "dev-a" }), "dev-a", "it can be tried again");
  assert.equal(board.hire(lead, { name: "pr", role: "pr" }), "pr");
  assert.throws(() => board.hire(lead, { name: "dev-b" }), /You have dev-a, pr/);
  board.editTask(LEADER, { id: goal.id, scale: "normal" });
  assert.equal(board.hire(lead, { name: "dev-b" }), "dev-b");
});

test("the leader says whether the coordinator may add VMs, and how many", () => {
  const board = new Board(openDatabase(":memory:"));
  const lead = board.login(board.join({ code: board.openSeat(LEADER, { name: "lead", role: "coordinator" }).code, thread: "t" }).token);
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "x" });
  assert.deepEqual(board.vmRule(), { may: "yes", most: 0 });
  assert.throws(() => board.setVmRule(lead, { may: "yes" }), /leader/i);
  assert.throws(() => board.setVmRule(LEADER, { may: "yes", most: 1.5 }), /whole number/);
  board.setVmRule(LEADER, { may: "no" });
  assert.throws(() => board.hire(lead, { name: "ann" }), /nobody can be taken on/);
  board.setVmRule(LEADER, { may: "ask", most: "" });
  assert.equal(board.hire(lead, { name: "ann" }), "ann");
  assert.ok(texts(board.notifications() as never).some((words) => /wants to take on ann, who needs a VM/.test(words)));
  assert.throws(() => board.hire(lead, { name: "ann" }), /was asked for a VM for ann/);
  board.setVmRule(LEADER, { may: "yes", most: "1" });
  board.addVm(LEADER, { name: "one", address: "10.87.0.21" });
  assert.throws(() => board.hire(lead, { name: "bob" }), /allows 1 VM, and they are all there/);
});

test("alerts stay in the order they came, read or not", () => {
  const { board, a, b } = setup();
  board.post(a, { to: "leader", text: "first" });
  board.post(b, { to: "leader", text: "second" });
  board.post(a, { to: "leader", text: "third" });
  const order = () => board.notifications().map((n) => n.text);
  assert.deepEqual(order(), ["third", "second", "first"]);
  board.markRead(board.notifications()[0]!.place);
  assert.deepEqual(board.notifications().map((n) => n.unread), [false, true, false]);
  assert.deepEqual(order(), ["third", "second", "first"]);
  for (let i = 0; i < 45; i++) board.post(a, { to: "leader", text: `later ${i}` });
  board.markRead(board.notifications()[0]!.place);
  assert.equal(order().length, 41);
  assert.equal(order().at(-1), "second", "an old unread one stays");
});

test("the leader chooses the model of a new agent before it starts", () => {
  const { board, lead } = setup();
  board.openSeat(LEADER, { name: "nova", choices: { model: "small", thinking: "" } });
  assert.deepEqual(board.agentOf("nova").own, { model: "small" });
  assert.throws(() => board.openSeat(LEADER, { name: "luna", choices: { mode: "ask" } }), /no choice "mode"/);
  board.openSeat(lead, { name: "comet", choices: { model: "small" } });
  assert.deepEqual(board.agentOf("comet").own, {});
});

test("a coordinator hears who is free before it may wait", () => {
  const { board, pass } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  board.createTask(LEADER, { title: "Skeleton", body: "x", assignee: "dev-a" });
  board.createTask(LEADER, { title: "World", body: "x", depends_on: ["T-1"] });
  board.update({ name: "dev-a", role: "dev" }, { id: "T-1", action: "claim" });
  pass(1);
  const wait = () => board.report(lead, { as: "waiting", note: "For T-1.", looked: "All of it." });
  assert.throws(wait, /dev-b has nothing to do.*T-2 cannot start yet, so cut off from them/);
  // Something always changes in a team at work. It was asked, it looked, and that is enough.
  pass(1);
  board.createTask(LEADER, { title: "Police", body: "x", depends_on: ["T-2"] });
  wait();
  assert.equal(board.resting("lead"), "For T-1.");
});

test("the task of a developer who is off duty goes to somebody who works", () => {
  const { board, pass } = housed();
  const a = { name: "dev-a", role: "dev" as const };
  board.createTask(LEADER, { title: "Road", body: "x", assignee: "dev-a" });
  board.createTask(LEADER, { title: "Sky", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
  pass(9);
  board.passOnWork();
  assert.equal(board.current("dev-a")?.id, 1, "a short break changes nothing");
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  pass(2);
  board.passOnWork();
  assert.equal(board.current("dev-a")?.id, 1, "nor does a stop of everybody");
  board.setDuty(LEADER, { seat: "dev-b", duty: "on" });
  board.passOnWork();
  assert.equal(board.current("dev-a"), undefined);
  pass(1);
  board.offerTasks();
  assert.deepEqual(board.tasks().map((t) => [t.id, t.status, t.assignee]).sort(), [["T-1", "open", "dev-b"], ["T-2", "open", null]]);
  assert.match(board.history("task:1").map((m) => m.text).join(" "), /dev-a is off duty, so T-1 is free.*pushed is on the branch/);
});

test("work that is sent back to somebody who only reviews now goes to a developer", () => {
  const { board, pass } = housed();
  const [a, b] = [{ name: "dev-a", role: "dev" as const }, { name: "dev-b", role: "dev" as const }];
  for (const title of ["Road", "Sky"]) board.createTask(LEADER, { title, body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.save(a, { id: "T-1", done: "all", next: "review" });
  board.update(a, { id: "T-1", action: "submit", note: "It is done and works.", branch: "t-1", commit: "abcdef1", pushed: true });
  board.setWorks(LEADER, { scope: "agent", target: "dev-a", works: just(2) });
  board.update(LEADER, { id: "T-1", action: "reject", note: "The road ends in the grass." });
  assert.equal(board.current("dev-a")?.id, 1);
  board.passOnWork();
  assert.equal(board.current("dev-a"), undefined);
  const said = () => board.history("task:1").map((m) => m.text).join(" ");
  assert.match(said(), /dev-a only reviews now, so T-1 is free.*pushed is on the branch/);
  assert.doesNotMatch(said(), /mark it/);
  pass(1);
  board.offerTasks();
  board.update(b, { id: "T-1", action: "claim" });
  // A change of the role alone does the same. With nobody left for ordinary coding, it needs a mark.
  board.setWorks(LEADER, { scope: "agent", target: "dev-a", works: just(4) });
  board.placeSeat(LEADER, { name: "dev-b", role: "pr" });
  board.passOnWork();
  assert.equal(board.current("dev-b"), undefined);
  assert.match(said(), /dev-b only reviews now, so T-1 is free.*edit T-1 --for hard --why/);
});
test("a task goes only to who does its kind of work", () => {
  const { board, pass } = housed();
  const [lead, a, b] = [{ name: "lead", role: "coordinator" as const }, { name: "dev-a", role: "dev" as const }, { name: "dev-b", role: "dev" as const }];
  const car = (more: object) => board.createTask(lead, { title: "Car", summary: "A car that looks real.", body: "x", ...more });
  const tick = (actor: Actor, scope: string, target: string, works: unknown) => board.setWorks(actor, { scope, target, works });
  assert.throws(() => tick(lead, "agent", "dev-a", just(4)), /leader/);
  assert.deepEqual(board.does(board.seat("dev-a")), [1, 2, 4, 5, 6], "a built-in role does everything until the leader chooses");
  board.createTask(LEADER, { title: "Menu", body: "x", assignee: "dev-a" });
  tick(LEADER, "agent", "dev-a", just(4));
  tick(LEADER, "role", "dev", [1, 2, 5]);
  assert.equal(board.tasks()[0]!.assignee, null, "what it did not begin goes to somebody else");
  const news = board.history("#announcements").map((m) => m.text).join(" ");
  assert.match(news, /- dev-a: Hard tasks[^-]*mark those.*--for hard --why/);
  assert.match(news, /- dev-b: Coding, Reviews and 3D tasks/);
  assert.match(board.roleText("lead"), /- --for hard: dev-a\n- --for 3d: dev-b/);
  assert.match(board.roleText("dev-a"), /## Hard tasks\n\nFind out first/);
  assert.doesNotMatch(board.roleText("dev-b"), /## Hard tasks/);
  assert.throws(() => car({ work: "hard" }), /why/);
  assert.throws(() => car({ work: "music", work_why: "x" }), /There is: Hard tasks, 3D tasks/);
  car({ work: "hard", work_why: "Shapes" });
  assert.throws(() => board.update(a, { id: "T-1", action: "claim" }), /dev-a does only Hard tasks.*edit T-1 --for hard/);
  assert.throws(() => board.update(b, { id: "T-2", action: "claim" }), /waits for dev-a/);
  assert.throws(() => board.update(lead, { id: "T-2", action: "assign", to: "dev-b" }), /waits for dev-a/);
  assert.throws(() => board.placeSeat(lead, { name: "dev-a", role: "pr" }), /role stays/);
  pass(1);
  board.offerTasks();
  const given = () => Object.fromEntries(board.tasks().map((t) => [t.id, t.assignee]));
  assert.deepEqual(given(), { "T-1": "dev-b", "T-2": "dev-a" });
  board.editTask(LEADER, { id: "T-2", work: "" });
  assert.equal(given()["T-2"], null, "without the mark it is for the others");
  // With nobody there for it, it waits, and the leader and the coordinator hear it once.
  board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
  board.editTask(LEADER, { id: "T-2", work: "hard" });
  assert.throws(() => board.update(b, { id: "T-2", action: "claim" }), /waits for somebody who does that/);
  pass(1);
  board.offerTasks();
  board.offerTasks();
  assert.equal(board.history("task:2").filter((m) => m.text.includes("nobody who is on duty does Hard tasks")).length, 1);
  assert.equal(given()["T-2"], null);
});

test("a saved setup gives everybody back what they had", () => {
  const { board, db } = housed();
  const row = (name: string) => { const s = board.seat(name); return [s.role_name, s.reports_to, s.duty, s.program, board.agentOf(name).own, s.works]; };
  const changes = (n = 0) => board.lineups()[n]!.changes.map((c) => `${c.who} ${c.field}`);
  board.setChoice("dev-a", "model", "large");
  board.setWorks(LEADER, { scope: "agent", target: "dev-a", works: just(1, 4) });
  board.setWorks(LEADER, { scope: "model", target: "large", program: "vibe", works: { 4: "no" } });
  const { id } = board.saveLineup(LEADER, { name: "Builders" });
  assert.deepEqual(changes(), []);
  assert.throws(() => board.saveLineup(LEADER, { name: "builders" }), /has this name/);
  assert.throws(() => board.saveLineup({ name: "lead", role: "coordinator" }, { name: "x" }), /Only the leader/);
  const before = ["dev-a", "dev-b"].map(row);
  // Another team: dev-a reviews on another program, dev-b is off, and both roles and models are ticked differently.
  board.setProgram(LEADER, { seat: "dev-a", program: "claude", choices: { model: "opus" } });
  board.placeSeat(LEADER, { name: "dev-a", role: "reviewer", reports_to: "lead" });
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  board.setWorks(LEADER, { scope: "role", target: "dev", works: [1] });
  board.setWorks(LEADER, { scope: "model", target: "large", program: "vibe", works: null });
  const other = board.saveLineup(LEADER, { name: "Reviews" }).id;
  assert.deepEqual(changes(), ["dev-a role", ...(before[0]![1] === "lead" ? [] : ["dev-a reports_to"]), "dev-a program", "dev-a model", "dev-a works", "dev-b duty", "2 works", "large works"]);
  board.setSession("dev-a", "s-1");
  assert.deepEqual(board.useLineup(LEADER, { id }), { on: ["dev-b"] });
  // Its program changes later, when its turn is over. That counts as done already.
  assert.deepEqual([changes(), board.seat("dev-a").program, board.agentOf("dev-a").session], [[], "claude", "s-1"]);
  const next = JSON.parse(board.seat("dev-a").next!) as { program: string; choices: object };
  assert.deepEqual(next, { program: "vibe", choices: { model: "large" } });
  board.setProgram(LEADER, { seat: "dev-a", ...next });
  assert.deepEqual([board.seat("dev-a").next, board.agentOf("dev-a").session], [null, null]);
  assert.deepEqual(["dev-a", "dev-b"].map(row), before);
  // Staying on the program takes the change back.
  board.useLineup(LEADER, { id: other });
  assert.equal(board.setProgram(LEADER, { seat: "dev-a", program: "vibe" }), false);
  assert.equal(board.seat("dev-a").next, null);
  board.useLineup(LEADER, { id });
  // A new name goes along. Who joined later stays, also when its boss is no coordinator any more, and who left is left out.
  board.renameSeat(LEADER, { name: "dev-b", to: "robin" });
  assert.deepEqual(changes(), []);
  board.openSeat(LEADER, { name: "boss", role: "coordinator" });
  board.openSeat(LEADER, { name: "new", reports_to: "boss" });
  board.placeSeat(LEADER, { name: "dev-a", role: "coordinator" });
  board.openSeat(LEADER, { name: "late", reports_to: "dev-a" });
  board.removeSeat(LEADER, { name: "robin" });
  const [saved] = board.lineups();
  assert.deepEqual([saved!.gone, saved!.joined], [["robin"], ["boss", "late", "new"]]);
  board.useLineup(LEADER, { id });
  assert.deepEqual([board.seat("dev-a").role, board.seat("late").reports_to, board.seat("new").reports_to], ["dev", null, "boss"]);
  board.saveLineup(LEADER, { id, now: true });
  board.saveLineup(LEADER, { id, name: "Makers" });
  assert.deepEqual([board.lineups()[0]!.name, board.lineups()[0]!.gone], ["Makers", []]);
  board.deleteLineup(LEADER, { id });
  assert.throws(() => board.useLineup(LEADER, { id }), /no such setup/);
  assert.equal(db.prepare("SELECT count(*) n FROM lineups").get()!.n, 1);
});

test("an exception of an agent goes before one of its model, and that before the role", () => {
  const { board } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  const set = (scope: string, target: string, works: unknown) => board.setWorks(LEADER, { scope, target, program: "vibe", works });
  const how = (name: string) => board.worksFrom(board.seat(name)).map((one) => `${one.id} ${one.value} ${one.from}`);
  const role = (name: string) => board.seat(name).role;
  set("role", "dev", [1, 4]);
  assert.deepEqual(how("dev-a"), ["1 yes role", "2 no role", "3 no role", "4 yes role", "5 no role", "6 no role"]);
  set("model", "small", { 4: "no", 5: "yes" });
  assert.deepEqual(board.does(board.seat("dev-a")), [1, 4], "it runs on another model");
  board.noteModel("dev-a", "small");
  assert.deepEqual(how("dev-a"), ["1 yes role", "2 no role", "3 no role", "4 no model", "5 yes model", "6 no role"]);
  board.setChoice("dev-a", "model", "large");
  assert.deepEqual(board.does(board.seat("dev-a")), [1, 4], "what is chosen goes before what it ran on last");
  board.setChoice("dev-a", "model", "");
  set("agent", "dev-a", { 4: "first" });
  assert.deepEqual(how("dev-a"), ["1 yes role", "2 no role", "3 no role", "4 first agent", "5 yes model", "6 no role"]);
  // What the role does later still counts wherever there is no exception.
  set("role", "dev", [1, 4, 6]);
  assert.deepEqual(how("dev-a").slice(3), ["4 first agent", "5 yes model", "6 yes role"]);
  set("agent", "dev-a", null);
  assert.equal(how("dev-a")[3], "4 no model");
  // The role follows what is left, also with a model.
  set("model", "small", { 1: "no", 2: "yes", 4: "no" });
  assert.deepEqual([role("dev-a"), role("dev-b")], ["pr", "dev"]);
  set("model", "small", {});
  assert.deepEqual([role("dev-a"), board.seat("dev-a").home_role], ["dev", null]);
  assert.throws(() => set("agent", "dev-a", { 1: "no", 4: "no" }), /nothing is left that dev-a can do/);
  assert.equal(board.seat("dev-a").works, null);
  assert.throws(() => set("agent", "dev-a", { 1: "maybe" }), /yes, no or first/);
  assert.throws(() => set("agent", "dev-a", [1]), /no such kind/);
  assert.throws(() => set("agent", "dev-a", { 2: "first" }), /no kind of task/);
  assert.throws(() => set("agent", "dev-a", { 3: "yes" }), /Give it the role Coordinator/);
  assert.throws(() => set("agent", "lead", { 1: "yes" }), /checks their own plan/);
  assert.throws(() => set("role", "coordinator", [6, 1]), /plans, and does no tasks/);
  assert.throws(() => set("role", "dev", [2]), /leave Coding/);
  assert.throws(() => set("role", "dev", []), /leave Coding/);
  assert.throws(() => set("role", "reviewer", [1]), /leave Reviews/);
  assert.throws(() => set("role", "reviewer", [2, 3]), /does not plan/);
  // The coordinator lends it to the reviews. It comes back to what it was.
  set("role", "dev", [1, 2]);
  board.placeSeat(lead, { name: "dev-b", role: "pr" });
  assert.deepEqual([role("dev-b"), board.seat("dev-b").home_role, ...board.does(board.seat("dev-b"))], ["pr", 2, 1, 2]);
  set("role", "dev", [1]);
  assert.equal(role("dev-b"), "dev");
  assert.throws(() => board.placeSeat(lead, { name: "dev-b", role: "pr" }), /its role stays/, "the leader chose what this role does");
  // Another role ends its exceptions.
  set("agent", "dev-b", { 5: "first" });
  board.placeSeat(LEADER, { name: "dev-b", role: "reviewer" });
  assert.deepEqual([role("dev-b"), board.seat("dev-b").works], ["pr", null]);
});

test("who does a kind of work first gets such tasks before the others", () => {
  const { board, pass } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  board.setWorks(LEADER, { scope: "agent", target: "dev-b", works: { 5: "first" } });
  assert.match(board.roleText("lead"), /- --for 3d: dev-b first, then dev-a$/);
  const car = (n: number) => board.createTask(lead, { title: `Car ${n}`, summary: "A car.", body: "x", work: "3d", work_why: "Shapes" });
  car(1), car(2);
  pass(1);
  board.offerTasks();
  assert.deepEqual(["T-1", "T-2"].map((id) => board.tasks().find((t) => t.id === id)!.assignee), ["dev-b", "dev-a"], "the others take what is left, so that nothing waits");
});

test("the leader makes kinds of work with a text of their own", () => {
  const { board } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  assert.throws(() => board.saveWorkKind(lead, { name: "Sound" }), /leader/);
  const { id } = board.saveWorkKind(LEADER, { name: "Sound", text: "Listen to it." });
  for (const name of ["sound", "hard"]) assert.throws(() => board.saveWorkKind(LEADER, { name }), /has this name/);
  assert.match(board.roleText("lead"), /--for "Sound": nobody does this now/);
  board.setWorks(LEADER, { scope: "agent", target: "dev-a", works: just(1, id) });
  assert.match(board.roleText("dev-a"), /## Sound\n\nListen to it/);
  board.createTask(lead, { title: "Horn", summary: "It honks.", body: "x", work: "sound", work_why: "It is a sound." });
  board.saveWorkKind(LEADER, { id, name: "Sound and music", text: "Listen twice." });
  assert.equal(board.showTask(1).marked_for, "Sound and music");
  assert.throws(() => board.deleteWorkKind(LEADER, { id }), /T-1 is marked/);
  assert.throws(() => board.deleteWorkKind(LEADER, { id: 4 }), /stays/);
  assert.equal(board.saveWorkKind(LEADER, { id: 4, name: "Other", text: "Think." }).name, "Hard tasks");
  board.editTask(lead, { id: "T-1", work: "none" });
  board.setWorks(LEADER, { scope: "agent", target: "dev-b", works: { [id]: "yes" } });
  board.deleteWorkKind(LEADER, { id });
  assert.deepEqual([board.does(board.seat("dev-a")), board.does(board.seat("dev-b"))], [[1], [1, 2, 4, 5, 6]], "what is left still counts");
});

test("only who may do that opens pull requests in somebody else's repository", () => {
  const { board, enter, lead, a, b } = setup();
  const rev = enter("rev", "reviewer");
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  const tick = (target: string, works: number[]) => board.setWorks(LEADER, { scope: "agent", target, works: just(...works) });
  const link = "https://github.com/them/game/pull/7";
  const handIn = (title: string) => {
    const { id } = board.createTask(lead, { title, summary: "s", body: "x", assignee: "dev-a", target: "https://github.com/me/game", upstream: "https://github.com/them/game" });
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "it", next: "nothing" });
    told(rev);
    board.update(a, { id, action: "submit", note: "tests pass", odd: "nothing", decided: ["nothing"], branch: "part", commit: "abc1234", pushed: true });
    return id;
  };
  tick("dev-a", [1, 2]), tick("rev", [1, 2]), board.setWorks(LEADER, { scope: "agent", target: "lead", works: { 6: "no" } });
  const id = handIn("Lights");
  assert.match(told(rev), /Good: approve T-1/);
  assert.throws(() => board.update(rev, { id, action: "pr", link, note: "Good." }), /may not open pull requests in the repository.*approve T-1/);
  board.update(rev, { id, action: "approve", note: "Good." });
  assert.match(told(b), /T-1 is approved\. Open its pull request, then run: pr T-1/);
  assert.throws(() => board.update(a, { id, action: "pr", link }), /may not open/);
  assert.equal(board.update(b, { id, action: "pr", link }).link, link);
  // With nobody there for it, the leader hears it.
  tick("dev-b", [1, 2]);
  board.update(rev, { id: handIn("Rain"), action: "approve", note: "Good." });
  assert.match(board.history("task:2").map((m) => m.text).join(" "), /nobody who is on duty may open Upstream pull requests/);
});

test("a large answer asks the database each thing once, and says the same", () => {
  const { board, a } = housed();
  for (const title of ["Road", "Sky", "Sea"]) board.createTask(LEADER, { title, body: "x" });
  board.update(a, { id: "T-1", action: "claim" });
  const look = () => [board.tasks(), board.seats().map((s) => [board.idle(s.name), board.resting(s.name), board.reviewing(s.name)])];
  assert.deepEqual(board.reading(look), look());
  board.reading(() => {
    assert.equal(board.tasks().length, 3);
    board.createTask(LEADER, { title: "Moon", body: "x" });
    assert.equal(board.tasks().length, 4, "a change is seen at once");
  });
});

test("a task stays with who is at work on it", () => {
  const { board, pass } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  board.createTask(lead, { title: "Intro", body: "x", summary: "s", assignee: "dev-a" });
  board.update({ name: "dev-a", role: "dev" }, { id: "T-1", action: "claim" });
  board.addOutput("dev-a", { kind: "tool", key: "k", title: "bash: ls", text: "" });
  const move = (to: string) => board.update(lead, { id: "T-1", action: "assign", to });
  assert.throws(() => move("dev-b"), /dev-a works on T-1 right now/);
  pass(6);
  move("dev-b");
  assert.equal(board.showTask(1).assignee, "dev-b", "who went quiet can lose it");
});

test("the leader sees why a member does nothing", () => {
  const { board } = housed();
  const why = (name: string) => board.idle(name)?.why;
  assert.match(why("dev-a")!, /No task is left/);
  board.createTask(LEADER, { title: "Skeleton", body: "x", assignee: "dev-a" });
  board.createTask(LEADER, { title: "World", body: "x", depends_on: ["T-1"] });
  board.createTask(LEADER, { title: "Police", body: "x", depends_on: ["T-2"] });
  assert.match(why("dev-a")!, /T-1 can start/);
  board.update({ name: "dev-a", role: "dev" }, { id: "T-1", action: "claim" });
  assert.equal(board.idle("dev-a"), null);
  assert.deepEqual(board.idle("dev-b"), { waits: true, why: "T-2, T-3 cannot start before T-1 (dev-a works on it)." });
  assert.match(why("lead")!, /works on T-1/);
  assert.equal(board.idle("lead")!.waits, false, "it handed out everything, so there is nothing it waits for");
  board.save({ name: "dev-a", role: "dev" }, { id: "T-1", done: "x", next: "y" });
  board.update({ name: "dev-a", role: "dev" }, { id: "T-1", action: "submit", note: "ok" });
  assert.match(why("dev-a")!, /cannot start before T-1.* It handed in T-1/);
});

test("a coordinator is asked for work only for what is still open", () => {
  const { board, pass } = housed();
  const lead = { name: "lead", role: "coordinator" as const };
  const clear = () => { board.inbox(lead); board.inbox(lead); };
  const asked = () => { pass(1); board.askForWork(); const words = texts(board.inbox(lead).messages).join(); clear(); return words; };
  board.saveProject(LEADER, { name: "Golf", about: "make a golf game" });
  board.saveProject(LEADER, { name: "Car", about: "make a car game" });
  const old = board.createTask(LEADER, { kind: "goal", title: "Golf", body: "make a golf game", project: "Golf" });
  const goal = board.createTask(LEADER, { kind: "goal", title: "Car", body: "make a car game", project: "Car" });
  board.update(LEADER, { id: old.id, action: "done" });
  clear();
  const words = asked();
  assert.match(words, /make a car game/);
  assert.doesNotMatch(words, /golf/i);
  board.update(LEADER, { id: goal.id, action: "done" });
  clear();
  assert.equal(asked(), "", "everything is finished");
});

test("the leader sees the first version, and the last review stands beside what was asked", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("pr-1", "pr");
  const link = "https://github.com/me/game/pull/1";
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  const leader = () => texts(board.read(LEADER, { id: "task:1" }).messages!).join("\n");
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "It must look like a real road.", target: "https://github.com/me/game" });
  for (const title of ["Plain", "Fine"]) board.createTask(lead, { summary: "s", goal: "T-1", title, body: "x" });
  const make = (id: string) => {
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "x", next: "y", branch: `b-${id}` });
    board.update(a, { id, action: "submit", note: "ok", odd: "nothing", decided: ["nothing"], pushed: true });
  };
  make("T-2");
  assert.doesNotMatch(told(pr), /real road/);
  board.update(pr, { id: "T-2", action: "approve", link, note: "drove it" });
  board.update(a, { id: "T-2", action: "done", note: "ok" });
  assert.match(leader(), /first version of T-1 is there/);
  make("T-3");
  assert.match(told(pr), /last task of T-1[^]*It must look like a real road/);
  assert.throws(() => board.update(pr, { id: "T-3", action: "approve", link, note: "drove it", compared: "fine" }), /--compared/);
  board.update(pr, { id: "T-3", action: "approve", link, note: "drove it", compared: "The road has lanes and wear, a stranger calls it a road." });
  assert.match(leader(), /a stranger calls it a road/);
  board.update(a, { id: "T-3", action: "done", note: "ok" });
  assert.equal(leader().match(/first version/g)!.length, 1);
});

test("a decision that nobody asked for is an open question: the work goes on, the goal is not finished", () => {
  const { board, enter, lead, a } = setup();
  const pr = enter("pr-1", "pr");
  const link = "https://github.com/me/game/pull/1";
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "Add guns.", target: "https://github.com/me/game" });
  for (const title of ["Gun", "Collect ammo"]) board.createTask(lead, { summary: "s", goal: "T-1", title, body: "x" });
  board.update(a, { id: "T-2", action: "claim" });
  board.save(a, { id: "T-2", done: "x", next: "y", branch: "gun" });
  const submit = (decided?: string[]) => board.update(a, { id: "T-2", action: "submit", note: "ok", odd: "nothing", pushed: true, decided });
  assert.throws(() => submit(), /What did you decide yourself/);
  assert.throws(() => submit(["Ammo?"]), /what you would choose/);
  assert.throws(() => submit(["You play the game for a while. Do people walk there? | Yes, on seeded edges"]), /"seeded" says how it is made/);
  assert.throws(() => submit(["You play the game for a while. Which file? | It stands in guns.js"]), /says how it is made/);
  assert.throws(() => submit([`You play the game for a while. Do people walk there? | Yes${", and there".repeat(12)}`]), /Too long/);
  submit(["You play the game for a while. Does the gun run out of ammo? | No, it shoots without end"]);
  assert.equal(board.showTask(2).status, "submitted");
  // What a member chose is listed, and asks the leader nothing.
  assert.deepEqual(board.showTask(1).questions!.chosen!.map((q) => [q.by, q.at, q.choice]), [["dev-a", "T-2", "No, it shoots without end"]]);
  assert.equal(board.showTask(1).questions!.answered, true);
  assert.doesNotMatch(texts(board.inbox(LEADER).messages).join("\n"), /shoots without end/);
  assert.throws(() => board.openQuestion(pr, { id: "T-2", questions: ["You play the game for a while. Can you collect ammo? | No"], needs: "permission" }), /Only the coordinator/);
  board.openQuestion(pr, { id: "T-2", questions: ["You play the game for a while. Is the gun loud? | Quiet"] });
  told(lead);
  const other = board.overrule(LEADER, { id: "T-1", question: "Is the gun loud?", answer: "Loud" });
  assert.deepEqual([other.questions!.answered, other.questions!.chosen!.length], [true, 1]);
  assert.match(other.body, /Is the gun loud\? Loud/);
  assert.match(told(lead), /It was: Quiet \(T-2\)/);
  assert.throws(() => board.overrule(LEADER, { id: "T-1", question: "Is the gun loud?", answer: "Loud" }), /no choice/);
  // The coordinator chooses too. The leader is asked only for what nobody else can give.
  board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Are people made of blocks? | No, they look real"] });
  assert.deepEqual([board.showTask(1).questions!.answered, board.showTask(1).questions!.chosen!.at(-1)!.by], [true, "lead"]);
  assert.throws(() => board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Is it dark? | No"], holds: ["T-3"] }), /No task waits for a choice/);
  assert.throws(() => board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Is it dark? | No"], needs: "opinion" }), /one of: account, key, money, permission/);
  assert.throws(() => board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Is it dark? | No"], needs: "money" }), /First read T-1 again/);
  board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Do people fall when hit? | Yes"], needs: "permission", looked: "nothing" });
  board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Can you collect ammo? | No"], holds: ["T-3"], needs: "permission", looked: "nothing" });
  board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. can you collect ammo? | Yes"], needs: "permission", looked: "nothing" });
  assert.deepEqual(board.showTask(1).questions!.list.map((q) => [q.by, q.at]), [["lead", "T-2"], ["lead", "T-2"]], "the same one is asked once");
  assert.match(texts(board.inbox(LEADER).messages).join("\n"), /I chose: Yes/);
  assert.throws(() => board.openQuestion(lead, { id: "T-2", questions: ["You play the game for a while. Sound? | Loud"], holds: ["T-2"], needs: "permission", looked: "nothing" }), /still has to start/);
  // The gun gets merged, and only what needs the answer waits.
  board.update(pr, { id: "T-2", action: "approve", link, note: "shot it" });
  board.update(a, { id: "T-2", action: "done", note: "ok" });
  assert.throws(() => board.update(a, { id: "T-3", action: "claim" }), /leader must answer first: "Can you collect ammo\?"/);
  assert.throws(() => board.answer(LEADER, { id: "T-1", answers: ["", ""] }), /at least one/);
  told(lead);
  const one = board.answer(LEADER, { id: "T-1", questions: ["Can you collect ammo?"], answers: ["Yes, from boxes"] });
  assert.match(one.body, /open questions:\n- You play the game for a while\. Can you collect ammo\? Yes, from boxes/);
  assert.equal(one.questions!.answered, false);
  assert.match(told(lead), /It was: No \(T-2\)/);
  board.update(a, { id: "T-3", action: "claim" });
  board.update(lead, { id: "T-3", action: "cancel", note: "x" });
  const hand = () => board.update(lead, { id: "T-1", action: "submit", note: "open it", short: "nothing" });
  assert.throws(hand, /not answered these yet[^]*people fall/);
  board.askForWork();
  board.askForWork();
  assert.equal(texts(board.inbox(LEADER).messages).filter((t) => /Only your answers are missing/.test(t)).length, 1);
  assert.throws(() => board.openQuestion(lead, { id: "T-1", questions: ["One", "Two", "Three"].map((n) => `You play the game for a while. Is there a level ${n}? | Yes`), needs: "money", looked: "nothing" }), /more than 3 are too many/);
  board.dismissAll(LEADER, { id: "T-1" });
  assert.match(told(lead), /what was chosen, so go on/);
  assert.throws(() => board.update(lead, { id: "T-1", action: "submit", note: "open it" }), /The team chose this itself[^]*Are people made of blocks\? No, they look real \(T-2\)/);
  assert.equal(hand().status, "submitted");
});

test("a question that the leader does not understand goes back, and only the leader dismisses one", () => {
  const { db, board, lead, b } = setup();
  const told = (actor: Actor) => texts(board.inbox(actor).messages).join("\n");
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "Add guns.", target: "https://github.com/me/game" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Camera", body: "x" });
  const ask = (actor: Actor, line?: string, instead?: string) => board.openQuestion(actor, { id: "T-2", questions: line ? [line] : undefined, instead, needs: "permission", looked: "nothing" });
  const list = () => board.showTask(1).questions!.list;
  assert.throws(() => ask(lead, "Camera pull: near or far? | Near"), /not a question/);
  assert.throws(() => ask(lead, "Fog density as near or thick? | Near"), /not a question/);
  assert.throws(() => ask(lead, "Does the camera pull in? | Yes"), /too vague/);
  ask(lead, "You play the game for a while. Does the camera pull in? | Yes");
  ask(lead, "You play the game for a while. How loud is a click? | Quiet");
  ask(lead, "You play the game for a while. When it rains, do people run or walk? | Run");
  assert.throws(() => ask(lead, "You play the game for a while. Does it move? | Yes", "Does the camera pull in?"), /stays as it is/);
  told(lead);
  assert.throws(() => board.unclear(lead, { id: "T-1", question: "Does the camera pull in?" }), /leader/);
  board.unclear(LEADER, { id: "T-1", question: "Does the camera pull in?", note: "Pull what in?" });
  assert.match(told(lead), /do not understand this question:\n- You play the game for a while\. Does the camera pull in\? I wrote: Pull what in\?/);
  // Typed as an answer it means the same, and the other answers count.
  const one = board.answer(LEADER, { id: "T-1", questions: ["How loud is a click?", "When it rains, do people run or walk?"], answers: ["idk understand this question", "Walk"] });
  assert.match(one.body, /run or walk\? Walk/);
  assert.doesNotMatch(one.body, /understand/);
  assert.deepEqual(list().map((q) => q.unclear), [true, true]);
  assert.match(told(lead), /Read the goal first/);
  assert.throws(() => ask(lead, undefined, "How loud is a click?"), /Only the leader can take a question away/);
  assert.throws(() => ask(lead, "You play the game for a while. How loud is a click? | Loud", "how loud is a click"), /did not understand/);
  assert.throws(() => ask(b, "You play the game for a while. Do buttons make a sound? | A quiet one", "How loud is a click?"), /coordinator|lead/i);
  ask(lead, "You play the game for a while. Do buttons make a sound? | A quiet one", "How loud is a click?");
  ask(lead, "You play the game for a while. Does the camera come closer when a house hides the car? | Yes", "Does the camera pull in?");
  assert.deepEqual(list().map((q) => [q.by, q.was, q.unclear]), [["lead", "Does the camera pull in?", undefined], ["lead", "How loud is a click?", undefined]]);
  told(lead);
  const end = board.answer(LEADER, { id: "T-1", answers: ["You decide", "You decide"] });
  assert.match(end.body, /make a sound\? You decide\. So it is: A quiet one/);
  assert.match(told(lead), /what was chosen, so go on/);
  assert.equal(end.questions!.answered, true);
  // One from before questions had to say where they come up goes back by itself, once.
  ask(lead, "You play the game for a while. Is it dark? | No");
  const { questions } = db.prepare("SELECT questions FROM tasks WHERE id = 1").get() as { questions: string };
  db.prepare("UPDATE tasks SET questions = ? WHERE id = 1").run(questions.replace('"scene":"You play the game for a while."', '"by":"lead"'));
  told(lead);
  board.clearUpQuestions();
  board.clearUpQuestions();
  assert.equal(told(lead).match(/The board sends back this question:\n- Is it dark\?/g)?.length, 1);
  assert.equal(list()[0]!.unclear, true);
  assert.equal(board.answer(LEADER, { id: "T-1", questions: ["Is it dark?"], answers: ["At night"] }).questions!.answered, true, "the leader need not wait for other words");
});

test("a question that the team can answer itself does not come back to the leader in other words", () => {
  const { db, board, lead } = setup();
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "A realistic game.", target: "https://github.com/me/game" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Intro", body: "x" });
  for (const what of ["Are the people made of blocks?", "Do the cars make a loud noise?"]) board.openQuestion(lead, { id: "T-2", questions: [`You start a new game and watch. ${what} | No`], needs: "permission", looked: "nothing" });
  // As they were before the board asked what they need.
  const { questions } = db.prepare("SELECT questions FROM tasks WHERE id = 1").get() as { questions: string };
  db.prepare("UPDATE tasks SET questions = ? WHERE id = 1").run(questions.replaceAll(',"needs":"permission"', ""));
  const again = (old: string) => {
    board.unclear(LEADER, { id: "T-1", question: old });
    return board.openQuestion(lead, { id: "T-1", questions: ["You start a new game and watch. Do the " + (old.includes("loud") ? "cars roar" : "people look real") + "? | Yes"], instead: old }).questions!;
  };
  const one = again("Are the people made of blocks?");
  assert.deepEqual([one.answered, one.list.map((q) => q.question), one.chosen!.map((q) => q.question)], [false, ["Do the cars make a loud noise?"], ["Do the people look real?"]]);
  const two = again("Do the cars make a loud noise?");
  assert.deepEqual([two.answered, two.list.length, two.chosen!.length], [true, 0, 2]);
});

test("when the leader says to stop asking, the coordinator takes its questions back", () => {
  const { db, board, lead, a, pass } = setup();
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "Like GTA.", target: "https://github.com/me/game" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Guns", body: "x" });
  for (const what of ["Does the pistol run out of ammo?", "How many stars are there?", "May we buy these sounds?"]) board.openQuestion(lead, { id: "T-2", questions: [`You play the game for a while. ${what} | No`], needs: "money", looked: "nothing" });
  const { questions } = db.prepare("SELECT questions FROM tasks WHERE id = 1").get() as { questions: string };
  db.prepare("UPDATE tasks SET questions = ? WHERE id = 1").run(questions.replace(',"needs":"money"', "").replace(',"needs":"money"', ""));
  board.unclear(LEADER, { id: "T-1", question: "How many stars are there?" });
  assert.throws(() => board.stopAsking(lead, { id: "T-1", told: "I do not understand this question" }), /did not write that/);
  assert.throws(() => board.stopAsking(lead, { id: "T-1", told: "look at GTA" }), /did not write that/);
  board.wroteWhileAsked("lead");
  assert.doesNotMatch(texts(board.inbox(lead).messages).join(), /The leader wrote to/);
  pass(1);
  board.post(LEADER, { to: "lead", text: "Go and look at GTA, and stop asking me questions" });
  board.wroteWhileAsked("lead");
  board.wroteWhileAsked("lead");
  const notes = texts(board.inbox(lead).messages).filter((m) => /The leader wrote to/.test(m));
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /2 of your questions[^]*pistol[^]*stars/);
  assert.doesNotMatch(notes[0]!, /buy these sounds/);
  const told = "go and look at gta and stop asking";
  assert.throws(() => board.stopAsking(a, { id: "T-1", told }), /coordinator|lead/i);
  const now = board.stopAsking(lead, { id: "T-1", told }).questions!;
  assert.deepEqual([now.answered, now.list.map((q) => q.question), now.chosen!.length], [false, ["May we buy these sounds?"], 2], "money stays with the leader");
  assert.throws(() => board.stopAsking(lead, { id: "T-1", told }), /No question is open/);
});

test("before the plan, an answer that says the question is unclear keeps the others", () => {
  const { board, lead } = setup();
  const { id } = board.createTask(LEADER, { kind: "goal", title: "Game", body: "A car game", ask: true, target: "https://github.com/me/game" });
  board.ask(lead, { id, questions: ["What is the pace? | Fast", "How long is a race? | Two minutes"] });
  board.answer(LEADER, { id, questions: ["How long is a race?"], answers: ["One minute"] });
  assert.equal(board.showTask(1).questions!.answered, false, "one at a time");
  board.answer(LEADER, { id, questions: ["What is the pace?"], answers: ["I don't understand"] });
  assert.deepEqual(board.showTask(1).questions!.list.map((q) => [q.answer, q.unclear]), [["", true], ["One minute", undefined]]);
  board.openQuestion(lead, { id, questions: ["You play the game for a while. Are the cars quick? | Yes"], instead: "What is the pace?" });
  const done = board.answer(LEADER, { id, questions: ["Are the cars quick?"], answers: ["I do not get cars that are slow, so yes"] });
  assert.equal(done.questions!.answered, true);
  assert.match(done.body, /quick\? I do not get cars[^]*race\? One minute/);
});

test("when reviews pile up, the board asks for no more work and a free developer reviews", () => {
  const { board, lead, a, pass } = housed();
  const make = (title: string, more = {}) => board.createTask(lead, { summary: "s", title, body: "x", allow_overlap: true, ...more }).id;
  const handIn = (title: string) => {
    const id = make(title, { assignee: "dev-a" });
    board.update(a, { id, action: "claim" });
    board.save(a, { id, done: "all", next: "hand in" });
    board.update(a, { id, action: "submit", note: "ran it", branch: `b-${id}` });
    pass(1);
    return id;
  };
  const two = [handIn("One"), handIn("Two")];
  const next = make("Next");
  make("Later", { assignee: "dev-a", depends_on: [two[1]] });
  pass(1);
  assert.equal(board.seat("dev-b").role, "dev", "two are not too many");
  const third = handIn("Three");
  board.offerTasks();
  assert.equal(board.seats().filter((s) => s.role === "pr").length, 1, "one of them helps, the other goes on");
  const helper = board.seats().find((s) => s.role === "pr")!.name;
  assert.equal(helper, "dev-b", "the one who can check it, because the rest is by dev-a");
  assert.equal(board.toReview("dev-b")[0], two[1], "first what others wait for");
  assert.equal(board.reviewing("dev-b"), null);
  board.addOutput("dev-b", { kind: "tool", key: "k", title: `bash: git checkout b-${third.slice(2)}`, text: "" });
  assert.equal(board.reviewing("dev-b"), third);
  assert.equal(board.showTask(Number(next.slice(2))).owner ?? board.showTask(Number(next.slice(2))).assignee, "dev-a");
});

test("the many ways to say that a question is not clear are no answers", () => {
  const { board, lead } = setup();
  board.createTask(LEADER, { kind: "goal", title: "Game", body: "Add guns.", target: "https://github.com/me/game" });
  board.createTask(lead, { summary: "s", goal: "T-1", title: "Camera", body: "x" });
  const said = (answer: string, n: number) => {
    const question = `Is level ${n} dark?`;
    board.openQuestion(lead, { id: "T-1", questions: [`You play the game for a while. ${question} | No`], needs: "permission", looked: "nothing" });
    board.answer(LEADER, { id: "T-1", questions: [question], answers: [answer] });
    const open = board.showTask(1).questions!.list.some((q) => q.question === question && q.unclear);
    if (open) board.dismissAll(LEADER, { id: "T-1" });
    return open;
  };
  const unclear = ["i have no idea what you're saying", "wtf does this mean", "I don't understand", "idk understand this question", "no clue", "what?", "what does that mean", "I'm lost"];
  const answers = ["I have no idea, you choose", "Yes", "I don't get cars that are slow, so yes", "No idea is too silly, add them all", "What you have now is fine", "I have what I need"];
  assert.deepEqual(unclear.filter((words, n) => !said(words, n)), []);
  assert.deepEqual(answers.filter((words, n) => said(words, n + 50)), []);
});

test("each member has its program, first from its role, and choices count only for the program they were made for", () => {
  const { board, lead } = setup();
  assert.equal(board.seat("dev-a").program, "vibe");
  const dev = board.roles().find((r) => r.kind === "dev" && r.builtin)!;
  board.editRole(LEADER, { id: dev.id, choices: { model: "medium" } });
  board.editRole(LEADER, { id: dev.id, program: "claude" });
  assert.deepEqual([board.role(dev.id).program, board.role(dev.id).choices], ["claude", {}], "a model of Vibe means nothing to Claude");
  board.editRole(LEADER, { id: dev.id, choices: { model: "opus" } });
  assert.equal(board.role(dev.id).program, "claude");
  assert.equal(board.seat("dev-a").program, "vibe", "who is on the team stays on its program");
  assert.deepEqual(board.agentOf("dev-a").choices, {});
  board.openSeat(LEADER, { name: "dev-x" });
  assert.deepEqual([board.agentOf("dev-x").program, board.agentOf("dev-x").choices], ["claude", { model: "opus" }]);
  board.openSeat(LEADER, { name: "dev-y", program: "vibe", choices: { model: "small" } });
  assert.deepEqual([board.agentOf("dev-y").program, board.agentOf("dev-y").choices], ["vibe", { model: "small" }]);
  board.openSeat(lead, { name: "dev-z", program: "vibe" });
  assert.equal(board.seat("dev-z").program, "claude", "a coordinator takes the default of the role");
  assert.throws(() => board.openSeat(LEADER, { name: "dev-q", program: "bash" }), /does not know this program/);

  board.setSession("dev-y", "s-1");
  assert.equal(board.setProgram(LEADER, { seat: "dev-y", program: "vibe" }), false);
  assert.equal(board.agentOf("dev-y").session, "s-1");
  assert.equal(board.setProgram(LEADER, { seat: "dev-y", program: "claude" }), true);
  assert.deepEqual(board.agentOf("dev-y"), { session: null, program: "claude", choices: { model: "opus" }, own: {} });
  assert.equal(board.sessionIn("dev-y", ""), null);
  assert.throws(() => board.setProgram(lead, { seat: "dev-y", program: "vibe" }), /leader/);
});

test("the Mistral key goes only to agents on Mistral Vibe, and a printed Claude key is hidden", () => {
  const { board } = setup();
  const { id } = board.saveKey(LEADER, { name: "m", kind: "mistral", sealed: "x" });
  board.useKey(LEADER, { scope: "everyone", kind: "mistral", key: id });
  assert.ok(board.sealedKeys("dev-a").mistral);
  board.setProgram(LEADER, { seat: "dev-a", program: "claude" });
  assert.equal(board.sealedKeys("dev-a").mistral, null);
  board.addOutput("dev-a", { kind: "agent", key: null, text: `it is sk-ant-oat01-${"aB3_".repeat(8)}.` });
  assert.equal(board.output({ seat: "dev-a" }).at(-1)!.text, "it is sk-ant-[hidden].");
  board.addOutput("dev-a", { kind: "agent", key: null, text: `it is eyJ${"aB3_".repeat(8)}.eyJ${"cD4-".repeat(8)}.${"eF5_".repeat(8)} here` });
  assert.equal(board.output({ seat: "dev-a" }).at(-1)!.text, "it is [hidden] here", "a sign-in of Codex");
});

test("the leader decides whether the board looks for new versions, and sees how an update went", () => {
  const { board, lead } = setup();
  const release = (version: string) => ({ version, tag: `v${version}`, notes: "" });
  assert.equal(board.releaseCheck().on, true);
  board.keepReleases([release("0.3.0"), release("0.2.0")]);
  assert.deepEqual(board.newerThan("0.2.0").map((one) => one.version), ["0.3.0"]);
  assert.throws(() => board.setReleaseCheck(lead, { on: false }), /Only the leader/);
  board.setReleaseCheck(LEADER, { on: false });
  assert.deepEqual([board.releaseCheck(), board.newerThan("0.2.0")], [{ on: false, at: 0 }, []]);
  board.noteUpdate({ from: "0.2.0", to: "0.3.0", failed: "It stopped." });
  assert.equal(board.lastUpdate()?.failed, "It stopped.");
  assert.throws(() => board.seenUpdate(lead), /Only the leader/);
  board.seenUpdate(LEADER);
  assert.equal(board.lastUpdate(), null);
});
