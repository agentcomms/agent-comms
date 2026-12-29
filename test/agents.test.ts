import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Agents } from "../src/agents.ts";
import { Board, LEADER } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { Looked } from "../src/looked.ts";

function setup() {
  const board = new Board(openDatabase(":memory:"));
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.openSeat(LEADER, { name: "dev-a" });
  const { code } = board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" }) as { code: string };
  const { id } = board.saveKey(LEADER, { name: "m", kind: "mistral", sealed: "x" });
  const folder = mkdtempSync(join(tmpdir(), "looked-"));
  after(() => rmSync(folder, { recursive: true, force: true }));
  const pictures = { looked: new Looked(folder), look: async (_: string, path: string) => Buffer.from(`\x89PNG${path}`, "latin1") };
  let started = 0;
  const agents = new Agents(board, () => (started++, spawn(process.execPath, [join(import.meta.dirname, "fake-vibe.mjs")], { stdio: "pipe" })), undefined, 300, undefined, 100, undefined, pictures);
  const ready = () => {
    board.noteVm("agent-1", "ready");
    board.useKey(LEADER, { scope: "everyone", kind: "mistral", key: id });
    board.join({ code, thread: "vibe" }, "agent-1");
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`Waited too long. ${JSON.stringify(board.output({ seat: "dev-a" }))}`);
  };
  const said = () => board.output({ seat: "dev-a" }).filter((r) => r.kind === "agent").map((r) => r.text);
  const idle = () => until(() => agents.of("dev-a").state === "idle" && agents.of("dev-a").waiting === 0);
  return { board, agents, ready, until, said, idle, started: () => started };
}
const you = (text: string) => ({ kind: "you" as const, text });

test("an agent needs a VM that answers and a key", async () => {
  const { board, agents, ready } = setup();
  await assert.rejects(agents.send("dev-a", you("hi")), /not connected yet/);
  board.noteVm("agent-1", "ready");
  await assert.rejects(agents.send("dev-a", you("hi")), /no Mistral key/);
  ready();
  board.openSeat(LEADER, { name: "dev-b" });
  await assert.rejects(agents.send("dev-b", you("hi")), /no VM/);
});

test("an agent runs with full access, its words are joined, and a printed key is hidden", async () => {
  const { agents, ready, said, idle } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.deepEqual(said(), ["mode auto-approve, model large, ghp_[hidden]"]);
    await agents.send("dev-a", you("ask"));
    await idle();
    assert.equal(said().at(-1), "picked yes");
  } finally {
    agents.closeAll();
  }
});

