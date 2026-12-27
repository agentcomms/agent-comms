import type { Readable, Writable } from "node:stream";

/** The agent programs that a member can run on. For another one: its name here, a file such as claude.ts, and one line in programs.ts. */
export const PROGRAMS = { vibe: "Mistral Vibe", claude: "Claude Code", codex: "Codex" } as const;
export type ProgramId = keyof typeof PROGRAMS;
export const isProgram = (id: unknown): id is ProgramId => typeof id === "string" && Object.hasOwn(PROGRAMS, id);

type Json = Record<string, unknown>;
/** What a program calls the shortening of a full conversation is up to it. The page knows it by a `tool_call` with this title, and a `tool_call_update` that ends it. */
export const COMPACTING = "Compacting conversation history...";

/**
 * A running program, as the board talks to it. The calls and updates are those of the Agent Client Protocol, which Vibe speaks by itself (acp.ts).
 * A program with a protocol of its own translates (claude.ts).
 *
 * Its calls:
 * - `initialize`: comes first.
 * - `session/new` { cwd, mcpServers }: starts a conversation. Gives { sessionId, configOptions }.
 * - `session/resume` { sessionId, cwd, mcpServers }: opens an earlier one, or fails, and then `session/new` follows in the same process. Gives { configOptions }.
 * - `session/set_config_option` { configId: "model" | "thinking" | "mode", value }: gives { configOptions }. These are the models, and the levels of the chosen one.
 * - `session/prompt` { sessionId, prompt }: sends a message. It answers when the turn is over, with { stopReason }.
 *
 * Its updates: agent_message_chunk, agent_thought_chunk, tool_call, tool_call_update, plan and usage_update (how full the conversation is).
 */
export interface Talk {
  /** Without seconds it waits as long as it takes, as for a whole turn. A failure because nobody is signed in is a `SignedOut`. */
  request(method: string, params: Json, seconds?: number): Promise<Json>;
  /** `session/cancel` stops the turn. Its prompt then answers with the stopReason "cancelled". */
  notify(method: string, params: Json): void;
  /** Ends every open question when the process is gone. */
  fail(error: Error): void;
  /** How much of the plan is used, or null when the program does not say. Only for a program whose plan belongs to a sign-in. */
  plan?(): Promise<Plan | null>;
}
export class SignedOut extends Error {}

/** One part of what a plan includes and how much of it is gone. The page knows the names session (5 hours), day, week and month, and shows any other as it is. */
export type Window = { name: string; percent: number; resets_at: string | null };
export type Plan = { plan: string | null; windows: Window[] };

/** What a process is started with. */
export type Start = {
  /** The project's folder in ~/src, or "" for ~/src itself. */
  folder: string;
  /** The conversation to open again, if there is one. */
  session: string | null;
  /** A new UUID, for a program that wants to be told the name of a new conversation. */
  fresh: string;
};

export type Program = {
  /**
   * The shell command that starts it in the VM, in ~/src. The board talks to it over its input and output, so no key goes in here.
   * GH_TOKEN and PATH are set. AGENT_COMMS_THREAD and AGENT_COMMS_PROGRAM hold the id of the program.
   */
  command(start: Start): string;
  talk(output: Readable, input: Writable, start: Start, onUpdate: (update: Json) => void): Talk;
  /** A shell script that installs it in the VM of an agent that uses it, as the user "agent". It runs at every connection, so it does nothing when all is there. Vibe is in every VM. */
  install?: string;
  /** For a program where the user signs in inside the VM, and not with a key of the board. */
  signIn?: {
    /** Says whether somebody is signed in. `signedIn` reads its answer, and nothing else of it is kept. It ends with code 0 in both cases. */
    status: string;
    signedIn(answer: string): boolean;
    /** Signs out, and takes the login out of the VM. */
    out: string;
    /** The program's own ways to sign in. They run in a terminal in the VM that is connected straight to the leader's page. */
    ways: { id: string; name: string; about: string; command: string; /** It prints a link and a one-time code. The page shows these two instead of the terminal: see web/device.js. */ code?: true }[];
  };
};
