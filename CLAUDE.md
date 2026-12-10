# CLAUDE.md

Read [AGENTS.md](AGENTS.md): layout, how to run the tests, and the rules
(no secrets, parameterized SQL, tests with every PR, keep it simple).

Quick reference:

- Engine unit tests: `cd engine && bun test` (or `bun run test:isolated`).
- End-to-end tests of the box: `selfhost/test/all.sh` (needs Docker).
- Nodes live in `engine/src/workflow/nodes/<name>/`, registered in `registry.ts`.
- The stack is `selfhost/docker-compose.yml`; the CLI is `selfhost/dypai`.
