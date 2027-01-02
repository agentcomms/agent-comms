// Says in plain words what an agent ran. Free of the page, so the tests can run it.

/** What the board's own command does. $1 is its first word after the action. */
const BOARD = {
  join: "Joined the board", me: "Read its instructions", inbox: "Checked its messages", tasks: "Looked at the tasks", projects: "Looked at the projects", roles: "Looked at the roles",
  files: "Looked at the shared files", pull: "Got the shared files", put: "Shared a file", read: "Read $1", search: "Searched the board", post: "Wrote to $1", note: "Added to its history",
  save: "Saved its progress on $1", claim: "Started $1", release: "Gave back $1", submit: "Handed in $1", block: "Blocked $1", unblock: "Unblocked $1", approve: "Approved $1", reject: "Asked for changes to $1",
  task: "Created a task", edit: "Changed $1", assign: "Gave out $1", take: "Took $1 out of review", reclaim: "Took back $1", done: "Marked $1 as done", cancel: "Cancelled $1", close: "Closed $1", reopen: "Opened $1 again", step: "Added a step to $1", tick: "Ticked off a step",
  attach: "Gave a file to $1", project: "Changed project $1", clone: "Copied the repository of $1", pr: "Added the pull request of $1", seat: "Set up the agent $1", check: "Looked at how $1 is doing",
  restart: "Restarted $1", "new-vm": "Gave $1 a clean VM", help: "Read the help",
};
const GIT = { clone: "Copied a repository", fetch: "Got the latest code", pull: "Got the latest code", push: "Pushed its code", commit: "Committed its changes", add: "Prepared its changes", status: "Checked its changes", diff: "Looked at the changes",
  log: "Looked at the code's history", show: "Looked at a commit", checkout: "Switched branch", switch: "Switched branch", branch: "Looked at the branches", merge: "Merged a branch", rebase: "Moved its changes onto newer code", "ls-remote": "Checked a repository on GitHub" };
const TOOLS = {
  cat: "Read a file", head: "Read a file", tail: "Read a file", less: "Read a file", sed: "Read or changed a file", ls: "Looked at a folder", tree: "Looked at a folder", find: "Looked for files", fd: "Looked for files",
  grep: "Searched in files", rg: "Searched in files", jq: "Looked through a result", wc: "Counted lines", sleep: "Waited $1 seconds", curl: "Opened a web address", wget: "Downloaded a file", mkdir: "Made a folder", rm: "Deleted files",
  cp: "Copied files", mv: "Moved files", pytest: "Ran the tests", make: "Built the project", lake: "Ran a Lean check", lean: "Ran a Lean check", ps: "Looked at what is running",
};
const INSTALLS = /^(?:(?:pip3?|uv|npm|pnpm|yarn|apt|apt-get|cargo|brew)\b.*\b(?:install|add|sync|ci)\b)/;
const QUIET = new Set(["cd", "echo", "export", "set", "true", "source", "test", "[", "pwd", "sudo", "printf", "then", "fi", "do", "done", "else"]);

