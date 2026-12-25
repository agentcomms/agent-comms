import assert from "node:assert/strict";
import { test } from "node:test";
import { Board, LEADER } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { GETTING_READY, VmKeeper } from "../src/vm-keeper.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));
function setup(fail: (action: string, name?: string) => string | undefined = () => undefined) {
  let now = 1_800_000_000_000;
  const board = new Board(openDatabase(":memory:"), () => now);
  board.openSeat(LEADER, { name: "coordinator", role: "coordinator" });
  board.openSeat(LEADER, { name: "dev-a" });
  board.addVm(LEADER, { name: "agent-1", address: "10.87.0.11" });
  board.setVm(LEADER, { seat: "dev-a", vm: "agent-1" });
  const did: string[] = [];
  const act = async (action: string, name?: string) => {
    did.push([action, name].filter(Boolean).join(" "));
    const error = fail(action, name);
    if (error) throw new Error(error);
    if (action !== "add") return {};
    board.addVm(LEADER, { name: "agent-2", address: "10.87.0.12" });
    return { vm: "agent-2" };
  };
  const keeper = new VmKeeper(board, { act, agents: null, cli: "cli.ts" });
  /** Lets some minutes go by, and has the keeper look before and after. */
  const pass = async (minutes: number) => {
    await keeper.round();
    now += minutes * 60_000;
    await keeper.round();
  };
  const vm = (name = "agent-1") => board.vms().find((v) => v.name === name)!;
  return { board, keeper, did, pass, vm };
}
const lead = { name: "coordinator", role: "coordinator" as const };

test("the VM of a member on duty is started, then restarted once, then reported", async () => {
  const { board, did, pass, vm } = setup();
  await pass(0.1);
  assert.deepEqual(did, []);
  await pass(1);
  assert.deepEqual(did, ["start agent-1"]);
  board.noteVm("agent-1", "offline", GETTING_READY);
  await pass(10);
  assert.equal(did.length, 1, "installing takes long and is no problem");
  board.noteVm("agent-1", "offline", "timed out");
  await pass(1);
  assert.deepEqual(did, ["start agent-1", "stop agent-1", "start agent-1"]);
  assert.equal(vm().problem, null);
  await pass(5);
  assert.match(vm().problem!, /also after a restart. timed out/);
  assert.equal(board.waiting("coordinator"), 1);
  board.noteVm("agent-1", "ready");
  assert.equal(vm().problem, null);
});

test("a VM stays off when its member is off duty or it has none", async () => {
  const { board, did, pass } = setup();
  board.setDuty(LEADER, { seat: "dev-a", duty: "off" });
  board.addVm(LEADER, { name: "agent-3", address: "10.87.0.13" });
  for (const vm of ["agent-1", "agent-3"]) {
    board.noteVm(vm, "ready");
    board.noteVm(vm, "offline", "Shut down.");
  }
  await pass(30);
  assert.deepEqual(did, []);
  board.setDuty(LEADER, { seat: "dev-a", duty: "on" });
  await pass(1);
  assert.deepEqual(did, ["start agent-1"]);
});

test("a new VM without a member is watched until it was ready once", async () => {
  const { board, did, pass, vm } = setup();
  board.setVm(LEADER, { seat: "dev-a", vm: "" });
  await pass(1);
  await pass(5);
  await pass(5);
  assert.deepEqual(did, ["start agent-1", "stop agent-1", "start agent-1"]);
  assert.match(vm().problem!, /does not answer/);
  assert.equal(board.isFresh(vm()), true);
  board.noteVm("agent-1", "ready");
  board.noteVm("agent-1", "offline");
  assert.equal(board.isFresh(vm()), false);
});

test("a coordinator moves a member out of a broken VM, once a day", async () => {
  const { board, keeper, did, pass, vm } = setup((action) => (action === "start" ? "Its disk is missing." : undefined));
  assert.throws(() => keeper.replace(lead, { seat: "dev-a" }), /no problem/);
  await pass(1);
  assert.match(vm().problem!, /could not be started. Its disk is missing/);
  assert.throws(() => keeper.replace({ name: "dev-a", role: "dev" }, { seat: "dev-a" }), /coordinator/);
  keeper.replace(lead, { seat: "dev-a" });
  assert.throws(() => keeper.replace(lead, { seat: "dev-a" }), /busy|24 hours/);
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual(did, ["start agent-1", "stop agent-1", "add agent-1"]);
  assert.equal(board.seat("dev-a").vm, "agent-2");
  assert.throws(() => board.setVm(LEADER, { seat: "coordinator", vm: "agent-1" }), /has a problem/);
  board.vmProblem("agent-2", "Broken too.");
  assert.throws(() => keeper.replace(lead, { seat: "dev-a" }), /24 hours/);
  keeper.replace(LEADER, { seat: "dev-a" });
});

test("a failed move leaves the member where it was, with the reason", async () => {
  const { board, keeper, pass, vm } = setup((action) => (action === "stop" ? undefined : "Only 12 GB of memory is free."));
  await pass(1);
  keeper.replace(LEADER, { seat: "dev-a" });
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(board.seat("dev-a").vm, "agent-1");
  assert.match(vm().problem!, /could not get a new VM. Only 12 GB/);
});
