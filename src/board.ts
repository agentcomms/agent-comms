import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { place } from "./github.ts";
import type { Standing } from "./github.ts";
import { BoardError } from "./error.ts";
import { above } from "./release.ts";
import type { Outcome, Release } from "./release.ts";
import { cleanPath, EVERYONE, MAX_FILE, PACKAGES_FILE, RULES_FILE, within } from "./files.ts";
import { leakList } from "./leaks.ts";
import type { LeakCheck } from "./leaks.ts";
import { overlaps } from "./paths.ts";
import { checkPicture } from "./picture.ts";
import { branchName, parseTarget } from "./repo.ts";
import type { Code } from "./repo.ts";
import { isProgram, PROGRAMS } from "./program.ts";
import type { ProgramId } from "./program.ts";
import { DEFAULTS } from "./roles.ts";
import type { Kind } from "./roles.ts";
import { design, STANDARD } from "./vm-design.ts";
import type { Design } from "./vm-design.ts";

export { BoardError };

export type Role = Kind;
export type Actor = { name: string; role: Role | "leader" };
export const LEADER: Actor = { name: "leader", role: "leader" };

/** What an agent or a model does differently from its role, by the number of the kind of work. Whoever does it first gets such tasks before the others. */
type Exceptions = Record<string, "yes" | "no" | "first">;
/** What a saved setup holds. */
type TeamAgent = { seat: string; role: number; reports_to: string | null; duty: "on" | "off"; program: ProgramId; choices: Record<string, string>; works: Exceptions | null };
type Team = { agents: TeamAgent[]; roles: { id: number; works: number[] | null; program: ProgramId; choices: Record<string, string> }[]; models: { program: ProgramId; model: string; works: Exceptions }[] };
type LineupRow = { id: number; name: string; team: string; saved_at: number };
export type Seat = {
  name: string;
  /** What it may do. */
  role: Role;
  role_id: number;
  role_name: string;
  reports_to: string | null;
  /** The agent program that it runs on. */
  program: ProgramId;
  /** Its own exceptions, as JSON. */
  works: string | null;
  /** The role that it was given, while the board has it in another one. */
  home_role: number | null;
  /** The model that it ran on last. */
  runs_model: string;
  /** The program and choices that it changes to when its turn is over, as JSON. */
  next: string | null;
  instructions: string;
  duty: "on" | "off";
  thread_id: string | null;
  cwd: string | null;
  machine: string | null;
  /** The VM it lives in. Without one, no agent runs for it. */
  vm: string | null;
  last_seen: number | null;
  last_wake: number | null;
  next_check: number;
  silent_wakes: number;
  work_wakes: number;
  alert: string | null;
};
type ProjectRow = {
  id: number; name: string; folder: string; about: string; closed_at: number | null; live: number; preview: string; publish: string;
  target_repo: string | null; target_branch: string | null; upstream_repo: string | null; upstream_branch: string | null;
};
type TaskStatus = "open" | "claimed" | "blocked" | "submitted" | "approved" | "done" | "cancelled";
type TaskRow = {
  work: string;
  work_why: string;
  go_live: number;
  preview: string | null;
  changes: string;
  leaks: string;
  not_secret: string | null;
  blocked_by: string | null;
  blocked_why: string;
  blocked_as: string;
  summary: string;
  link_standing: string;
  scale: string;
  questions: string;
  closed_as: string;
  closed_by: string | null;
  closed_why: string;
  id: number;
  kind: "goal" | "task";
  goal_id: number | null;
  project_id: number | null;
  checks: string;
  branch: string | null;
  reviewer: string | null;
  target_repo: string | null;
  target_branch: string | null;
  upstream_repo: string | null;
  upstream_branch: string | null;
  created_by: string;
  title: string;
  body: string;
  paths: string;
  depends_on: string;
  allow_overlap: number;
  status: TaskStatus;
  assignee: string | null;
  owner: string | null;
  claimed_at: number | null;
  saved_at: number | null;
  commit_id: string | null;
  evidence: string | null;
  link: string | null;
  updated_at: number;
};
export type Vm = Design & { name: string; address: string; state: "offline" | "ready"; note: string; since: number; problem: string | null; programs_note: string; label: string };
type NeedRow = { id: number; task_id: number; title: string; created_by: string; created_at: number; met_by: string | null; met_at: number | null; met_how: string; link: string; until: string; standing: string };
export type OutputKind = "you" | "board" | "agent" | "thought" | "tool" | "plan" | "note";
export type OutputRow = { id: number; rev: number; at: number; kind: OutputKind; title: string; status: string; text: string };
export type KeyKind = "github" | "mistral";
/** The board itself, when it has something to say. */
const BOARD: Actor = { name: "board", role: "leader" };
const NEWS = "#announcements";
/** How long a coordinator has to give a task to someone, before the board gives it to a developer who is free. */
const UNCLAIMED_MS = 15_000;
/** Whoever is off duty this long comes back later than others can wait for the task. */
const AWAY_MS = 10 * 60_000;
/** How long a reviewer may leave something that it approved, once it has stopped working. */
const MERGE_MS = 60_000;
/** So many submissions for each reviewer are too many. */
const FLOOD = 3;
/** So long the board does not tell a coordinator again that reviews pile up. */
const REVIEWS_AGAIN = 20 * 60_000;
export const SILENT = "it does not react to wake-ups";
const KEY_KINDS: KeyKind[] = ["github", "mistral"];
type KeyRow = { id: number; name: string; kind: KeyKind; sealed: string; changed_at: number };
type KeyUse = { scope: "everyone" | "role" | "seat"; target: string; kind: KeyKind; key_id: number | null };
type Named = { value: string; name: string };
type RoleRow = { id: number; name: string; kind: Kind; builtin: number; text: string | null; choices: string; program: ProgramId; works: string | null };
/** A kind of work, and what who does it is told about it. */
export type WorkKind = { id: number; name: string; builtin: number; text: string };
type StepRow = { id: number; task_id: number; title: string; created_by: string; done_by: string | null; done_at: number | null };
type FileRow = { id: number; path: string; version: number; saved_by: string; saved_at: number; size: number };
type MessageRow = {
  id: number;
  place: string;
  sender: string;
  text: string;
  reply_to: number | null;
  urgent: number;
  created_at: number;
};

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
/** What a task looks like that nobody blocks. */
/** Ends for a task that nobody has to work on any more. */
const ENDS = { already_done: "already done", not_possible: "not possible", not_needed: "not needed" };
/** Why a task is blocked, in words that follow its number. What it only waits for is a need or another task, and finished work is closed. */
const BLOCKS = { decision: "needs a decision", problem: "is stuck", stopped: "is stopped" };
/** What a watched pull request must become: the words for it, and how it stands then. */
const UNTIL: Record<string, { words: string; good: Standing[]; never: Standing[] }> = {
  merged: { words: "is merged", good: ["merged"], never: ["closed", "invalid"] },
  rejected: { words: "is turned down", good: ["closed", "invalid"], never: ["merged"] },
  failed: { words: "fails its checks or is turned down", good: ["failing", "closed", "invalid"], never: ["merged"] },
  decided: { words: "is merged or turned down", good: ["merged", "closed", "invalid"], never: [] },
};
const STANDS: Record<Standing, string> = { open: "is still open", failing: "fails its checks", merged: "is merged", closed: "was closed without a merge", invalid: "is marked as invalid", unseen: "cannot be found on GitHub, or the key may not see it" };
/** How long an agent may write on a task. People read it. */
const BRIEF = { reason: 240, summary: 400, comment: 500, evidence: 1500 };
/** Before a goal is planned: how many questions at once, how often, and how long a brief must be to be clear without any. */
const ASK = { most: 5, rounds: 5, clear: 200 };
type Question = {
  question: string; choice: string; answer: string;
  /** What the leader sees or hears where it comes up. They have not seen the work. */
  scene?: string;
  /** Who raised it, at which task, and which tasks cannot start before the answer. */
  by?: string; at?: string; holds?: number[];
  /** What only the leader can give, so the team cannot choose. */
  needs?: string;
  /** The leader did not understand it, so it waits for other words. */
  unclear?: boolean;
  /** The words that the leader did not understand, when these came in their place. */
  was?: string;
};
/** How the leader dismisses a question: the choice that came with it stands. */
const DISMISSED = "You decide";
const whole = (q: Question) => `${q.scene ? `${q.scene} ` : ""}${q.question}`;
const asChosen = (q: Question) => q.answer === DISMISSED || q.answer.toLowerCase() === q.choice.toLowerCase();
const inWords = (q: Question) => `- ${whole(q)} ${q.answer === DISMISSED ? `You decide. So it is: ${q.choice}` : q.answer}`;
const plainWords = (words: string) => words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** So many questions of a goal may wait for the leader at once, while the work goes on. */
const OPEN = 3;
/** Once the work goes on, the leader is asked for nothing else. Everything else the team chooses, as the brief suggests. */
const ONLY_LEADER = ["account", "key", "money", "permission"];
/** An answer that says that the question was not understood is no answer. */
const LOST = /^\W*(?:(?:sorry|huh|what|i|i'm|im|am|have|got|idk|really|just|still|but|also|honestly|lol|wtf|absolutely|literally)\W+)*(?:(?:do not|don'?t|did not|didn'?t|cannot|can'?t|idk|not)\s+(?:really\s+|fully\s+)?understand|(?:do not|don'?t|didn'?t)\s+(?:really\s+)?(?:get|know what) (?:this|that|it|the question|you)|no (?:idea|clue)\W*(?:$|what (?:you|this|that|it|the question)\b)|(?:lost|confused)\W*$|(?:does|is) (?:this|that|it) (?:even )?mean|what (?:do|does) (?:you|this|that|it)\b.{0,40}\bmean|(?:this|that|it) makes no sense|unclear question)|^\W*(?:what|huh|eh)?\W*\?+\W*$/i;
type Questions = {
  rounds: number; answered: boolean; list: Question[];
  /** The rounds before this one. */
  before?: Question[];
  /** False while the coordinator has not said whether the answers leave something open. Goals from before this rule have no such field, and go on. */
  decided?: boolean;
  /** How the coordinator understood the brief and the answers, for the leader to correct. */
  understood?: string;
  /** What the plan leaves out or limits, as the leader heard it. Empty when it is nothing, missing when nobody said. */
  leaves?: string[];
  /** The work goes on while these wait for an answer. */
  meanwhile?: boolean;
  /** What the team chose itself. The leader can read and change it, and nothing waits for that. */
  chosen?: Question[];
};
const mayI = (line: string): Question => ({ question: `May I leave this out or limit it? ${line}`, choice: "Yes, that is all right", answer: "" });
/** How an open question looks: where it comes up, the question, and the choice. */
const EXAMPLE = `"You shoot in the street and people stand nearby. How close must they be for the police to come? | Across the street"`;
/** The leader uses the result and does not know how it is made, so a question must make sense without that. */
function plainly(q: Question): Question {
  const inside = /\bT-\d+\b|\b[\w-]+\.(?:js|ts|css|html|json|md|py|rs)\b|\b[a-z]+[A-Z]\w*|\b\w+_\w+|\b(?:waypoints?|occlusion|pinned|radii|radius|vignette|tint|cycles|exponential|triggers?|arrays?|null|malformed|Key[A-Z]|spawn\w*|seed(?:ed|s)?|nodes?|mesh(?:es)?|shaders?|schema|instances?|API|JSON|enum|boolean|callback|refactor\w*)\b/.exec(`${q.scene ?? ""} ${q.question} ${q.choice}`)?.[0];
  if (inside) throw new BoardError(`"${inside}" says how it is made. Ask as you would ask somebody who only uses the result, such as "Do people walk on country roads? | On some of them". If they would not notice the difference, it is no question for the leader: decide it yourself.`);
  // Such as "Fog density: near or far?"
  if (/\bor\b/i.test(q.question) && !/^(?:(?:and|if|when|in|on|at|from|for|to|with|by|until|after|before)\b.*)?\b(?:who|whose|what|when|where|which|why|how|is|are|was|were|do|does|did|can|could|may|might|should|shall|will|would|has|have|must)\b/i.test(q.question.split(":")[0]!)) throw new BoardError(`"${q.question.slice(0, 80)}" is a note, not a question. Write a whole sentence that somebody understands who has not seen your work, such as "Does the camera move closer when a building hides the car? | Yes".`);
  if (!q.scene || q.scene.length < 25) throw new BoardError(`"${q.question.slice(0, 80)}" is too vague: the leader has not seen your work and does not know where this comes up. Say first what they would see or hear there, then ask one thing, then your choice: ${EXAMPLE}`);
  if (q.scene.length > 220) throw new BoardError(`The part before the question is too long. One or two short sentences about what the leader would see: ${EXAMPLE}`);
  if (q.question.length > 140 || q.choice.length > 100) throw new BoardError(`Too long: "${(q.question.length > 140 ? q.question : q.choice).slice(0, 60)}...". One short question, and your choice in a few words: "Do people walk on country roads? | On some of them". How it is built belongs in the task.`);
  return q;
}
const questionsOf = (goal: TaskRow) => (goal.questions ? (JSON.parse(goal.questions) as Questions) : null);
const FREE = { blocked_by: null, blocked_why: "", blocked_as: "" };
/** How much work a goal deserves, as the leader chose it, and how many agents the coordinator may take on for it, whatever their roles. */
const SCALES: Record<string, { agents: number; words: string }> = {
  quick: { agents: 2, words: "Quick: a first version soon. Only what the leader named, in one to three big tasks. Take on at most 2 agents: one makes it, one reviews. Who is on the team already helps too." },
  normal: { agents: 4, words: "Normal: everything the leader named, finished and pleasant to use. Take on at most 4 agents, such as 3 developers and a reviewer. Who is on the team already helps too, also beyond that." },
  thorough: { agents: 6, words: "Thorough: every part worked out with detail, variety and polish, and improved after somebody tried it. Take on at most 6 agents, such as 4 developers and 2 reviewers. Who is on the team already helps too, also beyond that." },
};
function scale(value: unknown): string {
  const wanted = String(value || "normal");
  if (!Object.hasOwn(SCALES, wanted)) throw new BoardError(`Choose how much work the goal deserves: ${Object.keys(SCALES).join(", ")}.`);
  return wanted;
}
type SetupRow = { id: number; name: string; text: string; rule: string; version: number };
type VmSetupRow = { setup_id: number; vm: string; state: "asked" | "done" | "failed"; note: string; at: number };
/** How long an agent may take to set something up before the board takes it as failed. */
const SETUP_TIME = 45 * 60_000;
type McpRow = { id: number; name: string; run: string; install: string; rule: string; names: string; sealed: string; version: number };
type VmMcpRow = { server_id: number; vm: string; state: "busy" | "ready" | "failed"; note: string };
const RESERVED = new Set(["leader", "human", "nobody", "all", "board", "everyone", "general", "help", "trouble", "alerts"]);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** The numbers of the kinds of work that every board has. */
const [CODER, REVIEWER, COORDINATOR, HARD, THREE_D, UPSTREAM] = [1, 2, 3, 4, 5, 6];
/** Those that no task is marked for. */
const NO_MARK = [CODER, REVIEWER, COORDINATOR, UPSTREAM];
/** Those that are no tasks, so nobody gets them first. */
const NO_TASK = [REVIEWER, COORDINATOR, UPSTREAM];
/** Whether somebody who does this work can have a role of this kind. */
const suits = (works: number[], kind: Kind) => kind === "pr" ? works.includes(REVIEWER) : kind === "dev" ? works.some((one) => !NO_TASK.includes(one)) : works.includes(COORDINATOR);
/** What a role does until the leader chooses. The board moves members with a built-in role between coding and reviewing. */
const usualWorks = (kind: Kind, builtin: boolean) => kind === "coordinator" ? [COORDINATOR, UPSTREAM] : builtin ? [CODER, REVIEWER, HARD, THREE_D, UPSTREAM] : kind === "pr" ? [REVIEWER, UPSTREAM] : [CODER, HARD, THREE_D];
/** How a command names a kind of work. */
const mark = (kind: WorkKind) => kind.id === HARD ? "hard" : kind.id === THREE_D ? "3d" : `"${kind.name}"`;
/** Names one after the other, as in a sentence. */
const and = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
const taskRef = (id: number) => `T-${id}`;
const messageRef = (id: number) => `M-${id}`;
/** When an agent counts as hanging: checks without a sign of life, over this time, with a restart that did not help. */
const HANGS = { checks: 3, time: 10 * 60_000 };
const REMIND = 5 * 60_000;
const QUIET = 2 * 60_000;
const JUST_SAVED = 15 * 60_000;
const MAX_MEMORY = 12_000;
/** With more text about projects than this, AGENTS.md only names the file of each. */
const MAX_GUIDE = 8_000;
const memoryFile = (name: string) => `agents/${name}/memory.md`;
const historyFolder = (name: string) => `agents/${name}/history`;
/** From here on an agent is asked to tidy its memory, well before a part of it is left out. */
const TIDY = { memory: 8_000, month: 1_500, age: 30 * 24 * 60 * 60_000, every: 7 * 24 * 60 * 60_000 };
const QUIET_MS = 45 * 60_000;
/** An agent whose last step is this recent is at work. */
const WORKING_MS = 10 * 60_000;
/** How long too few tasks may be lined up before the coordinator is asked for more, how long after that it is asked again, and how often in all. Each time costs a run, so after that only a change wakes it. */
/** What can be made before the code is there. */
const CUT_OFF = "cut off from them what needs no code of others, and make it tasks now: each 3D model, picture, texture, sound, text or level is a file of its own, and somebody can make the real one today, not a draft of it.";
/** Somebody who did something this recently is at work, so the task stays there. */
const AT_IT_MS = 5 * 60_000;
/** How long a coordinator that was asked for work may answer that it looked and found none. */
const HEARD_MS = 15 * 60_000;
const IDLE = { first: 20_000, again: 5 * 60_000, most: 2 };

const ODD = "\n\nOdd, or not tried: ";
/** Whether a message asked something of somebody. */
const LOUD = "NOT EXISTS (SELECT 1 FROM inbox WHERE message_id = messages.id AND quiet = 1)";

/** What an agent program lets one choose, in the order in which it is set: the model decides which thinking levels there are. */
export const CHOICES = ["model", "thinking"];

function text(value: unknown, field: string, max = 20_000): string {
  if (typeof value !== "string" || value.trim() === "") throw new BoardError(`\`${field}\` is required.`);
  if (value.length > max) throw new BoardError(`\`${field}\` is over ${max} characters. Share a file or commit instead.`);
  return value.trim();
}
const optional = (value: unknown, field: string) =>
  value === undefined || value === null || value === "" ? null : text(value, field);
/** An agent says what a task is about in plain words, because the leader does not read the details. */
function summary(actor: Actor, value: unknown): string {
  const words = optional(value, "summary") ?? "";
  if (actor.role === "leader") return words;
  if (!words) throw new BoardError("Say what it is about for the leader, in two or three plain sentences without IDs or file names: --summary \"...\". The details for the agents go in --body.");
  brief(actor, words, BRIEF.summary);
  return words;
}
/** What an agent writes on a task stays short, so that the leader can follow it. */
function brief(actor: Actor, words: string | null, max: number): void {
  // It is told the shorter length. One that goes a little over would spend minutes on cutting words.
  if (!words || words.length <= max * 1.5 || actor.role === "leader") return;
  throw new BoardError(`Too long for a task: ${words.length} characters, and ${max} is the most. Start with the answer. Say only what is new, in plain words. Put details in a shared file with put, and name it.`);
}
/** A longer message from an agent that the leader reads needs paragraphs. */
function paragraphs(actor: Actor, words: string): void {
  if (actor.role === "leader" || !words.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/).some((part) => part.length > 400)) return;
  throw new BoardError("Hard to read: one paragraph is over 250 characters. Two short sentences are enough for one. Put an empty line between two thoughts, and use a list for three or more things. Send it from a file or with - to keep the lines.");
}
/** The start of a text. It ends after a whole word, and a link stays whole, because half a link leads nowhere. */
function start(words: string, max: number): string {
  if (words.length <= max) return words;
  const from = words.lastIndexOf(" ", max) + 1;
  const link = /^\S*https?:\/\/\S+/.exec(words.slice(from))?.[0];
  const kept = link ? words.slice(0, from + link.length) : words.slice(0, from || max).trimEnd();
  return kept.length < words.length ? `${kept} ...` : kept;
}
/** What was added to and removed from a text, by sentence. */
function difference(before: string, after: string): string {
  const parts = (value: string) => value.split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
  const [old, now] = [parts(before), parts(after)];
  const show = (words: string, all: string[]) => (all.length
    ? ` ${words}: ${all.slice(0, 3).map((part) => `"${start(part, 160)}"`).join(" ")}${all.length > 3 ? ` and ${all.length - 3} more` : ""}.` : "");
  return `${show("Added", now.filter((part) => !old.includes(part)))}${show("Removed", old.filter((part) => !now.includes(part)))}` || " Only the order or the spacing.";
}
function ref(value: unknown, letter: "T" | "M" | "S" | "N" | "U"): number {
  const match = new RegExp(`^${letter}-(\\d{1,12})$`, "i").exec(String(value ?? "").trim());
  if (!match) throw new BoardError(`Give an id such as ${letter}-3.`);
  return Number(match[1]);
}
function webLink(value: unknown): string | null {
  const link = optional(value, "link");
  if (link && !/^https?:\/\/\S+$/i.test(link)) throw new BoardError("`link` must start with https://");
  return link;
}
/** Checks a pasted key before it is encrypted. The strict form also makes it safe to write into a settings file. */
export function keyValue(kind: unknown, value: unknown): string {
  const key = String(value ?? "").trim();
  if (!KEY_KINDS.includes(kind as KeyKind)) throw new BoardError("A key is for GitHub or for Mistral.");
  if (!/^[\w.-]{20,400}$/.test(key)) throw new BoardError("This does not look like a key. Copy the whole key, without spaces or line breaks.");
  if (kind === "github" && !/^(github_pat_|gh[a-z]_)/.test(key)) throw new BoardError("A GitHub key starts with github_pat_ or ghp_.");
  if (kind === "mistral" && /^(github_pat_|gh[a-z]_)/.test(key)) throw new BoardError("This is a GitHub key, not a Mistral key.");
  return key;
}
function list(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 100 || value.some((v) => typeof v !== "string" || v.trim() === "")) {
    throw new BoardError(`\`${field}\` must be a list of text values.`);
  }
  return value;
}

const where = (task: { branch: string | null; commit_id: string | null }) =>
  `${task.branch ? ` Branch ${task.branch}.` : ""}${task.commit_id ? ` Commit ${task.commit_id}.` : ""}`;

const goesInto = (code: Code | null) => {
  if (code?.upstream) return ` The branch is in ${code.repo}. The pull request goes to ${code.upstream.repo}, ${code.upstream.branch ?? "main branch"}.`;
  return code?.branch ? ` It goes into ${code.branch}.` : "";
};

const menuKey = (program: ProgramId) => (program === "vibe" ? "agent-menu" : `agent-menu:${program}`);
/** The program that somebody chose, or `old` when nothing was chosen. */
function programFrom(value: unknown, old: ProgramId): ProgramId {
  if (value === undefined || value === null || value === "") return old;
  if (!isProgram(value)) throw new BoardError(`The board does not know this program. It knows: ${Object.values(PROGRAMS).join(", ")}.`);
  return value;
}
/** The model and effort that somebody chose, on top of `old`. An empty value takes a choice back. */
function choicesFrom(value: unknown, old: Record<string, string> = {}): Record<string, string> {
  const next = { ...old };
  for (const [id, chosen] of Object.entries(value && typeof value === "object" ? value : {})) {
    if (!CHOICES.includes(id)) throw new BoardError(`There is no choice "${id}".`);
    if (chosen) next[id] = text(chosen, id, 100);
    else delete next[id];
  }
  return next;
}

export class Board {
  readonly db: DatabaseSync;
  readonly now: () => number;
  private readonly listeners = new Set<() => void>();

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  // ---- plumbing ----

