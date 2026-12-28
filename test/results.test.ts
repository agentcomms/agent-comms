import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Results, startPage } from "../src/results.ts";

const at = (address: string, path = "", host?: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
  const url = new URL(address);
  http.get({ host: "127.0.0.1", port: url.port, path: path || url.pathname, headers: { host: host ?? url.host } }, async (res) => {
    let body = "";
    for await (const part of res) body += part;
    resolve({ status: res.statusCode!, type: res.headers["content-type"]!, body });
  }).once("error", reject);
});

test("what the agents built opens from its branch, and nothing else does", async () => {
  const place = mkdtempSync(join(tmpdir(), "agent-comms-results-"));
  mkdirSync(join(place, "repo", "js"), { recursive: true });
  writeFileSync(join(place, "repo", "index.html"), "<h1>Bricks</h1>");
  writeFileSync(join(place, "repo", "js", "car.js"), "go()");
  writeFileSync(join(place, "secret.txt"), "secret");
  execFileSync("tar", ["-czf", "repo.tgz", "repo"], { cwd: place });
  const asked: [string, string | null][] = [];
  const load = (async (address: string, options: RequestInit) => {
    const key = new Headers(options.headers).get("authorization");
    asked.push([address, key]);
    return key === "Bearer good" ? new Response(readFileSync(join(place, "repo.tgz"))) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const results = new Results(join(place, "results"), load);
  const repo = "https://github.com/me/game";
  await assert.rejects(results.open("T-1", repo, "main", async () => ["bad"]), /GitHub does not show this branch/);
  const url = await results.open("T-1", repo, "brick/racer", async () => ["bad", "good", "later"]);
  assert.match(url, /^http:\/\/t-1\.localhost:\d+\/index\.html$/);
  assert.deepEqual(asked.slice(-3), [null, "Bearer bad", "Bearer good"].map((key) => ["https://api.github.com/repos/me/game/tarball/brick/racer", key]));
  assert.equal((await at(url)).body, "<h1>Bricks</h1>");
  assert.match((await at(url, "/js/car.js")).type, /^text\/javascript/);
  for (const path of ["/../../secret.txt", "/..%2f..%2fsecret.txt", "/..%5c..%5csecret.txt", "/nothing"]) assert.equal((await at(url, path)).status, 404, path);
  const { port } = new URL(url);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `t-2.localhost:${port}`, `evil.example:${port}`]) assert.equal((await at(url, "/index.html", host)).status, 404, host);
  await assert.rejects(results.open("T-1", "https://gitlab.com/me/game", null, async () => []), /only open what is on GitHub/);
  results.close();
  rmSync(place, { recursive: true, force: true });
});

test("a page that must be built first is not shown empty", () => {
  const folder = mkdtempSync(join(tmpdir(), "agent-comms-start-"));
  assert.throws(() => startPage(folder), /no index\.html/);
  writeFileSync(join(folder, "index.html"), '<script type="module" src="/src/main.tsx"></script>');
  assert.throws(() => startPage(folder), /must be built/);
  mkdirSync(join(folder, "dist"));
  writeFileSync(join(folder, "dist", "index.html"), '<script src="a.js"></script>');
  assert.equal(startPage(folder), "dist/index.html");
  const several = join(folder, "several");
  for (const name of ["golf", "race"]) {
    mkdirSync(join(several, name), { recursive: true });
    writeFileSync(join(several, name, "index.html"), "");
  }
  assert.equal(startPage(several, "race"), "race/index.html");
  assert.throws(() => startPage(several), /no index\.html/, "nobody knows which one");
  rmSync(join(several, "golf"), { recursive: true });
  assert.equal(startPage(several, "other"), "race/index.html");
  rmSync(folder, { recursive: true, force: true });
});
