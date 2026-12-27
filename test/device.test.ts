import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page has no types.
import { deviceCode, lastWords } from "../web/device.js";

const LINK = "https://auth.openai.com/codex/device";
/** What Codex 0.180 prints, with its colours. */
const printed = (link: string) => `\nWelcome to Codex [v\x1b[90m0.180.0\x1b[0m]\r\n\x1b[90mOpenAI's command-line coding agent\x1b[0m\r\n\r\nFollow these steps to sign in with ChatGPT using device code authorization:\r\n\r\n1. Open this link in your browser and sign in to your account\r\n   \x1b[94m${link}\x1b[0m\r\n\r\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\r\n   \x1b[94mABCD-1EFGH\x1b[0m\r\n\r\n\x1b[90mContinue only if you started this login in Codex.\x1b[0m\r\n`;

test("the link and the code of Codex are found once both are there", () => {
  const all = printed(LINK);
  assert.deepEqual(deviceCode(all), { link: LINK, code: "ABCD-1EFGH" });
  assert.equal(deviceCode(all.slice(0, all.indexOf("1EFGH") + 2)), null, "half a code is none");
});
test("only a page of OpenAI counts as the link", () => {
  for (const wrong of ["https://auth.openai.com.example.org/x", "https://example.org/auth.openai.com/", "http://auth.openai.com/x", "https://auth.openai.com@example.org/", "javascript:alert(1)"]) assert.equal(deviceCode(printed(wrong)), null, wrong);
});
test("a sign-in that fails shows what Codex said", () => {
  const refused = "\x1b[31mError logging in with device code: status 403\x1b[0m\r\n\r\n";
  assert.equal(deviceCode(refused), null);
  assert.equal(lastWords(refused), "Error logging in with device code: status 403");
  assert.equal(lastWords(""), "");
});
