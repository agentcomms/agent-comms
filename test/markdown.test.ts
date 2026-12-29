import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The page's scripts are plain JavaScript.
import { attachedPath, inline, parse, splitFiles, table, tidy, withFiles, write, writeInline } from "../web/markdown.js";

type Block = { from?: number; to?: number; c?: unknown; items?: { c: Block[] }[] };
const plain = (blocks: Block[]): unknown => blocks.map(({ from, to, ...b }) => ({
  ...b,
  ...(Array.isArray(b.c) && b.c.some((x) => x?.type) ? { c: plain(b.c as Block[]) } : {}),
  ...(b.items ? { items: b.items.map((i) => ({ ...i, c: plain(i.c) })) } : {}),
}));
const again = (text: string) => assert.deepEqual(plain(parse(write(parse(text)))), plain(parse(text)), text);

test("what is written means the same as what was read", () => {
  const texts = [
    "# Title\n\nSome **bold**, *slanted*, ~~gone~~ and `code` with [a link](https://example.com/a_(b)).",
    "- one\n- two\n  - deeper\n    1. deepest\n- [ ] open\n- [x] done",
    "1. first\n\n   ```sh\n   npm test\n   ```\n\n2. second\n   more words",
    "> quoted\n> - with a list\n\n---\n\nText\n====\n\nsnake_case and 2 * 3 * 4 and a\\*b",
    "| a | b |\n|---|---|\n| 1 | 2 |\n\n<div>\nkept\n</div>\n\n    indented",
    "---\nname: x\n---\n\ntext  \nafter a break\\\nand another",
    "````md\n```\ninner\n```\n````\n\n***both*** and __strong__ and _em_",
    "``a ` b`` <b>tag</b> ![pic](x.png) <https://example.com>",
  ];
  for (const text of texts) again(text);
  for (const file of ["README.md", "AGENTS.md", "CONTRIBUTING.md"]) again(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
});
test("a list keeps its levels, boxes and code", () => {
  const [list] = parse("- a\n  - [x] b\n- c\n\n  more");
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].c[1].items[0].check, true);
  assert.equal(list.items[1].c.length, 2);
  assert.equal(write([{ type: "list", ordered: true, start: 1, loose: false, items: [{ check: null, c: [{ type: "p", c: ["x"] }, { type: "code", lang: "", text: "y" }] }] }]), "1. x\n\n   ```\n   y\n   ```");
});
test("typed signs stay text", () => {
  for (const words of ["*not bold*", "a_b_c", "[x](y)", "`tick`", "5 * 3", "<b>", "back\\slash"]) assert.deepEqual(inline(writeInline([words])), [words]);
  for (const words of ["# no heading", "- no list", "1. no number", "> no quote", "---", "two\n- lines", "+ x"]) {
    const read = parse(write([{ type: "p", c: [words] }]));
    assert.deepEqual(read.map((b: { type: string; c: unknown }) => [b.type, b.c]), [["p", [words]]], words);
  }
  assert.equal(writeInline(["snake_case stays"]), "snake_case stays");
});
test("spaces move out of bold", () => {
  assert.equal(writeInline([{ t: "strong", c: ["bold "] }, "word"]), "**bold** word");
  assert.deepEqual(tidy([{ t: "em", c: [" "] }, { t: "strong", c: [] }]), [" "]);
});

test("a table is read into cells, and other text is not", () => {
  const found = table("| Draft | N |\n|---|--:|\n| `T-1` | a \\| b |\n| **x** |");
  assert.deepEqual(found, { align: ["", "right"], head: [["Draft"], ["N"]], rows: [[[{ t: "code", v: "T-1" }], ["a | b"]], [[{ t: "strong", c: ["x"] }], []]] });
  assert.equal(table("a | b\nc | d"), null);
  assert.equal(table("<div>"), null);
});

test("the files of a message stand at its end, and the page takes them off again", () => {
  const now = Date.UTC(2026, 11, 29, 22, 41, 5);
  const first = attachedPath("My car (new).png", now, []);
  assert.equal(first, "messages/2026-12-29/224105-My-car-new-.png");
  assert.equal(attachedPath("My car (new).png", now, [first]), "messages/2026-12-29/224105-2-My-car-new-.png");
  assert.equal(attachedPath("../..", now, []), "messages/2026-12-29/224105-file");
  assert.equal(withFiles("Look", []), "Look");
  assert.deepEqual(splitFiles(withFiles("Look\n\n- at this", [first])), { text: "Look\n\n- at this", paths: [first] });
  assert.deepEqual(splitFiles(withFiles("", [first])), { text: "", paths: [first] });
  // Words that only look like it stay words.
  const own = withFiles("Look", ["messages/a"]) + "\nand more";
  assert.deepEqual(splitFiles(own), { text: own, paths: [] });
});
