import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore the page's scripts have no types
import { describe, numbered, planned, spoken } from "../web/commands.js";

test("commands are told in plain words", () => {
  const cases: [string, string][] = [
    ["bash: board inbox", "Checked its messages"],
    ["bash: board inbox; echo ---; board tasks", "Checked its messages, then looked at the tasks"],
    ["bash: board post leader \"Done; now what | next?\"", "Wrote to you"],
    ["bash: board block T-1 --note \"why\"", "Blocked T-1"],
    ["bash: board tasks --all | jq '.result[] | {id}'", "Looked at the tasks"],
    ["bash: jq -r .stdout /tmp/x", "Looked through a result"],
    ["bash: GIT_SSH_COMMAND='ssh -o A=b' git ls-remote git@github.com:me/x.git", "Checked a repository on GitHub"],
    ["bash: cd src && npm test", "Ran the tests"],
    ["bash: sleep 120", "Waited 120 seconds"],
    ["bash: body=$(cat <<'EOF'\nrm -rf; git push\nEOF\n)\nboard task \"x\" --body \"$body\"", "Created a task"],
    ["bash: pip install requests", "Installed packages"],
    ["bash: ./run.sh --fast", "Ran run.sh"],
    ["bash: ", "Ran a script"],
    ["Reading .board/everyone/AGENTS.md", "Read everyone/AGENTS.md"],
    ["Read: /tmp/a.png", "Read /tmp/a.png"],
    ["Writing 4 todos", "Updated its to-do list"],
  ];
  for (const [title, words] of cases) assert.equal(describe(title).words, words, title);
  assert.equal(describe("bash: sleep 3").command, "sleep 3");
  assert.deepEqual(describe("Starting cd /home/agent/src/x && git fetch --unshallow"), { words: "Got the latest code", command: "cd /home/agent/src/x && git fetch --unshallow" });
  assert.deepEqual(describe("board save T-3 --done \"x\""), { words: "Saved its progress on T-3", command: "board save T-3 --done \"x\"" });
  assert.equal(describe("Starting reviewer").words, "Starting reviewer");
});

test("what comes before an answer is one row with steps", () => {
  const rows = ([["you", "Go"], ["thought", "a"], ["tool", ""], ["thought", "b"], ["agent", "On it"], ["tool", ""], ["agent", "On it"], ["thought", "c"], ["agent", "Done"], ["you", "Again"], ["agent", "Half"], ["tool", ""], ["agent", "Half"]] as const)
    .map(([kind, text], id) => ({ id, kind, text }));
  const steps = (r: { steps?: { text: string | null; thoughts: string; ran?: object }[] }) => r.steps?.map((s) => (s.ran ? "ran" : [s.text, s.thoughts]));
  assert.deepEqual(spoken(rows.reverse()).map((r: { kind: string; text: string; steps?: { text: string | null; thoughts: string; ran?: object }[] }) => [r.kind, steps(r) ?? r.text]), [
    ["you", "Go"], ["thinking", [[null, "a"], "ran", ["On it", "b"], "ran", [null, "c"]]], ["agent", "Done"], ["you", "Again"], ["thinking", [["Half", ""], "ran"]], ["agent", "Half"],
  ]);
});

test("each step has the time it began", () => {
  const rows = [{ id: 1, at: 10, kind: "thought", text: "a" }, { id: 2, at: 20, kind: "tool", text: "" }, { id: 3, at: 30, kind: "tool", text: "" }, { id: 4, at: 40, kind: "thought", text: "b" }, { id: 5, at: 50, kind: "agent", text: "Half" }, { id: 6, at: 60, kind: "tool", text: "" }];
  assert.deepEqual(spoken(rows)[0].steps.map((s: { at: number }) => s.at), [10, 20, 30, 40, 60]);
});

test("a plan stands where it was written last", () => {
  const rows = [{ id: 1, at: 10, kind: "agent", text: "One" }, { id: 2, at: 35, kind: "plan", text: "[x] a\nmore\n[>] b\n[ ] c" }, { id: 3, at: 20, kind: "you", text: "Go" }, { id: 4, at: 30, kind: "agent", text: "Two" }, { id: 5, at: 40, kind: "you", text: "On" }];
  assert.deepEqual(spoken(rows).filter((r: { kind: string }) => r.kind !== "thinking").map((r: { id: number }) => r.id).slice(-2), [2, 5]);
  assert.deepEqual(planned(rows[1]!.text), [{ state: "done", words: "a\nmore" }, { state: "now", words: "b" }, { state: "todo", words: "c" }]);
});

test("another model after the answer does not fold the answer away", () => {
  const rows = [{ id: 1, kind: "thought", text: "a" }, { id: 2, kind: "agent", text: "Done" }, { id: 3, kind: "tool", title: "Model changed to large", text: "" }];
  assert.deepEqual(spoken(rows).map((r: { kind: string }) => r.kind), ["thinking", "agent"]);
  assert.deepEqual(spoken(rows, true).map((r: { kind: string }) => r.kind), ["thinking"], "while it works, its last words are one more step");
});

test("numbers of pull requests and issues are found in a text", () => {
  const found = (text: string) => (numbered(text) as (string | { number: string; words: string })[]).filter((p) => typeof p !== "string").map((p) => p.number);
  assert.deepEqual(found("PRs 300663 and 247733 failed, PR 12 is merged"), ["300663", "247733", "12"]);
  assert.deepEqual(found("root-proof PRs 300663/247733, or issue #7 and #4012"), ["300663", "247733", "7", "4012"]);
  assert.deepEqual(found("In 2026 step #3 had 5000 lines, PR and 12 more"), []);
  assert.equal(numbered("see PRs 300663 and 247733.").map((p: string | { words: string }) => (typeof p === "string" ? p : p.words)).join(""), "see PRs 300663 and 247733.");
});

test("a conversation that is made shorter shows as a line of its own", () => {
  const rows = spoken([
    { id: 1, kind: "agent", text: "First this." }, { id: 2, kind: "tool", title: "bash: ls", status: "completed" },
    { id: 3, kind: "tool", title: "Context compacted", status: "completed" }, { id: 4, kind: "agent", text: "Going on." }] as never) as { kind: string; worked?: boolean }[];
  assert.deepEqual(rows.map((r) => r.kind), ["thinking", "compacted", "agent"]);
  // It has its own line from the moment it starts, and only while it happens.
  const during = (working: boolean) => (spoken([{ id: 1, kind: "thought", text: "A" }, { id: 2, kind: "tool", title: "Compacting", status: "in_progress" }] as never, working) as { kind: string; now?: boolean }[]).map((r) => [r.kind, Boolean(r.now)]);
  assert.deepEqual(during(true), [["thinking", false], ["compacted", true]]);
  assert.deepEqual(during(false), [["thinking", false]]);
  assert.equal(rows[1]!.worked, true);
});
