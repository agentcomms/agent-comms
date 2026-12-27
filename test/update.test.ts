import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Board, LEADER } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { above, changelog, prepare, released, version, watchReleases } from "../src/release.ts";
import { unit } from "../src/service.ts";

const answers = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test("only whole public versions count, newest first", async () => {
  assert.ok(above("0.10.0", "0.9.9") && above("1.0.0", "0.99.0") && !above("0.2.0", "0.2.0") && !above("0.1.9", "0.2.0"));
  const found = await released(answers([
    { tag_name: "v0.2.0", body: "two" }, { tag_name: "v0.10.0", body: null }, { tag_name: "v0.11.0", draft: true }, { tag_name: "v0.12.0", prerelease: true }, { tag_name: "--upload-pack=x" }, { tag_name: "v1" }]));
  assert.deepEqual(found, [{ version: "0.10.0", tag: "v0.10.0", notes: "" }, { version: "0.2.0", tag: "v0.2.0", notes: "two" }]);
  await assert.rejects(released(answers({}, 403)), /Try again later/);
});

test("the list of changes begins with this version", () => {
  assert.equal(/^## (\S+)/.exec(changelog())?.[1], version());
  // As Git writes it on Windows.
  const at = mkdtempSync(join(folder, "crlf-"));
  writeFileSync(join(at, "CHANGELOG.md"), "# Changes\r\n\r\n## 1.0.0\r\n");
  assert.equal(changelog(at), "## 1.0.0\n");
  assert.equal((JSON.parse(readFileSync(join(import.meta.dirname, "..", "package-lock.json"), "utf8")) as { version: string }).version, version());
});

test("the board looks once a day, and not when that is off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let now = 100 * 24 * 60 * 60_000;
  const board = new Board(openDatabase(":memory:"), () => now);
  let asked = 0;
  const stop = watchReleases(board, (async () => { asked++; return new Response("[]"); }) as unknown as typeof fetch);
  const pass = async (minutes: number) => { for (let i = 0; i < minutes; i += 30) { now += 30 * 60_000; t.mock.timers.tick(30 * 60_000); for (let j = 0; j < 20; j++) await Promise.resolve(); await new Promise((resolve) => setImmediate(resolve)); } };
  await pass(60);
  assert.equal(asked, 1);
  await pass(20 * 60);
  assert.equal(asked, 1);
  await pass(5 * 60);
  assert.equal(asked, 2);
  board.setReleaseCheck(LEADER, { on: false });
  await pass(50 * 60);
  assert.equal(asked, 2);
  stop();
});

test("the service file keeps odd paths whole", () => {
  const text = unit("/opt/no de/node", "/home/a/50% $HOME", { AGENT_COMMS_HOME: '/a "b" $c' });
  assert.match(text, /^WorkingDirectory=\/home\/a\/50%% \$HOME$/m);
  assert.match(text, /^Environment="AGENT_COMMS_HOME=\/a \\"b\\" \$c"$/m);
  assert.match(text, /^ExecStart="\/opt\/no de\/node" "[^"]*50%% \$\$HOME[^"]*main\.ts"$/m);
  assert.throws(() => unit("node", "/a\nExecStart=x", {}), /line break/);
});

// ---- the whole way, with a copy of this program and releases that are only here ----

const folder = mkdtempSync(join(tmpdir(), "agent-comms-update-"));
const [origin, copy, home, list] = ["origin", "copy", "home", "releases.json"].map((name) => join(folder, name)) as [string, string, string, string];
const fake = join(folder, "fake.mjs");
const env = {
  ...process.env, AGENT_COMMS_HOME: home, AGENT_COMMS_PORT: "0", NODE_OPTIONS: `--import=${pathToFileURL(fake).href}`,
  // Git then fetches from the folder instead of GitHub.
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(origin).href}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/agentcomms/agent-comms.git", GIT_CONFIG_KEY_1: "core.autocrlf", GIT_CONFIG_VALUE_1: "false",
};
const git = (at: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: at, encoding: "utf8", env, stdio: "pipe" }).trim();
/** Makes a release in the origin with this version, after `change` had its way with the files. */
function release(number: string, change: () => void = () => {}, inside = number): { version: string; tag: string; notes: string } {
  const file = join(origin, "package.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"version": "[^"]+"/, `"version": "${inside}"`));
  change();
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", number);
  git(origin, "tag", `v${number}`);
  return { version: number, tag: `v${number}`, notes: `New in ${number}` };
}
const publish = (...all: { tag: string; notes: string }[]) => writeFileSync(list, JSON.stringify(all.map(({ tag, notes }) => ({ tag_name: tag, body: notes }))));
const cli = (...args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const child = spawn(process.execPath, [join(copy, "src", "cli.ts"), ...args], { env, windowsHide: true });
  let out = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (part) => { out += part; });
  child.on("close", (code) => resolve({ code, out }));
});
const leader = async (action: string, input: object = {}) => {
  const { port, leaderKey } = JSON.parse(readFileSync(join(home, "server.json"), "utf8")) as { port: number; leaderKey: string };
  return (await fetch(`http://127.0.0.1:${port}/leader/${action}`, { method: "POST", headers: { cookie: `board=${leaderKey}` }, body: JSON.stringify(input) })).json();
};

