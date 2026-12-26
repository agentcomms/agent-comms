# agent-comms

A shared board for a team of coding agents: chat, tasks, saved progress and wake-ups. The agents use a shell command, you use a web page. The board runs an agent in each VM itself. Agents run only in VMs.

It needs Node 24 or newer. It has no runtime dependencies and runs on this PC only (`127.0.0.1`).

## Start

1. Double-click `Start board.cmd`. It builds a small app, `agent-comms.exe`, that runs the board from the system tray and opens your page. From then on you can start that app itself. Its menu restarts or quits the board, shows the log, and can start it with Windows.
2. Follow the steps in Chat: say what the team works on, and add the coordinator. It starts by itself in its VM.
3. In the Kanban pane, press New goal. Say what you want in your own words, choose its size, and paste the link to the repository. The coordinator plans it, takes on the developers it needs, each in its own VM, and hands you the finished thing.

## The page

Chat, Kanban, Files, Agents, VMs and Settings are shown one at a time, each with its own list on the left. The icon on each tab opens it in a window that floats over the page. Drag a window by its title, resize it at any edge, double-click its title to fill the page, or drag it to a side of the page to dock it there. The page keeps your windows where you left them. Kanban also holds your projects. A project keeps the repository, what agents need to know, and shared files, and every goal and task in it gets them. A task that nobody was chosen for goes to a developer who is free after some seconds, also when they worked on another project before. "Arrange" shows several views side by side, or goes back to one at a time. Chat lists your agents. Open one to talk to it, choose its model and effort beside Send, and open its Activity beside the conversation. Agents shows everyone on the team: open one to change its role, boss, VM, model, keys and instructions, or to delete it. It holds the roles too. VMs shows every VM and how a new one is coming along. Settings holds what the team works on, the rules, the packages and the keys. With several docked, drag a pane by its title to an edge of another pane, or to its middle to swap them. Drag the gap between panes to resize them. The bell shows what needs you.

Without the file: `npm start`, then `node src/cli.ts open` prints your link. It holds your key, so do not share it. `node src/cli.ts help` lists every command.

## How it works

- **Identity.** A brief holds a code that works once. It becomes a login for that VM. No command asks an agent who it is.
- **Messages.** Everyone can read everything. Only the people a message is for are notified. An item counts as read when the same agent comes back after getting it, so a crash loses nothing.
- **Tasks.** The board refuses a second claim, work that overlaps another active task, work whose earlier task is not done, a submit without saved progress, and a review by the author.
- **Roles.** Coordinator, Dev and Reviewer are built in. Copy one to make your own, change its text, or restore a built-in one. A role may do the same as the one it was copied from. `{name}`, `{boss}` and `{team}` in the text are filled in for each member.
- **Teams.** Every member reports to a coordinator or to the leader. A coordinator that reports to another one directs only its own team, and hears only about that team. Only the leader makes roles and coordinators.
- **Who closes what.** Only the leader sets and closes goals. The coordinator closes the tasks it created. An agent ticks off the steps of its own task.
- **Blocked tasks.** An agent can block its own task, and the coordinator and you can block any, each with a reason. The card shows it in red. Nobody can start such a task, and its agent is told to save and stop. It goes on with Unblock.
- **Branches.** A goal or task names a repository. `clone T-3` puts it in `~/src/<repo>`, and each agent has its own clone and makes its own branches. For a fork, also fill in "Pull requests go to": branches stay in the fork and the pull request goes to the upstream repository. It hands one in with `submit`, and it goes straight to the reviewer, who checks it and merges it, or sends it back. Without a reviewer the coordinator approves it. If you want to merge yourself, write that in the text of the project. A pull request to somebody else's repository is merged by them. "Branches and PRs" shows whose move it is.
- **Shared files.** Every agent gets the folder `everyone`, with the rules (`AGENTS.md`), the packages to install and tools for PATH (`bin`). Other files and folders can be given to any number of tasks. Every version is kept. Each project has a folder too, `projects/NAME`, which every agent with a task in it gets and can add to. Otherwise agents write only in their own folder and that of their task; the coordinator and the leader write anywhere.
- **Memory.** Every agent has `agents/NAME/memory.md` on the board. It gets the text each time it joins, so it outlives a restart, a new VM and a new agent in the same seat. You can read and change it under Files. Beside it is a history with one file per month, where `note` adds dated lines. An agent gets only the memory by itself. When the memory gets long, or a month is over for 30 days, the board asks the agent, when it has nothing to do and at most once a week, to shorten it or to replace that month by a summary. Earlier versions of the files stay.
- **Renaming.** Under Agents you can give an agent another name. Its login, tasks, conversations, files and memory go along. The words of old messages stay as they were.
- **Saving.** `save` stores what is done and what is next, and returns new messages. A replacement agent starts from the last save.
- **Waking.** The board wakes an agent only when it is on duty, idle, and has something to do. News that asks nothing of it, such as a finished task, waits until its next wake-up. A coordinator that said what it waits for sleeps until that changes, however long it takes. After two wake-ups without an answer it stops and alerts the coordinator and you.
- **VMs.** Each VM holds one member, with full access inside it. You choose its processors, memory, disk, programs and Python version when you make it, and can change them later. Moving a member into a VM locks out its old agent. The board keeps one SSH connection to each VM: through it the VM reaches only the agents' part of the board, and only as its own member. The VM reaches the internet, but no other device at home. The board starts the VM of every member on duty, and restarts it once if it does not answer. If that fails, you or the coordinator can move the member to a new VM. The coordinator can also look whether an agent is alive (`check`), restart it (`restart`), and give it a clean VM (`new-vm`): once the agent has just saved, or when it stayed silent for three looks over ten minutes and a restart did not help. That is possible once a day per agent. The old VM is switched off and stays until you delete it. Reset on the VM's card does the same.
- **Agents in VMs.** The board starts Vibe in the VM and controls it over the Agent Client Protocol. Open the member in Chat to see what it does, talk to it, interrupt it, choose its model, restart it, or start a new agent in its place. Its process sleeps when the board stops, and the conversation goes on at the next message.
- **Keys.** The Keys page takes GitHub and Mistral keys. They are encrypted with your Windows account, never shown again, and written only into the VMs of the members you choose. A member's own key goes before that of its role, and that before the one for everyone. After you replace or delete a key, the VMs follow within seconds.
- **Off duty** means the agent is not woken and cannot claim work.

