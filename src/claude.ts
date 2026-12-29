import type { Readable, Writable } from "node:stream";
import { COMPACTING, SignedOut } from "./program.ts";
import type { Plan, Program, Start, Talk, Window } from "./program.ts";

type Json = Record<string, unknown>;
type Waiting = { resolve(value: Json): void; reject(error: Error): void; timer?: NodeJS.Timeout };
type Block = { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: Json; tool_use_id?: string; content?: unknown; is_error?: boolean; source?: { type?: string; data?: string; media_type?: string } };
type Model = { value: string; displayName: string; supportedEffortLevels?: string[]; overflow?: boolean };

/** Claude Code takes part in the board through the same calls as Vibe (see program.ts). It speaks a protocol of its own, one JSON message per line, which this translates. */
export class Claude implements Talk {
  private readonly input: Writable;
  private readonly onUpdate: (update: Json) => void;
  /** The conversation that the process was started with. */
  private session: string;
  private readonly start: Start;
  /** Why it could not open the earlier conversation. */
  private lost = "";
  /** What it said last fails because nobody is signed in. */
  private signedOut = false;
  private readonly asked = new Map<string, Waiting>();
  private turn: Waiting | null = null;
  private stopping = false;
  private next = 0;
  private rest = "";
  /** The message that streams in now, and the open command of a compaction. */
  private message = "";
  private compacting = "";
  private models: Model[] = [];
  private model = "default";
  private effort = "";
  private used = 0;
  private size = 0;

