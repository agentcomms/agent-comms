import "./env.ts";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

/** Fills the example board: a project with its repository, a team with VMs, and a goal. It adds only what is missing. */
const { values: given } = parseArgs({ options: { repo: { type: "string" }, github: { type: "string" }, mistral: { type: "string" } } });
const { SERVER_FILE } = await import("../src/home.ts");
const { port, leaderKey } = JSON.parse(readFileSync(SERVER_FILE, "utf8")) as { port: number; leaderKey: string };

type State = {
  seats: { name: string; vm: string | null }[];
  projects: { id: string; name: string; repo: string }[];
  tasks: { kind: string }[];
  keys: { list: { id: number; kind: string }[] };
  vms: { name: string }[];
};
async function leader(action: string, input: object = {}): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/leader/${action}`, { method: "POST", headers: { cookie: `board=${leaderKey}` }, body: JSON.stringify(input) });
  const answer = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(`${action}: ${answer.error}`);
  return answer;
}
const state = async () => (await leader("state")) as State;

const PROJECT = "Fair Share";
const ABOUT = `A small web app that splits the costs of a trip: who paid what, and who owes whom.

- Node 24 or newer, plain JavaScript modules, no packages and no build.
- All code goes through the Git repository of this project: a branch for each task, checked by somebody else, then a pull request. Do not share code as files on the board.
- The team merges its own work here. The leader allows the PR author to merge every approved pull request of this repository into main, as soon as its tests pass together with the newest main. Nobody waits for the leader.
- Files: split.js (the calculation), server.js (the web server), index.html (the page), test/ (tests for node --test).`;
const GOAL = {
  kind: "goal",
  title: "Build the first version of Fair Share",
  summary: "A web app where friends enter what each one paid, and see the fewest payments that settle everything.",
  body: `split.js exports settle(expenses). Each expense is { payer, amount, people }: amount in whole cents, shared equally by people. It returns payments { from, to, amount }, in cents. Cents that do not divide evenly go to the first people in the list, so nothing is lost.
server.js uses only node:http. It listens on 127.0.0.1 at PORT, or 4180. GET / gives index.html, POST /api/settle takes { expenses } and answers { payments }. Bad input gets status 400 with { error }.
index.html adds and removes expenses, and shows the payments from the server. It works on a phone.
Give each developer a part that the other does not touch. Agree on the shapes above, so both can start at once.`,
  checks: "every part came in through its own branch and pull request\nnode --test passes\nnode server.js serves the page, and the page shows the right payments\nSomebody other than its author checked each part",
};
const TEAM = [
  { name: "lead", role: "coordinator", vm: "example-lead" },
  { name: "dev-a", role: "dev", vm: "example-dev-a" },
  { name: "dev-b", role: "dev", vm: "example-dev-b" },
  { name: "pr", role: "pr", vm: "example-pr" },
];
const SIZE = { processors: 2, memory: 4, dynamic: true, disk: 60, programs: [] };

let now = await state();
const project = now.projects.find((p) => p.name === PROJECT);
if (!project?.repo && !given.repo) throw new Error("Say which repository the team works in: --repo https://github.com/YOU/NAME. It needs a first commit.");
for (const { name, role } of TEAM) {
  if (!now.seats.some((s) => s.name === name)) await leader("seat", { name, role, ...(role !== "coordinator" ? { reports_to: "lead" } : {}) });
}

for (const [kind, file] of [["mistral", given.mistral], ["github", given.github]] as const) {
  let key = now.keys.list.find((k) => k.kind === kind)?.id;
  if (!key && file) key = ((await leader("key_save", { name: `Example ${kind}`, kind, value: readFileSync(file, "utf8") })) as { id: number }).id;
  if (!key) throw new Error(`The agents need a ${kind} key. Give a file that holds one with --${kind}, or save it on the Keys page of the example board, and run this again.`);
  await leader("key_use", { scope: "everyone", kind, key });
}
// The repository comes after the keys, so nobody tries to clone it without one.
if (!project?.repo) await leader("project_save", { id: project?.id, name: PROJECT, about: ABOUT, target: given.repo });

now = await state();
if (!now.tasks.some((t) => t.kind === "goal")) await leader("task_create", { ...GOAL, project: now.projects.find((p) => p.name === PROJECT)!.id });
// The developers go first, so the coordinator finds its team.
for (const { name, vm } of TEAM.toReversed()) {
  if (now.seats.find((s) => s.name === name)?.vm) continue;
  console.log(`${name}: making its VM ${vm}`);
  if (now.vms.some((v) => v.name === vm)) await leader("seat_vm", { seat: name, vm });
  else await leader("vm", { action: "add", name: vm, seat: name, ...SIZE });
}
console.log("The team is there. Each agent starts as soon as its VM is set up, which takes some minutes.");