  /** The database takes longer to read a query than to answer most of them. */
  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string): StatementSync {
    let known = this.statements.get(sql);
    if (!known) {
      // A few queries are put together from a list, so there is no end to them.
      if (this.statements.size > 1000) this.statements.clear();
      this.statements.set(sql, known = this.db.prepare(sql));
    }
    return known;
  }
  /** What the database answered during `reading`. */
  private known: Map<string, unknown> | undefined;
  private once<T>(sql: string, kind: string, args: SQLInputValue[], ask: () => T): T {
    if (!this.known) return ask();
    const key = `${kind} ${sql} ${JSON.stringify(args)}`;
    if (!this.known.has(key)) this.known.set(key, ask());
    return this.known.get(key) as T;
  }
  /** Asks the database each thing only once while `work` puts a large answer together. The rows are shared, so `work` must not change them. */
  reading<T>(work: () => T): T {
    if (this.known) return work();
    this.known = new Map();
    try {
      return work();
    } finally {
      this.known = undefined;
    }
  }
  private get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.once(sql, "get", args, () => this.statement(sql).get(...args) as T | undefined);
  }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    // Whoever sorts the list must not change it for the next one.
    return this.once(sql, "all", args, () => this.statement(sql).all(...args) as T[]).slice();
  }
  private run(sql: string, ...args: SQLInputValue[]): number {
    this.known?.clear();
    return Number(this.statement(sql).run(...args).changes);
  }

  /** Runs one change as a whole or not at all, then tells the web page. */
  private change<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    for (const listener of this.listeners) listener();
    return result;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  log(actor: string, kind: string, detail: Record<string, unknown> = {}): void {
    this.run("INSERT INTO events (at, actor, kind, detail) VALUES (?, ?, ?, ?)", this.now(), actor, kind, JSON.stringify(detail));
  }

  private lead(actor: Actor): void {
    if (actor.role !== "coordinator" && actor.role !== "leader") throw new BoardError("Only the coordinator or the leader can do this.");
  }
  private leader(actor: Actor): void {
    if (actor.role !== "leader") throw new BoardError("Only the leader can do this.");
  }
  private names(role: Role): string[] {
    return this.all<{ name: string }>("SELECT name FROM seats WHERE role = ? ORDER BY name", role).map((s) => s.name);
  }
  seat(name: string): Seat {
    const seat = this.get<Seat>(
      `SELECT s.name, s.role, s.role_id, r.name role_name, s.reports_to, s.program, s.works, s.home_role, s.runs_model, s.next, s.instructions, s.duty, s.thread_id, s.cwd, s.machine, s.vm,
         s.last_seen, s.last_wake, s.next_check, s.silent_wakes, s.work_wakes, s.alert
         FROM seats s JOIN roles r ON r.id = s.role_id WHERE s.name = ?`,
      name,
    );
    if (!seat) throw new BoardError(`There is no seat named "${name}". There are: ${this.all<{ name: string }>("SELECT name FROM seats ORDER BY name").map((s) => s.name).join(", ")}.`);
    return seat;
  }
  seats(): Seat[] {
    return this.all<{ name: string }>("SELECT name FROM seats ORDER BY role = 'coordinator' DESC, name").map((s) => this.seat(s.name));
  }
  setting(key: string): string {
    return this.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value ?? "";
  }

  /** While work is paused, nobody is woken and no turn begins. The leader decides when it goes on. */
  get paused(): boolean {
    return this.setting("paused") !== "";
  }
  pause(actor: Actor, on: boolean): void {
    this.leader(actor);
    if (on === this.paused) return;
    this.change(() => {
      if (on) this.run("INSERT INTO settings VALUES ('paused', '1')");
      else this.run("DELETE FROM settings WHERE key = 'paused'");
      this.log(actor.name, on ? "work.paused" : "work.continued");
    });
  }
  /** Agents on a plan of the leader that wait for their model and for Start. */
  awaitingStart(): string[] {
    return JSON.parse(this.setting("awaiting-start") || "[]") as string[];
  }
  keepAwaitingStart(seats: string[]): void {
    this.run("INSERT INTO settings VALUES ('awaiting-start', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(seats));
  }
  /** New sizes of VMs that wait until the agent in them has ended its turn. The board keeps them, also over a restart. */
  vmLater(): Record<string, Record<string, unknown>> {
    return JSON.parse(this.setting("vm-later") || "{}") as Record<string, Record<string, unknown>>;
  }
  keepVmLater(vm: string, wanted: Record<string, unknown> | null): void {
    const { [vm]: _, ...others } = this.vmLater();
    this.run("INSERT INTO settings VALUES ('vm-later', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(wanted ? { ...others, [vm]: wanted } : others));
  }
  /** What agents have not read yet when the board stops, so that they get it after the next start. */
  keepUnread(all: Record<string, unknown[]>): void {
    this.run("INSERT INTO settings VALUES ('unread', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(all));
  }
  takeUnread<T>(): Record<string, T[]> {
    const kept = JSON.parse(this.setting("unread") || "{}") as Record<string, T[]>;
    this.run("DELETE FROM settings WHERE key = 'unread'");
    return kept;
  }

  // ---- versions ----

  private keep(key: string, value: unknown): void {
    this.run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }
  /** Whether the board may look for new versions by itself, and when it last did. */
  releaseCheck(): { on: boolean; at: number } {
    return { on: this.setting("release-check") !== '"off"', at: Number(this.setting("release-at") || 0) };
  }
  setReleaseCheck(actor: Actor, input: { on?: unknown }): void {
    this.leader(actor);
    this.change(() => {
      this.keep("release-check", input.on === true ? "on" : "off");
      // What it found before must not go on asking for attention.
      if (input.on !== true) this.run("DELETE FROM settings WHERE key IN ('releases', 'release-at')");
    });
  }
  keepReleases(found: Release[]): void {
    this.change(() => {
      this.keep("releases", found);
      this.keep("release-at", this.now());
    });
  }
  /** The versions that are out and newer than this one, newest first. */
  newerThan(version: string): Release[] {
    return (JSON.parse(this.setting("releases") || "[]") as Release[]).filter((one) => above(one.version, version));
  }
  /** How the last update went, until the leader has seen it. */
  noteUpdate(outcome: Outcome): void {
    this.change(() => {
      this.keep("update", { ...outcome, at: this.now() });
      this.log("board", outcome.failed ? "board.kept" : "board.updated", { ...outcome });
    });
  }
  lastUpdate(): (Outcome & { at: number }) | null {
    return JSON.parse(this.setting("update") || "null");
  }
  seenUpdate(actor: Actor): void {
    this.leader(actor);
    this.change(() => this.run("DELETE FROM settings WHERE key = 'update'"));
  }

  /** What agents offered last, so that a role can have a default while none runs: the models, and the thinking levels of each. */
  agentMenu(program: ProgramId = "vibe"): { models: Named[]; levels: Record<string, Named[]> } {
    return JSON.parse(this.setting(menuKey(program)) || '{"models":[],"levels":{}}');
  }
  noteMenu(model: { value: string; values: Named[] } | undefined, levels: Named[] | undefined, program: ProgramId = "vibe"): void {
    if (!model) return;
    const old = this.agentMenu(program);
    const next = JSON.stringify({ models: model.values, levels: { ...old.levels, ...(levels ? { [model.value]: levels } : {}) } });
    if (next !== JSON.stringify(old)) this.run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", menuKey(program), next);
  }

  // ---- who reports to whom ----

  /** The coordinators that report to nobody but the leader. */
  private top(): string[] {
    return this.all<{ name: string }>("SELECT name FROM seats WHERE role = 'coordinator' AND reports_to IS NULL ORDER BY name").map((s) => s.name);
  }
  private under(boss: string): string[] {
    return this.all<{ name: string }>("SELECT name FROM seats WHERE reports_to = ? ORDER BY name", boss).map((s) => s.name);
  }
  /** Everyone below a coordinator, at any depth. */
  private teamOf(boss: string): Set<string> {
    const found = new Set<string>();
    const walk = (name: string) => {
      for (const member of this.under(name)) if (!found.has(member)) { found.add(member); walk(member); }
    };
    walk(boss);
    return found;
  }
  /** Who a member answers to. Without a set boss, that is every top coordinator. */
  private bosses(name: string): string[] {
    const boss = this.seat(name).reports_to;
    return boss ? [boss] : this.top().filter((n) => n !== name);
  }
  /** A top coordinator directs everyone but other top coordinators. One with a boss directs its own team. */
  private directs(actor: Actor, name: string): boolean {
    if (actor.role === "leader") return true;
    if (actor.role !== "coordinator") return false;
    if (this.seat(actor.name).reports_to) return this.teamOf(actor.name).has(name);
    return name !== actor.name && !this.top().includes(name);
  }
  private mustDirect(actor: Actor, name: string): void {
    this.lead(actor);
    if (!this.directs(actor, name)) throw new BoardError(`${name} is not in your team. Ask ${this.bosses(actor.name).join(" or ") || "the leader"}.`);
  }
  /** A coordinator with a boss manages the tasks of its own team. */
  private mustLeadTask(actor: Actor, task: TaskRow): void {
    this.lead(actor);
    if (actor.role === "leader" || !this.seat(actor.name).reports_to) return;
    const team = this.teamOf(actor.name).add(actor.name);
    const who = task.owner ?? task.assignee;
    if (!team.has(task.created_by) && !(who && team.has(who))) throw new BoardError(`${taskRef(task.id)} belongs to another team.`);
  }
  /** The coordinators to tell about a task: the boss of who works on it, and who made it. */
  private leadersOf(task: TaskRow, worker?: string): string[] {
    const who = task.owner ?? task.assignee ?? worker;
    const found = new Set(who ? this.bosses(who) : this.top());
    if (this.names("coordinator").includes(task.created_by)) found.add(task.created_by);
    return [...found];
  }
  /** The reviewers of the nearest team that has one. */
  private prFor(name: string | null): string[] {
    for (let boss = name && this.seat(name).reports_to; boss; boss = this.seat(boss).reports_to) {
      const near = this.under(boss).filter((n) => this.seat(n).role === "pr");
      if (near.length) return near;
    }
    const general = this.names("pr").filter((n) => !this.seat(n).reports_to || this.top().includes(this.seat(n).reports_to!));
    return general.length ? general : this.names("pr");
  }

  // ---- roles ----

  roles() {
    return this.all<RoleRow>("SELECT * FROM roles ORDER BY builtin DESC, id").map((r) => ({
      id: r.id, name: r.name, kind: r.kind, builtin: r.builtin === 1, changed: r.builtin === 1 && r.text !== null, text: r.text ?? DEFAULTS[r.kind], program: r.program, choices: JSON.parse(r.choices) as Record<string, string>,
      ticked: r.works !== null,
      works: r.works === null ? usualWorks(r.kind, r.builtin === 1) : JSON.parse(r.works) as number[],
    }));
  }
  /** Finds a role by its number or name. dev, pr (the reviewer) and coordinator mean the built-in ones. */
  role(value: unknown) {
    const wanted = String(value ?? "").trim().toLowerCase();
    const roles = this.roles();
    const role = roles.find((r) => String(r.id) === wanted || r.name.toLowerCase() === wanted) ?? roles.find((r) => r.builtin && r.kind === wanted);
    if (!role) throw new BoardError(`There is no role "${wanted}". Roles: ${roles.map((r) => r.name).join(", ")}.`);
    return role;
  }
  private roleName(value: unknown, own?: number): string {
    const name = text(value, "name", 40);
    if (/^\d+$/.test(name) || this.roles().some((r) => r.id !== own && (r.name.toLowerCase() === name.toLowerCase() || r.kind === name.toLowerCase()))) {
      throw new BoardError("Another role has this name. Pick a different one.");
    }
    return name;
  }
  /** A new role starts as a copy, and may do what the role it was copied from may do. */
  copyRole(actor: Actor, input: { name?: unknown; from?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const from = this.role(input.from);
      const { id } = this.get<{ id: number }>("INSERT INTO roles (name, kind, text, program, choices) VALUES (?, ?, ?, ?, ?) RETURNING id", this.roleName(input.name), from.kind, from.text, from.program, JSON.stringify(from.choices))!;
      if (JSON.stringify(from.works) !== JSON.stringify(usualWorks(from.kind, from.builtin))) this.run("UPDATE roles SET works = ? WHERE id = ?", JSON.stringify(from.works), id);
      this.log(actor.name, "role.created", { role: id, name: this.role(id).name, from: from.name });
      return this.role(id);
    });
  }
  /**
   * A coordinator makes the roles that its goal needs. Such a role adds to what a developer or a reviewer is told, and may do no more than they may.
   * It can change only the roles that a coordinator made.
   */
  makeRole(actor: Actor, input: { name?: unknown; like?: unknown; text?: unknown }) {
    this.lead(actor);
    return this.change(() => {
      const words = text(input.text, "text", BRIEF.evidence);
      const known = this.roles().find((r) => r.name.toLowerCase() === String(input.name ?? "").trim().toLowerCase());
      if (known) {
        const maker = this.get<{ actor: string }>("SELECT actor FROM events WHERE kind = 'role.created' AND json_extract(detail, '$.role') = ? ORDER BY seq DESC LIMIT 1", known.id)?.actor;
        if (known.builtin || !maker || maker === "leader") throw new BoardError(`The leader decides what ${known.name} says. Make a role with another name.`);
        if (input.like !== undefined && this.role(input.like).kind !== known.kind) throw new BoardError(`${known.name} is like ${known.kind === "pr" ? "reviewer" : "dev"}. Make a role with another name.`);
        this.run("UPDATE roles SET text = ? WHERE id = ?", `{base}\n\n## As ${known.name}\n\n${words}`, known.id);
        this.tellChange(actor, this.seats().filter((s) => s.role_id === known.id).map((s) => s.name));
        this.log(actor.name, "role.changed", { role: known.name });
        return this.role(known.id);
      }
      const like = this.role(input.like ?? "dev");
      if (like.kind === "coordinator") throw new BoardError("Only the leader decides who coordinates. Use --like dev or --like reviewer.");
      const name = this.roleName(input.name);
      const { id } = this.get<{ id: number }>("INSERT INTO roles (name, kind, text, program, choices) VALUES (?, ?, ?, ?, ?) RETURNING id", name, like.kind, `{base}\n\n## As ${name}\n\n${words}`, like.program, JSON.stringify(like.choices))!;
      this.log(actor.name, "role.created", { role: id, name, from: like.name });
      return this.role(id);
    });
  }
  /** Changes a role's name, text, or default program, model and thinking level, or gives a built-in role its original text back. */
  editRole(actor: Actor, input: { id?: unknown; name?: unknown; text?: unknown; restore?: unknown; program?: unknown; choices?: unknown }) {
    this.leader(actor);
    return this.changingWorks(actor, () => {
      const role = this.role(input.id);
      if (input.restore === true && !role.builtin) throw new BoardError("Only a built-in role has an original text.");
      if (input.name !== undefined && !role.builtin) this.run("UPDATE roles SET name = ? WHERE id = ?", this.roleName(input.name, role.id), role.id);
      if (input.restore === true) this.run("UPDATE roles SET text = NULL WHERE id = ?", role.id);
      else if (input.text !== undefined) {
        const words = text(input.text, "text");
        this.run("UPDATE roles SET text = ? WHERE id = ?", role.builtin && words === DEFAULTS[role.kind] ? null : words, role.id);
      }
      // Who is on the team already stays on its program. The models of one program mean nothing to another.
      const program = programFrom(input.program, role.program);
      const choices = choicesFrom(input.choices, program === role.program ? role.choices : {});
      this.run("UPDATE roles SET program = ?, choices = ? WHERE id = ?", program, JSON.stringify(choices), role.id);
      const now = this.role(role.id);
      if (now.text !== role.text) this.tellChange(actor, this.seats().filter((s) => s.role_id === role.id).map((s) => s.name));
      this.log(actor.name, "role.changed", { role: now.name });
      return now;
    });
  }
  deleteRole(actor: Actor, input: { id?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const role = this.role(input.id);
      if (role.builtin) throw new BoardError("A built-in role stays. You can change its text.");
      const users = this.seats().filter((s) => s.role_id === role.id || s.home_role === role.id).map((s) => s.name);
      if (users.length) throw new BoardError(`${users.join(", ")} still has this role. Give them another one first.`);
      this.run("DELETE FROM key_uses WHERE scope = 'role' AND target = ?", String(role.id));
      this.run("DELETE FROM roles WHERE id = ?", role.id);
      this.log(actor.name, "role.deleted", { role: role.name });
      return { deleted: role.name };
    });
  }
  /** Agents that already joined are told to read their instructions again. */
  private tellChange(actor: Actor, names: string[], wake: string[] = []): void {
    for (const name of names) {
      if (!this.seat(name).last_seen) continue;
      this.store(BOARD, `dm:${[actor.name, name].sort().join("+")}`, `Your instructions or your place in the team changed. ${this.seat(name).vm ? "Read ~/src/AGENTS.md again" : "Run: me"} - and follow them from now on. They always stand there, so do not copy them into your memory, and do not answer this.`, [name], { quiet: wake.includes(name) ? [] : [name] });
    }
  }
  /** After an update of the board: whoever has a built-in role with a new text is told to read it. */
  tellNewRoles(): void {
    for (const role of this.roles().filter((r) => r.builtin && !r.changed)) {
      const [key, now] = [`role-text:${role.id}`, hash(role.text)];
      if (this.setting(key) === now) continue;
      this.change(() => {
        this.run("INSERT INTO settings VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2", key, now);
        this.tellChange(LEADER, this.seats().filter((s) => s.role_id === role.id).map((s) => s.name));
      });
    }
  }
  private bossFor(value: unknown, member?: string): string | null {
    if (value === undefined || value === null || value === "" || value === "leader") return null;
    const boss = this.seat(String(value).replace(/^@/, "").toLowerCase());
    if (boss.role !== "coordinator") throw new BoardError(`${boss.name} is not a coordinator, so nobody can report to it.`);
    if (member && (boss.name === member || this.teamOf(member).has(boss.name))) throw new BoardError(`${boss.name} is in the team of ${member}.`);
    return boss.name;
  }
  /** Gives a member another role or another boss. A coordinator may make a developer of its team a reviewer, and the other way round. */
  placeSeat(actor: Actor, input: { name?: unknown; role?: unknown; reports_to?: unknown }) {
    this.lead(actor);
    return this.change(() => {
      const seat = this.seat(String(input.name).replace(/^@/, "").toLowerCase());
      const role = input.role === undefined ? this.role(seat.role_id) : this.role(input.role);
      if (actor.role !== "leader") {
        this.mustDirect(actor, seat.name);
        if (input.reports_to !== undefined || role.kind === "coordinator" || seat.role === "coordinator") throw new BoardError("Only the leader decides who coordinates, and who reports to whom.");
        const does = this.does(seat);
        if (!this.mayBecome(seat, role)) throw new BoardError(`The leader decides what ${seat.name} does, which is: ${and(this.workNames(does))}. So its role stays.`);
        const held = this.current(seat.name);
        if (held) throw new BoardError(`${seat.name} still works on ${taskRef(held.id)}. Give it another role when that is handed in, or reclaim the task first.`);
      }
      // A reviewer does no tasks, so what waited for it is for somebody else.
      if (role.kind === "pr" && seat.role !== "pr") this.run("UPDATE tasks SET assignee = NULL WHERE assignee = ? AND status = 'open'", seat.name);
      if (role.kind !== "coordinator" && this.under(seat.name).length) throw new BoardError(`${this.under(seat.name).join(", ")} still reports to ${seat.name}.`);
      const boss = input.reports_to === undefined ? seat.reports_to : this.bossFor(input.reports_to, seat.name);
      // A coordinator that moves it between coding and reviewing does so for a time: it still does what its own role does.
      const given = seat.home_role ?? seat.role_id;
      const home = actor.role !== "leader" && role.builtin && role.id !== given && suits(this.does(seat), role.kind) ? given : null;
      this.run("UPDATE seats SET role = ?, role_id = ?, reports_to = ?, home_role = ? WHERE name = ?", role.kind, role.id, boss, home, seat.name);
      // With another role the leader gives it other work, so its exceptions say nothing any more.
      if (role.kind !== seat.role && actor.role === "leader") {
        this.run("UPDATE seats SET works = NULL WHERE name = ?", seat.name);
        // Its model may not do that, but this one may.
        if (!suits(this.does(this.seat(seat.name)), role.kind)) this.run("UPDATE seats SET works = ? WHERE name = ?", JSON.stringify(Object.fromEntries(role.works.map((one) => [one, "yes"]))), seat.name);
      }
      if (role.id !== seat.role_id || boss !== seat.reports_to) {
        this.tellChange(actor, [...new Set([seat.name, seat.reports_to, boss])].filter((n) => n !== null));
        this.log(actor.name, "seat.placed", { seat: seat.name, role: role.name, reports_to: boss ?? "leader" });
      }
      return this.seat(seat.name);
    });
  }

  // ---- the kinds of work, and who does them ----

  workKinds(): WorkKind[] {
    return this.all<WorkKind>("SELECT * FROM work_kinds ORDER BY id");
  }
  modelWorks(): { program: ProgramId; model: string; works: string }[] {
    return this.all("SELECT * FROM model_works ORDER BY program, model");
  }
  private workNames(works: number[]): string[] {
    return this.workKinds().filter((one) => works.includes(one.id)).map((one) => one.name);
  }
  /** The number of the kind that a task is marked for. Without a mark it is ordinary coding. */
  private needs(work: string): number {
    return this.workKinds().find((one) => one.name === work)?.id ?? CODER;
  }
  modelOf(name: string): string {
    return this.agentOf(name).choices.model || this.seat(name).runs_model;
  }
  /** What a member does with each kind of work, and what says so: an exception of its own goes first, then one of its model, then its role. */
  worksFrom(seat: Seat, roleId = seat.home_role ?? seat.role_id): { id: number; value: "yes" | "no" | "first"; from: "agent" | "model" | "role" }[] {
    const role = this.role(roleId);
    const model = this.get<{ works: string }>("SELECT works FROM model_works WHERE program = ? AND model = ?", seat.program, this.modelOf(seat.name));
    const [own, its] = [seat.works, model?.works].map((works) => JSON.parse(works ?? "{}") as Exceptions);
    return this.workKinds().map(({ id }) => {
      // Who coordinates is a matter of the role alone, and a coordinator does no tasks and no reviews.
      const fixed = id === COORDINATOR || (role.kind === "coordinator" && id !== UPSTREAM);
      if (!fixed && own![id]) return { id, value: own![id], from: "agent" };
      if (!fixed && its![id]) return { id, value: its![id], from: "model" };
      return { id, value: role.works.includes(id) ? "yes" : "no", from: "role" };
    });
  }
  does(seat: Seat, roleId?: number): number[] {
    return this.worksFrom(seat, roleId).filter((one) => one.value !== "no").map((one) => one.id);
  }
  /** What a member does, in words. */
  private doing(seat: Seat): string {
    const all = this.worksFrom(seat);
    return and(this.workKinds().flatMap(({ id, name }) => { const { value } = all.find((one) => one.id === id)!; return value === "no" ? [] : [value === "first" ? `${name} (first)` : name]; })) || "nothing";
  }
  /** Whether it can have this role with what the leader chose for it. A role that the leader changed is a choice too. */
  private mayBecome(seat: Seat, role: { id: number; kind: Kind }): boolean {
    return role.kind === seat.role || suits(this.does(seat), role.kind) || (!this.role(seat.home_role ?? seat.role_id).ticked && suits(this.does(seat, role.id), role.kind));
  }
  /** Says what a role does, with the numbers of the kinds of work. Or how a model or a member differs from it, with "yes", "no" or "first" by kind. Null: nothing is chosen here. */
  setWorks(actor: Actor, input: { scope?: unknown; target?: unknown; program?: unknown; works?: unknown }): Record<string, never> {
    this.leader(actor);
    const wanted = input.works ?? null, kinds = this.workKinds();
    if (input.scope === "role") {
      const role = this.role(input.target);
      const works = wanted === null ? null : kinds.map((one) => one.id).filter((id) => Array.isArray(wanted) && wanted.includes(id));
      // A coordinator does no tasks and no reviews, so that nobody checks their own plan.
      if (works && (role.kind === "coordinator" ? works.some((one) => ![COORDINATOR, UPSTREAM].includes(one)) || !works.includes(COORDINATOR) : works.includes(COORDINATOR))) throw new BoardError(role.kind === "coordinator" ? `${role.name} plans, and does no tasks and no reviews.` : `${role.name} does not plan. Copy the role Coordinator for that.`);
      if (works && !suits(works, role.kind)) throw new BoardError(`${role.name} is a role for ${role.kind === "pr" ? "reviewing, so leave Reviews" : "tasks, so leave Coding or another kind of task"} on.`);
      this.changingWorks(actor, () => this.run("UPDATE roles SET works = ? WHERE id = ?", works && JSON.stringify(works), role.id));
      this.log(actor.name, "works.role", { target: String(role.id), works: this.workNames(works ?? this.role(role.id).works) });
      return {};
    }
    if (input.scope !== "agent" && input.scope !== "model") throw new BoardError("`scope` is role, model or agent.");
    const seat = input.scope === "agent" ? this.seat(String(input.target ?? "")) : null;
    const works: Exceptions = {};
    for (const [id, value] of Object.entries(typeof wanted === "object" && !Array.isArray(wanted) ? wanted ?? {} : { 0: "" })) {
      const kind = this.workKind(Number(id));
      if (value !== "yes" && value !== "no" && value !== "first") throw new BoardError("An exception is yes, no or first.");
      if (value === "first" && NO_TASK.includes(kind.id)) throw new BoardError(`${kind.name} is no kind of task, so nobody gets it first.`);
      if (kind.id === COORDINATOR) throw new BoardError("Who plans is a matter of the role. Give it the role Coordinator.");
      if (seat?.role === "coordinator" && kind.id !== UPSTREAM) throw new BoardError("A coordinator does no tasks and no reviews, so that nobody checks their own plan.");
      works[id] = value;
    }
    const stored = Object.keys(works).length ? JSON.stringify(works) : null;
    const program = seat ? seat.program : programFrom(input.program, "" as ProgramId), target = seat ? seat.name : text(input.target, "target", 200);
    this.changingWorks(actor, () => {
      if (seat) this.run("UPDATE seats SET works = ? WHERE name = ?", stored, target);
      else {
        this.run("DELETE FROM model_works WHERE program = ? AND model = ?", program, target);
        if (stored) this.run("INSERT INTO model_works VALUES (?, ?, ?)", program, target, stored);
      }
      const idle = this.seats().filter((s) => (seat ? s.name === target : s.program === program && this.modelOf(s.name) === target) && !suits(this.does(s), "dev") && !suits(this.does(s), "pr") && s.role !== "coordinator").map((s) => s.name);
      if (idle.length) throw new BoardError(`Then nothing is left that ${and(idle)} can do. Leave tasks or reviews on.`);
    });
    this.log(actor.name, "works.exception", { scope: input.scope, target, works: kinds.filter((one) => works[one.id]).map((one) => `${one.name}: ${works[one.id]}`) });
    return {};
  }
  /** Adds a kind of work, or changes its name or text. */
  saveWorkKind(actor: Actor, input: { id?: unknown; name?: unknown; text?: unknown }): WorkKind {
    this.leader(actor);
    const words = optional(input.text, "text") ?? "";
    const old = input.id === undefined || input.id === null ? null : this.workKind(input.id);
    const name = old?.builtin ? old.name : text(input.name, "name", 40);
    const plain = name.toLowerCase();
    if (["none", "hard", "3d", "code", "coding"].includes(plain) || this.workKinds().some((one) => one.name.toLowerCase() === plain && one.id !== old?.id)) throw new BoardError("Another kind of work has this name. Pick a different one.");
    return this.change(() => {
      const id = old?.id ?? this.get<{ id: number }>("INSERT INTO work_kinds (name, text) VALUES (?, ?) RETURNING id", name, words)!.id;
      if (old) {
        this.run("UPDATE work_kinds SET name = ?, text = ? WHERE id = ?", name, words, id);
        this.run("UPDATE tasks SET work = ? WHERE work = ? AND work <> ''", name, old.name);
        if (old.name !== name || old.text !== words) this.tellChange(actor, this.seats().filter((s) => s.role === "coordinator" || this.does(s).includes(id)).map((s) => s.name));
      }
      this.log(actor.name, "work.saved", { work: name });
      return this.workKind(id);
    });
  }
  private workKind(id: unknown): WorkKind {
    const kind = this.workKinds().find((one) => one.id === id);
    if (!kind) throw new BoardError("There is no such kind of work.");
    return kind;
  }
  deleteWorkKind(actor: Actor, input: { id?: unknown }): { deleted: string } {
    this.leader(actor);
    const kind = this.workKind(input.id);
    if (kind.builtin) throw new BoardError(`${kind.name} stays. Turn it off for every role if nobody does it.`);
    const marked = this.all<TaskRow>("SELECT * FROM tasks WHERE work = ? AND status NOT IN ('done', 'cancelled') ORDER BY id", kind.name);
    if (marked.length) throw new BoardError(`${marked.map((t) => taskRef(t.id)).join(", ")} ${marked.length === 1 ? "is" : "are"} marked for ${kind.name}. Take that mark away first.`);
    this.changingWorks(actor, () => {
      this.run("UPDATE roles SET works = (SELECT nullif(json_group_array(value), '[]') FROM json_each(roles.works) WHERE value <> ?) WHERE works IS NOT NULL", kind.id);
      for (const table of ["seats", "model_works"]) this.run(`UPDATE ${table} SET works = json_remove(works, ?) WHERE works IS NOT NULL`, `$."${kind.id}"`);
      this.run("UPDATE seats SET works = NULL WHERE works = '{}'");
      this.run("DELETE FROM model_works WHERE works = '{}'");
      this.run("DELETE FROM work_kinds WHERE id = ?", kind.id);
    });
    this.log(actor.name, "work.deleted", { work: kind.name });
    return { deleted: kind.name };
  }
  /** Does something that can change what members do. Their roles and tasks follow, and who has to know it is told. */
  private changingWorks<T>(actor: Actor, change: () => T): T {
    return this.change(() => {
      const now = () => new Map(this.seats().map((s) => [s.name, this.doing(s)]));
      const before = now();
      const done = change();
      const changed = [...now()].filter(([name, does]) => does !== before.get(name));
      if (!changed.length) return done;
      for (const [name] of changed) this.followWorks(name);
      this.tellChange(actor, changed.map(([name]) => name));
      const hear = [...new Set(changed.flatMap(([name]) => this.bosses(name)))].filter((name) => this.seat(name).role === "coordinator");
      const kinds = this.workKinds().filter((one) => !NO_MARK.includes(one.id) && changed.some(([name]) => this.does(this.seat(name)).includes(one.id))).map(mark);
      const marks = kinds.length ? `\n\nLook through the open tasks and mark those that are of such a kind, and only those: edit T-3 --for ${kinds.join(" or ")} --why "why, in one line". New ones the same way: task ... --for ${kinds[0]} --why "...".` : "";
      this.store(BOARD, NEWS, `The leader changed what these do:\n${changed.map(([name, does]) => `- ${name}: ${does}`).join("\n")}${marks}`, hear);
      return done;
    });
  }
  /** Its role becomes one that fits what it does, and what it was given and did not begin goes to somebody who does it. */
  private followWorks(name: string): void {
    const { role } = this.seat(name), does = this.does(this.seat(name)), other = role === "pr" ? "dev" : "pr";
    if (role !== "coordinator" && !suits(does, role) && suits(does, other)) this.becomes(name, other);
    const seat = this.seat(name);
    for (const task of this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'open' AND kind = 'task' AND assignee = ?", name)) if (seat.role === "pr" || this.unfit(seat, task)) this.set(task.id, "open", { assignee: null });
  }
  /** Who is there now and does this kind of work. */
  private canDo(kind: number): Seat[] {
    return this.seats().filter((s) => s.role !== "coordinator" && s.duty === "on" && s.vm && s.thread_id && !s.alert && this.does(s).includes(kind));
  }
  /** Who opens the pull request of a task in somebody else's repository: whoever approves it, or else a reviewer near its author, or else anybody who may. */
  private opensUpstream(task: TaskRow, actor: Actor): string[] {
    const may = this.seats().filter((s) => s.duty === "on" && !s.alert && this.does(s).includes(UPSTREAM));
    const near = this.prFor(task.owner);
    const found = may.find((s) => s.name === actor.name && actor.role === "pr") ?? may.find((s) => near.includes(s.name)) ?? may[0];
    return found ? [found.name] : [];
  }
  private mayOpen(actor: Actor, task: TaskRow): boolean {
    return actor.role === "leader" || !this.target(task)?.upstream || this.does(this.seat(actor.name)).includes(UPSTREAM);
  }
  /** Why a task is not for this member, or null when it is. */
  private unfit(seat: Seat, task: TaskRow): string | null {
    const [does, need, id] = [this.does(seat), this.needs(task.work), taskRef(task.id)];
    if (does.includes(need) || seat.role === "coordinator") return null;
    if (need === CODER) {
      const kinds = this.workKinds().filter((one) => does.includes(one.id) && !NO_MARK.includes(one.id));
      return kinds.length ? `${seat.name} does only ${and(kinds.map((one) => one.name))}, and ${id} is not marked as that. If it is: edit ${id} --for ${mark(kinds[0]!)} --why "why".` : `${seat.name} only reviews.`;
    }
    return `${id} is marked for ${task.work}, so it waits for ${this.canDo(need).map((s) => s.name).join(" or ") || "somebody who does that"}.`;
  }
  /** Those who get such a task before the others. */
  private first(seats: Seat[], task: TaskRow): Seat[] {
    const need = this.needs(task.work);
    return seats.filter((s) => this.worksFrom(s).some((one) => one.id === need && one.value === "first"));
  }
  /** Says once that a task can start and nobody who is there does such work. */
  private tellNobody(task: TaskRow): void {
    const id = taskRef(task.id);
    if (!this.seats().some((s) => s.role !== "coordinator" && s.duty === "on" && s.vm && !s.alert)) return;
    if (this.get("SELECT 1 FROM events WHERE kind = 'work.nobody' AND json_extract(detail, '$.id') = ? AND json_extract(detail, '$.work') = ?", id, task.work)) return;
    this.change(() => {
      this.log("board", "work.nobody", { id, work: task.work });
      const hear = [...new Set([...this.leadersOf(task), "leader"])];
      this.tell(BOARD, task.id, `${id} waits: nobody who is on duty does ${task.work || "Coding"}. The leader turns it on for a role, a model or an agent under Permissions, ${task.work ? "or the coordinator takes the mark away" : "or the coordinator marks it for what somebody does"}: edit ${id} --for ${task.work ? "none" : 'KIND --why "why"'}`, hear, hear);
    });
  }
  /** The mark of a task: a kind of work. Ordinary coding has none. */
  private workOf(actor: Actor, work: unknown, why: unknown): { work: string; work_why: string } {
    const said = optional(work, "for") ?? "";
    const plain = said.toLowerCase();
    if (["", "none", "code", "coder", "coding"].includes(plain)) return { work: "", work_why: "" };
    const known = this.workKinds().filter((one) => !NO_MARK.includes(one.id));
    const found = known.find((one) => one.name.toLowerCase() === plain || one.name.toLowerCase() === `${plain} tasks`)?.name;
    if (!found) throw new BoardError(`There is no kind of work "${said}". There is: ${known.map((one) => one.name).join(", ")}.`);
    const reason = optional(why, "why") ?? "";
    if (!reason && actor.role !== "leader") throw new BoardError(`Say in one line why it is that: --why "...".`);
    return { work: found, work_why: reason.slice(0, 300) };
  }

  /** Takes a member off the team for good. What it wrote stays, and work it had not finished is free again. */
  removeSeat(actor: Actor, input: { name?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const { name, reports_to: boss } = this.seat(String(input.name));
      const coordinators = this.bosses(name);
      const held = this.all<TaskRow>("SELECT * FROM tasks WHERE owner = ? AND status IN ('claimed', 'blocked')", name);
      for (const task of held) this.set(task.id, "open", { owner: null, assignee: null });
      this.run("UPDATE tasks SET blocked_by = NULL, blocked_why = '' WHERE blocked_by = ?", name);
      this.run("UPDATE tasks SET assignee = NULL WHERE assignee = ?", name);
      this.run("UPDATE tasks SET owner = NULL WHERE owner = ?", name);
      this.run("UPDATE seats SET reports_to = ? WHERE reports_to = ?", boss, name);
      for (const channel of this.channels()) {
        const without = (names: string[]) => JSON.stringify(names.filter((n) => n !== name));
        this.run("UPDATE channels SET writers = ?, readers = ? WHERE name = ?", without(channel.writers), without(channel.readers), channel.name);
      }
      this.run("DELETE FROM key_uses WHERE scope = 'seat' AND target = ?", name);
      this.run("DELETE FROM inbox WHERE recipient = ?", name);
      this.run("DELETE FROM output WHERE seat = ?", name);
      this.run("DELETE FROM pictures WHERE name = ?", name);
      this.run("DELETE FROM seats WHERE name = ?", name);
      for (const task of held) this.tell(BOARD, task.id, `${taskRef(task.id)} is free again, because ${name} left the team.`, coordinators);
      this.log(actor.name, "seat.deleted", { seat: name });
      return { deleted: name };
    });
  }

  // ---- seats and login ----

  pictures(): Record<string, string> {
    return Object.fromEntries(this.all<{ name: string; picture: string }>("SELECT * FROM pictures").map((p) => [p.name, p.picture]));
  }
  /** Gives an agent or the leader a picture. An empty one means the face drawn from the name. */
  setPicture(actor: Actor, input: { name?: unknown; picture?: unknown }) {
    this.leader(actor);
    const name = input.name === LEADER.name ? LEADER.name : this.seat(String(input.name)).name;
    const picture = checkPicture(input.picture);
    return this.change(() => {
      if (picture) this.run("INSERT INTO pictures VALUES (?, ?) ON CONFLICT DO UPDATE SET picture = excluded.picture", name, picture);
      else this.run("DELETE FROM pictures WHERE name = ?", name);
      return { saved: true };
    });
  }
  /** Creates a seat, or gives an existing one a new code. A new code locks out the old agent. */
  /** Checks a new name for a member, before anything changes. */
  newName(actor: Actor, input: { name?: unknown; to?: unknown }): { name: string; to: string } {
    this.leader(actor);
    const { name } = this.seat(String(input.name));
    const to = String(input.to ?? "").trim().replace(/^@/, "").toLowerCase();
    if (!NAME.test(to) || RESERVED.has(to)) throw new BoardError("Use a short name such as dev-a: letters, digits and hyphens.");
    if (to !== name && this.seats().some((s) => s.name === to)) throw new BoardError(`There is already an agent named ${to}.`);
    if (this.isChannel(to)) throw new BoardError("A channel has this name. Pick another one.");
    if (to !== name && this.fileRows().some((f) => within(f.path, `agents/${to}`))) throw new BoardError(`The files of an earlier ${to} are still in agents/${to}. Pick another name, or move those files first.`);
    return { name, to };
  }
  /** Gives a member another name. Its login, work, conversations, files and record all go along. Only the words of old messages stay as they were. */
  renameSeat(actor: Actor, input: { name?: unknown; to?: unknown }) {
    const { name, to } = this.newName(actor, input);
    if (name === to) return { seat: to };
    return this.change(() => {
      this.run("PRAGMA defer_foreign_keys = ON");
      this.run("UPDATE seats SET name = ? WHERE name = ?", to, name);
      // It keeps its face, which comes from its first name.
      this.run("INSERT OR IGNORE INTO pictures VALUES (?, ?)", name, `face:${name}`);
      const places: [string, string[]][] = [
        ["pictures", ["name"]],
        ["seats", ["reports_to"]], ["messages", ["sender"]], ["inbox", ["recipient"]], ["tasks", ["assignee", "owner", "reviewer", "created_by", "blocked_by", "closed_by"]], ["needs", ["created_by", "met_by"]], ["steps", ["created_by", "done_by"]],
        ["checkpoints", ["seat"]], ["events", ["actor"]], ["file_versions", ["saved_by"]], ["project_texts", ["saved_by"]], ["output", ["seat"]],
      ];
      for (const [table, columns] of places) for (const column of columns) this.run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, to, name);
      this.run("UPDATE key_uses SET target = ? WHERE scope = 'seat' AND target = ?", to, name);
      for (const key of ["$.seat", "$.to"]) this.run("UPDATE events SET detail = json_set(detail, ?1, ?2) WHERE json_extract(detail, ?1) = ?3", key, to, name);
      for (const { place } of this.all<{ place: string }>("SELECT DISTINCT place FROM messages WHERE place LIKE 'dm:%'")) {
        const pair = place.slice(3).split("+");
        if (pair.includes(name)) this.run("UPDATE messages SET place = ? WHERE place = ?", `dm:${pair.map((n) => (n === name ? to : n)).sort().join("+")}`, place);
      }
      for (const channel of this.channels()) {
        const renamed = (names: string[]) => JSON.stringify(names.map((n) => (n === name ? to : n)));
        this.run("UPDATE channels SET writers = ?, readers = ? WHERE name = ?", renamed(channel.writers), renamed(channel.readers), channel.name);
      }
      const old = `agents/${name}`;
      for (const f of this.fileRows()) if (within(f.path, old)) this.run("UPDATE files SET path = ? WHERE id = ?", `agents/${to}${f.path.slice(old.length)}`, f.id);
      for (const a of this.all<{ task_id: number; path: string }>("SELECT * FROM attachments")) {
        if (within(a.path, old)) this.run("UPDATE OR REPLACE attachments SET path = ? WHERE task_id = ? AND path = ?", `agents/${to}${a.path.slice(old.length)}`, a.task_id, a.path);
      }
      for (const { id, team } of this.all<LineupRow>("SELECT * FROM lineups")) {
        const all = JSON.parse(team) as Team, now = (n: string | null) => (n === name ? to : n);
        this.run("UPDATE lineups SET team = ? WHERE id = ?", JSON.stringify({ ...all, agents: all.agents.map((one) => ({ ...one, seat: now(one.seat)!, reports_to: now(one.reports_to) })) }), id);
      }
      this.log(actor.name, "seat.renamed", { seat: to, from: name });
      this.store(BOARD, `dm:${["leader", to].sort().join("+")}`, `Your name is now ${to}, not ${name}. Your login, tasks and memory are the same, and your folder on the board is now agents/${to}. Run: me - and go on with your work.`, [to]);
      this.store(BOARD, NEWS, `${name} is now called ${to}.`, this.seats().filter((s) => s.name !== to && s.role === "coordinator").map((s) => s.name));
      return { seat: to };
    });
  }
  openSeat(actor: Actor, input: { name?: unknown; role?: unknown; reports_to?: unknown; instructions?: unknown; program?: unknown; choices?: unknown }) {
    this.lead(actor);
    const name = String(input.name ?? "").replace(/^@/, "").toLowerCase();
    if (!NAME.test(name) || RESERVED.has(name)) throw new BoardError("Use a short name such as dev-a: letters, digits and hyphens.");
    return this.change(() => {
      const code = randomBytes(5).toString("hex").toUpperCase();
      const known = this.get<{ role: Role }>("SELECT role FROM seats WHERE name = ?", name);
      if (known) {
        this.mustDirect(actor, name);
        this.run(
          `UPDATE seats SET code_hash = ?, token_hash = NULL, thread_id = NULL, session_id = NULL, sessions = '{}', cwd = NULL, machine = NULL, last_seen = NULL,
             last_wake = NULL, silent_wakes = 0, work_wakes = 0, next_check = 0, alert = NULL WHERE name = ?`,
          hash(code),
          name,
        );
        // Items the old agent was handed but may not have acted on go to the new one.
        this.run("UPDATE inbox SET delivered_at = NULL WHERE recipient = ? AND read_at IS NULL", name);
      } else {
        const role = this.role(input.role ?? "dev");
        if (role.kind === "coordinator") this.leader(actor);
        const boss = this.bossFor(input.reports_to ?? (actor.role === "coordinator" ? actor.name : null));
        if (actor.role === "coordinator" && boss !== actor.name) this.mustDirect(actor, boss ?? "leader");
        if (this.isChannel(name)) throw new BoardError("A channel has this name. Pick another one.");
        this.run(
          "INSERT INTO seats (name, role, role_id, reports_to, instructions, program, choices, code_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          name,
          role.kind,
          role.id,
          boss,
          optional(input.instructions, "instructions") ?? "",
          // The leader can choose before it starts. What a coordinator takes on runs as its role does.
          actor.role === "leader" ? programFrom(input.program, role.program) : role.program,
          JSON.stringify(actor.role === "leader" ? choicesFrom(input.choices) : {}),
          hash(code),
          this.now(),
        );
      }
      this.log(actor.name, known ? "seat.replaced" : "seat.created", { seat: name });
      return { seat: name, code, replaced: !!known };
    });
  }

  /** Lets the coordinator take on a member that the board then gives a VM. The leader's size of the open goals says how many. */
  hire(actor: Actor, input: { name?: unknown; role?: unknown; reports_to?: unknown; instructions?: unknown }): string {
    this.lead(actor);
    const name = String(input.name ?? "").replace(/^@/, "").toLowerCase();
    const others = this.seats().filter((s) => s.name !== name && s.duty === "on");
    const goals = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open'");
    if (!goals.length) throw new BoardError("There is no open goal, so there is nothing to take somebody on for.");
    const most = Math.max(...goals.map((g) => SCALES[g.scale || "normal"]!.agents));
    const same = others.filter((s) => s.role !== "coordinator").map((s) => s.name);
    if (same.length >= most) throw new BoardError(`You have ${same.join(", ")}, and the size that the leader chose allows no more. Give the work to them, or give one of them another role: seat NAME --role ROLE.`);
    const { may, most: vms } = this.vmRule();
    const go = "Plan with the team that you have, and give each member more than one part. Do not try again.";
    if (may === "no") throw new BoardError(`The leader makes the VMs, so nobody can be taken on. ${go}`);
    if (vms && this.vms().length >= vms) throw new BoardError(`The leader allows ${vms} VM${vms > 1 ? "s" : ""}, and they are all there. ${go}`);
    if (may === "ask") {
      if (this.seats().some((s) => s.name === name)) throw new BoardError(`The leader was asked for a VM for ${name}, and decides. Go on with the team that you have.`);
      const { seat } = this.openSeat(actor, { ...input, name });
      this.change(() => this.store(BOARD, "#alerts", `${actor.name} wants to take on ${seat}, who needs a VM. Open ${seat} in Chat, then Settings, to give it one, or delete it there.`, ["leader"]));
      return seat;
    }
    return this.openSeat(actor, { ...input, name }).seat;
  }

  /** `from` is the VM whose connection the call came through, or null for this PC. */
  join(input: { code?: unknown; thread?: unknown; cwd?: unknown; machine?: unknown }, from: string | null = null) {
    const code = String(input.code ?? "").trim().toUpperCase();
    return this.change(() => {
      const found = this.get<{ name: string }>("SELECT name FROM seats WHERE code_hash = ?", hash(code));
      if (!found) throw new BoardError("This code is unknown or was already used. Ask the coordinator for a new one.");
      this.mustComeFrom(found.name, from);
      const token = randomBytes(32).toString("base64url");
      this.run(
        "UPDATE seats SET code_hash = NULL, token_hash = ?, thread_id = ?, cwd = ?, machine = ?, last_seen = ? WHERE name = ?",
        hash(token),
        optional(input.thread, "thread"),
        optional(input.cwd, "cwd"),
        optional(input.machine, "machine"),
        this.now(),
        found.name,
      );
      this.log(found.name, "seat.joined", {});
      return { token, ...this.briefing(found.name) };
    });
  }

  /** A member of a VM is only itself there, so a login or code copied to another machine is useless. */
  private mustComeFrom(name: string, from: string | null): void {
    const { vm } = this.seat(name);
    if (vm !== from) throw new BoardError(vm ? `${name} belongs in the VM ${vm}. Start its agent there.` : `${name} does not belong in the VM ${from}.`);
  }

  /** The seat a login belongs to. Every contact also counts as a sign of life. */
  login(token: string, from: string | null = null): Actor {
    const seat = token && this.get<Actor>("SELECT name, role FROM seats WHERE token_hash = ?", hash(token));
    if (!seat) throw new BoardError("You are not joined, or this seat was given to a new agent. If you have a code, run: join CODE. If not, stop work.");
    this.mustComeFrom(seat.name, from);
    this.run("UPDATE seats SET last_seen = ?, silent_wakes = 0, alert = NULL WHERE name = ?", this.now(), seat.name);
    return { name: seat.name, role: seat.role };
  }

  // ---- VMs ----

  vms() {
    return this.all<Omit<Vm, "programs" | "dynamic"> & { programs: string; dynamic: number }>("SELECT * FROM vms ORDER BY name").map((vm) => ({ ...vm, dynamic: !!vm.dynamic, programs: JSON.parse(vm.programs) as string[], seat: this.memberIn(vm.name) }));
  }
  /** Whether a VM was never ready: it is still being set up for the first time. */
  isFresh(vm: { name: string; state: Vm["state"] }): boolean {
    // A deleted VM may have had the same name.
    return vm.state !== "ready" && !this.get(`SELECT 1 FROM events WHERE kind = 'vm.ready' AND json_extract(detail, '$.vm') = ?1
      AND seq > coalesce((SELECT max(seq) FROM events WHERE kind = 'vm.added' AND json_extract(detail, '$.vm') = ?1), 0) LIMIT 1`, vm.name);
  }
  memberIn(vm: string): string | null {
    return this.get<{ name: string }>("SELECT name FROM seats WHERE vm = ?", vm)?.name ?? null;
  }
  /** What a new VM is made of when nothing else is asked for. */
  usualDesign(): Design {
    return { ...STANDARD, ...JSON.parse(this.setting("vm") || "{}") };
  }
  setUsualDesign(actor: Actor, next: Design): void {
    this.leader(actor);
    this.change(() => {
      this.run("INSERT INTO settings (key, value) VALUES ('vm', ?) ON CONFLICT DO UPDATE SET value = excluded.value", JSON.stringify(next));
      this.log(actor.name, "vm.usual", next);
    });
  }
  /** Whether the coordinator may take on members that need a new VM, and how many VMs there may be at most (0: as many as fit). */
  vmRule(): { may: "yes" | "ask" | "no"; most: number } {
    return { may: "yes", most: 0, ...JSON.parse(this.setting("vm-rule") || "{}") };
  }
  setVmRule(actor: Actor, input: { may?: unknown; most?: unknown }): void {
    this.leader(actor);
    const may = String(input.may) as "yes" | "ask" | "no";
    const most = Number(input.most || 0);
    if (!["yes", "ask", "no"].includes(may)) throw new BoardError("Choose yes, ask or no.");
    if (!Number.isInteger(most) || most < 0 || most > 99) throw new BoardError("Give a whole number of VMs, or leave it empty.");
    this.change(() => {
      this.run("INSERT INTO settings (key, value) VALUES ('vm-rule', ?) ON CONFLICT DO UPDATE SET value = excluded.value", JSON.stringify({ may, most }));
      this.log(actor.name, "vm.rule", { may, most });
    });
  }
  /** Notes what a VM is made of. Its programs are installed, or tried again, after this. */
  setDesign(actor: Actor, name: string, next: Design): void {
    this.leader(actor);
    this.change(() => {
      this.run("UPDATE vms SET processors = ?, memory = ?, dynamic = ?, disk = ?, programs = ?, programs_note = '' WHERE name = ?", next.processors, next.memory, Number(next.dynamic), next.disk, JSON.stringify(next.programs), name);
      this.log(actor.name, "vm.changed", { vm: name, ...next });
    });
  }
  /** Gives a VM another name on the board. Windows, the network and the events keep the first one. */
  renameVm(actor: Actor, input: { name?: unknown; label?: unknown }): void {
    this.leader(actor);
    const vms = this.vms();
    const vm = vms.find((v) => v.name === input.name);
    if (!vm) throw new BoardError("There is no such VM.");
    const label = text(input.label, "name", 40);
    if (vms.some((v) => v !== vm && [v.name, v.label].some((other) => other.toLowerCase() === label.toLowerCase()))) throw new BoardError(`There is already a VM named ${label}.`);
    this.change(() => this.run("UPDATE vms SET label = ? WHERE name = ?", label === vm.name ? "" : label, vm.name));
  }
  noteProgramsOf(name: string, note: string): void {
    this.change(() => this.run("UPDATE vms SET programs_note = ? WHERE name = ?", note.slice(0, 600), name));
  }
  /** The name of a new VM: the one asked for, or the next free one. */
  nameForVm(wanted: unknown, seat: string | null = null): string {
    const taken = new Set(this.vms().map((vm) => vm.name));
    if (wanted === undefined || wanted === null || wanted === "") {
      // Other boards on this PC have VMs too, and this one cannot see their names. So a part of it is random.
      const about = /^[a-z][a-z0-9-]*/.exec(seat ?? "")?.[0].slice(0, 9).replace(/-+$/, "") || "agent";
      let name: string;
      do name = `${about}-${[...randomBytes(5)].map((byte) => "abcdefghijkmnpqrstuvwxyz23456789"[byte % 32]).join("")}`; while (taken.has(name));
      return name;
    }
    const name = String(wanted);
    if (!/^[a-z][a-z0-9-]{0,14}$/.test(name)) throw new BoardError("The name of a VM starts with a small letter and has at most 15 small letters, digits and hyphens.");
    if (taken.has(name)) throw new BoardError(`There is already a VM named ${name}.`);
    return name;
  }
  addVm(actor: Actor, input: { name?: unknown; address?: unknown; design?: Design }) {
    this.leader(actor);
    const { processors, memory, dynamic, disk, programs } = input.design ?? design({}, STANDARD);
    const [name, address] = [String(input.name), String(input.address)];
    // This range is the private network that vm/create-vm.ps1 makes.
    if (!/^[a-z][a-z0-9-]{0,14}$/.test(name) || !/^10\.87\.0\.(1[1-9]|[2-9]\d|1\d\d|2[0-4]\d|250)$/.test(address)) throw new BoardError("Give a VM name and its address, 10.87.0.11 to 10.87.0.250.");
    if (this.vms().some((vm) => vm.name === name || vm.address === address)) throw new BoardError("There is already a VM with this name or address.");
    return this.change(() => {
      this.run("INSERT INTO vms (name, address, since, processors, memory, dynamic, disk, programs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", name, address, this.now(), processors, memory, Number(dynamic), disk, JSON.stringify(programs));
      this.log(actor.name, "vm.added", { vm: name });
      return { vm: name };
    });
  }
  /** Forgets a VM that was deleted. A member that lived there stays on the team, without a machine. */
  removeVm(actor: Actor, name: string): void {
    this.leader(actor);
    const member = this.memberIn(name);
    if (member) this.setVm(actor, { seat: member, vm: "" });
    this.change(() => {
      this.run("DELETE FROM vms WHERE name = ?", name);
      this.run("DELETE FROM vm_mcp WHERE vm = ?", name);
      this.run("DELETE FROM vm_setups WHERE vm = ?", name);
      this.log(actor.name, "vm.deleted", { vm: name });
    });
  }
  /** Moves a member into a VM, or out of it. The agent it had is locked out: a new one starts there. */
  setVm(actor: Actor, input: { seat?: unknown; vm?: unknown }) {
    this.leader(actor);
    const seat = this.seat(String(input.seat));
    const name = optional(input.vm, "vm");
    if (name && !this.vms().some((vm) => vm.name === name)) throw new BoardError(`There is no VM named "${name}".`);
    if (name && name !== seat.vm && this.vms().some((vm) => vm.name === name && vm.problem)) throw new BoardError(`${name} has a problem. Choose another VM.`);
    const other = name && this.memberIn(name);
    if (other && other !== seat.name) throw new BoardError(`${name} is already used by ${other}. Each VM holds one member.`);
    if (name === seat.vm) return { seat: seat.name, vm: name };
    this.change(() => {
      this.run("UPDATE seats SET vm = ? WHERE name = ?", name, seat.name);
      this.log(actor.name, "seat.moved", { seat: seat.name, to: name });
    });
    return { ...this.openSeat(actor, { name: seat.name }), vm: name };
  }
  noteVm(name: string, state: Vm["state"], note = ""): void {
    const vm = this.vms().find((v) => v.name === name);
    if (!vm || (vm.state === state && vm.note === note)) return;
    this.change(() => {
      this.run("UPDATE vms SET state = ?, note = ?, since = ? WHERE name = ?", state, note, vm.state === state ? vm.since : this.now(), name);
      if (state === "ready") {
        this.run("UPDATE vms SET problem = NULL WHERE name = ?", name);
        // Its agent was looked at while the VM was not there yet, such as when the board starts.
        this.run("UPDATE seats SET next_check = 0 WHERE vm = ?", name);
      }
      if (vm.state !== state) this.log("board", `vm.${state}`, { vm: name });
    });
  }
  /** Notes that a VM cannot be brought up. The first time it tells the leader and the coordinator. */
  vmProblem(name: string, problem: string): void {
    const vm = this.vms().find((v) => v.name === name);
    if (!vm || vm.problem === problem) return;
    this.change(() => {
      this.run("UPDATE vms SET problem = ? WHERE name = ?", problem, name);
      if (vm.problem || !vm.seat) return;
      this.log("board", "vm.problem", { vm: name, problem });
      this.store({ name: "board", role: "leader" }, "#alerts",
        `${vm.seat}: its VM ${name} has a problem. ${problem} The board keeps trying. To move ${vm.seat} to a new VM, its coordinator runs: new-vm ${vm.seat}. The leader can do it on the page of ${vm.seat}.`,
        ["leader", ...this.bosses(vm.seat)]);
    });
  }
  /** A new VM costs disk and memory, and leaves behind what was not saved. So an agent needs a good reason, and gets one only once a day per member. */
  mayReplaceVm(actor: Actor, input: { seat?: unknown; note?: unknown }): { seat: string; vm: string; why: string | null } {
    const why = optional(input.note, "note");
    const seat = this.seat(String(input.seat ?? "").replace(/^@/, ""));
    this.mustDirect(actor, seat.name);
    const vm = this.vms().find((v) => v.name === seat.vm);
    if (!vm) throw new BoardError(`${seat.name} has no VM.`);
    const last = this.get<{ at: number }>("SELECT max(at) at FROM events WHERE kind = 'vm.replaced' AND json_extract(detail, '$.seat') = ?", seat.name)?.at;
    if (actor.role !== "leader" && last && this.now() - last < 24 * 60 * 60_000) throw new BoardError(`${seat.name} already got a new VM in the last 24 hours. Ask the leader.`);
    if (actor.role !== "leader" && !vm.problem) {
      if (!why) throw new BoardError("The VM answers, so say why it must go: --note \"...\".");
      const task = this.current(seat.name);
      const saved = !task || (task.saved_at ?? 0) > this.now() - JUST_SAVED;
      const { checks, since, restarted } = this.silence(seat.name);
      const hangs = checks >= HANGS.checks && this.now() - since >= HANGS.time && restarted;
      // Nothing is lost when it has just saved. When it cannot save any more, that has to be sure first.
      if (!saved && !hangs) {
        throw new BoardError(`${seat.name} works on ${taskRef(task.id)} and has not saved in the last ${JUST_SAVED / 60_000} minutes. Tell it to push its branches and save, then try again. If it does not answer, first run: restart ${seat.name} - and check it ${HANGS.checks} times over ${HANGS.time / 60_000} minutes. Quiet checks so far: ${checks}${restarted ? ", and it was restarted" : ""}.`);
      }
    }
    return { seat: seat.name, vm: vm.name, why };
  }
  /** How long an agent has shown no sign of life, and what was done about it since. */
  private silence(name: string): { checks: number; since: number; restarted: boolean } {
    const said = this.get<{ at: number | null }>("SELECT max(at) at FROM output WHERE seat = ? AND kind IN ('agent', 'thought', 'tool', 'plan')", name)?.at ?? 0;
    const life = Math.max(this.seat(name).last_seen ?? 0, said);
    const count = (kind: string, after = life) => this.get<{ n: number; first: number | null }>("SELECT count(*) n, min(at) first FROM events WHERE kind = ? AND at > ? AND json_extract(detail, '$.seat') = ?", kind, after, name)!;
    // Moments after it did something, nobody can call it silent.
    const checks = count("seat.checked", life + QUIET);
    return { checks: checks.n, since: checks.first ?? this.now(), restarted: count("seat.restarted").n > 0 };
  }
  /** A look at a member, for whoever directs it. The board reminds a coordinator to look again while there is no sign of life. */
  check(actor: Actor, input: { seat?: unknown }, now: { state: string; doing: string; since: number } | null) {
    const seat = this.seat(String(input.seat ?? "").replace(/^@/, ""));
    this.mustDirect(actor, seat.name);
    return this.change(() => {
      this.log(actor.name, "seat.checked", { seat: seat.name });
      const { checks, restarted } = this.silence(seat.name);
      const ago = (at: number | null | undefined) => (at ? `${Math.max(0, Math.round((this.now() - at) / 60_000))} minutes ago` : "never");
      const vm = this.vms().find((v) => v.name === seat.vm);
      const task = this.current(seat.name);
      const last = this.get<{ at: number; title: string }>("SELECT at, title FROM output WHERE seat = ? AND kind IN ('agent', 'thought', 'tool', 'plan') ORDER BY id DESC LIMIT 1", seat.name);
      return {
        seat: seat.name,
        duty: seat.duty,
        vm: !vm ? "none" : vm.problem ? `problem: ${vm.problem}` : vm.state === "ready" ? "running and answers" : "does not answer now",
        agent: !now ? "unknown" : `${now.state}${now.doing ? `: ${now.doing}` : ""}${now.since ? `, since ${ago(now.since)}` : ""}`,
        used_the_board: ago(seat.last_seen),
        last_did_something: last ? `${ago(last.at)}${last.title ? `: ${last.title.slice(0, 120)}` : ""}` : "never",
        unread_messages: this.waiting(seat.name),
        task: task ? `${taskRef(task.id)} (${task.status}), saved ${ago(task.saved_at)}` : null,
        quiet_checks: checks,
        advice: checks === 0 ? "It is alive." : !task && !this.waiting(seat.name) && now?.state !== "busy" && now?.state !== "starting" ? "It has nothing to do, so it sleeps. Send it a message or a task and it wakes." : `No sign of life since your ${checks === 1 ? "last look" : `last ${checks} looks`}. A long command, such as a build, is normal. The board reminds you to look again in ${REMIND / 60_000} minutes, so end your turn. ${
          restarted ? `After ${HANGS.checks} quiet checks over ${HANGS.time / 60_000} minutes you may give it a clean VM: new-vm ${seat.name} --note "why"` : `If it should have answered by now: restart ${seat.name}`}.`,
      };
    });
  }
  restarted(actor: Actor, input: { seat?: unknown }): string {
    const { name } = this.seat(String(input.seat ?? "").replace(/^@/, ""));
    this.mustDirect(actor, name);
    this.change(() => {
      // The board may wake it again: the restart may have helped.
      this.run("UPDATE seats SET alert = NULL, silent_wakes = 0, work_wakes = 0, next_check = 0 WHERE name = ?", name);
      this.log(actor.name, "seat.restarted", { seat: name });
    });
    return name;
  }
  /** Wakes a coordinator to look again at a member that was silent, so it does not have to wait for that. */
  remindChecks(): void {
    for (const { name } of this.seats()) {
      const { checks } = this.silence(name);
      if (!checks || !(this.current(name) || this.waiting(name))) continue;
      const last = this.get<{ seq: number; at: number; actor: string }>("SELECT seq, at, actor FROM events WHERE kind = 'seat.checked' AND json_extract(detail, '$.seat') = ? ORDER BY seq DESC LIMIT 1", name)!;
      if (last.actor === "leader" || this.now() - last.at < REMIND || this.now() - last.at > 6 * REMIND || !this.seats().some((s) => s.name === last.actor)) continue;
      if (this.get("SELECT 1 FROM events WHERE kind = 'seat.reminded' AND seq > ? AND json_extract(detail, '$.seat') = ?", last.seq, name)) continue;
      this.change(() => {
        this.log("board", "seat.reminded", { seat: name });
        this.store(BOARD, `dm:${[last.actor, name].sort().join("+")}`, `${name} still shows no sign of life. Look again: check ${name}`, [last.actor]);
      });
    }
  }
  replacingVm(actor: Actor, seat: string, vm: string, why: string | null = null): void {
    this.change(() => {
      this.log(actor.name, "vm.replaced", { seat, vm, ...(why ? { why } : {}) });
      if (actor.role !== "leader") this.store(BOARD, "#alerts", `${actor.name} gives ${seat} a clean VM.${why ? ` Reason: ${why}` : ""} The old one, ${vm}, is switched off and stays until you delete it.`, ["leader"]);
      this.run("UPDATE vms SET problem = ? WHERE name = ?", `${seat} moves to another VM. This takes a few minutes.`, vm);
    });
  }

  // ---- agents that the board runs itself ----

  /** `choices` is what it should run with: its own choice, or else the default of its role, when that is for the same program. */
  agentOf(name: string): { session: string | null; program: ProgramId; choices: Record<string, string>; own: Record<string, string> } {
    const { session_id, choices } = this.get<{ session_id: string | null; choices: string }>("SELECT session_id, choices FROM seats WHERE name = ?", name)!;
    const own = JSON.parse(choices) as Record<string, string>;
    const { program, role_id } = this.seat(name);
    const role = this.role(role_id);
    return { session: session_id, program, choices: { ...(role.program === program ? role.choices : {}), ...own }, own };
  }
  /** Puts a member on another program. That one knows nothing of its conversations and models, so it begins anew. Says whether anything changed. */
  setProgram(actor: Actor, input: { seat?: unknown; program?: unknown; choices?: unknown }): boolean {
    this.leader(actor);
    const seat = this.seat(String(input.seat));
    const program = programFrom(input.program, seat.program);
    if (program === seat.program) {
      // It stays, so what waited for the end of its turn is off.
      if (seat.next) this.change(() => this.run("UPDATE seats SET next = NULL WHERE name = ?", seat.name));
      return false;
    }
    return this.changingWorks(actor, () => {
      this.run("UPDATE seats SET runs_model = '' WHERE name = ?", seat.name);
      this.run("UPDATE seats SET program = ?, choices = ?, next = NULL, session_id = NULL, sessions = '{}' WHERE name = ?", program, JSON.stringify(input.choices ?? {}), seat.name);
      // A server may need something else for this program, so the VM tries them again.
      this.run("DELETE FROM vm_mcp WHERE vm = ?", seat.vm);
      this.log(actor.name, "seat.program", { seat: seat.name, program: PROGRAMS[program] });
      return true;
    });
  }

  // ---- saved setups of the team ----

  /** What everybody has now. What an agent changes to when its turn is over counts already. */
  private team(): Team {
    return {
      agents: this.seats().map((s) => {
        const next = s.next === null ? { program: s.program, choices: this.agentOf(s.name).own } : JSON.parse(s.next) as Pick<TeamAgent, "program" | "choices">;
        return { seat: s.name, role: s.home_role ?? s.role_id, reports_to: s.reports_to, duty: s.duty, program: next.program, choices: next.choices, works: s.works === null ? null : JSON.parse(s.works) as Exceptions };
      }),
      roles: this.roles().map((r) => ({ id: r.id, works: r.ticked ? r.works : null, program: r.program, choices: r.choices })),
      models: this.modelWorks().map((one) => ({ ...one, works: JSON.parse(one.works) as Exceptions })),
    };
  }
  /** What the team becomes with a saved setup. Whoever joined later stays as it is, and what is gone since is left out. */
  private teamWith(saved: Team, now: Team): Team {
    const kinds = this.workKinds().map((one) => one.id), roles = this.roles();
    const listed = (works: number[] | null) => { const left = works?.filter((id) => kinds.includes(id)); return left?.length ? left : null; };
    const known = (works: Exceptions | null) => { const left = Object.entries(works ?? {}).filter(([id]) => kinds.includes(Number(id))); return left.length ? Object.fromEntries(left) : null; };
    const agents = now.agents.map((is) => {
      const was = saved.agents.find((one) => one.seat === is.seat);
      return was ? { ...was, role: roles.some((r) => r.id === was.role) ? was.role : is.role, works: known(was.works) } : is;
    });
    const coordinates = (name: string) => { const one = agents.find((a) => a.seat === name); return !!one && roles.find((r) => r.id === one.role)?.kind === "coordinator"; };
    return {
      agents: agents.map((one) => (one.reports_to && !coordinates(one.reports_to) ? { ...one, reports_to: null } : one)),
      roles: now.roles.map((is) => { const was = saved.roles.find((one) => one.id === is.id); return was ? { ...was, works: listed(was.works) } : is; }),
      models: saved.models.flatMap((one) => { const works = known(one.works); return works ? [{ ...one, works }] : []; }),
    };
  }
  /** What is different between two, one by one. */
  private teamChanges(from: Team, to: Team): { scope: string; who: string; field: string; from: unknown; to: unknown }[] {
    const all: { scope: string; who: string; field: string; from: unknown; to: unknown }[] = [];
    const note = (scope: string, who: string, field: string, a: unknown, b: unknown) => { if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) all.push({ scope, who, field, from: a ?? null, to: b ?? null }); };
    for (const one of to.agents) {
      const was = from.agents.find((a) => a.seat === one.seat)!;
      for (const field of ["role", "reports_to", "duty", "program"] as const) note("agent", one.seat, field, was[field], one[field]);
      for (const field of ["model", "thinking"]) note("agent", one.seat, field, was.choices[field], one.choices[field]);
      note("agent", one.seat, "works", was.works, one.works);
    }
    for (const one of to.roles) {
      const was = from.roles.find((r) => r.id === one.id)!;
      note("role", String(one.id), "program", was.program, one.program);
      for (const field of ["model", "thinking"]) note("role", String(one.id), field, was.choices[field], one.choices[field]);
      note("role", String(one.id), "works", was.works, one.works);
    }
    const same = (a: { program: string; model: string }) => (b: { program: string; model: string }) => a.program === b.program && a.model === b.model;
    for (const one of to.models) note("model", one.model, "works", from.models.find(same(one))?.works, one.works);
    for (const one of from.models) if (!to.models.some(same(one))) note("model", one.model, "works", one.works, null);
    return all;
  }
  /** Every saved setup, with what changes when the leader switches to it. */
  lineups() {
    const now = this.team();
    return this.all<LineupRow>("SELECT * FROM lineups ORDER BY name").map(({ id, name, team, saved_at }) => {
      const saved = JSON.parse(team) as Team;
      return { id, name, saved_at, changes: this.teamChanges(now, this.teamWith(saved, now)),
        gone: saved.agents.map((one) => one.seat).filter((seat) => !now.agents.some((one) => one.seat === seat)),
        joined: now.agents.map((one) => one.seat).filter((seat) => !saved.agents.some((one) => one.seat === seat)) };
    });
  }
  private lineup(input: { id?: unknown }): LineupRow {
    const row = this.get<LineupRow>("SELECT * FROM lineups WHERE id = ?", Number(input.id) || 0);
    if (!row) throw new BoardError("There is no such setup.");
    return row;
  }
  /** Saves the team as it is under a name. With an `id` it renames that setup, and with `now` too it holds the team as it is now. */
  saveLineup(actor: Actor, input: { id?: unknown; name?: unknown; now?: unknown }): { id: number } {
    this.leader(actor);
    const old = input.id === undefined || input.id === null ? null : this.lineup(input);
    const name = text(input.name ?? old?.name, "name", 40);
    if (this.get("SELECT 1 FROM lineups WHERE name = ? AND id IS NOT ?", name, old?.id ?? null)) throw new BoardError("Another setup has this name. Pick a different one.");
    return this.change(() => {
      const team = old && !input.now ? old.team : JSON.stringify(this.team()), at = old && !input.now ? old.saved_at : this.now();
      const { id } = old
        ? this.get<{ id: number }>("UPDATE lineups SET name = ?, team = ?, saved_at = ? WHERE id = ? RETURNING id", name, team, at, old.id)!
        : this.get<{ id: number }>("INSERT INTO lineups (name, team, saved_at) VALUES (?, ?, ?) RETURNING id", name, team, at)!;
      this.log(actor.name, "lineup.saved", { name });
      return { id };
    });
  }
  deleteLineup(actor: Actor, input: { id?: unknown }) {
    this.leader(actor);
    const { id, name } = this.lineup(input);
    return this.change(() => {
      this.run("DELETE FROM lineups WHERE id = ?", id);
      this.log(actor.name, "lineup.deleted", { name });
      return { deleted: name };
    });
  }
  /** Gives everybody what a saved setup says. An agent gets another program when its turn is over, because its conversation ends with that. Says who goes on duty. */
  useLineup(actor: Actor, input: { id?: unknown }): { on: string[] } {
    this.leader(actor);
    const row = this.lineup(input), now = this.team(), then = this.teamWith(JSON.parse(row.team) as Team, now);
    this.changingWorks(actor, () => {
      const did = new Map(this.seats().map((s) => [s.name, this.doing(s)])), placed: string[] = [];
      for (const role of then.roles) this.run("UPDATE roles SET works = ?, program = ?, choices = ? WHERE id = ?", role.works && JSON.stringify(role.works), role.program, JSON.stringify(role.choices), role.id);
      this.run("DELETE FROM model_works");
      for (const one of then.models) this.run("INSERT INTO model_works VALUES (?, ?, ?)", one.program, one.model, JSON.stringify(one.works));
      for (const to of then.agents) {
        const is = now.agents.find((one) => one.seat === to.seat)!, seat = this.seat(to.seat), role = this.role(to.role);
        if (to.role !== is.role) {
          // A reviewer does no tasks, so what waited for it is for somebody else.
          if (role.kind === "pr" && seat.role !== "pr") this.run("UPDATE tasks SET assignee = NULL WHERE assignee = ? AND status = 'open'", seat.name);
          this.run("UPDATE seats SET role = ?, role_id = ?, home_role = NULL WHERE name = ?", role.kind, role.id, seat.name);
        }
        if (to.role !== is.role || to.reports_to !== is.reports_to) {
          placed.push(seat.name);
          this.log(actor.name, "seat.placed", { seat: seat.name, role: role.name, reports_to: to.reports_to ?? "leader" });
        }
        this.run("UPDATE seats SET reports_to = ?, works = ? WHERE name = ?", to.reports_to, to.works && JSON.stringify(to.works), seat.name);
        if (to.program !== seat.program) this.run("UPDATE seats SET next = ? WHERE name = ?", JSON.stringify({ program: to.program, choices: to.choices }), seat.name);
        else this.run("UPDATE seats SET next = NULL, choices = ? WHERE name = ?", JSON.stringify(to.choices), seat.name);
      }
      // Whoever does other work now hears of that anyway.
      this.tellChange(actor, placed.filter((name) => this.doing(this.seat(name)) === did.get(name)));
      this.log(actor.name, "lineup.used", { name: row.name });
    });
    const turned = then.agents.filter((to) => to.duty !== now.agents.find((one) => one.seat === to.seat)!.duty);
    for (const { seat, duty } of turned) this.setDuty(actor, { seat, duty });
    return { on: turned.filter((one) => one.duty === "on").map((one) => one.seat) };
  }
  /** Tells the leader that an agent could not go on with the program that it changed to. */
  nextFailed(name: string, why: string): void {
    this.change(() => this.store(BOARD, "#alerts", `${name} could not start with its saved setup: ${why}`, ["leader"]));
  }
  /** Notes that a turn began or ended. A turn that never ended was cut off, also by a restart of the board. */
  noteTurn(session: string, going: boolean): void {
    if (going) this.run("INSERT INTO settings VALUES (?1, '1') ON CONFLICT (key) DO NOTHING", `turn:${session}`);
    else this.run("DELETE FROM settings WHERE key = ?", `turn:${session}`);
  }
  turnOpen(name: string): boolean {
    const { session } = this.agentOf(name);
    return !!session && this.setting(`turn:${session}`) !== "";
  }
  /** Its conversations, by the folder in ~/src where each began. */
  private sessions(name: string): Record<string, string> {
    return JSON.parse(this.get<{ sessions: string }>("SELECT sessions FROM seats WHERE name = ?", name)!.sessions);
  }
  sessionIn(name: string, folder: string): string | null {
    return this.sessions(name)[folder] ?? null;
  }
  /** The folder of the conversation it is in. */
  folderNow(name: string): string {
    const { session } = this.agentOf(name);
    return Object.entries(this.sessions(name)).find(([, one]) => one === session)?.[0] ?? "";
  }
  setSession(name: string, session: string, folder = ""): void {
    this.run("UPDATE seats SET session_id = ?, sessions = ? WHERE name = ?", session, JSON.stringify({ ...this.sessions(name), [folder]: session }), name);
  }
  /** The task that it is at or could start now, and the folder of that project's code in ~/src. A coordinator looks after all projects, so it stays in ~/src. */
  workplace(name: string): { task: number; folder: string } | undefined {
    if (this.seat(name).role === "coordinator") return undefined;
    const task = this.current(name) ?? this.handedIn(name)[0] ?? this.ready(name);
    const project = task && this.projectOf(task);
    return project && task && this.target(task) ? { task: task.id, folder: project.folder } : undefined;
  }
  /** Without a value it follows its role again. */
  setChoice(name: string, id: string, value: string): void {
    this.changingWorks(LEADER, () => {
      if (!value) this.run("UPDATE seats SET choices = json_remove(choices, '$.' || ?) WHERE name = ?", id, name);
      else this.run("UPDATE seats SET choices = json_set(choices, '$.' || ?, ?) WHERE name = ?", id, value, name);
    });
  }
  /** The model that its program says it runs on. */
  noteModel(name: string, model: string): void {
    if (this.seat(name).runs_model !== model) this.changingWorks(LEADER, () => this.run("UPDATE seats SET runs_model = ? WHERE name = ?", model, name));
  }
  /** Adds a piece of an agent's output, or changes the piece with the same key. */
  addOutput(seat: string, piece: { kind: OutputKind; key: string | null; text: string; title?: string; status?: string; append?: boolean }): void {
    // An agent may print the key it was given. It must not stay in the database.
    const text = piece.text.replace(/\b(github_pat_|gh[a-z]_)\w{16,}/g, "$1[hidden]").replace(/\b(sk-(?:ant|proj)-)[\w-]{16,}/g, "$1[hidden]").replace(/\beyJ[\w-]{16,}\.eyJ[\w-]{16,}\.[\w-]+/g, "[hidden]");
    const { rev } = this.get<{ rev: number }>("SELECT coalesce(max(rev), 0) + 1 rev FROM output WHERE seat = ?", seat)!;
    this.run(
      `INSERT INTO output (seat, rev, at, kind, key, title, status, text) VALUES (?1, ?2, ?3, ?4, ?5, coalesce(?6, ''), coalesce(?7, ''), ?8)
         ON CONFLICT (seat, key) DO UPDATE SET rev = ?2, at = CASE WHEN ?4 = 'plan' THEN ?3 ELSE at END, title = coalesce(?6, title), status = coalesce(?7, status),
           text = CASE WHEN ?9 THEN text || ?8 WHEN ?8 = '' THEN text ELSE ?8 END`,
      seat, rev, this.now(), piece.kind, piece.key, piece.title ?? null, piece.status ?? null, text, piece.append ? 1 : 0,
    );
    // Commands and thoughts are counted apart from what was said, so many of them do not push out the conversation.
    if (rev % 200 === 0) for (const work of [0, 1]) this.run("DELETE FROM output WHERE seat = ?1 AND (kind IN ('tool', 'thought')) = ?2 AND id < (SELECT id FROM output WHERE seat = ?1 AND (kind IN ('tool', 'thought')) = ?2 ORDER BY id DESC LIMIT 1 OFFSET 2000)", seat, work);
  }
  /** A tool that was still running when the turn ended will not report back. */
  closeOutput(seat: string): void {
    const { rev } = this.get<{ rev: number }>("SELECT coalesce(max(rev), 0) + 1 rev FROM output WHERE seat = ?", seat)!;
    this.run("UPDATE output SET status = 'stopped', rev = ? WHERE seat = ? AND kind = 'tool' AND status IN ('pending', 'in_progress')", rev, seat);
  }
  /** The newest output, or what changed after `after`. */
  output(input: { seat?: unknown; after?: unknown }): OutputRow[] {
    const { name } = this.seat(String(input.seat));
    const last = (work: number) => this.all<OutputRow>("SELECT id, rev, at, kind, title, status, text FROM output WHERE seat = ? AND rev > ? AND (kind IN ('tool', 'thought')) = ? ORDER BY id DESC LIMIT 400", name, Number(input.after) || 0, work);
    return [...last(0), ...last(1)].sort((a, b) => a.id - b.id).map((row) => (row.kind === "board" && / new board items?\. /.test(row.text) ? { ...row, about: this.wokeFor(name, row.at) } : row));
  }
  /** The messages that woke a member at this moment: those that it had not fetched by then. */
  private wokeFor(name: string, at: number) {
    return this.all<MessageRow>(
      `SELECT m.* FROM inbox i JOIN messages m ON m.id = i.message_id
       WHERE i.recipient = ?1 AND i.quiet = 0 AND m.created_at <= ?2 AND (i.delivered_at IS NULL OR i.delivered_at >= ?2) ORDER BY m.id LIMIT 20`, name, at)
      .map((m) => ({ id: `M-${m.id}`, from: m.sender, text: m.text }));
  }

  // ---- keys ----

  /** Everything about the keys but their value. */
  keys() {
    const uses = this.all<KeyUse>("SELECT * FROM key_uses");
    return {
      list: this.all<Omit<KeyRow, "sealed">>("SELECT id, name, kind, changed_at FROM keys ORDER BY kind, name"),
      uses: uses.map((u) => ({ scope: u.scope, target: u.target, kind: u.kind, key: u.key_id })),
    };
  }
  /** The keys of this kind that somebody uses, still sealed. */
  usedKeys(kind: KeyKind): { name: string; sealed: string }[] {
    return this.all("SELECT name, sealed FROM keys WHERE kind = ? AND id IN (SELECT key_id FROM key_uses) ORDER BY name", kind);
  }
  private key(id: unknown): KeyRow {
    const key = this.get<KeyRow>("SELECT * FROM keys WHERE id = ?", Number(id) || 0);
    if (!key) throw new BoardError("There is no such key.");
    return key;
  }
  /** Adds a key, or replaces the value of one. `sealed` is the encrypted value. */
  saveKey(actor: Actor, input: { id?: unknown; name?: unknown; kind?: unknown; sealed: string }) {
    this.leader(actor);
    return this.change(() => {
      const now = this.now();
      if (input.id !== undefined) {
        const key = this.key(input.id);
        if (input.kind !== key.kind) throw new BoardError(`${key.name} is a ${key.kind} key. Add a new key instead.`);
        this.run("UPDATE keys SET sealed = ?, changed_at = ? WHERE id = ?", input.sealed, now, key.id);
        this.log(actor.name, "key.replaced", { key: key.name });
        return { id: key.id };
      }
      const name = text(input.name, "name", 60);
      if (this.get("SELECT 1 FROM keys WHERE name = ?", name)) throw new BoardError("Another key has this name. Pick a different one, or replace that key.");
      const added = this.get<{ id: number }>("INSERT INTO keys (name, kind, sealed, changed_at) VALUES (?, ?, ?, ?) RETURNING id", name, String(input.kind), input.sealed, now)!;
      this.log(actor.name, "key.added", { key: name });
      return added;
    });
  }
  deleteKey(actor: Actor, input: { id?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const key = this.key(input.id);
      this.run("DELETE FROM key_uses WHERE key_id = ?", key.id);
      this.run("DELETE FROM keys WHERE id = ?", key.id);
      this.log(actor.name, "key.deleted", { key: key.name });
      return { deleted: key.name };
    });
  }
  /** Gives a key to everyone, a role or a member. `key` is its id, "none", or empty to follow the wider choice. */
  useKey(actor: Actor, input: { scope?: unknown; target?: unknown; kind?: unknown; key?: unknown }) {
    this.leader(actor);
    const { scope } = input;
    const kind = KEY_KINDS.find((k) => k === input.kind);
    if (!kind || (scope !== "everyone" && scope !== "role" && scope !== "seat")) throw new BoardError("Say who gets the key, and which kind it is.");
    const target = scope === "everyone" ? "" : scope === "role" ? String(this.role(input.target).id) : this.seat(String(input.target)).name;
    const choice = input.key === undefined || input.key === null ? "" : String(input.key);
    return this.change(() => {
      const key = choice === "" || choice === "none" ? null : this.key(choice);
      if (key && key.kind !== kind) throw new BoardError(`${key.name} is a ${key.kind} key.`);
      if (choice === "") this.run("DELETE FROM key_uses WHERE scope = ? AND target = ? AND kind = ?", scope, target, kind);
      else this.run("INSERT INTO key_uses VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET key_id = excluded.key_id", scope, target, kind, key?.id ?? null);
      this.log(actor.name, "key.given", { to: scope === "everyone" ? "everyone" : scope === "role" ? this.role(target).name : target, kind, key: key?.name ?? (choice || "default") });
      return { saved: true };
    });
  }
  /** The encrypted keys of a member. Only the part of the board that fills the VMs may call this. */
  sealedKeys(name: string): Record<KeyKind, string | null> {
    const seat = this.seat(name);
    const found = (kind: KeyKind) => {
      for (const [scope, target] of [["seat", seat.name], ["role", String(seat.role_id)], ["everyone", ""]] as const) {
        const use = this.get<KeyUse>("SELECT * FROM key_uses WHERE scope = ? AND target = ? AND kind = ?", scope, target, kind);
        if (use) return use.key_id === null ? null : this.key(use.key_id).sealed;
      }
      return null;
    };
    // Another program than Vibe has no use for the Mistral key, so its VM does not get it.
    return { github: found("github"), mistral: seat.program === "vibe" ? found("mistral") : null };
  }

  /** Tells a member whether it can use GitHub, and how. */
  githubNote(name: string): string {
    return this.sealedKeys(name).github
      ? "You have a GitHub key. git and gh use it by themselves. Other tools find it in GITHUB_TOKEN and GH_TOKEN. Never print it. It is a token for https, not an SSH key, so do not look for one in ~/.ssh and do not test with ssh. Check it with: gh auth status, or git ls-remote and the https link. What it may do depends on the key. To look something up, use GitHub's REST or GraphQL API through gh, not git: they allow far more requests. gh pr list and gh issue view use them for you. REST gets one thing: gh api repos/OWNER/NAME/commits/main --jq .sha for the newest commit, or gh api repos/OWNER/NAME/contents/PATH for one file. GraphQL gets many things in one request, such as pull requests with their reviews and checks: gh api graphql -f query='{ repository(owner: \"OWNER\", name: \"NAME\") { pullRequests(first: 20, states: OPEN) { nodes { number title reviewDecision } } } }'. Agents with keys of one account share the limit of 5000 an hour for each API, and searches have a much lower one, so do not ask in a loop. Use git to clone, fetch and push, and to read many files. When GitHub answers 429, git waits and tries again by itself, so let it run."
      : "You have no key. git reads public repositories only, and GitHub soon answers 429. If you need more, ask the leader to choose a GitHub key for you, in your settings in Chat. Do not run gh auth login, and do not use SSH links.";
  }

  // ---- duty and instructions ----

  setDuty(actor: Actor, input: { seat?: unknown; duty?: unknown }) {
    this.lead(actor);
    const seat = this.seat(String(input.seat ?? "").replace(/^@/, ""));
    this.mustDirect(actor, seat.name);
    const duty = input.duty;
    if (duty !== "on" && duty !== "off") throw new BoardError("`duty` is on or off.");
    return this.change(() => {
      this.run("UPDATE seats SET duty = ?, silent_wakes = 0, work_wakes = 0, next_check = 0, alert = NULL WHERE name = ?", duty, seat.name);
      this.log(actor.name, "seat.duty", { seat: seat.name, duty });
      const words =
        duty === "on"
          ? "You are on duty. Check the board and carry on with your work."
          : "You are off duty. Save your progress, then stop. You will not be woken until you are back on duty.";
      if (seat.duty === duty || seat.name === actor.name) return { seat: seat.name, duty };
      // An older duty notice that was never seen would contradict this one.
      this.run(
        `UPDATE inbox SET delivered_at = ?1, read_at = ?1 WHERE recipient = ?2 AND delivered_at IS NULL
           AND message_id IN (SELECT id FROM messages WHERE text LIKE 'You are o% duty. %')`,
        this.now(),
        seat.name,
      );
      // The board itself starts and wakes an agent in a VM, so without a task there is nothing to tell it.
      if (seat.vm && !this.current(seat.name)) return { seat: seat.name, duty };
      const from: Actor = actor.role === "leader" ? { name: "board", role: "leader" } : actor;
      this.store(from, `dm:${[actor.name, seat.name].sort().join("+")}`, words, [seat.name], { urgent: true });
      return { seat: seat.name, duty };
    });
  }

  setInstructions(actor: Actor, input: { key?: unknown; seat?: unknown; text?: unknown }) {
    this.leader(actor);
    const value = String(input.text ?? "").slice(0, 20_000);
    return this.change(() => {
      if (input.seat) {
        const seat = this.seat(String(input.seat));
        this.run("UPDATE seats SET instructions = ? WHERE name = ?", value, seat.name);
        if (value !== seat.instructions) this.tellChange(actor, [seat.name]);
      } else {
        const key = String(input.key);
        if (key !== "theme") throw new BoardError("Unknown page.");
        this.run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
      }
      this.log(actor.name, "instructions.changed", { page: input.seat ?? input.key });
      return { saved: true };
    });
  }

  /** Who a member reports to and who reports to it, in words. */
  private around(seat: Seat) {
    const boss = seat.reports_to ?? (seat.role === "coordinator" ? "" : this.top().join(" and "));
    const own = this.seats().filter((s) => (s.reports_to ?? (this.top().length === 1 ? this.top()[0] : null)) === seat.name && s.name !== seat.name).map((s) => s.name);
    return { name: seat.name, boss: boss || "the leader", team: own.join(", ") || "nobody yet", members: own };
  }
  /** What a member is told about the kinds of work that it does. The coordinator hears of all, to mark tasks with them. */
  private worksText(seat: Seat): string {
    const [kinds, does] = [this.workKinds(), this.does(seat)];
    const own = kinds.filter((one) => does.includes(one.id) && one.text).map((one) => `\n\n## ${one.name}\n\n${one.text}`).join("");
    if (seat.role !== "coordinator") return own;
    const team = this.seats().filter((s) => s.role !== "coordinator").map((s) => ({ name: s.name, works: this.worksFrom(s) }));
    const who = (id: number, value: string) => and(team.filter((s) => s.works.some((one) => one.id === id && one.value === value)).map((s) => s.name));
    const lines = kinds.filter((one) => !NO_MARK.includes(one.id)).map((one) => {
      const [first, others] = [who(one.id, "first"), who(one.id, "yes")];
      return `- --for ${mark(one)}: ${first ? `${first} first${others ? `, then ${others}` : ""}` : others || "nobody does this now"}`;
    });
    return `${own}\n\n## Kinds of work\n\nA task is ordinary coding, unless you mark it with --for KIND --why "why, in one line", with task or edit. Mark only what really is of that kind: only these get it then.\n\n${lines.join("\n")}`;
  }
  /** The text of a member's role, as that member gets it. */
  roleText(name: string): string {
    const seat = this.seat(name);
    const fill = this.around(seat);
    const role = this.role(seat.role_id);
    // A role that only adds to a built-in one follows that one when it changes.
    const base = this.roles().find((r) => r.builtin && r.kind === role.kind)!.text;
    return `${role.text.replace("{base}", () => base)}${this.worksText(seat)}`.replace(/\{(name|boss|team)\}/g, (_, key: string) => fill[key as "name" | "boss" | "team"]);
  }
  /** What a member noted for later. Only its beginning when it grew too long, because it costs room every time. */
  private memoryOf(name: string): string {
    const all = this.fileText(memoryFile(name));
    if (all.length <= MAX_MEMORY) return all || `Nothing yet. Keep it in ${memoryFile(name)}, once per finished task: only what the next one needs to know and the board does not say.`;
    return `${all.slice(0, MAX_MEMORY)}\n\n[The rest is left out. Shorten ${memoryFile(name)} to ${MAX_MEMORY} characters.]`;
  }
  /** Adds a dated line to the member's history of this month. Nobody gets that by itself, so it may grow. */
  note(actor: Actor, input: { text?: unknown }) {
    const words = text(input.text, "text", 1000).replace(/\s+/g, " ");
    const task = this.current(actor.name);
    const project = task && this.projectOf(task);
    const about = [task && taskRef(task.id), project?.name].filter(Boolean).join(", ");
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const path = `${historyFolder(actor.name)}/${day.slice(0, 7)}.md`;
    const old = this.fileRows().find((f) => f.path === path);
    const before = old ? this.fileText(path).trimEnd() : `# ${day.slice(0, 7)}\n`;
    const { version } = this.saveFile(actor, { path, base: old?.version, base64: Buffer.from(`${before}\n- ${day}${about ? ` (${about})` : ""}: ${words}\n`).toString("base64") });
    return { path, version };
  }
  /** The coordinator passes the work back to the leader. Only when all of it is complete, or when there is nothing left that anybody could do. */
  report(actor: Actor, input: { as?: unknown; note?: unknown; looked?: unknown }) {
    if (actor.role !== "coordinator" || this.seat(actor.name).reports_to) throw new BoardError("Only the coordinator at the top reports to the leader. Tell yours.");
    if (!["complete", "blocked", "waiting"].includes(String(input.as))) throw new BoardError("Say which: report complete \"what was reached\", report blocked \"what stops everything, and what you need\", or report waiting \"what must happen before there is new work\".");
    const why = text(input.note, "note");
    brief(actor, why, BRIEF.comment);
    const looked = optional(input.looked, "looked");
    if (looked) brief(actor, looked, BRIEF.comment);
    const tasks = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status NOT IN ('done', 'cancelled') ORDER BY id");
    const list = (which: TaskRow[]) => which.map((t) => taskRef(t.id)).join(", ");
    if (input.as === "complete") {
      const goals = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open' ORDER BY id");
      if (goals.length) throw new BoardError(`These goals are still open: ${list(goals)}. Hand in each one that is reached: submit ${taskRef(goals[0]!.id)} --note "how you checked it".`);
      if (tasks.length) throw new BoardError(`Not everything is finished: ${list(tasks)}.`);
    } else {
      const going = tasks.filter((t) => ["claimed", "submitted"].includes(t.status) && !t.blocked_by && !this.waitsFor(t).length);
      // The board must be able to see it open up. Otherwise the coordinator would sleep on.
      const seen = going.length || tasks.some((t) => (t.link && t.link_standing !== "merged") || this.all<{ link: string }>("SELECT link FROM needs WHERE task_id = ? AND met_at IS NULL", t.id).some((n) => n.link));
      if (input.as === "waiting" && !seen) throw new BoardError("The board sees nothing to wait for: no task is running, and no pull request is watched. Name it first with: need T-3 --link URL --until merged. Or line up new tasks, or report complete or blocked.");
      if (input.as === "blocked" && going.length) throw new BoardError(`Not everything is blocked: ${list(going)} goes on.`);
      const ready = tasks.filter((t) => t.status === "open" && !this.obstacles(t).length);
      if (input.as === "blocked" && ready.length) throw new BoardError(`Not everything is blocked: ${list(ready)} can start.`);
      const free = this.standingStill(actor.name);
      // Waiting for one thing is no reason for others to do nothing.
      const later = tasks.filter((t) => t.status === "open" && this.obstacles(t).length);
      // It must have been asked, or it says that it looked without knowing that somebody is free. In a team at work something changes all the time, so that is no reason to ask again: it would only make work up.
      const heard = this.get("SELECT 1 FROM events WHERE kind IN ('work.none', 'work.wanted') AND at >= ? AND json_extract(detail, '$.free') > 0 AND coalesce(json_extract(detail, '$.seat'), actor) = ?", Math.min(this.lastChange(), this.now() - HEARD_MS), actor.name);
      if (free.length && !(looked && heard)) {
        this.log(actor.name, "work.none", { free: free.length });
        throw new BoardError(`${free.join(" and ")} ${free.length > 1 ? "have" : "has"} nothing to do. That some tasks wait does not stop other work.${later.length ? ` ${list(later)} cannot start yet, so ${CUT_OFF}` : ""} Read the project again, look for new work in all of it, and create those tasks. Only if you find none that can start now: report ${input.as} "..." --looked "where you looked, what you found, and why none of it can start".`);
      }
    }
    return this.change(() => {
      this.log(actor.name, "work.reported", { seat: actor.name, as: input.as, note: why, free: input.as === "complete" ? 0 : this.standingStill(actor.name).length, ...(looked ? { looked } : {}) });
      // This is only for the board, which then leaves the coordinator alone until something changes.
      if (input.as === "waiting") return { waiting: true };
      return this.store(actor, `dm:${["leader", actor.name].sort().join("+")}`, `${input.as === "complete" ? "The work is complete" : "Everything is blocked"}: ${why}${looked ? `\n\nLooked for other work: ${looked}` : ""}`, ["leader"]);
    });
  }
  /** What the leader still wants, in the words of the leader: the open goals. Without one, the projects that never had a goal. */
  private aims(): string[] {
    const short = (words: string) => { const start = words.trim().split(/\n\s*\n/)[0]!; return start.length > 600 ? `${start.slice(0, 600)}...` : start; };
    const goals = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open' ORDER BY id");
    if (goals.length) return goals.map((t) => `Goal ${taskRef(t.id)} ${t.title}: ${short(t.body)}${t.scale ? `\n${SCALES[t.scale]!.words}` : ""}`);
    // One whose goals are all done is finished, also when nobody archived it.
    return this.all<ProjectRow>("SELECT * FROM projects WHERE closed_at IS NULL AND trim(about) <> '' AND id NOT IN (SELECT project_id FROM tasks WHERE kind = 'goal' AND project_id IS NOT NULL) ORDER BY id").map((p) => `${p.name}: ${short(p.about)}`);
  }
  /** The developers of a coordinator that have nothing to do, and get none of the tasks that wait for anybody. */
  private standingStill(name: string): string[] {
    const open = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status = 'open' AND assignee IS NULL").filter((t) => !this.obstacles(t).length);
    return this.seats().filter((s) => s.role === "dev" && s.vm && s.thread_id && s.duty !== "off" && !s.alert && this.bosses(s.name).includes(name) && this.does(s).includes(CODER) && !this.current(s.name) && !this.ready(s.name)).map((s) => s.name).slice(open.length);
  }
  /** Why a member without a task does nothing, in words for the leader. `waits` says that there is work for it, which cannot start yet. */
  idle(name: string): { waits: boolean; why: string } | null {
    const seat = this.seat(name);
    if (this.current(name)) return null;
    const open = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status NOT IN ('done', 'cancelled') ORDER BY id");
    // The page shows the title in place of the number.
    const named = (t: TaskRow) => taskRef(t.id);
    const does = this.does(seat);
    if (!does.includes(CODER) && seat.role === "dev" && !this.ready(name)) {
      const use = this.workNames(does.filter((one) => !NO_MARK.includes(one)));
      const later = open.filter((t) => use.includes(t.work) && ["open", "blocked"].includes(t.status));
      return { waits: later.length > 0, why: later.length ? `It does only ${and(use)}, and ${later.slice(0, 3).map((t) => taskRef(t.id)).join(", ")} cannot start yet.` : `It does only ${and(use)}, and no such task is there now.` };
    }
    const some = (which: TaskRow[]) => `${which.slice(0, 3).map((t) => taskRef(t.id)).join(", ")}${which.length > 3 ? ` and ${which.length - 3} more` : ""}`;
    const who = (t: TaskRow) => (t.status === "submitted" ? `${t.reviewer ?? "Nobody yet"} reviews it` : t.status === "approved" ? (this.held(t) ? "the leader decides when it goes online" : "it is approved and gets merged") : t.owner ? `${t.owner} works on it` : t.blocked_by ? `${t.blocked_by} blocked it` : "nobody has it yet");
    if (seat.role === "pr") {
      const review = this.toReview(name);
      if (review.length) return { waits: false, why: `${review.join(", ")} can be reviewed. The board wakes it for that.` };
      const merge = this.toMerge(name);
      if (merge.length) return { waits: false, why: `${some(merge)} is approved, and it still has to merge ${merge.length > 1 ? "them" : "it"}.` };
      const coming = open.filter((t) => t.status === "claimed");
      return coming.length ? { waits: false, why: `Nothing to review until somebody hands in. ${coming.slice(0, 3).map((t) => `${t.owner} works on ${named(t)}`).join(". ")}.` } : { waits: false, why: "Nothing to review, and nobody works on a task." };
    }
    if (seat.role === "coordinator") {
      const moving = this.moving();
      return moving.length ? { waits: false, why: `All work is handed out, and the team works on ${some(moving)}. The board wakes it when work runs out or somebody needs it.` } : { waits: false, why: "Nothing to plan." };
    }
    const merge = this.toMerge(name);
    if (merge.length) return { waits: false, why: `${some(merge)} is approved, and it still has to merge ${merge.length > 1 ? "them" : "it"}.` };
    const mine = open.filter((t) => t.owner === name && t.status === "submitted");
    const handed = mine.length ? ` It handed in ${mine.map((t) => `${named(t)}, and ${who(t)}`).join("; ")}.` : "";
    const next = open.filter((t) => t.status === "open" && (!t.assignee || t.assignee === name));
    const ready = next.find((t) => !this.obstacles(t).length);
    if (ready) return { waits: false, why: `${named(ready)} can start. The board gives it to whoever is free.${handed}` };
    if (!next.length) return { waits: false, why: `No task is left.${handed || " The coordinator has not planned more."}` };
    // What holds up the most is worth more than a list of everything.
    const first = new Map<number, TaskRow>();
    const other: string[] = [];
    const seen = new Set<number>();
    const look = (task: TaskRow) => {
      if (seen.has(task.id)) return;
      seen.add(task.id);
      const before = (JSON.parse(task.depends_on) as number[]).map((id) => this.task(id)).filter((t) => t.status !== "done");
      if (task.status !== "open") return void first.set(task.id, task);
      if (before.length) return before.forEach(look);
      other.push(`${named(task)} waits: ${this.obstacles(task)[0] ?? "nobody has it yet"}`);
    };
    next.forEach(look);
    const causes = [...[...first.values()].slice(0, 2).map((t) => `${named(t)} (${who(t)})`)];
    return { waits: true, why: `${causes.length ? `${some(next)} cannot start before ${causes.join(" and ")}.` : `${other[0]}.`}${handed}` };
  }
  /** When something last changed that can make new work possible. */
  private lastChange(): number {
    return Math.max(this.get<{ at: number | null }>("SELECT max(updated_at) at FROM tasks WHERE status <> 'claimed' AND NOT (kind = 'goal' AND status = 'done')")!.at ?? 0,
      this.get<{ at: number | null }>(`SELECT max(created_at) at FROM messages WHERE (sender = 'leader' OR (sender = 'board' AND place LIKE 'task:%')) AND ${LOUD}`)!.at ?? 0);
  }
  /** The tasks that go on without the coordinator: somebody works on them or checks them, or the board can give them out. */
  private moving(): TaskRow[] {
    return this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status IN ('open', 'claimed', 'submitted', 'approved')")
      .filter((t) => !t.blocked_by && (t.status === "open" ? !this.obstacles(t).length : !this.waitsFor(t).length));
  }
  /** When a report that the coordinator waits last ran out. While the team works, only the leader or a change to a goal ends it: one finished task is no reason to wake it. */
  private stale(): number {
    if (!this.moving().length) return this.lastChange();
    return Math.max(this.get<{ at: number | null }>("SELECT max(updated_at) at FROM tasks WHERE kind = 'goal' AND status <> 'done'")!.at ?? 0,
      this.get<{ at: number | null }>(`SELECT max(created_at) at FROM messages WHERE sender = 'leader' AND ${LOUD}`)!.at ?? 0);
  }
  /** Why a coordinator sleeps long, or null when it does not. It ends as soon as something opens up. */
  resting(name: string): string | null {
    const report = this.get<{ at: number; how: string; note: string; looked: string | null; free: number }>("SELECT at, coalesce(json_extract(detail, '$.free'), 0) free, json_extract(detail, '$.as') how, json_extract(detail, '$.note') note, json_extract(detail, '$.looked') looked FROM events WHERE kind = 'work.reported' AND actor = ? ORDER BY seq DESC LIMIT 1", name);
    if (!report || report.at < (report.how === "waiting" ? this.stale() : this.lastChange())) return null;
    // A report does not hold once more developers have nothing to do than it was about.
    return report.how === "complete" || this.standingStill(name).length <= report.free ? report.note : null;
  }
  /** Wakes the coordinator when fewer tasks are lined up than it has developers. After its report, or when it does not react, the board waits for something to change instead of asking again. */
  askForWork(): void {
    for (const goal of this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open'").filter((g) => this.onlyAnswersMissing(g.id)))
      this.alertOnce(goal.id, `All tasks of ${taskRef(goal.id)} are done. Only your answers are missing before it can be finished: ${this.stillOpen(goal.id).map((q) => q.question).join(" ")}`);
    if (this.onlyAsking()) return;
    // Nothing is wanted any more: every goal is reached, or waits for the leader to look at it.
    if (!this.get("SELECT 1 FROM tasks WHERE kind = 'goal' AND status = 'open' UNION SELECT 1 FROM projects WHERE closed_at IS NULL AND id NOT IN (SELECT project_id FROM tasks WHERE kind = 'goal' AND project_id IS NOT NULL)")) return;
    const seats = this.seats().filter((s) => s.vm && s.thread_id && s.duty !== "off" && !s.alert);
    const tasks = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status NOT IN ('done', 'cancelled') ORDER BY id");
    const ready = tasks.filter((t) => t.status === "open" && !this.obstacles(t).length);
    for (const { name } of seats.filter((s) => s.role === "coordinator" && !this.waiting(s.name))) {
      // It may be planning right now. Thinking about a plan can take minutes.
      if (this.now() - (this.seat(name).last_seen ?? 0) < (this.turnOpen(name) ? 10 * 60_000 : 30_000)) continue;
      const team = seats.filter((s) => s.role === "dev" && this.bosses(s.name).includes(name) && this.does(s).includes(CODER)).map((s) => s.name);
      const lined = ready.filter((t) => !t.assignee || team.includes(t.assignee));
      if (!team.length || lined.length >= team.length || this.flooded()) continue;
      const free = this.standingStill(name);
      const changed = this.lastChange();
      const asked = this.get<{ n: number; at: number | null }>("SELECT count(*) n, max(at) at FROM events WHERE kind = 'work.wanted' AND at > ? AND json_extract(detail, '$.seat') = ? AND json_extract(detail, '$.free') >= ?", changed, name, free.length)!;
      if (this.resting(name)) continue;
      // Nobody stands still yet, so once is enough.
      if (asked.n && !free.length) continue;
      if (this.now() - Math.max(changed, asked.at ?? 0) < (asked.n ? IDLE.again : IDLE.first)) continue;
      if (asked.n >= IDLE.most) {
        const told = this.get("SELECT 1 FROM events WHERE kind = 'work.unanswered' AND at > ? AND json_extract(detail, '$.seat') = ?", changed, name);
        if (!told) this.change(() => {
          this.log("board", "work.unanswered", { seat: name });
          this.store(BOARD, "#alerts", `${name} was asked for work for ${free.join(" and ")}, and neither gave any nor said why. The board does not ask again until something changes. Write to ${name}, or set a goal.`, ["leader"]);
        });
        continue;
      }
      const list = (which: TaskRow[]) => which.map((t) => taskRef(t.id)).join(", ");
      const later = tasks.filter((t) => t.status === "open" && this.obstacles(t).length);
      // One of the reviewers stays one.
      const resting = !later.length ? [] : seats.filter((s) => s.role === "pr" && this.bosses(s.name).includes(name) && !this.current(s.name) && !this.toReview(s.name).length).slice(1).filter((s) => this.mayBecome(s, this.role("dev"))).map((s) => s.name);
      const [over, blocked] = [tasks.filter((t) => t.status === "approved" && !t.branch && !t.commit_id && !t.link), tasks.filter((t) => t.blocked_by === name)];
      this.change(() => {
        this.log("board", "work.wanted", { seat: name, free: free.length });
        this.store(BOARD, `dm:${["leader", name].sort().join("+")}`, [
          free.length ? `${free.join(" and ")} ${free.length > 1 ? "have" : "has"} no assigned work.` : `${lined.length || "No"} ${lined.length === 1 ? "task is" : "tasks are"} lined up for ${team.length} developer${team.length > 1 ? "s" : ""}.`,
          ...this.aims(),
          "Only what those texts ask for is work. Tools, tests or upkeep around it are not, unless they ask for that. The full text: projects.",
          `Line up at least ${team.length} tasks that bring the goal or project closer and can start now. Leave out --to: the board gives each one to the next developer who is free. Only new work counts. Reviewing what others made, or what is already checked, does not.`,
          over.length ? `${list(over)} is approved and has no code, so finish it with done.` : "",
          blocked.length ? `You blocked ${list(blocked)}. Decide yourself what you can. If somebody else is already doing the same work, let the task wait for theirs instead of asking: unblock it, then need T-3 --link URL --until rejected.` : "",
          free.length ? `Tasks that wait, such as for a merge, are no reason to stop: ${later.length ? `${list(later)} cannot start yet, so ${CUT_OFF}` : "look for other work in all of the project."}` : "",
          resting.length ? `${resting.join(" and ")} ${resting.length > 1 ? "have" : "has"} nothing to review, and one reviewer is enough until more is handed in. Make a developer of ${resting.length > 1 ? "each" : "it"} meanwhile: seat ${resting[0]} --role dev.` : "",
          'Is there no more to do now? Then say which: report complete "what was reached", report blocked "what stops everything, and what you need", or report waiting "what must happen before there is new work". Then the board lets you sleep until something opens up.',
        ].filter(Boolean).join("\n\n"), [name]);
      });
    }
  }
  /** What the agents set up in their VMs, and how far each VM is. */
  setups() {
    const vms = this.vms().filter((vm) => vm.seat);
    return this.all<SetupRow>("SELECT * FROM setups ORDER BY id").map((s) => {
      const rows = this.setupRows(s);
      return { id: `U-${s.id}`, name: s.name, text: s.text, rule: s.rule,
        vms: vms.map((vm) => { const row = rows.find((r) => r.vm === vm.name); return { vm: vm.name, seat: vm.seat, state: row?.state ?? "waits", note: row?.note ?? "", at: row?.at ?? null }; }) };
    });
  }
  private setupRows(setup: SetupRow): VmSetupRow[] {
    return this.all<VmSetupRow>("SELECT * FROM vm_setups WHERE setup_id = ? AND version = ?", setup.id, setup.version);
  }
  private setupOf(id: unknown): SetupRow {
    const row = this.get<SetupRow>("SELECT * FROM setups WHERE id = ?", ref(id, "U"));
    if (!row) throw new BoardError(`There is no ${String(id)}.`);
    return row;
  }
  saveSetup(actor: Actor, input: { id?: unknown; name?: unknown; text?: unknown; rule?: unknown }) {
    this.leader(actor);
    const [name, words] = [text(input.name, "name", 60), text(input.text, "text")];
    const rule = optional(input.rule, "rule") ?? "";
    return this.change(() => {
      if (!input.id) {
        const { id } = this.get<{ id: number }>("INSERT INTO setups (name, text, rule, version, created_at) VALUES (?, ?, ?, 1, ?) RETURNING id", name, words, rule, this.now())!;
        this.log(actor.name, "setup.added", { id: `U-${id}`, title: name });
        return { id: `U-${id}` };
      }
      const old = this.setupOf(input.id);
      const again = old.text !== words;
      this.run("UPDATE setups SET name = ?, text = ?, rule = ?, version = ? WHERE id = ?", name, words, rule, old.version + Number(again), old.id);
      this.log(actor.name, "setup.changed", { id: `U-${old.id}`, title: name });
      return { id: `U-${old.id}`, again };
    });
  }
  /** The agents are not asked for it any more. What is in the VMs already stays there. */
  deleteSetup(actor: Actor, input: { id?: unknown }): void {
    this.leader(actor);
    this.change(() => {
      const { id, name } = this.setupOf(input.id);
      this.run("DELETE FROM setups WHERE id = ?", id);
      this.log(actor.name, "setup.deleted", { id: `U-${id}`, title: name });
    });
  }
  /** Lets the VMs where it did not work try again. */
  retrySetup(actor: Actor, input: { id?: unknown }): void {
    this.leader(actor);
    this.change(() => this.run("DELETE FROM vm_setups WHERE setup_id = ? AND state = 'failed'", this.setupOf(input.id).id));
  }
  /** An agent says how a setup went in its VM. */
  reportSetup(actor: Actor, input: { id?: unknown; done?: unknown; failed?: unknown }) {
    const { vm } = this.seat(actor.name);
    const failed = optional(input.failed, "failed");
    const note = failed ?? text(input.done, "done", 1000);
    return this.change(() => {
      const setup = this.setupOf(input.id);
      if (!vm || !this.setupRows(setup).some((r) => r.vm === vm)) throw new BoardError(`The board did not ask you for U-${setup.id}, or its text changed since. Read your inbox.`);
      this.finishSetup(setup, vm, actor.name, failed ? "failed" : "done", note.slice(0, 1000));
      return { id: `U-${setup.id}`, state: failed ? "failed" : "done", ...(failed ? {} : { next: "End your turn. Your program starts again after it, so new tools are there next time." }) };
    });
  }
  private finishSetup(setup: SetupRow, vm: string, seat: string, state: "done" | "failed", note: string): void {
    this.run("UPDATE vm_setups SET state = ?, note = ?, at = ? WHERE setup_id = ? AND vm = ?", state, note, this.now(), setup.id, vm);
    this.log(seat, `setup.${state}`, { id: `U-${setup.id}`, title: setup.name, note });
    // A server may have waited for just this program.
    if (state === "done") this.run("DELETE FROM vm_mcp WHERE vm = ? AND state = 'failed'", vm);
    if (state === "failed") this.store(BOARD, "#alerts", `${seat} could not set up ${setup.name}: ${note}\n\nEdit it in Settings, under Tools, or try again there. ${this.setupRows(setup).some((r) => r.state === "done") ? "" : "The other agents wait for that."}`.trim(), ["leader"]);
  }
  /** Gives each member with nothing to do the setups that its VM does not have yet. One tries a new one first, so that a question or a mistake comes once and not from everybody. */
  askToSetUp(): void {
    const setups = this.all<SetupRow>("SELECT * FROM setups ORDER BY id");
    if (!setups.length) return;
    for (const setup of setups) for (const row of this.setupRows(setup)) {
      const seat = this.memberIn(row.vm);
      if (row.state === "asked" && this.now() - row.at > SETUP_TIME && (!seat || !this.turnOpen(seat))) this.change(() => this.finishSetup(setup, row.vm, seat ?? "board", "failed", "It did not say how it went."));
    }
    for (const seat of this.seats()) {
      const { name, vm } = seat;
      if (!vm || !seat.thread_id || seat.duty === "off" || seat.alert || this.current(name) || this.waiting(name) || this.ready(name) || this.handedIn(name).length || this.turnOpen(name)) continue;
      const next = setups.find((setup) => {
        const rows = this.setupRows(setup);
        return !rows.some((r) => r.vm === vm) && (!rows.length || rows.some((r) => r.state === "done"));
      });
      // One after the other: the next one may need the one before.
      if (!next || setups.some((s) => this.setupRows(s).some((r) => r.vm === vm && r.state === "asked"))) continue;
      this.change(() => {
        this.run("INSERT INTO vm_setups VALUES (?1, ?2, ?3, 'asked', '', ?4) ON CONFLICT DO UPDATE SET version = ?3, state = 'asked', note = '', at = ?4", next.id, vm, next.version, this.now());
        this.log("board", "setup.asked", { id: `U-${next.id}`, title: next.name, seat: name });
        const id = `U-${next.id}`;
        const first = this.setupRows(next).find((r) => r.state === "done");
        const before = first && { seat: this.memberIn(first.vm) ?? first.vm, note: first.note };
        this.store(BOARD, `dm:${["leader", name].sort().join("+")}`, [
          `Set this up in your VM: ${next.name}. The leader wants it, and allows the downloads and changes it names. Nobody sits next to you, so do not wait for a yes.`,
          `---\n${next.text}\n---`,
          ...(before ? [`${before.seat} has it already, and said: "${before.note}" Make yours the same: the same version, in the same place.`] : []),
          `If it leaves something open, choose it yourself. Only when nobody but the leader can know it: setup ${id} --failed "the question, and what you would choose".`,
          "Do not change ~/src/AGENTS.md: the board writes it, and adds what belongs there. Tell nobody else to do this, the board asks them.",
          `When it works, and you tried it: setup ${id} --done "the name and version, and where it is". If it cannot work: setup ${id} --failed "why".`,
        ].join("\n\n"), [name]);
      });
    }
  }
  /** The MCP servers of all agents, and how each VM does with them. */
  mcp() {
    const vms = this.vms().filter((vm) => vm.seat);
    return this.mcpRows().map((s) => {
      const rows = this.vmMcp(s);
      return { id: `U-${s.id}`, name: s.name, run: s.run, install: s.install, rule: s.rule, names: JSON.parse(s.names) as string[],
        vms: vms.map((vm) => { const row = rows.find((r) => r.vm === vm.name); return { vm: vm.name, seat: vm.seat, state: row?.state ?? "waits", note: row?.note ?? "" }; }) };
    });
  }
  private mcpRows(): McpRow[] {
    return this.all<McpRow>("SELECT * FROM mcp_servers ORDER BY name");
  }
  private vmMcp(server: McpRow): VmMcpRow[] {
    return this.all<VmMcpRow>("SELECT * FROM vm_mcp WHERE server_id = ? AND version = ?", server.id, server.version);
  }
  mcpServer(id: unknown): McpRow {
    const row = this.get<McpRow>("SELECT * FROM mcp_servers WHERE id = ?", ref(id, "U"));
    if (!row) throw new BoardError(`There is no ${String(id)}.`);
    return row;
  }
  /** `sealed` holds its keys and settings, and `names` how they are called. */
  saveMcp(actor: Actor, input: { id?: unknown; name?: unknown; run?: unknown; install?: unknown; rule?: unknown; names?: string[]; sealed?: string }) {
    this.leader(actor);
    const [name, run] = [text(input.name, "name", 40), text(input.run, "command or address", 2000)];
    if (!/^[a-z0-9_-]+$/.test(name)) throw new BoardError("The name can have small letters, digits, - and _.");
    if (run.includes("\n")) throw new BoardError("The command is one line. What has to be installed first is something for Add instructions.");
    const install = optional(input.install, "install") ?? "";
    const rule = optional(input.rule, "rule") ?? "";
    return this.change(() => {
      const old = input.id ? this.mcpServer(input.id) : null;
      if (this.mcpRows().some((s) => s.name === name && s.id !== old?.id)) throw new BoardError(`There is a server named ${name} already.`);
      const { id } = old ?? this.get<{ id: number }>("INSERT INTO mcp_servers (name, run, install, rule, names, sealed) VALUES (?, '', '', '', '[]', '') RETURNING id", name)!;
      const sealed = input.sealed ?? old?.sealed ?? "";
      // Another rule needs no new start.
      const again = !old || old.name !== name || old.run !== run || old.install !== install || old.sealed !== sealed;
      this.run("UPDATE mcp_servers SET name = ?, run = ?, install = ?, rule = ?, names = ?, sealed = ?, version = version + ? WHERE id = ?", name, run, install, rule, input.names ? JSON.stringify(input.names) : old?.names ?? "[]", sealed, Number(again), id);
      this.log(actor.name, old ? "mcp.changed" : "mcp.added", { id: `U-${id}`, title: name });
      return { id: `U-${id}` };
    });
  }
  /** Agents do not get it any more. Its program stays in the VMs. */
  deleteMcp(actor: Actor, input: { id?: unknown }): void {
    this.leader(actor);
    this.change(() => {
      const { id, name } = this.mcpServer(input.id);
      this.run("DELETE FROM mcp_servers WHERE id = ?", id);
      this.log(actor.name, "mcp.deleted", { id: `U-${id}`, title: name });
    });
  }
  retryMcp(actor: Actor, input: { id?: unknown }): void {
    this.leader(actor);
    this.change(() => this.run("DELETE FROM vm_mcp WHERE server_id = ? AND state = 'failed'", this.mcpServer(input.id).id));
  }
  /** The servers that work in this VM, for its agent. */
  mcpFor(vm: string): McpRow[] {
    return this.mcpRows().filter((s) => this.vmMcp(s).some((r) => r.vm === vm && r.state === "ready"));
  }
  /** The next server that this VM has to install and try. */
  startMcp(vm: string): McpRow | null {
    const next = this.memberIn(vm) ? this.mcpRows().find((s) => !this.vmMcp(s).some((r) => r.vm === vm)) : undefined;
    if (!next) return null;
    this.change(() => this.run("INSERT INTO vm_mcp VALUES (?1, ?2, ?3, 'busy', '') ON CONFLICT DO UPDATE SET version = ?3, state = 'busy', note = ''", next.id, vm, next.version));
    return next;
  }
  /** How that went. Without a result, such as after a lost connection, it is tried again. */
  endMcp({ id, version }: Pick<McpRow, "id" | "version">, vm: string, result: { ready: boolean; note: string } | null): void {
    this.change(() => {
      const server = this.get<McpRow>("SELECT * FROM mcp_servers WHERE id = ? AND version = ?", id, version);
      if (!server) return;
      if (!result) return void this.run("DELETE FROM vm_mcp WHERE server_id = ? AND vm = ?", id, vm);
      this.run("UPDATE vm_mcp SET state = ?, note = ? WHERE server_id = ? AND vm = ?", result.ready ? "ready" : "failed", result.note.slice(0, 1000), id, vm);
      this.log("board", result.ready ? "mcp.ready" : "mcp.failed", { id: `U-${id}`, title: server.name, seat: this.memberIn(vm), note: result.note.slice(0, 300) });
    });
  }
  /** After a start of the board nothing is being tried any more. */
  forgetMcp(): void {
    this.change(() => this.run("DELETE FROM vm_mcp WHERE state = 'busy'"));
  }
  /** Asks a member with nothing to do to shorten its memory, or to sum up an old month. The full text stays as an earlier version of the file. */
  askToTidy(): void {
    for (const seat of this.seats()) {
      const { name } = seat;
      if (!seat.vm || !seat.thread_id || seat.duty === "off" || seat.alert || this.current(name) || this.waiting(name) || this.ready(name)) continue;
      const asked = this.get<{ at: number | null }>("SELECT max(at) at FROM events WHERE kind = 'memory.tidy' AND json_extract(detail, '$.seat') = ?", name)?.at ?? 0;
      if (this.now() - asked < TIDY.every) continue;
      const old = this.fileRows().filter((f) => {
        const month = within(f.path, historyFolder(name)) && /\/(\d{4})-(\d\d)\.md$/.exec(f.path);
        // The first day of the next month: Date counts months from 0.
        if (!month || this.now() - Date.UTC(Number(month[1]), Number(month[2]), 1) < TIDY.age) return false;
        const words = this.fileText(f.path);
        return words.length > TIDY.month && !words.startsWith("# Summary");
      }).map((f) => f.path);
      const long = this.fileText(memoryFile(name)).length > TIDY.memory;
      if (!long && !old.length) continue;
      const jobs = [
        ...(long ? [`${memoryFile(name)} is getting long. Merge lines that say the same, delete what is no longer true, and move what you rarely need to your history with note. Aim for half its size.`] : []),
        ...(old.length ? [`Sum up these old months: ${old.join(", ")}. Move what still matters to your memory. Then replace each file with a summary of at most 20 lines that starts with "# Summary of" and the month.`] : []),
      ];
      this.change(() => {
        this.log("board", "memory.tidy", { seat: name });
        this.store(BOARD, `dm:${["leader", name].sort().join("+")}`, `Time to tidy your memory. ${jobs.join(" ")} Get the files with: pull agents/${name} - and put them back when you are done. The board keeps the old versions.`, [name], { quiet: [name] });
      });
    }
  }
  /**
   * The files that the board writes in the work folder of a member's VM, ~/src. Its agent has the text of AGENTS.md in front of it
   * all the time, also after it sums up a long conversation. What it only read once is gone by then. So nothing that changes often belongs here.
   */
  guide(name: string): Record<string, string> {
    const seat = this.seat(name);
    const { boss, members } = this.around(seat);
    const open = this.projects().filter((p) => !p.closed);
    const texts = open.map((p) => ({ ...p, folder: p.files.split("/")[1]!, file: `.board/about/${p.files.split("/")[1]}.md`, text: `# ${p.name}\n\n${p.about.trim() || "The leader has not written yet what this project is about."}\n${p.repo ? `\nRepository: ${p.repo}\n` : ""}${p.upstream ? `Pull requests go to: ${p.upstream}\n` : ""}` }));
    const all = texts.reduce((sum, p) => sum + p.text.length, 0) <= MAX_GUIDE;
    const down = (text: string) => text.trim().replace(/^#+(?= )/gm, (marks) => "#".repeat(Math.min(marks.length + 2, 6)));
    const main = [
      `# You are ${name}\n\nRole: ${seat.role_name}. You report to ${boss}. Your team: ${members}.\n\nThe board writes this file and keeps it up to date. Do not change it.`,
      `## Overall instructions\n\n${down(this.fileText(RULES_FILE).replace(/^# .*\n/, ""))}`,
      ...(() => {
        const tools = !seat.vm ? [] : [
          ...this.all<SetupRow>("SELECT * FROM setups ORDER BY id").filter((s) => this.setupRows(s).some((r) => r.vm === seat.vm && r.state === "done")),
          ...this.mcpFor(seat.vm),
        ].filter((s) => s.rule);
        return tools.length ? [`## Your tools\n\n${tools.map((s) => `### ${s.name}\n\n${down(s.rule)}`).join("\n\n")}`] : [];
      })(),
      `## Your role\n\n${down([this.roleText(name), seat.instructions].filter((part) => part.trim()).join("\n\n"))}`,
      ...(texts.length ? [`## Projects\n\nThis is what the leader wants. If something is not part of it, do not do it.\n\n${texts.map((p) => `### ${p.name}\n\n${all ? down(p.text.slice(p.text.indexOf("\n"))) : `Read ~/src/${p.file} first.`}`).join("\n\n")}`] : []),
      `## Your files\n\n${texts.some((p) => p.repo) ? "Each project has its code in a folder of its own. You start in the one of your task." : "You work in ~/src."}\n\n${[
        "- ~/src/AGENTS.md: this file",
        ...texts.map((p) => `- ~/src/${p.file}: what ${p.name} is about, and its rules`),
        ...texts.filter((p) => p.repo).map((p) => `- ~/src/${p.folder}: the code of ${p.name}. \`board clone T-3\` puts it there`),
        `- ~/src/.board/${memoryFile(name)}: your memory. Read it when you start. Keep out what passes: that something was refused, slow, full, broken or missing is true for that day only. If it matters, write the date, and try it again before you rely on it`,
        `- ~/src/.board/${historyFolder(name)}: what you did before`,
        ...texts.map((p) => `- ~/src/.board/${p.files}: files the team shares about ${p.name}`),
        "\n`board pull` brings the files in ~/src/.board up to date. `board help` lists all commands.",
      ].join("\n")}`,
    ].join("\n\n");
    return { "AGENTS.md": `${main}\n`, ...Object.fromEntries(texts.map((p) => [p.file, p.text])) };
  }
  /** What an agent needs to start, or to take over from another agent. */
  briefing(name: string) {
    const seat = this.seat(name);
    const task = this.current(name);
    const fill = this.around(seat);
    return {
      seat: name,
      role: seat.role_name,
      reports_to: fill.boss,
      your_team: fill.members,
      duty: seat.duty,
      theme: this.setting("theme"),
      packages: this.fileText(PACKAGES_FILE),
      // In a VM all of this is in AGENTS.md.
      projects: seat.vm ? undefined : this.projects().filter((p) => !p.closed).map((p) => ({ id: p.id, name: p.name, about: p.about })),
      rules_for_everyone: seat.vm ? undefined : this.fileText(RULES_FILE),
      role_instructions: seat.vm ? undefined : this.roleText(name),
      your_instructions: seat.vm ? "They are in ~/src/AGENTS.md. Follow them." : seat.instructions,
      your_memory: this.memoryOf(name),
      github: this.githubNote(name),
      your_history: this.fileRows().filter((f) => within(f.path, historyFolder(name))).map((f) => f.path),
      team: this.seats().map((s) => `${s.name} (${s.role_name}, ${s.reports_to ? `reports to ${s.reports_to}, ` : ""}${s.duty} duty${s.role !== "coordinator" && JSON.stringify(this.does(s)) !== JSON.stringify(this.role(s.home_role ?? s.role_id).works) ? `, does ${this.doing(s)}` : ""})`),
      current_task: task ? this.showTask(task.id, true) : null,
      // Otherwise it starts on a goal by itself, and asks the leader for work.
      ...(!task && seat.role !== "coordinator" && !this.ready(name) ? { now: "You have no task yet. End your turn: the board wakes you when there is one. Do not start on a goal, and ask nobody for work." } : {}),
      takeover: task?.saved_at
        ? "This task was already started. Compare the last checkpoint with the real files before you continue, and do not redo finished steps."
        : null,
      unread: this.unread(name),
    };
  }

  // ---- messages ----

  private store(
    actor: Actor,
    place: string,
    body: string,
    to: Iterable<string>,
    extra: { reply_to?: number | null; urgent?: boolean; key?: string | null; quiet?: (string | null)[] } = {},
  ): { id: string; told: string[] } {
    const known = new Set([...this.seats().map((s) => s.name), "leader"]);
    const told = new Set(to);
    for (const [, name] of body.matchAll(/(?:^|[^\w@])@([a-z][a-z0-9-]*)/g)) if (known.has(name!)) told.add(name!);
    // Whatever the leader says, the coordinator hears it too.
    if (actor.name === "leader") for (const coordinator of this.top()) told.add(coordinator);
    told.delete(actor.name);
    // Whoever left the team can still be named in an old conversation.
    for (const name of told) if (!known.has(name)) told.delete(name);
    for (const name of told) if (name !== "leader" && !this.mayRead({ name, role: this.seat(name).role }, place)) told.delete(name);
    const { id } = this.get<{ id: number }>(
      `INSERT INTO messages (place, sender, text, reply_to, urgent, client_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      place,
      actor.name,
      body,
      extra.reply_to ?? null,
      extra.urgent ? 1 : 0,
      extra.key ?? null,
      this.now(),
    )!;
    for (const name of told) this.run("INSERT INTO inbox (message_id, recipient, quiet) VALUES (?, ?, ?)", id, name, extra.quiet?.includes(name) ? 1 : 0);
    this.log(actor.name, "message", { id: messageRef(id), place, told: [...told] });
    return { id: messageRef(id), told: [...told] };
  }

  post(actor: Actor, input: { to?: unknown; text?: unknown; urgent?: unknown; key?: unknown }) {
    const body = text(input.text, "text");
    const to = String(input.to ?? "").trim();
    const key = optional(input.key, "key");
    const urgent = input.urgent === true;
    if (urgent) this.lead(actor);
    return this.change(() => {
      const repeat = key && this.get<{ id: number }>("SELECT id FROM messages WHERE sender = ? AND client_key = ?", actor.name, key);
      if (repeat) return { id: messageRef(repeat.id), told: [], repeated: true };
      const extra = { urgent, key };
      if (to === "all") {
        this.lead(actor);
        this.mustWrite(actor, NEWS);
        const everyone = this.seats().map((s) => s.name).filter((n) => n === actor.name || this.directs(actor, n));
        return this.store(actor, NEWS, body, everyone, extra);
      }
      // A shell reads "#general" as a comment, so the plain name works too.
      if (to.startsWith("#") || this.isChannel(to)) {
        const channel = to.replace(/^#/, "").toLowerCase();
        if (!this.isChannel(channel)) {
          throw new BoardError(`No channel ${to}. Channels: ${this.channels().filter((c) => this.mayRead(actor, `#${c.name}`)).map((c) => `#${c.name}`).join(", ")}.`);
        }
        this.mustWrite(actor, `#${channel}`);
        return this.store(actor, `#${channel}`, body, [], extra);
      }
      if (/^M-\d+$/i.test(to)) {
        const parent = this.message(ref(to, "M"));
        this.mustWrite(actor, parent.place);
        if (parent.place.startsWith("task:")) brief(actor, body, BRIEF.comment);
        if (/^task:|\bleader\b/.test(parent.place)) paragraphs(actor, body);
        const pair = parent.place.startsWith("dm:") ? parent.place.slice(3).split("+") : [];
        return this.store(actor, parent.place, body, [parent.sender, ...pair], { ...extra, reply_to: parent.id });
      }
      if (/^T-\d+$/i.test(to)) {
        brief(actor, body, BRIEF.comment);
        paragraphs(actor, body);
        const task = this.task(ref(to, "T"));
        const told = [task.owner ?? task.assignee, ...this.leadersOf(task, actor.role === "leader" ? undefined : actor.name)].filter((n) => n !== null);
        // Whoever has it handed in tells more about it. That is news, unless it asks something.
        const news = actor.role === "dev" && task.owner === actor.name && ["submitted", "approved"].includes(task.status) && !body.includes("?");
        return this.store(actor, `task:${task.id}`, body, told, news ? { ...extra, quiet: told } : extra);
      }
      const name = to.replace(/^@/, "");
      if (name !== "leader") this.seat(name);
      else paragraphs(actor, body);
      if (name === actor.name) throw new BoardError("You cannot message yourself.");
      const whose = actor.role !== "leader" && name !== "leader" && this.seat(name).role !== "coordinator" ? this.whose(body, name) : "";
      return this.store(actor, `dm:${[actor.name, name].sort().join("+")}`, body + whose, [name], extra);
    });
  }

  private message(id: number): MessageRow {
    const row = this.get<MessageRow>("SELECT * FROM messages WHERE id = ?", id);
    if (!row) throw new BoardError(`There is no message ${messageRef(id)}.`);
    return row;
  }
  private showMessage(row: MessageRow) {
    return {
      id: messageRef(row.id),
      place: row.place.replace(/^task:/, "T-"),
      from: row.sender,
      text: row.text,
      ...(row.reply_to ? { reply_to: messageRef(row.reply_to) } : {}),
      ...(row.urgent ? { urgent: true } : {}),
      at: new Date(row.created_at).toISOString(),
    };
  }

  unread(name: string): number {
    return this.get<{ n: number }>("SELECT count(*) n FROM inbox WHERE recipient = ? AND read_at IS NULL", name)!.n;
  }
  /** Items that ask something of the agent and that it has not been handed yet. Only these are worth waking it for. */
  waiting(name: string): number {
    return this.get<{ n: number }>("SELECT count(*) n FROM inbox WHERE recipient = ? AND delivered_at IS NULL AND quiet = 0", name)!.n;
  }

  /** Counts the items handed over last time as read, and hands over the next ones. */
  private take(name: string) {
    this.run("UPDATE inbox SET read_at = ? WHERE recipient = ? AND delivered_at IS NOT NULL AND read_at IS NULL", this.now(), name);
    const rows = this.all<MessageRow>(
      `SELECT m.* FROM inbox i JOIN messages m ON m.id = i.message_id
         WHERE i.recipient = ? AND i.read_at IS NULL ORDER BY m.urgent DESC, m.sender = 'leader' DESC, m.id LIMIT 20`,
      name,
    );
    for (const row of rows) {
      this.run("UPDATE inbox SET delivered_at = ? WHERE recipient = ? AND message_id = ?", this.now(), name, row.id);
    }
    return rows.map((row) => this.showMessage(row));
  }

  inbox(actor: Actor) {
    return this.change(() => {
      const messages = this.take(actor.name);
      if (messages.length) this.log(actor.name, "inbox", { ids: messages.map((m) => m.id) });
      return { messages, more: this.get<{ n: number }>("SELECT count(*) n FROM inbox WHERE recipient = ? AND delivered_at IS NULL", actor.name)!.n };
    });
  }

  /** The web page shows messages without a hand-over, so the leader marks them read by place. */
  markRead(place: string | null): void {
    this.change(() => {
      this.run("UPDATE messages SET seen = 1 WHERE seen = 0 AND (?1 IS NULL OR place = ?1)", place);
      this.run(
        `UPDATE inbox SET delivered_at = ?1, read_at = ?1 WHERE recipient = 'leader' AND read_at IS NULL
           AND message_id IN (SELECT id FROM messages WHERE ?2 IS NULL OR place = ?2)`,
        this.now(),
        place,
      );
    });
  }

  private isChannel(name: string): boolean {
    return !!this.get("SELECT 1 FROM channels WHERE name = ?", name.toLowerCase());
  }
  channels() {
    return this.all<{ name: string; topic: string; writers: string; readers: string }>("SELECT * FROM channels ORDER BY name")
      .map((c) => ({ ...c, writers: JSON.parse(c.writers) as string[], readers: JSON.parse(c.readers) as string[] }));
  }
  private allows(actor: Actor, list: string[]): boolean {
    return actor.role === "leader" || list.includes("everyone") || list.includes(actor.name) || (actor.role === "coordinator" && list.includes("coordinators"));
  }
  /** Whether someone may see what is said in a place. Only channels can be closed. Who may write there may also read. */
  private mayRead(actor: Actor, place: string): boolean {
    const channel = this.channels().find((c) => `#${c.name}` === place);
    return !channel || this.allows(actor, [...channel.readers, ...channel.writers]);
  }
  private mustRead(actor: Actor, place: string): void {
    if (!this.mayRead(actor, place)) throw new BoardError(`You may not read ${place}. The leader decides who can.`);
  }
  private mustWrite(actor: Actor, place: string): void {
    this.mustRead(actor, place);
    const channel = this.channels().find((c) => `#${c.name}` === place);
    if (channel && !this.allows(actor, channel.writers)) throw new BoardError(`You may read ${place}, but not write there. Use help, or write to someone directly.`);
  }
  /** Changes what a channel is for, or who may write and read there. */
  editChannel(actor: Actor, input: { name?: unknown; topic?: unknown; writers?: unknown; readers?: unknown }) {
    this.leader(actor);
    const channel = this.channels().find((c) => c.name === input.name);
    if (!channel) throw new BoardError("There is no such channel.");
    const list = (value: unknown, now: string[]) => {
      if (value === undefined) return JSON.stringify(now);
      const names = Array.isArray(value) ? [...new Set(value.map(String))] : [];
      for (const name of names) if (name !== "everyone" && name !== "coordinators") this.seat(name);
      return JSON.stringify(names.includes("everyone") ? ["everyone"] : names);
    };
    return this.change(() => {
      this.run("UPDATE channels SET topic = ?, writers = ?, readers = ? WHERE name = ?", input.topic === undefined ? channel.topic : optional(input.topic, "topic") ?? "", list(input.writers, channel.writers), list(input.readers, channel.readers), channel.name);
      this.log(actor.name, "channel.changed", { channel: `#${channel.name}` });
      return { channel: `#${channel.name}` };
    });
  }
  addChannel(actor: Actor, input: { name?: unknown; topic?: unknown }) {
    this.lead(actor);
    const name = String(input.name ?? "").replace(/^#/, "").toLowerCase();
    if (!NAME.test(name) || this.seats().some((s) => s.name === name)) {
      throw new BoardError("Use a short channel name that no seat has: letters, digits and hyphens.");
    }
    if (this.isChannel(name)) this.mustWrite(actor, `#${name}`);
    return this.change(() => {
      this.run("INSERT INTO channels (name, topic) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET topic = excluded.topic", name, optional(input.topic, "topic") ?? "");
      return { channel: `#${name}` };
    });
  }

  private place(value: unknown): string {
    const place = String(value ?? "").trim();
    if (/^T-\d+$/i.test(place)) return `task:${ref(place, "T")}`;
    if (place === "alerts" || this.isChannel(place)) return `#${place.toLowerCase()}`;
    // "dev-a+dev-b" is the conversation between those two.
    return /^[\w-]+\+[\w-]+$/.test(place) ? `dm:${place.split("+").sort().join("+")}` : place;
  }
  /** Opens a message with its replies, a task, or the latest messages of a channel or conversation. */
  read(actor: Actor, input: { id?: unknown; before?: unknown }) {
    const id = String(input.id ?? "").trim();
    if (/^M-/i.test(id)) {
      const row = this.message(ref(id, "M"));
      this.mustRead(actor, row.place);
      const replies = this.all<MessageRow>("SELECT * FROM messages WHERE reply_to = ? ORDER BY id LIMIT 50", row.id);
      return { message: this.showMessage(row), replies: replies.map((r) => this.showMessage(r)) };
    }
    if (/^T-/i.test(id)) return { task: this.showTask(ref(id, "T"), true), messages: this.history(this.place(id)) };
    const place = this.place(id);
    this.mustRead(actor, place);
    return { place, messages: this.history(place, input.before ? ref(input.before, "M") : undefined) };
  }
  history(place: string, before = Number.MAX_SAFE_INTEGER, limit = 30) {
    const rows = this.all<MessageRow>("SELECT * FROM messages WHERE place = ? AND id < ? ORDER BY id DESC LIMIT ?", place, before, limit);
    return rows.reverse().map((row) => this.showMessage(row));
  }
  /** Who wrote these messages and how they start, for the leader's page. */
  glimpses(input: { ids?: unknown }) {
    return list(input.ids, "ids").slice(0, 200).flatMap((id) => {
      const row = this.get<MessageRow>("SELECT * FROM messages WHERE id = ?", ref(id, "M"));
      return row ? [{ id: messageRef(row.id), from: row.sender, at: row.created_at, text: row.text.slice(0, 400) }] : [];
    });
  }
  /** The newest first, read or not, so that they keep their places. An unread one stays in the list however old it is. */
  notifications() {
    return this.all<MessageRow & { read_at: number | null }>(
      `SELECT m.*, i.read_at FROM inbox i JOIN messages m ON m.id = i.message_id
         WHERE i.recipient = 'leader' AND (i.read_at IS NULL OR m.id IN (SELECT message_id FROM inbox WHERE recipient = 'leader' ORDER BY message_id DESC LIMIT 40))
         ORDER BY m.id DESC LIMIT 200`,
    ).map((row) => ({ ...this.showMessage(row), text: row.text.slice(0, 300), place: row.place, unread: row.read_at === null }));
  }
  /** Every conversation. `unread` counts what the leader was told and what others said there since the leader last opened it. */
  places() {
    return this.all<{ place: string; last: number; sender: string; at: number; unread: number }>(
      `SELECT place, max(id) last, sender, created_at at, (SELECT count(*) FROM messages u WHERE u.place = messages.place
         AND ((u.seen = 0 AND u.sender NOT IN ('leader', 'board')) OR EXISTS (SELECT 1 FROM inbox i WHERE i.message_id = u.id AND i.recipient = 'leader' AND i.read_at IS NULL))) unread
       FROM messages GROUP BY place ORDER BY last DESC LIMIT 200`,
    );
  }
  search(actor: Actor, input: { text?: unknown }) {
    const like = `%${text(input.text, "text", 200).replace(/[\\%_]/g, "\\$&")}%`;
    const messages = this.all<MessageRow>("SELECT * FROM messages WHERE text LIKE ? ESCAPE '\\' AND place NOT IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT 20", like,
      JSON.stringify(this.channels().map((c) => `#${c.name}`).filter((place) => !this.mayRead(actor, place))));
    const tasks = this.all<TaskRow>("SELECT * FROM tasks WHERE title LIKE ?1 ESCAPE '\\' OR body LIKE ?1 ESCAPE '\\' ORDER BY id DESC LIMIT 20", like);
    return {
      tasks: tasks.map((t) => ({ id: taskRef(t.id), title: t.title, status: t.status })),
      messages: messages.map((m) => ({ ...this.showMessage(m), text: m.text.slice(0, 200) })),
    };
  }

  /** Searches all that the leader can see, one conversation, what one member wrote or worked on, the tasks with their comments, or the files. Every hit is a piece of the text around the words. */
  find(input: { text?: unknown; place?: unknown; by?: unknown; only?: unknown }) {
    const words = text(input.text, "text", 200);
    const like = `%${words.replace(/[\\%_]/g, "\\$&")}%`;
    const place = optional(input.place, "place");
    const by = input.by ? this.seat(String(input.by)).name : null;
    const only = input.only === "tasks" || input.only === "files" ? input.only : null;
    const seat = by ?? (place && this.seats().find((s) => place === `dm:${[s.name, "leader"].sort().join("+")}`)?.name);
    const around = (whole: string) => {
      const at = Math.max(0, whole.toLowerCase().indexOf(words.toLowerCase()));
      const from = at < 60 ? 0 : at - 50;
      return `${from ? "..." : ""}${whole.slice(from, at + words.length + 140).replace(/\s+/g, " ").trim()}${whole.length > at + words.length + 140 ? "..." : ""}`;
    };
    const messages = only === "files" ? [] : this.all<MessageRow>("SELECT * FROM messages WHERE text LIKE ?1 ESCAPE '\\' AND (?2 IS NULL OR place = ?2) AND (?3 IS NULL OR sender = ?3) AND (?4 = 0 OR place LIKE 'task:%') ORDER BY id DESC LIMIT 40", like, place, by, only ? 1 : 0)
      .map((m) => ({ kind: "message", id: messageRef(m.id), place: m.place, from: m.sender, at: m.created_at, text: around(m.text) }));
    // What an agent only thought or printed is not what it said.
    const said = only || (place && !seat) ? [] : this.all<OutputRow & { seat: string }>("SELECT * FROM output WHERE (kind = 'agent' OR (kind = 'you' AND ?3 = 0)) AND text LIKE ?1 ESCAPE '\\' AND (?2 IS NULL OR seat = ?2) ORDER BY id DESC LIMIT 40", like, seat ?? null, by ? 1 : 0)
      .map((o) => ({ kind: "said", row: o.id, place: `dm:${[o.seat, "leader"].sort().join("+")}`, from: o.kind === "you" ? "leader" : o.seat, at: o.at, text: around(o.text), whole: o.text.slice(0, 20_000) }));
    const talk = [...messages, ...said].sort((a, b) => b.at - a.at).slice(0, 40);
    if (place) return { talk, tasks: [], files: [] };
    const tasks = only === "files" ? [] : this.all<TaskRow>("SELECT * FROM tasks WHERE (?2 IS NULL OR coalesce(owner, assignee) = ?2) AND ('T-' || id = upper(?3) OR title LIKE ?1 ESCAPE '\\' OR summary LIKE ?1 ESCAPE '\\' OR body LIKE ?1 ESCAPE '\\' OR evidence LIKE ?1 ESCAPE '\\') ORDER BY 'T-' || id = upper(?3) DESC, title LIKE ?1 ESCAPE '\\' DESC, id DESC LIMIT 20", like, by, words)
      .map((t) => ({ id: taskRef(t.id), title: t.title, text: around([t.summary, t.body, t.evidence].find((part) => part?.toLowerCase().includes(words.toLowerCase())) ?? t.summary) }));
    const files = only === "tasks" ? [] : this.all<{ path: string; content: string | null }>(
      `SELECT f.path, CASE WHEN length(v.content) < 300000 AND instr(v.content, x'00') = 0 THEN CAST(v.content AS TEXT) END content
         FROM files f JOIN file_versions v ON v.file_id = f.id AND v.version = f.version
         WHERE f.deleted_at IS NULL AND (?2 IS NULL OR v.saved_by = ?2) AND (f.path LIKE ?1 ESCAPE '\\' OR content LIKE ?1 ESCAPE '\\') ORDER BY f.path LIKE ?1 ESCAPE '\\' DESC, v.saved_at DESC LIMIT 20`, like, by)
      .map((f) => ({ path: f.path, text: f.content?.toLowerCase().includes(words.toLowerCase()) ? around(f.content) : "" }));
    return { talk, tasks, files };
  }

  // ---- projects ----

  private showProject(p: ProjectRow) {
    const link = (repo: string | null, branch: string | null) => (repo ? `${repo}${branch ? `#${branch}` : ""}` : "");
    return { id: `P-${p.id}`, name: p.name, about: p.about, repo: link(p.target_repo, p.target_branch), upstream: link(p.upstream_repo, p.upstream_branch), files: `projects/${p.folder}`, closed: p.closed_at !== null, live: !!p.live, preview: p.preview, publish: p.publish };
  }
  projects() {
    return this.all<ProjectRow>("SELECT * FROM projects ORDER BY closed_at IS NOT NULL, name").map((p) => this.showProject(p));
  }
  /** The versions of the text of every project, newest first, without the text itself. */
  projectVersions() {
    return this.all<{ project: string; version: number; by: string; at: number }>("SELECT 'P-' || project_id project, version, saved_by \"by\", saved_at \"at\" FROM project_texts ORDER BY project_id, version DESC");
  }
  /** An earlier text of a project. Saving it again brings it back, as a new version. */
  projectText(input: { id?: unknown; version?: unknown }) {
    const project = this.project(input.id);
    const row = this.get<{ version: number; text: string }>("SELECT version, text FROM project_texts WHERE project_id = ? AND version = ?", project.id, Number(input.version) || 0);
    if (!row) throw new BoardError(`${project.name} has no version ${String(input.version)}.`);
    return row;
  }
  /** A project by its P-1 or its name. */
  private project(value: unknown): ProjectRow {
    const row = this.get<ProjectRow>("SELECT * FROM projects WHERE 'P-' || id = upper(?1) OR name = ?1", String(value).trim());
    if (!row) throw new BoardError(`There is no project ${String(value)}. Projects: ${this.projects().map((p) => `${p.id} ${p.name}`).join(", ") || "none yet"}.`);
    return row;
  }
  private projectOf(task: TaskRow): ProjectRow | null {
    const id = task.goal_id ? this.task(task.goal_id).project_id : task.project_id;
    return id ? this.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", id)! : null;
  }
  /** For a goal, or a task without a goal. */
  private projectFor(value: unknown): number | null {
    if (value === undefined || value === null || value === "") return null;
    const row = this.project(value);
    if (row.closed_at) throw new BoardError(`The project ${row.name} is archived.`);
    return row.id;
  }
  /** The leader makes, renames and closes projects. A coordinator may fill in the rest, such as a repository that was just made. */
  saveProject(actor: Actor, input: { id?: unknown; name?: unknown; about?: unknown; target?: unknown; upstream?: unknown; closed?: unknown; live?: unknown; preview?: unknown; publish?: unknown }) {
    this.lead(actor);
    const old = input.id ? this.project(input.id) : null;
    if (!old || input.name !== undefined || input.closed !== undefined || input.live !== undefined || input.preview !== undefined || input.publish !== undefined) this.leader(actor);
    return this.change(() => {
      const name = input.name === undefined && old ? old.name : text(input.name, "name", 60);
      if (this.get("SELECT 1 FROM projects WHERE name = ? AND id <> ?", name, old?.id ?? 0)) throw new BoardError(`There is already a project named ${name}.`);
      let id = old?.id;
      if (!id) {
        // The folder keeps its name when the project gets another one, so its files stay where they are.
        const plain = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
        const taken = new Set(this.all<{ folder: string }>("SELECT folder FROM projects").map((p) => p.folder));
        let folder = plain;
        for (let n = 2; taken.has(folder); n++) folder = `${plain}-${n}`;
        id = this.get<{ id: number }>("INSERT INTO projects (name, folder) VALUES (?, ?) RETURNING id", name, folder)!.id;
      }
      const next: Record<string, SQLInputValue> = { name };
      if (input.about !== undefined) next.about = optional(input.about, "about") ?? "";
      for (const field of ["target", "upstream"] as const) if (input[field] !== undefined) Object.assign(next, this.linkFields(input[field], field));
      if (input.live !== undefined) next.live = input.live ? 1 : 0;
      for (const field of ["preview", "publish"] as const) if (input[field] !== undefined) next[field] = optional(input[field], field) ?? "";
      if (input.closed !== undefined) {
        if (input.closed && this.tasks().some((t) => t.project?.id === `P-${id}`)) throw new BoardError("Finish or cancel its open goals and tasks first.");
        next.closed_at = input.closed ? this.now() : null;
      }
      this.run(`UPDATE projects SET ${Object.keys(next).map((key) => `${key} = ?`).join(", ")} WHERE id = ?`, ...Object.values(next), id);
      if (next.about !== undefined && next.about !== (old?.about ?? "")) {
        this.run("INSERT INTO project_texts SELECT ?1, coalesce(max(version), 0) + 1, ?2, ?3, ?4 FROM project_texts WHERE project_id = ?1", id, next.about, actor.name, this.now());
        // It can mean new work, and that is for the coordinator to see. The others hear it when they work again.
        if (old) this.tellChange(actor, this.seats().map((s) => s.name).filter((n) => n !== actor.name), this.top());
      }
      this.log(actor.name, old ? "project.changed" : "project.created", { project: `P-${id}`, name });
      return this.showProject(this.project(`P-${id}`));
    });
  }

  // ---- tasks ----

  private task(id: number): TaskRow {
    const row = this.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
    if (!row) throw new BoardError(`There is no task ${taskRef(id)}.`);
    return row;
  }
  current(name: string): TaskRow | undefined {
    return this.get<TaskRow>("SELECT * FROM tasks WHERE owner = ? AND status IN ('claimed', 'blocked') ORDER BY id LIMIT 1", name);
  }
  /** Work this seat could start now. */
  ready(name: string): TaskRow | undefined {
    return this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'open' AND assignee = ? ORDER BY id", name).find(
      (task) => this.obstacles(task).length === 0,
    );
  }
  private handedIn(name: string): TaskRow[] {
    if (this.seat(name).role !== "pr") return [];
    return this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status = 'submitted' AND blocked_by IS NULL ORDER BY updated_at, id")
      .filter((t) => (!t.reviewer || t.reviewer === name) && t.owner !== name && this.prFor(t.owner).includes(name) && !this.waitsFor(t).length)
      .map((t) => ({ t, holds: this.holdsUp(t.id) })).sort((x, y) => y.holds - x.holds).map(({ t }) => t);
  }
  /** How many tasks cannot go on before this one is done. */
  private holdsUp(id: number): number {
    return this.all<{ id: number }>("SELECT id FROM tasks WHERE kind = 'task' AND status NOT IN ('done', 'cancelled') AND id <> ? AND depends_on <> '[]'", id).filter((t) => this.leadsTo(t.id, id)).length;
  }
  /** The task that a reviewer is at. Nobody says which one they check, but their commands name it. */
  reviewing(name: string): string | null {
    const queue = this.handedIn(name);
    const now = this.namedIn(name, queue) ?? (queue.length === 1 ? queue[0]! : null);
    return now && taskRef(now.id);
  }
  private namedIn(name: string, queue: TaskRow[]): TaskRow | null {
    if (!queue.length) return null;
    return this.all<{ title: string }>("SELECT title FROM output WHERE seat = ? AND kind = 'tool' AND at > ? ORDER BY id DESC LIMIT 60", name, this.now() - 20 * 60_000)
      .map(({ title }) => queue.filter((t) => new RegExp(`(?:\\b(?:t|rc|b)-?)${t.id}\\b`, "i").test(title))).find((found) => found.length === 1)?.[0] ?? null;
  }
  private reviewers(): Seat[] {
    return this.seats().filter((s) => s.role === "pr" && !!s.vm && !!s.thread_id && s.duty === "on" && !s.alert);
  }
  /** Whether so much waits for a review that more work would only make the queue longer. */
  private flooded(): boolean {
    const waiting = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status = 'submitted' AND blocked_by IS NULL").filter((t) => !this.waitsFor(t).length).length;
    return waiting >= FLOOD * Math.max(1, this.reviewers().length);
  }
  /** What was handed in and waits for this member to review it. */
  toReview(name: string): string[] {
    return this.handedIn(name).map((t) => taskRef(t.id));
  }
  /** The reviewer for work of this member: who knows it already, or else who has the least to check. */
  private reviewerFor(owner: string, before: string | null): string | null {
    const can = this.prFor(owner).filter((n) => n !== owner && this.seat(n).duty === "on");
    return can.find((n) => n === before) ?? can.sort((x, y) => this.handedIn(x).length - this.handedIn(y).length)[0] ?? null;
  }
  /** The coordinator gives a review to another reviewer, unless somebody is at it already. */
  private moveReview(actor: Actor, task: TaskRow, to: string): void {
    const name = taskRef(task.id);
    this.mayGive(actor, to);
    const before = task.reviewer;
    if (before === to) throw new BoardError(`${to} reviews ${name} already.`);
    if (to === task.owner || !this.prFor(task.owner).includes(to)) throw new BoardError(`${to} cannot review ${name}. Give it to another reviewer.`);
    if (before && actor.role !== "leader" && this.reviewing(before) === name && this.now() - this.lastOutput(before) < AT_IT_MS)
      throw new BoardError(`${before} reviews ${name} right now. Leave it there. The board gives ${to} the next one.`);
    this.set(task.id, "submitted", { reviewer: to });
    this.tell(actor, task.id, `${to}, you review ${name} by ${task.owner}.${where(task)} ${task.evidence}${this.howToReview({ ...task, reviewer: to })}`, [to]);
    if (before) this.tell(BOARD, task.id, `${to} reviews ${name}, so leave it to them.`, [before], [before]);
  }
  /** Only reviewers review. One with nothing to check takes a task from one who has several. When all of them have too much, the coordinator hears who could become a reviewer too. */
  shareReviews(): void {
    const reviewers = this.reviewers().map((s) => s.name);
    const give = (task: TaskRow, to: string, why: string, from: string[]) => this.change(() => {
      this.set(task.id, "submitted", { reviewer: to });
      this.log("board", "review.shared", { id: taskRef(task.id), to });
      this.tell(BOARD, task.id, `${to}, you review ${taskRef(task.id)} by ${task.owner}, because ${why}.${where(task)} ${task.evidence}${this.howToReview(task)}`, [to]);
      if (from.length) this.tell(BOARD, task.id, `${to} reviews ${taskRef(task.id)}, so leave it to them.`, from, from);
    });
    for (const t of this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'submitted' AND reviewer IS NOT NULL")) {
      if (reviewers.includes(t.reviewer!)) continue;
      const other = this.prFor(t.owner).filter((n) => n !== t.owner && reviewers.includes(n)).sort((x, y) => this.handedIn(x).length - this.handedIn(y).length)[0];
      if (other) give(t, other, `${t.reviewer} does not review now`, []);
    }
    for (const name of reviewers) {
      const queue = this.handedIn(name);
      if (queue.length < 2) continue;
      const doing = this.namedIn(name, queue) ?? queue[0]!;
      const waiting = queue.filter((t) => t !== doing && this.now() - t.updated_at >= UNCLAIMED_MS);
      for (const task of waiting) {
        const free = this.prFor(task.owner).find((n) => n !== task.owner && reviewers.includes(n) && !this.handedIn(n).length);
        if (free) give(task, free, `${name} has more to check and you have time`, [name]);
      }
      const left = this.handedIn(name).filter((t) => waiting.some((w) => w.id === t.id));
      const boss = this.seat(name).reports_to;
      if (!left.length || !boss || this.seat(boss).role !== "coordinator") continue;
      const idle = this.standingStill(boss);
      const told = this.get<{ at: number | null }>("SELECT max(at) at FROM events WHERE kind = 'review.queue' AND json_extract(detail, '$.seat') = ?", name)!.at ?? 0;
      if (!idle.length || this.now() - told < REVIEWS_AGAIN) continue;
      this.change(() => {
        this.log("board", "review.queue", { seat: name, waiting: left.map((t) => taskRef(t.id)), to: boss });
        this.tell(BOARD, left[0]!.id, `${left.map((t) => taskRef(t.id)).join(", ")} ${left.length > 1 ? "wait" : "waits"} for ${name}, who is busy with ${taskRef(doing.id)}. ${idle.join(" and ")} ${idle.length > 1 ? "have" : "has"} nothing to do. If there is no new work for them, make one a reviewer: seat ${idle[0]} --role reviewer. The board then gives them a review.`, [boss]);
      });
    }
  }
  private howToReview(task: TaskRow): string {
    const name = taskRef(task.id);
    const last = this.lastOf(task);
    const again = this.get("SELECT 1 FROM events WHERE kind = 'task.reject' AND actor = ? AND json_extract(detail, '$.id') = ?", task.reviewer, name) ? `\n\nYou sent this back before. Check what you asked for and what that change can have broken, not everything once more. Only what is wrong for the person who uses it sends it back again: the rest is a new task, so tell the coordinator.` : "";
    const beside = last ? `\n\nThis is the last task of ${taskRef(last.id)}, so you also judge the whole. Take pictures of it and put them beside the words of the leader:\n\n${last.body.slice(0, 4000)}\n\nGo through them one by one. Is it there, and would a stranger who sees the picture call it that? "It runs without errors" does not answer that. What is missing or poor goes back. Add to your pr: --compared "for each thing that was asked, what you saw".` : "";
    return task.branch
      ? `\n\nUse it before you read the code, as somebody who has never seen it: also clumsily, against its edges and in the wrong order. Do not repeat their tests. Judge what they said is odd yourself. Wrong: reject ${name} --note "what must change". Good: ${this.target(task)?.upstream && (!task.reviewer || this.does(this.seat(task.reviewer)).includes(UPSTREAM)) ? `open its pull request and run: pr ${name} --link URL` : `approve ${name}`} --note "what you did with it, and the worst you found"${this.held(task) ? ` ${this.handOver(task)}` : "."}${this.held(task) || this.target(task)?.upstream ? "" : " The board then says who merges it."}${goesInto(this.target(task))}${again}${beside}`
      : `\n\nCheck it. Wrong: reject ${name} --note "what must change". Good: done ${name} --note "what you checked".`;
  }
  /** A reviewer with nothing to do, when enough others can review: one with nothing to do either, or else two for more than three developers. Who became a reviewer last goes back first. */
  private idleReviewer(mine: (seat: Seat) => boolean, need: number): string | null {
    const seats = this.seats().filter((s) => s.vm && s.thread_id && s.duty === "on" && !s.alert && mine(s));
    const reviewers = seats.filter((s) => s.role === "pr");
    const since = (name: string) => this.get<{ seq: number | null }>("SELECT max(seq) seq FROM events WHERE kind = 'seat.placed' AND json_extract(detail, '$.seat') = ?", name)!.seq ?? 0;
    // One with instructions of its own was made for something.
    const free = reviewers.filter((s) => !this.handedIn(s.name).length && !this.toMerge(s.name).length && !this.waiting(s.name) && !this.turnOpen(s.name));
    if (reviewers.length - 1 < (free.length < 2 && seats.filter((s) => s.role === "dev").length + 1 > 3 ? 2 : 1)) return null;
    return free.filter((s) => this.does(s).includes(need)).map((s) => s.name).sort((x, y) => since(y) - since(x))[0] ?? null;
  }
  /** Every goal has its own folder of branches, such as T-67-real-car/T-121-car-models. */
  private workBranch(task: TaskRow): string | null {
    if (task.kind !== "task") return null;
    const goal = task.goal_id ? this.task(task.goal_id) : null;
    // The folder says already which goal it is.
    const title = goal && task.title.toLowerCase().startsWith(goal.title.toLowerCase()) ? task.title.slice(goal.title.length) : task.title;
    return `${goal ? this.branchFolder(goal) : ""}${taskRef(task.id)}${this.slug(title)}`;
  }
  private branchFolder(goal: TaskRow): string {
    return `${taskRef(goal.id)}${this.slug(goal.title)}/`;
  }
  /** Tasks that need the code of each other share a branch. Theirs goes there first, and all of it into the main branch when the last one is ready. */
  private sharedBranch(goalId: number | null, target: unknown, name: unknown): Record<string, string | null> {
    if (!goalId) throw new BoardError("Only tasks of a goal share a branch: --goal T-1.");
    if (target !== undefined) throw new BoardError("Give --repo or --shared, not both.");
    const goal = this.task(goalId);
    const words = this.slug(text(name, "shared", 60)).slice(1);
    if (["none", "nothing", "no"].includes(words)) return { target_repo: null, target_branch: null };
    const code = this.target(goal);
    if (!code || code.upstream || !words) throw new BoardError("Name the shared branch in a few words, such as --shared \"police and weapons\". The goal needs a repository of your own.");
    return { target_repo: code.repo, target_branch: branchName(`${this.branchFolder(goal)}${words}`) };
  }
  /** When the last task of a shared branch is merged into it, somebody brings all of it into the main branch. Otherwise it would stay there unseen. */
  bringShared(): void {
    const shared = this.all<{ goal: number; branch: string; last: number; open: number }>(
      `SELECT goal_id goal, target_branch branch, max(CASE WHEN status = 'done' THEN id END) last, sum(status NOT IN ('done', 'cancelled')) open FROM tasks
       WHERE kind = 'task' AND goal_id IS NOT NULL AND target_branch IS NOT NULL GROUP BY goal_id, target_repo, target_branch`);
    for (const { goal: goalId, branch, last, open } of shared) {
      const goal = this.task(goalId);
      if (open || !last || goal.status !== "open" || !branch.startsWith(this.branchFolder(goal))) continue;
      if (this.get("SELECT 1 FROM tasks WHERE goal_id = ? AND branch = ? AND id > ?", goalId, branch, last)) continue;
      const boss = this.leadersOf(this.task(last))[0] ?? this.top()[0];
      if (!boss) continue;
      const parts = this.all<TaskRow>("SELECT * FROM tasks WHERE goal_id = ? AND target_branch = ? AND status = 'done' ORDER BY id", goalId, branch);
      const main = this.target(goal)?.branch ?? "main";
      const { id } = this.createTask({ name: boss, role: "coordinator" }, {
        goal: taskRef(goalId), anyway: true, allow_overlap: true, title: `Bring ${branch.split("/").at(-1)!.replaceAll("-", " ")} into the main branch`,
        summary: "The parts are ready together, so everybody gets them.",
        body: `${parts.map((t) => `${taskRef(t.id)} ${t.title}`).join("\n")}\n\nThese are all merged into the branch ${branch}. In your clone: git fetch origin && git switch ${branch} && git pull && git merge origin/${main}. Use the parts together, repair what does not fit, push and hand in. Do not make another branch.`,
      });
      const task = this.task(Number(id.slice(2)));
      const maker = this.task(last).owner;
      this.change(() => {
        this.set(task.id, "open", { branch });
        if (maker && this.seats().some((x) => x.name === maker && x.role === "dev" && x.duty === "on")) this.giveTo({ name: boss, role: "coordinator" }, task.id, maker);
      });
    }
  }
  private slug(words: string): string {
    return words.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).reduce((all, word) => (`${all}-${word}`.length > 40 ? all : `${all}-${word}`), "");
  }
  /** Whether merging this puts it online, and the leader has not said yes. Reviewing and publishing are two things. */
  private held(task: TaskRow): boolean {
    return task.kind === "task" && !task.go_live && !!(task.branch || task.commit_id || task.link) && !this.target(task)?.upstream && !!this.projectOf(task)?.live;
  }
  /** The goal of which this is the last task that is not finished. */
  private lastOf(task: TaskRow): TaskRow | null {
    if (!task.goal_id || this.get("SELECT 1 FROM tasks WHERE goal_id = ? AND id <> ? AND status NOT IN ('done', 'cancelled')", task.goal_id, task.id)) return null;
    return this.task(task.goal_id);
  }
  /** The first task of a goal is the whole in its plainest form. The leader sees it then, while it is cheap to change. */
  private firstToTry(task: TaskRow): void {
    const first = task.goal_id && this.get<{ id: number }>("SELECT min(id) id FROM tasks WHERE goal_id = ? AND created_by <> 'leader' AND status <> 'cancelled'", task.goal_id)?.id;
    if (first !== task.id || !(task.branch || task.link) || this.lastOf(task)) return;
    this.tell(BOARD, task.goal_id!, `The first version of ${taskRef(task.goal_id!)} is there: ${this.task(task.goal_id!).title}. It is plain, and the rest comes. Press Playtest it, and write in the goal what goes the wrong way: now it is easy to change. Nobody waits for you.`, ["leader"]);
  }
  /** What the reviewer adds, so that the leader can try it and decide. */
  private handOver(task: TaskRow): string {
    const preview = this.projectOf(task)?.preview;
    return `--changes "what is new for the people who use it, and what to try"${preview ? " --preview URL" : ""}. Everyone will see it, so look first for what is not for everyone: names, addresses, private links, notes about the work, also in pictures. Do not merge it: it goes online only when the leader says yes, and the board tells you.${preview ? `\n\nBefore you approve it, put it where the leader can try it. The leader wrote how:\n${preview}` : ""}`;
  }
  /** Keys and passwords that were found in what is handed on. A key of the team is never let through. The others can be a mistake of the search, so somebody may say so. */
  noteLeaks(actor: Actor, input: Record<string, unknown>, { leaks, missed }: LeakCheck): void {
    const task = this.task(Number(String(input.id).replace(/^T-/i, "")) || 0);
    const name = taskRef(task.id);
    const said = optional(input.not_secret, "not_secret") ?? (input.action === "publish" ? task.not_secret : null);
    const ours = leaks.filter((l) => l.ours);
    if (ours.length) this.alertOnce(task.id, `A key of your team is on GitHub: ${leakList(ours)}, in the branch of ${name}. Make a new one and delete the old one now. Taking it out of the files is not enough.`);
    if (ours.length || (leaks.length && !said)) throw new BoardError(`Not handed on. The branch of ${name} holds ${leakList(ours.length ? ours : leaks)}. Whoever can see the repository can read it, also in older commits. Make a new branch without it, from the main branch, and tell the leader which key must be replaced.${ours.length ? "" : ` If you looked and it is no secret, add --not-secret "what it is".`}`);
    this.change(() => this.run("UPDATE tasks SET leaks = ?, not_secret = ? WHERE id = ?", missed ? `Not searched: ${missed}.` : leaks.length ? `Found ${leakList(leaks)}. Said to be no secret: ${said}` : "None found in its commits.", leaks.length ? said : null, task.id));
  }
  private alertOnce(id: number, words: string): void {
    if (!this.get("SELECT 1 FROM messages WHERE place = ? AND text = ?", `task:${id}`, words)) this.change(() => this.tell(BOARD, id, words, ["leader"]));
  }
  /** What is approved, and this member has to merge. */
  private toMerge(name: string): TaskRow[] {
    return this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'approved' AND (link IS NOT NULL OR branch IS NOT NULL) ORDER BY id").filter((t) => this.mergerOf(t) === name && !this.target(t)?.upstream && !this.held(t));
  }
  /** Something can come between the approval and the merge, such as a restart. It says so once, because some projects leave the merge to the leader. */
  remindMerges(): void {
    for (const seat of this.seats().filter((s) => s.duty === "on" && !this.turnOpen(s.name))) for (const task of this.toMerge(seat.name)) {
      if (this.now() - task.updated_at < MERGE_MS || this.get("SELECT 1 FROM events WHERE kind = 'merge.reminded' AND at >= ? AND json_extract(detail, '$.id') = ?", task.updated_at, taskRef(task.id))) continue;
      this.change(() => {
        this.log("board", "merge.reminded", { id: taskRef(task.id), to: seat.name });
        this.tell(BOARD, task.id, `${seat.name}, ${taskRef(task.id)} is approved and not merged yet: ${task.link ?? task.branch}. Run: merge ${taskRef(task.id)}. Leave it only if the project says that the leader merges.`, [seat.name]);
      });
    }
  }
  /** The leader took a developer off duty in the middle of a task. Others wait for it, so it goes to somebody who works. */
  passOnWork(): void {
    const devs = this.seats().filter((s) => s.role === "dev");
    // With nobody on duty the leader stopped the work, and everybody goes on with their own later.
    if (!devs.some((s) => s.duty === "on" && s.vm && !s.alert)) return;
    for (const { name } of devs.filter((s) => s.duty === "off")) {
      const since = this.get<{ at: number | null }>("SELECT max(at) at FROM events WHERE kind = 'seat.duty' AND json_extract(detail, '$.seat') = ?", name)!.at;
      if (since === null || this.now() - since < AWAY_MS) continue;
      this.freeTasksOf(name, "is off duty", devs);
    }
    // Also what came back to it with a review.
    for (const { name } of this.seats().filter((s) => this.onlyReviews(s))) this.freeTasksOf(name, "only reviews now", devs);
  }
  private becomes(name: string, kind: "dev" | "pr"): void {
    const seat = this.seat(name);
    // It goes on doing what its own role does, and gets that role back.
    const home = this.role(seat.home_role ?? seat.role_id);
    const role = home.kind === kind ? home : this.role(kind);
    this.run("UPDATE seats SET role = ?, role_id = ?, home_role = ? WHERE name = ?", role.kind, role.id, role.id === home.id ? null : home.id, name);
    this.log("board", "seat.placed", { seat: name, role: role.name, reports_to: seat.reports_to ?? "leader" });
    this.tellChange(LEADER, [name]);
  }
  /** Whether the leader made it a reviewer. One that the board made a reviewer for a while still finishes its own work. */
  private onlyReviews(seat: Seat): boolean {
    const placed = this.get<{ actor: string }>("SELECT actor FROM events WHERE kind = 'seat.placed' AND json_extract(detail, '$.seat') = ? ORDER BY seq DESC LIMIT 1", seat.name)?.actor;
    return seat.role === "pr" && (!suits(this.does(seat), "dev") || placed === "leader");
  }
  private freeTasksOf(name: string, why: string, devs: Seat[]): void {
    for (const task of this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND blocked_by IS NULL AND ((status = 'claimed' AND owner = ?1) OR (status = 'open' AND assignee = ?1)) ORDER BY id", name)) {
      this.change(() => {
        this.set(task.id, "open", { owner: null, assignee: null });
        this.log("board", "task.passed_on", { id: taskRef(task.id), from: name });
        // Work that was sent back is open when its author did something else meanwhile.
        const begun = task.status === "claimed" || task.reviewer ? ` What ${name} pushed is on the branch ${this.workBranch(task)}: look there first, and go on from it if it is any good.` : "";
        const there = devs.filter((s) => s.name !== name && s.duty === "on");
        const kinds = this.workKinds().filter((one) => !NO_MARK.includes(one.id) && there.some((s) => this.does(s).includes(one.id)));
        const marks = !kinds.length || there.some((s) => !this.unfit(s, task)) ? "" : ` No other developer does ordinary coding, so mark it, or nobody gets it: edit ${taskRef(task.id)} --for ${kinds.map(mark).join(" or ")} --why "why".`;
        this.tell(BOARD, task.id, `${name} ${why}, so ${taskRef(task.id)} is free for somebody else.${begun}${marks}`, [name, ...this.leadersOf(task)], []);
      });
    }
  }
  /** Gives tasks that nobody was chosen for to developers who are free, whatever project they worked on before. */
  offerTasks(): void {
    const free = this.seats().filter((s) => s.role === "dev" && s.duty === "on" && s.thread_id && !s.alert && !this.current(s.name) && !this.ready(s.name));
    // More work would only make the queue of reviews longer, so who is free reviews. Who has nothing to review any more goes back below.
    const own = (name: string) => this.get<{ n: number }>("SELECT count(*) n FROM tasks WHERE status = 'submitted' AND owner = ?", name)!.n;
    const devs = this.seats().filter((s) => s.role === "dev" && !!s.vm && s.duty === "on" && !s.alert);
    const helps = devs.length > 1 && this.flooded() ? free.filter((s) => s.vm && suits(this.does(s), "pr") && suits(this.does(s), "dev")).sort((x, y) => own(x.name) - own(y.name))[0] : undefined;
    if (helps) {
      this.change(() => this.becomes(helps.name, "pr"));
      this.shareReviews();
      free.splice(free.indexOf(helps), 1);
    }
    const waiting = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND status = 'open' AND assignee IS NULL AND updated_at < ? ORDER BY id", this.now() - UNCLAIMED_MS);
    // What others wait for goes first.
    const first = waiting.filter((task) => !this.obstacles(task).length).map((task) => ({ task, holds: this.holdsUp(task.id) })).sort((x, y) => y.holds - x.holds);
    for (const { task } of first) {
      const maker = this.names("coordinator").includes(task.created_by) ? task.created_by : null;
      const can = free.filter((s) => (!maker || !this.seat(maker).reports_to || this.teamOf(maker).has(s.name)) && !this.unfit(s, task));
      if (!can.length) {
        const need = this.needs(task.work);
        const who = this.canDo(need);
        // It waits for whoever does such work.
        if (need !== CODER && who.some((s) => s.role === "dev")) continue;
        if (!who.length) {
          this.tellNobody(task);
          continue;
        }
        const idle = this.idleReviewer((s) => !maker || !this.seat(maker).reports_to || this.teamOf(maker).has(s.name), need);
        if (idle) this.change(() => {
          this.becomes(idle, "dev");
          this.tell(BOARD, task.id, `${idle} had nothing to review, so it is a developer now and takes ${taskRef(task.id)}.`, this.leadersOf(task), this.leadersOf(task));
          this.giveTo(BOARD, task.id, idle);
        });
        continue;
      }
      // Who knows the project already goes first.
      const project = this.projectOf(task)?.id;
      const knows = (name: string) => {
        const last = this.get<TaskRow>("SELECT * FROM tasks WHERE owner = ? ORDER BY updated_at DESC LIMIT 1", name);
        return !!last && !!project && this.projectOf(last)?.id === project;
      };
      const best = this.first(can, task), among = best.length ? best : can;
      const seat = among.find((s) => knows(s.name)) ?? among[0]!;
      this.change(() => this.giveTo(BOARD, task.id, seat.name));
      free.splice(free.indexOf(seat), 1);
    }
  }
  /** With `full`, the task also says what its project is about. Lists leave that out. */
  showTask(id: number, full = false) {
    const task = this.task(id);
    const project = this.projectOf(task);
    const last = this.get<{ seat: string; done: string; next: string; blocker: string | null; commit_id: string | null; created_at: number }>(
      "SELECT seat, done, next, blocker, commit_id, created_at FROM checkpoints WHERE task_id = ? ORDER BY id DESC LIMIT 1",
      id,
    );
    const steps = this.all<StepRow>("SELECT * FROM steps WHERE task_id = ? ORDER BY id", id);
    const asked = questionsOf(task);
    return {
      id: taskRef(id),
      kind: task.kind,
      goal: task.goal_id ? taskRef(task.goal_id) : null,
      project: project && { id: `P-${project.id}`, name: project.name, ...(full ? { about: project.about, files: `projects/${project.folder}` } : {}) },
      title: task.title,
      summary: task.summary,
      body: task.body,
      ...(task.scale ? { scale: task.scale, size: SCALES[task.scale]!.words } : {}),
      ...(asked && (asked.list.length || asked.understood || asked.chosen) ? { questions: { answered: asked.answered, round: asked.rounds, list: asked.list, meanwhile: !!asked.meanwhile, ...(asked.chosen ? { chosen: asked.chosen } : {}), ...(asked.understood ? { understood: asked.understood } : {}) } } : {}),
      checks: task.checks,
      steps: steps.map((s) => ({ id: `S-${s.id}`, title: s.title, by: s.created_by, done: s.done_at !== null })),
      attached: this.attached(id),
      created_by: task.created_by,
      updated: new Date(task.updated_at).toISOString(),
      reviewer: task.reviewer,
      target: this.target(task),
      own_target: task.target_repo !== null,
      own_upstream: task.upstream_repo !== null,
      branch: task.branch,
      work_branch: task.branch ?? this.workBranch(task),
      status: task.status,
      blocked: task.blocked_by ? { by: task.blocked_by, as: task.blocked_as || null, why: task.blocked_why } : null,
      closed: task.closed_as ? { as: task.closed_as, by: task.closed_by, why: task.closed_why } : null,
      assignee: task.assignee,
      owner: task.owner,
      ...(task.work ? { marked_for: task.work, marked_why: task.work_why } : {}),
      needs: this.needsOf(id).map((n) => ({ id: `N-${n.id}`, title: n.title, by: n.created_by, met: n.met_at !== null, how: n.met_how, ...(n.link ? { link: n.link, until: UNTIL[n.until]!.words, stands: n.standing ? STANDS[n.standing as Standing] : null } : {}) })),
      paths: JSON.parse(task.paths) as string[],
      depends_on: (JSON.parse(task.depends_on) as number[]).map(taskRef),
      commit: task.commit_id,
      evidence: task.evidence,
      link: task.link,
      preview: task.preview,
      changes: task.changes,
      leaks: task.leaks,
      to_publish: task.status === "approved" && !!task.link && this.held(task),
      merger: task.status === "approved" ? this.mergerOf(task) : null,
      last_checkpoint: last
        ? { by: last.seat, done: last.done, next: last.next, blocker: last.blocker, commit: last.commit_id, at: new Date(last.created_at).toISOString() }
        : null,
    };
  }
  tasks(input: { all?: unknown } = {}) {
    const rows = this.all<{ id: number }>(
      `SELECT id FROM tasks WHERE status NOT IN ('done', 'cancelled') ${input.all ? "OR id IN (SELECT id FROM tasks WHERE status IN ('done', 'cancelled') ORDER BY updated_at DESC LIMIT 200)" : ""} ORDER BY id DESC`,
    );
    return rows.map((r) => this.showTask(r.id));
  }

  /** Where the finished code goes: the task's own repository, or that of its goal or project. A branch is optional. */
  private target(task: TaskRow): Code | null {
    const project = task.goal_id ? null : this.projectOf(task);
    // What a task takes over: from its goal, which has it from the project, or from the project itself.
    const goal: Code | null = task.goal_id ? this.target(this.task(task.goal_id))
      : project?.target_repo ? { repo: project.target_repo, branch: project.target_branch, upstream: project.upstream_repo ? { repo: project.upstream_repo, branch: project.upstream_branch } : null }
      : null;
    const own = task.target_repo ? { repo: task.target_repo, branch: task.target_branch } : null;
    const upstream = task.upstream_repo ? { repo: task.upstream_repo, branch: task.upstream_branch } : null;
    // The goal's upstream belongs to the goal's repository, so a task with another repository does not take it.
    if (own) return { ...own, upstream };
    return goal && { ...goal, upstream: upstream ?? goal.upstream };
  }
  private linkFields(value: unknown, field: "target" | "upstream"): Record<string, string | null> {
    const link = optional(value, field);
    const target = link ? parseTarget(link) : null;
    return { [`${field}_repo`]: target?.repo ?? null, [`${field}_branch`]: target?.branch ?? null };
  }
  private lines(value: unknown, field: string): string[] {
    return list(value, field).map((line) => text(line, field, 300));
  }
  private goalFor(value: unknown): number | null {
    if (value === undefined || value === null || value === "") return null;
    const goal = this.task(ref(value, "T"));
    if (goal.kind !== "goal") throw new BoardError(`${taskRef(goal.id)} is not a goal.`);
    if (["done", "cancelled"].includes(goal.status)) throw new BoardError(`The goal ${taskRef(goal.id)} is ${goal.status}.`);
    return goal.id;
  }
  /** The leader sets goals. Tasks belong to a goal, and steps are the small parts of a task. */
  /** Tasks in the same project that were closed without work and sound like a new one. Nobody should look into them twice. */
  private endedLike(title: string, paths: string[], project: number | null): string[] {
    const words = (value: string) => new Set((value.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]*[\p{L}\p{N}]/gu) ?? []).filter((word) => word.length > 2 && !/^(?:the|and|for|with|into|from|that|this)$/.test(word)));
    const wanted = words(title);
    return this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'task' AND closed_as IN ('already_done', 'not_possible') ORDER BY updated_at DESC").filter((task) => {
      if ((task.goal_id ? this.task(task.goal_id).project_id : task.project_id) !== project) return false;
      const known = words(task.title);
      const both = [...wanted].filter((word) => known.has(word));
      // A name such as R2.H1 says more than ordinary words do.
      return both.some((word) => /\d/.test(word) && /\p{L}/u.test(word) && word.length > 3) || (both.length > 1 && both.length / Math.min(wanted.size, known.size) >= 0.6)
        || (both.length > 0 && (JSON.parse(task.paths) as string[]).some((path) => /\.\w+$/.test(path) && paths.includes(path)));
    }).slice(0, 3).map((task) => `${taskRef(task.id)} "${task.title}" was closed as ${ENDS[task.closed_as as keyof typeof ENDS]}: ${task.closed_why || "no reason given"}`.replace(/\.?\s*$/, "."));
  }
  /** Finished and closed goals and tasks, the newest first, in a few words each. All the words must be in one. */
  finished(input: { text?: unknown }) {
    const words = String(input.text ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 8);
    const like = words.map((word) => `%${word.replace(/[\\%_]/g, "\\$&")}%`);
    const found = this.all<TaskRow>(
      `SELECT * FROM tasks WHERE status IN ('done', 'cancelled')
         ${like.map((_, i) => `AND ('T-' || id || ' ' || title || ' ' || body || ' ' || paths || ' ' || closed_why || ' ' || coalesce(evidence, '')) LIKE ?${i + 1} ESCAPE '\\'`).join(" ")}
         ORDER BY updated_at DESC, id DESC LIMIT 100`, ...like);
    return found.map((task) => ({
      id: taskRef(task.id), title: task.title, ended: task.closed_as ? ENDS[task.closed_as as keyof typeof ENDS] : task.status,
      why: task.closed_why || (task.evidence ?? "").slice(0, 300), by: task.closed_by ?? task.owner, link: task.link, at: new Date(task.updated_at).toISOString(),
    }));
  }
  createTask(
    actor: Actor,
    input: {
      kind?: unknown; goal?: unknown; project?: unknown; title?: unknown; summary?: unknown; body?: unknown; checks?: unknown; paths?: unknown; steps?: unknown;
      attach?: unknown; depends_on?: unknown; assignee?: unknown; allow_overlap?: unknown; target?: unknown; upstream?: unknown; anyway?: unknown; scale?: unknown; /** A branch that several tasks of the goal share before their work goes into the main branch. */ shared?: unknown; /** The kind of work, when the leader keeps somebody for it. */ work?: unknown; work_why?: unknown; /** Whether the coordinator asks the leader before it plans a goal. */ ask?: unknown;
    },
  ) {
    this.lead(actor);
    const kind = input.kind === "goal" ? "goal" : "task";
    if (kind === "goal") this.leader(actor);
    const title = text(input.title, "title", 200);
    const about = summary(actor, input.summary);
    const body = text(input.body, "body");
    const paths = kind === "goal" ? [] : list(input.paths, "paths");
    return this.change(() => {
      const depends = kind === "goal" ? [] : [...new Set(list(input.depends_on, "depends_on").map((id) => this.task(ref(id, "T")).id))];
      const goalId = kind === "goal" ? null : this.goalFor(input.goal);
      const projectId = kind === "task" && input.goal ? null : this.projectFor(input.project);
      if (kind === "task" && actor.role !== "leader" && goalId) this.mustBeAnswered(goalId);
      if (kind === "task" && actor.role !== "leader" && input.anyway !== true) {
        const before = this.endedLike(title, paths, goalId ? this.task(goalId).project_id : projectId);
        if (before.length) throw new BoardError(`This looks like work that was closed before. ${before.join(" ")} Read that first. If yours is something else, or that changed, add --anyway.`);
      }
      const { id } = this.get<{ id: number }>(
        `INSERT INTO tasks (title, body, paths, depends_on, allow_overlap, created_by, created_at, updated_at, kind, goal_id, checks, project_id, summary)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9, ?10, ?11, ?12) RETURNING id`,
        title,
        body,
        JSON.stringify(paths),
        JSON.stringify(depends),
        input.allow_overlap === true ? 1 : 0,
        actor.name,
        this.now(),
        kind,
        goalId,
        optional(input.checks, "checks") ?? "",
        projectId,
        about,
      )!;
      this.set(id, "open", { ...this.linkFields(input.target, "target"), ...this.linkFields(input.upstream, "upstream"), scale: kind === "goal" ? scale(input.scale) : "", questions: kind === "goal" && input.ask === true ? JSON.stringify({ rounds: 0, answered: false, list: [] } satisfies Questions) : "" });
      if (input.work !== undefined && kind === "task") this.set(id, "open", this.workOf(actor, input.work, input.work_why));
      if (input.shared !== undefined) this.set(id, "open", this.sharedBranch(goalId, input.target, input.shared));
      this.log(actor.name, "task.created", { id: taskRef(id) });
      if (kind === "task") for (const step of this.lines(input.steps, "steps")) this.addStepTo(actor, id, step);
      for (const path of list(input.attach, "attach")) this.attachTo(id, path);
      if (input.assignee && kind === "task") this.giveTo(actor, id, String(input.assignee));
      else if (actor.role === "leader") this.tell(actor, id, `New ${kind} ${taskRef(id)}: ${title}`, []);
      return this.showTask(id);
    });
  }

  private mustBeAnswered(id: number): void {
    const asked = questionsOf(this.task(id));
    if (!asked || asked.meanwhile) return;
    if (asked.answered) {
      if (asked.decided === false) throw new BoardError(`First look at what the leader answered about ${taskRef(id)}. ${this.howToDecide(id, asked)}`);
      if (!asked.leaves && !this.planned(id)) throw new BoardError(`Put your plan beside every sentence of the leader first. What does it leave out, make smaller, or do in a way that looks or sounds worse, also because of a rule that you made yourself, such as "no pictures by others"? Say each: ask ${taskRef(id)} --leaves-out "People cannot get out of the car" --leaves-out "..." - and the leader decides. If it is nothing: ask ${taskRef(id)} --leaves-out nothing. That stands in the goal, and the leader judges the result by it.`);
      return;
    }
    if (asked.rounds) throw new BoardError(`The leader has not answered your questions about ${taskRef(id)} yet. End your turn: the board wakes you with the answers.`);
    throw new BoardError(`Ask the leader first what the brief of ${taskRef(id)} leaves open: ask ${taskRef(id)} --question "What? | what you would choose" - at most ${ASK.most}, all at once.`);
  }
  /** Whether somebody other than the leader made a task of it already. */
  private planned(id: number): boolean {
    return !!this.get("SELECT 1 FROM tasks WHERE goal_id = ? AND created_by <> 'leader'", id);
  }
  /** What the coordinator leaves out is for the leader to know, and to decide as long as nobody has started. */
  private leaveOut(actor: Actor, id: number, asked: Questions | null, leaves: string[]) {
    const goal = this.task(id);
    const nothing = leaves.length === 1 && /^(nothing|none)\W*$/i.test(leaves[0]!);
    if (leaves.length > 10) throw new BoardError("Name the 10 that change most.");
    if (nothing) {
      if (asked) this.set(id, goal.status, { questions: JSON.stringify({ ...asked, leaves: asked.leaves ?? [] } satisfies Questions) });
      this.log(actor.name, "goal.leaves", { id: taskRef(id), note: "nothing" });
      return this.showTask(id);
    }
    this.log(actor.name, "goal.leaves", { id: taskRef(id), note: leaves.join("; ") });
    const words = leaves.map((line, n) => `${n + 1}. ${line}`).join("\n");
    if (!asked || this.planned(id) || asked.rounds >= ASK.rounds) {
      const old = asked ?? { rounds: 0, answered: true, list: [] };
      this.leaveOpen(goal, { ...old, leaves: [...(old.leaves ?? []), ...leaves] }, leaves.map((line) => ({ ...mayI(line), by: actor.name })));
      this.tell(actor, id, `My plan for ${taskRef(id)} leaves this out or limits it:\n\n${words}\n\nSay in the goal whether that is all right. The work goes on meanwhile.`, ["leader"]);
      return this.showTask(id);
    }
    const list = leaves.map(mayI);
    this.set(id, goal.status, { questions: JSON.stringify({ ...asked, rounds: asked.rounds + 1, answered: false, list, before: [...(asked.before ?? []), ...asked.list], leaves } satisfies Questions) });
    this.tell(actor, id, `My plan for ${taskRef(id)} would leave this out or limit it:\n\n${words}\n\nSay in the goal whether that is all right. Nobody starts before that.`, ["leader"]);
    return this.showTask(id);
  }
  /** Adds questions that wait in the goal while the work goes on. The goal is not finished before they are answered. */
  private leaveOpen(goal: TaskRow, old: Questions, more: Question[]): void {
    const waits = !old.answered;
    this.set(goal.id, goal.status, { questions: JSON.stringify({ ...old, rounds: waits ? old.rounds : old.rounds + 1, answered: false, decided: true, meanwhile: true, list: [...(waits ? old.list : []), ...more], before: [...(old.before ?? []), ...(waits ? [] : old.list)] } satisfies Questions) });
  }
  /** The questions of a goal that wait while the work goes on. */
  private stillOpen(goal: number | null): Question[] {
    const asked = goal ? questionsOf(this.task(goal)) : null;
    return asked?.meanwhile && !asked.answered ? asked.list : [];
  }
  /** What a member decided itself becomes a question for the leader. The work goes on with that choice. */
  openQuestion(actor: Actor, input: { id?: unknown; questions?: unknown; holds?: unknown; instead?: unknown; needs?: unknown; looked?: unknown }) {
    return this.change(() => this.addQuestions(actor, input));
  }
  private addQuestions(actor: Actor, input: { id?: unknown; questions?: unknown; holds?: unknown; instead?: unknown; needs?: unknown; looked?: unknown }) {
    const task = this.task(ref(input.id, "T"));
    const goal = this.task(task.kind === "goal" ? task.id : task.goal_id ?? 0);
    const instead = optional(input.instead, "instead");
    if (instead) return this.sayAgain(actor, goal, instead, input.questions);
    if (goal.status !== "open") throw new BoardError(`${taskRef(goal.id)} is ${goal.status}, so there is nothing left to ask.`);
    if (task.kind === "goal" && actor.role !== "leader") this.mustLeadTask(actor, task);
    const old = questionsOf(goal) ?? { rounds: 0, answered: true, list: [] };
    if (!old.meanwhile && !old.answered) throw new BoardError(`Nobody has started ${taskRef(goal.id)} yet. Use ask.`);
    const holds = list(input.holds, "holds").map((one) => {
      const held = this.task(ref(one, "T"));
      if (held.goal_id !== goal.id || held.status !== "open") throw new BoardError(`${taskRef(held.id)} is no task of ${taskRef(goal.id)} that still has to start.`);
      return held.id;
    });
    const plain = (words: string) => words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const known = [...(old.before ?? []), ...old.list, ...(old.chosen ?? [])].map((q) => plain(q.question));
    const more = this.questionLines(input.questions).map(plainly).filter((q) => !known.includes(plain(q.question)));
    if (more.length > 3) throw new BoardError("At most 3 at once: those that the leader would notice most. What the goal answers, such as with 'realistic', is no question: build it that way.");
    if (!more.length) return this.showTask(goal.id);
    const needs = optional(input.needs, "needs");
    if (needs && !ONLY_LEADER.includes(needs)) throw new BoardError(`--needs is one of: ${ONLY_LEADER.join(", ")}. Anything else you choose yourselves, as the brief suggests.`);
    const boss = this.seat(actor.name).role === "coordinator";
    if (needs && !boss) throw new BoardError("Only the coordinator asks the leader. Tell them what you need.");
    // The brief is there to choose by. The leader is not asked for every decision.
    if (!needs) {
      if (holds.length) throw new BoardError("No task waits for a choice that the team can make. Choose as the brief suggests, and go on.");
      this.set(goal.id, goal.status, { questions: JSON.stringify({ ...old, chosen: [...(old.chosen ?? []), ...more.map((q) => ({ ...q, by: actor.name, at: taskRef(task.id) }))] } satisfies Questions) });
      this.log(actor.name, "goal.chose", { id: taskRef(goal.id), note: more.map((q) => `${q.question} ${q.choice}`).join("; ") });
      const bosses = this.leadersOf(task, actor.name);
      this.tell(actor, task.id, `I chose this myself:\n\n${more.map((q) => `- ${whole(q)} ${q.choice}`).join("\n")}\n\nIt stands in ${taskRef(goal.id)}, where the leader can change it. Coordinator: check it against the brief and what the leader answered already. If it does not fit, have it built as they say.`, bosses, bosses);
      return this.showTask(goal.id);
    }
    // The leader sees on the page who is not signed in or not started, and has reasons for it.
    if (needs === "account" && more.some((q) => this.seats().some((s) => !s.thread_id && new RegExp(`\\b${s.name}\\b`, "i").test(`${q.scene ?? ""} ${q.question}`)))) throw new BoardError("The leader sees on the page which members are not signed in or not started yet, and decides when. Do not ask. Plan with those who work.");
    if (!optional(input.looked, "looked")) throw new BoardError(`First read ${taskRef(goal.id)} again: the brief, and what the leader answered already. Does it follow from that? Then build it so, and ask nothing. If not, ask again with --looked "what they say about it, and why that is not enough".`);
    const open = this.stillOpen(goal.id).length;
    if (open + more.length > OPEN) throw new BoardError(`${open} questions wait for the leader already, and more than ${OPEN} are too many. Go on with what does not need this.`);
    this.leaveOpen(goal, old, more.map((q) => ({ ...q, by: actor.name, at: taskRef(task.id), needs, ...(holds.length ? { holds } : {}) })));
    this.log(actor.name, "goal.raised", { id: taskRef(goal.id), note: more.map((q) => q.question).join(" ") });
    this.tell(actor, goal.id, `${more.length === 1 ? "An open question" : "Open questions"} from ${taskRef(task.id)}:\n\n${more.map((q) => `- ${whole(q)} I chose: ${q.choice}`).join("\n")}\n\nThe work goes on with that. Answer in the goal, which is not finished before.`, ["leader"]);
    return this.showTask(goal.id);
  }
  /** The leader wants something else than the team chose. */
  overrule(actor: Actor, input: { id?: unknown; question?: unknown; answer?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const goal = this.task(ref(input.id, "T"));
      const now = questionsOf(goal);
      const one = now?.chosen?.find((q) => q.question === input.question);
      if (!now || !one) throw new BoardError("That is no choice of the team any more.");
      if (goal.status !== "open") throw new BoardError(`${taskRef(goal.id)} is ${goal.status}. Write what you want instead as a comment.`);
      const answer = text(input.answer, "answer", 1000);
      this.leaveOpen(goal, { ...now, chosen: now.chosen!.filter((q) => q !== one) }, [one]);
      const next = questionsOf(this.task(goal.id))!;
      return this.answerSome(actor, goal.id, next, next.list.map((q) => ({ ...q, answer: q.question === one.question ? answer : "" })));
    });
  }
  /** The leader has better things to do: every open question goes, and the choices of the team stand. */
  dismissAll(actor: Actor, input: { id?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const goal = this.task(ref(input.id, "T"));
      const list = this.stillOpen(goal.id);
      if (!list.length) throw new BoardError("No question is open.");
      return this.answerSome(actor, goal.id, questionsOf(goal)!, list.map((q) => ({ ...q, answer: DISMISSED })));
    });
  }
  /** What the leader wrote to a member in its own words, in its chat or over the board, newest first. */
  private leaderSaid(name: string): { words: string; at: number }[] {
    return [
      ...this.all<{ words: string; at: number }>("SELECT text words, at FROM output WHERE seat = ? AND kind = 'you' ORDER BY id DESC LIMIT 50", name),
      ...this.all<{ words: string; at: number }>("SELECT m.text words, m.created_at at FROM messages m JOIN inbox i ON i.message_id = m.id WHERE i.recipient = ? AND m.sender = 'leader' ORDER BY m.id DESC LIMIT 50", name)
        .filter(({ words }) => !/^(?:My answers about|I do not understand) /.test(words)),
    ].sort((a, b) => b.at - a.at);
  }
  /** The leader wrote to a coordinator that still has questions open. The words may answer them, and only the coordinator can tell. */
  wroteWhileAsked(name: string): void {
    if (this.seat(name).role !== "coordinator" || !this.leaderSaid(name).length) return;
    const { at } = this.leaderSaid(name)[0]!;
    for (const goal of this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open' AND questions IS NOT NULL")) {
      const open = this.stillOpen(goal.id).filter((q) => !q.needs && !q.question.startsWith("May I"));
      // Only what was written after the questions can be about them.
      const asked = this.get<{ at: number | null }>("SELECT max(at) at FROM events WHERE kind = 'goal.raised' AND json_extract(detail, '$.id') = ?", taskRef(goal.id))?.at ?? 0;
      if (!open.length || at <= asked || this.get("SELECT 1 FROM messages WHERE sender = 'board' AND place = ? AND created_at >= ? AND text LIKE 'The leader wrote to %'", `task:${goal.id}`, at)) continue;
      this.change(() => this.tell(BOARD, goal.id, `The leader wrote to ${name}, and ${open.length} of your questions about ${taskRef(goal.id)} are still open:\n${open.map((q) => `- ${q.question} You chose: ${q.choice}`).join("\n")}\n\nDo the words of the leader answer them, or tell you to choose yourself? Then take them back, with those words: question ${taskRef(goal.id)} --told "what the leader wrote". Have changed what was chosen differently. If the words are about something else, do nothing.`, [name]));
    }
  }
  /** The leader told the coordinator to stop asking, so it clears its own questions and quotes their words. What only the leader can give stays open. */
  stopAsking(actor: Actor, input: { id?: unknown; told?: unknown }) {
    return this.change(() => {
      const goal = this.task(ref(input.id, "T"));
      this.mustLeadTask(actor, goal);
      const told = text(input.told, "told", 500);
      if (told.length < 8 || !this.leaderSaid(actor.name).some(({ words }) => plainWords(words).includes(plainWords(told)))) throw new BoardError(`The leader did not write that to you. Name their own words, as they wrote them: --told "go and look at it yourself".`);
      const asked = questionsOf(goal);
      const gone = this.stillOpen(goal.id).filter((q) => !q.needs && !q.question.startsWith("May I"));
      if (!asked || !gone.length) throw new BoardError("No question is open that the team could answer itself.");
      const left = asked.list.filter((q) => !gone.includes(q) && !gone.some((g) => g.question === q.question));
      this.set(goal.id, goal.status, { questions: JSON.stringify({ ...asked, answered: !left.length, meanwhile: left.length > 0, list: left, chosen: [...(asked.chosen ?? []), ...gone.map(({ unclear: _, holds: __, ...q }) => q)] } satisfies Questions) });
      this.log(actor.name, "goal.chose", { id: taskRef(goal.id), note: `${gone.length} questions, because the leader wrote: ${told}` });
      return this.showTask(goal.id);
    });
  }
  /** The leader does not understand these. They stay open, and whoever asked says them again. */
  unclear(actor: Actor, input: { id?: unknown; question?: unknown; note?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const id = ref(input.id, "T");
      const asked = questionsOf(this.task(id));
      const one = asked && !asked.answered ? asked.list.find((q) => q.question === input.question) : null;
      if (!one) throw new BoardError("This question is not open any more.");
      if (!one.unclear) this.sendBack(actor, id, new Map([[one.question, String(input.note ?? "").trim().slice(0, 1000)]]));
      return this.showTask(id);
    });
  }
  /** `questions` holds what the leader wrote about each. */
  private sendBack(actor: Actor, id: number, questions: Map<string, string>): void {
    const goal = this.task(id);
    const asked = questionsOf(goal)!;
    const lost = asked.list.filter((q) => questions.has(q.question));
    this.set(id, goal.status, { questions: JSON.stringify({ ...asked, list: asked.list.map((q) => (lost.includes(q) ? { ...q, answer: "", unclear: true } : q)) } satisfies Questions) });
    this.log(actor.name, "goal.unclear", { id: taskRef(id), note: lost.map((q) => q.question).join(" ") });
    const here = new Set(this.seats().map((s) => s.name));
    const askers = new Map<string, Question[]>();
    for (const q of lost) for (const name of q.by && here.has(q.by) ? [q.by] : this.top()) askers.set(name, [...(askers.get(name) ?? []), q]);
    for (const [name, all] of askers) {
      this.tell(actor, id, `${actor.name === BOARD.name ? "The board sends back" : "I do not understand"} ${all.length === 1 ? "this question" : "these questions"}:\n${all.map((q) => `- ${whole(q)}${questions.get(q.question) ? ` I wrote: ${questions.get(q.question)}` : ""}`).join("\n")}\n\n${actor.name === BOARD.name ? "Nothing says where it comes up in the result. " : ""}Read the goal first: if it gives the answer, build that, also when it is more work, and make it your choice. Say it again as you would to somebody who only uses the result and has never seen your work. Once the work goes on, it then stands in the goal as your choice, and the leader is not asked again. question ${taskRef(id)} "What they see there. What? | your choice" --instead "the old question"`, [name]);
    }
  }
  /** Other words for a question that the leader did not understand. Nobody but the leader takes a question away or changes it. */
  private sayAgain(actor: Actor, goal: TaskRow, old: string, questions: unknown) {
    const asked = questionsOf(goal);
    const plain = (words: string) => words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const open = asked && !asked.answered ? asked.list.filter((q) => !q.answer) : [];
    const one = open.find((q) => plain(q.question) === plain(old));
    if (!asked || !one) throw new BoardError(`"${old.slice(0, 80)}" is no open question of ${taskRef(goal.id)}. ${open.length ? `These are:\n${open.map((q) => `- ${q.question}`).join("\n")}` : "None is open."}`);
    if (one.by !== actor.name) this.mustLeadTask(actor, goal);
    const [again, more] = this.questionLines(questions).map(plainly);
    if (more) throw new BoardError("One question in place of one.");
    if (!again) throw new BoardError(`Only the leader can take a question away. Say it in other words: question ${taskRef(goal.id)} "What they see there. What? | your choice" --instead "${one.question}"`);
    if (!one.unclear) throw new BoardError("The leader may be answering this one right now, so it stays as it is.");
    if (asked.list.some((q) => q !== one && plain(q.question) === plain(again.question))) throw new BoardError("That question is open already.");
    if (plain(again.question) === plain(one.question)) throw new BoardError("Those are the words that the leader did not understand.");
    const { unclear: _, ...rest } = one;
    // Asking a second time takes the time of the leader twice. What the team can choose, it chooses now.
    if (asked.meanwhile && !one.needs && !one.question.startsWith("May I")) {
      const left = asked.list.filter((q) => q !== one);
      this.set(goal.id, goal.status, { questions: JSON.stringify({ ...asked, answered: !left.length, meanwhile: left.length > 0, list: left, chosen: [...(asked.chosen ?? []), { ...rest, ...again, holds: undefined, was: one.question }] } satisfies Questions) });
      this.log(actor.name, "goal.chose", { id: taskRef(goal.id), note: `${again.question} ${again.choice}` });
      return this.showTask(goal.id);
    }
    const list = asked.list.map((q) => (q === one ? { ...rest, ...again, was: one.question } : q));
    this.set(goal.id, goal.status, { questions: JSON.stringify({ ...asked, list } satisfies Questions) });
    this.log(actor.name, "goal.reworded", { id: taskRef(goal.id), note: `${again.question} Before: ${one.question}` });
    this.tell(actor, goal.id, `In other words: ${whole(again)} I chose: ${again.choice}`, ["leader"]);
    return this.showTask(goal.id);
  }
  private questionLines(value: unknown): Question[] {
    return this.lines(value, "question").map((line) => {
      const [first = "", ...rest] = line.split("|").map((part) => part.trim());
      // What stands before the last sentence says where it comes up.
      const cut = /^([^]*[.!:;])\s+([^.!]*\?)$/.exec(first);
      const [scene, question] = cut ? [cut[1]!, cut[2]!] : [undefined, first];
      // The board says "I would choose" itself.
      const said = rest.join(" | ").replace(/^I(?: would|'d) choose:?\s+/i, "");
      const choice = said.charAt(0).toUpperCase() + said.slice(1);
      if (!question || !choice) throw new BoardError(`Give what you would choose with each question: "How long is a race? | three laps, about two minutes".`);
      if (/\bor\b|[|?]/i.test(choice)) throw new BoardError(`"${choice.slice(0, 80)}" leaves it open again. The leader can take over your choice as it stands, and then it is what gets made. Put the possibilities in the question, and choose one of them after the only |.`);
      return { question, choice, answer: "", ...(scene ? { scene } : {}) };
    });
  }
  /** Questions from before they had to say where they come up go back to whoever asked. */
  clearUpQuestions(): void {
    for (const s of this.seats()) this.wroteWhileAsked(s.name);
    const here = new Set(this.seats().map((s) => s.name));
    for (const goal of this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open' AND questions IS NOT NULL")) {
      const vague = this.stillOpen(goal.id).filter((q) => !q.scene && !q.unclear && q.by && here.has(q.by) && !q.question.startsWith("May I"));
      if (vague.length) this.change(() => this.sendBack(BOARD, goal.id, new Map(vague.map((q) => [q.question, ""]))));
    }
  }
  /** What the coordinator does with new answers: ask what they leave open, or say how it understood them. */
  private howToDecide(id: number, asked: Questions): string {
    const clear = `say in one line how you understood the leader, who can then correct it: ask ${taskRef(id)} --none "..."`;
    if (asked.rounds >= ASK.rounds) return `You have asked ${ASK.rounds} times, so choose the rest yourself, and ${clear}. Then plan it.`;
    return `Is an answer unclear, does it contradict another one, bring up something new, or need what only the leader has, such as a key or an account? Then ask that: ask ${taskRef(id)} --question "What? | what you would choose". If all is clear, ${clear}. Then plan it.`;
  }
  /** The coordinator asks what a brief leaves open, before anybody starts, each question with what it would choose itself. After each round it asks what the answers leave open, or says how it understood them. */
  ask(actor: Actor, input: { id?: unknown; questions?: unknown; none?: unknown; leaves?: unknown }) {
    this.lead(actor);
    const id = ref(input.id, "T");
    return this.change(() => {
      const goal = this.task(id);
      const asked = questionsOf(goal);
      if (goal.kind !== "goal" || goal.status !== "open") throw new BoardError("Questions are about an open goal.");
      const leaves = this.lines(input.leaves, "leaves-out");
      if (leaves.length && (!asked || asked.meanwhile)) return this.leaveOut(actor, id, asked, leaves);
      if (!asked) throw new BoardError(`The leader wants no questions about ${taskRef(id)}. Choose what a good maker would.`);
      if (asked.rounds && !asked.answered) throw new BoardError("The leader has not answered yet. End your turn: the board wakes you with the answers.");
      const none = optional(input.none, "none");
      if (none) {
        brief(actor, none, BRIEF.reason);
        if (!asked.rounds && goal.body.trim().length < ASK.clear) throw new BoardError("This brief is too short to be clear. Think of what the leader could mean by it in different ways, and ask that.");
        if (asked.rounds && none.length < 25) throw new BoardError(`Not only that it is clear: say how you understood the answers, so that the leader can correct it. Such as --none "A calm game for one child on a phone, without a score."`);
        this.set(id, goal.status, { questions: JSON.stringify({ ...asked, answered: true, decided: true, understood: none } satisfies Questions) });
        this.log(actor.name, "goal.clear", { id: taskRef(id), note: none });
        if (!leaves.length) return this.showTask(id);
      }
      if (leaves.length) {
        const now = questionsOf(this.task(id))!;
        if (!now.answered) this.mustBeAnswered(id);
        if (now.decided === false) throw new BoardError(this.howToDecide(id, now));
        return this.leaveOut(actor, id, now, leaves);
      }
      // A task that the leader added is no plan yet.
      if (asked.rounds >= ASK.rounds || this.get("SELECT 1 FROM tasks WHERE goal_id = ? AND created_by <> 'leader'", id)) {
        throw new BoardError(`The time for questions is over. Choose the rest yourself, as a good maker would.${asked.decided === false ? ` ${this.howToDecide(id, asked)}` : ""}`);
      }
      const before = [...(asked.before ?? []), ...asked.list];
      const plain = (words: string) => words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      const questions = this.questionLines(input.questions).map(({ question, choice, scene }) => {
        const known = before.find((q) => plain(q.question) === plain(question));
        if (known) throw new BoardError(`The leader has answered "${known.question}" already: "${known.answer}". Leave it out, or ask only what that answer leaves open.`);
        return { question, choice, answer: "", ...(scene ? { scene } : {}) };
      });
      if (!questions.length || questions.length > ASK.most) throw new BoardError(`Ask 1 to ${ASK.most} questions: those whose answer changes most what you make.`);
      this.set(id, goal.status, { questions: JSON.stringify({ ...(asked.leaves ? { leaves: asked.leaves } : {}), rounds: asked.rounds + 1, answered: false, list: questions, before } satisfies Questions) });
      this.log(actor.name, "goal.asked", { id: taskRef(id) });
      const opening = !asked.rounds ? `Before I plan ${taskRef(id)}:` : `${questions.length === 1 ? "One more question" : `${questions.length} more questions`} about ${taskRef(id)}. Your answers left this open:`;
      this.tell(actor, id, `${opening}\n\n${questions.map((q, n) => `${n + 1}. ${whole(q)} I would choose: ${q.choice}`).join("\n")}\n\nAnswer them in the goal. Nobody starts before that.`, ["leader"]);
      return this.showTask(id);
    });
  }
  /** The answers of the leader become a part of the brief, so everybody who reads the goal has them. */
  answer(actor: Actor, input: { id?: unknown; answers?: unknown; questions?: unknown }) {
    this.leader(actor);
    return this.change(() => {
      const id = ref(input.id, "T");
      const asked = questionsOf(this.task(id));
      if (!asked?.rounds || asked.answered) throw new BoardError("There is nothing to answer.");
      const answers = Array.isArray(input.answers) ? input.answers.map((one) => String(one ?? "").trim().slice(0, 1000)) : [];
      // More questions can come while the leader writes, so each answer names its question.
      const to = Array.isArray(input.questions) ? input.questions.map(String) : asked.list.map((q) => q.question);
      const lost = to.filter((q, n) => LOST.test(answers[n] ?? "") && answers[n]!.length < 200 && asked.list.some((one) => one.question === q));
      const back = new Map(lost.map((q) => [q, answers[to.indexOf(q)]!]));
      const said = asked.list.map((q) => ({ ...q, answer: (lost.includes(q.question) ? "" : answers[to.indexOf(q.question)]) || q.answer }));
      if (asked.meanwhile) {
        if (lost.length) this.sendBack(actor, id, back);
        if (lost.length && !said.some((q) => q.answer)) return this.showTask(id);
        return this.answerSome(actor, id, questionsOf(this.task(id))!, said);
      }
      if (lost.length) {
        // The other answers are kept until this one can be given.
        this.set(id, "open", { questions: JSON.stringify({ ...asked, list: said } satisfies Questions) });
        this.sendBack(actor, id, back);
        return this.showTask(id);
      }
      const open = said.filter((q) => !q.answer);
      // One at a time: the coordinator hears it when all are there.
      if (open.length && Array.isArray(input.questions) && said.some((q, n) => q.answer !== asked.list[n]!.answer)) {
        this.set(id, "open", { questions: JSON.stringify({ ...asked, list: said } satisfies Questions) });
        return this.showTask(id);
      }
      if (open.length) throw new BoardError(`Answer every question first. Still empty: ${open.map((q) => q.question).join(" ")}`);
      const list = said;
      const words = list.map(inWords).join("\n");
      const goal = this.task(id);
      // The coordinator's own suggestions leave nothing open.
      const decided = list.every(asChosen);
      this.set(id, goal.status, { questions: JSON.stringify({ ...asked, answered: true, list, decided } satisfies Questions), body: `${goal.body}\n\nWhat the leader answered${asked.rounds > 1 ? " to the follow-up questions" : ""}:\n${words}` });
      this.log(actor.name, "goal.answered", { id: taskRef(id) });
      const next = decided ? "I took over all that you suggested, so plan it."
        : `Before you plan it, ${asked.rounds < ASK.rounds ? `ask what they leave open or newly bring up (ask ${taskRef(id)} --question "What? | what you would choose"), or if all is clear, ` : ""}say in one line how you understood me: ask ${taskRef(id)} --none "...".`;
      this.tell(actor, id, `My answers about ${taskRef(id)}:\n${words}\n\nThey stand in the goal now. ${next}`, this.top());
      return this.showTask(id);
    });
  }
  /** Open questions are answered one by one. */
  private answerSome(actor: Actor, id: number, asked: Questions, answers: Question[]) {
    const all = asked.list.map((q, n) => ({ ...q, answer: answers[n]!.answer }));
    const [said, open] = [all.filter((q) => q.answer), all.filter((q) => !q.answer)];
    if (!said.length) throw new BoardError("Answer at least one of them.");
    const goal = this.task(id);
    const words = said.map(inWords).join("\n");
    const other = said.filter((q) => !asChosen(q));
    this.set(id, goal.status, { questions: JSON.stringify({ ...asked, answered: !open.length, meanwhile: open.length > 0, list: open.length ? open : said, before: [...(asked.before ?? []), ...(open.length ? said : [])] } satisfies Questions), body: `${goal.body}\n\nWhat the leader answered to open questions:\n${words}` });
    this.log(actor.name, "goal.answered", { id: taskRef(id) });
    const held = said.flatMap((q) => q.holds ?? []).map((one) => this.task(one)).map((t) => t.owner ?? t.assignee);
    const here = new Set(this.seats().map((s) => s.name));
    const next = other.length ? `What was made so far chose otherwise here:\n${other.map((q) => `- ${q.question} It was: ${q.choice}${q.at ? ` (${q.at})` : ""}`).join("\n")}\nCoordinator: change the plan and the tasks that are written, and make one for what is missing. Whoever works on it now: do it the new way.` : "That is what was chosen, so go on.";
    this.tell(actor, id, `My answers about ${taskRef(id)}:\n${words}\n\nThey stand in the goal now. ${next}`, [...new Set([...this.top(), ...(other.length ? said.map((q) => q.by ?? null) : []), ...held])].filter((name) => name && here.has(name)));
    return this.showTask(id);
  }
  /** Whether every open goal still waits for answers, so there is nothing to plan. */
  private onlyAsking(): boolean {
    const goals = this.all<TaskRow>("SELECT * FROM tasks WHERE kind = 'goal' AND status = 'open'").map((goal) => ({ goal, asked: questionsOf(goal) }));
    return goals.length > 0 && goals.every(({ goal, asked }) => asked && asked.rounds > 0 && !asked.answered && !asked.list.some((q) => q.unclear) && (!asked.meanwhile || this.onlyAnswersMissing(goal.id)));
  }
  /** Whether all is made, and only answers of the leader are missing. */
  private onlyAnswersMissing(id: number): boolean {
    return this.stillOpen(id).length > 0 && this.planned(id) && !this.get("SELECT 1 FROM tasks WHERE goal_id = ? AND status NOT IN ('done', 'cancelled')", id);
  }

  /** The work of a goal goes somewhere else from now on, so everybody who is at it hears that, and what to do with what they have. */
  private tellMoved(id: number): void {
    const code = this.target(this.task(id));
    if (!code) return;
    const going = this.all<TaskRow>("SELECT * FROM tasks WHERE goal_id = ? AND status IN ('claimed', 'blocked', 'submitted', 'approved')", id);
    const to = [...new Set([...this.top(), ...going.flatMap((t) => [t.owner, t.status === "claimed" ? null : t.reviewer])])].filter((name): name is string => !!name && this.seats().some((s) => s.name === name));
    const main = code.branch ?? "main";
    this.tell(BOARD, id, `The work of ${taskRef(id)} now goes into ${code.repo}, ${code.branch ? `branch ${code.branch}` : "its main branch"}. That holds for every task of it, also those in work and handed in.\n\nWho has a branch: git fetch origin && git merge origin/${main}, before you go on. Files can have another place there, such as a folder for each project: its README says so. Put new files there too, look that yours came along, test it, and push. Coordinator: correct the plan and the paths in the tasks.`, to);
  }
  /** Changes what a task says. Moving it on is `update`. */
  editTask(
    actor: Actor,
    input: { id?: unknown; title?: unknown; summary?: unknown; body?: unknown; checks?: unknown; goal?: unknown; project?: unknown; paths?: unknown; depends_on?: unknown; target?: unknown; upstream?: unknown; scale?: unknown; shared?: unknown; anyway?: unknown; work?: unknown; work_why?: unknown },
  ) {
    this.lead(actor);
    const id = ref(input.id, "T");
    return this.change(() => {
      const task = this.task(id);
      if (task.kind === "goal") this.leader(actor);
      else this.mustLeadTask(actor, task);
      if (["done", "cancelled"].includes(task.status)) throw new BoardError(`${taskRef(id)} is ${task.status}.`);
      const next: Partial<Record<keyof TaskRow, SQLInputValue>> = {};
      if (input.title !== undefined) next.title = text(input.title, "title", 200);
      if (input.summary !== undefined) next.summary = summary(actor, input.summary);
      if (input.body !== undefined) next.body = text(input.body, "body");
      if (input.checks !== undefined) next.checks = optional(input.checks, "checks") ?? "";
      for (const field of ["target", "upstream"] as const) if (input[field] !== undefined) Object.assign(next, this.linkFields(input[field], field));
      if (input.project !== undefined) next.project_id = this.projectFor(input.project);
      if (input.scale !== undefined && task.kind === "goal") next.scale = scale(input.scale);
      if (task.kind === "task") {
        if (input.goal !== undefined) next.goal_id = this.goalFor(input.goal);
        if (input.work !== undefined && !(actor.role === "leader" && input.work === task.work)) {
          Object.assign(next, this.workOf(actor, input.work, input.work_why));
          // Whoever it was meant for may not be the one now.
          if (task.status === "open" && task.assignee && this.unfit(this.seat(task.assignee), { ...task, ...next } as TaskRow)) next.assignee = null;
        }
        if (input.shared !== undefined) Object.assign(next, this.sharedBranch(next.goal_id === undefined ? task.goal_id : Number(next.goal_id), input.target, input.shared));
        if (input.paths !== undefined) {
          next.paths = JSON.stringify(list(input.paths, "paths"));
          const active = !["open"].includes(task.status) && !task.allow_overlap;
          const clash = active && this.overlapping({ ...task, paths: next.paths });
          if (clash && clash.length) throw new BoardError(`${clash.join("; ")}.`);
        }
        if (input.depends_on !== undefined) {
          const depends = [...new Set(list(input.depends_on, "depends_on").map((d) => this.task(ref(d, "T")).id))];
          if (depends.some((d) => this.leadsTo(d, id))) throw new BoardError("These tasks would wait for each other.");
          // Finished work that is made to wait for ever more tasks never goes in, and clashes more each hour.
          const more = depends.filter((d) => !(JSON.parse(task.depends_on) as number[]).includes(d) && !["done", "cancelled"].includes(this.task(d).status));
          if (more.length && task.branch && task.evidence && !input.anyway) throw new BoardError(`${taskRef(id)} was handed in once already, so it goes in first: do not make it wait for ${more.map(taskRef).join(", ")}. Let the new task come after it: edit ${taskRef(more[0]!)} --after ${taskRef(id)}. New wishes are a task of their own too. Only if it cannot work without them: --anyway.`);
          next.depends_on = JSON.stringify(depends);
        }
      }
      const names: Partial<Record<keyof TaskRow, string>> = { title: "The title", work: "What it is marked for", work_why: "Why", assignee: "Assigned to", scale: "Its size", summary: "In short", body: "The details", checks: "Done when", paths: "The files it changes", depends_on: "The tasks before it", goal_id: "Its goal", project_id: "Its project", target_repo: "The repository", target_branch: "The branch", upstream_repo: "Where pull requests go", upstream_branch: "The branch for pull requests" };
      const plain = (field: keyof TaskRow, value: unknown) => (value === null || value === "" ? "nothing" : field === "goal_id" ? taskRef(Number(value)) : field === "project_id" ? `P-${String(value)}`
        : field === "depends_on" ? (JSON.parse(String(value)) as number[]).map(taskRef).join(", ") || "nothing" : field === "paths" ? (JSON.parse(String(value)) as string[]).join(", ") || "nothing" : String(value));
      const changes = (Object.keys(next) as (keyof TaskRow)[]).filter((field) => next[field] !== task[field]).map((field) => (field === "body" || field === "checks" || field === "summary"
        ? `${names[field]}:${difference(String(task[field]), String(next[field]))}` : `${names[field]}: ${plain(field, next[field])} (was ${plain(field, task[field])}).`));
      if (!changes.length) return this.showTask(id);
      this.set(id, task.status, next as Record<string, SQLInputValue>);
      this.log(actor.name, "task.edited", { id: taskRef(id), changes: changes.join("\n") });
      this.tell(actor, id, `${taskRef(id)} was changed. ${changes.join("\n")}`, [task.owner ?? task.assignee]);
      if (task.kind === "goal" && ("target_repo" in next && next.target_repo !== task.target_repo || "target_branch" in next && next.target_branch !== task.target_branch)) this.tellMoved(id);
      return this.showTask(id);
    });
  }
  /** Whether a task is, or waits for, another one. */
  private leadsTo(from: number, target: number, seen = new Set<number>()): boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (JSON.parse(this.task(from).depends_on) as number[]).some((next) => this.leadsTo(next, target, seen));
  }

  // ---- steps ----

  private addStepTo(actor: Actor, id: number, title: string): string {
    const step = this.get<{ id: number }>(
      "INSERT INTO steps (task_id, title, created_by, created_at) VALUES (?, ?, ?, ?) RETURNING id",
      id,
      title,
      actor.name,
      this.now(),
    )!;
    return `S-${step.id}`;
  }
  private stepsOf(actor: Actor, id: number): TaskRow {
    const task = this.task(id);
    if (task.kind === "goal") throw new BoardError("A goal has tasks, not steps.");
    if (task.owner !== actor.name) this.mustLeadTask(actor, task);
    if (["submitted", "approved", "done", "cancelled"].includes(task.status)) throw new BoardError(`${taskRef(id)} is ${task.status}.`);
    return task;
  }
  /** An agent splits its own task into steps and ticks them off itself. */
  addStep(actor: Actor, input: { id?: unknown; title?: unknown }) {
    const title = text(input.title, "title", 300);
    return this.change(() => {
      const id = ref(input.id, "T");
      this.stepsOf(actor, id);
      const step = this.addStepTo(actor, id, title);
      this.log(actor.name, "task.step_added", { id: taskRef(id), step, title });
      return { step, title };
    });
  }
  tick(actor: Actor, input: { id?: unknown; done?: unknown }) {
    return this.change(() => {
      const step = this.get<StepRow>("SELECT * FROM steps WHERE id = ?", ref(input.id, "S"));
      if (!step) throw new BoardError(`There is no step ${String(input.id)}.`);
      this.stepsOf(actor, step.task_id);
      const done = input.done !== false;
      this.run("UPDATE steps SET done_by = ?, done_at = ? WHERE id = ?", done ? actor.name : null, done ? this.now() : null, step.id);
      this.log(actor.name, done ? "task.step_done" : "task.step_reopened", { id: taskRef(step.task_id), step: `S-${step.id}`, title: step.title });
      return { step: `S-${step.id}`, done };
    });
  }

  // ---- needs ----

  private needsOf(id: number): NeedRow[] {
    return this.all<NeedRow>("SELECT * FROM needs WHERE task_id = ? ORDER BY id", id);
  }
  /** What a task still waits for. Nobody did anything wrong, and nobody has to decide anything. */
  waitsFor(task: TaskRow): string[] {
    return [
      ...(JSON.parse(task.depends_on) as number[]).map((id) => this.task(id)).filter((t) => t.status !== "done").map((t) => `${taskRef(t.id)} must be done first (it is ${t.status})`),
      ...this.needsOf(task.id).filter((n) => n.met_at === null).map((n) => `${n.title} (N-${n.id}) must be there first`),
      ...this.stillOpen(task.goal_id).filter((q) => q.holds?.includes(task.id)).map((q) => `the leader must answer first: "${q.question}"`),
    ];
  }
  private canPrepare(actor: Actor, id: number): TaskRow {
    const task = this.task(id);
    if (task.kind === "goal") throw new BoardError("Only a task can need something first.");
    if ((task.owner ?? task.assignee) !== actor.name) this.mustLeadTask(actor, task);
    if (["done", "cancelled"].includes(task.status)) throw new BoardError(`${taskRef(id)} is ${task.status}.`);
    return task;
  }
  /** Adds what must be there before a task can start. With `met` it is there already, and that says where. */
  addNeed(actor: Actor, input: { id?: unknown; title?: unknown; met?: unknown; link?: unknown; until?: unknown }) {
    const link = webLink(input.link) ?? "";
    const until = link ? String(input.until || "merged") : "";
    const where = place(link);
    if (link && !where) throw new BoardError("The board can watch a pull request or an issue on GitHub: --link https://github.com/OWNER/NAME/pull/12");
    if (link && !Object.hasOwn(UNTIL, until)) throw new BoardError("Say what it must become: --until merged, rejected (closed, or marked as invalid), failed (its checks fail, or it is rejected) or decided (merged or rejected).");
    if (!link && input.until) throw new BoardError("Give the link of the pull request too: --link URL.");
    const title = where && !input.title ? `PR ${where.number} ${UNTIL[until]!.words}` : text(input.title, "title", BRIEF.reason);
    const how = optional(input.met, "met");
    brief(actor, how, BRIEF.reason);
    return this.change(() => {
      const id = ref(input.id, "T");
      const task = this.canPrepare(actor, id);
      // The board knows by itself when a task is done, and nobody has to mark it.
      const known = link ? undefined : (JSON.parse(task.depends_on) as number[]).map(taskRef).find((t) => new RegExp(`\\b${t}\\b`).test(title));
      if (known) throw new BoardError(`${taskRef(id)} waits for ${known} already, and starts by itself when that is done.`);
      const news = link || how || task.owner !== actor.name ? 0 : this.waiting(actor.name);
      if (news) throw new BoardError(`You have ${news} new board item${news > 1 ? "s" : ""}, and what you wait for may be there. Run inbox first.`);
      const need = `N-${this.get<{ id: number }>("INSERT INTO needs (task_id, title, created_by, created_at, met_by, met_at, met_how, link, until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        id, title, actor.name, this.now(), how ? actor.name : null, how ? this.now() : null, how ?? "", link, until)!.id}`;
      this.log(actor.name, "task.need_added", { id: taskRef(id), title, ...(how ? { note: how } : {}) });
      if (!how) this.tell(actor, id, `${taskRef(id)} waits until this is there: ${title}${link ? `. The board watches ${link} and tells you.` : ""}`, [task.owner ?? task.assignee, ...this.leadersOf(task, actor.role === "leader" ? undefined : actor.name)]);
      return { need, title, met: how !== null };
    });
  }
  /** The links to look at on GitHub, and the member whose key can see them. */
  watched(): { link: string; checks: boolean; member: string | null }[] {
    const found = new Map<string, { link: string; checks: boolean; member: string | null }>();
    const add = (link: string, checks: boolean, member: string | null) => {
      const old = found.get(link);
      found.set(link, { link, checks: checks || !!old?.checks, member: old?.member ?? member });
    };
    const known = new Set(this.names("coordinator"));
    const keeper = (task: TaskRow, by: string) => task.owner ?? task.assignee ?? (this.get("SELECT 1 FROM seats WHERE name = ?", by) ? by : [...known][0] ?? null);
    for (const need of this.all<NeedRow>("SELECT n.* FROM needs n JOIN tasks t ON t.id = n.task_id WHERE n.link <> '' AND n.met_at IS NULL AND t.status NOT IN ('done', 'cancelled') ORDER BY n.id")) {
      add(need.link, need.until === "failed", keeper(this.task(need.task_id), need.created_by));
    }
    for (const task of this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'approved' AND link IS NOT NULL AND link_standing NOT IN ('merged') ORDER BY id")) {
      if (place(task.link!)) add(task.link!, false, keeper(task, task.created_by));
    }
    return [...found.values()];
  }
  /** What GitHub says about a link now. The agents hear it when it changes something for them. */
  sawLink(link: string, standing: Standing): void {
    const needs = this.all<NeedRow>("SELECT * FROM needs WHERE link = ? AND met_at IS NULL", link).filter((n) => {
      // Whether its checks fail is looked at for some only.
      return n.standing !== standing && !["done", "cancelled"].includes(this.task(n.task_id).status);
    });
    const tasks = this.all<TaskRow>("SELECT * FROM tasks WHERE status = 'approved' AND link = ? AND link_standing <> ?", link, standing);
    if (!needs.length && !tasks.length) return;
    this.change(() => {
      for (const need of needs) {
        const task = this.task(need.task_id);
        const [name, until, says] = [taskRef(task.id), UNTIL[need.until]!, `${link} ${STANDS[standing]}`];
        const good = until.good.includes(standing);
        this.run("UPDATE needs SET standing = ?1, met_by = CASE WHEN ?2 THEN 'board' END, met_at = CASE WHEN ?2 THEN ?3 END, met_how = CASE WHEN ?2 THEN ?4 ELSE '' END WHERE id = ?5", standing, good ? 1 : 0, this.now(), good ? `GitHub: it ${STANDS[standing]}` : "", need.id);
        const to = [task.owner ?? task.assignee, ...this.leadersOf(task)];
        if (good) {
          this.log("board", "task.need_met", { id: name, title: need.title });
          const left = this.waitsFor(task);
          this.tell(BOARD, task.id, `${says}. ${name} waited for that. ${left.length ? `It still waits: ${left.join("; ")}.` : "It waits for nothing more."}`, to);
        } else if (until.never.includes(standing)) {
          this.tell(BOARD, task.id, `${says}. ${name} waits until it ${until.words}, and that will not happen now. ${standing === "merged" ? `If the work is there already, close ${name} --as already-done.` : `Change the plan, or ask the leader: block ${name} --as decision.`}`, to);
        } else if (standing === "unseen") this.tell(BOARD, task.id, `${says}. So the board cannot tell when ${name} can go on. Check the link and the key.`, to);
      }
      for (const task of tasks) {
        this.run("UPDATE tasks SET link_standing = ? WHERE id = ?", standing, task.id);
        const name = taskRef(task.id);
        const to = [task.owner, ...this.leadersOf(task), ...this.prFor(task.owner)];
        if (standing === "merged" && this.held(task)) this.tell(BOARD, task.id, `${name} was merged before you said yes, so it is probably online already: ${link}.`, ["leader"]);
        if (standing === "merged") this.tell(BOARD, task.id, `The pull request of ${name} is merged: ${link}. Reviewer or coordinator: finish it with done ${name}.`, to);
        else if (["closed", "invalid"].includes(standing)) this.tell(BOARD, task.id, `The pull request of ${name} ${STANDS[standing]}: ${link}. Find out why, then send it back with reject ${name} --note "...", or close ${name}.`, to);
      }
    });
  }
  meetNeed(actor: Actor, input: { id?: unknown; note?: unknown; done?: unknown }) {
    const how = optional(input.note, "note");
    brief(actor, how, BRIEF.reason);
    return this.change(() => {
      const need = this.get<NeedRow>("SELECT * FROM needs WHERE id = ?", ref(input.id, "N"));
      if (!need) throw new BoardError(`There is no ${String(input.id)}.`);
      const task = this.canPrepare(actor, need.task_id);
      const met = input.done !== false;
      if (met && !how && actor.role !== "leader") throw new BoardError("Say in the note where you saw that it is there: --note \"...\".");
      this.run("UPDATE needs SET met_by = ?, met_at = ?, met_how = ?, standing = '' WHERE id = ?", met ? actor.name : null, met ? this.now() : null, met ? how ?? "" : "", need.id);
      this.log(actor.name, met ? "task.need_met" : "task.need_unmet", { id: taskRef(task.id), title: need.title, ...(how ? { note: how } : {}) });
      const left = this.waitsFor(task);
      this.tell(actor, task.id, `${met ? "There now" : "Not there after all"}: ${need.title}.${left.length ? ` ${taskRef(task.id)} still waits: ${left.join("; ")}.` : ` ${taskRef(task.id)} waits for nothing more.`}`, [task.owner ?? task.assignee]);
      return { need: `N-${need.id}`, met, waits_for: left };
    });
  }

  /** The real history of one task, oldest first. */
  taskLog(input: { id?: unknown }) {
    return this.all<{ at: number; actor: string; kind: string; detail: string }>(
      "SELECT at, actor, kind, detail FROM events WHERE (kind LIKE 'task.%' OR kind LIKE 'goal.%') AND json_extract(detail, '$.id') = ? ORDER BY seq LIMIT 500",
      taskRef(ref(input.id, "T")),
    ).map((e) => ({ ...e, detail: JSON.parse(e.detail) as Record<string, string> }));
  }

  /** Where a task is named in other conversations, or in an answer to that, the oldest first. For the leader only: it also looks in the chats with the agents. */
  mentions(input: { id?: unknown }) {
    const id = ref(input.id, "T");
    this.task(id);
    const like = `%T-${id}%`;
    // T-3 is not T-30.
    const named = new RegExp(`(?<![\\w-])T-${id}(?!\\w)`, "i");
    const posts = this.all<MessageRow & { parent: string | null }>(
      `SELECT m.*, p.text parent FROM messages m LEFT JOIN messages p ON p.id = m.reply_to
         WHERE m.place != ?2 AND m.sender != 'board' AND (m.text LIKE ?1 OR p.text LIKE ?1) ORDER BY m.id DESC LIMIT 200`, like, `task:${id}`,
    ).filter((m) => named.test(m.text) || named.test(m.parent ?? "")).map((m) => ({ id: messageRef(m.id), row: null as number | null, place: m.place, from: m.sender, text: m.text, at: m.created_at }));
    // Of what an agent writes only its answers count: the last words before it is spoken to again.
    const said = this.all<OutputRow & { seat: string }>(
      // The + makes it walk on from this row, and it stops at the first one that counts.
      `SELECT * FROM output o WHERE text LIKE ?1 AND (kind = 'you' OR (kind = 'agent' AND coalesce((
         SELECT kind FROM output n WHERE +n.seat = o.seat AND n.id > o.id AND n.kind IN ('agent', 'thought', 'tool', 'you', 'board') ORDER BY n.id LIMIT 1), 'you') IN ('you', 'board'))) ORDER BY id DESC LIMIT 200`, like,
    ).filter((o) => named.test(o.text)).map((o) => ({ id: null as string | null, row: o.id, place: `dm:${[o.seat, "leader"].sort().join("+")}`, from: o.kind === "you" ? "leader" : o.seat, text: o.text, at: o.at }));
    return [...posts, ...said].sort((a, b) => a.at - b.at).slice(-100).map((m) => ({ ...m, at: new Date(m.at).toISOString() }));
  }

  private set(id: number, status: TaskStatus, more: Record<string, SQLInputValue> = {}): void {
    const fields = { status, updated_at: this.now(), ...more };
    const keys = Object.keys(fields);
    this.run(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...Object.values(fields), id);
  }
  /** `quiet` names those for whom it is only news, so it does not wake them. */
  private tell(actor: Actor, id: number, words: string, to: (string | null)[], quiet: (string | null)[] = []): void {
    this.store(actor, `task:${id}`, words, to.filter((n) => n !== null), { quiet });
  }

  private mayGive(actor: Actor, who: string): Seat {
    const seat = this.seat(who.replace(/^@/, ""));
    if (seat.name !== actor.name) this.mustDirect(actor, seat.name);
    return seat;
  }
  /** Under a message between agents: whose the open tasks in it are, when they are not the reader's. A message gives nobody a task. */
  private whose(words: string, reader: string): string {
    const ids = [...new Set([...words.matchAll(/\bT-(\d{1,12})\b/g)].map((found) => Number(found[1])))];
    const others = ids.map((id) => this.get<TaskRow>("SELECT * FROM tasks WHERE id = ? AND kind = 'task' AND status IN ('open', 'claimed', 'blocked')", id))
      .filter((task) => task && (task.owner ?? task.assignee) !== reader).map((task) => `${taskRef(task!.id)} is assigned to ${task!.owner ?? task!.assignee ?? "nobody"}`);
    // Two reviewers would else check the same.
    const reviews = this.seat(reader).role !== "pr" ? [] : ids.map((id) => this.get<TaskRow>("SELECT * FROM tasks WHERE id = ? AND kind = 'task' AND status = 'submitted' AND reviewer IS NOT NULL AND reviewer <> ?", id, reader))
      .filter((task) => !!task).map((task) => `${task.reviewer} reviews ${taskRef(task.id)}`);
    return others.length || reviews.length ? `\n\n(Board: ${[...others, ...reviews].join(", ")}. Work only on what the board ${reviews.length ? "gives" : "assigns to"} you. If you are asked for something that you know or have, answer.)` : "";
  }

  private giveTo(actor: Actor, id: number, who: string): void {
    const seat = this.mayGive(actor, who);
    const { title } = this.task(id);
    // The leader may give anything to anybody.
    const unfit = actor.role !== "leader" && this.unfit(seat, this.task(id));
    if (unfit) throw new BoardError(unfit);
    const reviewed = seat.role === "pr" && [...title.matchAll(/\bT-(\d+)/g)].map((m) => this.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", Number(m[1]))).find((t) => t && ["submitted", "approved"].includes(t.status));
    if (reviewed) throw new BoardError(`${seat.name} has ${taskRef(reviewed.id)} already: handed-in work goes to the reviewer by itself, to check and to merge. No task is needed for it.`);
    this.run("UPDATE tasks SET assignee = ?, updated_at = ? WHERE id = ?", seat.name, this.now(), id);
    this.log(actor.name, "task.assigned", { id: taskRef(id), to: seat.name });
    this.tell(actor, id, `${taskRef(id)} is assigned to @${seat.name}: ${this.task(id).title}`, [seat.name]);
  }

  private obstacles(task: TaskRow): string[] {
    const found = this.waitsFor(task);
    if (task.blocked_by) found.unshift(`${task.blocked_by} blocked it: ${task.blocked_why}`);
    return task.allow_overlap ? found : [...found, ...this.overlapping(task)];
  }
  private overlapping(task: TaskRow): string[] {
    const mine = JSON.parse(task.paths) as string[];
    const found: string[] = [];
    const active = this.all<TaskRow>("SELECT * FROM tasks WHERE status IN ('claimed', 'blocked', 'submitted', 'approved') AND id <> ?", task.id);
    const repo = this.target(task)?.repo;
    for (const other of active) {
      // The same path in another repository is another file.
      const theirs = this.target(other)?.repo;
      if (repo && theirs && repo !== theirs) continue;
      const shared = mine.filter((a) => (JSON.parse(other.paths) as string[]).some((b) => overlaps(a, b)));
      if (shared.length) found.push(`${taskRef(other.id)} (${other.owner}) is already changing ${shared.join(", ")}`);
    }
    return found;
  }

  private mine(actor: Actor, id: number, statuses: TaskStatus[]): TaskRow {
    const task = this.task(id);
    if (task.owner !== actor.name) throw new BoardError(`${taskRef(id)} is not yours: it is ${task.status}${task.owner ? `, held by ${task.owner}` : ""}. Stop work on it.`);
    if (!statuses.includes(task.status)) throw new BoardError(`${taskRef(id)} is ${task.status}, so this is not possible now.`);
    return task;
  }
  private savedSinceClaim(task: TaskRow): void {
    if (!task.saved_at || task.saved_at < (task.claimed_at ?? 0)) throw new BoardError(`Save your progress first: save ${taskRef(task.id)} --done "..." --next "..."`);
  }

  /** Whether this is a reviewer who takes handed-in work on, which says that it is good. */
  private passes(actor: Actor, task: TaskRow): boolean {
    if (actor.role !== "pr" || task.owner === actor.name || !(task.status === "submitted" || this.sentBackBy(actor, task))) return false;
    const waits = this.waitsFor(task);
    if (waits.length) throw new BoardError(`${taskRef(task.id)} still waits: ${waits.join(". ")}. Mark that with met first, or send the task back.`);
    return true;
  }

  /** The reviewer finds it good. Who made it merges it, unless the leader decides first when it goes online. */
  private signOff(actor: Actor, task: TaskRow, input: Record<string, unknown>, link: string | null, note: string | null, passed: boolean): void {
    const [id, name] = [task.id, taskRef(task.id)];
    const whole = passed ? this.lastOf(task) : null;
    const compared = optional(input.compared, "compared");
    if (whole && (compared?.length ?? 0) < 40) throw new BoardError(`This is the last task of ${taskRef(whole.id)}. Take pictures of the whole and put them beside what the leader asked for, then add: --compared "for each thing that was asked, what you saw". Read it with: read ${taskRef(whole.id)}. If something is missing or poor, reject ${name} instead.`);
    if (whole) this.tell(actor, whole.id, `I put the result beside what you asked for:\n\n${compared}`, this.leadersOf(task).filter((n) => n !== actor.name), this.leadersOf(task).filter((n) => n !== actor.name));
    const [preview, changes] = [webLink(input.preview) ?? task.preview, optional(input.changes, "changes") ?? task.changes];
    if (actor.role !== "leader" && this.held({ ...task, link })) {
      if (!changes) throw new BoardError("The leader decides whether this goes online. Say what is new for the people who use it, and what to try: --changes \"...\".");
      if (!preview && this.projectOf(task)?.preview) throw new BoardError(`The leader wants to try it first. Add where: --preview URL. How to put it there:\n${this.projectOf(task)!.preview}`);
    }
    this.set(id, "approved", { link, link_standing: "", preview, changes, ...(passed ? { reviewer: actor.name } : {}) });
    const [now, bosses] = [this.task(id), this.leadersOf(task).filter((n) => n !== actor.name)];
    // The merge is the news for the others.
    this.tell(actor, id, `${name} is approved.${link ? ` ${link}` : ""} ${note ?? ""}`, actor.role === "pr" && !this.target(task)?.upstream ? [] : [task.owner, ...bosses], [task.owner, ...bosses]);
    if (this.held(now)) {
      if (actor.role === "leader") return;
      this.tell(BOARD, id, `${name} is checked and ready to go online: ${task.title}. ${preview ? `Try it: ${preview}` : "Press Playtest it"}, then press Publish, or send it back.\n\nWhat is new: ${changes}`, ["leader"]);
      this.tell(BOARD, id, `${actor.name}, do not merge ${name}. It goes online only when the leader says yes. The board tells who merges it, so go on with other work or end your turn.`, [actor.name]);
      return;
    }
    const merger = this.target(task)?.upstream ? null : this.mergerOf(now);
    if (actor.role === "pr" && merger === actor.name && task.owner) this.tell(BOARD, id, `${merger}, ${task.owner} cannot merge ${name} now, so you do it, before you go on: merge ${name}. That also finishes it.`, [merger]);
    else if (merger && merger !== actor.name) this.tell(BOARD, id, `${merger}, ${actor.name} approved ${name}. ${note ?? ""}\n\nMerge it now, before you go on with other work: merge ${name}. That also finishes it.`, [merger]);
  }
  /** Who merges an approved task: who made it, or its reviewer when that member is gone, off duty or at other work already. */
  private mergerOf(task: TaskRow): string | null {
    const reviewer = this.seats().find((s) => s.name === task.reviewer && s.role === "pr" && s.duty === "on" && !s.alert);
    if (task.status === "approved" && task.owner && reviewer && this.current(task.owner)) return reviewer.name;
    const here = this.seats().find((s) => s.name === task.owner);
    return here && here.duty === "on" && !here.alert && here.role !== "coordinator" ? here.name : task.reviewer;
  }
  /** Whether who made it is there to merge it, so that the reviewer only approves. */
  private authorMerges(task: TaskRow): boolean {
    return !!task.branch && !this.target(task)?.upstream && !!task.owner && this.mergerOf(task) === task.owner;
  }
  /** Whether this reviewer sent it back and nothing happened to it since, so that they can still change their mind. */
  private sentBackBy(actor: Actor, task: TaskRow): boolean {
    const last = task.status === "claimed" && this.get<{ actor: string; kind: string }>("SELECT actor, kind FROM events WHERE kind LIKE 'task.%' AND json_extract(detail, '$.id') = ? ORDER BY seq DESC LIMIT 1", taskRef(task.id));
    return !!last && last.kind === "task.reject" && last.actor === actor.name;
  }

  /** Every way a task can move on. The board decides; nobody edits a status by hand. */
  update(
    actor: Actor,
    input: { id?: unknown; action?: unknown; note?: unknown; commit?: unknown; branch?: unknown; link?: unknown; to?: unknown; as?: unknown; pushed?: unknown; no_code?: unknown; odd?: unknown; short?: unknown; preview?: unknown; changes?: unknown; compared?: unknown; decided?: unknown },
  ) {
    const id = ref(input.id, "T");
    const note = optional(input.note, "note");
    return this.change(() => {
      const task = this.task(id);
      const review = ["approve", "reject", "pr", "done"].includes(String(input.action));
      if (review && task.status === "submitted" && task.reviewer && task.reviewer !== actor.name && actor.role === "pr") throw new BoardError(`${task.reviewer} reviews ${taskRef(id)}. Take another one.`);
      brief(actor, note, input.action === "submit" ? BRIEF.evidence : BRIEF[input.action === "block" ? "reason" : "comment"]);
      const name = taskRef(id);
      const coordinators = () => this.leadersOf(task, actor.role === "leader" ? undefined : actor.name);
      // For a reviewer this is progress, as a save is for a developer.
      if (actor.role === "pr") this.run("UPDATE seats SET work_wakes = 0 WHERE name = ?", actor.name);
      if (task.kind === "goal") {
        this.moveGoal(actor, task, input.action, note, optional(input.short, "short"));
        this.log(actor.name, `task.${String(input.action)}`, { id: name, ...(note ? { note } : {}) });
        return this.showTask(id);
      }
      switch (input.action) {
        case "assign":
          this.mustLeadTask(actor, task);
          if (task.status === "submitted" && input.to && input.to !== "nobody") {
            this.moveReview(actor, task, String(input.to).replace(/^@/, ""));
            break;
          }
          if (!["open", "claimed", "blocked"].includes(task.status)) throw new BoardError(`${name} is ${task.status}, so it stays with ${task.owner ?? "nobody"}.`);
          if (task.owner && task.owner === String(input.to ?? "").replace(/^@/, "")) throw new BoardError(`${name} is with ${task.owner} already.`);
          if (input.to !== "nobody") this.mayGive(actor, String(input.to ?? ""));
          if (task.status === "claimed" && !task.blocked_by && actor.role !== "leader" && input.to !== "nobody" && this.now() - this.lastOutput(task.owner!) < AT_IT_MS)
            throw new BoardError(`${task.owner} works on ${name} right now. Leave it there, and give ${String(input.to).replace(/^@/, "")} something else. When it goes wrong, write to ${task.owner}.`);
          if (task.owner) {
            // The last save stays, so the next one goes on from there.
            this.set(id, "open", { owner: null, assignee: null, ...(task.blocked_by === task.owner ? FREE : {}) });
            this.tell(actor, id, `${name} was taken back from @${task.owner}. Stop work on it.`, [task.owner]);
          }
          if (input.to === "nobody") this.set(id, "open", { assignee: null });
          else this.giveTo(actor, id, String(input.to ?? ""));
          break;
        case "claim": {
          if (actor.role === "leader") throw new BoardError("Only agents claim tasks.");
          if (task.status !== "open") throw new BoardError(`${name} is ${task.status}${task.owner ? ` (${task.owner})` : ""}. Pick another task.`);
          if (task.assignee && task.assignee !== actor.name) throw new BoardError(`${name} is assigned to ${task.assignee}.`);
          if (this.seat(actor.name).duty === "off") throw new BoardError("You are off duty, so you cannot claim work.");
          const unfit = !task.assignee && this.unfit(this.seat(actor.name), task);
          if (unfit) throw new BoardError(unfit);
          const held = this.current(actor.name);
          if (held) throw new BoardError(`Finish or release ${taskRef(held.id)} first: one task at a time.`);
          // Approved work that lies around clashes with what others merge, and those who wait for it stand still.
          const merge = this.toMerge(actor.name).find((t) => !t.blocked_by);
          if (merge) throw new BoardError(`${taskRef(merge.id)} is approved, so merge it first: merge ${taskRef(merge.id)}. Then claim ${name}. If only the leader may merge it: block ${taskRef(merge.id)} --as decision --note "why".`);
          const obstacles = this.obstacles(task);
          if (obstacles.length) throw new BoardError(`${name} cannot start yet: ${obstacles.join("; ")}.`);
          this.set(id, "claimed", { owner: actor.name, claimed_at: this.now(), saved_at: null, quiet_alert: 0 });
          this.tell(actor, id, note ?? `${actor.name} claimed ${name}.`, note ? coordinators() : []);
          break;
        }
        case "release":
          this.savedSinceClaim(this.mine(actor, id, ["claimed", "blocked"]));
          this.set(id, "open", { owner: null, assignee: null });
          this.tell(actor, id, `${actor.name} released ${name}. ${note ?? ""}`, coordinators());
          break;
        case "block": {
          const mine = actor.name === (task.owner ?? task.assignee) || (actor.role === "pr" && task.status === "approved");
          if (!mine) this.mustLeadTask(actor, task);
          if (["done", "cancelled"].includes(task.status)) throw new BoardError(`${name} is ${task.status}.`);
          if (!note) throw new BoardError("Write in the note why it is blocked.");
          const as = String(input.as ?? (actor.role === "leader" ? "stopped" : "")) as keyof typeof BLOCKS;
          if (!Object.hasOwn(BLOCKS, as) || (as === "stopped" && actor.role === "dev")) {
            throw new BoardError(`Say what kind of block it is. --as decision: someone must decide, and the note is the question. --as problem: something does not work.${actor.role === "dev" ? "" : " --as stopped: work on it must stop."} It is no block when it only waits for something: need ${name} "what" (or edit ${name} --after T-2 for a task). When the result is already there: close ${name} --as already-done.`);
          }
          if (task.blocked_by && task.blocked_by !== actor.name && mine) throw new BoardError(`${task.blocked_by} already blocked ${name}: ${task.blocked_why}`);
          this.set(id, task.status === "claimed" ? "blocked" : task.status, { blocked_by: actor.name, blocked_why: note, blocked_as: as });
          const stop = task.owner && task.owner !== actor.name && ["claimed", "blocked"].includes(task.status) ? ` @${task.owner}: save your progress and stop work on it.` : "";
          // The coordinator hears it from an agent, and the leader from the coordinator.
          this.tell(actor, id, `${name} ${BLOCKS[as]}: ${note}${stop}`, [task.owner ?? task.assignee, ...coordinators(), ...(actor.role === "coordinator" ? ["leader"] : [])]);
          break;
        }
        case "unblock":
          if (!task.blocked_by) throw new BoardError(`${name} is not blocked.`);
          if (task.blocked_by !== actor.name) this.mustLeadTask(actor, task);
          this.set(id, task.status === "blocked" ? "claimed" : task.status, { ...FREE, claimed_at: this.now(), quiet_alert: 0 });
          this.tell(actor, id, `${name} can go on. ${note ?? ""}`, [task.owner ?? task.assignee, ...coordinators()], task.owner ?? task.assignee ? coordinators() : []);
          break;
        case "submit": {
          if (task.blocked_by && task.blocked_by !== actor.name) throw new BoardError(`${task.blocked_by} blocked ${name}: ${task.blocked_why}. Ask them to unblock it first.`);
          const own = this.mine(actor, id, ["claimed", "blocked"]);
          const first = (JSON.parse(task.depends_on) as number[]).filter((t) => !["done", "cancelled"].includes(this.task(t).status)).map(taskRef);
          if (first.length) throw new BoardError(`${name} waits for ${first.join(", ")}, so nobody can check it yet. Save what you have with: save ${name} - and end your turn. The board wakes you when it can go on.`);
          this.savedSinceClaim(own);
          if (!note) throw new BoardError("Say how you checked it: --note \"tests run and their result\".");
          const branch = input.branch ? branchName(String(input.branch)) : task.branch;
          if (input.commit && !branch) throw new BoardError("Say which branch holds the commit: --branch NAME.");
          // Work that is only in the VM of its author cannot be checked, and nobody can open a pull request from it.
          const repo = this.target(task)?.repo;
          if (repo && actor.role === "dev" && !input.no_code && !(branch && input.pushed === true))
            throw new BoardError(`The work must be on GitHub first. Run in your clone: push ${name}. That sends your branch to ${repo}, which you may always do. Then hand in with --branch NAME. If this task changes no code, add --no-code.`);
          // An author explains away what looks wrong. So somebody else gets to hear of it.
          const odd = optional(input.odd, "odd");
          brief(actor, odd, BRIEF.comment);
          if (repo && actor.role === "dev" && !input.no_code && !odd) throw new BoardError("Say what looked odd to you, what you left as it is and why, and what you did not try, also when you think it is fine: --odd \"...\". The reviewer decides about it. Only if there was really nothing: --odd nothing.");
          const decided = list(input.decided, "decided");
          if (repo && actor.role === "dev" && !input.no_code && task.goal_id && !decided.length) throw new BoardError(`What did you decide yourself, left out or made simpler, that the person who uses it would notice, and that nobody asked for? It is listed in the goal for the leader, and your work goes on: --decided "Does the gun run out of ammo? | No, it shoots without end". Not how you built it. If there is nothing: --decided nothing.`);
          if (task.goal_id && decided.length && !/^(nothing|none)\W*$/i.test(decided[0]!)) this.addQuestions(actor, { id: name, questions: decided });
          const open = this.all<StepRow>("SELECT * FROM steps WHERE task_id = ? AND done_at IS NULL", id);
          if (open.length) throw new BoardError(`Tick off these steps first: ${open.map((s) => `S-${s.id} ${s.title}`).join("; ")}.`);
          // One member checks it and merges it. The coordinator only does that when there is nobody for it.
          const reviewer = this.reviewerFor(actor.name, task.reviewer);
          this.set(id, "submitted", { commit_id: optional(input.commit, "commit"), branch, link: webLink(input.link) ?? task.link, evidence: odd ? `${note}${ODD}${odd}` : note, reviewer, go_live: 0, preview: null, changes: "", ...FREE });
          const next = reviewer ? this.howToReview({ ...this.task(id), branch: input.no_code ? null : branch }) : "";
          this.tell(actor, id, `${name} is ready for review.${where({ branch, commit_id: optional(input.commit, "commit") })} ${note}${odd ? `${ODD}${odd}` : ""}${next}`, reviewer ? [reviewer] : coordinators());
          break;
        }
        case "approve":
        case "reject": {
          if (input.action === "approve" && actor.role === "pr" && task.branch && !this.target(task)?.upstream && this.passes(actor, task)) {
            if (!note) throw new BoardError("Say what you did with it, and the worst that you found and why it may stay: --note \"...\". If you only read the code or the author's checks, use it first.");
            this.signOff(actor, task, input, webLink(input.link) ?? task.link, note, true);
            break;
          }
          // Work can still go back when the pull request shows a problem.
          const late = input.action === "reject" && task.status === "approved" && actor.role !== "dev";
          if (task.status !== "submitted" && !late) throw new BoardError(`${name} is ${task.status}, not submitted.`);
          if (task.owner === actor.name) throw new BoardError("Someone other than the author must review it.");
          if (!note) throw new BoardError("Say what you checked or what must change: --note \"...\".");
          const good = input.action === "approve";
          // Without a branch there is nothing to open a pull request from, so the approval is the end of it.
          const code = good && !!(task.branch || task.commit_id || task.link);
          // An approval tells the reviewer to go on, so nothing may hold the task any more.
          const waits = good ? this.waitsFor(task) : [];
          if (waits.length) throw new BoardError(`${name} still waits: ${waits.join(". ")}. Mark that with met first, or send the task back.`);
          // An author that left the team cannot change it any more, so it is free for another one.
          if (!good && (!task.owner || this.current(task.owner))) {
            // The author has moved on, so the work waits for them instead of doubling their load.
            this.set(id, "open", { assignee: task.owner, owner: null });
          } else this.set(id, good ? (code ? "approved" : "done") : "claimed", good ? { reviewer: actor.name } : { claimed_at: this.now(), saved_at: null, quiet_alert: 0 });
          const own = code && this.authorMerges(this.task(id)) && !this.held(task);
          const authors = !code ? [] : own ? [task.owner!] : this.target(task)?.upstream ? this.opensUpstream(task, actor) : this.prFor(task.owner).includes(actor.name) ? [actor.name] : this.prFor(task.owner);
          const pr = own ? `Merge ${name} now, before you go on with other work: merge ${name}. That also finishes it.` : authors.length ? `${name} is approved. Open its pull request, then run: pr ${name} --link URL${this.held(task) ? ` ${this.handOver(task)}` : "."}${this.target(task)?.upstream || this.held(task) ? "" : ` When its tests pass, merge it, unless the project says otherwise, and run: done ${name}.`}${where(task)}${goesInto(this.target(task))}` : "";
          this.tell(actor, id, `${name} ${code ? "is approved" : good ? "is approved and done, with no code to merge" : "needs changes"}: ${note}`, [task.owner, ...(actor.role === "pr" && !good && task.owner ? [] : coordinators())], good && !authors.includes(task.owner ?? "") ? [task.owner] : []);
          // Only for those who do it. Others would look into it as well.
          if (pr) this.tell(BOARD, id, pr, authors);
          else if (code) this.tell(BOARD, id, `${name} is approved, but nobody who is on duty may open Upstream pull requests, so nobody opens it. Turn that on for a role, a model or an agent under Permissions.`, ["leader"]);
          break;
        }
        case "pr": {
          if (!this.mayOpen(actor, task)) throw new BoardError(`You may not open pull requests in the repository of somebody else.${this.passes(actor, task) ? ` If it is good: approve ${name} --note "what you did with it, and the worst you found". The board tells who opens it.` : ""}`);
          if (actor.role === "dev" && !(this.target(task)?.upstream && task.status === "approved")) throw new BoardError("The reviewer, the coordinator or the leader adds the pull request.");
          if (actor.role === "pr" && this.authorMerges(task)) throw new BoardError(`${task.owner} opens the pull request of ${name} and merges it. If it is good: approve ${name} --note "what you did with it, and the worst you found".`);
          const passed = this.passes(actor, task);
          if (task.status !== "approved" && !passed) throw new BoardError(`${name} is ${task.status}. It must be approved first.`);
          if (passed && !note) throw new BoardError("Say what you did with it, and the worst that you found and why it may stay: --note \"...\". If you only read the code or the author's checks, use it first.");
          const link = webLink(text(input.link, "link"));
          this.signOff(actor, task, input, link, note, passed);
          break;
        }
        case "publish":
          this.leader(actor);
          if (task.status !== "approved" || !this.held(task)) throw new BoardError(`${name} does not wait to go online.`);
          if (this.stillOpen(task.goal_id).length) throw new BoardError(`Answer the open questions of ${taskRef(task.goal_id!)} first. An answer can still change this.`);
          this.set(id, "approved", { go_live: 1 });
          this.tell(actor, id, `${name} may go online.${note ? ` ${note}` : ""}`, []);
          this.tell(BOARD, id, `The leader says yes to ${name}: put it online now. ${this.projectOf(task)?.publish ? `The leader wrote how:\n${this.projectOf(task)!.publish}\n\nIts pull request: ${task.link}\nThen look` : `Merge it: merge ${name} --note "where it is online". Then look`} at it online yourself, and run: done ${name} --note "where it is online, and what you saw there".`, [this.mergerOf(task) ?? this.leadersOf(task)[0] ?? null]);
          break;
        case "done": {
          const merges = task.owner === actor.name && task.status === "approved";
          if (actor.role === "dev" && !merges) throw new BoardError("A task of yours is done when a reviewer approved it and you merged it: merge T-3. Tick off your own steps with: tick S-3");
          if (["done", "cancelled"].includes(task.status)) throw new BoardError(`${name} is ${task.status}.`);
          // Who is to merge can change between the merge and this.
          const approvedIt = task.status === "approved" && task.reviewer === actor.name;
          if (actor.role === "pr" && !merges && !approvedIt && this.authorMerges(task)) throw new BoardError(`${task.owner} merges ${name}, not you. ${task.status === "approved" ? "The board told them." : `If it is good: approve ${name} --note "what you did with it, and the worst you found".`}`);
          if (actor.role === "coordinator") this.mustLeadTask(actor, task);
          if (actor.role !== "leader" && this.held({ ...task, link: webLink(input.link) ?? task.link })) throw new BoardError(`What is merged in this project goes online, and the leader has not said yes to ${name}. Do not merge it. Add its pull request with: pr ${name} --link URL. The board then asks the leader.`);
          if (actor.role !== "leader" && task.go_live && !note) throw new BoardError("Say where it is online and what you saw there: --note \"...\".");
          const passed = this.passes(actor, task);
          if (passed) {
            if ((task.branch || task.commit_id) && !input.link && !task.link) throw new BoardError(`Open its pull request and merge it first: pr ${name} --link URL.`);
            if (!note) throw new BoardError("Say what you checked: --note \"...\".");
          } else if (task.status !== "approved" && actor.role !== "leader") {
            if (actor.role === "pr" || task.created_by !== actor.name || task.owner === actor.name) {
              throw new BoardError(`${name} is ${task.status}. It must be approved first.`);
            }
            if (task.status === "claimed" || task.status === "blocked") throw new BoardError(`${task.owner} still works on ${name}. Reclaim it first.`);
            if (!note) throw new BoardError("Say why it is done without a review: --note \"...\".");
          }
          this.set(id, "done", { link: webLink(input.link) ?? task.link, ...(passed ? { reviewer: actor.name } : {}), ...FREE });
          this.firstToTry(task);
          const last = actor.role === "pr" && task.goal_id && !this.get("SELECT 1 FROM tasks WHERE goal_id = ? AND status NOT IN ('done', 'cancelled')", task.goal_id);
          const over = last ? `\n\nThat was the last task of ${taskRef(task.goal_id!)}. ${actor.name} tried it, so do not try it again. If nothing that the leader asked for is missing, submit ${taskRef(task.goal_id!)} now.` : "";
          // The coordinator need not wake for each one while others go on. It hears of the last.
          this.tell(actor, id, `${name} is done.${input.link ? ` ${input.link}` : ""} ${note ?? ""}${over}`, [task.owner, ...(actor.role === "pr" && !last && this.moving().length ? [] : coordinators())], [task.owner]);
          break;
        }
        case "reclaim":
          this.mustLeadTask(actor, task);
          if (!task.owner || ["done", "cancelled"].includes(task.status)) throw new BoardError(`${name} is ${task.status}.`);
          // What stopped one agent need not stop the next. A block by someone else stays.
          this.set(id, "open", { owner: null, assignee: null, ...(task.blocked_by === task.owner ? FREE : {}) });
          this.tell(actor, id, `${name} was taken back from @${task.owner}. Stop work on it. ${note ?? ""}`, [task.owner]);
          break;
        case "cancel":
        case "close": {
          this.mustLeadTask(actor, task);
          if (["done", "cancelled"].includes(task.status)) throw new BoardError(`${name} is ${task.status}.`);
          const as = (input.action === "cancel" ? "not_needed" : String(input.as ?? "").replaceAll("-", "_")) as keyof typeof ENDS;
          if (!Object.hasOwn(ENDS, as)) throw new BoardError("Say how it ends: --as already-done, --as not-possible or --as not-needed.");
          if (!note && input.action === "close" && actor.role !== "leader") throw new BoardError("Say in the note why, and where you saw it: --note \"...\".");
          this.set(id, as === "already_done" ? "done" : "cancelled", { ...FREE, closed_as: as, closed_by: actor.name, closed_why: note ?? "" });
          const waiting = as === "already_done" ? [] : this.tasks().filter((t) => t.depends_on.includes(name)).map((t) => t.id);
          this.tell(actor, id, `${name} is closed: ${ENDS[as]}. ${note ?? ""}${waiting.length ? ` ${waiting.join(", ")} still waits for it. Change that with edit --after, or close it too.` : ""}`,
            [task.owner ?? task.assignee, ...coordinators()]);
          break;
        }
        case "reopen":
          this.mustLeadTask(actor, task);
          if (!task.closed_as && task.status !== "cancelled") throw new BoardError(`${name} is ${task.status}. Only a task that was closed without work can be opened again.`);
          if (task.goal_id && ["done", "cancelled"].includes(this.task(task.goal_id).status)) throw new BoardError(`Its goal ${taskRef(task.goal_id)} is closed.`);
          this.set(id, "open", { owner: null, assignee: null, closed_as: "", closed_by: null, closed_why: "" });
          this.tell(actor, id, `${name} is open again. ${note ?? ""}`, coordinators());
          break;
        default:
          throw new BoardError("`action` is assign, claim, release, block, unblock, submit, approve, reject, pr, done, close, reopen, reclaim or cancel.");
      }
      const detail = Object.entries({ note, branch: input.branch, commit: input.commit, link: input.link, to: input.to, as: input.as }).filter(([, value]) => value);
      this.log(actor.name, `task.${String(input.action)}`, { id: name, ...Object.fromEntries(detail) });
      return this.showTask(id);
    });
  }

  /** The coordinator says when a goal is reached. Only the leader closes it. */
  private moveGoal(actor: Actor, goal: TaskRow, action: unknown, note: string | null, short: string | null): void {
    const name = taskRef(goal.id);
    if (["done", "cancelled"].includes(goal.status)) throw new BoardError(`${name} is ${goal.status}.`);
    const open = this.all<{ id: number }>("SELECT id FROM tasks WHERE goal_id = ? AND status NOT IN ('done', 'cancelled')", goal.id);
    const finished = () => {
      if (open.length) throw new BoardError(`These tasks of ${name} are not finished: ${open.map((t) => taskRef(t.id)).join(", ")}. Finish or cancel them first.`);
    };
    switch (action) {
      case "submit":
        this.lead(actor);
        if (actor.role === "coordinator" && this.seat(actor.name).reports_to) throw new BoardError(`Tell ${this.seat(actor.name).reports_to}: they report on goals to the leader.`);
        finished();
        if (this.stillOpen(goal.id).length) throw new BoardError(`The leader has not answered these yet, so ${name} is not finished:\n${this.stillOpen(goal.id).map((q) => `- ${q.question}`).join("\n")}\nThe leader knows. End your turn: the board wakes you with the answers.`);
        if (!note) throw new BoardError("Say what was reached and how you checked it: --note \"...\".");
        if (actor.role === "coordinator" && !short) {
          const odd = this.all<TaskRow>("SELECT * FROM tasks WHERE goal_id = ? AND status = 'done' ORDER BY id", goal.id)
            .flatMap((t) => { const said = t.evidence?.split(ODD)[1]?.trim(); return said && !/^(nothing|none)\b.{0,3}$/i.test(said) ? [`${taskRef(t.id)}: ${said}`] : []; });
          const chose = questionsOf(goal)?.chosen ?? [];
          throw new BoardError(`Measure it first by what the leader wrote here and answered to your questions (read ${name}), not by your plan:\n\n${goal.body}${odd.length ? `\n\nThe team said that this is odd, or was not tried:\n${odd.join("\n")}` : ""}${chose.length ? `\n\nThe team chose this itself. Hold each against what the leader wrote. What does not fit, or was only easier to build, is changed first:\n${chose.map((q) => `- ${whole(q)} ${q.choice}${q.at ? ` (${q.at})` : ""}`).join("\n")}` : ""}\n\nWhat would bother the person who uses it gets a task now. "It is not in the plan" is no reason to leave it. Then hand it in with --short "what is missing or different from what the leader asked, and what stays odd", or --short nothing.`);
        }
        brief(actor, short, BRIEF.evidence);
        const falls = short && !/^(nothing|none)\b.{0,3}$/i.test(short) ? `\n\nMissing, different or odd: ${short}` : "";
        this.set(goal.id, "submitted", { evidence: `${note}${falls}` });
        return this.tell(actor, goal.id, `The goal ${name} looks reached. Please check and close it. ${note}${falls}`, ["leader"]);
      case "done":
      case "cancel":
        if (actor.role !== "leader") throw new BoardError(`Only the leader closes a goal. Tell them it is ready: submit ${name} --note "..."`);
        finished();
        this.set(goal.id, action === "done" ? "done" : "cancelled");
        return this.tell(actor, goal.id, `The goal ${name} is ${action === "done" ? "done" : "cancelled"}. ${note ?? ""}`, [], action === "done" && !note ? this.top() : []);
      case "reject":
        this.leader(actor);
        if (goal.status !== "submitted") throw new BoardError(`${name} is ${goal.status}, not submitted.`);
        if (!note) throw new BoardError("Say what is still missing.");
        this.set(goal.id, "open");
        return this.tell(actor, goal.id, `The goal ${name} is not reached yet: ${note}`, []);
      default:
        if (actor.role !== "leader" && actor.role !== "coordinator") throw new BoardError(`${name} is a goal, and the coordinator splits it into tasks. End your turn: the board wakes you when you get one.`);
        throw new BoardError(`${name} is a goal. Split it into tasks: task "title" --goal ${name} --body "..."`);
    }
  }

  /** Saves progress. The answer carries new messages, so an agent that saves cannot miss them. */
  save(actor: Actor, input: { id?: unknown; done?: unknown; next?: unknown; blocker?: unknown; commit?: unknown; branch?: unknown }) {
    const id = ref(input.id, "T");
    const done = text(input.done, "done");
    const next = text(input.next, "next");
    const blocker = optional(input.blocker, "blocker");
    brief(actor, blocker, BRIEF.reason);
    return this.change(() => {
      const task = this.mine(actor, id, ["claimed", "blocked"]);
      this.run(
        "INSERT INTO checkpoints (task_id, seat, done, next, blocker, commit_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id,
        actor.name,
        done,
        next,
        blocker,
        optional(input.commit, "commit"),
        this.now(),
      );
      // Its own block ends when it saves without one. One by somebody else stays.
      const others = task.blocked_by && task.blocked_by !== actor.name;
      this.set(id, blocker || others ? "blocked" : "claimed", {
        ...(others ? {} : blocker ? { blocked_by: actor.name, blocked_why: blocker, blocked_as: "problem" } : FREE),
        saved_at: this.now(),
        quiet_alert: 0,
        ...(input.branch ? { branch: branchName(String(input.branch)) } : {}),
      });
      this.run("UPDATE seats SET work_wakes = 0 WHERE name = ?", actor.name);
      if (blocker && task.status !== "blocked") this.tell(actor, id, `${taskRef(id)} ${BLOCKS.problem}: ${blocker}`, this.leadersOf(task));
      this.log(actor.name, "task.saved", { id: taskRef(id), done, next, ...(blocker ? { blocker } : {}) });
      return { saved: taskRef(id), messages: this.take(actor.name) };
    });
  }

  // ---- shared files ----

  files(): { path: string; version: number; size: number; by: string; at: number }[] {
    return this.fileRows().map((f) => ({ path: f.path, version: f.version, size: f.size, by: f.saved_by, at: f.saved_at }));
  }
  private fileRows(): FileRow[] {
    return this.all<FileRow>(
      `SELECT f.id, f.path, f.version, v.saved_by, v.saved_at, length(v.content) size
         FROM files f JOIN file_versions v ON v.file_id = f.id AND v.version = f.version
         WHERE f.deleted_at IS NULL ORDER BY f.path`,
    );
  }
  private content(id: number, version: number): Buffer {
    const row = this.get<{ content: Uint8Array }>("SELECT content FROM file_versions WHERE file_id = ? AND version = ?", id, version);
    if (!row) throw new BoardError(`There is no version ${version}.`);
    return Buffer.from(row.content);
  }
  private fileText(path: string): string {
    const file = this.fileRows().find((f) => f.path === path);
    return file ? this.content(file.id, file.version).toString("utf8") : "";
  }
  readFile(input: { path?: unknown; version?: unknown }) {
    const path = cleanPath(input.path);
    const file = this.fileRows().find((f) => f.path.toLowerCase() === path.toLowerCase());
    if (!file) throw new BoardError(`There is no file ${path}.`);
    const version = input.version === undefined ? file.version : Number(input.version);
    return {
      path: file.path,
      version,
      latest: file.version,
      base64: this.content(file.id, version).toString("base64"),
      versions: this.all<{ version: number; by: string; at: number }>(
        "SELECT version, saved_by \"by\", saved_at \"at\" FROM file_versions WHERE file_id = ? ORDER BY version DESC LIMIT 50",
        file.id,
      ),
    };
  }
  /** The leader and the coordinator write anywhere. An agent writes in its own folder and in that of a task it holds. In the folder of its project it adds and changes files, but does not move or delete those of others. */
  private mayWrite(actor: Actor, path: string, saving = false): void {
    if (actor.role === "leader" || actor.role === "coordinator" || within(path, `agents/${actor.name}`)) return;
    const task = /^tasks\/T-(\d{1,12})\//i.exec(path);
    if (task && this.get("SELECT 1 FROM tasks WHERE id = ? AND owner = ?", Number(task[1]), actor.name)) return;
    const mine = this.all<TaskRow>("SELECT * FROM tasks WHERE owner = ?", actor.name).map((t) => this.projectOf(t));
    const shared = mine.some((p) => p && within(path, `projects/${p.folder}`));
    if (shared && saving) return;
    if (shared) throw new BoardError("Only the coordinator and the leader move or delete files of a project. You can add and change them.");
    throw new BoardError(`You can write in agents/${actor.name}/, in tasks/T-3/ of your own task and in the folder of its project. Ask the coordinator for other places.`);
  }
  private freePath(path: string, files: FileRow[]): void {
    const clash = files.find((f) => within(f.path, path) || within(path, f.path));
    if (clash) throw new BoardError(`${clash.path} is in the way.`);
  }
  /** `base` is the version that was edited, so nobody overwrites a change they have not seen. */
  saveFile(actor: Actor, input: { path?: unknown; base64?: unknown; base?: unknown }) {
    const path = cleanPath(String(input.path ?? "").replace(/^~\//, `agents/${actor.name}/`));
    if (typeof input.base64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.base64)) throw new BoardError("`base64` must hold the file's bytes.");
    const content = Buffer.from(input.base64, "base64");
    if (content.length > MAX_FILE) throw new BoardError("The file is over 5 MB. Share it through Git or a link.");
    this.mayWrite(actor, path, true);
    return this.change(() => {
      const files = this.fileRows();
      const old = files.find((f) => f.path.toLowerCase() === path.toLowerCase());
      if (old && input.base !== old.version) {
        throw new BoardError(`${old.path} already exists, at version ${old.version} by ${old.saved_by}. Pull it, add your change to that version, and save again.`);
      }
      if (old && this.content(old.id, old.version).equals(content)) return { path: old.path, version: old.version };
      if (!old) this.freePath(path, files);
      const version = (old?.version ?? 0) + 1;
      const id = old?.id ?? this.get<{ id: number }>("INSERT INTO files (path, version) VALUES (?, 1) RETURNING id", path)!.id;
      this.run("INSERT INTO file_versions VALUES (?, ?, ?, ?, ?)", id, version, content, actor.name, this.now());
      this.run("UPDATE files SET version = ? WHERE id = ?", version, id);
      this.log(actor.name, "file.saved", { path: old?.path ?? path, version });
      if (old && (old.path === RULES_FILE || old.path === PACKAGES_FILE)) {
        const news = old.path === RULES_FILE ? "The rules for everyone changed" : "The list of packages changed";
        this.store(BOARD, NEWS, `${news}. Run: pull - and read ${old.path}.`, ["leader", ...this.seats().map((s) => s.name)].filter((name) => name !== actor.name));
      }
      return { path: old?.path ?? path, version };
    });
  }
  /** Renames a file or a whole folder. Tasks that use it keep it. */
  moveFile(actor: Actor, input: { path?: unknown; to?: unknown }) {
    const [path, to] = [cleanPath(input.path), cleanPath(input.to)];
    return this.change(() => {
      const files = this.fileRows();
      const moving = files.filter((f) => within(f.path, path));
      if (!moving.length) throw new BoardError(`There is no file or folder ${path}.`);
      if (within(to, path) && to.toLowerCase() !== path.toLowerCase()) throw new BoardError("A folder cannot move into itself.");
      this.freePath(to, files.filter((f) => !moving.includes(f)));
      for (const file of moving) {
        const next = cleanPath(to + file.path.slice(path.length));
        this.mayWrite(actor, file.path);
        this.mayWrite(actor, next);
        this.run("UPDATE files SET path = ? WHERE id = ?", next, file.id);
      }
      const attached = this.all<{ task_id: number; path: string }>("SELECT * FROM attachments").filter((a) => within(a.path, path));
      for (const a of attached) this.run("UPDATE OR REPLACE attachments SET path = ? WHERE task_id = ? AND path = ?", to + a.path.slice(path.length), a.task_id, a.path);
      this.log(actor.name, "file.moved", { path, to });
      return { path: to, files: moving.length };
    });
  }
  deleteFile(actor: Actor, input: { path?: unknown }) {
    const path = cleanPath(input.path);
    return this.change(() => {
      const gone = this.fileRows().filter((f) => within(f.path, path));
      if (!gone.length) throw new BoardError(`There is no file or folder ${path}.`);
      for (const file of gone) {
        this.mayWrite(actor, file.path);
        this.run("UPDATE files SET deleted_at = ? WHERE id = ?", this.now(), file.id);
      }
      for (const a of this.all<{ task_id: number; path: string }>("SELECT * FROM attachments")) {
        if (within(a.path, path)) this.run("DELETE FROM attachments WHERE task_id = ? AND path = ?", a.task_id, a.path);
      }
      this.log(actor.name, "file.deleted", { path, files: gone.length });
      return { deleted: gone.length };
    });
  }

  private attached(id: number): string[] {
    return this.all<{ path: string }>("SELECT path FROM attachments WHERE task_id = ? ORDER BY path", id).map((a) => a.path);
  }
  private attachTo(id: number, value: unknown): string {
    const path = cleanPath(value);
    if (!this.fileRows().some((f) => within(f.path, path))) throw new BoardError(`There is no file or folder ${path}.`);
    this.run("INSERT OR IGNORE INTO attachments VALUES (?, ?)", id, path);
    return path;
  }
  /** Gives a file or folder to a task. One set of files can serve many tasks. */
  attach(actor: Actor, input: { id?: unknown; path?: unknown; remove?: unknown }) {
    const id = ref(input.id, "T");
    return this.change(() => {
      const task = this.task(id);
      if (task.owner !== actor.name) this.mustLeadTask(actor, task);
      const path = input.remove === true ? cleanPath(input.path) : this.attachTo(id, input.path);
      if (input.remove === true) this.run("DELETE FROM attachments WHERE task_id = ? AND path = ?", id, path);
      this.log(actor.name, input.remove === true ? "task.detached" : "task.attached", { id: taskRef(id), path });
      return { task: taskRef(id), attached: this.attached(id) };
    });
  }
  /** The files an agent needs: everyone's, and those of the task and its goal. Or one file or folder by path. */
  /** `have` is what the caller already holds, path to version. Asked for nothing special, it also gets the newer versions of those: without a task of its own it would keep an old plan and take it for the new one. */
  pull(actor: Actor, input: { what?: unknown; have?: unknown }) {
    const what = String(input.what ?? "").trim();
    let paths: string[];
    if (what && !/^T-\d+$/i.test(what)) paths = [cleanPath(what)];
    else {
      const task = what ? this.task(ref(what, "T")) : this.current(actor.name);
      paths = [EVERYONE, memoryFile(actor.name), ...(task ? [`tasks/${taskRef(task.id)}`, ...this.attached(task.id)] : []), ...(task?.goal_id ? this.attached(task.goal_id) : []), ...(task && this.projectOf(task) ? [`projects/${this.projectOf(task)!.folder}`] : [])];
    }
    const have = new Map(what || !input.have ? [] : Object.entries(input.have as Record<string, unknown>));
    const files = this.fileRows().filter((f) => paths.some((path) => within(f.path, path)) || (have.has(f.path) && have.get(f.path) !== f.version));
    if (!files.length && what) throw new BoardError(`There are no files for ${what}.`);
    return { files: files.map((f) => ({ path: f.path, version: f.version, base64: this.content(f.id, f.version).toString("base64") })) };
  }

  // ---- alerts and waking ----

  /** Marks a seat for attention, once, and tells the coordinator and the leader. */
  raise(name: string, alert: string, advice: string): void {
    if (this.seat(name).alert === alert) return;
    this.change(() => {
      this.run("UPDATE seats SET alert = ? WHERE name = ?", alert, name);
      this.log("board", "alert", { seat: name, alert });
      const to = ["leader", ...this.bosses(name)];
      this.store({ name: "board", role: "leader" }, "#alerts", `${name}: ${alert}. ${advice}`, to);
    });
  }
  /** When this agent last wrote, thought or ran something. */
  lastOutput(name: string): number {
    return this.get<{ at: number }>("SELECT at FROM output WHERE seat = ? ORDER BY rev DESC LIMIT 1", name)?.at ?? 0;
  }
  /** Claimed work with no saved progress for a long time: an agent at work is told to save, and only for a silent one the coordinator and the leader hear of it. */
  raiseQuietTasks(): void {
    const limit = this.now() - QUIET_MS;
    const quiet = this.all<TaskRow>(
      "SELECT * FROM tasks WHERE status = 'claimed' AND quiet_alert = 0 AND max(claimed_at, coalesce(saved_at, 0)) < ?",
      limit,
    );
    for (const task of quiet) {
      // Whoever goes on step by step is not stuck. Only much too long is still a reason to look.
      const working = task.owner && this.now() - this.lastOutput(task.owner) < WORKING_MS;
      const waited = Math.round((this.now() - Math.max(task.claimed_at ?? 0, task.saved_at ?? 0)) / 60_000);
      if (working && waited < 2 * QUIET_MS / 60_000) continue;
      this.change(() => {
        this.run("UPDATE tasks SET quiet_alert = 1 WHERE id = ?", task.id);
        if (working) return void this.tell(BOARD, task.id, `You work on ${taskRef(task.id)} for ${waited} minutes without a save. Push what you have and save it now: save ${taskRef(task.id)} --done "..." --next "...". Then hand in as soon as it works.`, [task.owner!]);
        this.store({ name: "board", role: "leader" }, "#alerts", `${taskRef(task.id)} (${task.owner}) has no saved progress for ${waited} minutes.`, [
          "leader",
          ...this.leadersOf(task),
        ]);
      });
    }
  }
  /** The board starts again. A wake-up that its stop cut off says nothing about the agent, and whoever has work goes on at once. */
  forgetWakes(): void {
    this.run("UPDATE seats SET alert = NULL WHERE alert = ?", SILENT);
    this.run("UPDATE seats SET silent_wakes = 0, work_wakes = 0, next_check = 0");
  }
  /** Whether the board may restart a silent agent by itself now: once in half an hour. More often would not help. */
  revive(name: string): boolean {
    const last = this.get<{ at: number | null }>("SELECT max(at) at FROM events WHERE kind = 'agent.revived' AND json_extract(detail, '$.seat') = ?", name)?.at ?? 0;
    if (this.now() - last < 30 * 60_000) return false;
    this.change(() => {
      this.run("UPDATE seats SET silent_wakes = 0, next_check = 0 WHERE name = ?", name);
      this.log("board", "agent.revived", { seat: name });
    });
    return true;
  }
  noteWake(name: string, forWork: boolean): void {
    this.change(() => {
      this.run(
        "UPDATE seats SET last_wake = ?, alert = NULL, silent_wakes = silent_wakes + 1, work_wakes = work_wakes + ? WHERE name = ?",
        this.now(),
        forWork ? 1 : 0,
        name,
      );
      this.log("board", "wake", { seat: name, forWork });
    });
  }
  checkAgain(name: string, at: number): void {
    this.run("UPDATE seats SET next_check = ? WHERE name = ?", at, name);
  }
  /** Messages in open channels, by others, since a time. */
  /** Only #help: whoever wants a certain member in #general names it, and that wakes it. */
  openChatSince(name: string, since: number): number {
    return this.get<{ n: number }>(
      "SELECT count(*) n FROM messages WHERE place = '#help' AND sender <> ? AND created_at > ?",
      name,
      since,
    )!.n;
  }
  events(limit = 100) {
    return this.all<{ seq: number; at: number; actor: string; kind: string; detail: string }>("SELECT * FROM events ORDER BY seq DESC LIMIT ?", limit);
  }
  /** What one member did and what was done to it, newest first. Reading its inbox says nothing. */
  eventsOf(input: { seat?: unknown }, limit = 80) {
    const { name } = this.seat(String(input.seat));
    return this.all<{ seq: number; at: number; actor: string; kind: string; detail: string }>(
      `SELECT * FROM events WHERE (actor = ?1 OR json_extract(detail, '$.seat') = ?1 OR (kind = 'task.assigned' AND json_extract(detail, '$.to') = ?1))
         AND kind != 'inbox' ORDER BY seq DESC LIMIT ?2`, name, limit);
  }
}
