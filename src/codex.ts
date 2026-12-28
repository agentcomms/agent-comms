import type { Readable, Writable } from "node:stream";
import { split } from "./mcp.ts";
import { COMPACTING, SignedOut } from "./program.ts";
import type { Plan, Program, Talk, Window } from "./program.ts";

type Json = Record<string, unknown>;
type Waiting = { resolve(value: Json): void; reject(error: Error): void; timer?: NodeJS.Timeout };
type Message = { id?: number | string; method?: string; params?: Json; result?: Json; error?: { message?: string; code?: number } };
type Item = Json & { type: string; id: string };
type Model = { model: string; displayName: string; hidden?: boolean; defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string }[] };
type Server = { type?: string; name: string; command?: string; args?: string[]; env?: { name: string; value: string }[]; url?: string; headers?: { name: string; value: string }[] };
type Turn = { id: string; status: string; error?: { message?: string; additionalDetails?: string | null; codexErrorInfo?: unknown } | null };

/** Codex reads ~/src/AGENTS.md also from a folder of a project, because the board makes this folder beside it. */
const ROOT = ".board";
/** Vibe adds such a line by itself. Codex has to be told. */
const RULES = "When you make a Git commit, end its message with an empty line and then this line: Co-Authored-By: Codex <codex@openai.com>";

/** Codex takes part in the board through the same calls as Vibe (see program.ts). `codex app-server` speaks a protocol of its own, one JSON message per line, which this translates. */
export class Codex implements Talk {
  private readonly input: Writable;
  private readonly onUpdate: (update: Json) => void;
  private readonly asked = new Map<number, Waiting>();
  private next = 0;
  private rest = "";
  private thread = "";
  /** The turn that Codex is in, also one that it began by itself. */
  private running = "";
  /** The turn that the board asked for, once Codex has said its number. */
  private turn: (Waiting & { id: string }) | null = null;
  private stopping = false;
  private models: Model[] = [];
  private model = "";
  private effort = "";
  /** The messages whose letters came in one by one. */
  private readonly streamed = new Set<string>();

