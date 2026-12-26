import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { VmHost } from "../src/machines.ts";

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
    viewer: { system: "linux", cards: async () => [], add: async () => ({ address: "", hostKey: "" }) },
  };
  const board = new Board(openDatabase(":memory:"));
  const vms = machines(board, host);
  await vms.act({ action: "add", name: "one", memory: 2 });
  assert.equal(board.vms()[0]!.address, "10.87.0.12");
  assert.equal(readFileSync(join(home, "vms", "known_hosts"), "utf8"), "10.87.0.12 ssh-ed25519 BBBB\n");
  await vms.act({ action: "stop", name: "one" });
  await vms.act({ action: "delete", name: "one" });
  assert.deepEqual(did, ["add one 12 ssh-ed25519 AAAA 2", "stop one", "delete one"]);
  assert.deepEqual(board.vms(), []);
  assert.equal(readFileSync(join(home, "vms", "known_hosts"), "utf8"), "");
  await assert.rejects(() => vms.act({ action: "start", name: "one" }), /no such VM/);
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
