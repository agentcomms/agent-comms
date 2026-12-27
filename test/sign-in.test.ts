import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { SignIns } from "../src/sign-in.ts";
import { terminalCommand } from "../src/vms.ts";

const LOOP = "process.stdin.on('data', (d) => { if (String(d).includes('\\x03')) process.exit(1); process.stdout.write('got ' + d); if (String(d) === 'end') process.exit(0); })";
function setup() {
  let now = 0;
  let answer = '{"loggedIn": false}';
  let broken = "";
  const [ran, opened, ready]: [string[], string[], string[]] = [[], [], []];
  const signIns = new SignIns(async (vm, command) => {
    ran.push(command.includes("install.sh") ? "install" : command.endsWith("auth logout") ? "logout" : "status");
    if (broken) throw new Error(broken);
    return answer;
  }, (vm, command) => (opened.push(command), spawn(process.execPath, ["-e", LOOP], { stdio: "pipe" })), (vm) => ready.push(vm), () => now);
  return { signIns, ran, opened, ready, later: (ms: number) => (now += ms), say: (text: string) => (answer = text), fail: (why: string) => (broken = why) };
}

test("Claude Code is installed once, and the board asks it whether somebody is signed in", async () => {
  const { signIns, ran, ready, later, say, fail } = setup();
  assert.equal(signIns.of("vm", "vibe"), "ready", "Vibe needs a key instead");
  assert.equal(signIns.of("vm", "claude"), "checking");
  fail("first line\ncurl: no network");
  await signIns.look("vm", "claude");
  assert.deepEqual([signIns.of("vm", "claude"), signIns.note("vm")], ["failed", "curl: no network"]);
  fail("");
  await signIns.look("vm", "claude");
  assert.equal(ran.length, 1, "not again at once");
  signIns.again("vm");
  await signIns.look("vm", "claude");
  assert.equal(signIns.of("vm", "claude"), "out");
  assert.deepEqual(ran, ["install", "install", "status"]);
  say('{"loggedIn": true}');
  later(15_000);
  await signIns.look("vm", "claude");
  assert.equal(signIns.of("vm", "claude"), "ready");
  assert.deepEqual(ready, ["vm"]);
  assert.equal(ran.at(-1), "status");
  assert.equal(ran.length, 4, "it is not installed again");
  fail("ssh: connection lost");
  later(300_000);
  await signIns.look("vm", "claude");
  assert.equal(signIns.of("vm", "claude"), "ready", "a lost connection says nothing about the sign-in");
  await signIns.look("vm", "vibe");
  assert.equal(signIns.of("vm", "claude"), "checking");
});

test("a sign-in that Claude Code refuses counts as out until somebody signs in again", async () => {
  const { signIns, later, say } = setup();
  say('{"loggedIn": true}');
  await signIns.look("vm", "claude");
  signIns.lost("vm");
  later(300_000);
  await signIns.look("vm", "claude");
  assert.equal(signIns.of("vm", "claude"), "out");
  const { child } = signIns.open("vm", "claude", "plan");
  child.stdin!.write("end");
  await new Promise((done) => child.once("close", done));
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(signIns.of("vm", "claude"), "ready");
});

test("signing out uses the command of Claude Code itself", async () => {
  const { signIns, ran, say } = setup();
  await signIns.look("vm", "claude");
  await assert.rejects(signIns.signOut("vm", "claude"), /Nobody is signed in/);
  await assert.rejects(signIns.signOut("vm", "vibe"), /Nobody is signed in/);
  say('{"loggedIn": true}');
  signIns.again("vm");
  await signIns.look("vm", "claude");
  say('{"loggedIn": false}');
  await signIns.signOut("vm", "claude");
  assert.deepEqual(ran.slice(-2), ["logout", "status"]);
  assert.equal(signIns.of("vm", "claude"), "out");
});

test("the terminal runs only the ways to sign in, takes keys, and ends with its page", async () => {
  const { signIns, opened } = setup();
  assert.throws(() => signIns.open("vm", "claude", "plan"), /not installed yet/);
  await signIns.look("vm", "claude");
  assert.throws(() => signIns.open("vm", "claude", "bash"), /no such way/);
  assert.throws(() => signIns.open("vm", "vibe", "plan"), /no such way/);
  const first = signIns.open("vm", "claude", "plan");
  const heard = new Promise((done) => first.child.stdout!.once("data", (d) => done(String(d))));
  signIns.type(first.id, "abc");
  assert.equal(await heard, "got abc");
  assert.throws(() => signIns.type(first.id, "x".repeat(10_001)), /too much/);
  const gone = new Promise((done) => first.child.once("close", done));
  const second = signIns.open("vm", "claude", "console");
  assert.equal(await gone, 1, "a second one ends the first, by itself");
  assert.throws(() => signIns.type(first.id, "x"), /closed/);
  assert.match(opened.join("\n"), /^claude auth login --claudeai\nclaude auth login --console$/);
  const over = new Promise((done) => second.child.once("close", done));
  signIns.closeAll();
  await over;
});

test("the terminal in the VM writes nothing down and does not stay open for ever", () => {
  assert.match(terminalCommand("claude auth login"), /timeout 900 script -qefc 'stty cols 90 rows 24; claude auth login' \/dev\/null$/);
});
