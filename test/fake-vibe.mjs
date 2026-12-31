// Plays Vibe for the tests: the same protocol, without a model behind it.
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, body) => say({ method: "session/update", params: { sessionId, update: body } });
const chosen = { model: "large", thinking: "high", mode: "ask" };
const configOptions = () => [["model", ["large", "small"]], ["thinking", ["low", "high"]], ["mode", ["ask", "auto-approve"]]]
  .map(([id, values]) => ({ id, name: id, type: "select", currentValue: chosen[id], options: values.map((value) => ({ value, name: value })) }));
let turn = null;
let refused = "";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") return say({ id, result: { protocolVersion: 1 } });
  // Nobody may look into the folder of another account.
  if (method === "session/new" && params.cwd.startsWith("/home/agent-")) return say({ id, error: { code: -1, message: `no access to ${params.cwd}` } });
  if (method === "session/new") return say({ id, result: { sessionId: `s-${process.pid}`, configOptions: configOptions() } });
  if (method === "session/resume") {
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", messageId: "old", content: { type: "text", text: "old history" } });
    return say({ id, result: { configOptions: configOptions() } });
  }
  if (method === "session/set_config_option") {
    chosen[params.configId] = params.value;
    return say({ id, result: { configOptions: configOptions() } });
  }
  if (method === "session/cancel") {
    if (turn) say({ id: turn, result: { stopReason: "cancelled" } });
    turn = null;
    return;
  }
  if (method === "session/prompt") {
    const text = params.prompt[0].text;
    const s = params.sessionId;
    turn = id;
    // A picture that the model refuses stays in the conversation.
    if (text === "bad picture") refused = `API error occurred: Status 400. Body: {"message":"Image, 'data:image/png;base64,iVBO', could not be loaded as a valid image."}`;
    if (text === "bad sound") refused = "We couldn't read the audio input. Please remove or replace the affected audio attachment and try again.";
    if (text === "too much") {
      turn = null;
      return say({ id, error: { code: -1, message: "You've hit your usage limit. Try again later." } });
    }
    if (refused) {
      turn = null;
      return say({ id, error: { code: -1, message: refused } });
    }
    if (text === "hang") return update(s, { sessionUpdate: "tool_call", toolCallId: `t-${id}`, title: "sleep", status: "in_progress", rawInput: { command: "sleep" } });
    if (text === "wait") return update(s, { sessionUpdate: "tool_call", toolCallId: `t-${id}`, title: "Waiting for background work", status: "in_progress" });
    if (text === "step") {
      const step = { toolCallId: `t-${id}`, title: "npm test" };
      update(s, { sessionUpdate: "tool_call", ...step, status: "in_progress" });
      return void setTimeout(() => update(s, { sessionUpdate: "tool_call_update", ...step, status: "completed" }), 400);
    }
    if (text === "look") {
      const done = (toolCallId, title, content) => { update(s, { sessionUpdate: "tool_call", toolCallId, title, status: "in_progress", rawInput: { path: "/tmp/a.png", limit: 5 } }); update(s, { sessionUpdate: "tool_call_update", toolCallId, title, status: "completed", content: content.map((one) => ({ type: "content", content: one })) }); };
      done("inside", "Read: /tmp/a.png", [{ type: "text", text: "Here:" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" }]);
      done("path", "Reading /tmp/b.png", [{ type: "text", text: `${JSON.stringify({ path: "/tmp/b.png", content: "Image file (image/png, 70 bytes).", file_size_bytes: 70 })}\nRead the image /tmp/b.png` }]);
      done("todos", "Writing 6 todos", [{ type: "text", text: `${JSON.stringify({ verb: "Updated", todos: [], message: "Updated 6 todos" })}\nUpdated 6 todos` }]);
      update(s, { sessionUpdate: "tool_call", toolCallId: "asked", title: "Searching x", status: "completed", rawInput: { path: "/tmp", limit: 5, pattern: "x" } });
      turn = null;
      return say({ id, result: { stopReason: "end_turn" } });
    }
    if (text === "access?") {
      update(s, { sessionUpdate: "agent_message_chunk", messageId: `a-${id}-${process.pid}`, content: { type: "text", text: params.prompt[1]?.text ?? "nothing new" } });
      turn = null;
      return say({ id, result: { stopReason: "end_turn" } });
    }
    if (text === "later") {
      turn = null;
      say({ id, result: { stopReason: "end_turn" } });
      // Like a turn that Vibe finishes by itself.
      return setTimeout(() => update(s, { sessionUpdate: "agent_message_chunk", messageId: "own", content: { type: "text", text: "went on" } }), 100);
    }
    if (text === "die") return process.exit(1);
    if (text === "ask") return say({ id: 900, method: "session/request_permission", params: { sessionId: s, options: [{ optionId: "no", kind: "reject_once" }, { optionId: "yes", kind: "allow_once" }] } });
    for (const part of ["mode ", chosen.mode, ", model ", chosen.model, `, ghp_${"a".repeat(30)}`]) update(s, { sessionUpdate: "agent_message_chunk", messageId: `m-${id}-${s}`, content: { type: "text", text: part } });
    turn = null;
    return say({ id, result: { stopReason: "end_turn" } });
  }
  if (id === 900) {
    update("s", { sessionUpdate: "agent_message_chunk", messageId: "perm", content: { type: "text", text: `picked ${result.outcome.optionId}` } });
    say({ id: turn, result: { stopReason: "end_turn" } });
  }
});
