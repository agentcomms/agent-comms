/** Plays the part of Claude Code that the board uses. With OUT in its arguments nobody is signed in. */
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const out = process.argv.includes("OUT");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    const { subtype } = m.request;
    const response = subtype === "initialize" ? { models: [{ value: "default", displayName: "Default" }, { value: "opus", displayName: "Opus", supportedEffortLevels: ["low", "high"] }] }
      : subtype === "get_usage" ? { subscription_type: "max", rate_limits: { five_hour: { utilization: 18, resets_at: null } } } : {};
    return say({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
  }
  if (m.type !== "user") return;
  if (out) {
    say({ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Not logged in" }] } });
    return say({ type: "result", subtype: "success", is_error: true, result: "Not logged in" });
  }
  const text = m.message.content.map((part) => part.text).join("");
  say({ type: "stream_event", event: { type: "message_start", message: { id: `m-${process.pid}` } }, parent_tool_use_id: null });
  say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `heard ${text.split("\n")[0]}` } }, parent_tool_use_id: null });
  say({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "" });
});
