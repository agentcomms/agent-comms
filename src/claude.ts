import type { Readable, Writable } from "node:stream";

type Json = Record<string, unknown>;
type Waiting = { resolve(value: Json): void; reject(error: Error): void; timer?: NodeJS.Timeout };
type Block = { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: Json; tool_use_id?: string; content?: unknown; is_error?: boolean };
type Model = { value: string; displayName: string; supportedEffortLevels?: string[]; overflow?: boolean };

/** Claude Code takes part in the board through the same calls as Vibe (see acp.ts). It speaks a protocol of its own, one JSON message per line, which this translates. */
export class Claude {
  private readonly input: Writable;
  private readonly onUpdate: (update: Json) => void;
  private readonly session: string;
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

  /** `session` is the conversation that the process was started with. */
  constructor(output: Readable, input: Writable, session: string, onUpdate: (update: Json) => void) {
    this.input = input;
    this.session = session;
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
        for (const block of content) if (block.type === "tool_use") this.started(block);
        return this.full(usage);
      }
      case "user": {
        const { content } = m.message as { content: string | Block[] };
        if (Array.isArray(content)) for (const block of content) if (block.type === "tool_result") {
          this.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: block.tool_use_id, status: block.is_error ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text: wordsOf(block.content) || "No output" } }] });
        }
        return;
      }
      case "system":
        return this.noted(m);
      case "rate_limit_event":
        return this.onUpdate({ sessionUpdate: "limits_update", windows: limitsOf(m.rate_limit_info as Json) });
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
      this.onUpdate({ sessionUpdate: "tool_call", toolCallId: this.compacting, status: "in_progress", title: "Compacting conversation history..." });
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
    if (m.is_error) return turn.reject(new Error(String((m.errors as string[] | undefined)?.join(" ") || m.result || "Claude stopped with an error.").slice(0, 500)));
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
      case "session/new":
      case "session/resume":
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
  : Array.isArray(content) ? (content as Block[]).map((one) => (one.type === "text" ? one.text : `[${one.type}]`)).join("\n") : "");

const WINDOWS: Record<string, string> = { five_hour: "5 hours", seven_day: "This week" };
/** How much of the plan is used, for the Usage card. */
export function limitsOf(info: Json): { name: string; percent: number; resets_at: string | null }[] {
  return Object.entries((info.unifiedWindows ?? {}) as Record<string, { utilization?: number; resetsAt?: number }>)
    .filter(([key, one]) => WINDOWS[key] && typeof one.utilization === "number")
    .map(([key, one]) => ({ name: WINDOWS[key]!, percent: Math.round(one.utilization! * 100), resets_at: one.resetsAt ? new Date(one.resetsAt * 1000).toISOString() : null }));
}
