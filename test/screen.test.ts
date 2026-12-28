import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page has no types.
import { keysOf, Screen } from "../web/screen.js";

type Piece = { text: string; style: string; link: string; here: boolean };
const lines = (screen: { drawn(): Piece[][] }) => screen.drawn().map((pieces) => pieces.map((p) => p.text).join("").trimEnd());

test("a sign-in shows its link, also over several lines, and where to type", () => {
  const screen = new Screen(20, 8);
  const link = `https://claude.example/authorize?code=true&state=${"a".repeat(20)}`;
  screen.write(`Opening browser\r\n\x1b]8;;${link}\x07\x1b[94m${link}\x1b[39m\x1b]8;;\x07\r\nPaste code > `);
  assert.deepEqual(lines(screen), ["Opening browser", link.slice(0, 20), link.slice(20, 40), link.slice(40, 60), link.slice(60), "Paste code >", "", ""]);
  const pieces = (screen.drawn() as Piece[][]).flat();
  assert.deepEqual([...new Set(pieces.filter((p) => p.link).map((p) => p.link))], [link]);
  assert.equal(pieces.find((p) => p.link)!.style, "blue");
  assert.deepEqual(screen.drawn()[5].findIndex((p: Piece) => p.here), 1, "the cursor stands behind the question");
});

test("an address without a mark is a link too, and nothing but the web is", () => {
  const screen = new Screen(20, 6);
  screen.write("See https://claude.example/abcdef now\r\n\x1b]8;;javascript:alert(1)\x07click\x1b]8;;\x07 file:///etc");
  assert.deepEqual([...new Set((screen.drawn() as Piece[][]).flat().map((p) => p.link).filter(Boolean))], ["https://claude.example/abcdef"]);
});

test("a program can move about, wipe, scroll and colour, and commands may arrive in pieces", () => {
  const answers: string[] = [];
  const screen = new Screen(10, 3, (keys: string) => answers.push(keys));
  for (const byte of new TextEncoder().encode("one\r\ntwo\r\nthr\u00e9e\r\nfour\x1b[1;1H\x1b[KX\x1b[2;3H\x1b[1;31m!\x1b[0m\x1b[6n")) screen.write(Uint8Array.of(byte));
  assert.deepEqual(lines(screen), ["X", "th!\u00e9e", "four"]);
  assert.equal(screen.drawn()[1].find((p: Piece) => p.text === "!").style, "bold red");
  assert.deepEqual(answers, ["\x1b[2;4R"]);
  screen.write("\x1b[?1049h\x1b[?25l\x1b[2Jnew\x1b[38;2;1;2;3mx\x1b[38;5;9my");
  assert.deepEqual(lines(screen), ["newxy", "", ""]);
  assert.ok(!(screen.drawn() as Piece[][]).flat().some((p) => p.here));
  screen.write(`\x1bPq${"z".repeat(50)}\x1b\\\x1b[999;999H\x1b[99Aok\x1b[5Pend`);
  assert.equal(lines(screen).length, 3);
});

test("keys go to the program, and the browser keeps its own", () => {
  assert.deepEqual([{ key: "a" }, { key: "Enter" }, { key: "ArrowUp" }, { key: "c", ctrlKey: true }, { key: "Backspace" }].map((k) => keysOf(k)), ["a", "\r", "\x1b[A", "\x03", "\x7f"]);
  assert.deepEqual([{ key: "v", ctrlKey: true }, { key: "Shift" }, { key: "F5" }, { key: "Tab", shiftKey: true }, { key: "x", metaKey: true }].map((k) => keysOf(k)), [null, null, null, null, null]);
});
