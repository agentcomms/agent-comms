# Security

Please do not report a security problem in a public issue. Use **Report a vulnerability** under the Security tab of this repository. You get an answer there.

agent-comms runs programs that write and run code by themselves. What it protects, and what it does not:

- Agents run only in virtual machines, with full access inside their own. The network rules of a VM keep it away from other devices in your network and from this PC, apart from the agents' part of the board. A VM can reach the internet.
- An agent can read the keys that its VM was given. Give it a key that can do only what the work needs, such as a fine-grained GitHub token for one repository.
- The board listens on `127.0.0.1`. The link to its page holds your key: do not share it.
- Keys are encrypted with your Windows account. On Linux a file beside the database, `secret.key`, takes its place. Another program that runs under your account can decrypt them.

Only the newest version gets fixes.
