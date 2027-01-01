---
title: Agent programs
---

Each agent runs on a program that you choose: **Mistral Vibe**, **Claude Code** or **Codex**. A team can mix them. They get the same role, tasks, tools and board, and work together as before.

![Agent programs](images/programs.png)

## Choose

- **For one agent**: the button beside Send in its chat says what it runs on, and opens the programs, models and efforts. Also in its settings. An agent that works can change when it is done.
- **For new agents**: under **Settings, Agent programs**, or on the page of a role. A role also has a usual model and effort.

The programs do not know each other's conversations. After a change, a new conversation goes on from the last save on the board.

## Claude Code

Choose it for an agent, and the board installs Claude Code in the VM of that agent, as Anthropic publishes it. Then the agent shows **Not signed in**.

1. Press **Sign in**, and choose your Claude plan, the Anthropic Console or single sign-on.
2. Press the link in the black box, and sign in on the page that opens.
3. If that page shows a code, copy it, press the black box, paste it and press Enter.

![Sign in](images/sign-in.png)

The black box is a terminal in the VM, with Claude Code's own sign-in in it. The board passes it through and does not read, log or keep any of it. Only you can open it, and it closes after 15 minutes. You sign in once in each VM. If a sign-in ends, the agent stops and says so, and goes on after you sign in again. No message is lost.

Know this before you sign in:

- **The login lies in the VM.** The agent there runs commands without asking, so it could read it. To take it out again, press **Sign out** under Settings, Agent programs. Do that also before you put the agent on another program, if you no longer need the login there.
- **The limits of a plan are meant for the ordinary use of one person.** Give it to one or two agents. For a whole team, use the Anthropic Console, where you pay for what is used. The terms of Anthropic apply to you.
- **It has full access in its VM**, as every agent here has. Your connectors at claude.ai, such as mail, stay away from it.

## Codex

It uses your ChatGPT plan. You sign in with a link and a short code: see [Codex](codex.md).

## What is the same, and what is not

| | Mistral Vibe | Claude Code | Codex |
|---|---|---|---|
| Access | A [key](keys.md), once for everyone | Your own sign-in, once in each VM | Your own sign-in, once in each VM |
| [Tools](tools.md) in Settings | Yes | Yes | Yes |
| Usage of the plan | Yes | Yes, while the agent runs. With the Anthropic Console there is no plan to show | Yes, while the agent runs |
| Commits | Name of the agent, Vibe as co-author | Name of the agent, Claude as co-author | Name of the agent, Codex as co-author |

## When it does not work

**It could not be installed.** Its page says why. The VM must reach claude.ai. Press **Try again**.

**It still says Not signed in.** The board asks Claude Code every 15 seconds. Press Sign in again, and look at what the black box says.

**It reached its limit.** The agent says so in its chat. Wait until the limit starts again, or change its program.
