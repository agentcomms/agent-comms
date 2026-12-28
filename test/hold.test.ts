import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { eachLine, line, parts } from "../src/hold.ts";

const HOLD = join(import.meta.dirname, "../src/hold.ts");
/** An agent that counts by itself, and answers what it hears. */
const AGENT = "let n=0;setInterval(()=>console.log('tick '+ ++n),40);process.stdin.on('data',d=>{for(const l of String(d).split('\\n'))if(l==='quit')process.exit(7);else if(l)console.log('heard '+l)})";

test("a program goes on while the board is away, and nothing is lost or said twice", async () => {
  const name = `test-${process.pid}`;
  const command = `"${process.execPath}" -e "${AGENT}"`;
  const connect = () => {
    const child: ChildProcess = spawn(process.execPath, [HOLD, "attach", name, command], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    const said: { kind: string; at: number; words: string }[] = [];
    eachLine(child.stdout!, (text) => { const one = parts(text); if (one) said.push(one); });
    const until = async (seen: () => boolean) => {
      for (let i = 0; i < 400 && !seen(); i++) await new Promise((done) => setTimeout(done, 25));
      assert.ok(seen(), JSON.stringify(said.slice(-5)));
    };
    return { child, said, until, send: (kind: string, at: number, words = "") => child.stdin!.write(line(kind, at, words)) };
  };
  const one = connect();
  await one.until(() => one.said.some((s) => s.words === "tick 3"));
  assert.equal(JSON.parse(one.said[0]!.words).fresh, true);
  one.send("i", 1, "hello");
  await one.until(() => one.said.some((s) => s.words === "heard hello"));
  const handled = one.said.at(-1)!.at;
  one.send("a", handled);
  await new Promise((done) => setTimeout(done, 100));
  one.child.kill("SIGKILL");
  await new Promise((done) => setTimeout(done, 400));

  const two = connect();
  await two.until(() => two.said.length > 8);
  const { fresh, in: got, out } = JSON.parse(two.said[0]!.words);
  assert.deepEqual([fresh, got], [false, 1]);
  assert.ok(out > handled + 4, "it went on meanwhile");
  const lines = two.said.slice(1);
  assert.deepEqual(lines.map((s) => s.at), lines.map((_, i) => handled + 1 + i), "it starts after what was handled, without a gap");
  // The board did not know whether this one had arrived.
  two.send("i", 1, "hello");
  two.send("i", 2, "again");
  await two.until(() => two.said.some((s) => s.words === "heard again"));
  assert.ok(!two.said.some((s) => s.words === "heard hello"));
  two.send("i", 3, "quit");
  await two.until(() => two.said.some((s) => s.kind === "x"));
  assert.equal(JSON.parse(two.said.at(-1)!.words).code, 7);
  const closed = new Promise((done) => two.child.once("close", done));
  two.send("a", two.said.at(-1)!.at);
  await closed;
});
