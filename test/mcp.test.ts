import assert from "node:assert/strict";
import { test } from "node:test";
import { commands, McpUpdates, newer, fromRepository, read, repository, setUpFor, wire } from "../src/mcp.ts";

const short = (text: string) => { const { name, run, env } = read(text); return [name, run, env]; };
test("an MCP server is read from whatever its page offers", () => {
  const plain = ["freecg", "freecg mcp", {}];
  for (const text of [
    '{"mcpServers": {"freecg": {"command": "freecg", "args": ["mcp"]}}}',
    '"freecg": {"command": "freecg", "args": ["mcp"]},',
    '{"servers": {"freecg": {"type": "stdio", "command": "freecg", "args": ["mcp"],}}}',
    '{"mcp": {"servers": {"freecg": {"type": "local", "command": ["freecg", "mcp"]}}}}',
    '```toml\n[mcp_servers.freecg]\ncommand = "freecg"\nargs = ["mcp"]\nstartup_timeout_sec = 30\n```',
    '[[mcp_servers]]\nname = "freecg"\ntransport = "stdio"\ncommand = "freecg"\nargs = [\n  "mcp",\n]',
    "claude mcp add --scope user freecg -- freecg mcp",
    "codex mcp add freecg -- freecg mcp",
    "freecg mcp",
  ]) assert.deepEqual(short(text), plain, text);
  assert.deepEqual(short("npx -y @playwright/mcp@1.2.0 --headless"), ["playwright", "npx -y @playwright/mcp@1.2.0 --headless", {}]);
  assert.deepEqual(short("npx -y @modelcontextprotocol/server-memory"), ["memory", "npx -y @modelcontextprotocol/server-memory", {}]);
  assert.deepEqual(short("https://mcp.sentry.dev/mcp"), ["sentry", "https://mcp.sentry.dev/mcp", {}]);
  assert.deepEqual(short('claude mcp add --transport http notion https://mcp.notion.com/mcp --header "Authorization: Bearer x"'), ["notion", "https://mcp.notion.com/mcp", { Authorization: "Bearer x" }]);
  assert.deepEqual(short("claude mcp add airtable --env AIRTABLE_API_KEY=k -- npx -y airtable-mcp-server"), ["airtable", "npx -y airtable-mcp-server", { AIRTABLE_API_KEY: "k" }]);
  assert.deepEqual(short('[mcp_servers.docs]\ncommand = "npx"\nargs = ["-y", "docs", "two words"]\n[mcp_servers.docs.env]\nKEY = "v"'), ["docs", "npx -y docs 'two words'", { KEY: "v" }]);
  assert.throws(() => read('{"mcpServers": {'), /missing/);
  assert.throws(() => read("two\nlines"), /no MCP server/);
});
test("an agent gets a command as its words, and an address with its headers", () => {
  assert.deepEqual(wire({ name: "a", run: "npx -y a 'two words'", env: { K: "v" } }), { name: "a", command: "npx", args: ["-y", "a", "two words"], env: [{ name: "K", value: "v" }] });
  assert.deepEqual(wire({ name: "a", run: "https://a.example/mcp", env: {} }), { type: "http", name: "a", url: "https://a.example/mcp", headers: [] });
});
test("a link to a repository is enough when it has a plugin or a README that says how", async () => {
  assert.equal(repository("https://github.com/getfreecg/freeCG/tree/main/plugin"), "getfreecg/freeCG");
  assert.equal(repository("freecg mcp"), null);
  const hosts = "https://raw.githubusercontent.com/some/graph/HEAD/";
  const files: Record<string, string> = {
    [`${hosts}.claude-plugin/marketplace.json`]: '{"plugins":[{"name":"graph","source":"./plugin"}]}',
    [`${hosts}plugin/.claude-plugin/plugin.json`]: '{"mcpServers":{"graph":{"command":"graph","args":["mcp"]}}}',
    [`${hosts}plugin/skills/graph/SKILL.md`]: "---\nname: graph\ndescription: >-\n  Ask it first,\n  before grep.\nlicense: MIT\n---\n# Graph\n",
    "https://api.github.com/repos/some/graph/releases/latest": JSON.stringify({ tag_name: "v1.0", assets: [
      { name: "graph-1.0-aarch64-linux.tar.gz", browser_download_url: "https://x/arm" },
      { name: "graph-1.0-x86_64-linux.tar.gz", browser_download_url: "https://github.com/some/graph/releases/download/v1.0/graph.tar.gz", digest: `sha256:${"a".repeat(64)}` }] }),
  };
  const load = async (url: string) => files[url] ?? null;
  const found = await fromRepository("some/graph", load);
  assert.deepEqual([found.name, found.run, found.rule], ["graph", "graph mcp", "Ask it first, before grep."]);
  assert.deepEqual([JSON.parse(found.install).program, JSON.parse(found.install).version], ["graph", "1.0"]);
  assert.match(commands(found.install), /releases\/download\/v1\.0\/graph\.tar\.gz\necho "a{64} /);
  // It passes through the page, so nothing else may slip in with it.
  for (const bad of [{ program: "a; rm -rf ~" }, { url: "https://evil.example/graph.tar.gz" }, { url: "https://github.com/other/graph/releases/download/v1/graph.tar.gz" }, { sum: "$(id)" }]) assert.throws(() => commands(JSON.stringify({ ...JSON.parse(found.install), ...bad })), /does not know/);
  const readme = async (url: string) => (url.endsWith("README.md") ? 'Add it:\n```json\n{"mcpServers": {"memo": {"command": "npx", "args": ["-y", "memo"]}}}\n```\n' : null);
  assert.deepEqual([(await fromRepository("some/memo", readme)).run, (await fromRepository("some/memo", readme)).install], ["npx -y memo", ""]);
  await assert.rejects(fromRepository("some/none", async () => null), /does not say how/);
});
test("freeCG is set up for Vibe, from the version that can", async () => {
  const install = (version: string, repo = "getfreecg/freeCG") => JSON.stringify({ program: "freecg", version, repo, url: "", sum: "" });
  assert.equal(setUpFor(install("3.0.3"), "vibe"), "freecg setup vibe");
  for (const [of, agent] of [[install("3.0.2"), "vibe"], [install("3.1.0"), "claude"], [install("4.0.0", "some/graph"), "vibe"], ["", "vibe"]]) assert.equal(setUpFor(of!, agent!), "");
  // The leader can say no, and an update keeps that.
  const no = JSON.stringify({ ...JSON.parse(install("3.0.3")), vibe: false });
  assert.equal(setUpFor(no, "vibe"), "");
  const update = await newer({ run: "freecg mcp", install: no }, async () => JSON.stringify({ tag_name: "v3.1.0", assets: [{ name: "freecg-x86_64-linux.tar.gz", browser_download_url: "https://x" }] }));
  assert.deepEqual([update!.version, setUpFor(update!.install, "vibe")], ["3.1.0", ""]);
});
test("a newer version is found at GitHub or npm, and waits for the leader", async () => {
  const at = (version: string) => async (url: string) => url === "https://api.github.com/repos/some/graph/releases/latest"
    ? JSON.stringify({ tag_name: `v${version}`, assets: [{ name: "graph-x86_64-linux.tar.gz", browser_download_url: `https://github.com/some/graph/releases/download/v${version}/graph.tar.gz` }] })
    : url === "https://registry.npmjs.org/@some/memo/latest" ? JSON.stringify({ version }) : null;
  const install = JSON.stringify({ program: "graph", version: "2.9.0", repo: "some/graph", url: "https://github.com/some/graph/releases/download/v2.9.0/graph.tar.gz", sum: "" });
  const found = await newer({ run: "graph mcp", install }, at("2.10.0"));
  assert.equal(found!.version, "2.10.0");
  assert.match(commands(found!.install), /v2\.10\.0/);
  assert.equal(await newer({ run: "graph mcp", install }, at("2.9.0")), null);
  assert.equal(await newer({ run: "graph mcp", install }, at("2.8.1")), null, "never back");
  assert.equal((await newer({ run: "npx -y @some/memo@1.2.0 --flag", install: "" }, at("1.3.0")))!.run, "npx -y @some/memo@1.3.0 --flag");
  assert.equal(await newer({ run: "npx -y @some/memo", install: "" }, at("1.3.0")), null);
  let server = { id: "U-1", run: "graph mcp", install };
  const updates = new McpUpdates(() => [server], (s) => newer(s, at("2.10.0")));
  await updates.check();
  assert.equal(updates.of(server)!.version, "2.10.0");
  server = { ...server, install: found!.install };
  assert.equal(updates.of(server), null, "it is installed now");
  assert.deepEqual(updates.looked!.failed, []);
  const away = new McpUpdates(() => [server], async () => { throw new Error("No network."); });
  assert.equal(away.looked, null);
  await away.check();
  assert.deepEqual(away.looked!.failed, [{ id: "U-1", why: "No network." }]);
});
