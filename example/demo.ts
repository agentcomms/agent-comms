/** A board with an invented team in the middle of its work, to look at the page without VMs, agents or keys: npm run demo */
import { spawn } from "node:child_process";
import { Board, LEADER } from "../src/board.ts";
import type { Actor, OutputKind } from "../src/board.ts";
import { openDatabase } from "../src/db.ts";
import { SignIns } from "../src/sign-in.ts";
import { startServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";

const PORT = Number(process.env.AGENT_COMMS_PORT) || 47780;
const started = Date.now();
let clock = started - 47 * 60_000;
const pass = (minutes: number) => (clock += minutes * 60_000);
const db = openDatabase(":memory:");
const board = new Board(db, () => clock);

const NAMES = ["atlas", "nova", "comet", "luna", "orion"] as const;
type Name = (typeof NAMES)[number];
const logins = new Map<Name, Actor>();
const as = (name: Name) => logins.get(name)!;
const enter = (name: Name, role: string, number: number) => {
  const { code } = board.openSeat(LEADER, { name, role, ...(role === "coordinator" ? {} : { reports_to: "atlas" }) });
  const vm = `${name}-${["k3v8p", "x7m2d", "q9t4h", "w5r6c", "b8n3f"][number]}`;
  board.addVm(LEADER, { name: vm, address: `10.87.0.${21 + number}` });
  const moved = board.setVm(LEADER, { seat: name, vm });
  logins.set(name, board.login(board.join({ code: "code" in moved ? moved.code : code, thread: `demo:${name}` }, vm).token, vm));
  board.setSession(name, `demo-${name}`);
  board.noteVm(vm, "ready", "Node 26, Git 2.43, gh 2.45, Vibe");
};
const say = (name: Name, kind: OutputKind, text: string, title?: string) => board.addOutput(name, { kind, key: null, text, title, status: kind === "tool" ? "completed" : undefined });

enter("atlas", "coordinator", 0);
const project = board.saveProject(LEADER, { name: "Star Map", about: "A web page without a build. Children of 8 to 12 use it, mostly on a phone.", target: "https://github.com/example/star-map" }) as { id: unknown };
board.createTask(LEADER, { kind: "goal", project: project.id, title: "Star Map", summary: "A map of tonight's sky for children", body: "make a map of the night sky for kids, so they can find the constellations from their garden", scale: "normal", ask: true });
pass(2);
board.ask(as("atlas"), {
  id: "T-1",
  questions: [
    "How does the map know where they are? | It asks the phone for its place, and offers a list of cities when that is refused.",
    "What happens when a child taps a constellation? | Its lines light up, with its name and a story of three sentences.",
    "Should it work outside without internet? | Yes, after it was opened once.",
  ],
});
pass(3);
board.answer(LEADER, { id: "T-1", answers: ["It asks the phone for its place, and offers a list of cities when that is refused.", "Its lines light up, with its name and a short story. Read it aloud too!", "Yes, after it was opened once."] });
pass(1);
board.ask(as("atlas"), { id: "T-1", none: "Every constellation has a short story, and the phone reads it aloud when a child taps it.", leaves: ["nothing"] });
pass(1);
enter("nova", "dev", 1);
enter("comet", "dev", 2);
enter("luna", "reviewer", 3);
enter("orion", "dev", 4);

const add = (title: string, summary: string, paths: string[], assignee: Name, steps: string[], depends_on: string[] = []) =>
  board.createTask(as("atlas"), { goal: "T-1", title, summary, body: `${summary}. Use it on a phone as a child would.`, checks: "It works on a phone and on a PC, by touch and by mouse.", paths, assignee, steps, depends_on });
add("A sky that you can turn", "The stars above you, in the right place for the time", ["index.html", "sky.js"], "nova", ["Draw the 900 brightest stars", "Turn it with a finger", "Show north, east, south and west"]);
add("Stories of the constellations", "Twenty constellations with their lines and a short story", ["stories.json", "stories.js"], "comet", ["Lines for 20 constellations", "A story for each", "Read it aloud"]);
add("Find your place", "The phone's place, or a city from a list", ["place.js"], "nova", ["Ask for the place", "List of cities", "Remember the choice"], ["T-2"]);
add("Works without internet", "Opens in the garden after one visit", ["worker.js"], "comet", ["Keep the page on the phone", "Say when it is ready"], ["T-3"]);
add("Try it all as a child", "The whole map on a phone and a PC, from the first tap", ["."], "luna", ["First visit", "All twenty stories", "Without internet"], ["T-4", "T-5"]);

add("Easy on the eyes at night", "Red light, so that eyes stay used to the dark", ["night.css"], "orion", ["Red colours", "A large switch for it"]);

const finish = (name: Name, id: string, steps: string[], branch: string, commit: string, how: string, checked: string, pr: number) => {
  for (const step of steps) { pass(2); board.tick(as(name), { id: step }); }
  board.save(as(name), { id, done: how, next: "Hand it in" });
  board.update(as(name), { id, action: "submit", branch, commit, pushed: true, note: how, odd: "Nothing.", decided: ["nothing"] });
  pass(3);
  const link = `https://github.com/example/star-map/pull/${pr}`;
  board.update(as("luna"), { id, action: "approve", link, note: checked });
  board.update(as(name), { id, action: "done", link, note: checked });
};
pass(1);
board.update(as("nova"), { id: "T-2", action: "claim" });
board.update(as("comet"), { id: "T-3", action: "claim" });
board.post(as("nova"), { to: "comet", text: "The sky draws lines from `[star, star]` pairs with Hipparcos numbers. Can your stories use the same numbers?" });
pass(1);
board.post(as("comet"), { to: "nova", text: "Yes. Each constellation gets `lines: [[27989, 26727], ...]`, so you can draw them as they are." });
finish("nova", "T-2", ["S-1", "S-2", "S-3"], "sky", "4be19c2", "Turned it by touch and by mouse, and compared Orion and the Plough with a star chart for tonight.", "Turned the sky quickly, with two fingers and past the horizon. Smooth, and north is right.", 1);
pass(1);
board.update(as("nova"), { id: "T-4", action: "claim" });
pass(2);
board.tick(as("nova"), { id: "S-7" });
for (const step of ["S-4", "S-5", "S-6"]) { pass(2); board.tick(as("comet"), { id: step }); }
board.save(as("comet"), { id: "T-3", done: "All 20 stories, read aloud with the voice of the phone", next: "Hand it in" });
board.update(as("comet"), { id: "T-3", action: "submit", branch: "stories", commit: "a07d5e1", pushed: true, note: "Tapped all twenty and listened to each.", odd: "The voice of the phone says some star names oddly.", decided: ["nothing"] });
pass(4);
board.update(as("luna"), { id: "T-3", action: "reject", note: "Tap a second constellation while the first story is being read: both voices talk at once. Stop the first one." });
pass(1);
board.update(as("orion"), { id: "T-7", action: "claim" });
for (const step of ["S-15", "S-16"]) board.tick(as("orion"), { id: step });
board.save(as("orion"), { id: "T-7", done: "Red light with one switch", next: "Hand it in" });
board.update(as("orion"), { id: "T-7", action: "submit", branch: "night", commit: "c93f0b7", pushed: true, note: "Looked at every page in red, in a dark room.", odd: "The city list keeps a white scroll bar.", decided: ["nothing"] });
board.post(as("atlas"), { to: "general", text: "The sky turns and is merged, so you can try each of your parts in it now. Please pull it first." });
board.post(as("orion"), { to: "general", text: "Pulled. The red light works on it as it is." });
board.markRead(null);
board.createTask(LEADER, { kind: "goal", title: "Moon Diary", summary: "Children draw the moon each evening", body: "a diary where kids draw the moon every evening and see how it changes", scale: "quick", ask: true });
board.ask(as("atlas"), {
  id: "T-8",
  questions: [
    "How do they draw it? | With a finger on a dark circle, in one colour of light.",
    "What do they see after a month? | Their own drawings play as a short film, beside the real moon.",
    "Who can see the diary? | Only the child, on their own device. Nothing is sent anywhere.",
  ],
});

say("atlas", "agent", "The brief leaves three things open that change what we build, so I asked them first.");
say("luna", "agent", "I turned the sky with two fingers, quickly, and past the horizon. It stays smooth, and north is where my compass has it. Merged.");
say("luna", "tool", "", "board done T-2 --note \"Turned the sky quickly, with two fingers and past the horizon.\"");
say("nova", "tool", "24 tests passed", "npm test");
say("nova", "you", "Can the list of cities start with the ones that are close?");
pass(1);
say("nova", "thought", "The time zone of the phone gives a rough place without asking for it. Sort the cities by their distance to that.");
say("nova", "tool", "place.js changed", "edit place.js");
say("nova", "agent", "Yes. The time zone of the phone already tells roughly where it is, so the closest cities come first, also when a child refuses to share the place.\n\nI am testing it with three time zones now.");
say("nova", "tool", "Sydney, Auckland, Brisbane", "node look.js --zone Australia/Sydney");
say("comet", "thought", "Each story starts its own voice. Cancel whatever is being read before the next one starts.");
say("comet", "tool", "stories.js changed", "edit stories.js");

board.saveMcp(LEADER, { name: "star-chart", run: "npx -y star-chart-mcp@3.1.0", rule: "To check where a star is, ask star-chart before you look it up anywhere else." });
for (const { name } of board.vms()) { const server = board.startMcp(name); if (server) board.endMcp(server, name, { ready: true, note: "Version 3.1.0, 6 tools" }); }
board.saveSetup(LEADER, { name: "Night photos", text: "1. Install ImageMagick from Ubuntu.\n2. Check that `convert -version` prints a version.\n3. Nothing else is needed: do not change any settings.", rule: "To make a small version of a photo, use ImageMagick." });
for (let i = 0; i < board.vms().length; i++) {
  board.askToSetUp();
  for (const { seat, state } of board.setups()[0]!.vms) if (state === "asked") board.reportSetup(as(seat as Name), { id: "U-1", done: "ImageMagick 6.9.12 from Ubuntu, at /usr/bin/convert" });
}
for (const [name, kind] of [["Mistral of the club", "mistral"], ["Only star-map", "github"]] as const) {
  const { id } = board.saveKey(LEADER, { name, kind, sealed: "demo" });
  board.useKey(LEADER, { scope: "everyone", kind, key: id });
}

const choice = (id: string, name: string, value: string, values: [string, string][]) => ({ id, name, value, values: values.map(([v, n]) => ({ value: v, name: n })) });
const vibe = [choice("model", "Model", "medium", [["medium", "Mistral Medium"]]), choice("thinking", "Thinking", "high", [["low", "Low"], ["high", "High"]])];
const claude = [choice("model", "Model", "default", [["default", "Default (recommended)"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]]), choice("thinking", "Thinking", "", [["", "Default"], ["low", "Low"], ["high", "High"]])];
board.setProgram(LEADER, { seat: "luna", program: "claude" });
board.setSession("luna", "demo-luna");
board.setProgram(LEADER, { seat: "orion", program: "claude" });
const codex = [choice("model", "Model", "large", [["large", "GPT Large"], ["small", "GPT Small"]]), choice("thinking", "Thinking", "", [["", "Default"], ["medium", "Medium"], ["high", "High"]])];
board.setProgram(LEADER, { seat: "comet", program: "codex" });
board.setSession("comet", "demo-comet");
/** Plays the sign-in with a code. It works by itself after some seconds. */
const CODE = `console.log("1. Open this link in your browser\\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\\n\\n2. Enter this one-time code\\n   \x1b[94mDEMO-ONLY1\x1b[0m\\n"); setTimeout(() => {}, 15000);`;
/** Plays the sign-in of an agent program. Any code will do, and nobody is asked for a real one. */
const LOGIN = `process.stdout.write("Opening browser to sign in\\u2026\\r\\nIf the browser didn't open, visit:\\r\\n\\x1b[94mhttps://example.com/authorize?this=is-only-a-demo&${"nothing-happens-there&".repeat(5)}end=1\\x1b[39m\\r\\n\\r\\nPaste code here if prompted > ");
process.stdin.on("data", (keys) => { for (const key of String(keys)) { if (key === "\\x03") process.exit(1); if (key === "\\r") { process.stdout.write("\\r\\n\\x1b[32mLogin successful.\\x1b[39m\\r\\n"); return setTimeout(() => process.exit(0), 300); } process.stdout.write("*"); } });`;
const inside = new Set([board.seat("luna").vm]);
const signIns = new SignIns(async (vm, command) => {
  if (command.endsWith("logout")) inside.delete(vm);
  return command.includes("codex") ? inside.has(vm) ? "Logged in using ChatGPT" : "Not logged in" : JSON.stringify({ loggedIn: inside.has(vm) });
}, (vm, command) => {
  const child = spawn(process.execPath, ["-e", command.includes("codex") ? CODE : LOGIN], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  child.on("close", (code) => { if (code === 0) inside.add(vm); });
  return child;
});
const lookAll = () => { for (const seat of board.seats()) if (seat.vm) void signIns.look(seat.vm, seat.program); };
lookAll();
setInterval(lookAll, 1000);
const doing: Record<Name, string> = { atlas: "", nova: "node look.js --zone Australia/Sydney", comet: "Thinking", luna: "Writing", orion: "" };
/** Who has a model and was started. */
const picked = new Set<Name>();
const agents = {
  of: (name: Name) => ({ state: doing[name] ? "busy" : "idle", since: started - 90_000, waiting: 0, doing: doing[name] ?? "", options: board.seat(name).program === "vibe" ? vibe : !inside.has(board.seat(name).vm) ? [] : board.seat(name).program === "codex" ? codex : claude, used: 61_000, size: 200_000 }),
  unread: () => [],
  onOutput: () => () => {},
  leave: () => {},
  close: () => {},
  start: (name: Name) => void picked.add(name),
  chooses: (name: Name) => name === "orion" && !picked.has(name) && inside.has(board.seat(name).vm),
  mustHaveKey: () => {},
  working: () => Object.keys(doing).filter((name) => doing[name as Name]),
  pause: () => board.pause(LEADER, true),
  carryOn: () => board.pause(LEADER, false),
} as unknown as ServerOptions["agents"];
const machines = { installed: () => true, outdated: () => false, act: async () => ({}), jobs: () => [], room: () => 3, onChange: () => () => {} } as unknown as ServerOptions["machines"];
const usage = {
  list: () => [{ provider: "mistral", keys: ["Mistral of the club"], plan: "Pro", windows: [{ name: "month", percent: 34, resets_at: new Date(started + 9 * 86_400_000).toISOString() }], at: started },
    { provider: "claude", keys: ["luna"], plan: "Max", windows: [{ name: "session", percent: 18, resets_at: new Date(started + 3 * 3_600_000).toISOString() }, { name: "week", percent: 9, resets_at: new Date(started + 5 * 86_400_000).toISOString() }], at: started },
    { provider: "codex", keys: ["comet"], plan: "Plus", windows: [{ name: "session", percent: 41, resets_at: new Date(started + 2 * 3_600_000).toISOString() }, { name: "week", percent: 12, resets_at: new Date(started + 4 * 86_400_000).toISOString() }], at: started }],
  onChange: () => () => {},
} as unknown as ServerOptions["usage"];
board.noteMenu({ value: "medium", values: [{ value: "medium", name: "Mistral Medium" }, { value: "small", name: "Mistral Small" }] }, [{ value: "low", name: "Low" }, { value: "high", name: "High" }]);
board.noteMenu(claude[0], claude[1]!.values, "claude");
board.noteMenu(codex[0], codex[1]!.values, "codex");
clock = started;
await startServer(board, { port: PORT, leaderKey: "demo", cli: "cli.ts", agents, leave: { now() {}, whenQuiet() {}, stay() {}, leaving: false }, machines, usage, signIns, viewer: { state: () => ({ name: "3D machine", about: "Windows 11, 8 GB of memory, a share of the graphics card", address: "10.87.0.90", ready: true, note: "", made: true, off: false }), onChange() {} } });
console.log(`Demo: http://127.0.0.1:${PORT}/#demo\nNothing you do here is kept, and no agent answers.`);
