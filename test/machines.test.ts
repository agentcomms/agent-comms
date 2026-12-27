import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { VmHost } from "../src/machines.ts";
import type { Viewer, ViewerWatch } from "../src/viewer.ts";

// The board reads its folder when it starts, so it must be set before.
const home = mkdtempSync(join(tmpdir(), "machines-"));
process.env.AGENT_COMMS_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { Board } = await import("../src/board.ts");
const { openDatabase } = await import("../src/db.ts");
const { machines } = await import("../src/machines.ts");

test("the board makes and deletes VMs through any host", async () => {

  mkdirSync(join(home, "vms"));
  writeFileSync(join(home, "vms", "id_ed25519"), "private");
  writeFileSync(join(home, "vms", "id_ed25519.pub"), "ssh-ed25519 AAAA agent-comms\n");
  const did: string[] = [];
  const note = (what: string) => async (name: string) => did.push(`${what} ${name}`);
  const host: VmHost = {
    installed: () => true, outdated: () => false, update: async () => {}, room: () => 3,
    add: async ({ name, number, sshKey, memory }) => {
      if (number === 11) throw new Error("The number 11 is taken by another VM.");
      did.push(`add ${name} ${number} ${sshKey} ${memory}`);
      return { address: `10.87.0.${number}`, hostKey: "ssh-ed25519 BBBB" };
    },
    change: note("change"), start: note("start"), stop: note("stop"), delete: note("delete"),
    viewer: {
      system: "windows", cards: async () => [{ id: "PCI\\1", name: "Card", memory: 24 }],
      add: async ({ sshKey: _, ...order }) => { did.push(JSON.stringify(order).replace(/agent-3d-\w+/, "NAME")); return { address: `10.87.0.${order.number}`, hostKey: "ssh-ed25519 CCCC" }; },
    },
  };
  const board = new Board(openDatabase(":memory:"));
  const vms = machines(board, host);
  await vms.act({ action: "add", name: "one", memory: 2 });
  assert.equal(board.vms()[0]!.address, "10.87.0.12");
  assert.equal(readFileSync(join(home, "vms", "known_hosts"), "utf8"), "10.87.0.12 ssh-ed25519 BBBB\n");
  let working = true;
  const patient = machines(board, { ...host, change: async (name, { memory }) => did.push(`change ${name} ${memory}`) }, null, () => working);
  board.openSeat({ name: "leader", role: "leader" }, { name: "ann", role: "coordinator" });
  board.setVm({ name: "leader", role: "leader" }, { seat: "ann", vm: "one" });
  did.length = 0;
  await patient.act({ action: "change", name: "one", memory: 4 });
  patient.due();
  assert.deepEqual([did, board.vms()[0]!.memory, Object.keys(board.vmLater())], [[], 2, ["one"]], "it waits for the agent");
  working = false;
  patient.due();
  while (patient.jobs().length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([did, board.vms()[0]!.memory, board.vmLater()], [["change one 4"], 4, {}]);
  board.removeSeat({ name: "leader", role: "leader" }, { name: "ann" });
  did.length = 0;
  did.push("add one 12 ssh-ed25519 AAAA 2");
  await vms.act({ action: "stop", name: "one" });
  await vms.act({ action: "delete", name: "one" });
  assert.deepEqual(did, ["add one 12 ssh-ed25519 AAAA 2", "stop one", "delete one"]);
  assert.deepEqual(board.vms(), []);
  assert.equal(readFileSync(join(home, "vms", "known_hosts"), "utf8"), "");
  await assert.rejects(() => vms.act({ action: "start", name: "one" }), /no such VM/);

  // The 3D machine. Nobody lives in it, so it is not among the VMs.
  did.length = 0;
  let machine: Viewer | null = null;
  const threeD = { machine: () => machine, set: (next: Viewer | null) => { machine = next; } } as ViewerWatch;
  const with3d = machines(board, host, threeD);
  const iso = join(home, "Windows.iso");
  const add = (more: object) => with3d.act({ action: "add-3d", card: "PCI\\1", iso, share: 25, ...more });
  await assert.rejects(() => add({ card: "other" }), /graphics card/);
  await assert.rejects(() => add({ share: 90 }), process.platform === "win32" ? /no file|percent/ : /path/);
  if (process.platform !== "win32") return;
  writeFileSync(iso, "");
  await add({ iso: `"${iso}"` });
  while (with3d.jobs().length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(JSON.parse(did[0]!), { name: "NAME", number: 11, card: "PCI\\1", iso, share: 25 });
  assert.equal(machine!.about, "Windows, 8 GB of memory, about 6 GB of the Card");
  assert.deepEqual(board.vms(), []);
  await assert.rejects(() => add({}), /already/);
  // Its address is taken, so the next VM gets another one.
  await with3d.act({ action: "add", name: "two", memory: 2 });
  assert.equal(board.vms()[0]!.address, "10.87.0.12");
  await with3d.act({ action: "stop-3d" });
  assert.equal(machine!.off, true);
  await with3d.act({ action: "delete-3d" });
  assert.equal(machine, null);
  assert.match(did.at(-1)!, /^delete agent-3d-/);
});

test("a sealed key opens again, and shows when it was changed", async () => {
  const { lock, unlock } = await import("../src/secret.ts");
  const sealed = lock("ghp_example");
  assert.notEqual(lock("ghp_example"), sealed);
  assert.equal(unlock(sealed), "ghp_example");
  const bytes = Buffer.from(sealed, "base64");
  bytes[bytes.length - 1]! ^= 1;
  assert.throws(() => unlock(bytes.toString("base64")));
});

test("on Linux a VM is held to the rules of the board, with an address of its own", async () => {
  const { machine, rules } = await import("../src/kvm.ts");
  const xml = machine("one", 26, { processors: 2, memory: 4, dynamic: true, disk: 60 });
  assert.match(xml, /<filterref filter='agent-comms'><parameter name='IP' value='10\.87\.0\.26'\/>/);
  assert.match(xml, /52:54:00:87:00:1a/);
  const list = rules();
  // The home network is closed before the internet is opened, and nothing comes in but SSH from this PC.
  const at = (words: string) => { const found = list.indexOf(words); assert.notEqual(found, -1, words); return Number(/priority='(\d+)'/.exec(list.slice(list.lastIndexOf("<rule", found)))![1]); };
  assert.ok(at("dstipaddr='192.168.0.0'") < at("<all/></rule>\n<rule action='drop'"));
  assert.equal(list.match(/action='accept' direction='in'/g)!.length, 1);
  assert.match(list, /<rule action='drop' direction='inout' priority='500'><all-ipv6\/>/);
});
