import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { claude as program, Claude, planOf } from "../src/claude.ts";
import { SignedOut } from "../src/program.ts";
// @ts-expect-error The page has no types.
import { COMPACTS } from "../web/commands.js";

type Json = Record<string, unknown>;
/** What Claude Code 5 really sent, shortened, without who was signed in. */
const MODELS = [{ value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["low", "xhigh"] }, { value: "haiku", displayName: "Haiku 5.5" }];
const usage = { input_tokens: 2, cache_creation_input_tokens: 230, cache_read_input_tokens: 31864, output_tokens: 8 };
const event = (body: Json) => ({ type: "stream_event", event: body, parent_tool_use_id: null });

function setup(resumed: string | null = null) {
  const [output, input] = [new PassThrough(), new PassThrough()];
  const [updates, sent]: [Json[], Json[]] = [[], []];
  const say = (...messages: Json[]) => { for (const m of messages) output.write(`${JSON.stringify(m)}\n`); return new Promise((done) => setTimeout(done, 5)); };
  input.setEncoding("utf8");
  input.on("data", (data: string) => {
    for (const line of data.split("\n").filter(Boolean)) {
      const m = JSON.parse(line) as { type: string; request_id: string; request: { subtype: string; model?: string } };
      sent.push(m);
      if (m.type !== "control_request") continue;
      const bad = m.request.model === "none";
      void say({ type: "control_response", response: { request_id: m.request_id, ...(bad ? { subtype: "error", error: "No such model" } : { subtype: "success", response: m.request.subtype === "initialize" ? { models: MODELS, account: { email: "x" } } : {} }) } });
    }
  });
  const claude = new Claude(output, input, { folder: "", session: resumed, fresh: "s-1" }, (update) => updates.push(update));
  return { claude, updates, sent, say, output };
}

test("a turn of Claude reaches the board as one of Vibe does", async () => {
  const { claude, updates, sent, say, output } = setup();
  assert.deepEqual(await claude.request("initialize", {}, 1), {}, "who is signed in goes nowhere");
  const { sessionId } = await claude.request("session/new", {});
  assert.equal(sessionId, "s-1");
  const turn = claude.request("session/prompt", { prompt: [{ type: "text", text: "Read a.txt" }] });
  assert.deepEqual(sent.at(-1), { type: "user", message: { role: "user", content: [{ type: "text", text: "Read a.txt" }] } });
  await assert.rejects(claude.request("session/prompt", { prompt: [] }), /still in a turn/);
  output.write("not JSON\n");
  await say({ type: "system", subtype: "init", session_id: "s-1" }, event({ type: "message_start", message: { id: "m1", usage } }),
    event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hm" } }),
    event({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{" } }),
    { type: "assistant", message: { usage, content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } }] } },
    { type: "assistant", parent_tool_use_id: "t1", message: { content: [{ type: "tool_use", id: "helper", name: "Read", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "hi", is_error: false }] } },
    event({ type: "message_start", message: { id: "m2" } }), event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "It says hi" } }),
    { type: "assistant", message: { content: [{ type: "text", text: "It says hi" }] } },
    { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "It says hi", modelUsage: { a: { contextWindow: 1000000 } } });
  assert.deepEqual(await turn, { stopReason: "end_turn" });
  assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.messageId ?? u.toolCallId ?? u.used, u.title ?? u.status ?? (u.content as Json)?.text ?? u.size]), [
    ["agent_thought_chunk", "m1-0", "Hm"], ["tool_call", "t1", "bash: echo hi"], ["tool_call_update", "t1", "completed"],
    ["agent_message_chunk", "m2-0", "It says hi"], ["usage_update", 32104, 1000000]]);
});

