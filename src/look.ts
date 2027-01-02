import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir, networkInterfaces } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** Runs inside a VM as `look`: opens a page as a person would, uses it, and says what went wrong. */
const HELP = `look PAGE [picture.png] [--when "#start"] [--do "..."] [--js "..."] [--size 1280x720] [--3d | --here] [--fresh "what it is"]
  PAGE is a link or a file. It prints the errors of the page and its text, and saves a picture.
  --when "#start"  waits until this shows and nothing covers it, up to 4 minutes, and only then takes the picture, reads the text and does the rest. For a page that loads for a while.
  --do  what a person does, in order: "click #start; hold ArrowUp 3000; press Space; type #name Ann; wait 500; shot turn.png"
        hold keeps several keys down together: hold ArrowUp+ArrowLeft 800. A button on the screen: hold #left 800
        run 30 plays 30 seconds of the page's own time as fast as it can, without drawing 3D meanwhile. Use it to test what happens, such as who wins a chase.
        With keys held down: run 5 ArrowUp+ArrowLeft. How smooth it is, only --3d without run can say.
  --js  prints the value of this expression at the end, such as "game.speed". It can also be a file, for a longer test. In it, person() uses the page
        with real keys, and gives back what you watch every 100 ms, so do not write that yourself:
        (async () => { const way = await person("hold ArrowUp 2000; hold ArrowDown 800", () => [car.x, car.y]); return way.at(-1); })()
        It may run 4 minutes, or up to 9 with --minutes 9. Then the look ends and says what the page shows.
        The picture is taken when the script ends. For one in the middle: await person("shot turn.png")
  --3d  opens the page on a machine with a real graphics card, and says how many frames a second it draws. For a page in 3D, or one that must run smoothly.
        A file is opened through a small web server then, so also look once with --here.
  --here  opens a page in 3D in this VM all the same, a few frames a second. Only to test rules or sums in it.
  --fresh "a car race seen from above, built of toy bricks"
        lets somebody read and see the page who knows nothing about your work, and prints what would bother them. Takes half a minute.
        Say in one line what a person should see there. Do not say what you worry about.`;

/** Whoever made a page sees what they meant to make. So this one gets only the picture, in a new conversation. */
export const freshPrompt = (about: string, part: string | null) => `Open the picture ${part ?? "page"}.png with your tool for reading files. That is the only thing to open, once, and there is nothing to run: judge it as you see it.

It is ${part ? `the ${part.replace("-", " ")} quarter, enlarged, of ` : ""}a picture of a page that somebody else made. The page should show: ${about}.${part ? " What the edges of the picture cut off is fine." : ""}

Do not confirm that things are there. For each kind of thing in it, ask: is it drawn the way the real thing is? Does it point the right way? Is it in the right place, and the right size? Do its pieces join up, without gaps or overlaps? Does anything float, get cut off, or cover something else?

Do not name what a picture cannot show, such as how it moves. Answer only with what is wrong, the worst first, at most ${part ? "three" : "five"}, one line each: what, where, and how it should be. No praise. If nothing is wrong, say: nothing.`;

/** What a page says is the same everywhere only shows in all of its text, not in a part of its picture. */
export const readerPrompt = (about: string, words: string) => `Below is the text of a page that somebody else made. The page should show: ${about}. You are the person it was made for, and you see it for the first time. There is nothing to open or to run. Only what is open now is in the text: do not name what may come after a click, or on another tab.

Do not confirm that things are there. What would bother you, look wrong, or make you ask for something else? Think of what you would really do with it. Answer only with that, the worst first, at most five, one line each. No praise. If nothing is wrong, say: nothing.

---
${words}`;

type Page = {
  goto(url: string, options: object): Promise<unknown>; on(event: string, listener: (it: never) => void): void;
  click(where: string, options: object): Promise<void>; fill(where: string, words: string, options: object): Promise<void>;
  mouse: { down(): Promise<void>; up(): Promise<void> }; hover(where: string, options: object): Promise<void>;
  exposeFunction(name: string, work: (it: string) => Promise<void>): Promise<void>;
  keyboard: { down(key: string): Promise<void>; up(key: string): Promise<void>; press(key: string): Promise<void> };
  waitForTimeout(ms: number): Promise<void>; screenshot(options: object): Promise<unknown>; evaluate(code: string): Promise<unknown>;
  clock: { install(): Promise<void>; runFor(ms: number): Promise<void> }; addInitScript(code: string): Promise<void>;
};
type Browser = { newPage(options: object): Promise<Page>; close(): Promise<void> };
type Chromium = { launch(options: object): Promise<Browser>; connect(where: string, options: object): Promise<Browser> };