test("the page shows what an agent looked at, and no JSON", async () => {
  const { board, agents, ready, idle, until } = setup();
  ready();
  const step = (title: string) => board.output({ seat: "dev-a" }).find((row) => row.title === title)!.text;
  const picture = (text: string) => text.split("[picture ")[1]!.slice(0, -1);
  try {
    await agents.send("dev-a", you("look"));
    await idle();
    await until(() => step("Reading /tmp/b.png").includes("[picture "));
    assert.match(step("Read: /tmp/a.png"), /^Here:\n\[picture /);
    assert.match(step("Reading /tmp/b.png"), /^Image file \(image\/png, 70 bytes\)\.\n\[picture /);
    assert.equal(agents.looked(picture(step("Reading /tmp/b.png"))).base64, Buffer.from("\x89PNG/tmp/b.png", "latin1").toString("base64"));
    assert.equal(step("Writing 6 todos"), "Updated 6 todos");
    assert.equal(step("Searching x"), "limit: 5\npattern: x");
  } finally {
    agents.closeAll();
  }
});

test("messages wait for the turn to end, and a turn can be interrupted", async () => {
  const { board, agents, ready, said, idle, until } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hang"));
    await until(() => board.output({ seat: "dev-a" }).some((r) => r.kind === "tool"));
    assert.equal(agents.idleOrBusy("dev-a"), "busy");
    assert.equal(agents.of("dev-a").doing, "sleep");
    await agents.send("dev-a", you("next"));
    assert.equal(agents.of("dev-a").waiting, 1);
    agents.interrupt("dev-a");
    await idle();
    assert.equal(said().length, 1);
    const rows = board.output({ seat: "dev-a" });
    assert.equal(rows.find((r) => r.kind === "tool")!.status, "stopped");
    assert.ok(rows.some((r) => r.text === "Interrupted."));
    assert.throws(() => agents.interrupt("dev-a"), /not working/);
  } finally {
    agents.closeAll();
  }
});

test("an agent that goes on by itself is busy, and hears the next message after that", async () => {
  const { agents, ready, until, said, idle } = setup();
  ready();
  try {
    await agents.send("dev-a", you("later"));
    await until(() => agents.of("dev-a").doing === "Writing");
    assert.equal(agents.idleOrBusy("dev-a"), "busy");
    await agents.send("dev-a", you("hi"));
    assert.equal(agents.of("dev-a").waiting, 1);
    await idle();
    assert.match(said().at(-1)!, /^mode/);
  } finally {
    agents.closeAll();
  }
});

test("a waiting message can be taken back, or be read at once", async () => {
  const { board, agents, ready, idle, until } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hang"));
    await until(() => agents.of("dev-a").state === "busy");
    for (const text of ["one", "two", "three"]) await agents.send("dev-a", you(text));
    const [one, two, three] = agents.unread("dev-a");
    assert.deepEqual([one!.text, two!.text, three!.text], ["one", "two", "three"]);
    agents.unsend("dev-a", one!.id);
    assert.throws(() => agents.unsend("dev-a", one!.id), /already read/);
    agents.sendNow("dev-a", three!.id);
    await idle();
    assert.deepEqual(board.output({ seat: "dev-a" }).filter((r) => r.kind === "you").map((r) => r.text), ["hang", "three", "two"]);
    assert.throws(() => agents.sendNow("dev-a", three!.id), /already read/);
  } finally {
    agents.closeAll();
  }
});

test("a chosen model stays after a restart, in the same conversation", async () => {
  const { board, agents, ready, said, idle, started } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hi"));
    await idle();
    const { session } = board.agentOf("dev-a");
    await agents.configure("dev-a", "model", "small");
    await assert.rejects(agents.configure("dev-a", "model", "other"), /does not have/);
    await agents.restart("dev-a");
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.equal(started(), 2);
    assert.equal(board.agentOf("dev-a").session, session);
    assert.match(said().at(-1)!, /model small/);
    assert.ok(!said().includes("old history"));
  } finally {
    agents.closeAll();
  }
});

test("a member follows the default of its role until it has a choice of its own", async () => {
  const { board, agents, ready, said, idle } = setup();
  const leader = { name: "leader", role: "leader" as const };
  ready();
  try {
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.ok(board.agentMenu().models.some((m) => m.value === "small"), "a role can be given what an agent offered");
    assert.throws(() => board.editRole(leader, { id: "dev", choices: { mode: "ask" } }), /no choice/);
    board.editRole(leader, { id: "dev", choices: { model: "small" } });
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.match(said().at(-1)!, /model small/, "from its next turn on, without a restart");
    const other = agents.of("dev-a").options.find((o) => o.id === "model")!.values.find((v) => v.value !== "small")!.value;
    await agents.configure("dev-a", "model", other);
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.match(said().at(-1)!, new RegExp(`model ${other}`));
    await agents.configure("dev-a", "model", "");
    assert.equal(agents.of("dev-a").options.find((o) => o.id === "model")!.value, "small");
    assert.deepEqual(board.copyRole(leader, { name: "Tester", from: "dev" }).choices, { model: "small" });
    board.editRole(leader, { id: "dev", choices: { model: "" } });
    assert.deepEqual(board.agentOf("dev-a").choices, {});
  } finally {
    agents.closeAll();
  }
});