  constructor(output: Readable, input: Writable, onUpdate: (update: Json) => void) {
    this.input = input;
    this.onUpdate = onUpdate;
    input.on("error", () => {});
    output.setEncoding("utf8");
    output.on("data", (data: string) => {
      const lines = (this.rest + data).split("\n");
      this.rest = lines.pop()!;
      for (const line of lines) {
        let message: Message;
        try { message = JSON.parse(line); } catch { continue; }
        this.read(message);
      }
    });
  }
  private write(message: Json): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }
  private call(method: string, params: Json, seconds?: number): Promise<Json> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = seconds ? setTimeout(() => {
        this.asked.delete(id);
        reject(new Error(`The agent did not answer in ${seconds} seconds.`));
      }, seconds * 1000) : undefined;
      this.asked.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  private read({ id, method, params = {}, result, error }: Message): void {
    if (method) return id === undefined ? this.told(method, params) : this.answer(id, method, params);
    const waiting = this.asked.get(Number(id));
    if (!waiting) return;
    this.asked.delete(Number(id));
    clearTimeout(waiting.timer);
    if (error) waiting.reject(new Error(String(error.message ?? `Error ${error.code}`).slice(0, 500)));
    else waiting.resolve(result ?? {});
  }
  /** The agent has full access inside its own VM, so Codex should ask nothing. If it does, the answer is yes, and nobody is there to fill in a form. */
  private answer(id: number | string, method: string, params: Json): void {
    const yes: Record<string, () => Json> = {
      "item/commandExecution/requestApproval": () => ({ decision: "accept" }),
      "item/fileChange/requestApproval": () => ({ decision: "accept" }),
      "item/permissions/requestApproval": () => ({ permissions: params.permissions, scope: "session" }),
      "item/tool/requestUserInput": () => ({ answers: Object.fromEntries((params.questions as { id: string }[]).map(({ id }) => [id, { answers: ["Nobody reads this. Ask on the board, or choose yourself."] }])) }),
      "mcpServer/elicitation/request": () => {
        const wants = params.mode === "form" && !Object.keys((params.requestedSchema as Json | undefined)?.properties ?? {}).length;
        return wants ? { action: "accept", content: {}, _meta: null } : { action: "decline", content: null, _meta: null };
      },
    };
    this.write(yes[method] ? { id, result: yes[method]() } : { id, error: { code: -32601, message: "Not supported by the board." } });
  }
  private told(method: string, params: Json): void {
    // What its own helpers do stands in the result of the call that started them.
    if (params.threadId !== this.thread) return;
    switch (method) {
      case "turn/started":
        this.running = (params.turn as { id: string }).id;
        if (this.stopping) this.interrupt();
        return;
      case "turn/completed":
        return this.ended(params.turn as Turn);
      case "thread/tokenUsage/updated": {
        const { last, modelContextWindow: size } = params.tokenUsage as { last: { totalTokens: number }; modelContextWindow: number | null };
        return size ? this.onUpdate({ sessionUpdate: "usage_update", used: last.totalTokens, size }) : undefined;
      }
    }
    // A command that it left running can end long after the turn. That is no new work.
    if (params.turnId !== this.running) return;
    const text = { type: "text", text: params.delta };
    switch (method) {
      case "item/agentMessage/delta":
        this.streamed.add(String(params.itemId));
        return this.onUpdate({ sessionUpdate: "agent_message_chunk", messageId: params.itemId, content: text });
      case "item/reasoning/summaryPartAdded":
        // The parts of one thought stand below each other.
        return params.summaryIndex ? this.onUpdate({ sessionUpdate: "agent_thought_chunk", messageId: params.itemId, content: { type: "text", text: "\n\n" } }) : undefined;
      case "item/reasoning/summaryTextDelta":
        return this.onUpdate({ sessionUpdate: "agent_thought_chunk", messageId: params.itemId, content: text });
      case "turn/plan/updated":
        return this.onUpdate({ sessionUpdate: "plan", entries: (params.plan as { step: string; status: string }[]).map(({ step, status }) => ({ content: step, status: status === "inProgress" ? "in_progress" : status })) });
      case "item/started":
      case "item/completed": {
        const item = params.item as Item;
        const done = method === "item/completed";
        if (item.type === "agentMessage") {
          if (done && item.text && !this.streamed.delete(item.id)) this.onUpdate({ sessionUpdate: "agent_message_chunk", messageId: item.id, content: { type: "text", text: item.text } });
          return;
        }
        const shown = shownAs(item);
        if (!shown) return;
        const { title, input, output } = shown;
        if (!done) return this.onUpdate({ sessionUpdate: "tool_call", toolCallId: item.id, status: "in_progress", title, rawInput: input });
        const failed = ["failed", "declined"].includes(String(item.status)) || item.success === false;
        return this.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: item.id, status: failed ? "failed" : "completed", title, content: [{ type: "content", content: { type: "text", text: output || "No output" } }] });
      }
    }
  }
  private ended({ id, status, error }: Turn): void {
    if (this.running === id) this.running = "";
    this.streamed.clear();
    const { turn } = this;
    if (!turn || (turn.id && turn.id !== id)) return;
    this.turn = null;
    this.stopping = false;
    if (status === "interrupted") return turn.resolve({ stopReason: "cancelled" });
    if (status === "failed") return turn.reject(error?.codexErrorInfo === "unauthorized" ? new SignedOut(SIGNED_OUT)
      : new Error([error?.message || "Codex stopped with an error.", error?.additionalDetails].filter(Boolean).join(" ").slice(0, 500)));
    turn.resolve({ stopReason: "end_turn" });
  }
  async plan(): Promise<Plan | null> {
    const { rateLimits } = await this.call("account/rateLimits/read", {}, 60) as { rateLimits?: Json };
    const windows = limitsOf(rateLimits ?? {});
    return windows.length ? { plan: planOf(rateLimits!.planType), windows } : null;
  }

  /** What the leader can choose, as Vibe offers it. */
  private options(): Json {
    const option = (id: string, name: string, currentValue: string, values: [string, string][]) => ({ id, name, type: "select", currentValue, options: values.map(([value, shown]) => ({ value, name: shown })) });
    const levels = this.chosen()?.supportedReasoningEfforts.map((one) => one.reasoningEffort) ?? [];
    return { configOptions: [
      ...(this.models.length ? [option("model", "Model", this.model, this.models.map((one) => [one.model, one.displayName]))] : []),
      ...(levels.length ? [option("thinking", "Thinking", this.effort, [["", "Default"], ...levels.map((level): [string, string] => [level, level === "xhigh" ? "Extra high" : level[0]!.toUpperCase() + level.slice(1)])])] : []),
    ] };
  }
  private chosen(): Model | undefined {
    return this.models.find((one) => one.model === this.model);
  }
  private async open(method: string, params: Json, seconds?: number): Promise<Json> {
    const { cwd, sessionId, mcpServers = [] } = params as { cwd: string; sessionId?: string; mcpServers?: Server[] };
    const wanted = {
      ...(sessionId ? { threadId: sessionId, excludeTurns: true } : {}), cwd,
      approvalPolicy: "never", sandbox: "danger-full-access", developerInstructions: RULES,
      config: { project_root_markers: [ROOT], project_doc_max_bytes: 200_000, mcp_servers: serversOf(mcpServers) },
    };
    const until = Date.now() + BUSY;
    // After a restart, the process before this one can still hold the conversation for a moment. A new one would know nothing of it.
    const ask = (): Promise<Json> => this.call(method, wanted, seconds).catch(async (error: Error) => {
      if (!/active writer/.test(error.message) || Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
      return ask();
    });
    const opened = await ask() as { thread: { id: string }; model: string; reasoningEffort: string | null };
    this.thread = opened.thread.id;
    this.model = opened.model;
    this.effort = opened.reasoningEffort && opened.reasoningEffort !== this.chosen()?.defaultReasoningEffort ? opened.reasoningEffort : "";
    return { sessionId: this.thread, ...this.options() };
  }
  async request(method: string, params: Json, seconds?: number): Promise<Json> {
    switch (method) {
      case "initialize": {
        await this.call("initialize", { clientInfo: { title: "agent-comms", ...(params.clientInfo as Json) }, capabilities: null }, seconds);
        this.write({ method: "initialized" });
        // It also tells who is signed in. That is nobody's business here, so only whether somebody is gets used.
        const { account, requiresOpenaiAuth } = await this.call("account/read", {}, seconds);
        if (!account && requiresOpenaiAuth) throw new SignedOut(SIGNED_OUT);
        for (let cursor: unknown = null, pages = 0; pages < 10; pages++) {
          const { data, nextCursor } = await this.call("model/list", { cursor }, seconds);
          this.models.push(...(data as Model[]).filter((one) => !one.hidden));
          if (!(cursor = nextCursor)) break;
        }
        return {};
      }
      case "session/new":
        return this.open("thread/start", params, seconds);
      case "session/resume":
        return this.open("thread/resume", params, seconds);
      case "session/set_config_option": {
        const value = String(params.value);
        if (params.configId === "model") {
          if (!this.models.some((one) => one.model === value)) throw new Error(`Codex has no model ${value}.`);
          this.model = value;
        } else if (params.configId === "thinking") this.effort = value;
        if (!this.chosen()?.supportedReasoningEfforts.some((one) => one.reasoningEffort === this.effort)) this.effort = "";
        return this.options();
      }
      case "session/prompt":
        return this.prompt(params.prompt as { text: string }[]);
    }
    throw new Error(`Codex has no ${method}.`);
  }
  private prompt(prompt: { text: string }[]): Promise<Json> {
    if (this.turn) throw new Error("It is still in a turn.");
    return new Promise((resolve, reject) => {
      const turn = this.turn = { id: "", resolve, reject };
      // Codex keeps what it got last, so the default has to be said too.
      const effort = this.effort || this.chosen()?.defaultReasoningEffort;
      this.call("turn/start", { threadId: this.thread, input: prompt.map(({ text }) => ({ type: "text", text, text_elements: [] })), ...(this.model ? { model: this.model } : {}), ...(effort ? { effort } : {}) }).then((answer) => {
        turn.id = (answer.turn as { id: string }).id;
      }, (error) => {
        if (this.turn !== turn) return;
        this.turn = null;
        this.stopping = false;
        reject(error);
      });
    });
  }
  private interrupt(): void {
    this.call("turn/interrupt", { threadId: this.thread, turnId: this.running }).catch(() => {});
  }
  notify(method: string, _params: Json): void {
    if (method !== "session/cancel" || (!this.turn && !this.running)) return;
    // Before the turn has a number, it is stopped as soon as it has one.
    if (this.running) this.interrupt();
    else this.stopping = true;
  }
  /** Ends every open question when the process is gone. */
  fail(error: Error): void {
    for (const waiting of [...this.asked.values(), ...(this.turn ? [this.turn] : [])]) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    this.asked.clear();
    this.turn = null;
  }
}

