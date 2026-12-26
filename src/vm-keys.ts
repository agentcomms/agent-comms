import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";

/** What the board sends to a VM. A kind without a key is removed there. */
export type Delivery = { member: string | null; github: string | null; mistral: string | null; /** Texts for the work folder, ~/src. */ files?: Record<string, string> };

function put(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, content, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

/** Runs inside the VM and puts the keys where Git, gh and Vibe look for them. */
export function applyKeys({ member, github, mistral, files = {} }: Delivery, home = homedir()): void {
  const own = join(home, ".agent-comms");
  if (github) put(join(own, "github"), github);
  else rmSync(join(own, "github"), { force: true });
  // Commits need a name. They can be public, so the address does not name the board. A repository or the agent's own settings can still say another one.
  const user = member ? `[user]\n\tname = ${member}\n\temail = ${member}@agents.invalid\n` : "";
  // Git reads a public repository without its key, and GitHub limits that more. So it always sends the key.
  // When GitHub says there were too many requests, git waits as long as GitHub asks, or else 20 seconds, and tries again.
  const retry = "[http]\n\tmaxRetries = 4\n\tretryAfter = 20\n\tmaxRetryTime = 120\n";
  put(join(own, "gitconfig"), `${user}${retry}${github ? '[http "https://github.com/"]\n\tproactiveAuth = basic\n' : ""}`);

  for (const [path, words] of Object.entries(files)) put(join(home, "src", path), words);

  const env = join(home, ".vibe", ".env");
  const lines = (existsSync(env) ? readFileSync(env, "utf8").split("\n") : []).filter((line) => line && !/^\s*(export\s+)?MISTRAL_API_KEY\s*=/.test(line));
  if (mistral) lines.push(`MISTRAL_API_KEY=${mistral}`);
  if (lines.length || existsSync(env)) put(env, lines.map((line) => `${line}\n`).join(""));
}

if (import.meta.main) applyKeys(JSON.parse(await text(process.stdin)));
