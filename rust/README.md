# agent-comms in Rust

One program without Node, for the same database and the same page. It is not complete, so the TypeScript in `../src` is still what runs, and it is the specification: when both differ, this one is wrong.

It matches `../src` at commit `dd84a25`. To see what is new since: `git diff dd84a25 -- src test`. Change the commit here after porting that.

## Rules

- Each TypeScript file has one module, with the same names in the same order. `openSeat` is `open_seat`.
- What an agent or the page reads keeps its exact words, because agents act on them.
- Input and answers are JSON values, as in the TypeScript. `src/js.rs` holds what JavaScript does by itself, such as `String(undefined)`.
- No unsafe code, no async, and few crates.
- A test has the name of the TypeScript test, with `_` for each space.

## What goes where

| TypeScript | Rust | Ported |
| --- | --- | --- |
| `board.ts`, `test/board.test.ts` | `board.rs`, `tests/board.rs` | yes |
| `brief.ts` | `brief.rs` | yes |
| `db.ts` | `db.rs` | yes |
| `error.ts` | `error.rs` | yes |
| `files.ts`, `paths.ts` | `files.rs`, `paths.rs` | yes |
| `github.ts`, `picture.ts` | `github.rs`, `picture.rs` | yes |
| `leaks.ts` | `leaks.rs` | yes |
| `repo.ts` | `repo.rs` | yes |
| `roles.ts` | `roles.rs` | yes |
| `vm-design.ts`, `vm-keys.ts` | `vm_design.rs`, `vm_keys.rs` | yes |
| `waker.ts` | `waker.rs` | yes |
| `fetch`, `execFile` of Node | `http.rs`, `exec.rs` | |
| everything else | | no |

## Work on it

    cargo test

It needs a C compiler for SQLite, and Node for the tests that compare both programs.
