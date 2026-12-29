// node compare/compare.ts SEED CALLS SHOWN [yes]. A seed of -1, -2 or -3 sends wrong values instead of likely ones.
// Sends the same calls to the Node server and the Rust server, each on a copy of one demo database, and compares every answer and both databases.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
// The page listens as soon as it is loaded.
(globalThis as any).addEventListener ??= () => {};
const { have, merged, nothingYet } = await import("../../web/dom.js" as string);
const HERE = import.meta.dirname, R = join(HERE, "..", ".."), W = process.env.COMPARE_IN ?? join(HERE, "..", "target");
const SEED = Number(process.argv[2] ?? 1), P = Number(process.env.PORTS ?? 47813), COUNT = Number(process.argv[3] ?? 1500), SHOW = Number(process.argv[4] ?? 12);
let seed = Math.abs(SEED) * 7919;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) / 0x7fffff; };
const pick = <T>(all: readonly T[]) => all[Math.min(all.length - 1, Math.floor(rnd() * all.length))]!;
const run = `${W}/compare-${SEED}`;
rmSync(run, { recursive: true, force: true });
for (const one of ["node", "rust"]) mkdirSync(`${run}/${one}`, { recursive: true });
const T0 = Date.now();
// The team of the demo, in a file instead of in memory.
const demo = readFileSync(join(R, "example", "demo.ts"), "utf8").replaceAll("\r", "").replaceAll('"../src/', `"${pathToFileURL(join(R, "src"))}/`)
  .replace('openDatabase(":memory:")', "openDatabase(process.env.DEMO_DB)").replace(/^await startServer.*$/m, 'db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); process.exit();').replace(/^console\.log\(`Demo.*$/m, "");
writeFileSync(`${run}/demo.ts`, demo);
execFileSync(process.execPath, [`${run}/demo.ts`], { env: { ...process.env, DEMO_DB: `${run}/demo.sqlite` }, stdio: "inherit", windowsHide: true });
for (const one of ["node", "rust"]) cpSync(`${run}/demo.sqlite`, `${run}/${one}/board.sqlite`);
writeFileSync(`${run}/rust/server.json`, JSON.stringify({ port: P, leaderKey: "k" }));
// Neither server reaches the internet: this proxy hangs up at once.
const nowhere = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
await new Promise((done) => nowhere.once("listening", done));
const proxy = `http://127.0.0.1:${(nowhere.address() as { port: number }).port}`;
const off = { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: "" };
const start = (file: string, args: string[], home: string, port: string) => new Promise<any>((resolve, reject) => {
  const child = spawn(file, args, { env: { ...process.env, ...off, AGENT_COMMS_HOME: home, AGENT_COMMS_PORT: port, AGENT_COMMS_NO_VMS: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  child.stdout.on("data", (d) => String(d).includes("running") && resolve(child));
  child.once("exit", (code) => reject(new Error(`${file} ended: ${code}`)));
});
const children = await Promise.all([start(process.execPath, [join(HERE, "node.ts")], `${run}/node`, String(P + 1)), start(join(R, "rust", "target", "debug", process.platform === "win32" ? "agent-comms.exe" : "agent-comms"), ["start", "--autostart"], `${run}/rust`, String(P))]);
const bases = [`http://127.0.0.1:${P + 1}`, `http://127.0.0.1:${P}`];
const tokens: Record<string, string>[] = [{}, {}];
const clean = (text: string) => text
  .replace(/node \\"[^"]*?cli\.ts\\"|node \\"cli\.ts\\"/g, "CLI").replace(/\\"[^"]*?agent-comms\.exe\\"/g, "CLI").replace(/`node src\/cli\.ts open`|`agent-comms open`/g, "OPEN")
  .replace(/\b[0-9A-F]{10}\b/g, "CODE").replace(/\b1[789]\d{11}(\.\d+)?\b/g, (n) => (Number(n) >= T0 ? "NOW" : n)).replace(/\b202\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (d) => (Date.parse(d) >= T0 ? "NOW" : d)).replace(/^\{"error":"(This is no JSON|Unexpected).*$/, "NOJSON").replace(/"token": ?"[^"]+"/g, '"token":"T"').replace(/"page": ?[\d."]+/g, '"page":0')
  // The free memory of this machine, at two moments.
  .replace(/"free": ?[\d.]+/g, '"free":0')
  .replace(/"ways":\[[^\]]*\]/g, '"ways":[]')
  // Only the program in Rust can update itself here, while the agents go on.
  .replace(/"updates":(true|false)(,"goes_on":true)?/g, '"updates":0');
async function call(i: number, who: string, action: string, body: string) {
  const headers: Record<string, string> = who === "leader" ? { cookie: "board=k" } : who === "nobody" ? {} : { authorization: `Bearer ${tokens[i]![who] ?? "none"}` };
  const from = performance.now();
  const res = await fetch(`${bases[i]}/${who === "leader" ? "leader" : "agent"}/${action}`, { method: "POST", headers, body });
  const took = performance.now() - from;
  if (took > 1500) console.log(`slow: ${i ? "rust" : "node"} ${action} ${Math.round(took)} ms ${body.slice(0, 120)}`);
  return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
}
const whyNot: Record<string, number> = {};
const else_ = (action: string, a: any) => { if (a.status !== 200) { const k = `${action}: ${clean(a.text).slice(0, 110)}`; whyNot[k] = (whyNot[k] ?? 0) + 1; } };
let calls = 0, wrong = 0; const good: Record<string, number> = {};
async function both(who: string, action: string, input: unknown, raw?: string) {
  const body = raw ?? JSON.stringify(input);
  const [a, b] = await Promise.all([call(0, who, action, body), call(1, who, action, body)]);
  calls++;
  else_(action, a);
  if (a.status === 200) good[action] = (good[action] ?? 0) + 1;
  const [x, y] = [clean(a.text), clean(b.text)];
  let same = a.status === b.status && a.type === b.type && x === y;
  if (!same && a.status === b.status) try { if (isDeepStrictEqual(JSON.parse(x), JSON.parse(y))) { same = true; order++; } } catch {}
  if (!same && wrong++ < SHOW) {
    let at = 0; while (x[at] === y[at] && at < x.length) at++;
    console.log(`\n#${calls} ${who} ${action} ${body.slice(0, 400)}\n  node ${a.status} ${a.type} ...${x.slice(Math.max(0, at - 90), at + 220)}\n  rust ${b.status} ${b.type} ...${y.slice(Math.max(0, at - 90), at + 220)}`);
  }
  return [a, b].map((one) => { try { return JSON.parse(one.text); } catch { return null; } });
}
let order = 0;
/** What the page keeps between two calls, for each server. */
const kept = [nothingYet(), nothingYet()];
/** The page's way to ask for the state: only what changed since, which must add up to all of it. */
async function page() {
  const got = await Promise.all(kept.map((one, i) => call(i, "leader", "state", JSON.stringify({ have: have(one) }))));
  const answers = got.map((one) => JSON.parse(one.text));
  const states = answers.map((answer, i) => JSON.parse(clean(JSON.stringify(merged(kept[i], answer))).replace(/([:[,])NOW\b/g, (_, before) => `${before}0`)));
  calls++;
  const sent = answers.map((answer) => JSON.stringify([Object.keys(answer.parts ?? {}).filter((part) => part !== "vm_design").sort(), (answer.tasks?.changed ?? []).map((one: any) => one.task.id)]));
  if (isDeepStrictEqual(states[0], states[1]) && sent[0] === sent[1]) return;
  if (wrong++ >= SHOW) return;
  const part = Object.keys(states[0]).find((key) => !isDeepStrictEqual(states[0][key], states[1][key]));
  console.log(`\n#${calls} state for the page: ${part ?? "what was sent"}\n  node ${part ? JSON.stringify(states[0][part]).slice(0, 400) : sent[0]}\n  rust ${part ? JSON.stringify(states[1][part])?.slice(0, 400) : sent[1]}`);
}
try {
  // Members outside VMs, so that both can log in at the front door.
  for (const [name, role] of [["chief", "coordinator"], ["dev-x", "dev"], ["dev-y", "dev"], ["rev-x", "pr"]]) {
    const codes = await both("leader", "seat", { name, role, ...(role === "coordinator" ? {} : { reports_to: "chief" }) });
    const got = await Promise.all(codes.map((c, i) => call(i, "nobody", "join", JSON.stringify({ code: c.code, thread: `t:${name}` }))));
    got.forEach((g, i) => (tokens[i]![name!] = JSON.parse(g.text).token));
  }
  // Each action with the names of what its method reads, taken from the TypeScript.
  const boardSrc = readFileSync(`${R}/src/board.ts`, "utf8").replaceAll("\r", ""), serverSrc = readFileSync(`${R}/src/server.ts`, "utf8").replaceAll("\r", "");
  const bodies = new Map<string, string>();
  for (const m of boardSrc.matchAll(/^  (?:private )?(?:async )?([a-zA-Z]+)\((?:[^\n]*)\{\n([^]*?)\n  \}$/gm)) bodies.set(m[1]!, m[2]!);
  const fieldsOf = (method: string, deep = true): string[] => {
    const body = bodies.get(method) ?? "";
    const own = [...body.matchAll(/input\.(\w+)/g)].map((m) => m[1]!).concat([...body.matchAll(/\(input, "(\w+)"/g)].map((m) => m[1]!));
    const more = deep ? [...body.matchAll(/this\.(\w+)\([^)]*\binput\b/g)].flatMap((m) => fieldsOf(m[1]!, false)) : [];
    return [...new Set([...own, ...more])];
  };
  const fields: Record<string, string[]> = {};
  for (const m of serverSrc.matchAll(/^    (\w+): \((?:actor|_)?(?:, input)?\) =>.*?board\.(\w+)\(/gm)) fields[m[1]!] = fieldsOf(m[2]!);
  Object.assign(fields, { vm_rule: ["may", "most"], task_update: [...fieldsOf("update"), "id", "action", "note", "branch", "commit", "odd", "decided", "pushed", "no_code"], task_create: ["title", "summary", "body", "kind", "goal", "project", "paths", "after", "assignee", "scale", "ask", "allow_overlap", "target", "upstream", "checks", "steps", "attach", "go_live", "work", "work_why"], task_edit: ["id", "title", "summary", "body", "paths", "after", "assignee", "target", "upstream", "goal", "project", "checks", "scale", "work", "work_why"], post: fieldsOf("post"), seat: ["name", "role", "reports_to"], check: ["seat"], seat_rename: ["seat", "name", "to"], seat_delete: ["seat"], seat_vm: ["seat", "vm"], tasks: ["all"], state: [], works: ["scope", "target", "works"], work_save: ["name", "text"], work_delete: ["id"], agent_program: ["seat", "program"], access_look: ["seat"], access_end: ["seat"], terminal_keys: ["id", "keys"], history: ["before"], pause: [], "continue": [], seen: ["place", "all"], mcp_read: ["text"], mcp_save: ["id", "name", "run", "env", "install", "rule"], agent_output: fieldsOf("output"), agent_say: ["seat", "text"], agent_start: ["seat"], vm: ["action", "name", "to"], me: [], inbox: [], setup: ["id", "done", "failed"], new_vm: ["seat"], restart: ["seat"], roles: [], projects: [], files: [], read: fieldsOf("read"), search: fieldsOf("search"), finished: fieldsOf("finished"), key_delete: ["id"], nothing: [], agent_configure: ["seat", "id", "value"] });
  for (const no of ["shut_down", "picture_github", "picture_gravatar", "key_save", "result_open"]) delete fields[no];
  if (process.argv[5]) console.log(JSON.stringify(fields));
  const people = ["atlas", "nova", "comet", "luna", "orion", "chief", "dev-x", "dev-y", "rev-x", "nobody-here", "@dev-x", "leader", "everyone"];
  const task = () => pick(["T-1", "T-2", "T-3", "T-4", "T-5", "T-6", "T-7", "T-8", "T-9", "T-10", "T-11", "T-12", "T-14", "T-16", "T-20", "T-99", "2"]);
  const words = () => pick(["Fix the sky", "A line\nand another one", "ok", "See T-3 and T-5, @dev-x please", "  spaces  ", "Star **map** `code` https://example.com/a", "caf\u00e9 \ud83d\ude80 \u4e16\u754c", "x".repeat(1200), "| a | b |\n|---|---|\n| 1 | 2 |", "nothing", "-", "<b>no</b>", "100%_done"]);
  const special: Record<string, () => unknown> = {
    id: task, action: () => pick(["claim", "claim", "submit", "submit", "approve", "approve", "reject", "release", "block", "unblock", "assign", "done", "done", "pr", "reclaim", "cancel", "close", "reopen", "publish", "add", "rename", "start"]),
    title: () => pick(["Horn", "Export the map", "Moon phases", "Star names in Latin", "x", ""]) + pick(["", " again", " 2"]), summary: () => pick(["People can save it.", "s", words()]),
    to: () => pick([...people, "general", "team", "T-2", "goal-1"]), seat: () => pick(people), name: () => pick([...people, "Night Sky", "chart", "tool-1", "bad name!"]), assignee: () => pick(people), reports_to: () => pick(people), owner: () => pick(people),
    role: () => pick(["dev", "pr", "coordinator", "tester", "dev-2"]), kind: () => pick(["task", "goal", "github", "mistral", "check", "note"]), goal: () => pick(["T-1", "T-2", "", null]), project: () => pick([1, "P-1", "Star Map", 9, ""]), paths: () => pick([["src/a"], ["src/a.js", "web"], [], ["../x"], "src/b"]), needs: () => pick([["T-2"], ["T-3", "T-4"], [], ["T-99"]]), after: () => pick([["T-2"], [], ["T-5"]]),
    path: () => pick(["everyone/notes.md", "everyone/bin/tool", "agents/dev-x/a.txt", "../up", "notes.md", "projects/star-map/x.md", "agents/dev-y/b.md", ""]), from: () => pick(["everyone/notes.md", "agents/dev-x/a.txt"]), base64: () => pick(["YQ==", "YmI=", "", "!!"]), base: () => pick([0, 1, 2, null]), text: words, body: words, note: words, done: words, next: words, odd: () => pick(["nothing", words()]), decided: () => pick([["nothing"], ["Used blue | It is calm"], [], "nothing"]),
    link: () => pick(["https://github.com/example/star-map/pull/7", "https://example.com/x", "javascript:1", "", "https://github.com/o/r/issues/3"]), branch: () => pick(["part", "t-2-sky", "-bad", ""]), commit: () => pick(["abc1234", "zz", ""]), target: () => pick(["https://github.com/example/star-map", "https://github.com/me/site/tree/dev", "file:///x", ""]), upstream: () => pick(["https://github.com/them/game", "", null]),
    may: () => pick(["yes", "ask", "no", "x"]), most: () => pick([0, "", "2", 3, 1.5, 100]),
    scale: () => pick(["small", "normal", "large", "huge"]), duty: () => pick(["on", "off", "maybe"]), place: () => pick(["general", "T-2", "dm:dev-x", "goal-1"]), channel: () => pick(["general", "design", "T-2", "leader"]), before: () => pick([5, 40, 0, "x"]), limit: () => pick([1, 5, 500]), until: () => pick(["merged", "failed", "x"]), as: () => pick(["decision", "help", "x"]), scope: () => pick(["everyone", "seat", "project", "x"]), key: () => pick([1, 2, 9, null]),
    questions: () => pick([["How big? | As big as a hand."], ["One | a", "Two | b"], []]), options: () => pick([["A", "B"], ["A | why"], []]), steps: () => pick([["one", "two"], []]), run: () => pick(["npx -y some-mcp", "https://a.example/mcp", "x y", ""]), env: () => pick([{}, { K: "v" }, "K=v"]), value: words, vm: () => pick(["agent-1", "nova-x7m2d", "", "x"]), code: () => "0000000000", picture: () => pick(["", "data:image/png;base64,iVBORw0KGgo=", "x"]), no_code: () => pick([true, false]), pushed: () => pick([true, true, false]), all: () => pick([true, false]), programs: () => [], program: () => pick(["vibe", "claude", "codex", "bash"]), use: () => pick([["hard"], ["reviews"], ["design", "hard"], [], ["x"]]), work: () => pick(["hard", "", "", "", "x"]), work_why: () => pick(["Shapes", ""]), keys: () => "x", install: () => "", days: () => pick([1, 7]), page: () => pick([1, 2]), priority: () => pick(["high", 1, 2]), base_version: () => 1,
  };
  const other = () => pick<unknown>([true, false, 1, 0, -1, "x", "", null, [], {}, 3.5, "T-2", words()]);
  const makes = (names: string[]) => Object.fromEntries(names.filter(() => rnd() < 0.72).map((name) => [name, rnd() < 0.05 ? other() : (special[name] ?? other)()]));
  const agentOnly = ["me", "inbox", "save", "pull", "note", "setup"];
  const all = Object.keys(fields);
  const often = ["task_update", "task_update", "task_update", "task_update", "task_create", "save", "post", "ask", "raise", "answer", "task_edit", "need", "report", "attach"];
  const until = Date.now() + 90_000;
  const leaders = ["vm_rule", "answer", "unclear", "overrule", "dismiss_all", "seat_place", "seat_rename", "seat_delete", "seat_vm", "picture", "instructions", "role_copy", "role_edit", "role_delete", "works", "work_save", "work_delete", "agent_program", "access_look", "access_end", "terminal_keys", "agent_output", "agent_events", "agent_configure", "agent_say", "agent_start", "agent_send_now", "agent_unsend", "agent_interrupt", "agent_restart", "vm", "setup_save", "setup_delete", "setup_retry", "mcp_read", "mcp_save", "mcp_update", "mcp_delete", "mcp_retry", "key_use", "key_delete", "channel_edit", "pause", "continue", "history", "glimpses", "find", "seen", "state"];
  const ids: Record<string, () => unknown> = { tick: () => "S-" + (1 + Math.floor(rnd() * 12)), met: () => "N-" + (1 + Math.floor(rnd() * 8)), role_edit: () => pick([1, 2, 3, 4, 5, 6]), role_delete: () => pick([4, 5, 6]), project_save: () => pick([1, "P-1", undefined]), project_text: () => pick([1, "P-1"]), setup: () => pick(["U-1", "U-2"]), setup_save: () => pick([undefined, "U-1"]), setup_delete: () => pick(["U-1", "U-2"]), setup_retry: () => pick(["U-1", "U-2"]), mcp_save: () => pick([undefined, "U-1", "U-2", "M-1"]), mcp_delete: () => pick(["U-1", "U-2", "U-3"]), mcp_retry: () => pick(["U-1", "U-2"]), key_delete: () => pick([1, 2, 3]) };
  if (SEED < 0) {
    // Every action with nothing, and with each field of a wrong kind.
    const odd = [null, 7, true, "", "x", [], {}, ["x"], 1.5, -1];
    for (const action of Object.keys(fields).slice(...[[0, 38], [38, 66], [66]][-SEED - 1]!)) {
      if (["seat_delete", "pause"].includes(action)) continue;
      if (Date.now() > until) throw new Error(`No time left for ${action}.`);
      for (const who of agentOnly.includes(action) ? ["dev-x"] : leaders.includes(action) ? ["leader"] : ["leader", "chief", "dev-x"]) {
        await both(who, action, {});
        for (const value of odd) await both(who, action, Object.fromEntries(fields[action]!.map((name) => [name, value])));
        const base = Object.fromEntries(fields[action]!.map((name) => [name, name === "id" ? (ids[action] ?? (() => "T-2"))() : (special[name] ?? (() => "x"))()]));
        await both(who, action, base);
        for (const name of fields[action]!) for (const value of odd) if (Date.now() < until) await both(who, action, { ...base, [name]: value });
      }
      await both("leader", "state", {});
    }
  }
  await both("leader", "state", {}, undefined);
  for (const raw of ["", "nope", "[]", "null", "3", '"x"', '{"to":']) await both("leader", "post", null, raw);
  for (let i = 0; i < COUNT && Date.now() < until; i++) {
    let action = rnd() < 0.55 ? pick(often) : pick(all);
    let who = agentOnly.includes(action) ? pick(["chief", "dev-x", "dev-y", "rev-x"]) : pick(["leader", "leader", "leader", "chief", "chief", "dev-x", "dev-y", "rev-x"]);
    if (leaders.includes(action)) who = "leader";
    if (rnd() < 0.01) who = "nobody";
    let input: any = makes(fields[action]!);
    if (ids[action] && rnd() < 0.9) input.id = ids[action]!();
    else if ("id" in input && typeof input.id !== "string" || (rnd() < 0.9 && fields[action]!.includes("id") && !ids[action])) input.id = task();
    if (action === "task_update" && rnd() < 0.8) {
      // What fits the task as it stands, by whom it would be done.
      const now = (await both("leader", "tasks", { all: true }))[0] as any[];
      const t = pick(now);
      if (!t) continue;
      const owner = t.owner && tokens[0]![t.owner] ? t.owner : null;
      const [by, act] = pick(({ open: [["dev-x", "claim"], ["dev-y", "claim"], ["chief", "assign"], ["leader", "assign"], ["leader", "cancel"]], claimed: [[owner, "submit"], [owner, "submit"], [owner, "submit"], [owner, "release"], [owner, "block"], ["leader", "reclaim"]], blocked: [[owner, "unblock"], ["leader", "unblock"], ["leader", "reclaim"]], submitted: [["rev-x", "approve"], ["rev-x", "approve"], ["chief", "approve"], ["leader", "approve"], ["rev-x", "reject"]], approved: [[owner, "done"], ["rev-x", "pr"], [owner, "pr"], ["leader", "done"], ["leader", "publish"]], done: [["leader", "reopen"], ["leader", "close"]], cancelled: [["leader", "reopen"]] } as any)[t.status] ?? [["leader", "close"]]) as [string, string];
      who = by ?? "leader";
      if (act === "submit") await both(who, "save", { id: t.id, done: words(), next: "y", ...(rnd() < 0.5 ? { branch: "part", commit: "abc1234" } : {}) });
      input = { id: t.id, action: act, note: words(), as: pick(["decision", "help"]), to: pick(["dev-x", "dev-y"]), assignee: pick(["dev-x", "dev-y"]), odd: pick(["nothing", "It is slow"]), decided: pick([["nothing"], ["Used blue | It is calm"]]), ...(rnd() < 0.5 ? { no_code: true } : { branch: "part", pushed: true, link: "https://github.com/example/star-map/pull/7" }) };
    } else if (action === "task_update" && rnd() < 0.5) input = { id: "T-" + (1 + Math.floor(rnd() * 24)), action: (special.action!)(), note: "Looked at it twice.", odd: "nothing", decided: ["nothing"], ...(rnd() < 0.5 ? { no_code: true } : { branch: "part", pushed: true }) };
    if (action === "task_create" && rnd() < 0.5) input = { title: `Piece ${i}`, summary: "People see more.", body: "Do it", kind: "task", assignee: pick(["dev-x", "dev-y", undefined]), allow_overlap: true };
    if (action === "save" && rnd() < 0.5) input = { id: "T-" + (1 + Math.floor(rnd() * 24)), done: "x", next: "y" };
    if (action === "seat" && ["chief", "dev-x", "dev-y", "rev-x"].includes(input.name)) continue;
    if (["seat_delete", "seat_rename"].includes(action) && rnd() < 0.8) continue;
    if (action === "role_delete" && rnd() < 0.5) continue;
    await both(who, action, input);
    if (i % 25 === 0) await both("leader", "state", {});
    if (i % 10 === 0) await page();
    if (i % 60 === 30) {
      // Somebody is kept for a kind of work, tasks are marked for it, and members change their program. By chance these hardly ever fit.
      const [seat, use] = [pick(["nova", "comet", "dev-x"]), pick([[4], [1, 4], [2], [1, 2, 5], null])];
      const [work, id] = [pick(["hard", "3d", ""]), pick(((await both("leader", "tasks", {}))[0] as any[]).map((t) => t.id))];
      await both("leader", "works", { scope: "agent", target: seat, works: use });
      await both("leader", "works", { scope: "role", target: pick(["dev", "reviewer"]), works: pick([[1, 2, 5], [1, 2], null]) });
      await both(pick(["leader", "chief"]), "task_create", { title: `Marked ${i}`, summary: "People see more.", body: "Do it", kind: "task", allow_overlap: true, work, work_why: "Shapes" });
      await both("leader", "task_edit", { id, work, work_why: "Shapes" });
      await both("leader", "task_update", { id, action: "assign", to: pick(["nova", "comet", "dev-x", "dev-y"]), assignee: "nova" });
      await both("dev-y", "task_update", { id, action: "claim" });
      await both("leader", "agent_program", { seat: pick(["nova", "dev-x", "dev-y"]), program: pick(["vibe", "claude", "codex"]) });
      await both("leader", "duty", { seat, duty: pick(["on", "on", "off"]) });
      await page();
    }
    if (i % 40 === 0) for (const one of ["chief", "dev-x", "dev-y", "rev-x"]) { await both(one, "me", {}); await both(one, "inbox", {}); }
  }
} finally {
  for (const child of children) { const end = new Promise((r) => child.removeAllListeners("exit").once("exit", r)); child.kill(); await end; }
  nowhere.close();
}
// The databases, table by table.
let rows = 0;
const [a, b] = ["node", "rust"].map((one) => new DatabaseSync(`${run}/${one}/board.sqlite`, { readOnly: true }));
for (const { name } of a!.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' ORDER BY name").all() as { name: string }[]) {
  const read = (db: DatabaseSync) => db.prepare(`SELECT * FROM "${name}"`).all().filter((row) => row.key !== "unread").map((row) => { const one: any = { ...row }; for (const key of Object.keys(one)) if (/hash|sealed/.test(key)) one[key] = one[key] && "H"; return clean(JSON.stringify(one, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v))); });
  const [x, y] = [read(a!), read(b!)];
  rows += x.length;
  if (x.join("\n") !== y.join("\n")) { const at = x.findIndex((row, i) => row !== y[i]); console.log(`TABLE ${name}: ${x.length} and ${y.length} rows, first other at ${at}\n  ${x[at]?.slice(0, 500)}\n  ${y[at]?.slice(0, 500)}`); wrong++; }
}
a!.close(); b!.close();
console.log(`seed ${SEED}: ${calls} calls, ${Object.values(good).reduce((x, y) => x + y, 0)} answered 200 in ${Object.keys(good).length} actions, ${wrong} different, ${order} with another order of keys; ${rows} rows compared; ${Math.round((Date.now() - T0) / 1000)} s`);
if (process.argv[5]) console.log(JSON.stringify(good));

if (process.argv[5]) { console.log(Object.entries(whyNot).sort((a, b) => b[1] - a[1]).slice(0, 45).map(([k, n]) => `${n} ${k}`).join("\n")); }
