# agent-comms in Rust

One program without Node, for the same database and the same page. It is not complete, so the TypeScript in `../src` is still what runs, and it is the specification: when both differ, this one is wrong.

It matches `../src` at commit `09b9b18`. To see what is new since: `git diff 09b9b18 -- src test`. Change the commit here after porting that.

## Rules

- Each TypeScript file has one module, with the same names in the same order. `openSeat` is `open_seat`.
- What an agent or the page reads keeps its exact words, because agents act on them.
- Input and answers are JSON values, as in the TypeScript. `src/js.rs` holds what JavaScript does by itself, such as `String(undefined)`.
- No unsafe code, no async, and few crates.
- A test has the name of the TypeScript test, with `_` for each space.

## What goes where

| TypeScript | Rust | Ported |
| --- | --- | --- |
| `board.ts` | `board.rs` | yes |
| `brief.ts`, `roles.ts` | `brief.rs`, `roles.rs` | yes |
| `changes.ts` | `changes.rs` | yes |
| `cli.ts` | `cli.rs`, `help.txt` | yes |
| `db.ts` | `db.rs` | yes |
| `error.ts`, `files.ts`, `home.ts`, `paths.ts`, `sync.ts` | the same names | yes |
| `github.ts`, `watcher.ts`, `picture.ts` | the same names | yes |
| `leaks.ts`, `repo.ts`, `results.ts` | the same names | yes |
| `main.ts` | `main.rs` | yes |
| `mcp.ts`, `secret.ts`, `usage.ts` | the same names | yes |
| `server.ts` | `server.rs` | yes |
| `vm-design.ts`, `vm-keys.ts` | `vm_design.rs`, `vm_keys.rs` | yes |
| `vm-keeper.ts` | `vm_keeper.rs` | yes |
| `vms.ts`, `machines.ts`, `hyperv.ts`, `kvm.ts` | the same names | yes |
| `viewer.ts`, `sign-in.ts` | `viewer.rs`, `sign_in.rs` | yes |
| `base-disk.ts`, `mcp-check.ts` | `base_disk.rs`, `mcp_check.rs` | yes |
| `waker.ts` | `waker.rs` | yes |
| `fetch`, `execFile`, `setTimeout` of Node | `http.rs`, `exec.rs`, `timer.rs` | |
| `agents.ts`, `acp.ts`, `claude.ts`, `codex.ts`, `program.ts`, `programs.ts`, `hold.ts` | the same names | yes |
| `release.ts`, `launch.ts`, `service.ts` | the same names | yes |
| `look.ts` | `look.rs` | only the counting of looks: the rest runs in a VM and uses Playwright, which needs Node |

The tests are in `tests/`, one file for each file in `../test`. Those of the page (`commands`, `faces`, `layout`, `markdown`) test `../web`, which stays as it is.

## What differs

- There is one program. `agent-comms start` runs the board, everything else is a command for it. The few sentences that named `npm start` or `node src/cli.ts` name it instead.
- A start is paused until the leader continues. `start --autostart` is not. A restart, also for an update, leaves that as it was. While work is paused, the board starts no VM. One that the leader shut down, or that was off when work went on, stays off, and its members are off duty until the leader starts it.
- The leader can pause one goal (`pause`, `resume`). It has the status `blocked` meanwhile, so the tables are the same.
- The leader chooses who may change roles, for the board (`role_rule`) and for a project, which goes first.
- The leader can open the board from other devices through Tailscale Serve (`remote_set`, `device_code`, `device_login`, `device_delete`). Each has a login of its own. A call that a proxy forwarded is never taken for one from this PC, whatever its host says.
- What others write on GitHub waits for the leader, and so does every answer of an agent (`outside.rs`, `news_round` in `watcher.rs`, `hear`, `want_reply` and `decide_request` in `board.rs`). Only here.
- No GitHub key goes into a VM. `git` and `gh` there lead to the board (`gh.rs`, `vm_keys.rs`), which adds the key and decides what may be written (`door.rs`). Only here.
- Without `AGENT_COMMS_HOME`, the folder `data` beside the program holds the database.
- A body that is no JSON gets another text than the one V8 writes.
- Two calls with values of a wrong kind: `reports_to: []` means nobody instead of being refused, and an MCP text of `-1` is read instead of ending in an internal error.
- The tags of the parts of the state are SHA-256 instead of SHA-1. The page only sends them back.
- The `board` command in a VM is this program too, built for Linux, at `/opt/agent-comms/agent-comms`. Of the TypeScript only `look.ts` is copied there. The mark of `vm/setup.sh` in the VM gets `-rust` at its end, so the board in TypeScript puts its own command back when it gets that VM again.
- The scripts of `vm/` are a part of the program. Only the update of the Windows helper writes them out, into `helper` in the folder of the database.
- The helper of Windows counts as old when it cannot be read, a VM of KVM is not changed when its number or the size of its disk cannot be read, and the cards of the PC are looked for before a second 3D machine is refused for the last time.
- `Set up VMs.cmd`, `Set up VMs.sh` and the tray app use this program when it is in the folder `bin`, and Node otherwise.
- The terminal of a sign-in notices within some seconds that its page is gone, instead of at once.
- Ctrl+C ends the board at once. The agents go on in their VMs until it is back, or until they have been alone for 15 minutes.
- An update downloads this program from the release on GitHub and checks its sum, instead of using Git. It does not wait for the agents. `stop --restart` only starts the board again.
- The program of each agent runs under a holder in its VM (`hold.rs`), so a restart or an update of the board does not stop it.
- Commands of an agent wait while the board restarts. When it is away for longer, they say so in calm words, and `save`, `submit` and the like are kept and run once when it is back.
- The VMs page shows what the VMs and everything else take of this PC (`host_load.rs`, `web/load.js`). The TypeScript board answers nothing there.

## The program for the VMs

    bash build-linux.sh

It builds `target/release/agent-comms-linux`, one file for any Linux on x86_64. In Git Bash on Windows it does that in WSL. It needs `musl-tools`, or else clang on Ubuntu or Debian, where it fetches the headers of musl without root. A board looks for the file `agent-comms-linux` beside its own program, or where `AGENT_COMMS_LINUX_PROGRAM` says. When it is missing, the note of each VM says so.

## Work on it

    cargo test

It needs Rust 1.95 and a C compiler for SQLite. To send the same calls to this program and to the one in Node, on copies of one invented database, and compare every answer and both databases:

    cargo build
    node compare/compare.ts 1 2500 10
