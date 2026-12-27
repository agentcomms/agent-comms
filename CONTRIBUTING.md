# Contributing

Bug reports and ideas are welcome as [issues](../../issues). For a larger change, open an issue first, so that nobody works for nothing.

## Set up

You need Node 24 or newer. There is no build.

```sh
npm install
npm run check
npm test
```

The tests need no VMs, no agents and no keys. To try the page by itself, run `npm start` and open the link that `node src/cli.ts open` prints. To see agents work, you need Windows with Hyper-V or Linux with KVM: see the [guide](docs/guide/index.md). The guide and the website are in `docs/`.

## Rules of the code

[AGENTS.md](AGENTS.md) has them, for people and agents alike. The most important ones:

- Every rule of the board is in `src/board.ts`, with a test.
- No runtime dependencies.
- When agents make a mistake, let the board refuse it or say it at that moment, instead of adding an instruction for all of them.

## Pull requests

- One change per pull request. Say what changes for the person who uses it, and how you checked it.
- `npm run check` and `npm test` must pass.
- The first time, a comment asks you to sign the [contributor agreement](CLA.md). You keep the copyright in your work. The agreement lets the owner of the project also offer it under other licences.

## Releases

Boards offer an update when a release on GitHub is newer than their version, and download the program from it.

1. Write what changes for the person who uses it at the top of [CHANGELOG.md](CHANGELOG.md), and put the same version into `rust/Cargo.toml`, `rust/Cargo.lock`, `package.json` and `package-lock.json`.
2. When that is on `main`, push a tag such as `v0.2.0` there. GitHub builds the programs and puts them in a draft release. Give it that part of CHANGELOG.md as its text, and publish it. The page shows the text as what is new.

A draft or a pre-release is offered to nobody.

## Licence

agent-comms is under the [Elastic License 2.0](LICENSE).
