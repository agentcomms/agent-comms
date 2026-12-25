/** How a pull request or an issue on GitHub stands. An issue that is closed as completed counts as merged. */
export type Standing = "open" | "failing" | "merged" | "closed" | "invalid" | "unseen";
export type Place = { repo: string; number: number };

const TURNED_DOWN = new Set(["invalid", "duplicate", "wontfix"]);
const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

/** Reads the link of a pull request or an issue. */
export function place(link: string): Place | null {
  const found = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d{1,10})(?:[/?#]\S*)?$/i.exec(link.trim());
  return found ? { repo: found[1]!, number: Number(found[2]) } : null;
}

/** Asks GitHub. It remembers the last answers, because an unchanged one costs nothing of what GitHub allows for each hour. */
export class GitHub {
  private readonly known = new Map<string, { tag: string; body: unknown }>();
  private readonly load: typeof fetch;
  constructor(load: typeof fetch = fetch) {
    this.load = load;
  }

  /** Gives null for something that is not there, or that this key may not see. */
  private async get(path: string, key: string | null): Promise<unknown> {
    const old = this.known.get(path);
    const answer = await this.load(`https://api.github.com/repos/${path}`, {
      headers: {
        accept: "application/vnd.github+json", "user-agent": "agent-comms",
        ...(key ? { authorization: `Bearer ${key}` } : {}), ...(old ? { "if-none-match": old.tag } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (answer.status === 304 && old) return old.body;
    // A key for other repositories is refused, also for a public one.
    if (key && [401, 403, 404].includes(answer.status) && answer.headers.get("x-ratelimit-remaining") !== "0") return this.get(path, null);
    if ([404, 410, 451].includes(answer.status)) return null;
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status}.`);
    const body: unknown = await answer.json();
    const tag = answer.headers.get("etag");
    if (tag) this.known.set(path, { tag, body });
    return body;
  }

  /** `checks` also looks at the checks of a pull request that is open. That takes more questions. */
  async standing({ repo, number }: Place, key: string | null, checks: boolean): Promise<Standing> {
    type Issue = { state: string; state_reason?: string | null; labels?: ({ name?: string } | string)[]; pull_request?: { merged_at?: string | null } };
    let issue = (await this.get(`${repo}/issues/${number}`, key)) as Issue | null;
    if (!issue) {
      // A key that may open pull requests, but not see issues, gets an answer only here.
      const pull = (await this.get(`${repo}/pulls/${number}`, key)) as (Issue & { merged_at?: string | null }) | null;
      if (!pull) return "unseen";
      issue = { ...pull, pull_request: { merged_at: pull.merged_at } };
    }
    if (issue.pull_request ? issue.pull_request.merged_at : issue.state === "closed" && issue.state_reason === "completed") return "merged";
    if (issue.state === "closed") return "closed";
    if (issue.labels?.some((label) => TURNED_DOWN.has(String(typeof label === "string" ? label : label.name).toLowerCase()))) return "invalid";
    if (!checks || !issue.pull_request) return "open";
    const pull = (await this.get(`${repo}/pulls/${number}`, key)) as { head: { sha: string } } | null;
    if (!pull) return "open";
    const [runs, older] = (await Promise.all([this.get(`${repo}/commits/${pull.head.sha}/check-runs?per_page=100`, key), this.get(`${repo}/commits/${pull.head.sha}/status`, key)])) as [
      { check_runs: { status: string; conclusion: string | null }[] } | null, { state: string; total_count: number } | null];
    const all = runs?.check_runs ?? [];
    // While some still run, the result can change.
    if (all.some((run) => run.status !== "completed") || (older?.total_count && older.state === "pending")) return "open";
    return all.some((run) => FAILED.has(run.conclusion ?? "")) || (older?.total_count && ["failure", "error"].includes(older.state)) ? "failing" : "open";
  }
}