export type Step = { act: string; what: string; more: string };
/** Reads "click #start; hold ArrowUp 3000". */
export function steps(script: string): Step[] {
  return script.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [, act = "", what = "", more = ""] = /^(\S+)\s*(\S*)\s*([\s\S]*)$/.exec(part) ?? [];
    if (!["click", "hold", "press", "type", "wait", "shot", "run"].includes(act) || !what || (act === "run" && !(Number(what) > 0 && Number(what) <= 600))) throw new Error(`"${part}" is not something to do.\n${HELP}`);
    return { act, what, more };
  });
}

/** Whether a test steps the clock of the page. That has to be set up before the page opens. */
export const stepped = (...scripts: string[]): boolean => scripts.some((script) => /\brun\s+\d/.test(script));
/** Runs in the page before its own code. While the clock is stepped nobody sees the picture, and drawing it is nearly all of the work. */
const DRAWS_LESS = `for (const kind of [self.WebGLRenderingContext, self.WebGL2RenderingContext]) for (const name of ["drawArrays", "drawElements", "drawRangeElements", "drawArraysInstanced", "drawElementsInstanced"]) {
  const draw = kind?.prototype[name];
  if (draw) kind.prototype[name] = function (...all) { if (!self.boardRuns) return draw.apply(this, all); };
}`;
/** Steps the clock of the page. A page that computes a lot gets no further than it can in the time there is, and the developer hears how far. */
async function run(page: Page, seconds: number, now = Date.now, most = 150_000): Promise<void> {
  const from = now();
  await page.evaluate("void (self.boardRuns = true)");
  try {
    for (let done = 0; done < seconds; done = Math.min(seconds, done + 1)) {
      if (now() - from > most) throw new Error(`run ${seconds} got ${done} seconds far in ${Math.round(most / 1000)} seconds. The page computes too much for more: run less.`);
      await page.clock.runFor(Math.round(Math.min(1, seconds - done) * 1000));
    }
  } finally {
    await page.evaluate("void (self.boardRuns = false)");
  }
  // One picture of how it stands now.
  await page.waitForTimeout(300);
}

