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
| `main.ts` | `main.rs` | without agents and VMs |
| `mcp.ts`, `secret.ts`, `usage.ts` | the same names | yes |
| `server.ts` | `server.rs` | yes |
| `vm-design.ts`, `vm-keys.ts` | `vm_design.rs`, `vm_keys.rs` | yes |
| `vm-keeper.ts` | `vm_keeper.rs` | yes, but nothing starts it yet |
| `waker.ts` | `waker.rs` | yes, but nothing starts it yet |
| `fetch`, `execFile`, `setTimeout` of Node | `http.rs`, `exec.rs`, `timer.rs` | |
| `agents.ts`, `acp.ts`, `claude.ts`, `codex.ts`, `program.ts`, `programs.ts`, `hold.ts`, `sign-in.ts` | | no: `server.rs`, `usage.rs` and `waker.rs` have traits for what they need of them |
| `vms.ts`, `machines.ts`, `hyperv.ts`, `kvm.ts`, `base-disk.ts`, `viewer.ts` | | no |
| `look.ts` | `look.rs` | only the counting of looks |
| `look.ts`, `mcp-check.ts` | | no: they run in a VM, and `look.ts` uses Playwright, which needs Node |

The tests are in `tests/`, one file for each file in `../test`. Those of the page (`commands`, `faces`, `layout`, `markdown`) test `../web`, which stays as it is.

## What differs

- There is one program. `agent-comms start` runs the board, everything else is a command for it. The few sentences that named `npm start` or `node src/cli.ts` name it instead.
- Without `AGENT_COMMS_HOME`, the folder `data` beside the program holds the database.
- A body that is no JSON gets another text than the one V8 writes.
- Two calls with values of a wrong kind: `reports_to: []` means nobody instead of being refused, and an MCP text of `-1` is read instead of ending in an internal error.
- The tags of the parts of the state are SHA-256 instead of SHA-1. The page only sends them back.
- `programs.*.ways` is empty in the state until `programs.ts` is ported, so nobody can sign in to a program yet.
- The terminal of a sign-in notices within some seconds that its page is gone, instead of at once.
- Ctrl+C ends it at once, without the wait of `main.ts` for the agents, because it runs none.

## Work on it

    cargo test

It needs Rust 1.95 and a C compiler for SQLite. To send the same calls to this program and to the one in Node, on copies of one invented database, and compare every answer and both databases:

    cargo build
    node compare/compare.ts 1 2500 10
