import type { Readable, Writable } from "node:stream";
import type { Talk } from "./program.ts";

type Json = Record<string, unknown>;
type Pending = { resolve(value: Json): void; reject(error: Error): void; timer?: NodeJS.Timeout };

/** The Agent Client Protocol: one JSON message per line, over the input and output of an agent's process. */
export class Acp implements Talk {
  private readonly input: Writable;
  private readonly pending = new Map<number, Pending>();
  private next = 0;
  private rest = "";
  private readonly onUpdate: (update: Json) => void;

  constructor(output: Readable, input: Writable, onUpdate: (update: Json) => void) {
    this.input = input;
    this.onUpdate = onUpdate;
    input.on("error", () => {});
    output.setEncoding("utf8");
    output.on("data", (data: string) => {
      const lines = (this.rest + data).split("\n");
      this.rest = lines.pop()!;
      for (const line of lines) this.read(line);
    });
  }
  private write(message: Json): void {
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
  private read(line: string): void {
    let message: { id?: number; method?: string; params?: Json; result?: Json; error?: { message?: string; code?: number; data?: unknown } };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method === "session/update") return this.onUpdate((message.params?.update ?? {}) as Json);
    if (message.method) {
      if (message.id === undefined) return;
      if (message.method === "session/request_permission") return this.write({ id: message.id, result: { outcome: this.allow(message.params ?? {}) } });
      return this.write({ id: message.id, error: { code: -32601, message: "Not supported by the board." } });
    }
    const waiting = this.pending.get(message.id!);
    if (!waiting) return;
    this.pending.delete(message.id!);
    clearTimeout(waiting.timer);
    if (message.error) {
      const detail = (message.error.data as { details?: string; message?: string } | undefined) ?? {};
      waiting.reject(new Error(String(detail.details ?? detail.message ?? message.error.message ?? `Error ${message.error.code}`).slice(0, 500)));
    } else waiting.resolve(message.result ?? {});
  }
  /** The agent has full access inside its own VM, so nobody is asked. */
  private allow(params: Json): Json {
    const options = (params.options ?? []) as { optionId: string; kind: string }[];
    const yes = options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once");
    return yes ? { outcome: "selected", optionId: yes.optionId } : { outcome: "cancelled" };
  }
  /** Without seconds it waits as long as it takes, as for a whole turn. */
  request(method: string, params: Json, seconds?: number): Promise<Json> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = seconds ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The agent did not answer in ${seconds} seconds.`));
      }, seconds * 1000) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }
  notify(method: string, params: Json): void {
    this.write({ method, params });
  }
  /** Ends every open question when the process is gone. */
  fail(error: Error): void {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    this.pending.clear();
  }
}