export async function use(page: Page, script: string, now = Date.now): Promise<void> {
  for (const { act, what, more } of steps(script)) {
    if (act === "click") await page.click(what, { timeout: 5000 });
    else if (act === "type") await page.fill(what, more, { timeout: 5000 });
    else if (act === "press") await page.keyboard.press(what);
    else if (act === "wait") await page.waitForTimeout(Number(what));
    else if (act === "shot") await page.screenshot({ path: what });
    else if (act === "run") {
      const keys = more.split("+").filter(Boolean);
      for (const key of keys) await page.keyboard.down(key);
      try { await run(page, Number(what), now); } finally { for (const key of keys) await page.keyboard.up(key); }
    }
    else if (/^[#.[]/.test(what)) {
      await page.hover(what, { timeout: 5000 });
      await page.mouse.down();
      await page.waitForTimeout(Number(more) || 500);
      await page.mouse.up();
    } else {
      const keys = what.split("+");
      for (const key of keys) await page.keyboard.down(key);
      await page.waitForTimeout(Number(more) || 500);
      for (const key of keys) await page.keyboard.up(key);
    }
  }
}
/** What --js can call: does the steps with real keys, and collects what the test wants to watch meanwhile. */
const PERSON = `void (window.person = async (steps, watch) => {
  const seen = [];
  const note = () => { if (watch) seen.push(JSON.parse(JSON.stringify(watch() ?? null))); };
  note();
  const timer = setInterval(note, 100);
  try { await window.personUses(steps); } finally { clearInterval(timer); }
  note();
  return seen;
})`;

function chromium(): Chromium {
  const find = () => (createRequire(`${execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim()}/`)("playwright") as { chromium: Chromium }).chromium;
  try {
    return find();
  } catch {
    console.log("The browser is being installed. That happens once, and takes a minute.");
    execFileSync("sh", ["-c", "sudo npm install -g playwright >/dev/null 2>&1 && playwright install --with-deps chromium >/dev/null 2>&1"], { stdio: "inherit" });
    return find();
  }
}

/** The version on the 3D machine. Its browser server refuses every other one. */
export const PLAYWRIGHT = "1.66.1";
/** Playwright of exactly that version, without a browser: the one of this VM, or else one that is put next to the login of the board, once. */
export function sameAsThere(root = join(homedir(), ".agent-comms"), usual = () => execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim()): Chromium {
  const from = (folder: string): Chromium | null => {
    try {
      const load = createRequire(join(folder, "x"));
      return (load("playwright-core/package.json") as { version: string }).version === PLAYWRIGHT ? (load("playwright-core") as { chromium: Chromium }).chromium : null;
    } catch {
      return null;
    }
  };
  const own = join(root, `pw-${PLAYWRIGHT}`);
  const found = from(own) ?? from(join(usual(), "playwright"));
  if (found) return found;
  // Under another name first, so one that is only half there is never used.
  mkdirSync(root, { recursive: true });
  const fresh = mkdtempSync(join(root, "pw-new-"));
  try {
    execFileSync("npm", ["install", "--silent", "--no-audit", "--no-fund", "--prefix", fresh, `playwright-core@${PLAYWRIGHT}`], { stdio: "pipe" });
    // Another look may have been faster.
    try { renameSync(fresh, own); } catch (error) { if (!from(own)) throw error; }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
  return from(own)!;
}

/** The browser of the 3D machine, through the board. src/viewer.ts knows the same number. */
const VIEWER = "127.0.0.1:47601";
/** What the board says of it. Nothing at all while the board restarts. */
type Turn = { machine: boolean; ready: boolean; ahead: number; waiting?: number };
const turn = (): Promise<Turn | null> => fetch(`http://${VIEWER}/turn`, { signal: AbortSignal.timeout(5000) }).then((answer) => answer.json() as Promise<Turn>).catch(() => null);
/** Waits until the 3D machine is ready. Without it a page is drawn so slowly that nobody should go there for a short break. */
export async function forTurn(ask = turn, pause = 2000, most = [45_000, 100_000]): Promise<void> {
  for (let waited = 0, said = false; ; waited += pause) {
    const now = await ask();
    if (now && !now.machine) throw new Error("There is no machine with a graphics card now. Look without --3d.");
    if (now?.ready) return void (now.ahead && console.log(`The 3D machine is full, and ${now.waiting ? `${now.waiting} wait before you` : "you are next"}. This look waits for its turn.`));
    if (waited >= most[now ? 1 : 0]!) throw new Error("The 3D machine does not answer. Try again in a few minutes, or look without --3d.");
    if (!said) console.log("The 3D machine is starting, or the board is. This look waits for it.");
    said = true;
    await new Promise((done) => setTimeout(done, pause));
  }
}
/** What the browser of the 3D machine opens through this VM: localhost, and the addresses of this VM itself. A game for several players gives out such an address. */
export const reachable = (cards = networkInterfaces()): string => ["<loopback>", ...Object.values(cards).flatMap((all) => all ?? []).filter((one) => one.family === "IPv4" && !one.internal).map((one) => one.address)].join(",");
/** Edge on a Windows machine, Chromium on a Linux one. The server takes no arguments for them from here: any agent could run anything there then. vm/viewer.sh sets those that Chromium needs. */
const FAR = ["msedge", "chromium"];
export async function openFar(chromium: Chromium): Promise<Browser> {
  for (const [i, channel] of FAR.entries()) {
    try {
      // The board lets in only a few at a time, so this can take a while.
      return await chromium.connect(`ws://${VIEWER}/`, { exposeNetwork: reachable(), timeout: 300_000, headers: { "x-playwright-launch-options": JSON.stringify({ channel, headless: true }) } });
    } catch (error) {
      if (i === FAR.length - 1 || !/msedge.* is not found/.test((error as Error).message)) throw error;
    }
  }
  throw new Error("There is no browser on the 3D machine.");
}
/** Right after a restart of the board the line to the 3D machine can break once more, so it tries again. */
export async function farBrowser(open = () => openFar(sameAsThere()), ready = forTurn, pause = 3000): Promise<Browser> {
  for (let left = 5; ; left--) {
    await ready();
    try {
      return await open();
    } catch (error) {
      if (!left || !/socket hang up|ECONNREFUSED|ECONNRESET|code=1006/.test((error as Error).message)) throw error;
    }
    await new Promise((done) => setTimeout(done, pause));
  }
}
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".wasm": "application/wasm" };
/** The other machine cannot open a file from here, so it gets the folder of the page, or the whole repository, as a site. */
export async function serve(file: string): Promise<{ url: string; close(): void }> {
  let root = dirname(resolve(file));
  for (let up = root; ; up = dirname(up)) {
    if (existsSync(join(up, ".git"))) root = up;
    if (existsSync(join(up, ".git")) || up === dirname(up)) break;
  }
  const server = createServer((request, response) => {
    try {
      const path = resolve(root, `.${decodeURIComponent(new URL(request.url!, "http://x").pathname)}`);
      if (path !== root && !path.startsWith(root + sep)) throw new Error("outside");
      const data = readFileSync(path);
      response.setHeader("content-type", TYPES[extname(path).toLowerCase()] ?? "application/octet-stream");
      response.end(data);
    } catch {
      // Every browser asks for this one, also when the page has none.
      response.statusCode = request.url === "/favicon.ico" ? 204 : 404;
      response.end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const path = relative(root, resolve(file)).split(sep).map(encodeURIComponent).join("/");
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${path}`, close: () => (server.closeAllConnections(), server.close()) };
}
const FRAMES = "new Promise((done) => { let n = 0; const start = performance.now(); (function next() { const t = performance.now() - start; if (t > 3000) return done(Math.round(n / t * 1000)); n++; requestAnimationFrame(next); })(); })";
const SMOOTH = 50;
/** That machine has a strong card, so what is only a little slow there is far too slow for others. */
export const smoothness = (frames: number) => `Frames a second: ${frames}. That machine draws at most 60.${frames >= SMOOTH ? ""
  : " Too slow: its graphics card is strong, and on a laptop this stutters. Look at the main branch in the same place. If this change makes it slow, repair it, or send it back when you review it. If it was slow before, and there is no task for it: trouble \"the place, both numbers, and what the time goes to\"."}`;
type Call = { functionName: string; url: string; lineNumber: number };
export type Profile = { nodes: { id: number; callFrame: Call; children?: number[] }[]; samples: number[]; timeDeltas: number[] };
const OWN = /^\((root|program|idle)\)$/;
/** What the page spends its time on, in parts of 100: each function with all that it calls. One that only calls the next is left out. */
export function busiest({ nodes, samples, timeDeltas }: Profile, most = 8): string[] {
  const all = new Map(nodes.map((node) => [node.id, node]));
  const own = new Map<number, number>();
  samples.forEach((id, i) => own.set(id, (own.get(id) ?? 0) + Math.max(0, timeDeltas[i] ?? 0)));
  const whole = [...own.values()].reduce((a, b) => a + b, 0) || 1;
  const named = ({ functionName, url, lineNumber }: Call) => `${functionName || "(no name)"}${url ? ` ${url.split(/[?#]/)[0]!.split("/").pop()}:${lineNumber + 1}` : ""}`;
  const spent = new Map<string, number>();
  const passes = new Set<string>();
  const add = (id: number, above: string[]): number => {
    const node = all.get(id)!;
    const name = named(node.callFrame);
    const parts = (node.children ?? []).map((child) => [child, add(child, [...above, name])] as const);
    const time = (own.get(id) ?? 0) + parts.reduce((sum, [, part]) => sum + part, 0);
    // One that calls itself counts once.
    if (!above.includes(name) && !OWN.test(name)) spent.set(name, (spent.get(name) ?? 0) + time);
    if (parts.some(([, part]) => part > time * 0.9)) passes.add(name);
    return time;
  };
  if (nodes[0]) add(nodes[0].id, []);
  return [...spent].filter(([name, time]) => !passes.has(name) && time >= whole * 0.03).sort((a, b) => b[1] - a[1]).slice(0, most).map(([name, time]) => `${Math.round(time / whole * 100)}% ${name}`);
}
/** How long the same small sum takes there now, in milliseconds. */
const SUM = "(() => { const all = []; for (let n = 0; n < 7; n++) { const start = performance.now(); let x = 0; for (let i = 0; i < 1e7; i++) x = (x * 31 + i) | 0; all.push(performance.now() - start + (x === 0.5 ? 1 : 0)); } return all.sort((a, b) => a - b)[3]; })()";
const SPEED = join(homedir(), ".cache", "board-speed.json");
/** How many times slower that machine is now than at its best. The first looks from here cannot know. */
export function slower(took: number, file = SPEED): number | null {
  let seen: number[] = [];
  try { seen = JSON.parse(readFileSync(file, "utf8")); } catch { /* The first look. */ }
  seen = [...seen, took].slice(-40);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(seen));
  return seen.length < 5 ? null : took / Math.min(...seen);
}
/** Whether it is the machine or the page that is slow. Without this nobody can tell. */
export const cause = (times: number | null, busy: string[]) => `${times === null ? "" : times >= 1.5
  ? `That machine is now ${times.toFixed(1)} times slower than at its best, because others use it too. So part of this is the machine: compare with the main branch right after this, not with an older number. `
  : "That machine is about as fast as ever now, so it is the page that is slow. "}${busy.length ? `The time goes to, each with all that it calls: ${busy.join(", ")}.` : ""}`.trim();
/** Notes when the page draws in 3D. To ask a canvas for it would take the canvas away from a page that wants to draw flat on it. */
export const NOTES_3D = `{ const get = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (kind, ...more) { const made = get.call(this, kind, ...more); if (made && /^(experimental-)?webgl|^webgpu/.test(kind)) window.__drawsIn3D = true; return made; }; }`;
const IN_3D = "window.__drawsIn3D === true";
/** A page in 3D that is opened in a VM without a graphics card. Old notes keep agents from the machine that has one, so this also says that they are over. */
export const ELSEWHERE = `This page draws in 3D, and this VM has no graphics card: it would run with a few frames a second and slow down everybody in this VM. So this look stopped, and it does not count. Run the same with --3d. That machine is there now, and it opens files, localhost and the address of this VM. If your memory says that --3d is refused, missing or cannot reach you, that is over: take it out.
Only to test rules or sums in the page, not how it looks or plays: --do "run 30", or --here.`;

/** Somebody new who may only look at files: the same program as the agent, because that is the one with a key or a sign-in here. */
export const freshEyes = (program: string | undefined, folder: string, prompt: string): [name: string, args: string[]] => (program === "claude"
  ? ["claude", ["-p", "--model", "sonnet", "--effort", "low", "--tools", "Read", "--dangerously-skip-permissions", "--strict-mcp-config", "--no-session-persistence", "--", prompt]]
  : program === "codex" ? ["codex", ["exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "--effort", "low", "--color", "never", "--", prompt]]
  : ["vibe", ["--workdir", folder, "--trust", "--auto-approve", "--enabled-tools", "read_file", "--thinking", "low", "--time-limit", "80", "-p", prompt]]);
const PARTS = ["top-left", "top-right", "bottom-left", "bottom-right"];
/** Asks about the text, the whole picture, and each quarter of a drawn one, all at the same time. */
async function fresh(folder: string, about: string, words: string, parts: string[]): Promise<string> {
  const ask = (title: string, prompt: string) => new Promise<string>((done) => {
    const [name, args] = freshEyes(process.env.AGENT_COMMS_PROGRAM, folder, prompt);
    execFile(join(homedir(), ".local", "bin", name), args, { encoding: "utf8", timeout: 90_000, cwd: folder }, (error, out) =>
      done(error ? "" : `${title}:\n${out.trim()}`)).stdin?.end();
  });
  try {
    const answers = (await Promise.all([
      ...(words.length > 80 ? [ask("Somebody who reads it", readerPrompt(about, words))] : []),
      ask("Somebody who sees it", freshPrompt(about, null)),
      ...parts.map((part) => ask(`The ${part.replace("-", " ")}, enlarged`, freshPrompt(about, part))),
    ])).filter(Boolean);
    return answers.join("\n") || "(Nobody answered. Do it yourself, as if you had never seen it.)";
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The path in a file:// address. Anything else stays as it is. */
export const localFile = (place: string): string => (place.startsWith("file://") ? fileURLToPath(place.replace(/[?#].*$/, "")) : place);

/** How often a developer looked at pages for the task at hand. Checking the same thing again and again is what takes most of a team's time. */
const LOOKS = join(homedir(), ".cache", "board-looks.json");
const ENOUGH = 15;
const ENOUGH_FOR_A_REVIEW = 2;
type Count = { task: string; looks: number; review?: boolean; since?: number; last?: number; told?: number; scripts?: string[]; limits?: Record<string, string> | null };
/** What the leader chose for this task goes before the usual number. Without a number there is no limit. */
const limit = (count: Count, key: string, usual: number): number => Number(count.limits?.[key] ?? usual) || Infinity;
/** Counting starts with a task. `first` begins again, and otherwise a count that runs goes on. */
export function countLooks(task: string, first = false, file = LOOKS): void {
  try {
    if (!first && JSON.parse(readFileSync(file, "utf8")).task === task) return;
  } catch { /* There is no count yet. */ }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ task, looks: 0, since: Date.now(), last: Date.now() }));
}
export const endLooks = (file = LOOKS): void => rmSync(file, { force: true });
/** What to tell somebody who works on one task or review for long, now and then. A time without any sign of work was a break. */
export function overtime(now = Date.now(), file = LOOKS): string | null {
  let count: Count;
  try { count = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  if (!count.since || !count.last) return null;
  const since = now - count.last > 15 * 60_000 ? count.since + (now - count.last) : count.since;
  const long = limit(count, "long_work", 20) * 60_000;
  const late = now - since >= long && now - (count.told ?? 0) >= long / 2;
  writeFileSync(file, JSON.stringify({ ...count, since, last: now, ...(late ? { told: now } : {}) }));
  const { task } = count, minutes = Math.floor((now - since) / 60_000);
  return !late ? null : count.review
    ? `You review ${task} for ${minutes} minutes now. Decide: approve it with what you repaired, or if it still needs more than you may repair, reject ${task} with everything that is wrong. Write in the note what you did not try.`
    : `You work on ${task} for ${minutes} minutes now. If what ${task} asks for works, hand it in: what you did not try goes in --odd, and the rest becomes a task of its own: tell the coordinator. If it does not work yet, do only what it asks for.`;
}
const SCRIPTS = 4;
/** What only asks for a value is no script. */
const SHORT = 300;
/** Counts the scripts that were written for this task: each change makes a new one, and to run one again does not. It gives what to say, and throws when there are twice as many as is usual. */
export function oneScript(js: string, file = LOOKS): string | null {
  let count: Count;
  try { count = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  if (js.length < SHORT) return null;
  const mine = createHash("sha1").update(js).digest("hex").slice(0, 12), { task } = count, known = count.scripts ?? [];
  if (known.includes(mine)) return null;
  const most = limit(count, "test_scripts", SCRIPTS), instead = `Use the tests of the project for rules and sums, and --do for what a person does. Then ${count.review ? `decide about ${task}, and write in the note what you did not try` : `hand in ${task}, with what you did not try in --odd`}.`;
  if (known.length >= 2 * most) throw new Error(`You wrote or changed ${known.length} test scripts for ${task}, so no new ones. ${instead} One that you ran before can still run.`);
  writeFileSync(file, JSON.stringify({ ...count, scripts: [...known, mine] }));
  return known.length + 1 >= most ? `This is test script ${known.length + 1} for ${task}. Write no more, also when this one does not work: to repair a script takes longer than what it finds. ${instead}` : null;
}
/** A look that was stopped does not count. */
export function notThisOne(file = LOOKS): void {
  try {
    const count: Count = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...count, looks: Math.max(0, count.looks - 1) }));
  } catch { /* Nobody counts. */ }
}
/** Counts this look. It gives what to tell the developer, and throws when a script plays the page once too often. */
export function oneMore(script: boolean, file = LOOKS): string | null {
  let count: Count;
  try {
    count = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null; // Somebody without a task.
  }
  const { task } = count;
  // The command counts for a review too, unless it is of the whole. It needs fewer looks.
  if (count.review) {
    writeFileSync(file, JSON.stringify({ ...count, looks: ++count.looks }));
    return count.looks >= limit(count, "review_looks", ENOUGH_FOR_A_REVIEW) ? `You looked ${count.looks} times for the review of ${task}. Decide now with what you know: approve ${task}, and write in the note what you did not try, or say what is wrong. Look again only to see something that you repaired.` : null;
  }
  const handIn = `Hand in what works: submit ${task}. What you did not try goes in --odd, and the reviewer decides about it. What does not work and is not the point of ${task} becomes a task of its own: tell the coordinator.`;
  const enough = limit(count, "dev_looks", ENOUGH);
  if (script && count.looks >= 2 * enough) throw new Error(`You looked ${count.looks} times for ${task}, so no more scripts that play it. ${handIn} You can still look without --js, to see what you repair.`);
  writeFileSync(file, JSON.stringify({ ...count, looks: ++count.looks }));
  return count.looks >= enough ? `You looked ${count.looks} times for ${task}. Do not check again what worked before, also not after a merge, in another size or from another address. ${handIn}` : null;
}

/** Waits until a person could use it. Under a loading screen a button is there already, and a click on it does nothing. */
export async function shows(page: Pick<Page, "evaluate">, where: string, pause = 300): Promise<void> {
  const there = `((where) => { const n = document.querySelector(where); if (!n) return false; const r = n.getBoundingClientRect(), style = getComputedStyle(n);
    if (!r.width || !r.height || style.visibility === "hidden") return false;
    const x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y);
    return !top || style.pointerEvents === "none" || top.contains(n) || n.contains(top); })(${JSON.stringify(where)})`;
  // A page that goes to another one meanwhile cannot be asked for a moment.
  while (await page.evaluate(there).catch((error: Error) => { if (/has been closed|not a valid selector/.test(error.message)) throw error; return false; }) !== true) await new Promise((done) => setTimeout(done, pause));
}
/** Ends it in the middle, such as with timeout, which must say something too. */
let onStop: ((why: string) => void) | null = null;
/** What takes too long ends with what the page shows then, because the agent sees nothing of it otherwise. */
export async function within<T>(page: Pick<Page, "evaluate" | "screenshot">, work: Promise<T>, minutes: number, late: string, picture: string, stop = new Promise<string>((done) => { onStop = done; }), minute = 60_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const why = await Promise.race([work.then(() => null), stop, new Promise<string>((done) => { timer = setTimeout(done, minutes * minute, `${late} after ${minutes} minutes, so this look ended.`); })]).finally(() => { clearTimeout(timer); onStop = null; });
  if (why === null) return work;
  work.catch(() => {});
  const soon = <R>(asked: Promise<R>) => Promise.race([asked.catch(() => null), new Promise<null>((done) => setTimeout(done, 4000, null).unref())]);
  const [words, taken] = await Promise.all([soon(page.evaluate("document.body.innerText")), soon(page.screenshot({ path: picture }).then(() => true))]);
  throw new Error(`${why}\n${words === null ? "The page does not answer: its code runs without a break, such as in a loop that waits for nothing." : `The page shows now: ${String(words).replace(/\s+/g, " ").trim().slice(0, 500) || "no text"}`}${taken ? `\nPicture: ${resolve(picture)}` : ""}`);
}
/** What a script did is what its picture should show, also when it failed. Out of time there is one already. */
export async function scripted<T>(page: Pick<Page, "evaluate" | "screenshot">, work: Promise<T>, minutes: number, picture: string, minute = 60_000): Promise<T> {
  try {
    return await within(page, work, minutes, LATE, picture, undefined, minute);
  } catch (error) {
    const out = error as Error;
    if (/still ran|stopped this look/.test(out.message)) out.message += "\nThe picture is taken as soon as a script ends, so a script need not wait for it.";
    else if (await page.screenshot({ path: picture }).then(() => true, () => false)) out.message += `\nPicture: ${resolve(picture)}`;
    throw out;
  }
}
const LATE = "Your script still ran";
/** A script that waits for the page itself often waits for something that it looked up too early. */
export const WAITS = /\bwhile\s*\(/;
const ENDLESS = `What a script looked up before the page made it stays null for ever, so look it up again inside the loop. Or begin with --when "#its-id", and leave the waiting out.`;
/** Who sleeps past the end wants the picture of the end, and holds a place on the 3D machine meanwhile. */
export function tooLong(js: string, minutes: number): void {
  const sleeps = js.matchAll(/\b(?:sleep|wait|delay|pause)\w*\(\s*(\d[\d_]*)\s*\)|=>\s*setTimeout\(\s*\w+\s*,\s*(\d[\d_]*)\s*\)/gi);
  for (const [whole, one, other] of sleeps) {
    const ms = Number((one ?? other)!.replaceAll("_", ""));
    if (ms >= minutes * 60_000) throw new Error(`Your script sleeps ${Math.round(ms / 1000)} seconds (${whole}), and it may run ${minutes} minutes. Take that out: the picture is taken when the script ends, so end it when the page shows what you want. Return what you measured, and it is printed in full. If your notes say that only a look out of time leaves a picture, that is over: take it out.`);
  }
}
const begin = Date.now();

const FAILED = join(homedir(), ".cache", "board-failed-looks.json");
/** When a look fails again within three hours, and not because of what was asked, the others have to hear of it. Agents note that for themselves and work around it. */
export function failedAgain(message: string, now = Date.now(), file = FAILED): string {
  if (!/did not show after|still ran after|stopped this look|does not answer|has been closed|ERR_(INSUFFICIENT|SOCKS|CONNECTION)|graphics stopped/.test(message)) return "";
  let seen: number[] = [];
  try { seen = JSON.parse(readFileSync(file, "utf8")); } catch { /* The first one. */ }
  seen = [...seen.filter((at) => now - at < 3 * 3_600_000), now];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(seen));
  return seen.length < 2 ? "" : `\nThat is failed look ${seen.length} of yours in three hours. Others may meet the same, and only together it shows why. Say it once: trouble "what you looked at, how the looks failed, since when". Then go on.`;
}
/** What the page does for two seconds. A browser that cannot say it is no reason to lose the look. */
async function spends(page: any): Promise<string[]> {
  try {
    const tools = await page.context().newCDPSession(page);
    await tools.send("Profiler.enable");
    await tools.send("Profiler.start");
    await page.waitForTimeout(2000);
    return busiest((await tools.send("Profiler.stop")).profile);
  } catch {
    return [];
  }
}
async function look(again = false): Promise<void> {
  const { values: wanted, positionals: [given, picture = "look.png"] } = parseArgs({ allowPositionals: true, options: { do: { type: "string", default: "" }, js: { type: "string" }, when: { type: "string" }, minutes: { type: "string", default: "4" }, size: { type: "string", default: "1280x720" }, "3d": { type: "boolean" }, here: { type: "boolean" }, fresh: { type: "string" }, help: { type: "boolean" } } });
  if (!given || wanted.help) return console.log(HELP);
  // The 3D machine would look for a file:// address on its own disk.
  const place = localFile(given);
  steps(wanted.do);
  const minutes = Number(wanted.minutes);
  if (!(minutes > 0 && minutes <= 9)) throw new Error("--minutes is 1 to 9.");
  const js = wanted.js && existsSync(wanted.js) ? readFileSync(wanted.js, "utf8") : wanted.js;
  const runs = stepped(wanted.do, js ?? "");
  if (js) tooLong(js, minutes);
  const script = js ? oneScript(js) : null;
  const enough = again ? "" : [script, oneMore(wanted.js !== undefined), overtime()].filter(Boolean).join("\n");
  const [width, height] = wanted.size.split("x").map(Number);
  const far = wanted["3d"] === true;
  const site = far && existsSync(place) ? await serve(place) : null;
  const browser = far
    ? await farBrowser()
    : await chromium().launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.addInitScript(NOTES_3D);
    // It is known when the page is there, or when somebody began to use it. What takes long comes after that.
    const fits = async () => {
      if (far || runs || wanted.here || await page.evaluate(IN_3D) !== true || !(await turn())?.machine) return;
      notThisOne();
      throw new Error(ELSEWHERE);
    };
    if (runs) {
      await page.clock.install();
      await page.addInitScript(DRAWS_LESS);
    }
    const wrong: string[] = [];
    page.on("console", (message: { type(): string; text(): string }) => { if (message.type() === "error") wrong.push(message.text()); });
    page.on("pageerror", (error: Error) => wrong.push(String(error.stack ?? error)));
    page.on("response", (answer: { status(): number; url(): string }) => { if (answer.status() >= 400) wrong.push(`${answer.status()} ${answer.url()}`); });
    await page.goto(site ? site.url : existsSync(place) ? pathToFileURL(resolve(place)).href : place, { waitUntil: "load", timeout: 20_000 });
    if (wanted.when) await within(page, shows(page, wanted.when), 4, `${wanted.when} did not show`, picture);
    await page.waitForTimeout(700);
    await fits();
    await use(page, wanted.do);
    await fits();
    if (!js) await page.screenshot({ path: picture });
    const words = String(await page.evaluate("document.body.innerText")).trim();
    // In a drawn picture, such as a game, small faults need enlarging. A page of text only gets misread that way.
    const drawn = await page.evaluate("[...document.querySelectorAll('canvas, svg')].some((n) => { const r = n.getBoundingClientRect(); return r.width * r.height > innerWidth * innerHeight / 4; })") === true;
    const parts = wanted.fresh ? mkdtempSync(join(tmpdir(), "look-")) : null;
    if (parts) {
      await page.screenshot({ path: join(parts, "page.png"), fullPage: !drawn });
      const [w, h] = [Math.floor(width! / 2), Math.floor(height! / 2)];
      if (drawn) for (const [i, name] of PARTS.entries()) await page.screenshot({ path: join(parts, `${name}.png`), clip: { x: (i % 2) * w, y: i > 1 ? h : 0, width: w, height: h } });
    }
    console.log(wrong.length ? `Errors of the page:\n${[...new Set(wrong)].slice(0, 15).join("\n")}` : "The page has no errors.");
    console.log(`Text: ${words.replace(/\s+/g, " ").slice(0, 800) || "none"}`);
    if (js) {
      await page.exposeFunction("personUses", (script) => use(page, script));
      await page.evaluate(PERSON);
      const before = new Set(wrong);
      const late = () => { const more = [...new Set(wrong)].filter((one) => !before.has(one)); if (more.length) console.log(`Errors while the script ran:\n${more.slice(0, 15).join("\n")}`); };
      try {
        console.log(`Value: ${JSON.stringify(await scripted(page, page.evaluate(js), minutes, picture))}`);
      } catch (error) {
        late();
        if (WAITS.test(js) && /still ran|stopped this look/.test((error as Error).message)) (error as Error).message += `\n${ENDLESS}`;
        throw error;
      }
      await page.screenshot({ path: picture });
      late();
    }
    if (far && runs) console.log("The frames a second were not measured, because run steps the clock of the page. Look without run for that.");
    else if (far) {
      const frames = await page.evaluate(FRAMES) as number;
      const times = slower(await page.evaluate(SUM) as number);
      console.log(smoothness(frames));
      if (frames < SMOOTH) console.log(cause(times, await spends(page)));
    }
    else if (await page.evaluate(IN_3D) === true && (await turn())?.machine) console.log("This page draws in 3D, and here that is slow. How it looks and plays, only --3d shows.");
    console.log(`Picture: ${resolve(picture)}`);
    if (!wanted.when && /\b(loading|progress)\b/i.test(words.slice(0, 300))) console.log(`The ${js ? "text seems" : "picture and the text seem"} to be from while the page still loaded. With --when "#what-shows-then" the look waits for that first.`);
    if (enough) console.log(enough);
    if (wrong.length) process.exitCode = 1;
    if (parts) console.log(`What looks wrong to somebody who sees it for the first time:\n${await fresh(parts, wanted.fresh!, words.slice(0, 12_000), drawn ? PARTS : [])}\nThey can be wrong, so check each one in the picture. What a person would notice gets repaired, also when it follows from how the code works or the plan does not name it.`);
  } finally {
    await browser.close();
    site?.close();
  }
}

if (import.meta.main) {
  process.once("SIGTERM", () => (onStop ? onStop(`Something stopped this look after ${Math.round((Date.now() - begin) / 1000)} seconds, such as timeout.`) : process.exit(143)));
  // The browser goes away when the board restarts. Nothing of the look is lost when it begins anew.
  const gone = (error: Error) => process.argv.includes("--3d") && /has been closed|code=1006/.test(error.message) && Date.now() - begin < 6 * 60_000;
  await look().catch((error: Error) => {
    if (!gone(error)) throw error;
    console.log("The browser of the 3D machine went away, perhaps because the board restarted. This look starts again.");
    return look(true);
  }).catch((error: Error) => { console.error(`look: ${error.message}${process.argv.includes("--3d") ? failedAgain(error.message) : ""}`); process.exitCode = 1; });
  // Playwright leaves the connection open on which there was no Edge, and that would keep this running.
  process.exit();
}
