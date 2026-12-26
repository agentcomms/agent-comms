import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { toVhd, vhdFooter } from "../src/base-disk.ts";

test("a qcow2 image becomes a VHD with the same content", () => {
  const folder = mkdtempSync(join(tmpdir(), "disk-"));
  try {
    const cluster = 65536;
    const [size, l1, l2, plain, small] = [1.5 * 1024 * 1024, cluster, 2 * cluster, 3 * cluster, 4 * cluster + 100];
    const packed = deflateRawSync(Buffer.alloc(cluster, "packed "));
    const image = Buffer.alloc(small + packed.length);
    image.writeUInt32BE(0x514649fb, 0);
    image.writeUInt32BE(2, 4);
    image.writeUInt32BE(16, 20);
    image.writeBigUInt64BE(BigInt(size), 24);
    image.writeUInt32BE(1, 36);
    image.writeBigUInt64BE(BigInt(l1), 40);
    image.writeBigUInt64BE((1n << 63n) | BigInt(l2), l1);
    image.writeBigUInt64BE((1n << 63n) | BigInt(plain), l2);
    const sectors = Math.ceil((small % 512 + packed.length) / 512) - 1;
    image.writeBigUInt64BE((1n << 62n) | (BigInt(sectors) << 54n) | BigInt(small), l2 + 2 * 8);
    image.fill("plain ", plain, plain + cluster);
    packed.copy(image, small);
    writeFileSync(join(folder, "a.img"), image);
    toVhd(join(folder, "a.img"), join(folder, "a.vhd"));

    const disk = readFileSync(join(folder, "a.vhd"));
    // Hyper-V wants whole megabytes.
    assert.equal(disk.length, 2 * 1024 * 1024 + 512);
    assert.deepEqual(disk.subarray(0, cluster), Buffer.alloc(cluster, "plain "));
    assert.ok(disk.subarray(cluster, 2 * cluster).every((byte) => byte === 0));
    assert.deepEqual(disk.subarray(2 * cluster, 3 * cluster), Buffer.alloc(cluster, "packed "));
    assert.ok(disk.subarray(3 * cluster, -512).every((byte) => byte === 0));
    assert.deepEqual(disk.subarray(-512), vhdFooter(2 * 1024 * 1024));

    image.writeBigUInt64BE(1n, 8);
    writeFileSync(join(folder, "b.img"), image);
    assert.throws(() => toVhd(join(folder, "b.img"), join(folder, "b.vhd")), /cannot read/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