  constructor(output: Readable, input: Writable, start: Start, onUpdate: (update: Json) => void) {
    this.input = input;
    this.start = start;
    this.session = start.session ?? start.fresh;
    this.onUpdate = onUpdate;
    input.on("error", () => {});
    output.setEncoding("utf8");
    output.on("data", (data: string) => {
      const lines = (this.rest + data).split("\n");
      this.rest = lines.pop()!;
      for (const line of lines) {
        let message: Json;
        try { message = JSON.parse(line); } catch { continue; }
        this.read(message);
      }
    });
  }
  private write(message: Json): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  private read(m: Json): void {
    // What its own helpers do stands in the result of the command that started them.
    if (m.parent_tool_use_id) return;
    switch (m.type) {
      // From the command below, before Claude itself starts.
      case "board_new_conversation":
        this.lost = "Claude does not have it any more";
        this.session = this.start.fresh;
        return;
      case "control_response": {
        const { request_id, subtype, response, error } = m.response as { request_id: string; subtype: string; response?: Json; error?: string };
        const waiting = this.asked.get(request_id);
        if (!waiting) return;
        this.asked.delete(request_id);
        clearTimeout(waiting.timer);
        return subtype === "success" ? waiting.resolve(response ?? {}) : waiting.reject(new Error(String(error ?? "Claude refused this.").slice(0, 500)));
      }
      case "stream_event":
        return this.streamed(m.event as Json);
      case "assistant": {
        const { content, usage } = m.message as { content: Block[]; usage?: Json };
        this.signedOut = m.error === "authentication_failed";
        for (const block of content) if (block.type === "tool_use") this.started(block);
        return this.full(usage);
      }
      case "user": {
        const { content } = m.message as { content: string | Block[] };
        if (Array.isArray(content)) for (const block of content) if (block.type === "tool_result") {
          this.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: block.tool_use_id, status: block.is_error ? "failed" : "completed", content: [{ type: "text", text: wordsOf(block.content) || (picturesOf(block.content).length ? "" : "No output") }, ...picturesOf(block.content)].map((content) => ({ type: "content", content })) });
        }
        return;
      }
      case "system":
        return this.noted(m);
      case "result":
        return this.ended(m);
    }
  }
  private streamed(event: Json): void {
    if (event.type === "message_start") {
      const { id, usage } = event.message as { id: string; usage?: Json };
      this.message = id;
      return this.full(usage);
    }
    if (event.type !== "content_block_delta") return;
    const { type, text, thinking } = event.delta as { type: string; text?: string; thinking?: string };
    const messageId = `${this.message}-${String(event.index)}`;
    if (type === "text_delta") this.onUpdate({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    if (type === "thinking_delta" && thinking) this.onUpdate({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: thinking } });
  }
  private started({ id, name = "", input = {} }: Block): void {
    if (name === "TodoWrite" && Array.isArray(input.todos)) this.onUpdate({ sessionUpdate: "plan", entries: input.todos });
    const about = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? "";
    this.onUpdate({ sessionUpdate: "tool_call", toolCallId: id, status: "in_progress", title: `${name === "Bash" ? "bash" : name}${about ? `: ${String(about)}` : ""}`, rawInput: input });
  }
  private noted(m: Json): void {
    const compacts = m.subtype === "status" && m.status === "compacting";
    if (compacts && !this.compacting) {
      this.compacting = `compact-${this.next++}`;
      this.onUpdate({ sessionUpdate: "tool_call", toolCallId: this.compacting, status: "in_progress", title: COMPACTING });
    } else if (this.compacting && !compacts && ["status", "compact_boundary"].includes(String(m.subtype))) {
      this.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: this.compacting, status: m.compact_error ? "failed" : "completed" });
      this.compacting = "";
    }
  }
  /** How full its conversation is. All that it read for this message counts, also what was cached. */
  private full(usage?: Json): void {
    if (!usage) return;
    const { input_tokens = 0, cache_creation_input_tokens = 0, cache_read_input_tokens = 0, output_tokens = 0 } = usage as Record<string, number>;
    this.used = input_tokens + cache_creation_input_tokens + cache_read_input_tokens + output_tokens;
    if (this.size) this.onUpdate({ sessionUpdate: "usage_update", used: this.used, size: this.size });
  }
  private ended(m: Json): void {
    const models = Object.values((m.modelUsage ?? {}) as Record<string, { contextWindow?: number }>);
    this.size = Math.max(this.size, ...models.map((one) => one.contextWindow ?? 0));
    if (this.size && this.used) this.onUpdate({ sessionUpdate: "usage_update", used: this.used, size: this.size });
    const [turn, stopped] = [this.turn, this.stopping];
    this.turn = null;
    this.stopping = false;
    if (!turn) return;
    if (stopped) return turn.resolve({ stopReason: "cancelled" });
    if (m.subtype === "error_max_turns") return turn.resolve({ stopReason: "max_turn_requests" });
    const why = String((m.errors as string[] | undefined)?.join(" ") || m.result || "Claude stopped with an error.").slice(0, 500);
    if (m.is_error) return turn.reject(this.signedOut ? new SignedOut(why) : new Error(why));
    turn.resolve({ stopReason: m.stop_reason ?? "end_turn" });
  }

  private control(request: Json, seconds?: number): Promise<Json> {
    const id = `board-${this.next++}`;
    return new Promise((resolve, reject) => {
      const timer = seconds ? setTimeout(() => {
        this.asked.delete(id);
        reject(new Error(`The agent did not answer in ${seconds} seconds.`));
      }, seconds * 1000) : undefined;
      this.asked.set(id, { resolve, reject, timer });
      this.write({ type: "control_request", request_id: id, request });
    });
  }
  /** What the leader can choose, as Vibe offers it. */
  private options(): Json {
    const model = this.models.find((one) => one.value === this.model);
    const option = (id: string, name: string, currentValue: string, values: [string, string][]) => ({ id, name, type: "select", currentValue, options: values.map(([value, shown]) => ({ value, name: shown })) });
    const levels = model?.supportedEffortLevels ?? [];
    return { configOptions: [
      ...(this.models.length ? [option("model", "Model", this.model, this.models.map((one) => [one.value, one.displayName]))] : []),
      ...(levels.length ? [option("thinking", "Thinking", this.effort, [["", "Default"], ...levels.map((level): [string, string] => [level, level === "xhigh" ? "Extra high" : level[0]!.toUpperCase() + level.slice(1)])])] : []),
    ] };
  }
  async request(method: string, params: Json, seconds?: number): Promise<Json> {
    switch (method) {
      case "initialize": {
        // It also tells who is signed in. That is nobody's business here, so only the models are kept.
        const { models } = await this.control({ subtype: "initialize" }, seconds);
        this.models = Array.isArray(models) ? models as Model[] : [];
        return {};
      }
      case "session/resume":
        if (this.lost) throw new Error(this.lost);
        await this.tools(params.mcpServers, seconds);
        // It may go on with the model of that time. The board sets the chosen one after this.
        await this.control({ subtype: "set_model", model: "default" }, seconds);
        await this.control({ subtype: "apply_flag_settings", settings: { effortLevel: null } }, seconds);
        return this.options();
      case "session/new":
        await this.tools(params.mcpServers, seconds);
        return { sessionId: this.session, ...this.options() };
      case "session/set_config_option": {
        const value = String(params.value);
        if (params.configId === "model") {
          await this.control({ subtype: "set_model", model: value }, seconds);
          this.model = value;
        } else if (params.configId === "thinking") {
          await this.control({ subtype: "apply_flag_settings", settings: { effortLevel: value || null } }, seconds);
          this.effort = value;
        }
        return this.options();
      }
      case "session/prompt":
        if (this.turn) throw new Error("It is still in a turn.");
        return new Promise((resolve, reject) => {
          this.turn = { resolve, reject };
          this.write({ type: "user", message: { role: "user", content: params.prompt } });
        });
    }
    throw new Error(`Claude has no ${method}.`);
  }
  /** Gives it the tools of the board. They go through its input, because their keys would show in a list of processes. */
  private async tools(servers: unknown, seconds?: number): Promise<void> {
    if (!Array.isArray(servers) || !servers.length) return;
    await this.control({ subtype: "mcp_set_servers", servers: Object.fromEntries((servers as Wire[]).map((s) => [s.name, serverOf(s)])) }, seconds);
  }
  /** How much of the plan is used. With an API key, or while nobody is signed in, there is none. */
  async plan(): Promise<Plan | null> {
    // Without the skip it reads through all conversations of the last week.
    return planOf(await this.control({ subtype: "get_usage", skip_behaviors: true }, 30));
  }
  notify(method: string, _params: Json): void {
    if (method !== "session/cancel" || !this.turn) return;
    this.stopping = true;
    this.control({ subtype: "interrupt" }).catch(() => {});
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

const wordsOf = (content: unknown): string => (typeof content === "string" ? content
  : Array.isArray(content) ? (content as Block[]).filter((one) => one.source?.type !== "base64").map((one) => (one.type === "text" ? one.text : `[${one.type}]`)).join("\n") : "");

/** The pictures in a result, as the Agent Client Protocol has them. */
const picturesOf = (content: unknown): Json[] => (Array.isArray(content) ? (content as Block[]).filter((one) => one.type === "image" && one.source?.type === "base64").map(({ source }) => ({ type: "image", data: source!.data, mimeType: source!.media_type })) : []);

type Pair = { name: string; value: string };
type Wire = { name: string; command?: string; args?: string[]; env?: Pair[]; type?: string; url?: string; headers?: Pair[] };
const pairs = (list: Pair[] = []) => Object.fromEntries(list.map(({ name, value }) => [name, value]));
/** The way in which Claude wants to hear of an MCP server. The board has it as the Agent Client Protocol does: see mcp.ts. */
const serverOf = ({ command, args, env, type, url, headers }: Wire): Json => (url ? { type, url, headers: pairs(headers) } : { command, args, env: pairs(env) });

type Limit = { utilization?: number | null; utilization_precise?: number | null; resets_at?: string | null } | null;
/** Reads its answer about the plan. A window that it knows nothing about is left out. */
export function planOf(answer: Json): Plan | null {
  const limits = answer.rate_limits as ({ five_hour?: Limit; seven_day?: Limit; model_scoped?: (Limit & { display_name: string })[] }) | null | undefined;
  if (!limits) return null;
  const windows = ([["session", limits.five_hour], ["week", limits.seven_day], ...(limits.model_scoped ?? []).map((one): [string, Limit] => [`This week, ${one.display_name}`, one])] as [string, Limit | undefined][])
    .flatMap(([name, one]): Window[] => (typeof one?.utilization === "number" ? [{ name, percent: one.utilization_precise ?? one.utilization, resets_at: one.resets_at ?? null }] : []));
  const plan = typeof answer.subscription_type === "string" ? answer.subscription_type : "";
  return windows.length ? { plan: plan ? plan[0]!.toUpperCase() + plan.slice(1) : null, windows } : null;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const uuid = (id: string) => {
  if (!UUID.test(id)) throw new Error("This is no conversation of Claude Code.");
  return id;
};
/** Only for this process. The memory of an agent is on the board, and what it makes goes to GitHub, not to a page on claude.ai. It reads the board's AGENTS.md also beside a CLAUDE.md of the project. */
const SETTINGS = { autoMemoryEnabled: false, enableArtifact: false, pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } } };

