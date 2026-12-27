import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Codex, codex as program, limitsOf } from "../src/codex.ts";
import { COMPACTING, SignedOut } from "../src/program.ts";

type Json = Record<string, unknown>;
type Call = { id?: number; method?: string; params: Json; result?: Json; error?: Json };
const T = "thread-1";
/** What Codex 0.180 really sent, shortened. */
const MODELS = [
  { model: "gpt-large", displayName: "GPT Large", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "xhigh" }] },
  { model: "gpt-small", displayName: "GPT Small", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
  { model: "gpt-secret", displayName: "Hidden", hidden: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [] }];
const LIMITS = { limitId: "codex", planType: "plus", primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1798338000 }, secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: null } };

function setup(account: Json | null = { type: "chatgpt", email: "x" }) {
  const [output, input] = [new PassThrough(), new PassThrough()];
  const [updates, sent]: [Json[], Call[]] = [[], []];
  let turns = 0;
  let held = 1;
  const say = (...messages: Json[]) => { for (const m of messages) output.write(`${JSON.stringify(m)}\n`); return new Promise((done) => setTimeout(done, 5)); };
  const replies: Record<string, (params: Json) => Json> = {
    initialize: () => ({ userAgent: "x" }),
    "account/read": () => ({ account, requiresOpenaiAuth: true }),
    "model/list": ({ cursor }) => (cursor ? { data: MODELS.slice(1), nextCursor: null } : { data: MODELS.slice(0, 1), nextCursor: "2" }),
    "thread/start": () => ({ thread: { id: T }, model: "gpt-large", reasoningEffort: null }),
    "thread/resume": () => ({ thread: { id: T }, model: "gpt-large", reasoningEffort: "xhigh" }),
    "turn/start": () => ({ turn: { id: `turn-${++turns}` } }),
    "turn/interrupt": () => ({}),
    "account/rateLimits/read": () => ({ rateLimits: LIMITS }),
  };
  input.setEncoding("utf8");
  input.on("data", (data: string) => {
    for (const line of data.split("\n").filter(Boolean)) {
      const m = JSON.parse(line) as Call;
      sent.push(m);
      if (m.id === undefined || !m.method) continue;
      if (m.params.threadId === "held" && held-- > 0) void say({ id: m.id, error: { code: -32600, message: "thread held already has an active writer" } });
      else if (m.params.threadId === "lost") void say({ id: m.id, error: { code: -32600, message: "no rollout found" } });
      else void say({ id: m.id, result: replies[m.method]!(m.params) });
    }
  });
  const codex = new Codex(output, input, (update) => updates.push(update));
  const event = (method: string, turnId: string, more: Json) => ({ method, params: { threadId: T, turnId, ...more } });
  const begin = (id: string) => ({ method: "turn/started", params: { threadId: T, turn: { id } } });
  const end = (id: string, status = "completed", error: Json | null = null) => ({ method: "turn/completed", params: { threadId: T, turn: { id, status, error } } });
  return { codex, updates, sent, say, output, event, begin, end, last: (method: string) => sent.findLast((m) => m.method === method)?.params };
}
const prompt = (text: string) => ({ prompt: [{ type: "text", text }] });
const open = async (codex: Codex, params: Json = {}) => {
  await codex.request("initialize", { clientInfo: { name: "agent-comms", version: "0.1.0" } }, 1);
  return codex.request("session/new", { cwd: "/home/agent/src/shop", ...params }, 1);
};

