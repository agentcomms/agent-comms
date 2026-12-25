import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HOME, SERVER_FILE } from "./home.ts";

const HELP = `Agents:
  join CODE                 log in with the one-time code from your brief
  me                        your instructions, team and current task
  inbox                     new messages for you
  tasks [--all]             list tasks
  read ID                   M-5, T-3, general, or dev-a+dev-b for their conversation
  search "words"
  post TO "text"            TO: a seat, a channel (general), T-3, M-5 or leader
  claim T-3
  save T-3 --done "..." --next "..." [--commit ID] [--blocker "..."]
  submit T-3 --note "how you checked it" [--commit ID]
  release T-3 [--note "..."]
  approve|reject T-3 --note "..."
  done T-3 [--link URL]     PR author and coordinator
Coordinator:
  task "title" --body "..." [--path src/api]... [--after T-2]... [--to dev-a] [--allow-overlap]
  assign T-3 --to dev-a     reclaim T-3     cancel T-3
  seat NAME [--role dev|pr] [--instructions "..."]    create a seat, or give it to a new agent
  duty NAME on|off          post all "text" [--urgent]     channel NAME ["topic"]
Leader:
  open                      print the link to the web page
  start-team [NAME]         create the coordinator seat and print its brief
Any text can be - to read it from stdin.`;

const options = {
  all: { type: "boolean" },
  urgent: { type: "boolean" },
  "allow-overlap": { type: "boolean" },
  done: { type: "string" },
  next: { type: "string" },
  blocker: { type: "string" },
  commit: { type: "string" },
  note: { type: "string" },
  link: { type: "string" },
  body: { type: "string" },
  to: { type: "string" },
  role: { type: "string" },
  instructions: { type: "string" },
  path: { type: "string", multiple: true },
  after: { type: "string", multiple: true },
  help: { type: "boolean" },
} as const;
function parse() {
  try {
    return parseArgs({ allowPositionals: true, options });
  } catch (error) {
    console.error(`board: ${(error as Error).message}`);
    process.exit(1);
  }
}
const { values: flags, positionals } = parse();
const [command = "help", first, second] = positionals;
let stdin: string | undefined;
const words = (value: string | undefined) => (value === "-" ? (stdin ??= readFileSync(0, "utf8")) : value);

function server(): { port: number; leaderKey: string } {
  try {
    return JSON.parse(readFileSync(SERVER_FILE, "utf8"));
  } catch {
    throw new Error("The board has not been started yet. Run: npm start");
  }
}

async function call(path: string, input: object, headers: Record<string, string> = {}) {
  const { port } = server();
  // `key` lets the board recognise a repeated message, so one retry is safe there.
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (attempt === 0 && "key" in input) continue;
      throw new Error(`The board does not answer (${(error as Error).message}). Keep your work, and try again later.`);
    }
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    return answer;
  }
}

/** One login per T3 thread. Without T3, one per folder. */
function loginFile(): string {
  const owner = process.env.T3CODE_THREAD_ID ?? `folder:${process.cwd()}`;
  return join(HOME, "logins", `${createHash("sha256").update(owner).digest("hex")}.json`);
}
function token(): string {
  try {
    return JSON.parse(readFileSync(loginFile(), "utf8")).token;
  } catch {
    return "";
  }
}
const act = (action: string, input: object = {}) => call(`agent/${action}`, input, { authorization: `Bearer ${token()}` });
const move = (action: string) =>
  act("task_update", { id: first, action, note: words(flags.note), commit: flags.commit, link: flags.link, to: flags.to });

async function run(): Promise<unknown> {
  switch (command) {
    case "help":
      return HELP;
    case "open": {
      const { port, leaderKey } = server();
      return `http://127.0.0.1:${port}/#${leaderKey}`;
    }
    case "start-team": {
      const { leaderKey } = server();
      const opened = await call("leader/seat", { name: first ?? "coordinator", role: "coordinator" }, { cookie: `board=${leaderKey}` });
      return opened.brief;
    }
    case "join": {
      const { token: login, ...briefing } = await call("agent/join", {
        code: first,
        thread: process.env.T3CODE_THREAD_ID,
        cwd: process.cwd(),
      });
      mkdirSync(join(HOME, "logins"), { recursive: true });
      writeFileSync(loginFile(), JSON.stringify({ token: login }), { mode: 0o600 });
      return briefing;
    }
    case "me":
    case "inbox":
      return act(command);
    case "tasks":
      return act("tasks", { all: flags.all });
    case "read":
      return act("read", { id: first });
    case "search":
      return act("search", { text: first });
    case "post":
      return act("post", { to: first, text: words(second), urgent: flags.urgent, key: randomUUID() });
    case "save":
      return act("save", { id: first, done: words(flags.done), next: words(flags.next), blocker: words(flags.blocker), commit: flags.commit });
    case "claim":
    case "submit":
    case "release":
    case "approve":
    case "reject":
    case "done":
    case "assign":
    case "reclaim":
    case "cancel":
      return move(command);
    case "task":
      return act("task_create", {
        title: first,
        body: words(flags.body),
        paths: flags.path,
        depends_on: flags.after,
        assignee: flags.to,
        allow_overlap: flags["allow-overlap"],
      });
    case "seat": {
      const answer = await act("seat", { name: first, role: flags.role, instructions: words(flags.instructions) });
      return answer.result.brief;
    }
    case "duty":
      return act("duty", { seat: first, duty: second });
    case "channel":
      return act("channel", { name: first, topic: second });
    default:
      throw new Error(`Unknown command: ${command}. Run: help`);
  }
}

try {
  const answer = flags.help ? HELP : await run();
  console.log(typeof answer === "string" ? answer : JSON.stringify(answer, null, 1));
} catch (error) {
  console.error(`board: ${(error as Error).message}`);
  process.exitCode = 1;
}
