import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { failedAgain, busiest, cause, slower, scripted, tooLong, within, shows, countLooks, endLooks, forTurn, farBrowser, reachable, stepped, steps, use, freshEyes, localFile, NOTES_3D, notThisOne, oneMore, oneScript, overtime, serve, smoothness } from "../src/look.ts";

test("a file:// address is read from this machine, also for the 3D machine", () => {
  const path = join(tmpdir(), "my game", "index.html");
  assert.equal(localFile(`${pathToFileURL(path).href}?day=1#top`), path);
  assert.equal(localFile("http://localhost:8761/"), "http://localhost:8761/");
});
test("a developer hears when a page was looked at often enough, and plays it no more by script", () => {
  const folder = mkdtempSync(join(tmpdir(), "look-test-"));
  const file = join(folder, "deep", "looks.json");
  try {
    assert.equal(oneMore(true, file), null, "nobody without a task is counted");
    countLooks("T-3", true, file);
    for (let i = 0; i < 14; i++) assert.equal(oneMore(true, file), null);
    countLooks("T-3", false, file);
    assert.match(oneMore(true, file)!, /15 times for T-3.*submit T-3/);
    for (let i = 0; i < 15; i++) oneMore(true, file);
    assert.throws(() => oneMore(true, file), /no more scripts.*submit T-3/);
    assert.match(oneMore(false, file)!, /31 times/, "a picture is always possible");
    countLooks("T-4", false, file);
    assert.equal(oneMore(true, file), null, "another task begins again");
    endLooks(file);
    assert.equal(oneMore(true, file), null);
    countLooks("T-6", true, file);
    const start = Date.now(), after = (minutes: number) => overtime(start + minutes * 60_000, file);
    assert.equal(after(12), null);
    assert.match(after(21)!, /work on T-6 for 2[01] minutes/);
    assert.equal(after(25), null, "not with every look");
    assert.match(after(625)!, /2[45] minutes/, "a night away does not count");
    writeFileSync(file, JSON.stringify({ task: "T-5", looks: 0, review: true }));
    assert.equal(oneMore(true, file), null);
    assert.match(oneMore(true, file)!, /2 times for the review of T-5.*approve T-5.*did not try/);
    for (let i = 0; i < 40; i++) oneMore(true, file);
    assert.match(oneMore(true, file)!, /43 times for the review/, "nothing is refused to a reviewer");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
test("a page for the 3D machine comes with the files of its repository, and no others", async () => {
  const folder = mkdtempSync(join(tmpdir(), "look-test-"));
  try {
    mkdirSync(join(folder, "repo", ".git"), { recursive: true });
    mkdirSync(join(folder, "repo", "my game"));
    writeFileSync(join(folder, "secret.txt"), "no");
    writeFileSync(join(folder, "repo", "shared.js"), "1");
    writeFileSync(join(folder, "repo", "my game", "index.html"), "<p>hi");
    const site = await serve(join(folder, "repo", "my game", "index.html"));
    try {
      const page = await fetch(site.url);
      assert.equal(await page.text(), "<p>hi");
      assert.equal(page.headers.get("content-type"), "text/html");
      assert.equal((await fetch(new URL("../shared.js", site.url))).headers.get("content-type"), "text/javascript");
      assert.equal((await fetch(new URL("/..%2fsecret.txt", site.url))).status, 404);
    } finally { site.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("fresh eyes come from the program of the agent, and can only read", () => {
  const [vibe, claude] = [freshEyes(undefined, "/tmp/x", "-look"), freshEyes("claude", "/tmp/x", "-look")];
  assert.deepEqual([vibe[0], vibe[1].slice(-2)], ["vibe", ["-p", "-look"]]);
  assert.deepEqual([claude[0], claude[1].slice(-2)], ["claude", ["--", "-look"]]);
  assert.equal(claude[1][claude[1].indexOf("--tools") + 1], "Read");
  const codex = freshEyes("codex", "/tmp/x", "-look");
  assert.deepEqual([codex[0], codex[1].slice(-2)], ["codex", ["--", "-look"]]);
  assert.equal(codex[1][codex[1].indexOf("--sandbox") + 1], "read-only");
});

test("a page that is slow on a strong graphics card is said to be too slow", () => {
  assert.equal(smoothness(58), "Frames a second: 58. That machine draws at most 60.");
  assert.match(smoothness(37), /^Frames a second: 37\..*Too slow:.*send it back when you review it.*trouble "the place/);
});
test("a look waits for the 3D machine through a restart, and hears at once when there is none", async () => {
  const answers = (...all: ({ machine: boolean; ready: boolean; ahead: number } | null)[]) => { let n = 0; return { ask: async () => all[Math.min(n++, all.length - 1)]!, asked: () => n }; };
  const back = answers(null, { machine: true, ready: false, ahead: 0 }, { machine: true, ready: true, ahead: 2 });
  await forTurn(back.ask, 1);
  assert.equal(back.asked(), 3);
  const none = answers({ machine: false, ready: false, ahead: 0 });
  await assert.rejects(forTurn(none.ask, 1), /no machine with a graphics card/);
  assert.equal(none.asked(), 1);
  await assert.rejects(forTurn(answers(null).ask, 1, [3, 9]), /does not answer/);
});

test("the 3D machine also opens pages at the address of the VM that looks", () => {
  const card = (address: string, family: "IPv4" | "IPv6", internal: boolean) => ({ address, family, internal, netmask: "", mac: "", cidr: null, scopeid: 0 }) as never;
  assert.equal(reachable({ lo: [card("127.0.0.1", "IPv4", true)], eth0: [card("10.87.0.20", "IPv4", false), card("fe80::1", "IPv6", false)] }), "<loopback>,10.87.0.20");
});

test("run steps the time of the page with keys held down, draws again after it, and says how far a slow page got", async () => {
  assert.deepEqual([stepped("click #a; wait 500"), stepped("click #a; run 30"), stepped("", 'person("run 5 ArrowUp")')], [false, true, true]);
  assert.throws(() => steps("run fast"), /not something to do/);
  const did: string[] = [];
  let time = 0;
  const page = {
    evaluate: async (code: string) => void did.push(code.includes("true") ? "still" : "draws"), waitForTimeout: async () => {},
    clock: { runFor: async (ms: number) => void (did.push(String(ms)), time += 40_000) },
    keyboard: { down: async (key: string) => void did.push(`+${key}`), up: async (key: string) => void did.push(`-${key}`) },
  } as never;
  await use(page, "run 2.5 ArrowUp+a", () => time);
  assert.deepEqual(did, ["+ArrowUp", "+a", "still", "1000", "1000", "500", "draws", "-ArrowUp", "-a"]);
  did.length = 0;
  await assert.rejects(use(page, "run 30 ArrowUp", () => time), /got 4 seconds far/);
  assert.deepEqual(did.slice(-2), ["draws", "-ArrowUp"]);
});

test("a line that breaks while the board starts again is tried again, and another fault is not", async () => {
  let tries = 0;
  const after = (times: number, words: string) => () => (++tries > times ? Promise.resolve("browser" as never) : Promise.reject(new Error(words)));
  assert.equal(await farBrowser(after(2, "WebSocket error: socket hang up"), async () => {}, 0), "browser");
  assert.equal(tries, 3);
  tries = 0;
  await assert.rejects(farBrowser(after(2, "Playwright version mismatch"), async () => {}, 0), /mismatch/);
  await assert.rejects(farBrowser(after(99, "socket hang up"), async () => {}, 0), /hang up/);
});

test("what the leader chose goes before the usual limits", () => {
  const folder = mkdtempSync(join(tmpdir(), "look-limits-")), file = join(folder, "looks.json"), now = Date.now();
  const keep = (limits: object | null, review: boolean) => writeFileSync(file, JSON.stringify({ task: "T-3", looks: 4, review, since: now, last: now, limits }));
  const late = (minutes: number) => overtime(now + minutes * 60_000, file);
  keep({ review_looks: "none", long_work: "10" }, true);
  for (let i = 0; i < 20; i++) assert.equal(oneMore(true, file), null);
  assert.match(late(11)!, /You review T-3/);
  keep({ dev_looks: "5", long_work: "never" }, false);
  assert.match(oneMore(true, file)!, /5 times for T-3/);
  assert.equal(late(14), null);
  keep(null, true);
  assert.match(oneMore(true, file)!, /5 times for the review/);
  rmSync(folder, { recursive: true, force: true });
});

test("a page that draws in 3D is noticed without touching its canvas, and a stopped look does not count", () => {
  class HTMLCanvasElement { getContext(kind: string) { return kind === "none" ? null : { kind }; } }
  const window: { __drawsIn3D?: boolean } = {};
  new Function("HTMLCanvasElement", "window", NOTES_3D)(HTMLCanvasElement, window);
  const canvas = new HTMLCanvasElement();
  assert.deepEqual(canvas.getContext("2d"), { kind: "2d" });
  assert.equal(window.__drawsIn3D, undefined);
  assert.deepEqual(canvas.getContext("webgl2"), { kind: "webgl2" });
  assert.equal(window.__drawsIn3D, true);
  const folder = mkdtempSync(join(tmpdir(), "look-stopped-")), file = join(folder, "looks.json");
  notThisOne(file);
  countLooks("T-3", true, file);
  for (let i = 0; i < 14; i++) oneMore(false, file);
  notThisOne(file);
  assert.equal(oneMore(false, file), null);
  assert.match(oneMore(false, file)!, /15 times/);
  rmSync(folder, { recursive: true, force: true });
});

test("who writes one test script after the other hears to stop, and then no new one runs", () => {
  const folder = mkdtempSync(join(tmpdir(), "look-scripts-")), file = join(folder, "looks.json"), script = (n: number) => `${n};`.repeat(300);
  assert.equal(oneScript(script(1), file), null, "nobody without a task is counted");
  countLooks("T-3", true, file);
  for (const n of [1, 2, 3, 3, 1]) assert.equal(oneScript(script(n), file), null);
  for (let i = 0; i < 20; i++) assert.equal(oneScript(`game.speed${i}`, file), null, "a question is no script");
  assert.match(oneScript(script(4), file)!, /test script 4 for T-3.*hand in T-3/);
  for (const n of [5, 6, 7, 8]) assert.match(oneScript(script(n), file)!, /Write no more/);
  assert.throws(() => oneScript(script(9), file), /8 test scripts for T-3, so no new ones/);
  assert.equal(oneScript(script(8), file), null, "one that ran before can run again");
  const now = Date.now(), set = (test_scripts: string) => writeFileSync(file, JSON.stringify({ task: "T-4", looks: 0, review: true, since: now, last: now, limits: { test_scripts } }));
  set("none");
  for (let n = 0; n < 30; n++) assert.equal(oneScript(script(n), file), null);
  set("2");
  oneScript(script(1), file);
  assert.match(oneScript(script(2), file)!, /decide about T-4/);
  rmSync(folder, { recursive: true, force: true });
});

test("what waits for nothing ends with what the page shows", async () => {
  const page = { evaluate: async () => "Main menu\n New game", screenshot: async () => {} };
  assert.equal(await within(page, Promise.resolve(7), 1, "Your script still ran", "a.png"), 7);
  await assert.rejects(within(page, Promise.reject(new Error("no car")), 1, "Your script still ran", "a.png"), /^Error: no car$/);
  await assert.rejects(within(page, new Promise(() => {}), 2, "Your script still ran", "a.png", undefined, 5), /still ran after 2 minutes, so this look ended\.\nThe page shows now: Main menu New game\nPicture: .*a\.png/);
  await assert.rejects(within(page, new Promise(() => {}), 2, "x", "a.png", Promise.resolve("Something stopped this look.")), /stopped this look\.\nThe page shows now/);
});
test("a script that failed still leaves a picture, and none needs to wait for it", async () => {
  let taken = 0;
  const page = { evaluate: async () => "Menu", screenshot: async () => { taken++; } };
  assert.equal(await scripted(page, Promise.resolve(7), 1, "a.png"), 7);
  assert.equal(taken, 0, "the look takes it then, after it printed the value");
  await assert.rejects(scripted(page, Promise.reject(new Error("no car")), 1, "a.png"), /^Error: no car\nPicture: .*a\.png$/);
  assert.equal(taken, 1);
  await assert.rejects(scripted(page, new Promise(() => {}), 2, "a.png", 5), /still ran after 2 minutes[^]*Picture: .*a\.png\nThe picture is taken as soon as a script ends/);
  assert.equal(taken, 2);
});
test("a script that sleeps past its end is refused before it takes a place", () => {
  for (const js of ["await sleep(400000);", "await wait(240_000)", "await new Promise(r => setTimeout(r, 300000));"]) assert.throws(() => tooLong(js, 4), /^Error: Your script sleeps \d+ seconds .*Take that out/);
  for (const js of ["await sleep(400000);"]) assert.doesNotThrow(() => tooLong(js, 9));
  for (const js of ["await sleep(8000);", "setTimeout(() => done(null), 300000)", "const seed = 400000;"]) assert.doesNotThrow(() => tooLong(js, 4));
});
test("a look waits until what it wants can be used", async () => {
  const answers: unknown[] = [false, new Error("Execution context was destroyed"), false, true];
  let asked = 0;
  await shows({ evaluate: async () => { const next = answers[asked++]; if (next instanceof Error) throw next; return next; } }, "#start", 1);
  assert.equal(asked, 4);
  await assert.rejects(shows({ evaluate: async () => { throw new Error("'##x' is not a valid selector."); } }, "##x", 1), /valid selector/);
});

test("a slow page says whether it is the machine or the page, and what takes the time", () => {
  const call = (functionName: string, lineNumber = 0) => ({ functionName, url: functionName.startsWith("(") ? "" : "http://x/js/game.js?v=1", lineNumber });
  const nodes = [
    { id: 1, callFrame: call("(root)"), children: [2, 7] }, { id: 2, callFrame: call("frame", 9), children: [3] },
    { id: 3, callFrame: call("update", 19), children: [4, 5] }, { id: 4, callFrame: call("cars", 29), children: [6] },
    { id: 5, callFrame: call("people", 39) }, { id: 6, callFrame: call("cars", 29) }, { id: 7, callFrame: call("(idle)") },
  ];
  assert.deepEqual(busiest({ nodes, samples: [4, 6, 5, 7, 3], timeDeltas: [30, 20, 25, 24, 1] }), ["76% update game.js:20", "50% cars game.js:30", "25% people game.js:40"]);
  assert.deepEqual(busiest({ nodes: [], samples: [], timeDeltas: [] }), []);

  const file = join(mkdtempSync(join(tmpdir(), "speed-")), "speed.json");
  assert.deepEqual([10, 12, 10, 11].map((took) => slower(took, file)), [null, null, null, null]);
  assert.equal(slower(10, file), 1);
  assert.equal(slower(25, file), 2.5);
  assert.match(cause(2.5, []), /^That machine is now 2\.5 times slower.*main branch right after this, not with an older number\.$/);
  assert.match(cause(1, ["76% update game.js:20"]), /it is the page that is slow\. The time goes to, .*: 76% update game\.js:20\.$/);
  assert.match(cause(null, ["76% update"]), /^The time goes to/);
});

test("a look that fails again sends the agent to the place where all write it", () => {
  const file = join(mkdtempSync(join(tmpdir(), "failed-")), "failed.json");
  const hour = 3_600_000;
  assert.equal(failedAgain("--do: no such step", 0, file), "");
  assert.equal(failedAgain("#start did not show after 4 minutes, so this look ended.", 0, file), "");
  assert.match(failedAgain("page.goto: net::ERR_INSUFFICIENT_RESOURCES", hour, file), /failed look 2 of yours.*trouble "/s);
  assert.equal(failedAgain("Your script still ran after 4 minutes", 5 * hour, file), "", "the earlier ones are long ago");
});