before(() => {
  Object.assign(process.env, Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("GIT_CONFIG"))));
  mkdirSync(origin);
  for (const part of ["src", "web", "vm", "package.json", "CHANGELOG.md"]) cpSync(join(import.meta.dirname, "..", part), join(origin, part), { recursive: true });
  writeFileSync(fake, `import { readFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => (String(url).startsWith("https://api.github.com/repos/agentcomms/agent-comms/releases") ? new Response(readFileSync(${JSON.stringify(list)})) : real(url, init));
`);
  git(folder, "init", "-q", "-b", "main", origin);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "start");
  git(folder, "clone", "-q", origin, copy);
});
after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));

test("an update takes the new version and keeps the data, and a broken one is taken back", { timeout: 120_000 }, async () => {
  const from = version();
  const good = release("9.0.0");
  publish(good);
  const board = spawn(process.execPath, [join(copy, "src", "main.ts")], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let log = "";
  const up = new Promise<void>((resolve) => { for (const part of [board.stdout, board.stderr]) part.on("data", (data) => { log += data; if (log.includes("is running on")) resolve(); }); });
  const ended = new Promise<number | null>((resolve) => board.once("exit", resolve));
  try {
    await Promise.race([up, ended]);
    await leader("instructions", { key: "theme", text: "Kept over updates" });
    const updated = await cli("update");
    assert.match(updated.out, /Version 9\.0\.0 runs/, log);
    assert.equal(updated.code, 0);
    const now = await leader("state");
    assert.equal(now.theme, "Kept over updates");
    assert.deepEqual([now.release.version, now.release.newer, now.release.last.from, now.paused], ["9.0.0", [], from, null]);
    assert.ok(existsSync(join(home, `board-${from}-before-9.0.0.sqlite`)));
    assert.match((await cli("version")).out, /^agent-comms 9\.0\.0\s*$/);
    assert.match((await cli("update")).out, /no newer version than 9\.0\.0/);

    // It ruins the database first, and then stops by itself.
    publish(good, release("9.1.0", () => writeFileSync(join(origin, "src", "main.ts"), `import { DatabaseSync } from "node:sqlite";
import { HOME } from "./home.ts";
const db = new DatabaseSync(HOME + "/board.sqlite");
db.exec("DROP TABLE vm_setups; UPDATE settings SET value = 'ruined'; PRAGMA user_version = 999");
throw new Error("broken on purpose");
`)));
    await leader("instructions", { key: "theme", text: "Written with 9.0.0" });
    const broken = await cli("update");
    assert.match(broken.out, /Version 9\.0\.0 is back, with its data, because 9\.1\.0 did not work/, log);
    assert.equal(broken.code, 1);
    const back = await leader("state");
    assert.deepEqual([back.release.version, back.theme, back.release.last.to], ["9.0.0", "Written with 9.0.0", "9.1.0"]);
    assert.match(back.release.last.failed, /stopped by itself/);
    assert.equal(git(copy, "status", "--porcelain"), "");
    assert.equal(git(copy, "describe", "--tags"), "v9.0.0");
    await leader("release_seen");
    assert.equal((await leader("state")).release.last, null);
  } finally {
    await cli("stop", "--now");
  }
  assert.equal(await ended, 3, "the program that was started ends with the board");
  const db = new DatabaseSync(join(home, readdirSync(home).find((name) => name.endsWith("before-9.0.0.sqlite"))!), { readOnly: true });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'theme'").get()!.value, "Kept over updates");
  db.close();
});

test("an update that could cost somebody their own changes is refused, and changes nothing", { timeout: 60_000 }, async () => {
  const at = join(folder, "own");
  git(folder, "clone", "-q", "--branch", "main", origin, at);
  git(at, "reset", "-q", "--hard", "v9.0.0");
  const next = release("9.2.0", () => writeFileSync(join(origin, "notes.txt"), "theirs"));
  await prepare(next, at);
  const refused = async (what: RegExp, one = next) => {
    const was = [git(at, "rev-parse", "HEAD"), git(at, "status", "--porcelain")];
    await assert.rejects(prepare(one, at), what);
    assert.deepEqual([git(at, "rev-parse", "HEAD"), git(at, "status", "--porcelain")], was);
  };
  writeFileSync(join(at, "notes.txt"), "mine");
  await refused(/notes\.txt/);
  rmSync(join(at, "notes.txt"));
  writeFileSync(join(at, "CHANGELOG.md"), "mine");
  await refused(/changes of its own, in CHANGELOG\.md/);
  git(at, "commit", "-qam", "mine");
  await refused(/commits that version 9\.2\.0 does not have/);
  git(at, "switch", "-qc", "try");
  await refused(/on the branch try, and only main/);
  git(at, "switch", "-q", "main");
  git(at, "reset", "-q", "--hard", "v9.0.0");
  const wrong = release("9.3.0", () => {}, "9.2.9");
  await refused(/made wrongly/, wrong);
  await refused(/needs Node 99/, release("9.4.0", () => writeFileSync(join(origin, "package.json"), readFileSync(join(origin, "package.json"), "utf8").replace(">=24", ">=99"))));
  rmSync(join(at, ".git"), { recursive: true, force: true });
  await assert.rejects(prepare(next, at), /not made with git clone/);
});