/** How long a conversation may still be held by the process before. */
const BUSY = 45_000;
const SIGNED_OUT = "Codex is not signed in.";

/** The servers of Settings, Tools as Codex wants to hear of them. */
const serversOf = (servers: Server[]) => Object.fromEntries(servers.map(({ name, command, args, env = [], url, headers = [] }) => {
  const pairs = (list: { name: string; value: string }[]) => Object.fromEntries(list.map((one) => [one.name, one.value]));
  return [name, { ...(url ? { url, http_headers: pairs(headers) } : { command, args, env: pairs(env) }), default_tools_approval_mode: "approve" }];
}));

/** Codex says how it runs a command, such as /bin/bash -lc 'npm test'. People want the command. */
function plain(command: string): string {
  if (!/^\S*\b(ba|z|da)?sh -l?c /.test(command)) return command;
  const words = split(command);
  return words.length === 3 ? words[2]! : command;
}
const wordsOf = (content: unknown): string => (Array.isArray(content) ? (content as Json[]).map((one) => (typeof one.text === "string" ? one.text : `[${String(one.type)}]`)).join("\n") : "");
/** What a step of Codex is called on the page, and what stands in it. The other kinds are no steps. */
function shownAs(item: Item): { title: string; input?: unknown; output?: string } | null {
  switch (item.type) {
    case "commandExecution": {
      const command = plain(String(item.command));
      const code = item.exitCode ? `\n[It ended with code ${String(item.exitCode)}]` : "";
      return { title: `bash: ${command}`, input: { command }, output: `${String(item.aggregatedOutput ?? "").trimEnd()}${code}`.trim() };
    }
    case "fileChange": {
      const changes = item.changes as { path: string; kind: { type: string }; diff: string }[];
      const verb = changes.every((one) => one.kind.type === "add") ? "Writing" : changes.every((one) => one.kind.type === "delete") ? "Deleted" : "Editing";
      const text = changes.map((one) => `${one.path}\n${one.diff}`).join("\n");
      return { title: `${verb} ${changes.map((one) => one.path).join(", ")}`, input: text, output: text };
    }
    case "mcpToolCall":
      return { title: `${String(item.server)}: ${String(item.tool)}`, input: item.arguments, output: (item.error as { message?: string } | null)?.message ?? wordsOf((item.result as Json | null)?.content) };
    case "dynamicToolCall":
      return { title: String(item.tool), input: item.arguments, output: wordsOf(item.contentItems) };
    case "collabAgentToolCall":
      return { title: `Worked with a helper: ${String(item.tool)}`, input: item.prompt ?? undefined, output: Object.values((item.agentsStates ?? {}) as Record<string, { message?: string | null }>).map((one) => one.message ?? "").filter(Boolean).join("\n") };
    case "webSearch":
      return { title: item.query ? `Searched the web: ${String(item.query)}` : "Searched the web" };
    case "imageView":
      return { title: `Looked at ${String(item.path)}` };
    case "contextCompaction":
      return { title: COMPACTING };
  }
  return null;
}

