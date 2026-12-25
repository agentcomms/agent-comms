import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore the page's scripts have no types
import { describe, spoken } from "../web/commands.js";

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
    ["Writing 4 todos", "Updated its to-do list"],
  ];
  for (const [title, words] of cases) assert.equal(describe(title).words, words, title);
  assert.equal(describe("bash: sleep 3").command, "sleep 3");
});

test("what an agent said is shown once, and updates are told from the answer", () => {
  const rows = ([["you", "Go"], ["thought", "a"], ["tool", ""], ["thought", "b"], ["agent", "On it"], ["tool", ""], ["agent", "On it"], ["tool", ""], ["agent", "Done"], ["you", "Again"], ["agent", "Done"]] as const)
    .map(([kind, text], id) => ({ id, kind, text }));
  assert.deepEqual(spoken(rows.reverse()).map((r: { kind: string; text: string; between?: boolean }) => [r.kind, r.text, !!r.between]), [
    ["you", "Go", false], ["thought", "a\n\nb", false], ["agent", "On it", true], ["agent", "Done", false], ["you", "Again", false], ["agent", "Done", false],
  ]);
});