test("Claude can be stopped, fails with its own words, and tells how much of the plan is used", async () => {
  const { claude, updates, sent, say } = setup();
  claude.notify("session/cancel", {});
  assert.equal(sent.length, 0, "nothing runs, so nothing is stopped");
  const first = claude.request("session/prompt", { prompt: [] });
  claude.notify("session/cancel", {});
  await say({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: "tool_use", errors: ["x"] });
  assert.deepEqual(await first, { stopReason: "cancelled" });
  assert.equal((sent.at(-1) as { request: Json }).request.subtype, "interrupt");
  const second = claude.request("session/prompt", { prompt: [] });
  const refused = assert.rejects(second, /You have reached your limit/);
  await say({ type: "result", subtype: "success", is_error: true, result: "You have reached your limit" });
  await refused;
  await say({ type: "system", subtype: "status", status: "compacting" }, { type: "system", subtype: "compact_boundary" });
  assert.deepEqual(updates.map((u) => u.status), ["in_progress", "completed"]);
  assert.match(String(updates[0]!.title), COMPACTS, "the page knows it as compacting");
  assert.deepEqual(planOf({ subscription_type: "max", rate_limits: { five_hour: { utilization: 18, resets_at: "2026-12-27T02:20:00Z" }, seven_day: { utilization: 9, utilization_precise: 9.4, resets_at: null }, seven_day_opus: null, model_scoped: [{ display_name: "Fable", utilization: 3, resets_at: null }] } }), {
    plan: "Max", windows: [{ name: "session", percent: 18, resets_at: "2026-12-27T02:20:00Z" }, { name: "week", percent: 9.4, resets_at: null }, { name: "This week, Fable", percent: 3, resets_at: null }],
  });
  assert.equal(planOf({ subscription_type: null, rate_limits_available: false, rate_limits: null }), null, "with an API key there is no plan, so nothing is said");
  const out = assert.rejects(claude.request("session/prompt", { prompt: [] }), SignedOut);
  await say({ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Not logged in" }] } }, { type: "result", subtype: "success", is_error: true, result: "Not logged in \u00b7 Please run /login" });
  await out;
  const third = assert.rejects(claude.request("session/prompt", { prompt: [] }), /closed/);
  claude.fail(new Error("closed"));
  await third;
});

test("the model and the thinking of Claude are chosen as those of Vibe", async () => {
  const { claude, sent } = setup();
  await claude.request("initialize", {});
  const of = (answer: Json) => (answer.configOptions as { id: string; currentValue: string; options: { value: string }[] }[]).map((o) => [o.id, o.currentValue, o.options.map((v) => v.value).join()]);
  assert.deepEqual(of(await claude.request("session/resume", {})), [["model", "default", "default,haiku"], ["thinking", "", ",low,xhigh"]]);
  assert.deepEqual(of(await claude.request("session/set_config_option", { configId: "thinking", value: "low" })).at(-1), ["thinking", "low", ",low,xhigh"]);
  assert.deepEqual((sent.at(-1) as { request: Json }).request, { subtype: "apply_flag_settings", settings: { effortLevel: "low" } });
  assert.deepEqual(of(await claude.request("session/set_config_option", { configId: "model", value: "haiku" })), [["model", "haiku", "default,haiku"]]);
  await assert.rejects(claude.request("session/set_config_option", { configId: "model", value: "none" }), /No such model/);
  const before = sent.length;
  await claude.request("session/set_config_option", { configId: "mode", value: "auto-approve" });
  assert.equal(sent.length, before, "it starts with full access already");
});

test("an earlier conversation goes on, or a new one begins in the same process", async () => {
  const wire = [{ name: "stars", command: "npx", args: ["stars"], env: [{ name: "KEY", value: "secret" }] }, { type: "http", name: "far", url: "https://x.example/mcp", headers: [{ name: "Authorization", value: "Bearer secret" }] }];
  const there = setup("s-0");
  await there.claude.request("session/resume", { sessionId: "s-0", mcpServers: wire });
  assert.deepEqual((there.sent[0] as { request: Json }).request, { subtype: "mcp_set_servers", servers: { stars: { command: "npx", args: ["stars"], env: { KEY: "secret" } }, far: { type: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer secret" } } } });
  const gone = setup("s-0");
  await gone.say({ type: "board_new_conversation" });
  await assert.rejects(gone.claude.request("session/resume", { sessionId: "s-0", mcpServers: [] }), /does not have it/);
  assert.equal((await gone.claude.request("session/new", { mcpServers: [] })).sessionId, "s-1");
});

test("a picture that Claude read goes along as a picture", async () => {
  const { updates, say } = setup();
  await say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "base64", data: "aGk=", media_type: "image/png" } }] }] } });
  assert.deepEqual(updates.at(-1)!.content, [{ type: "content", content: { type: "text", text: "" } }, { type: "content", content: { type: "image", data: "aGk=", mimeType: "image/png" } }]);
});

test("Claude starts unmodified, with full access in its VM and without the tools of the user's account", () => {
  const [session, fresh] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const command = program.command({ folder: "trains", session, fresh });
  assert.match(command, /^cd ~\/src\/trains; .*--resume 1{8}.*--session-id 2{8}.*exec claude -p .*--strict-mcp-config/s);
  assert.doesNotMatch(program.command({ folder: "", session: null, fresh }), /resume/);
  assert.doesNotMatch(program.command({ folder: "x; rm -rf ~", session: "$(id)", fresh }), /rm -rf|\$\(id\)/);
  assert.throws(() => program.command({ folder: "", session: null, fresh: "$(id)" }), /no conversation/);
  const { signedIn } = program.signIn!;
  assert.equal(signedIn('{"loggedIn": true, "email": "x"}'), true);
  assert.equal(signedIn('{"loggedIn": false}'), false);
  assert.throws(() => signedIn("bash: claude: not found"), /did not say/);
});