test("an agent has a conversation for each project, in the folder of its code", async () => {
  const { board, ready, until } = setup();
  const folders: string[] = [];
  const agents = new Agents(board, (_, __, start) => (folders.push(start.folder), spawn(process.execPath, [join(import.meta.dirname, "fake-vibe.mjs")], { stdio: "pipe" })), undefined, 300);
  ready();
  const idle = () => until(() => agents.of("dev-a").state === "idle" && agents.of("dev-a").waiting === 0);
  const say = async (text: string) => { await agents.send("dev-a", you(text)); await idle(); return board.agentOf("dev-a").session; };
  const projects = Object.fromEntries(["trains", "golf"].map((name) => [name, (board.saveProject(LEADER, { name, about: "x", target: `https://github.com/me/${name}` }) as { id: string }).id]));
  const work = (name: string) => board.createTask(LEADER, { summary: "s", title: `${name} ${folders.length}`, body: "x", project: projects[name], assignee: "dev-a" }).id;
  const end = (id: string) => board.update(LEADER, { id, action: "cancel", note: "x" });
  try {
    const home = await say("hi");
    const first = work("trains");
    const trains = await say("access?");
    assert.notEqual(trains, home);
    assert.equal(await say("hi"), trains, "it stays there");
    end(first);
    assert.equal(await say("hi"), trains, "also without a task");
    const second = work("golf");
    assert.notEqual(await say("hi"), trains);
    end(second);
    work("trains");
    assert.equal(await say("hi"), trains, "back in the first one, which knows the project");
    assert.deepEqual(folders, ["", "trains", "golf", "trains"]);
    assert.equal(board.output({ seat: "dev-a" }).filter((r) => /another project/.test(r.text)).length, 1, "only a new conversation hears where it is");
  } finally {
    agents.closeAll();
  }
});

test("a renamed agent goes on in the same conversation", async () => {
  const { board, agents, ready, until, idle, started } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hi"));
    await idle();
    const { session } = board.agentOf("dev-a");
    await agents.send("dev-a", you("hang"));
    await until(() => agents.of("dev-a").state === "busy");
    agents.rename("dev-a", "ann", () => board.renameSeat({ name: "leader", role: "leader" }, { name: "dev-a", to: "ann" }));
    assert.equal(agents.of("dev-a").state, "off");
    await agents.send("ann", you("hi"));
    await until(() => agents.of("ann").state === "idle");
    assert.equal(started(), 2);
    assert.equal(board.agentOf("ann").session, session);
  } finally {
    agents.closeAll();
  }
});

test("a new key and a lost process both lead to a fresh process at the next message", async () => {
  const { board, agents, ready, idle, until, started } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hi"));
    await idle();
    agents.keysChanged("agent-1");
    assert.equal(agents.of("dev-a").state, "off");
    await agents.send("dev-a", you("die"));
    await until(() => agents.of("dev-a").state === "off");
    await until(() => board.output({ seat: "dev-a" }).some((r) => /turn failed/.test(r.text)));
    assert.equal(board.seat("dev-a").alert, null);
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.equal(started(), 3);
  } finally {
    agents.closeAll();
  }
});

test("a turn that was cut off is known, also to the next board, until another turn ends", async () => {
  const { board, agents, ready, idle, until } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.equal(board.turnOpen("dev-a"), false);
    await agents.send("dev-a", you("hang"));
    await until(() => agents.of("dev-a").state === "busy");
    agents.closeAll();
    assert.equal(board.turnOpen("dev-a"), true);
    agents.resume("dev-a");
    await until(() => agents.of("dev-a").state === "idle");
    assert.equal(agents.cutOff("dev-a"), false, "it may go on by itself");
    await until(() => agents.cutOff("dev-a"));
    await agents.send("dev-a", you("hi"));
    await idle();
    assert.equal(agents.cutOff("dev-a"), false);
  } finally {
    agents.closeAll();
  }
});

