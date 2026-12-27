const KINDS: [string, RegExp][] = [
  ["a GitHub key", /\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_\w{50,}/],
  ["an AWS key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a Google key", /\bAIza[\w-]{35}/],
  ["an AI provider key", /\bsk-(?=[\w-]*\d)[\w-]{32,}/],
  ["a Slack key", /\bxox[abeoprs]-[\w-]{10,}/],
  ["a Stripe key", /\b[sr]k_live_[A-Za-z0-9]{20,}/],
  ["an npm key", /\bnpm_[A-Za-z0-9]{36}/],
  ["a private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ["a password in an address", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/"'`]+:[^\s:@/"'`$<{*]{6,}@/i],
  ["a password", /(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)["']?\s*[:=]\s*["'`](?=[^"'`]*\d)(?=[^"'`]*[a-z])[^"'`\s${}<>]{12,}["'`]/i],
];
const FILES = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)(?:\.[\w.-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pfx|p12))$/i;

/** `ours` is a key that the board itself holds, so there is no doubt about it. The value is never repeated. */
export type Leak = { what: string; file: string; commit: string; ours: boolean };
/** What a series of patches adds, commit by commit: what a later commit removes can still be read in the history. */
export function findLeaks(patches: string, ours: string[] = []): Leak[] {
  const found = new Map<string, Leak>();
  let file = "";
  let commit = "";
  const add = (what: string, mine = false) => {
    const leak = { what, file: file || "the commit message", commit, ours: mine };
    found.set(`${what} ${leak.file}`, leak);
  };
  for (const line of patches.split("\n")) {
    const start = /^(?:From|commit) ([0-9a-f]{40})\b/.exec(line);
    if (start) {
      commit = start[1]!.slice(0, 7);
      file = "";
    } else if (line.startsWith("+++ ")) {
      file = line.slice(4).trim().replace(/^"?b\//, "").replace(/"$/, "");
      if (file !== "/dev/null" && FILES.test(file)) add("a file that holds keys");
    } else if (file ? line.startsWith("+") : !line.startsWith("diff ")) {
      if (ours.some((key) => key.length > 15 && line.includes(key))) add("a key of this team", true);
      else for (const [what, pattern] of KINDS) if (pattern.test(line)) { add(what); break; }
    }
  }
  return [...found.values()];
}
export const leakList = (leaks: Leak[]): string => `${leaks.slice(0, 6).map((l) => `${l.what} in ${l.file}${l.commit ? ` (commit ${l.commit})` : ""}`).join(", ")}${leaks.length > 6 ? ` and ${leaks.length - 6} more` : ""}`;

export type LeakCheck = { leaks: Leak[]; /** Why it could not be looked at. */ missed?: string };
/** Looks at every commit of a branch on GitHub. */
export async function checkBranch(repo: string, base: string | null, branch: string, keys: string[], ours: string[], load: typeof fetch = fetch): Promise<LeakCheck> {
  const name = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo)?.[1];
  if (!name) return { leaks: [], missed: "it is not on GitHub" };
  const path = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");
  let status = 0;
  try {
    for (const key of [null, ...keys]) {
      const answer = await load(`https://api.github.com/repos/${name}/compare/${path(base ?? "HEAD")}...${path(branch)}`, {
        headers: { accept: "application/vnd.github.patch", "user-agent": "agent-comms", ...(key ? { authorization: `Bearer ${key}` } : {}) }, signal: AbortSignal.timeout(30_000),
      });
      status = answer.status;
      if (answer.ok) return { leaks: findLeaks(await answer.text(), ours) };
      if (![401, 403, 404, 429].includes(status)) break;
    }
  } catch {
    return { leaks: [], missed: "GitHub did not answer" };
  }
  return { leaks: [], missed: [406, 422].includes(status) ? "the change is too large for GitHub to show" : `GitHub answered ${status}` };
}
