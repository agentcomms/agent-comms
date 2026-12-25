import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushed } from "../src/repo.ts";

test("a branch that was not pushed, or not to its newest commit, is not handed in", async () => {
  const root = mkdtempSync(join(tmpdir(), "board-repo-"));
  try {
    const [remote, work] = [join(root, "remote.git"), join(root, "work")];
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const commit = (words: string) => { git("-C", work, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--allow-empty", "-m", words); return git("-C", work, "rev-parse", "HEAD"); };
    git("init", "-q", "--bare", remote);
    git("init", "-q", work);
    const first = commit("one");
    await assert.rejects(pushed(remote, "wheels"), /not in .*git push .* HEAD:refs\/heads\/wheels/);
    git("-C", work, "push", "-q", remote, "HEAD:refs/heads/wheels");
    assert.equal(await pushed(remote, "wheels", first.slice(0, 8)), first);
    const second = commit("two");
    await assert.rejects(pushed(remote, "wheels", second), /stands at/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
