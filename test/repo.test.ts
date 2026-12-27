import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boardWords, deadLinks, push, pushed, startOf, unloaded } from "../src/repo.ts";

test("a branch that was not pushed, or not to its newest commit, is not handed in", async () => {
  const root = mkdtempSync(join(tmpdir(), "board-repo-"));
  try {
    const [remote, work] = [join(root, "remote.git"), join(root, "work")];
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const commit = (words: string) => { git("-C", work, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--allow-empty", "-m", words); return git("-C", work, "rev-parse", "HEAD"); };
    git("init", "-q", "--bare", remote);
    git("init", "-q", work);
    const first = commit("one");
    await assert.rejects(pushed(remote, "wheels"), /not in .*board push T-3/);
    git("-C", work, "push", "-q", remote, "HEAD:refs/heads/wheels");
    assert.equal(await pushed(remote, "wheels", first.slice(0, 8)), first);
    const second = commit("two");
    await assert.rejects(pushed(remote, "wheels", second), /stands at/);
    const target = { repo: remote, branch: null, upstream: null };
    git("-C", work, "push", "-q", remote, `${first}:refs/heads/main`);
    git("--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/main");
    git("-C", work, "switch", "-q", "-C", "main");
    await assert.rejects(push(target, work), /main branch/);
    git("-C", work, "switch", "-q", "-C", "wheels");
    assert.equal((await push(target, work)).commit, second);
    assert.equal(await pushed(remote, "wheels"), second);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a goal is not reached while its links do not open", async () => {
  const asked: string[] = [];
  const load = (async (link: string) => {
    asked.push(link);
    if (link.includes("gone")) throw new Error("no such host");
    return { status: link.endsWith("/b/") ? 404 : link.includes("shy") ? 403 : 200 };
  }) as unknown as typeof fetch;
  const text = "Open https://me.example/a/, **https://me.example/b/** and https://gone.example. Code: https://github.com/me/private (https://shy.example/x)";
  assert.deepEqual(await deadLinks(text, load), ["https://me.example/b/ (404)", "https://gone.example (no answer)"]);
  assert.equal(asked.length, 4);
});

test("a light copy knows where its work started, so a push sends only what is new", async () => {
  const root = mkdtempSync(join(tmpdir(), "board-light-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const commit = (folder: string, words: string) => { git("-C", folder, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--allow-empty", "-m", words); return git("-C", folder, "rev-parse", "HEAD"); };
    const [remote, work] = [join(root, "remote.git"), join(root, "work")];
    git("init", "-q", "--bare", "-b", "main", remote);
    git("--git-dir", remote, "config", "uploadpack.allowFilter", "true");
    git("init", "-q", "-b", "main", work);
    commit(work, "one");
    const start = commit(work, "two");
    git("-C", work, "push", "-q", remote, "main");
    for (const [name, options, expected] of [["full", [], null], ["shallow", ["--depth", "1"], start], ["partial", ["--filter=blob:none"], start]] as const) {
      const copy = join(root, name);
      git("clone", "-q", ...options, `file://${remote.replaceAll("\\", "/").replace(/^(?=\w:)/, "/")}`, copy);
      git("-C", copy, "switch", "-q", "-c", "wheels");
      commit(copy, "new");
      commit(copy, "newer");
      assert.equal(await startOf(copy), expected, name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("finds what speaks of the board in what an agent adds", () => {
  const diff = ["--- a/app.js", "+++ b/app.js", "@@ -1 +1,3 @@", "-// T-1 old", "+// T-25 repair: show ingredients", "+const model = 'GT-40';", "+// asked on agent-comms"].join("\n");
  assert.deepEqual(boardWords(diff), ["app.js: // T-25 repair: show ingredients", "app.js: // asked on agent-comms"]);
});

test("a new part that no page loads is found before it is handed in", () => {
  const files = [
    { path: "game/index.html", text: '<link href="style.css?v=2"><script src="js/app.js"></script>' },
    { path: "game/js/app.js", text: 'import "./car"; play("weather"); // (js/weather.js) comes later\nimport(`./level.mjs`);' },
    { path: "game/js/weather.js", text: 'export const name = "weather.js";' },
    { path: "server/main.js", text: "" },
    { path: "other/index.html", text: '<script src="js/rain.js"></script>' },
  ];
  assert.deepEqual(unloaded(["game/js/weather.js", "game/js/app.js", "game/js/car.js", "game/js/level.mjs", "game/style.css", "game/js/rain.js", "game/test/x.js", "game/vite.config.js", "game/README.md", "server/main.js", ""], files), ["game/js/weather.js", "game/js/rain.js"]);
});
