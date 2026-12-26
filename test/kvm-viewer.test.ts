import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cardName, cardProblem, kvm, machine } from "../src/kvm.ts";
import { openFar, PLAYWRIGHT, sameAsThere } from "../src/look.ts";

test("only the 3D machine gets the graphics card, under the same rules as every VM", () => {
  const sizes = { processors: 4, memory: 8, dynamic: true, disk: 60 };
  const plain = machine("one", 26, sizes);
  const xml = machine("one", 26, sizes, "", "/dev/dri/renderD129");
  assert.doesNotMatch(plain, /graphics|video/);
  assert.match(xml, /<graphics type='egl-headless'><gl rendernode='\/dev\/dri\/renderD129'\/><\/graphics>/);
  assert.match(xml, /<video><model type='virtio'><acceleration accel3d='yes'\/><\/model><\/video>/);
  // Nothing else is different.
  assert.equal(xml.replace(/<graphics[\s\S]*<\/video>\n/, ""), plain);
});

test("a graphics card has a name that a person knows", () => {
  const list = "# list\n1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\t73ff  Navi 23 [Radeon RX 6600/6600 XT/6600M]\n\t\t1002 73ff  A board\n10de  NVIDIA Corporation\n\t2684  AD102 [GeForce RTX 4090]\n8086  Intel Corporation\n\t1912  HD Graphics 530\n\nC 03  Display controller\n";
  const pci = (driver: string, id: string) => `DRIVER=${driver}\nPCI_CLASS=30000\nPCI_ID=${id}\nPCI_SLOT_NAME=0000:01:00.0\n`;
  assert.equal(cardName(pci("amdgpu", "1002:73FF"), list), "AMD Radeon RX 6600/6600 XT/6600M (amdgpu)");
  assert.equal(cardName(pci("nvidia", "10DE:2684"), list), "NVIDIA GeForce RTX 4090 (nvidia)");
  assert.equal(cardName(pci("i915", "8086:1912"), list), "Intel HD Graphics 530 (i915)");
  // A card that is newer than the list, no list, and one that is not on the PCI bus.
  assert.equal(cardName(pci("i915", "8086:FFFF"), list), "Intel graphics card (i915)");
  assert.equal(cardName(pci("xe", "ABCD:0001"), ""), "Unknown graphics card (xe)");
  assert.equal(cardName("MODALIAS=platform:vgem\n", list), "Graphics card (vgem)");
});

test("what QEMU says about a card becomes something to do", () => {
  const says = (message: string, user = "libvirt-qemu") => cardProblem(message, "/dev/dri/renderD128", "render", user);
  assert.match(says("internal error: process exited: egl: no drm render node available"), /sudo usermod -aG render libvirt-qemu$/);
  assert.match(says("Display 'egl-headless' is not available. Perhaps you want to install qemu-system-modules-opengl package?"), /sudo apt install qemu-system-modules-opengl /);
  assert.match(says("Couldn't open libEGL.so.1: cannot open shared object file"), / libegl1 /);
  assert.match(says("Display 'egl-headless' is not available.", "qemu"), /sudo dnf install /);
  assert.equal(says("Cannot allocate memory"), "Cannot allocate memory");
});

test("a card that is not there is refused before anything is made", async () => {
  await assert.rejects(kvm.viewer.add({ name: "agent-3d", number: 200, sshKey: "x", card: "/dev/sda" }), /graphics card/);
});

test("Edge comes first, and Chromium only when there is no Edge", async () => {
  const asked: { channel: string; args: string[]; headless: boolean }[] = [];
  const far = (message: string) => ({
    launch: () => { throw new Error("not here"); },
    connect: async (_: string, options: object) => {
      asked.push(JSON.parse((options as { headers: Record<string, string> }).headers["x-playwright-launch-options"]!));
      if (asked.at(-1)!.channel === "msedge") throw new Error(message);
      return {} as never;
    },
  });
  await openFar(far("browserType.connect: Chromium distribution 'msedge' is not found at /opt/microsoft/msedge/msedge\nRun"));
  assert.deepEqual(asked.map((one) => one.channel), ["msedge", "chromium"]);
  assert.ok(asked[1]!.headless && asked[1]!.args.includes("--use-angle=gl-egl"));
  await assert.rejects(openFar(far("Timeout 30000ms exceeded")), /Timeout/);
  assert.equal(asked.length, 3);
});

test("only the Playwright of the same version is used for the 3D machine", () => {
  const folder = mkdtempSync(join(tmpdir(), "pw-test-"));
  const put = (at: string, version: string, says: string) => {
    const core = join(at, "node_modules", "playwright-core");
    mkdirSync(core, { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "playwright-core", version, main: "x.js" }));
    writeFileSync(join(core, "x.js"), `exports.chromium = ${JSON.stringify(says)}`);
  };
  try {
    put(join(folder, "same", "playwright"), PLAYWRIGHT, "usual");
    put(join(folder, "other", "playwright"), "1.2.3", "wrong");
    assert.equal(sameAsThere(join(folder, "home"), () => join(folder, "same")), "usual");
    put(join(folder, "home", `pw-${PLAYWRIGHT}`), PLAYWRIGHT, "own");
    assert.equal(sameAsThere(join(folder, "home"), () => join(folder, "other")), "own");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
