import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HOME, SERVER_FILE } from "./home.ts";
import { findLeaks, leakList } from "./leaks.ts";
import { countLooks, endLooks } from "./look.ts";
import { boardWords, clone, deadLinks, fitsMain, mergePull, openPull, push, pushed, sayOnPull, unloaded } from "./repo.ts";
import { holding, noteSaved, prepare, store } from "./sync.ts";

const HELP = `Agents:
  join CODE                 log in with the one-time code from your brief
  me                        your instructions, team and current task
  inbox                     new messages for you
  tasks [--all]             list tasks
  tasks --finished ["words"]    what is finished or closed, and why; look here before you plan or start something
  projects                  list the projects, with their repository and what they are about
  read ID                   M-5, T-3, general, or dev-a+dev-b for their conversation
  search "words"
  post TO "text"            TO: a seat, a channel (general), T-3, M-5 or leader
  reply LINK "text"         ask to answer on an issue or a pull request on GitHub; it is sent after the leader's yes. Never answer there in another way
  claim T-3
  clone T-3                 get the repository of this task, in ~/src/PROJECT
  push T-3                  send the branch you are on to the repository of this task; you may always do that
  merge T-3                 a reviewer approved it: merges its pull request and finishes the task
  save T-3 --done "..." --next "..." [--branch NAME] [--commit ID] [--blocker "..."]
  note "text"               add a dated line to your own history on the board
  step T-3 "add wheels"...  add small steps to your own task
  tick S-4... [--undo]      tick steps off, or open them again. Also with save: --tick S-4
  submit T-3 --note "how you checked it" --tests "which came with it, or none: why" --seen "what you saw of it from close by, or nothing" --odd "what looked odd, or was not tried" --decided "What they see there. What did you choose yourself? | your choice"... [--branch NAME --commit ID]
                            push the branch first; --no-code if there is none. It opens the pull request. --decided: what the leader would notice and nobody asked for, or: nothing
  question T-3 "You shoot for a while with the gun. Does it run out of ammo? | Yes, after 12 shots"
                            the leader did not say it, and would notice it. It is listed in the goal, and you go on with your choice. Nobody is asked. Only the coordinator asks the leader, and only for what nobody else can give: --needs account|key|money|permission --looked "what the brief and the answers say about it", with --holds T-9 for a task that cannot start before, and --publish T-8 for each approved task that a yes puts online. --instead "old question": say it in other words
  trouble "what, where, how often, and what you think causes it"   what gets in your way again and again, in #trouble
     [--same M-12]          somebody wrote it there already, and you meet it too: write where
  question T-1 --told "their words"   the leader told you to stop asking, in these words: your open questions become choices of the team. Change those that do not fit what the leader wrote
  take T-3 --note "why"     take back what you handed in, before you change it. The reviewer stops, and you hand it in again.
                            Only who has a task changes its branch: the board refuses the push of anybody else
  done T-3 --note "what you found, and where it is"    your task needed no code: it was there already, the fault does not show any more, or it asked for a report
  release T-3 [--note "..."]    give it back unfinished: somebody else gets it
  need T-3 "what" [--note "where it is"]   something must be there first, such as a merged pull request; with --note it is there already
  need T-3 ["what"] --link URL [--until merged|rejected|failed|decided]
                            the board watches this pull request or issue on GitHub, and wakes you when it gets there.
                            rejected: closed without a merge, or marked as invalid. failed: also when its checks fail
  met N-1 --note "where you saw it"        it is there now [--undo]. Also for the reviewer of the task, and for whoever it waits for
  block T-3 --as decision --note "the question"      someone must decide
  block T-3 --as problem --note "what does not work"
  unblock T-3 [--note "..."]
  approve|reject T-3 --note "..."
  setup U-1 --done "the name and version, and where it is"     when the board asked you to set something up in your VM; or --failed "why, or your question"
Shared files:
  files                     list them
  pull [T-3|PATH]           copy everyone's files, those of your task and its project and those that its messages name into ~/src/.board/, and update what is there
  put FILE [PATH]           share a file; without PATH it goes to your own folder on the board
                            projects/NAME/... is shared by everyone who works on that project
  attach T-3 PATH [--undo]  give a shared file or folder to a task
Reviewer (checks what is handed in; reject sends it back):
  approve T-3 --note "what you checked, the worst you found, and what you did not try"
                                 it is good. The board then says who merges it
     [--fixed "what you changed"]    when the board says that you repair it yourself: after you pushed that to its branch
  issue T-3 "title" --summary "for the leader, in plain words" --body "what, where, and what you would do" [--path src/api]... [--ask "the question"] [--outside]
                                 you noticed something wider than the work you review. It becomes a task. --ask: somebody has to decide first. --outside: the goal is not about it, so the leader decides whether anybody does it
  pr T-3 --link URL --note "..."  the same, for a pull request to the repository of somebody else, which you open
     [--changes "what is new, and what to try"] [--preview URL]    when the leader decides about going online
     [--compared "for each thing that was asked, what you saw"]    for the last task of a goal, or the test of a release
     [--not-secret "what it is"]    also for push and submit: what looked like a key or a password is none
  done T-3 [--note "what you checked"]    it is merged, or has no code
Coordinator:
  ask T-1 --question "What is open? | what you would choose"...    before you plan a goal: all questions at once, at most 5.
                            After the answers: ask what they leave open, or --none "how you understood them"
                            --leaves-out "..."    each thing the leader asked for that your plan leaves out or limits, or: nothing. Also later, when that changes
  task "title" --summary "for the leader, in plain words" --body "details for the agents"
       [--goal T-1 | --project P-1] [--check "done when..."] [--step "..."]... [--path src/api]...
       [--attach PATH]... [--after T-2]... [--to dev-a] [--allow-overlap] [--anyway]
       [--after all]       the last task of a goal: it waits for all others of it, also for those you make later
       [--repo LINK]       its repository, if not that of the goal or project
       [--shared "police and weapons"]    tasks that need the code of each other share this branch. When the last one is in it, the board makes the task that brings it into the main branch
       [--upstream LINK]   where pull requests go, if the repository is a fork
       [--versioning]      it makes the app show its version and build. The board adds how
       [--testing]         it makes GitHub run the tests for every pull request. The board adds how
       [--for hard|3d|KIND --why "..."]    when it is more than ordinary coding. Your instructions list the kinds
  edit T-3 [--title "..."] [--summary "..."] [--body "..."] [--check "..."] [--goal T-1] [--path ...]... [--after ...]... [--repo LINK] [--shared "..." | --shared none] [--upstream LINK] [--for KIND --why "..." | --for none]
  project P-1 [--about "..."] [--repo LINK] [--upstream LINK]    fill in a project, such as its new repository
  milestone P-1 0.2 --holds "police in the streets" [--holds "..."]... [--last T-3]
                            what the leader finds new in this version. --last: the task that finishes it also sets the number.
                            A project of several apps: milestone P-1 "snake 0.2" [--undo to drop it]
  milestone P-1 none --why "..."    it needs no version
  test-release P-1 0.2 [--to NAME] [--instead T-3]   somebody uses all of a finished version as the leader would. Takes long, one at a time.
                                     Instead of T-3, if that only tries the whole
  testing P-1 none --why "..."      no task has to make GitHub run its tests
  submit T-1 --note "how to open it, and what it does" --short "what is missing or different from what the leader asked, and what stays odd"
                            tell the leader that a goal is reached; only the leader closes goals
  report complete "..."     pass the work back to the leader: all of it is finished
  report blocked "..."      or nobody can go on with anything: what stops it, and what you need
  report waiting "..."      or there is new work only after something: what. The board wakes you when it happens
                            While a developer has nothing to do, blocked and waiting need --looked "where you looked for other work, and why none can start"
  done T-3 --note "..."     close a task you created
  close T-3 --as already-done --note "where you saw it"    nobody has to work on it; or --as not-possible, or --as not-needed
  reopen T-3                a task that was closed that way
  assign T-3 --to dev-a     reclaim T-3
  seat NAME [--role ROLE] [--programs browser,ffmpeg] [--instructions "..."]    take on a member. The board makes its VM and starts it.
                            for a member that you have: give it another role. It keeps its conversation
                            Programs: browser (to try web pages), docker, postgres, go, java, rust, dotnet, python:3.13 or any Ubuntu package.
                            For a member that is there already: a new agent takes its place
  role "level designer" --like dev|reviewer --instructions "what it does besides"    make a role for this goal, or change one you made
  roles                     list the roles
  check NAME                whether a member is alive, and what it does; the board reminds you to look again
  restart NAME              restart the program of a member that hangs; its conversation goes on
  new-vm NAME --note "why"  give a member a clean VM: after it saved, or when it hangs and a restart did not help
  duty NAME on|off          post all "text" [--urgent]     channel NAME ["topic"]
Leader:
  open                      print the link to the web page
  pause                     let everyone save and stop; nothing new starts until: continue
  stop [--now]              the same, then stop the board. The next start goes on where they were
  start-team [NAME]         create the coordinator seat and print its brief
  version                   which version this is, and whether a newer one is out
  update [--now]            let everyone save and stop, take the newest version and start again. If it does not start, the old one comes back
  service on|off            Linux: start the board with the PC, or no longer
Any text can be - to read it from stdin.`;

