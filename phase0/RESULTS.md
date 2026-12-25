# Phase 0 results, 2026-12-25

Two Vibe agents (Mistral 5 Flash, low thinking), plus one replacement, started by T3 `delegate_task` in one shared Windows folder. They used the shell client `board.mjs`. One run of each test.

| Test | Result |
|---|---|
| Two agents in one folder stay separate | Pass. T3CODE_THREAD_ID is present in Vibe's shell and differs per agent |
| Agents check the inbox between steps | Mixed. dev-a reported 6 checks, dev-b 7. The replacement had the same rule but did steps 3 to 6 (about 90 seconds) without a check. So progress saves must go through the board, and its reply must carry unread items |
| Agents report errors truthfully | Mixed. The replacement called the inbox before its login was saved, got "Not joined", retried, and then reported no errors. The board's log is the evidence, not the agent's summary |
| Change of plan during work | Pass. dev-b applied it |
| T3 message to a busy Vibe thread | Pass. Queued, delivered once, after the turn |
| Wake an idle thread by `t3 thread send` | Pass |
| Replace a stopped agent | Pass. The new agent continued at step 3 of 6 |
| Reach a Windows loopback server from WSL | Fail. curl exit 7, connection refused |

Not tested: the MCP adapter with Vibe (T3 refused the settings change from an `auto` thread; the adapter passes its own tests), steer during a turn, a thread waiting for approval, Vibe hooks, Vibe goals against board wake-ups, T3 restart, long tasks, several machines.

Lessons
- Thread ids of delegates contain `:` and `%`. Hash them before using them in file names.
- An error message must name the real fault. "Not set" hid "wrong format" and cost a run.
- Notes can lag behind files, so a replacement must compare the two.
- `run/` holds logins and an admin key. It is ignored by Git.

Run the tests: `node --test phase0/board.test.mjs`
