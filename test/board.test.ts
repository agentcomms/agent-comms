import assert from "node:assert/strict";
import { test } from "node:test";
import { Board, LEADER } from "../src/board.ts";
import type { Actor } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { overlaps } from "../src/paths.ts";
import type { ThreadState } from "../src/runner-t3.ts";
import { wakeRound } from "../src/waker.ts";

function setup() {
  let clock = 1_000_000_000_000;
  const board = new Board(openDatabase(":memory:"), () => clock);
  const enter = (name: string, role = "dev"): Actor => {
    const { code } = board.openSeat(LEADER, { name, role });
    return board.login(board.join({ code, thread: `thread:${name}` }).token);
  };
  return { board, enter, lead: enter("lead", "coordinator"), a: enter("dev-a"), b: enter("dev-b"), pass: (minutes: number) => (clock += minutes * 60_000) };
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
  assert.equal(board.read({ id: "dev-b+dev-a" }).messages!.length, 1);
  assert.deepEqual(board.post(b, { to: id, text: "ISO" }).told, ["dev-a"]);
  assert.equal(board.read({ id }).replies!.length, 1);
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
  assert.throws(() => board.openSeat(lead, { name: "leader" }), /short name/);
});

test("one task moves from claim to done, and nothing skips a step", () => {
  const { board, enter, lead, a, b } = setup();
  const pr = enter("pr-1", "pr");
  assert.throws(() => board.createTask(a, { title: "x", body: "y" }), /Only the coordinator/);
  board.createTask(lead, { title: "Export", body: "Add CSV", paths: ["src/export"], assignee: "dev-a" });
  board.createTask(lead, { title: "Button", body: "Add it", paths: ["src/ui"], depends_on: ["T-1"] });
  const go = (who: Actor, action: string, more = {}, id = "T-1") => board.update(who, { id, action, ...more });
  assert.throws(() => go(b, "claim"), /assigned to dev-a/);
  assert.throws(() => go(b, "claim", {}, "T-2"), /T-1 must be done first/);
  go(a, "claim");
  assert.throws(() => go(a, "submit", { note: "tests pass" }), /Save your progress first/);
  assert.throws(() => board.save(b, { id: "T-1", done: "x", next: "y" }), /not yours/);
  board.save(a, { id: "T-1", done: "all", next: "review" });
  assert.throws(() => go(a, "submit"), /how you checked/);
  go(a, "submit", { commit: "abc", note: "12 tests pass" });
  assert.throws(() => go(a, "approve", { note: "fine" }), /other than the author/);
  assert.throws(() => go(pr, "done"), /approved first/);
  go(b, "reject", { note: "empty file fails" });
  assert.throws(() => go(a, "submit", { note: "fixed" }), /Save your progress first/);
  board.save(a, { id: "T-1", done: "fixed", next: "review" });
  go(a, "submit", { commit: "def", note: "13 tests pass" });
  board.inbox(pr);
  go(b, "approve", { note: "ran the tests" });
  assert.equal(board.waiting("pr-1"), 1);
  assert.throws(() => go(b, "done"), /PR author/);
  assert.equal(go(pr, "done", { link: "https://example.test/1" }).status, "done");
  assert.equal(go(b, "claim", {}, "T-2").owner, "dev-b");
});