test("an agent hears about its GitHub key once, and again when it changed", async () => {
  const { board, agents, ready, said, idle } = setup();
  ready();
  const ask = async () => { await agents.send("dev-a", you("access?")); await idle(); return said().at(-1)!; };
  try {
    assert.match(await ask(), /You have no key/);
    assert.equal(await ask(), "nothing new");
    const { id } = board.saveKey(LEADER, { name: "g", kind: "github", sealed: "x" });
    board.useKey(LEADER, { scope: "everyone", kind: "github", key: id });
    agents.keysChanged("agent-1");
    assert.match(await ask(), /not an SSH key[^]*GraphQL/);
  } finally {
    agents.closeAll();
  }
});

test("many commands do not push out what was said", () => {
  const { board } = setup();
  board.addOutput("dev-a", { kind: "you", key: null, text: "hello" });
  for (let i = 0; i < 2300; i++) board.addOutput("dev-a", { kind: "tool", key: null, text: "x" });
  const rows = board.output({ seat: "dev-a" });
  assert.deepEqual([rows[0]!.text, rows.length], ["hello", 401]);
});

test("only what changed is sent to the page", async () => {
  const { board } = setup();
  board.addOutput("dev-a", { kind: "agent", key: "a", text: "one" });
  board.addOutput("dev-a", { kind: "tool", key: "b", text: "ls", title: "List", status: "in_progress" });
  const { rev } = board.output({ seat: "dev-a" }).at(-1)!;
  board.addOutput("dev-a", { kind: "agent", key: "a", text: " two", append: true });
  board.addOutput("dev-a", { kind: "tool", key: "b", text: "", status: "completed" });
  const rows = board.output({ seat: "dev-a", after: rev });
  assert.deepEqual(rows.map((r) => [r.text, r.title, r.status]), [["one two", "", ""], ["ls", "List", "completed"]]);
});

test("an agent started while its VM is down starts when it is up", async () => {
  const { agents, ready, until, said, idle, started } = setup();
  agents.start("dev-a", "hello there");
  agents.resume("dev-a");
  assert.equal(started(), 0);
  ready();
  agents.resume("dev-a");
  await until(() => said().length > 0);
  await idle();
  agents.close("dev-a");
  // Later it opens the same conversation, without giving the agent anything to do.
  const before = said().length;
  agents.resume("dev-a");
  await idle();
  assert.equal(started(), 2);
  assert.equal(said().length, before);
  agents.closeAll();
});

test("a pause does not wait for a wait, nor forever for a command", async () => {
  for (const [text, atOnce] of [["wait", true], ["hang", false]] as const) {
    const { agents, ready, until } = setup();
    ready();
    try {
      await agents.send("dev-a", you(text));
      await until(() => agents.of("dev-a").doing !== "");
      agents.pause(LEADER);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(agents.working().length, atOnce ? 0 : 1, text);
      await until(() => !agents.working().length);
    } finally {
      agents.closeAll();
    }
  }
});