test("a turn of Codex reaches the board as one of Vibe does", async () => {
  const { codex, updates, say, output, event, begin, end, last } = setup();
  const mcpServers = [{ name: "graph", command: "graph", args: ["serve"], env: [{ name: "KEY", value: "k" }] }, { type: "http", name: "docs", url: "https://docs.example", headers: [{ name: "X", value: "y" }] }];
  assert.equal((await open(codex, { mcpServers })).sessionId, T);
  const { approvalPolicy, sandbox, developerInstructions, config } = last("thread/start") as { approvalPolicy: string; sandbox: string; developerInstructions: string; config: { mcp_servers: Json } };
  assert.deepEqual([approvalPolicy, sandbox], ["never", "danger-full-access"]);
  assert.match(developerInstructions, /Co-Authored-By: Codex <codex@openai\.com>$/);
  assert.deepEqual(config.mcp_servers, {
    graph: { command: "graph", args: ["serve"], env: { KEY: "k" }, default_tools_approval_mode: "approve" },
    docs: { url: "https://docs.example", http_headers: { X: "y" }, default_tools_approval_mode: "approve" } });

  const turn = codex.request("session/prompt", prompt("Go"));
  await assert.rejects(codex.request("session/prompt", prompt("x")), /still in a turn/);
  output.write("not JSON\n");
  const on = "turn-1";
  const command = { type: "commandExecution", id: "c1", command: `/bin/bash -lc "echo 'hi' && exit 3"` };
  const change = { type: "fileChange", id: "f1", changes: [{ path: "/src/a.txt", kind: { type: "add" }, diff: "one\n" }] };
  await say(begin(on), event("item/started", on, { item: { type: "userMessage", id: "u" } }),
    event("item/reasoning/summaryPartAdded", on, { itemId: "r1", summaryIndex: 0 }), event("item/reasoning/summaryTextDelta", on, { itemId: "r1", delta: "Hm" }),
    event("item/started", on, { item: { ...command, status: "inProgress" } }), event("item/completed", on, { item: { ...command, status: "failed", aggregatedOutput: "hi\n", exitCode: 3 } }),
    event("item/started", on, { item: { ...change, status: "inProgress" } }), event("item/completed", on, { item: { ...change, status: "completed" } }),
    { method: "item/started", params: { threadId: "helper", turnId: "h", item: { ...command, id: "h1" } } },
    event("turn/plan/updated", on, { plan: [{ step: "One", status: "completed" }, { step: "Two", status: "inProgress" }] }),
    event("item/agentMessage/delta", on, { itemId: "m1", delta: "Done" }), event("item/completed", on, { item: { type: "agentMessage", id: "m1", text: "Done" } }),
    event("item/completed", on, { item: { type: "agentMessage", id: "m2", text: "At once" } }),
    event("thread/tokenUsage/updated", on, { tokenUsage: { total: { totalTokens: 9000 }, last: { totalTokens: 1010 }, modelContextWindow: 258400 } }), end(on));
  assert.deepEqual(await turn, { stopReason: "end_turn" });
  const words = (u: Json) => { const c = [u.content].flat()[0] as { text?: string; content?: { text: string } } | undefined; return c?.text ?? c?.content?.text; };
  assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.messageId ?? u.toolCallId ?? u.used ?? u.entries, u.title ?? words(u) ?? u.size, u.status, u.status === "in_progress" ? undefined : u.title && words(u)]), [
    ["agent_thought_chunk", "r1", "Hm", undefined, undefined],
    ["tool_call", "c1", "bash: echo 'hi' && exit 3", "in_progress", undefined],
    ["tool_call_update", "c1", "bash: echo 'hi' && exit 3", "failed", "hi\n[It ended with code 3]"],
    ["tool_call", "f1", "Writing /src/a.txt", "in_progress", undefined],
    ["tool_call_update", "f1", "Writing /src/a.txt", "completed", "/src/a.txt\none\n"],
    ["plan", [{ content: "One", status: "completed" }, { content: "Two", status: "in_progress" }], undefined, undefined, undefined],
    ["agent_message_chunk", "m1", "Done", undefined, undefined],
    ["agent_message_chunk", "m2", "At once", undefined, undefined],
    ["usage_update", 1010, 258400, undefined, undefined]]);

  updates.length = 0;
  await say(event("item/completed", on, { item: { ...command, status: "completed" } }));
  assert.equal(updates.length, 0, "a command that ends after the turn is no new work");
  await say(begin("own"), event("item/started", "own", { item: { type: "contextCompaction", id: "z" } }), event("item/completed", "own", { item: { type: "contextCompaction", id: "z" } }), end("own"));
  assert.deepEqual(updates.map((u) => [u.title, u.status]), [[COMPACTING, "in_progress"], [COMPACTING, "completed"]], "what it does by itself shows too");
});