test("overlapping work is refused until the first task is finished", () => {
  const { board, lead, a, b } = setup();
  for (const [title, allow_overlap] of [["one", false], ["two", false], ["three", true]] as const) {
    board.createTask(lead, { title, body: "x", paths: ["src/api/**"], allow_overlap });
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
  board.createTask(lead, { title: "Six steps", body: "x", assignee: "dev-a" });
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
  assert.throws(() => board.createTask(lead, { title: "x", body: "y", assignee: "nobody" }), /no seat/);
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

function runner(states: Record<string, ThreadState> = {}) {
  const sent: string[] = [];
  return {
    sent,
    states,
    state: async (thread: string) => states[thread] ?? "idle",
    send: async (thread: string, message: string) => void sent.push(`${thread.slice(7)}: ${message}`),
  };
}
const options = { browseMinutes: 30, cli: "C:/board/cli.ts" };

test("only idle agents with something to do are woken", async () => {
  const { board, a, pass } = setup();
  const t3 = runner({ "thread:lead": "busy" });
  board.post(a, { to: "dev-b", text: "hi" });
  board.post(a, { to: "lead", text: "hi" });
  await wakeRound(board, t3, options);
  assert.deepEqual(t3.sent, [], "everyone spoke a moment ago");
  pass(1);
  await wakeRound(board, t3, options);
  assert.equal(t3.sent.length, 1);
  assert.match(t3.sent[0]!, /^dev-b: .*You are dev-b.*1 new board item.*cli\.ts" inbox/);
  await wakeRound(board, t3, options);
  assert.equal(t3.sent.length, 1, "no second wake while it reacts");
});

test("an off duty agent is left alone, and wakes when back on duty", async () => {
  const { board, a, pass } = setup();
  const t3 = runner({ "thread:lead": "busy" });
  board.setDuty(LEADER, { seat: "dev-b", duty: "off" });
  board.post(a, { to: "dev-b", text: "hi" });
  pass(5);
  await wakeRound(board, t3, options);
  assert.deepEqual(t3.sent, []);
  board.setDuty(LEADER, { seat: "dev-b", duty: "on" });
  await wakeRound(board, t3, options);
  assert.equal(t3.sent.length, 1);
  const notices = texts(board.inbox({ name: "dev-b", role: "dev" }).messages).filter((t) => t.startsWith("You are o"));
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /on duty/);
});

test("an agent that never answers is reported once, not woken for ever", async () => {
  const { board, a, pass } = setup();
  const t3 = runner({ "thread:lead": "busy" });
  board.post(a, { to: "dev-b", text: "hi" });
  for (let i = 0; i < 8; i++) {
    pass(2);
    await wakeRound(board, t3, options);
  }
  assert.equal(t3.sent.length, 2);
  assert.match(board.seat("dev-b").alert!, /does not react/);
  assert.equal(board.history("#alerts").length, 1);
  assert.equal(board.waiting("leader"), 1);
});

test("a claimed task is continued, but not without progress for ever", async () => {
  const { board, lead, a, pass } = setup();
  const t3 = runner({ "thread:lead": "busy" });
  board.createTask(lead, { title: "Long", body: "x", assignee: "dev-a" });
  board.update(a, { id: "T-1", action: "claim" });
  board.inbox(a);
  const { code } = board.openSeat(LEADER, { name: "dev-a" });
  const { token } = board.join({ code, thread: "thread:dev-a" });
  board.inbox(board.login(token));
  for (let i = 0; i < 8; i++) {
    pass(2);
    await wakeRound(board, t3, options);
    board.login(token);
  }
  assert.equal(t3.sent.length, 4);
  assert.match(t3.sent[0]!, /still hold T-1/);
  assert.equal(board.history("#alerts").length > 0, true);
});

test("an agent waiting for an approval is never sent text", async () => {
  const { board, a, pass } = setup();
  const t3 = runner({ "thread:lead": "busy", "thread:dev-b": "waiting" });
  board.post(a, { to: "dev-b", text: "hi" });
  pass(2);
  await wakeRound(board, t3, options);
  assert.deepEqual(t3.sent, []);
  assert.match(board.seat("dev-b").alert!, /approval/);
  t3.states["thread:dev-b"] = "idle";
  pass(2);
  await wakeRound(board, t3, options);
  assert.equal(t3.sent.length, 1);
});

test("the open chat wakes an agent only when it is new and it has no work", async () => {
  const { board, a, pass } = setup();
  const t3 = runner({ "thread:lead": "busy", "thread:dev-a": "busy" });
  pass(40);
  await wakeRound(board, t3, options);
  assert.deepEqual(t3.sent, []);
  board.post(a, { to: "general", text: "anyone know SQLite?" });
  pass(1);
  await wakeRound(board, t3, options);
  assert.equal(t3.sent.length, 1);
  assert.match(t3.sent[0]!, /open chat/);
});
