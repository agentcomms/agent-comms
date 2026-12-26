import "./env.ts";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

/** Gives the example board one brief, as the leader would on its page. The coordinator does the rest: the plan, the team and its VMs. */
const { values: given } = parseArgs({ options: {
  name: { type: "string" }, brief: { type: "string" }, size: { type: "string", default: "normal" }, repo: { type: "string" },
  github: { type: "string" }, mistral: { type: "string" },
} });
const { SERVER_FILE } = await import("../src/home.ts");
const { port, leaderKey } = JSON.parse(readFileSync(SERVER_FILE, "utf8")) as { port: number; leaderKey: string };

type State = {
  seats: { name: string; role: string; vm: string | null }[];
  projects: { id: string; name: string }[];
  keys: { list: { id: number; kind: string }[] };
};
async function leader(action: string, input: object = {}): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/leader/${action}`, { method: "POST", headers: { cookie: `board=${leaderKey}` }, body: JSON.stringify(input) });
  const answer = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(`${action}: ${answer.error}`);
  return answer;
}
const state = async () => (await leader("state")) as State;

const { name, brief, repo } = given;
if (!name || !brief || !repo) throw new Error('Say what you want: --name "Brick Racer" --brief "make a browser car game" --repo https://github.com/YOU/NAME [--size quick|normal|thorough]. The repository needs a first commit.');
const now = await state();
let lead = now.seats.find((s) => s.role === "coordinator");
if (!lead) {
  await leader("seat", { name: "lead", role: "coordinator" });
  lead = { name: "lead", role: "coordinator", vm: null };
}
for (const [kind, file] of [["mistral", given.mistral], ["github", given.github]] as const) {
  let key = now.keys.list.find((k) => k.kind === kind)?.id;
  if (key) continue;
  if (!file) throw new Error(`The agents need a ${kind} key. Give a file that holds one with --${kind}, or save it on the Keys page of the example board, and run this again.`);
  key = ((await leader("key_save", { name: `Example ${kind}`, kind, value: readFileSync(file, "utf8") })) as { id: number }).id;
  await leader("key_use", { scope: "everyone", kind, key });
}
const { id: project } = (now.projects.find((p) => p.name === name) ?? (await leader("project_save", { name, about: brief, target: repo }))) as { id: string };
await leader("task_create", { kind: "goal", title: name, body: brief, scale: given.size, ask: true, project });
if (!lead.vm) await leader("vm", { action: "add", seat: lead.name });
console.log(`${lead.name} has the brief. Follow it on the page of the board.`);
