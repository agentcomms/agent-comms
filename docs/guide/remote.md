---
title: Phone and other PCs
---

You can open your board from your phone or another computer. It goes over [Tailscale](https://tailscale.com), a private network between your own devices, which is free for personal use. The board itself still listens on its own PC only, and nothing is open to the internet.

## Turn it on

1. Install Tailscale on the PC of the board and on your phone, and sign in with the same account on both.
2. On the PC, run the command that **Settings, Phone and other PCs** shows, such as `tailscale serve --bg 47600`. The first time, Tailscale may ask you to allow HTTPS for your network.
3. Paste the address that it prints, such as `https://my-pc.tail1234.ts.net`, and press **Turn on**.
4. Press **Add a device**, and scan the code with the camera of your phone. On another computer, open the address and type the code.

A code works once, for 5 minutes, and is gone after 5 wrong tries.

## What a device can do

Nearly everything that you can do on the PC. These work only on the PC itself:

- adding and removing devices, and changing remote access
- signing agents out of their programs, or in with another account
- shutting the board down, because you could not start it again from the phone

**Playtest it** works too. What the agents built runs apart from the board there: it cannot use your login, and it does not keep what you save in it.

## Keep it safe

- If you lose a phone, press **Remove** beside it. It is signed out at once.
- A device that was not used for 60 days has to sign in again.
- Do not use Tailscale Funnel. That puts an address on the open internet. The board refuses those calls.
- Your PC has to be on and awake.

To end it, press **Turn off**, and run `tailscale serve reset` on the PC. That command also ends other things that you share with Tailscale Serve.