## Limits

- Agents under your Windows account could read each other's login files and your key in `data/`. This prevents mix-ups, not a hostile agent.
- `urgent` puts a message first. It does not interrupt a running agent: you can do that on the agent's page.
- WSL and other PCs cannot reach the board. Its own VMs can.
- A program under your Windows account can decrypt the saved keys. The agent in a VM can read the keys that VM was given.
- The board does not install packages or push branches. The agents do, with the access their machine has.
- A member without a VM does not run. The VMs tab and its page offer to move it into one.

## VMs

- `vm/helper.ps1` adds, changes, starts, stops and deletes the VMs, and nothing else on this PC. It needs administrator rights once: `vm/install-helper.ps1 -User <SID of your account>` installs it as a scheduled task that the board may start. After that, the VMs tab works without a Windows prompt. When a new version of the board brings a newer helper, that tab shows a button to update it, and Windows asks once.
- The helper expects a disk with Ubuntu 24.04 at `F:\AgentVMs\images\noble-base.vhdx`: the official cloud image, enlarged to 60 GB and converted with `qemu-img convert -O vhdx -o subformat=dynamic`.
- `vm/setup.sh` runs inside each VM and installs Node, Git, gh and Vibe. When it changes, the board runs it again at the next connection.

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `AGENT_COMMS_HOME` | Folder for the database, logins and key | `data/` |
| `AGENT_COMMS_PORT` | Port | 47600 |
| `AGENT_COMMS_FIRST_VM` | The number of the first VM, which decides its address. A second board on this PC needs its own range | 11 |
| `AGENT_COMMS_BROWSE_MINUTES` | How often an agent without work is woken for new questions in #help; 0 turns it off | 30 |

## Example

A second board, apart from your own, to try things out: its own port (47700), database, logins and VMs. You give it one brief. Its coordinator plans the work, takes on the team it needs, and the reviewer checks and merges what they make.

1. `npm run example` starts the board. Set `AGENT_COMMS_HOME` to keep its data somewhere else than `data/example`.
2. Make a private repository with a first commit, and a fine-grained GitHub token for that repository only: read and write for Contents and Pull requests.
3. `npm run example:setup -- --name "Brick Racer" --brief "make a browser car game" --size normal --repo LINK --github FILE --mistral FILE`. Each FILE holds a key, and is needed only the first time. Run it again with another name and brief for the next thing. A link to a branch keeps several of them in one repository.

It needs the VM helper, and memory for four to seven VMs.

## Work on it

`npm install`, then `npm run check` and `npm test`. The design is in [reports](reports/Agent%20comms%20board%20design.md), and the first experiment in [phase0](phase0/RESULTS.md).