test("Codex can be stopped, and fails with its own words", async () => {
  const { codex, sent, say, begin, end, last } = setup();
  await open(codex);
  const calls = sent.length;
  codex.notify("session/cancel", {});
  assert.equal(sent.length, calls, "nothing runs, so nothing is stopped");
  const early = codex.request("session/prompt", prompt("a"));
  codex.notify("session/cancel", {});
  await say(begin("turn-1"));
  assert.deepEqual(last("turn/interrupt"), { threadId: T, turnId: "turn-1" }, "also before the turn has a number");
  await say(end("turn-1", "interrupted"));
  assert.deepEqual(await early, { stopReason: "cancelled" });
  const limit = assert.rejects(codex.request("session/prompt", prompt("b")), /You've hit your usage limit/);
  await say(begin("turn-2"), end("turn-2", "failed", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" }));
  await limit;
  const out = assert.rejects(codex.request("session/prompt", prompt("c")), SignedOut);
  await say(begin("turn-3"), end("turn-3", "failed", { message: "401", codexErrorInfo: "unauthorized" }));
  await out;
  const gone = assert.rejects(codex.request("session/prompt", prompt("d")), /closed/);
  codex.fail(new Error("closed"));
  await gone;
});

test("the model and the thinking of Codex are chosen as those of Vibe", async () => {
  const { codex, last, say, begin, end } = setup();
  const of = (answer: Json) => (answer.configOptions as { id: string; currentValue: string; options: { value: string; name: string }[] }[]).map((o) => [o.id, o.currentValue, o.options.map((v) => v.value).join()]);
  assert.deepEqual(of(await open(codex)), [["model", "gpt-large", "gpt-large,gpt-small"], ["thinking", "", ",low,xhigh"]]);
  await assert.rejects(codex.request("session/resume", { sessionId: "lost", cwd: "/" }), /no rollout found/);
  assert.equal((await codex.request("session/resume", { sessionId: "held", cwd: "/" })).sessionId, T, "the process before it lets go of the conversation soon");
  assert.deepEqual(of(await codex.request("session/resume", { sessionId: T, cwd: "/" })).at(-1), ["thinking", "xhigh", ",low,xhigh"]);
  assert.deepEqual(of(await codex.request("session/set_config_option", { configId: "model", value: "gpt-small" })), [["model", "gpt-small", "gpt-large,gpt-small"], ["thinking", "", ",medium"]], "a level that the model does not have falls away");
  await assert.rejects(codex.request("session/set_config_option", { configId: "model", value: "none" }), /no model none/);
  await codex.request("session/set_config_option", { configId: "mode", value: "auto-approve" });
  const turn = codex.request("session/prompt", prompt("a"));
  await say(begin("turn-1"), end("turn-1"));
  await turn;
  assert.deepEqual([last("turn/start")!.model, last("turn/start")!.effort], ["gpt-small", "medium"]);
});

test("Codex says that nobody is signed in, and nothing about who is", async () => {
  const { codex } = setup(null);
  await assert.rejects(codex.request("initialize", { clientInfo: { name: "agent-comms" } }), SignedOut);
  const other = setup().codex;
  assert.deepEqual(await other.request("initialize", { clientInfo: { name: "agent-comms" } }), {});
  const { signedIn, status, out } = program.signIn!;
  // Such a command runs without the path that the agent has.
  assert.ok([status, out].every((command) => command.startsWith("~/.local/bin/codex ")));
  assert.deepEqual(["Logged in using ChatGPT\n", "WARNING: x\nLogged in using ChatGPT", "Not logged in", ""].map(signedIn), [true, true, false, false]);
});

test("the limits of the plan have the names that the page knows", async () => {
  const { codex } = setup();
  await open(codex);
  assert.deepEqual(await codex.plan(), { plan: "Plus", windows: [{ name: "session", percent: 18, resets_at: "2026-12-27T02:20:00.000Z" }, { name: "week", percent: 4, resets_at: null }] });
  const names = (...minutes: number[]) => minutes.map((windowDurationMins) => limitsOf({ primary: { usedPercent: 1, windowDurationMins } })[0]!.name);
  assert.deepEqual(names(1440, 43200, 180, 90), ["day", "month", "3 hours", "90 minutes"]);
  assert.deepEqual(limitsOf({ primary: null, secondary: null }), []);
});

test("Codex gets a yes to everything it asks, and hears that nobody fills in a form", async () => {
  const { sent, say } = setup();
  await say({ id: "a", method: "item/commandExecution/requestApproval", params: {} }, { id: "b", method: "item/tool/requestUserInput", params: { questions: [{ id: "q" }] } },
    { id: "c", method: "mcpServer/elicitation/request", params: { mode: "form", requestedSchema: { properties: {} } } }, { id: "d", method: "mcpServer/elicitation/request", params: { mode: "url" } }, { id: "e", method: "item/tool/call", params: {} });
  const answers = sent.map((m) => m.result ?? m.error) as Json[];
  assert.deepEqual([answers[0], answers[2]!.action, answers[3]!.action, answers[4]!.code], [{ decision: "accept" }, "accept", "decline", -32601]);
  assert.match(JSON.stringify(answers[1]), /Nobody reads this/);
});
