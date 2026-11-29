# mcp-ssh

MCP server (TypeScript, stdio transport) that gives AI agents SSH access to configured hosts. Public repository: https://github.com/jiwonchang/mcp-ssh

## Commands

- `npm run typecheck` type-checks `src/` and `test/`.
- `npm run build` compiles `src/` to `dist/`.
- `npm test` builds, then runs every test with Vitest. The end-to-end test launches `dist/index.js`, so it needs the build.
- `npx vitest run test/unit.test.ts` runs one file (no build needed for unit and integration tests).

There is no linter or formatter configured. Follow `.editorconfig` and the style of the surrounding code.

## Layout

- `src/index.ts` is the entry point: loads config, wires the pool and server, handles shutdown.
- `src/server.ts` registers the MCP tools and formats their results.
- `src/config.ts` holds the host registry schema (zod) and loader.
- `src/output.ts` is the bounded output buffer.
- `src/ssh/pool.ts` manages connections, authentication and host key policy.
- `src/ssh/hostkey.ts` computes fingerprints and matches `known_hosts`.
- `src/ssh/exec.ts` runs commands; `src/ssh/sftp.ts` does file operations.
- `test/helpers/sshServer.ts` is an in-process SSH server used by the integration and end-to-end tests. It has no SFTP subsystem, so `sftp.ts` is untested.

## Rules

- **stdout is the MCP protocol channel.** Never write to it (`console.log` included). Diagnostics go to stderr.
- **Secrets never reach the model.** Tool input, tool output and error messages must not contain passwords, passphrases or key material. Config stays strict (`z.strictObject`) so secrets cannot be stored in it.
- **Host key checking is not optional.** Do not add a way for a tool call to accept or skip a host key.
- Tool failures are returned as `isError` results with a message the model can act on, not thrown.
- The MCP SDK is v2 (`@modelcontextprotocol/server`, not the v1 `@modelcontextprotocol/sdk`). Check its type definitions in `node_modules` before using an API from memory.
- Imports use `.js` extensions (NodeNext) and `import type` for types (`verbatimModuleSyntax`).
- New behaviour needs a test. Prefer extending the in-process SSH server over mocking `ssh2`.

## Changelog, versioning and Git

- Record every user-visible change under `Unreleased` in `Docs/Changelog.md`.
- Versioning and release steps: `Docs/Conventions/Versioning.md`. Branching and PRs: `Docs/Conventions/DevelopmentWorkflow.md`.
- This repository is public. Never commit a real `hosts.json`, hostnames, fingerprints of real machines, `.env` files or `.mcp.json`.
- Commit, push, open or merge PRs, tag and publish releases only when the user asks for that step.
