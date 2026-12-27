import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Claude } from "../src/claude.ts";

type Json = Record<string, unknown>;
/** What Claude Code 5 really sent, shortened, without who was signed in. */
const MODELS = [{ value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["low", "xhigh"] }, { value: "haiku", displayName: "Haiku 5.5" }];
const usage = { input_tokens: 2, cache_creation_input_tokens: 230, cache_read_input_tokens: 31864, output_tokens: 8 };
const event = (body: Json) => ({ type: "stream_event", event: body, parent_tool_use_id: null });

function setup() {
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
  const claude = new Claude(output, input, "s-1", (update) => updates.push(update));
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

test("Claude can be stopped, fails with its own words, and tells its limits", async () => {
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
  await say({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.18, resetsAt: 1798338000 }, other: { utilization: 1 } } } },
    { type: "system", subtype: "status", status: "compacting" }, { type: "system", subtype: "compact_boundary" });
  assert.deepEqual(updates[0], { sessionUpdate: "limits_update", windows: [{ name: "5 hours", percent: 18, resets_at: "2026-12-27T02:20:00.000Z" }] });
  assert.deepEqual(updates.slice(1).map((u) => u.status), ["in_progress", "completed"]);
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
