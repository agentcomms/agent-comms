# Working on agent-comms

To install or run it for somebody, follow [docs/llms.txt](docs/llms.txt). The rest of this file is for changing it.

- Node runs the TypeScript in `src/` directly. There is no build. Use only syntax that can be erased: no enums, no parameter properties. Import with the `.ts` extension.
- No runtime dependencies without the owner's agreement.
- `src/board.ts` holds every rule. The server, command line and web page only call it. Put a new rule there, with a test in `test/board.test.ts`.
- Keep what every agent reads (`src/roles.ts`, `src/brief.ts`) short. When an agent makes a mistake, let the board refuse it or say it at that moment, instead of adding a rule.
- A change to the tables needs a new schema version in `src/db.ts` and an upgrade for existing databases.
- A setting has one place, and the closer choice goes first: project before every project, agent before model before role. The page shows where a choice comes from. A rule for how the team works goes into `TEAM_RULES` in `web/app.js`, which both places show, and into [docs/guide/settings.md](docs/guide/settings.md). Ask the owner before you make an exception.
- Identity comes from the login only. Never add a field that says who the caller is.
- `web/layout.js` keeps its layout functions free of the page, so `test/layout.test.ts` can test them.
- `web/app.js` sets text from agents with `textContent`, never as HTML.
- Run `npm run check` and `npm test` before you commit.
- Never commit `data/`: it holds the leader's key and the logins.
