import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { deviceCode, DeviceSignIns } from "../src/device.ts";

/** What Codex 0.180 prints, with its colours. */
const printed = (link: string, code: string) => `\nWelcome to Codex [v\x1b[90m0.180.0\x1b[0m]\r\n\x1b[90mOpenAI's command-line coding agent\x1b[0m\r\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94m${link}\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94m${code}\x1b[0m\n\n\x1b[90mContinue only if you started this login in Codex.\x1b[0m\n`;
const LINK = "https://auth.openai.com/codex/device";
const soon = () => new Promise((done) => setTimeout(done, 5));

function setup(life?: number) {
  let signedIn = false;
  const children: (EventEmitter & { stdout: PassThrough; stderr: PassThrough; killed: boolean })[] = [];
  const signIns = new DeviceSignIns(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill() { child.killed = true; } });
    children.push(child);
    return child as unknown as ChildProcess;
  }, async () => signedIn, life);
  return { signIns, children, works: () => { signedIn = true; } };
}

test("the link and the code are found, and only a page of OpenAI counts", () => {
  assert.deepEqual(deviceCode(printed(LINK, "ABCD-1EFGH")), { link: LINK, code: "ABCD-1EFGH" });
  for (const wrong of ["https://auth.openai.com.example.org/x", "https://example.org/auth.openai.com/", "http://auth.openai.com/x", "https://auth.openai.com@example.org/"]) assert.equal(deviceCode(printed(wrong, "ABCD-1EFGH")), null, wrong);
  assert.equal(deviceCode("Error logging in with device code: status 403\n"), null);
});

test("a sign-in shows its code while it is open, and forgets it afterwards", async () => {
  const { signIns, children, works } = setup();
  assert.deepEqual(signIns.of("dev-a"), { state: "none" });
  assert.deepEqual(signIns.start("dev-a"), { state: "starting" });
  const [first, second] = printed(LINK, "ABCD-1EFGH").split("one-time");
  children[0]!.stdout.write(first);
  await soon();
  assert.equal(signIns.of("dev-a").state, "starting");
  children[0]!.stdout.write(`one-time${second}`);
  await soon();
  const { state, link, code } = signIns.of("dev-a");
  assert.deepEqual([state, link, code], ["open", LINK, "ABCD-1EFGH"]);

  signIns.start("dev-a");
  assert.equal(children[0]!.killed, true, "another try ends the one before");
  children[0]!.emit("close", 1);
  await soon();
  assert.deepEqual(signIns.of("dev-a"), { state: "starting" }, "whose end says nothing any more");
  children[1]!.stdout.write(printed(LINK, "WXYZ-12345"));
  await soon();
  works();
  children[1]!.emit("close", 0);
  await soon();
  assert.deepEqual(signIns.of("dev-a"), { state: "done" });
});

test("a sign-in that fails says what to do, and not the code", async () => {
  const { signIns, children } = setup();
  signIns.start("dev-a");
  children[0]!.stderr.write("Error logging in with device code: status 403\n");
  children[0]!.emit("close", 1);
  await soon();
  assert.match(signIns.of("dev-a").note!, /gave no code.*Settings, Security/);
  const short = setup(20);
  short.signIns.start("dev-a");
  short.children[0]!.stdout.write(printed(LINK, "ABCD-1EFGH"));
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(short.signIns.of("dev-a"), { state: "failed", note: "The code has run out. Try again for a new one." });
  assert.equal(short.children[0]!.killed, true);
  short.signIns.stop();
  assert.deepEqual(short.signIns.of("dev-a"), { state: "none" });
});
