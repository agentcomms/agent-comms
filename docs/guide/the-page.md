---
title: The page
---

![Chat and board side by side](images/side.png)

- **Chat**: your agents, the channels, and a conversation for each task. Open an agent to talk to it and to see its thoughts and commands. **Settings** at its top opens its role, boss, VM and instructions beside the chat. Beside Send you choose its [program](agent-programs.md), its model and how long it thinks.
- **Kanban**: goals, tasks and projects. A project keeps its repository, what agents need to know, and shared files, and every task in it gets them.
- **Files**: what the team shares. Every version is kept.
- **VMs**: every VM and what it is doing.
- **Settings**: your profile, what the team works on, rules, packages, roles, [tools](tools.md), [agent programs](agent-programs.md), [keys](keys.md) and the [version](install.md#update).

**Arrange** shows several of these side by side. The small icon on a tab opens it in a window of its own. Drag a window by its title to a side of the page to dock it. The page remembers where you left them.

**Search** (Ctrl+K) finds words in this chat, in everything of one agent, or everywhere.

**Pause** lets everyone save and stop, and starts nothing new until you continue. **Pause, then shut down** also ends the board once the last one has stopped. After the next start the board is paused. Choose **Continue work**, and they go on where they were. A VM that is off then stays off, and its agent is off duty until you start the VM. `agent-comms start --autostart` does that by itself.

**Your plans** are at the top, each with the logo of its program and a small bar for each limit: for Claude Code the 5 hours, the week, and the week of one model. The bars of one account stand together. Grey lasts until it starts again. Orange runs out before that, and says when. Red is used up, and says when it is back. Click one to see its limits, and to choose another design or size for this device.

In there, the mark on a bar is where you would be at an even pace. **Ahead of pace** means that you use it faster than its time goes, and the line says when it would run out.

## A task

![A task](images/task.png)

A task shows what it is about, what it waits for, its steps, its branch and pull request, and the conversation about it. You can comment, block it, give it to somebody else, or close it.