const HOUR = 60;
const DAY = 24 * HOUR;
/** The names that the page knows, or else how long it lasts. */
function nameOf(minutes: number): string {
  if (minutes === 5 * HOUR) return "session";
  if (minutes === DAY) return "day";
  if (minutes === 7 * DAY) return "week";
  if (minutes >= 28 * DAY && minutes <= 31 * DAY) return "month";
  const [count, unit] = minutes % DAY === 0 ? [minutes / DAY, "day"] : minutes % HOUR === 0 ? [minutes / HOUR, "hour"] : [minutes, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
/** How much of the plan is used, for the Usage card. The shortest part runs out first. */
export function limitsOf(limits: Json): Window[] {
  return [limits.primary, limits.secondary].flatMap((part) => {
    const { usedPercent, windowDurationMins, resetsAt } = (part ?? {}) as { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null };
    return typeof usedPercent === "number" ? [{ minutes: windowDurationMins ?? 0, percent: Math.max(0, usedPercent), resets_at: resetsAt ? new Date(resetsAt * 1000).toISOString() : null }] : [];
  }).sort((a, b) => a.minutes - b.minutes).map(({ minutes, ...rest }) => ({ name: minutes ? nameOf(minutes) : "plan", ...rest }));
}
const planOf = (type: unknown) => (typeof type === "string" && type !== "unknown" ? `${type[0]!.toUpperCase()}${type.slice(1).replaceAll("_", " ")}` : null);

export const codex: Program = {
  command: () => `mkdir -p ~/src/${ROOT} && exec codex app-server`,
  talk: (output, input, _start, onUpdate) => new Codex(output, input, onUpdate),
  // The way that OpenAI gives for Linux. It checks what it loads, and puts the command in ~/.local/bin.
  install: '[ -x ~/.local/bin/codex ] || { file=$(mktemp) && curl -fsSL -o "$file" https://chatgpt.com/codex/install.sh && CODEX_NON_INTERACTIVE=1 sh "$file" && rm "$file"; }',
  signIn: {
    status: "~/.local/bin/codex login status 2>&1 || true",
    out: "~/.local/bin/codex logout",
    signedIn: (answer) => /^Logged in using /m.test(answer),
    ways: [{
      id: "device", name: "Sign in with ChatGPT", command: "codex login --device-auth", code: true,
      about: "Uses your ChatGPT plan. Device sign-in must be allowed first, in ChatGPT under Settings, Security. In a workspace, its admin allows it.",
    }],
  },
};
