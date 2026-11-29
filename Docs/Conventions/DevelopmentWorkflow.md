# Development workflow

mcp-ssh uses lightweight GitHub Flow. `main` is always in a working state: it type-checks, builds and passes tests.

## Branches

| Branch | Use |
|---|---|
| `feature/<slug>` | New capability. |
| `fix/<slug>` | Bug fix. |
| `experiment/<slug>` | Exploration that may be thrown away. Never merged if abandoned. |
| `release/<version>` | Version bump and changelog for a release. |

Branches are short-lived and are deleted after merging.

## Pull requests

- One concern per PR. Squash merge.
- CI (`.github/workflows/ci.yml`) must pass: type-check and tests on Linux, Windows and macOS.
- The description states what changed, how it was checked, and what is not covered.
- Call out explicitly any change to: the config schema, tool names or inputs, host key verification, authentication, or what tool output can contain. These are the security-sensitive surfaces.

## Changelog

Every user-visible change adds a line under `Unreleased` in `Docs/Changelog.md`, in the same PR, under `Added`, `Changed`, `Fixed`, `Removed`, `Deprecated` or `Security`. Describe the outcome for a user, not the commit.

## Private data

This repository is public, so every commit is scanned before it is recorded. This is a hard rule with no exceptions.

- `npm install` points Git at the hooks in `.githooks/` (through `scripts/prepare.mjs`). They run `scripts/check-private.mjs` on the staged changes and on the commit message, and refuse the commit if anything is found.
- Built-in rules catch private network addresses, SSH key fingerprints and key material, access tokens, home directory paths, Windows machine names, email addresses, and files such as `hosts.json`, `.env` and key files.
- Values specific to your own machines go in `.private-patterns` at the repository root, one per line. That file is ignored by Git and is never committed.
- CI runs the built-in rules over every tracked file (`npm run check:private`).
- Do not bypass the hooks with `--no-verify`. A placeholder that only looks private can be marked by ending its line with `private-scan: allow`.

## Commits

Short imperative subject in sentence case, no trailing period (`Add background job tools`). Explain the reason in the body when it is not obvious.

## Releases

Follow the checklist in [Versioning](Versioning.md).