/** Claude Code as Anthropic publishes it. Each user signs in to it with their own account, inside the VM. */
export const claude: Program = {
  install: '[ -x ~/.local/bin/claude ] || { set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash; }; ~/.local/bin/claude --version',
  signIn: {
    // Its code is 1 when nobody is signed in.
    status: "~/.local/bin/claude auth status || true",
    out: "~/.local/bin/claude auth logout",
    signedIn(answer) {
      try { return (JSON.parse(answer) as { loggedIn?: boolean }).loggedIn === true; } catch { throw new Error("Claude Code did not say whether somebody is signed in."); }
    },
    ways: [
      { id: "plan", name: "Claude plan", about: "Pro, Max, Ultra, Team or Enterprise", command: "claude auth login --claudeai" },
      { id: "console", name: "Anthropic Console", about: "You pay for what is used", command: "claude auth login --console" },
      { id: "sso", name: "Single sign-on", about: "For companies", command: "claude auth login --sso" },
    ],
  },
  // It has full access inside its own VM. --strict-mcp-config keeps the tools of the user's own account away from it, such as their mail.
  command: ({ folder, session, fresh }) => [
    `cd ~/src/${/^[a-z0-9-]*$/.test(folder) ? folder : ""}`,
    session && UUID.test(session)
      ? `if ls ~/.claude/projects/*/${session}.jsonl >/dev/null 2>&1; then set -- --resume ${session}; else echo '{"type":"board_new_conversation"}'; set -- --session-id ${uuid(fresh)}; fi`
      : `set -- --session-id ${uuid(fresh)}`,
    `exec claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --dangerously-skip-permissions --strict-mcp-config --settings '${JSON.stringify(SETTINGS)}' "$@"`,
  ].join("; "),
  talk: (output, input, start, onUpdate) => new Claude(output, input, start, onUpdate),
};
