import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** Runs inside a VM as `look`: opens a page as a person would, uses it, and says what went wrong. */
const HELP = `look PAGE [picture.png] [--do "..."] [--js "..."] [--size 1280x720]
  PAGE is a link or a file. It prints the errors of the page and its text, and saves a picture.
  --do  what a person does, in order: "click #start; hold ArrowUp 3000; press Space; type #name Ann; wait 500; shot turn.png"
        hold keeps several keys down together: hold ArrowUp+ArrowLeft 800
  --js  prints the value of this expression at the end, such as "game.speed"`;

type Page = {
  goto(url: string, options: object): Promise<unknown>; on(event: string, listener: (it: never) => void): void;
  click(where: string, options: object): Promise<void>; fill(where: string, words: string, options: object): Promise<void>;
  keyboard: { down(key: string): Promise<void>; up(key: string): Promise<void>; press(key: string): Promise<void> };
  waitForTimeout(ms: number): Promise<void>; screenshot(options: object): Promise<unknown>; evaluate(code: string): Promise<unknown>;
};
type Chromium = { launch(options: object): Promise<{ newPage(options: object): Promise<Page>; close(): Promise<void> }> };

export type Step = { act: string; what: string; more: string };
/** Reads "click #start; hold ArrowUp 3000". */
export function steps(script: string): Step[] {
  return script.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [, act = "", what = "", more = ""] = /^(\S+)\s*(\S*)\s*([\s\S]*)$/.exec(part) ?? [];
    if (!["click", "hold", "press", "type", "wait", "shot"].includes(act) || !what) throw new Error(`"${part}" is not something to do.\n${HELP}`);
    return { act, what, more };
  });
}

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

async function look(): Promise<void> {
  const { values: wanted, positionals: [place, picture = "look.png"] } = parseArgs({ allowPositionals: true, options: { do: { type: "string", default: "" }, js: { type: "string" }, size: { type: "string", default: "1280x720" }, help: { type: "boolean" } } });
  if (!place || wanted.help) return console.log(HELP);
  const todo = steps(wanted.do);
  const [width, height] = wanted.size.split("x").map(Number);
  const browser = await chromium().launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    const wrong: string[] = [];
    page.on("console", (message: { type(): string; text(): string }) => { if (message.type() === "error") wrong.push(message.text()); });
    page.on("pageerror", (error: Error) => wrong.push(String(error.stack ?? error)));
    page.on("response", (answer: { status(): number; url(): string }) => { if (answer.status() >= 400) wrong.push(`${answer.status()} ${answer.url()}`); });
    await page.goto(existsSync(place) ? pathToFileURL(resolve(place)).href : place, { waitUntil: "load", timeout: 20_000 });
    await page.waitForTimeout(700);
    for (const { act, what, more } of todo) {
      if (act === "click") await page.click(what, { timeout: 5000 });
      else if (act === "type") await page.fill(what, more, { timeout: 5000 });
      else if (act === "press") await page.keyboard.press(what);
      else if (act === "wait") await page.waitForTimeout(Number(what));
      else if (act === "shot") await page.screenshot({ path: what });
      else {
        const keys = what.split("+");
        for (const key of keys) await page.keyboard.down(key);
        await page.waitForTimeout(Number(more) || 500);
        for (const key of keys) await page.keyboard.up(key);
      }
    }
    await page.screenshot({ path: picture });
    console.log(wrong.length ? `Errors of the page:\n${[...new Set(wrong)].slice(0, 15).join("\n")}` : "The page has no errors.");
    console.log(`Text: ${String(await page.evaluate("document.body.innerText")).replace(/\s+/g, " ").trim().slice(0, 800) || "none"}`);
    if (wanted.js) console.log(`Value: ${JSON.stringify(await page.evaluate(wanted.js))}`);
    console.log(`Picture: ${resolve(picture)}`);
    if (wrong.length) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

if (import.meta.main) await look().catch((error: Error) => { console.error(`look: ${error.message}`); process.exitCode = 1; });
