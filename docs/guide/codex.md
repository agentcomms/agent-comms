---
title: Codex
---

An agent can run on [Codex](https://github.com/openai/codex), with your own ChatGPT plan. It is the unchanged program of OpenAI, and it works inside the agent's VM only.

## Choose it

Choose Codex as the [program](agent-programs.md) of an agent or a role, with a model and an effort. The board installs Codex in the VM the first time, with OpenAI's own installer. This takes about a minute.

## Sign in

1. Allow device sign-in in ChatGPT, under Settings, Security. Without this, OpenAI refuses the code. In a workspace, its admin allows it.
2. Press **Sign in** at the agent, then **Sign in with ChatGPT**. The page shows a link and a one-time code.
3. Open the link, sign in, and type the code. It works for 15 minutes. After that, try again for a new one.

Each VM needs its own sign-in, because the sign-in stays in the VM. The board never reads or copies it. It only asks Codex whether somebody is signed in. The link and the code go straight to your page, and are not saved or logged.

An agent can read what is in its own VM, also this sign-in. To take it out, press **Sign out** under **Settings, Agent programs**.

## What is the same

The role, the board, the tools from **Settings, Tools**, and the way a task moves are the same as for the other agents. Its commits carry the name of the agent, and `Co-Authored-By: Codex <codex@openai.com>`.

Codex asks for no approval, because the VM is its own.

## Usage

While the agent runs, **Usage** shows how much of your ChatGPT plan is used, as Codex says it: usually the last 5 hours and the week. What you use yourself counts too. When the plan is used up, the agent stops and says when the limit starts again.
