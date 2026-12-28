import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
// @ts-expect-error The page is plain JavaScript.
import { qr } from "../web/qr.js";

const drawn = (text: string) => createHash("sha256").update((qr(text) as boolean[][]).map((row) => row.map(Number).join("")).join("\n")).digest("hex").slice(0, 16);
test("a link becomes a QR code of the right size, and a text that is too long none", () => {
  assert.deepEqual([17, 32, 53, 78, 106].map((n) => qr("x".repeat(n)).length), [21, 25, 29, 33, 37]);
  assert.equal(qr("x".repeat(107)), null);
});
// These were read back with a decoder (jsQR), as were texts of every length.
test("the codes are the ones that a decoder has read", () => {
  assert.deepEqual([drawn("a"), drawn("https://pc.tail1.ts.net/#pair=abcde-fghij")], ["56bb324cb2e86a13", "ee930689627c6ca1"]);
});
