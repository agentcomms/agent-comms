import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkBranch, findLeaks, leakList } from "../src/leaks.ts";
import { TOOL } from "../src/vms.ts";

// Put together here, so that no search takes this file for a leak.
const github = `ghp${"_"}${"a1B2".repeat(9)}`;
const patch = (file: string, ...lines: string[]) => `From ${"ab12".repeat(10)} Mon Sep 17 00:00:00 2001\nSubject: Work\n\ndiff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;

test("keys and passwords are found in what is added, and never repeated", () => {
  for (const line of [`const k = "${github}"`, `-----BEGIN ${"RSA PRIVATE"} KEY-----`, `url = postgres://me:${"hunter22"}@db/x`, `password: "${"abcdef123456"}"`]) {
    const found = findLeaks(patch("a.js", `+${line}`));
    assert.equal(found.length, 1, line);
    assert.equal(found[0]!.commit, "ab12ab1");
    assert.doesNotMatch(leakList(found), /a1B2|hunter|abcdef/);
  }
  for (const line of ["+const password = process.env.PASSWORD", "+token: \"${{ secrets.GITHUB_TOKEN }}\"", "+<input placeholder=\"password\">", `-const k = "${github}"`, ` const k = "${github}"`]) assert.deepEqual(findLeaks(patch("a.js", line)), [], line);
  assert.equal(findLeaks(patch(".env", "+A=1")).length, 1);
  assert.equal(findLeaks(patch(".env.example", "+A=1")).length, 0);
  // A later commit that removes it leaves it in the history.
  assert.equal(findLeaks(patch("a.js", `+"${github}"`) + patch("a.js", `-"${github}"`)).length, 1);
  assert.equal(findLeaks(patch("a.js", "+x = plain-looking-team-key"), ["plain-looking-team-key"])[0]!.ours, true);
});

test("a branch that cannot be searched says so", async () => {
  const asked: string[] = [];
  const answers = (status: number, body = "") => (async (address: string, options: RequestInit) => {
    const key = new Headers(options.headers).get("authorization");
    asked.push(`${address} ${key}`);
    return key ? new Response(body, { status }) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const check = (load: typeof fetch) => checkBranch("https://github.com/me/site", null, "t/1", ["k"], [], load);
  assert.equal((await check(answers(200, patch("a.js", `+${github}`)))).leaks.length, 1);
  assert.equal(asked.at(-1), "https://api.github.com/repos/me/site/compare/HEAD...t/1 Bearer k");
  assert.match((await check(answers(406))).missed!, /too large/);
  assert.match((await check((async () => { throw new Error("off"); }) as unknown as typeof fetch)).missed!, /did not answer/);
});

test("a VM gets every file that its command needs", () => {
  for (const file of TOOL) for (const [, needed] of readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").matchAll(/^import (?!type ).*from "\.\/([^"]+)"/gm)) assert.ok(TOOL.includes(needed!), `${file} needs ${needed}`);
});