const options = {
  all: { type: "boolean" },
  urgent: { type: "boolean" },
  "allow-overlap": { type: "boolean" },
  finished: { type: "boolean" },
  anyway: { type: "boolean" },
  "no-code": { type: "boolean" },
  done: { type: "string" },
  failed: { type: "string" },
  next: { type: "string" },
  blocker: { type: "string" },
  commit: { type: "string" },
  note: { type: "string" },
  looked: { type: "string" },
  odd: { type: "string" },
  decided: { type: "string", multiple: true },
  holds: { type: "string", multiple: true },
  needs: { type: "string" },
  told: { type: "string" },
  instead: { type: "string" },
  short: { type: "string" },
  none: { type: "string" },
  "leaves-out": { type: "string", multiple: true },
  compared: { type: "string" },
  question: { type: "string", multiple: true },
  link: { type: "string" },
  until: { type: "string" },
  body: { type: "string" },
  summary: { type: "string" },
  to: { type: "string" },
  role: { type: "string" },
  like: { type: "string" },
  under: { type: "string" },
  programs: { type: "string" },
  as: { type: "string" },
  instructions: { type: "string" },
  branch: { type: "string" },
  goal: { type: "string" },
  project: { type: "string" },
  about: { type: "string" },
  repo: { type: "string" },
  shared: { type: "string" },
  for: { type: "string" },
  why: { type: "string" },
  upstream: { type: "string" },
  check: { type: "string" },
  title: { type: "string" },
  preview: { type: "string" },
  changes: { type: "string" },
  "not-secret": { type: "string" },
  undo: { type: "boolean" },
  step: { type: "string", multiple: true },
  tick: { type: "string", multiple: true },
  attach: { type: "string", multiple: true },
  path: { type: "string", multiple: true },
  after: { type: "string", multiple: true },
  now: { type: "boolean" },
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

async function call(path: string, input: object, headers: Record<string, string> = {}, wait = 15_000) {
  const { port } = server();
  // `key` lets the board recognise a repeated message, so one retry is safe there.
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(wait),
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

/** One login per VM. Outside a VM, one per folder. */
function loginFile(): string {
  const owner = process.env.AGENT_COMMS_THREAD ?? `folder:${process.cwd()}`;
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
/** What the team makes must not speak of the board: whoever gets it does not know what T-3 is. */
function standsAlone(base: string | null): void {
  let added: string;
  try {
    const from = execFileSync("git", ["merge-base", "HEAD", `origin/${base ?? "HEAD"}`], { encoding: "utf8", stdio: "pipe" }).trim();
    // A project that already speaks of the board is about the board.
    if (spawnSync("git", ["grep", "-qi", "agent-comms", from]).status === 0) return;
    added = execFileSync("git", ["diff", "--unified=0", from, "HEAD"], { encoding: "utf8", stdio: "pipe", maxBuffer: 50_000_000 });
  } catch {
    return; // Not in the clone. The reviewer looks too.
  }
  const found = boardWords(added);
  if (found.length) throw new Error(`What you made must stand on its own, but it names this board or its tasks:\n${found.slice(0, 8).join("\n")}\nSay what the code does and why, without them. Commit, push, and hand in again. If these words belong there, add --anyway.`);
}
/** A part that no page loads is finished for nobody. */
function isLoaded(base: string | null): void {
  const run = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe", maxBuffer: 50_000_000 }).trim();
  let missing: string[];
  try {
    const added = run("diff", "--name-only", "--diff-filter=A", run("merge-base", "HEAD", `origin/${base ?? "HEAD"}`), "HEAD").split("\n");
    const home = run("rev-parse", "--show-toplevel");
    const files = run("ls-files", "--full-name", home).split("\n").filter((path) => /\.(html|[mc]?[jt]sx?|css|vue|svelte|json)$/.test(path));
    missing = unloaded(added, files.map((path) => join(home, path)).flatMap((file, i) => (existsSync(file) && statSync(file).size < 2_000_000 ? [{ path: files[i]!, text: readFileSync(file, "utf8") }] : [])));
  } catch {
    return; // Not in the clone. The reviewer looks too.
  }
  if (missing.length) throw new Error(`Nothing loads ${missing.slice(0, 8).join(", ")}, so nobody would see it in the real page. Loading it belongs to your task, also when the page is a file that others change or the task names only other files. Add it, try the real page, commit, push, and hand in again. If you know that something else loads it, add --anyway.`);
}
/** A key that was pushed once must be replaced, so this looks before it leaves the VM. */
function holdsNoKeys(base: string | null): void {
  let added: string;
  try {
    added = execFileSync("git", ["log", "-p", "--no-color", "--no-ext-diff", "--format=commit %H%n%B", `origin/${base ?? "HEAD"}..HEAD`], { encoding: "utf8", stdio: "pipe", maxBuffer: 200_000_000 });
  } catch {
    return; // Such as a new repository without a main branch. The board looks again when it is handed in.
  }
  const found = findLeaks(added);
  if (found.length) throw new Error(`Not pushed. Your commits hold ${leakList(found)}. Take it out of every commit that holds it, not only the last one, and push again. If you looked and it is no secret, add --not-secret "what it is".`);
}
const move = (action: string) =>
  act("task_update", { id: first, action, note: words(flags.note), commit: flags.commit, branch: flags.branch, link: flags.link, to: flags.to, as: flags.as, preview: flags.preview, changes: words(flags.changes), compared: words(flags.compared), not_secret: words(flags["not-secret"]) });

async function stop(within = Infinity): Promise<string> {
  const cookie = `board=${server().leaderKey}`;
  const { working } = await call("leader/shut_down", { now: flags.now }, { cookie });
  // A service has only so long to stop. What an agent did not save by then is still in its VM.
  const until = Date.now() + within * 1000;
  if (working.length && !flags.now) console.log(`Waiting until ${working.join(", ")} can stop. At once: stop --now`);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const state = await call("leader/state", {}, { cookie }).catch(() => null);
    if (!state) return "The board has stopped.";
    if (Date.now() > until) await call("leader/shut_down", { now: true }, { cookie }).catch(() => {});
    if (!flags.now && !state.paused) return "Somebody pressed Continue, so the board stays on.";
  }
}

async function run(): Promise<unknown> {
  switch (command) {
    case "help":
      return HELP;
    case "open": {
      const { port, leaderKey } = server();
      return `http://127.0.0.1:${port}/#${leaderKey}`;
    }
    case "pause":
    case "continue": {
      const { working } = await call(`leader/${command}`, {}, { cookie: `board=${server().leaderKey}` });
      return command === "continue" ? "Work goes on." : working.length ? `Paused. These still finish what they are on: ${working.join(", ")}.` : "Paused.";
    }
    case "stop":
      return stop();
    case "version": {
      const { version } = await import("./release.ts");
      const cookie = () => ({ cookie: `board=${server().leaderKey}` });
      const { release } = await Promise.resolve().then(() => call("leader/state", {}, cookie())).catch(() => ({}));
      const newest = release?.newer?.[0]?.version;
      return [`agent-comms ${version()}`, release && release.version !== version() ? `Version ${release.version} still runs. Restart the board to use this one.` : "", newest ? `Version ${newest} is out. To take it: node src/cli.ts update` : ""].filter(Boolean).join("\n");
    }
    case "update": {
      const headers = { cookie: `board=${server().leaderKey}` };
      const state = () => call("leader/state", {}, headers).catch(() => null);
      if (!(await state())) throw new Error("The board does not run. Start it first, then update.");
      const { from, to, working } = await call("leader/update", { now: flags.now }, headers, 10 * 60_000);
      console.log(working.length && !flags.now ? `Waiting until ${working.join(", ")} can stop. Then ${to} takes the place of ${from}.` : `${to} takes the place of ${from} now.`);
      for (let gone = 0; gone < 600; ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const now = await state();
        if (!now) { gone++; continue; }
        const { last, version } = now.release ?? {};
        if (last?.to === to && last.failed) throw new Error(`Version ${from} is back, with its data, because ${to} did not work. ${last.failed}`);
        if (version === to) {
          // One that stops at once is taken back.
          await new Promise((resolve) => setTimeout(resolve, 7000));
          if ((await state())?.release?.version === to) return `Version ${to} runs.`;
        } else if (!gone && !now.paused && !flags.now) return "Somebody pressed Continue, so nothing was updated.";
      }
      throw new Error("The board did not come back. Look in its log.");
    }
    case "service": {
      const { service } = await import("./service.ts");
      return service(first, stop);
    }
    case "start-team": {
      const { leaderKey } = server();
      const opened = await call("leader/seat", { name: first ?? "coordinator", role: "coordinator" }, { cookie: `board=${leaderKey}` });
      return opened.brief;
    }
    case "join": {
      const { token: login, ...briefing } = await call("agent/join", {
        code: first,
        thread: process.env.AGENT_COMMS_THREAD,
        cwd: process.cwd(),
        machine: `${hostname()} (${process.platform === "win32" ? "Windows" : process.platform})`,
      });
      mkdirSync(join(HOME, "logins"), { recursive: true });
      writeFileSync(loginFile(), JSON.stringify({ token: login }), { mode: 0o600 });
      return briefing;
    }
    case "me":
    case "inbox":
      return act(command);
    case "tasks":
      return flags.finished ? act("finished", { text: [first, second].filter(Boolean).join(" ") }) : act("tasks", { all: flags.all });
    case "read":
      return act("read", { id: first });
    case "search":
      return act("search", { text: first });
    case "post":
      return act("post", { to: first, text: words(second), urgent: flags.urgent, key: randomUUID() });
    case "save":
      if (first) countLooks(first);
      return act("save", { id: first, done: words(flags.done), next: words(flags.next), blocker: words(flags.blocker), branch: flags.branch, commit: flags.commit });
    case "report":
      return act("report", { as: first, note: words(second), looked: words(flags.looked) });
    case "setup":
      return act("setup", { id: first, done: words(flags.done), failed: words(flags.failed) });
    case "note":
      return act("note", { text: words(first) });
    case "submit": {
      const { task } = (await act("read", { id: first })).result;
      if (task?.kind === "goal" && !flags.anyway) {
        const dead = await deadLinks(`${task.body}\n${words(flags.note) ?? ""}`);
        if (dead.length) throw new Error(`The leader cannot open this yet:\n${dead.join("\n")}\nA branch or an open pull request is not online. Make it work, open each link yourself, then hand it in. A page can need a few minutes after a merge. If a link is not meant to open, add --anyway.`);
      }
      const branch = flags.branch ?? task?.branch ?? (task?.target?.upstream ? null : task?.work_branch);
      // The board cannot look into a private repository, but the agent that hands in can.
      const commit = task?.target && branch && !flags["no-code"] ? await pushed(task.target.repo, branch, flags.commit) : null;
      if (commit && !flags.anyway) {
        standsAlone(task.target.branch);
        isLoaded(task.target.branch);
      }
      const link = commit ? await openPull(task.target, branch, task.title, words(flags.note) ?? "").catch((error: Error) => { console.error(`The pull request could not be opened, and is made when you merge: ${error.message.slice(0, 300)}`); return null; }) : null;
      if (link) await fitsMain(link, first!);
      const handed = await act("task_update", { id: first, action: "submit", short: words(flags.short), note: words(flags.note), commit: commit ?? flags.commit, branch: commit ? branch : flags.branch, link: link ?? undefined, pushed: commit !== null, no_code: flags["no-code"], odd: words(flags.odd), decided: flags.decided, not_secret: words(flags["not-secret"]) });
      endLooks();
      return handed;
    }
    case "ask":
      return act("ask", { id: first, questions: flags.question, none: words(flags.none), leaves: flags["leaves-out"] });
    case "claim": {
      const claimed = await move(command);
      countLooks(first!, true);
      return claimed;
    }
    case "release":
    case "block":
    case "unblock":
    case "done":
    case "assign":
    case "take":
    case "reclaim":
    case "cancel":
    case "close":
    case "reopen":
      return move(command);
    case "reject": {
      const answer = await move(command);
      const { link } = (await act("read", { id: first })).result.task;
      if (link && flags.note) await sayOnPull(link, false, words(flags.note)!);
      return answer;
    }
    case "merge": {
      const { task } = (await act("read", { id: first })).result;
      if (task?.status !== "approved") throw new Error(`${first} is ${task?.status ?? "no task"}. It is merged after a reviewer approved it.`);
      if (task.to_publish) throw new Error("The leader decides when this goes online, and has not said yes. The board tells you.");
      const link = task.link ?? await openPull(task.target, task.branch, task.title, task.summary ?? "");
      if (!link) throw new Error(`Nothing to merge was found for ${first}. Give its pull request to the reviewer.`);
      await mergePull(link, first!);
      return act("task_update", { id: first, action: "done", link, note: words(flags.note) });
    }
    case "approve":
    case "pr": {
      const dead = flags.preview ? await deadLinks(flags.preview) : [];
      if (dead.length && !flags.anyway) throw new Error(`The leader cannot open this preview yet:\n${dead.join("\n")}\nIt can need a few minutes. Open it yourself, then run this again. If it opens only for the leader, add --anyway.`);
      const answer = await move(command);
      const { link } = command === "approve" ? (await act("read", { id: first })).result.task : { link: null };
      if (link) await sayOnPull(link, true, words(flags.note) ?? "");
      return answer;
    }
    case "task":
      return act("task_create", {
        title: first,
        summary: words(flags.summary),
        body: words(flags.body),
        goal: flags.goal, project: flags.project,
        target: flags.repo, shared: words(flags.shared),
        upstream: flags.upstream,
        work: flags.for, work_why: words(flags.why),
        checks: words(flags.check),
        steps: flags.step,
        attach: flags.attach,
        paths: flags.path,
        depends_on: flags.after,
        assignee: flags.to,
        allow_overlap: flags["allow-overlap"],
        anyway: flags.anyway,
      });
    case "edit":
      return act("task_edit", {
        id: first,
        title: flags.title,
        summary: words(flags.summary),
        body: words(flags.body),
        checks: words(flags.check),
        goal: flags.goal, project: flags.project,
        target: flags.repo, shared: words(flags.shared),
        upstream: flags.upstream,
        work: flags.for, work_why: words(flags.why),
        paths: flags.path,
        depends_on: flags.after, anyway: flags.anyway,
      });
    case "clone": {
      const { result, notice } = await act("read", { id: first });
      const target = result.task?.target;
      if (!target) throw new Error("This task has no repository. Ask the coordinator which one to use.");
      const place = await clone(target, (await act("me")).result.seat, undefined, result.task.project?.files?.split("/")[1]);
      const into = target.upstream ?? target;
      const next = target.upstream
        ? "This is a fork. Start your branches from the upstream remote, so they hold its latest work, and push them to origin."
        : `Make your branch from the newest ${into.branch ? `${into.branch}, which other tasks share` : "main branch"}: git switch -c ${result.task.work_branch} origin/${into.branch ?? "HEAD"}. If it is there already: git switch ${result.task.work_branch}`;
      return { ...place, next, pull_requests_go_into: `${into.repo}, ${into.branch ?? "the default branch"}`, notice };
    }
    case "push": {
      const { task } = (await act("read", { id: first })).result;
      if (!task?.target) throw new Error("This task has no repository. Ask the coordinator which one to use.");
      if (!flags["not-secret"]) holdsNoKeys(task.target.branch);
      return push(task.target, process.cwd(), flags.branch ?? (task.target.upstream ? undefined : task.work_branch ?? undefined));
    }
    case "question":
      if (flags.told) return act("stop_asking", { id: first, told: words(flags.told) });
      return act("raise", { id: first, questions: second ? [second] : flags.question, holds: flags.holds, needs: flags.needs, looked: words(flags.looked), instead: words(flags.instead) });
    case "step":
      return act("step", { id: first, title: second });
    case "need":
      return act("need", { id: first, title: second, met: words(flags.note), link: flags.link, until: flags.until });
    case "met":
      return act("met", { id: first, note: words(flags.note), done: !flags.undo });
    case "tick":
      return act("tick", { id: first, done: !flags.undo });
    case "project":
      return act("project_save", { id: first, about: words(flags.about), target: flags.repo, upstream: flags.upstream });
    case "projects":
    case "roles":
    case "files":
      return act(command);
    case "attach":
      return act("attach", { id: first, path: second, remove: flags.undo });
    case "pull": {
      const { result, notice } = await act("pull", { what: first, have: holding() });
      return { ...store(result.files), notice };
    }
    case "put": {
      if (!first) throw new Error("Which file? put FILE [PATH]");
      const { path, base, base64 } = prepare(first, second);
      const { result, notice } = await act("file_save", { path, base64, base: base(path.startsWith("~/") ? (await act("me")).result.seat : "") });
      noteSaved(result.path, result.version, first);
      return { ...result, notice };
    }
    case "seat": {
      const answer = await act("seat", { name: first, role: flags.role, reports_to: flags.under, instructions: words(flags.instructions), programs: flags.programs?.split(",").map((p) => p.trim()).filter(Boolean) });
      return answer.result.brief;
    }
    case "role": {
      const { result } = await act("role_make", { name: first, like: flags.like, text: words(flags.instructions) });
      return `The role ${result.name} is there. Give it to somebody: seat NAME --role "${result.name}"`;
    }
    case "new-vm":
      return act("new_vm", { seat: first, note: words(flags.note) });
    case "check":
    case "restart":
      return act(command, { seat: first });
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
