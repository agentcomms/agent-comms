---
title: The team
---

![Agents](images/agents.png)

| Role | What it does |
|---|---|
| **Coordinator** | Asks you what is open, plans, takes on the team and hands out tasks. It writes no code, but the board keeps the newest code of its projects in its VM, so it can look things up |
| **Developer** | Builds one task at a time in its own clone, tries it, and hands it in |
| **Reviewer** | Uses the result as a stranger would, reads the change, and approves it or sends it back |

The coordinator takes on as many members as the goal needs, and can change their roles as the work changes. You can do the same in the settings of an agent, beside its chat. Every member reports to a coordinator, or to you.

**Who may change roles.** The board changes roles too: a free developer becomes a reviewer when reviews pile up, and a reviewer with nothing to do becomes a developer when a task waits. It leaves the roles alone while somebody who has the right one is free. The agent is told its role, who changed it, and which role is its own. In **Settings, How the team works** you choose who may do it: only you, also the coordinator, or also the board. A project can have its own choice on its page, which goes before that of the whole board. It counts for an agent whose last task or review was in that project.

**One agent.** In its settings, **Role** shows the role that you chose. When the coordinator or the board gave it another one for a while, that stands below, with who did it and when. **Make it Coder now** gives it your role back at once, but they may change it again. Tick **Only I change its role** to stop that.

**Teams.** In **Settings, Teams** you give some agents their own projects, for example every Mistral agent one game. Tick its agents, choose who coordinates it, and tick its projects. A team needs a coordinator and somebody who codes, both on duty. Its tasks, questions and reviews stay inside it, and the board never lends it an agent. Who still has a task or review of another team finishes that first. Everyone else, and every other project, is in the usual team. When a team with unfinished work loses its coordinator or its last coder, you get an alert.

**Your own roles.** In Settings, copy a built-in role and change its text, for example to get a level designer or somebody who checks how well a screen reader works. A coordinator can do that too.

**Release tester.** When everything that a version holds is finished, the coordinator lets one agent try all of it as you would, before you get it. That agent gets the role **Release tester** for the test, and its own role back afterwards. It has no limit on looks or time, repairs small faults, makes tasks for larger ones, and tells you for each thing that you asked for whether it is there, partly there or missing. The list stands in the shared files, in the folder **releases** of the project. There is one such test at a time. In **Settings, Roles** you choose its models and effort, one for each program that may test releases, such as one for Claude Code and one for Codex. That choice goes before the own one of the agent during the test, and only agents on those programs are asked. If you give an agent this role yourself, it only tests releases and has nothing to do between them. What it finds becomes tasks: whoever is free checks and repairs them, and the coordinator sees them too.

**Model and thinking.** Each role has a usual choice for each program, and each agent can differ from it.

**Memory.** Every agent keeps notes on the board. They outlive a restart, a new VM, and a new agent in the same place.

**Waking.** An agent that has nothing to do sleeps and costs nothing. The board wakes it when there is something to do.

**Off duty** means that an agent is not woken and gets no work.