/** Cuts a shell line into its commands, but not inside quotes. */
function pieces(line) {
  const found = [""];
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && quote !== "'") found[found.length - 1] += c + (line[++i] ?? "");
    else if (quote ? c === quote : c === "'" || c === '"') { quote = quote ? "" : c; found[found.length - 1] += c; }
    else if (!quote && /[;\n|&]/.test(c)) found.push("");
    else found[found.length - 1] += c;
  }
  return found.map((part) => part.trim()).filter(Boolean);
}
function say(piece) {
  const words = piece.replace(/^(?:\w+=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, "").replace(/^(?:sudo|time|nohup)\s+/, "").split(/\s+/);
  const tool = words[0].split("/").at(-1);
  if (/^\w+=/.test(words[0]) || QUIET.has(tool) || !/^[\w.-]+$/.test(tool)) return null;
  const fill = (text, word) => text.replace("$1", (word ?? "").replace(/^["'@]+|["']+$/g, "").replace(/^leader$/, "you") || "it");
  if (tool === "board") return BOARD[words[1]] ? fill(BOARD[words[1]], words[2]) : "Used the board";
  if (tool === "git") return GIT[words.slice(1).find((w) => GIT[w])] ?? "Used Git";
  if (tool === "gh") return words[1] === "pr" ? "Worked with pull requests on GitHub" : "Used GitHub";
  if (INSTALLS.test(words.join(" "))) return "Installed packages";
  if (/^(npm|pnpm|yarn|cargo|go|uv)$/.test(tool) && words.some((w) => /^test/.test(w))) return "Ran the tests";
  return TOOLS[tool] ? fill(TOOLS[tool], words[1]) : `Ran ${tool}`;
}
/** Turns what Vibe calls a tool call into a sentence, and gives the exact command beside it. */
export function describe(title) {
  // Vibe names a command that runs in the background "Starting ...", and "Starting NAME" is a helper of the agent.
  const shell = /^bash: ?([\s\S]*)$/.exec(title) ?? /^Starting (\S+\s[\s\S]*)$/.exec(title) ?? /^(board\s[\s\S]*)$/.exec(title);
  if (!shell) return { words: title.replace(/^(Read|Write|Edit): (?=\S)/, (_, did) => ({ Read: "Reading ", Write: "Writing ", Edit: "Editing " })[did]).replace(/^(\w+ing) \S+\/([^/\s]+\/[^/\s]+)$/, "$1 $2").replace(/^Reading /, "Read ").replace(/^Editing /, "Changed ").replace(/^Writing (\d+) todos?$/, "Updated its to-do list").replace(/^Writing /, "Wrote ") || "Used a tool", command: "" };
  const command = shell[1].trim();
  // A long text that is handed to a command says nothing about what it does.
  const bare = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n\s*\2\b|$)/g, "$3");
  const said = [...new Set(pieces(bare).map(say).filter(Boolean))];
  // What comes after a pipe only shapes the result of what came before.
  const main = said.length > 1 ? said.filter((words) => words !== TOOLS.jq && words !== TOOLS.wc) : said;
  const [first, ...rest] = main.length ? main : said;
  const lower = (text) => text[0].toLowerCase() + text.slice(1);
  return { words: !first ? "Ran a script" : rest.length ? `${first}, ${rest.length > 1 ? `and ${rest.length} more things` : `then ${lower(rest[0])}`}` : first, command };
}
/** What a step gave: its words, and the names of the pictures that the agent looked at. */
export function looked(text) {
  const pictures = [];
  return { text: text.replace(/^\[picture ([0-9a-f]{32}\.(?:png|jpg|gif|webp))\]$/gm, (_, name) => (pictures.push(name), "")).trimEnd(), pictures };
}
/** The steps of a plan. One step can have more than one line. */
export const planned = (text) => text.split(/\n(?=\[[x> ]\] )/).map((line) => ({ state: { x: "done", ">": "now" }[line[1]] ?? "todo", words: line.slice(4) }));
/** Vibe makes a full conversation shorter, and reports that as something the agent ran. */
export const COMPACTS = /^(Compacting|Compacted|Compaction|Context compact)/;
/**
 * What an agent says, without what it runs. All that comes before an answer is one row of kind "thinking".
 * Its steps are the updates it gave on the way, each with the thoughts that led to it, and what it ran in between. Each has the time `at` which it began.
 * While it is `working`, nobody knows yet whether the last thing it says is its answer, so that is an update too.
 */
export function spoken(all, working = false) {
  const rows = [];
  // Vibe reports another model as something the agent ran, also when it is not working.
  const sorted = all.filter((row) => row.kind !== "plan" && !(row.kind === "tool" && /^(Model|Thinking|Mode) changed to /.test(row.title ?? ""))).sort((a, b) => a.id - b.id);
  // Its plan is one row that it writes anew, so it stands where it was written last.
  for (const plan of all.filter((row) => row.kind === "plan").sort((a, b) => a.at - b.at)) sorted.splice(sorted.findLastIndex((row) => row.at <= plan.at) + 1, 0, plan);
  let said = null;
  const thinking = (row) => {
    if (rows.at(-1)?.kind !== "thinking") rows.push({ kind: "thinking", id: row.id, at: row.at, steps: [] });
    const { steps } = rows.at(-1);
    if (!steps.length || steps.at(-1).text !== null || steps.at(-1).ran) steps.push({ id: row.id, at: row.at, text: null, thoughts: "" });
    return steps.at(-1);
  };
  sorted.forEach((row, i) => {
    if (row.kind === "tool") {
      // A line of its own from the start. What it did before that is finished then.
      const over = ["completed", "failed", "stopped"].includes(row.status);
      if (COMPACTS.test(row.title ?? "")) {
        if (over || (working && i === sorted.length - 1)) rows.push({ id: row.id, at: row.at, kind: "compacted", now: !over, worked: row.status === "completed" });
      } else {
        const step = thinking(row);
        if (step.thoughts) rows.at(-1).steps.push({ id: row.id, at: row.at, text: null, thoughts: "", ran: row });
        else step.ran = row;
      }
      return;
    }
    if (row.kind === "thought") {
      const step = thinking(row);
      step.thoughts += `${step.thoughts ? "\n\n" : ""}${row.text}`;
      return;
    }
    if (row.kind !== "agent") { said = null; return void rows.push(row); }
    // When it goes on working after this, it was an update and not its answer.
    if (!["tool", "thought", "agent", "plan"].includes(sorted[i + 1]?.kind) && !(working && i === sorted.length - 1)) return void rows.push(row);
    // Models sometimes say the same again after each command.
    if (said === row.text.trim()) return;
    said = row.text.trim();
    thinking(row).text = row.text;
  });
  return rows;
}

/** Finds pull requests and issues named by their number, such as "PRs 12 and 15" or "#300", and gives the pieces of the text: words, or the number with its words. */
export function numbered(text) {
  const pieces = [];
  let from = 0;
  const add = (start, end, number) => {
    if (start > from) pieces.push(text.slice(from, start));
    pieces.push({ number, words: text.slice(start, end) });
    from = end;
  };
  for (const found of text.matchAll(/\b(?:PRs?|pull requests?|issues?)\s+#?\d+(?:(?:\s*(?:,|\/|&|\band\b|\bor\b)\s*)+#?\d{3,})*\b|(?<![\w&/])#\d{3,}\b/gi)) {
    const all = [...found[0].matchAll(/#?(\d+)/g)];
    all.forEach((one, i) => add(found.index + (all.length === 1 ? 0 : i ? one.index : 0), found.index + one.index + one[0].length, one[1]));
  }
  if (from < text.length) pieces.push(text.slice(from));
  return pieces;
}
