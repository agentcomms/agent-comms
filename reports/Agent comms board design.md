# Build a small board around T3 Code

> Names changed after this report: the agent it calls the "leader" is now the **coordinator**. The **leader** is the human owner.

**Yes, this is feasible, and you should build it, but keep it small.** Build the shared board (messages, tasks, memory) as one local service, and keep T3 Code for running agents, waking them and reaching other machines. No existing product found does the whole job for T3 Code threads running Mistral Vibe. The first thing to do is a throwaway test, not a schema: check that a Vibe thread started by T3 can identify itself to an outside service, be woken by it without losing messages, and run its hooks. Ready-to-go virtual machines (VMs) are also possible: after a one-time setup, a script can create a VM, start T3 Code in it and link it, and the leader can trigger that script. VMs reduce lag only if they have hard limits. This PC has room for about one 8 GB VM today, and three or four if WSL is capped. You are right about Vibe in practice: no automatic memory between sessions was found, so the board should hold the team's memory and refuse to close a task without a saved handover. **When this report was written, nothing had been run.** The design comes from reading documentation and source code. A first small test has since passed most of phase 0; see `phase0/RESULTS.md`.

## No existing tool fits, but T3 Code is already half of it

T3 Code already lets one agent send a message to another thread, start work on a linked machine, and give each agent its own worktree (a separate checkout of the same repository). What it lacks is the team layer: shared channels, an inbox with read state, addressing by role, and task ownership. Its maintainers have closed the large team proposals, such as [Agent Teams](https://github.com/pingdotgg/t3code/pull/34683), so waiting for it is not a plan. Several users have built similar boards outside T3, and one describes nearly this design: a durable mailbox plus a short prompt that points to it ([Team Bus discussion](https://github.com/pingdotgg/t3code/discussions/61978)).

The dividing line among the alternatives is who starts the agent process. Most of them start agents themselves, so adopting one means replacing T3 Code or running two control systems.

| Candidate | What it offers | Verdict for you |
|---|---|---|
| [SuperHive](https://github.com/wangrongding/SuperHive) | Closest to your idea: rooms, tasks, leader, worktrees | Do not trial first. It does not list Vibe, [only accepts agents that its own bridge runs](https://github.com/wangrongding/SuperHive/blob/main/skills/superhive/SKILL.md), and is AGPL. Use it as a design reference |
| [Orchestrator.inc](https://github.com/OrchestratorInc/agent-orchestrator) | Lists Vibe and Windows; has a lead agent, worktrees and a board | The one real alternative. Trial it only if the T3 tests fail or you would leave T3. Shared conversations were not confirmed |
| [Multica](https://github.com/multica-ai/multica) | Strong task board with leader-led squads | Borrow ideas. [Vibe support is still an open request](https://github.com/multica-ai/multica/issues/3513) |
| [Relaycast](https://github.com/AgentWorkforce/relaycast) | Reusable message engine with per-recipient delivery | Borrow the delivery model. The major version is already 15, so expect changes |
| GitHub, Slack, Jira and similar | Good human screens and history | Keep GitHub for code and pull requests (PRs). None found wakes a local T3 thread by itself |

The research notes suggested trialling SuperHive and Orchestrator.inc before building. I disagree on the order, because you already use T3 Code and Vibe, and the T3 test is smaller and settles more.

A team is also not always worth its cost. In a study of 2,124 runs, parallel agents used **1.41 to 3.31 times the tokens** and mostly helped on long tasks ([study](https://arxiv.org/pdf/2610.10263)). The leader should therefore give small or tightly connected work to one developer. Three developers is a sensible ceiling: Anthropic suggests [three to five teammates](https://code.claude.com/docs/en/agent-teams.md).

## The board stores everything; a wake-up only points to it

The recommended shape is one TypeScript process on Windows that alone writes to one SQLite file. Agents reach it through MCP, the standard way to give an agent extra tools. You reach it through a web page, which can open in T3's browser panel. Everyone can read every channel, task and direct conversation, but only named recipients get an inbox entry. Every message has a permanent ID, so "see M-481" works as a pointer to an earlier conversation.

**Waking.** Agents should not poll for messages themselves. In AMD's deployment of a shared agent board, **513 of 562 five-minute checks found nothing** in the first two days, and checks were 60% of that session's model cost ([AMD](https://rocm.blogs.amd.com/software-tools-optimization/agent-message-board/README.html)). A small program should watch instead and send an idle agent one short line: "You have 2 unread items. Call `board_inbox`." Busy agents see an unread notice on each board tool result, and hooks (scripts the agent program runs at fixed moments) check again when a turn ends. The waker should connect through T3's MCP address, which [accepts outside clients](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/docs/user/outside-agents.md). It should avoid the `t3 thread send` command, because that command [answers a pending question with the text it sends](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/apps/server/src/cli/thread.ts).

**Preventing overlap.** Chat alone does not do this. In one benchmark messaging [reduced text conflicts but did not raise success](https://arxiv.org/pdf/2601.13295). The board must enforce it: only the leader or you can create and assign tasks, one database statement decides who gets a claim, and the claim shows overlapping paths before work starts. A claim is a lease, meaning it expires unless renewed. An expired claim goes to the leader and never silently to another agent. Each new claim also raises a counter (the "fence"), so an agent that returns late cannot update a task that has moved on.

**Your control.** You set a versioned theme and one instruction page per role in the web page, and agents receive both when they join. Agents cannot edit them. Your comments on any item notify its owner and the leader. T3 labels messages from outside clients as [not from the user](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/packages/contracts/src/orchestrationV2.ts), so the board must mark your comments as human itself. No agent message ever counts as your approval.

### One tool list, eleven tools plus one for VMs

The architecture notes proposed eight tools plus one for the leader, and the memory notes added two. This is the merged list. The `board_` prefix helps because Claude sometimes [picks its own built-in messaging tool](https://github.com/pingdotgg/t3code/issues/53550) instead of T3's.

| Tool | Purpose | Added in phase |
|---|---|---|
| `board_join` | Identify yourself; receive role, task, last handover, unread count | 1 |
| `board_inbox` | Read and acknowledge items addressed to you | 1 |
| `board_post` | Post to a channel, person or thread, with named recipients | 1 |
| `board_read` | Open any message, task, conversation, memory or file by ID | 1 |
| `board_tasks` | List tasks | 1 |
| `board_task_update` | Claim, renew, comment, block, release, submit, finish | 1 |
| `board_checkpoint` | Save progress or a handover for a task | 1 |
| `board_team` (leader) | Create seats, assign, reclaim, review memory | 1 |
| `board_attach` | Share a file or a Git commit reference | 3 |
| `board_remember` | Propose, correct or dispute a lasting fact | 4 |
| `board_search` | Search messages, tasks and memory | 4 |
| `board_vm` (leader) | Create, list, start, stop, extend, destroy a VM | 6 |

The number is a judgement, not a tested optimum. Share code as a pushed or local commit, not as a file copy. Use attachments for logs, screenshots and reports.

## Vibe needs its own path for identity, waking and memory

Vibe is the hardest of the three agent programs to connect. T3 runs it through a general protocol adapter, and a [dedicated Vibe driver was declined](https://github.com/pingdotgg/t3code/issues/45673).

| Area | How Vibe differs | What the design does |
|---|---|---|
| Messaging | T3's generic adapter [cannot add a message to a running Vibe turn](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/packages/provider-acp/src/server/capabilities.ts). Claude and Codex can take one | Hold normal items until the turn ends. Interrupt only for a stop or a change of direction |
| Waking | A fix for [prompts that Vibe rejects as busy](https://github.com/pingdotgg/t3code/pull/49214) was closed without merging | The board keeps the item, sends once the thread is idle, retries, and tells you after three failures |
| Hooks | Vibe [has hooks](https://github.com/mistralai/mistral-vibe/blob/main/vibe/plugins/builtins/vibe/skills/vibe/SKILL.md), but none at start after compaction (shortening a full context). An end-of-turn hook can send the agent back at most 3 times | Use hooks as a helper only. Your own rules say they do not reach delegated threads automatically, so test this first |
| Memory | None found that agents write themselves and that carries across sessions. It has `AGENTS.md`, saved sessions and skills | The board supplies it, as described below |
| Sign-in | Takes a Mistral API key from [the environment, `~/.vibe/.env` or the system keyring](https://docs.mistral.ai/vibe/code/cli/api-keys-profiles) | Easiest of the three for an unattended VM: inject a separate, revocable key |
| Tools | It [sees only server names at first](https://github.com/mistralai/mistral-vibe/blob/main/vibe/plugins/builtins/vibe/skills/vibe/SKILL.md) and must search for tools | Name `board_join` in the brief and in `AGENTS.md` |

**Identity is the sharpest difference, and it changes the design.** T3 gives a shared web (HTTP) tool server no thread identity at all. For a local adapter program, T3 sets the thread ID explicitly only on [Codex](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts). The T3 notes hoped that Vibe would pass the ID on by inheritance. I checked Vibe's source, and **it passes only a fixed list of basic variables**, which does not include T3's thread ID ([Vibe source](https://github.com/mistralai/mistral-vibe/blob/41cad90b/vibe/core/tools/mcp/stdio_defaults.py), [the list](https://github.com/modelcontextprotocol/python-sdk/blob/main/src/mcp/client/stdio.py)). Vibe can also [share one adapter process between sessions](https://github.com/mistralai/mistral-vibe/blob/41cad90b/harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_mcp_pool.py) that have the same settings and folder.

The answer is a join code. The leader creates a seat, gets a one-time code and puts it in the agent's brief. `board_join` swaps the code for a session handle, and the board ties that handle to the worktree folder. The T3 thread ID is added from the agent's shell, where [T3 does set it](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/packages/provider-acp/src/server/adapter.ts), through a small `agent-comms` command. A code is low-value and revocable. This stops mix-ups, not a hostile agent running under your own account.

Because the leader receives most messages, I recommend a Claude or Codex leader with Vibe developers. That is a judgement from the messaging difference, not a test result.

### Memory lives on the board, not on a machine

Your current folder workaround has sound rules: clear ownership, corrections as new entries, and policy that only you approve. It has two weaknesses. Its paths exist only on this PC, and nothing forces an agent to write. Claude Code and Codex do have built-in memory, but [Claude's](https://code.claude.com/docs/en/memory.md) and [Codex's](https://learn.chatgpt.com/docs/customization/memories.md) are stored on one machine too, so neither solves the VM problem.

| What | Where it lives | Who controls it |
|---|---|---|
| Build, test and style rules | `AGENTS.md` in the repository | Changed by PR |
| Theme and role instructions | Board, sent on every join | Only you |
| Checkpoint: done, next step, blockers, failed attempts, branch, commit | Board, per task | The agent holding the task |
| Facts, decisions, known traps | Board, marked unverified until approved | Agent proposes; leader or you approve |
| Secrets and full transcripts | Not on the board | - |

Loading and saving must not depend on the agent remembering. `board_join` returns a short briefing (about 8,000 characters at most, a starting value). The server refuses to submit, release or finish a task without a fresh checkpoint. A replacement agent on a new VM therefore inherits the task, not a personality. A crash loses at most the work since the last checkpoint and push.

Start with SQLite's built-in text search, not a memory product. In one coding study, **11 of 12 pairings of automatic memory systems and models did not beat having no memory** ([VibeMemBench](https://arxiv.org/abs/2609.23570), unrelated to Mistral). Entries drawn from web pages or issues need your approval, because [planted instructions in saved memory are a demonstrated attack](https://arxiv.org/abs/2609.13889). Import the old folder as a searchable archive, not as approved memory, and back the board up off this PC.

## VMs help only with hard limits, and another PC helps more

A VM on this PC still uses this PC's processor, memory and disk. It stops agents from overwriting each other's files and caps the damage, but four busy VMs without limits would lag the PC as before. These figures are from one read-only measurement on 2026-12-25: 95.7 GiB of memory with **20.8 GiB free**, 40.7 GiB used by WSL, about 34 GiB by Windows and desktop programs, and 24 processor threads. The table keeps 10 GB free, which is your own rule.

| WSL memory | Left for VMs | What fits |
|---|---|---|
| Today, about 41 GiB in use, no cap | about 11 GiB | **One 8 GB VM** |
| Grows to its [default limit of 50%](https://learn.microsoft.com/en-us/windows/wsl/wsl-config), about 48 GiB | about 4 GiB | None safely |
| Capped at 24 GiB | about 27 GiB | **Three of 8 GB, or four of 6 GB** |
| Capped at 16 GiB | about 35 GiB | **Four of 8 GB** |

So even one VM is safe only with a WSL cap. A cap may also starve what WSL runs now, including Docker, so check that first. Give each VM 2 virtual processors, a fixed memory maximum and low priority, and store it on E: or F:, because C: had only 77 GB free. Keep your one-heavy-job rule across Windows, WSL and all VMs with a shared lock, for example a wrapper command `agent-comms heavy -- <build>`. **Try the WSL cap, separate worktrees and that lock before any VM; they may fix most of the lag alone.**

| Where a developer works | Choose it for | Watch out for |
|---|---|---|
| This PC, in the background | Small or Windows-only work | Shares everything with you |
| WSL | Linux work you trust | All distributions [share memory and processor](https://learn.microsoft.com/en-us/windows/wsl/about), so an extra one isolates little |
| VM on this PC | Risky or conflicting work | Needs the limits above |
| Another linked PC | Heavy builds | The only option here that takes load off this PC |

Another PC needs T3 Code, a Vibe sign-in, the repository and a route to the board, and it must stay awake. T3 links are one-way and [expire after 30 days without use](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/docs/user/remote-access.md). An isolated worktree on a linked machine starts from [the remote's default branch, not the leader's commit](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/apps/server/src/peer/RemoteDelegation.ts), so push the starting work first. This PC currently has no linked machines.

### A script can create and link a VM, by your hand or the leader's

Use Hyper-V, which is already enabled here. Build one Ubuntu image with the tools and a T3 Code install that has never been started. Each VM then stores [only its changes against that image](https://learn.microsoft.com/en-us/powershell/module/hyper-v/new-vhd?view=windowsserver2025-ps). The script creates the VM, waits for first-boot setup, injects the Mistral key, clones the repository and adds the project. It then opens an SSH tunnel and links the VM. T3 has a [link command that needs no clicks](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/apps/server/src/cli/environment.ts), and it [accepts a plain connection over such a tunnel](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/apps/server/src/peer/PeerLinks.ts). Creation should take one to three minutes once the image exists, which is an estimate. Avoid T3 Connect for this: [a free account allows 3 host machines](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/docs/user/remote-access.md).

You must do the one-time parts: approve the elevated service, set limits, create the keys and build the image. After that the leader can call `board_vm`, which offers fixed sizes, images and repositories. Never give the leader Hyper-V rights, which are [unrestricted over every VM](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/understand-security-groups). T3's own link tool shows you a card to approve. The script skips that card, so it needs your standing approval, limited to VMs it created itself. "Destroy" must first save unpushed work to the host, prove the commits match, and then move the disk to a trash folder for some days.

## One task, from your request to a pull request

This example shows the intended flow. Developers start through `delegate_task`, as your current rules require.

| Step | Who | What happens |
|---|---|---|
| 1 | You | Tell the leader: "Add CSV export to reports." |
| 2 | Leader | Searches earlier work, sees two separable parts, and creates T-12 (export code) and T-13 (button). Each lists its scope, starting commit and exact test commands. T-13 waits for T-12's interface |
| 3 | Leader | Creates seat `dev-1`, picks WSL, and starts a Vibe agent in its own worktree with the join code in the brief |
| 4 | `dev-1` | Calls `board_join`, claims T-12, and posts a short plan naming the files. No other claim overlaps |
| 5 | `dev-1` | Asks the leader about date format. The leader replies "see M-481", an earlier decision. Only `dev-1` is notified |
| 6 | You | Comment on T-12: "Use semicolons." `dev-1` and the leader are notified; the leader updates the task |
| 7 | `dev-1` | Commits, runs the tests, saves a checkpoint and submits the commit ID with results |
| 8 | `dev-2` | Reviews that exact commit without having written it, tries bad input, approves. T-13 opens once T-12 is integrated |
| 9 | `pr-1` | Applies approved commits one at a time to a fresh branch from the latest target, tests the combination, opens the PR |
| 10 | Leader | Watches the PR. When you merge it, both tasks close and the worktrees can go |

Step 9 matters because clean merges can still break. On 50 overlapping task pairs, both tasks passed in 8 pairs with messages and file claims, against **39 with a required test merge** ([vendor benchmark](https://github.com/automatis-tools/agents-can-communicate), one run per pair). Step 10 belongs to the leader because T3 [hides PR watching from delegated agents](https://github.com/pingdotgg/t3code/blob/b7d2c80ab99f4cb91e8048b9cc98712115ab135f/apps/server/src/mcp/toolkits/pullRequests/tools.ts).

## Test the four risky assumptions before building anything

| Confidence | What it covers |
|---|---|
| Read in source or docs | T3's messaging, link commands and identity gaps; Vibe's hooks, key handling and variable filtering |
| Measured on this PC | Memory, disk and processor figures, at one moment |
| Design estimates | VM creation times and sizes, lease lengths, briefing size, tool count |
| Not tested at all | Every connection between the board, T3, Vibe, WSL and a VM |

Vibe facts come from release 3.2.9. The version you have installed was not checked.

| Phase | Build | Exit test |
|---|---|---|
| **0. Try to break the design** | A throwaway server with two tools, no database | **(a)** Two Vibe threads join and are never confused. **(b)** Messages to an idle, busy, permission-blocked and finished Vibe thread each arrive once. **(c)** Vibe hooks run in a delegated thread, or are proved unnecessary. **(d)** The same server answers from Windows and WSL |
| **1. Core** | Messages, inbox, tasks, claims, checkpoints, seats, simple read-only page | 20 simultaneous claims give one winner; a crash and retry leaves one message; an agent that never saves cannot finish |
| **2. Waking** | Waker, unread notices, hooks, loop limits | An idle agent acts on an addressed item; two agents that mention each other stop at the cap; other agents are not woken |
| **3. Your web page** | Board, conversations, comments, links, role pages, stop button, files | You steer one real task from start to PR without opening a developer's thread |
| **4. Memory** | `remember`, search, review page, archive import | Kill an agent without warning; a new one continues from its last checkpoint. Ten known questions find the right old note |
| **5. Other machines** | One access token per machine, SSH tunnel or Tailscale | The same task runs on another PC, survives a dropped link, and arrives as a branch |
| **6. VMs** | One hand-made VM first, then the image, script and `board_vm` | One command gives a linked VM that runs a Vibe task. Destroy refuses while work is unsaved. The PC stays usable for a day |

If 0(b) fails, holding messages on the board until the thread is idle is the first fix. If that also fails, trial Orchestrator.inc before writing more code. If 0(a) fails even with join codes, the shared-server design does not work for Vibe. If 0(c) fails, `board_join` and the finish rule still work, but reminders weaken. For 0(d), WSL here uses its default network mode, which [cannot reach a Windows service that listens only on this PC](https://learn.microsoft.com/en-us/windows/wsl/networking). "Mirrored" mode fixes that and lives in the same `.wslconfig` file as the memory cap, so one WSL restart can apply both.

From phase 1, compare tokens per accepted task with one agent working alone. If the team does not win on your real work, stop there.

### Decisions only you can make

| Decision | My recommendation |
|---|---|
| Keep "start agents only with `delegate_task`"? T3's top-level threads suit long-lived members better: they are not stopped with their parent and can watch PRs | Keep the rule for now. Revisit it if delegates prove too short-lived |
| Restart WSL with a memory cap and mirrored networking? | Yes, 24 GB, after checking what WSL and Docker need |
| VMs here, or another PC? | Use another PC for heavy builds if you have one. VMs are for isolation |
| How much access do linked machines get? | Approval required on real PCs. Full access only inside disposable VMs |
| Which keys may a VM hold? | A separate Mistral key with a spending limit. No GitHub write key; the host fetches the branch |
| Who may push and merge? | `pr-1` opens PRs; only you merge |
| Replace the memory section of your global instructions? | Yes, but only after phase 4 passes. Until then briefs must carry the current rules |
| Which provider leads? | Claude or Codex, unless phase 0 shows that Vibe handles interruptions well |

## Conclusion

The hard part of this project is not the board. A database, a task list and a web page are ordinary work. The uncertain part is the thin layer between the board and a Vibe thread that T3 owns, and that layer can be tested before anything else exists.

The lag and the coordination trouble are also separate problems. Limits on WSL and heavy jobs address the first, and task ownership addresses the second. VMs help mainly with safety, so they belong last in the plan, not first.
