<p align="center"><img src="web/icon.svg" width="96" alt=""></p>
<h1 align="center">agent-comms</h1>
<p align="center">Write a brief. A team of coding agents plans it, builds it, reviews it and hands you the finished thing.</p>

## Let your agent install it

Copy this to your own coding agent, such as Claude Code or Codex:

```text
Install agent-comms on this PC for me. Follow https://agentcomms.github.io/llms.txt
```

It asks you a few things first, and does the rest. **Are you that agent?** Follow [docs/llms.txt](docs/llms.txt), and nothing else on this page.

![The Kanban board of a team at work](docs/images/board.png)

You describe what you want in your own words. A coordinator asks what your brief leaves open, and again only if your answers leave something open. Then it splits the work, takes on the developers and reviewers it needs, and gives each of them a virtual machine of its own on your PC. They write code, look at the result in a real browser, review each other and merge. You get told when it is ready to use.

- **You are asked before they start.** They ask again only if your answers leave something open. After that they work alone. Each question comes with what the team would choose, so you can take that over with one key.
- **Each agent has its own VM.** It can install and break what it likes in there. It cannot reach your files, your home network or the other VMs.
- **You see everything.** Tasks, messages, what each agent thinks and runs, and you can step in at any moment.
- **Rules instead of reminders.** The board refuses a second claim, a hand-in without a saved branch, a review by the author, and work that waits for other work.
- **Nothing to build, no dependencies.** Node runs the TypeScript as it is. The board listens on this PC only.

| Questions before anybody starts | What an agent does right now |
|---|---|
| ![Three questions about a brief, each with a suggestion](docs/images/questions.png) | ![The chat with an agent, with its thoughts and commands](docs/images/chat.png) |

## What you need

- Windows 10 or 11 Pro, Enterprise or Education, where the VMs run in Hyper-V. Or Linux with KVM, which is new and tried on Ubuntu 24.04
- [Node](https://nodejs.org) 24 or newer
- 32 GB of memory or more for a team of four, and 80 GB of free disk space
- A [Mistral](https://chat.mistral.ai) key for agents on [Mistral Vibe](https://github.com/mistralai/mistral-vibe), or a Claude account for agents on [Claude Code](https://code.claude.com/docs), or a ChatGPT account for agents on [Codex](https://github.com/openai/codex). A plan works, you do not have to pay for each call
- A GitHub token for the repository that they work in

You choose the program of each agent: [Agent programs](docs/guide/agent-programs.md). Codex is planned.

## Start

To do it by hand:

1. Clone this repository with Git.
2. Double-click `Set up VMs.cmd`, once. It turns on Hyper-V if needed, downloads Ubuntu, and installs the small helper that makes the VMs. Windows asks for your approval.
3. Double-click `Start board.cmd`. The board runs in the system tray and opens its page. Follow the steps in Chat: add your keys and the coordinator.
4. Under Kanban, press **New goal** and write your brief.

On Linux, run `sh "Set up VMs.sh"` once. It says what to install. Then `npm start`, and `node src/cli.ts open` prints the link to your page. `node src/cli.ts service on` starts the board with the PC.

To update, press the button under **Settings, Version**, or run `node src/cli.ts update`. [What is new](CHANGELOG.md)

The [guide](docs/guide/index.md) explains each step, with pictures. Only want to look around? `npm run demo` shows a board with an invented team, without VMs or keys.

## What it does not protect you from

Agents write and run code without asking. Their VMs keep that away from your PC, but an agent can read the keys that you give its VM, and can reach the internet. Give it a GitHub token for one repository only. Read [SECURITY.md](SECURITY.md) first.

## Take part

See [CONTRIBUTING.md](CONTRIBUTING.md). There is a short [contributor agreement](CLA.md).

## Licence

Copyright 2026 NotoriousPyro. Under the [Elastic License 2.0](LICENSE): you may use, change and share it for free, also at work. You may not offer it to others as a hosted or managed service.
