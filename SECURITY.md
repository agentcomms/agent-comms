# Security

Please do not report a security problem in a public issue. Use **Report a vulnerability** under the Security tab of this repository. You get an answer there.

agent-comms runs programs that write and run code by themselves. What it protects, and what it does not:

- Agents run only in virtual machines, with full access inside their own. The network rules of a VM keep it away from other devices in your network and from this PC, apart from the agents' part of the board. A VM can reach the internet.
- A GitHub key stays with the board, which passes on only what agents may do there. An agent can read everything that the key can read. So still use a fine-grained token for one repository, and protect its main branch.
- An agent can read the Mistral key and the logins that its VM was given.
- The board listens on `127.0.0.1`. The link to its page holds your key: do not share it.
- [Remote access](docs/guide/remote.md) is off until you turn it on. It works only through Tailscale Serve, and each device has a login of its own that you can remove. A device that is signed in can do nearly everything that you can, so lock your phone. Calls through Tailscale Funnel, from the open internet, are refused.
- Keys are encrypted with your Windows account. On Linux a file beside the database, `secret.key`, takes its place. Another program that runs under your account can decrypt them.

Only the newest version gets fixes.
