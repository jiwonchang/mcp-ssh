# mcp-ssh

MCP server (TypeScript, stdio transport) that gives AI agents SSH access to configured hosts. Public repository: https://github.com/jiwonchang/mcp-ssh

## Commands

- `npm run typecheck` type-checks `src/` and `test/`.
- `npm run build` compiles `src/` to `dist/`.
- `npm test` builds, then runs every test with Vitest. The end-to-end test launches `dist/index.js`, so it needs the build.
- `npx vitest run test/unit.test.ts` runs one file (no build needed for unit and integration tests).
- `npm run check:private` scans every tracked file for private data.

There is no linter or formatter configured. Follow `.editorconfig` and the style of the surrounding code.

## Layout

- `src/index.ts` is the entry point: loads config, wires the pool and server, handles shutdown.
- `src/server.ts` registers the MCP tools and formats their results.
- `src/config.ts` holds the host registry schema (zod) and loader.
- `src/output.ts` is the bounded output buffer.
- `src/ssh/pool.ts` manages connections, jump hosts, authentication and host key policy.
- `src/ssh/target.ts` combines a host entry with the OpenSSH client configuration into what the pool connects to; `src/ssh/sshconfig.ts` reads that configuration.
- `src/ssh/hostkey.ts` computes fingerprints and matches `known_hosts`.
- `src/ssh/exec.ts` runs commands; `src/ssh/sftp.ts` does single-file operations; `src/ssh/transfer.ts` copies files and trees inside one tool call.
- `src/jobs/engine.ts` is the background transfer: it reconnects, continues partly copied files and isolates per-file failures. `src/jobs/store.ts` keeps each job's state as a JSON file. `src/worker.ts` is the separate process the server starts to run one job.
- Tools reach a host through `pool.use(name, work)`, which drops the connection when the work throws a `StallError`.
- `test/helpers/sshServer.ts` is an in-process SSH server, with an SFTP subsystem over a temporary directory, used by the integration and end-to-end tests.

## Rules

- **stdout is the MCP protocol channel.** Never write to it (`console.log` included). Diagnostics go to stderr.
- **Secrets never reach the model.** Tool input, tool output and error messages must not contain passwords, passphrases or key material. Config stays strict (`z.strictObject`) so secrets cannot be stored in it.
- **Host key checking is not optional.** Do not add a way for a tool call to accept or skip a host key. The OpenSSH client configuration must not be able to relax it either: only the settings listed in `src/ssh/sshconfig.ts` are read.
- **Only configured host names are reachable.** `ConnectionPool.get` refuses anything that is not a key of the host registry, which keeps `ProxyJump` hops out of reach of a tool call.
- Tool failures are returned as `isError` results with a message the model can act on, not thrown.
- A request made on a connection that has already closed is never answered. Background transfer work is therefore raced against `Link.lost` in `src/jobs/engine.ts`; keep that when adding steps.
- **No tool call may wait forever.** Every request to a host goes through `call` or `callWithProgress` in `src/ssh/sftp.ts` (which time out), or through `exec` (which has its own timeout).
- The MCP SDK is v2 (`@modelcontextprotocol/server`, not the v1 `@modelcontextprotocol/sdk`). Check its type definitions in `node_modules` before using an API from memory.
- Imports use `.js` extensions (NodeNext) and `import type` for types (`verbatimModuleSyntax`).
- New behaviour needs a test. Prefer extending the in-process SSH server over mocking `ssh2`.

## Changelog, versioning and Git

- Record every user-visible change under `Unreleased` in `Docs/Changelog.md`.
- Versioning and release steps: `Docs/Conventions/Versioning.md`. Branching and PRs: `Docs/Conventions/DevelopmentWorkflow.md`.
- This repository is public. Never commit a real `hosts.json`, hostnames, fingerprints of real machines, `.env` files or `.mcp.json`.
- **Hard rule: every commit is scanned for private data, and nothing is pushed unscanned.** The hooks in `.githooks/` run `scripts/check-private.mjs` on the staged changes and the commit message. Before the first commit in a clone, confirm `git config core.hooksPath` prints `.githooks` (`npm install` sets it). Never bypass the scan (`--no-verify`, unsetting `core.hooksPath`, editing the rules to get a commit through). If it reports a finding, remove the data; if you believe the finding is wrong, stop and ask the user.
- When a new private value comes up (an address, machine name, account name, key fingerprint), add it to the untracked `.private-patterns` file so the scan knows it.
- Commit, push, open or merge PRs, tag and publish releases only when the user asks for that step.
