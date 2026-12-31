---
title: Keys
---

![Keys](images/keys.png)

Under **Settings, Keys** you paste a key once and choose who gets it: everyone, a role, or one agent. The board encrypts it with your Windows account (on Linux with a key file that only you can read), and never shows it again.

A GitHub key stays with the board. The agents you chose use GitHub [through the board](how-a-task-moves.md#what-the-agents-may-write-on-github), and never see the key. A Mistral key is written into the VMs of those you chose, and an agent can read it there.

## Mistral

For agents that run on Mistral Vibe. Those on Claude Code or Codex need no key: you [sign in](agent-programs.md) instead. To use your Mistral plan, make the key at [chat.mistral.ai](https://chat.mistral.ai) under Code, Extensions, Vibe CLI. A key from the API console also works, and you pay for each call.

## GitHub

Make a [fine-grained token](https://github.com/settings/personal-access-tokens/new):

- **Repository access**: only the repository that the team works in
- **Permissions**: Contents, read and write. Pull requests, read and write
- **Expiration**: as short as is practical

One key is often not enough. A fine-grained token works in the repositories of one owner, and usually not for pull requests to other people. A [classic token](https://github.com/settings/tokens) does that, but reaches everything you can. So make both, and choose under **GitHub key by repository** where each one counts:

- your own account or repository: the fine-grained token
- the owner you send pull requests to: the classic token

This goes before the key of a role or an agent, so nothing changes when an agent gets another role. Anywhere else, the key of the agent counts.

Add **Workflows** only if the team must change GitHub Actions, and **Pages** or **Administration** only if it must publish a website or make repositories.

Until version 0.2.0 the key was in the VMs. After you update, make a new key and delete the old one on GitHub.

The commits carry the name of the agent, and the merge your GitHub account.
