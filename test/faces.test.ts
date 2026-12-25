import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPicture, githubPicture, gravatarPicture } from "../src/picture.ts";
// @ts-expect-error The page's scripts are plain JavaScript.
import { faceOf } from "../web/faces.js";

test("a name always has the same face, and other names have other faces", () => {
  assert.deepEqual(faceOf("dev-a"), faceOf("dev-a"));
  const names = ["leader", "coordinator", "merger", ...Array.from({ length: 60 }, (_, n) => `dev-${n + 1}`)];
  assert.equal(new Set(names.map((name) => JSON.stringify(faceOf(name)))).size, names.length);
  assert.equal(new Set(names.map((name) => faceOf(name).back)).size, 12);
});

test("only a small picture or a drawn face is a picture", () => {
  for (const good of ["", "face:dev-1", "data:image/png;base64,iVBORw0KGgo="]) assert.equal(checkPicture(good), good);
  for (const bad of ["https://example.com/a.png", "data:image/svg+xml;base64,AAAA", "data:text/html;base64,AAAA", "face:<b>", `data:image/png;base64,${"A".repeat(200_000)}`]) assert.throws(() => checkPicture(bad));
});

test("GitHub and Gravatar are asked for exactly one picture", async () => {
  const asked: string[] = [];
  const answer = (status: number, type = "image/png") => (async (url: string) => (asked.push(url), new Response("x", { status, headers: { "content-type": type } }))) as unknown as typeof fetch;
  assert.equal(await githubPicture(" @octocat ", answer(200)), "data:image/png;base64,eA==");
  await assert.rejects(githubPicture("octocat", answer(404)), /no account/);
  await assert.rejects(githubPicture("octocat", answer(200, "text/html")), /Choose a picture/);
  await assert.rejects(githubPicture("../x", answer(200)), /GitHub name/);
  await gravatarPicture(" Someone@Example.com ", answer(200));
  await assert.rejects(gravatarPicture("someone@example.com", answer(404)), /no picture/);
  assert.equal(asked[0], "https://github.com/octocat.png?size=160");
  assert.match(asked.at(-1)!, /^https:\/\/gravatar\.com\/avatar\/[0-9a-f]{64}\?s=160&d=404$/);
  assert.equal(asked.at(-1), asked.at(-2));
});
