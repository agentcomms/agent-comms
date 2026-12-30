import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Looked } from "../src/looked.ts";
// @ts-expect-error The page has no types.
import { looked as split } from "../web/commands.js";

const wait = () => new Promise((resolve) => setTimeout(resolve, 20));

test("only the newest pictures that agents looked at are kept", async () => {
  const folder = mkdtempSync(join(tmpdir(), "looked-"));
  try {
    const looked = new Looked(join(folder, "looked"), 2, 1000);
    const keep = async (bytes: Buffer) => { await wait(); return (split(looked.keep(bytes)) as { pictures: string[] }).pictures[0]!; };
    const png = (n: string) => Buffer.from(`\x89PNG${n}`, "latin1");
    const [one, two, three] = [await keep(png("1")), await keep(png("2")), await keep(png("3"))];
    assert.throws(() => looked.read(one!), /not kept any more/);
    assert.equal(looked.read(two!).base64, png("2").toString("base64"));
    const big = await keep(Buffer.concat([Buffer.from("GIF8"), Buffer.alloc(996)]));
    assert.match(big, /\.gif$/);
    assert.throws(() => looked.read(three!), /not kept any more/);
    assert.throws(() => looked.read("../board.sqlite"), /not a picture/);
    assert.throws(() => looked.keep(Buffer.from("<svg>")), /not a picture/);
    assert.throws(() => looked.keep(Buffer.concat([Buffer.from("GIF8"), Buffer.alloc(4_000_000)])), /too big/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the page tells the words of a step from its pictures", () => {
  const name = `${"a".repeat(32)}.png`;
  assert.deepEqual(split(`Here:\n[picture ${name}]`), { text: "Here:", pictures: [name] });
  assert.deepEqual(split("[picture x.png]"), { text: "[picture x.png]", pictures: [] });
});