test("a pause lets a command finish, starts nothing new, and loses nothing over a restart", async () => {
  const { board, agents, ready, until, said } = setup();
  ready();
  let after: Agents | undefined;
  try {
    await agents.send("dev-a", you("step"));
    assert.throws(() => agents.pause({ name: "dev-a", role: "dev" }), /Only the leader/);
    agents.pause(LEADER);
    assert.deepEqual(agents.working(), ["dev-a"]);
    assert.match(agents.pauseNote("dev-a")!, /Save your task/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(agents.working(), ["dev-a"], "the command still runs");
    await until(() => !agents.working().length);
    const output = board.output({ seat: "dev-a" });
    assert.equal(output.find((r) => r.kind === "tool")!.status, "completed");
    assert.match(output.at(-1)!.text, /Paused/);
    assert.ok(board.turnOpen("dev-a"), "so the board wakes it to go on");
    await agents.send("dev-a", you("hi"));
    assert.equal(agents.of("dev-a").waiting, 1);
    agents.closeAll();
    after = new Agents(board, () => spawn(process.execPath, [join(import.meta.dirname, "fake-vibe.mjs")], { stdio: "pipe" }));
    assert.equal(after.of("dev-a").waiting, 1);
    after.carryOn(LEADER);
    await until(() => said().length === 1 && after!.of("dev-a").state === "idle");
    assert.equal(board.paused, false);
  } finally {
    agents.closeAll();
    after?.closeAll();
  }
});

test("nothing runs on a plan before a model is chosen and Start is pressed, also after a restart of the board", async () => {
  const { board, ready, until } = setup();
  board.setProgram(LEADER, { seat: "dev-a", program: "claude" });
  let state: "out" | "ready" = "out";
  const make = () => new Agents(board, () => spawn(process.execPath, [join(import.meta.dirname, "fake-claude.mjs")], { stdio: "pipe" }), undefined, 300, undefined, 100, { of: () => state, lost() {} });
  const heard = () => board.output({ seat: "dev-a" }).filter((r) => r.kind === "agent").map((r) => r.text);
  ready();
  let agents = make();
  const again = async () => {
    agents.closeAll();
    agents = make();
    agents.resume("dev-a");
    await until(() => agents.of("dev-a").state === "idle" && agents.chooses("dev-a"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(heard(), []);
  };
  try {
    agents.start("dev-a", "brief");
    state = "ready";
    await again();
    await agents.send("dev-a", { kind: "board", text: "T-1 is assigned to you" });
    await agents.restart("dev-a");
    assert.deepEqual(heard(), [], "a wake-up and Restart do not start it either");
    await agents.configure("dev-a", "model", "opus");
    await again();
    agents.start("dev-a", "from the coordinator");
    await until(() => agents.of("dev-a").state === "idle");
    assert.deepEqual(heard(), [], "only the leader presses Start");
    agents.start("dev-a", "go", true);
    await until(() => heard().length === 1);
    assert.deepEqual([heard(), agents.chooses("dev-a"), board.awaitingStart()], [["heard go"], false, []]);
    // The model was taken away again. It asks for one at once, offers the models without running, and then goes on in its conversation.
    await until(() => agents.of("dev-a").state === "idle");
    const { session } = board.agentOf("dev-a");
    board.setChoice("dev-a", "model", "");
    agents.closeAll();
    agents = make();
    assert.equal(agents.chooses("dev-a"), true);
    assert.ok(agents.of("dev-a").options[0]!.values.some((v) => v.value === "opus"));
    await agents.configure("dev-a", "model", "opus");
    assert.equal(agents.of("dev-a").state, "off", "choosing runs nothing");
    agents.chosen("dev-a");
    await agents.send("dev-a", { kind: "board", text: "go on" });
    await until(() => heard().length === 2);
    assert.deepEqual([heard()[1], board.agentOf("dev-a").session], ["heard go on", session]);
  } finally {
    agents.closeAll();
  }
});

test("a model chosen during a turn is used from the end of that turn", async () => {
  const { agents, ready, idle, until, board } = setup();
  ready();
  const model = () => agents.of("dev-a").options.find((o) => o.id === "model")!;
  try {
    await agents.send("dev-a", you("hang"));
    await until(() => agents.of("dev-a").doing === "sleep");
    const before = model().value;
    const other = model().values.find((v) => v.value !== before)!.value;
    await agents.configure("dev-a", "model", other);
    assert.deepEqual([agents.of("dev-a").state, model().value, board.agentOf("dev-a").own.model], ["busy", before, other]);
    agents.interrupt("dev-a");
    await idle();
    await until(() => model().value === other);
  } finally {
    agents.closeAll();
  }
});

test("Stop ends the turn at once, and nothing of the board starts another before it is on duty", async () => {
  const { board, agents, ready, said, idle, until } = setup();
  ready();
  try {
    await agents.send("dev-a", you("hang"));
    await until(() => agents.of("dev-a").doing === "sleep");
    await agents.send("dev-a", { kind: "board", text: "wake up" });
    board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
    agents.stop("dev-a");
    await until(() => agents.of("dev-a").state === "idle");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual([agents.of("dev-a").state, agents.of("dev-a").waiting], ["idle", 1]);
    const before = said().length;
    board.setDuty(LEADER, { seat: "dev-a", duty: "on" });
    agents.goOn("dev-a");
    await idle();
    assert.equal(said().length, before + 1);
  } finally {
    agents.closeAll();
  }
});

test("an agent on Claude Code waits for the sign-in, and loses no message when it is signed out", async () => {
  const { board, ready, until } = setup();
  board.setProgram(LEADER, { seat: "dev-a", program: "claude" });
  board.noteVm("agent-1", "ready");
  let state: "out" | "ready" | "installing" = "installing";
  let out = false;
  const starts: string[] = [];
  const agents = new Agents(board, (_, program, start) => (starts.push(`${program} ${start.session !== null}`), spawn(process.execPath, [join(import.meta.dirname, "fake-claude.mjs"), out ? "OUT" : ""], { stdio: "pipe" })),
    undefined, 300, undefined, 100, { of: () => state, lost: () => { state = "out"; } });
  const rows = (kind: string) => board.output({ seat: "dev-a" }).filter((r) => r.kind === kind).map((r) => r.text);
  try {
    await assert.rejects(agents.send("dev-a", you("hi")), /still being installed/);
    state = "out";
    await assert.rejects(agents.send("dev-a", you("hi")), /not signed in to Claude Code/);
    assert.equal(agents.reachable("dev-a"), false);
    ready();
    agents.start("dev-a", "brief");
    agents.resume("dev-a");
    assert.deepEqual(starts, [], "nothing runs before the sign-in");
    state = "ready";
    agents.resume("dev-a");
    await until(() => agents.of("dev-a").options.length > 0 && agents.of("dev-a").state === "idle");
    agents.resume("dev-a");
    assert.deepEqual([agents.chooses("dev-a"), rows("agent"), starts], [true, [], ["claude false"]], "the models are there, and nothing runs before one is chosen");
    await agents.configure("dev-a", "model", "opus");
    agents.resume("dev-a");
    assert.deepEqual(rows("agent"), [], "choosing one does not start it");
    board.setChoice("dev-a", "model", "default");
    agents.start("dev-a", "brief", true);
    assert.equal(agents.chooses("dev-a"), false);
    await until(() => rows("agent").length === 1);
    assert.deepEqual(rows("agent"), ["heard brief"], "it needs no Mistral key");
    await until(() => agents.of("dev-a").state === "idle");
    assert.deepEqual(agents.of("dev-a").options.map((o) => o.id), ["model"]);
    assert.deepEqual(agents.planned(), ["dev-a"]);
    assert.equal((await agents.plan("dev-a"))!.plan, "Max");
    assert.deepEqual(board.agentMenu("claude").models.map((m) => m.value), ["default", "opus"]);
    assert.deepEqual(board.agentMenu().models, [], "the menu of Vibe is another one");

    out = true;
    agents.close("dev-a");
    await agents.send("dev-a", you("later"));
    await until(() => state === "out");
    assert.equal(agents.of("dev-a").state, "off");
    assert.equal(agents.of("dev-a").waiting, 1);
    assert.match(rows("note").at(-1)!, /not signed in to Claude Code any more/);
    out = false;
    state = "ready";
    agents.signedIn("agent-1");
    agents.resume("dev-a");
    await until(() => rows("agent").length === 2);
    assert.equal(rows("agent").at(-1), "heard later");
    assert.deepEqual(rows("you"), ["later"], "it stands in the chat once");
    assert.deepEqual(starts, ["claude false", "claude true", "claude true", "claude true"]);
    await until(() => agents.of("dev-a").state === "idle");
    agents.leave("dev-a");
    board.setProgram(LEADER, { seat: "dev-a", program: "vibe" });
    assert.equal(agents.of("dev-a").options.length, 0, "the models of the old program are gone");
  } finally {
    agents.closeAll();
  }
});
