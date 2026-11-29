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
- CI (`.github/workflows/ci.yml`) must pass: type-check and tests on Linux and Windows.
- The description states what changed, how it was checked, and what is not covered.
- Call out explicitly any change to: the config schema, tool names or inputs, host key verification, authentication, or what tool output can contain. These are the security-sensitive surfaces.

## Changelog

Every user-visible change adds a line under `Unreleased` in `Docs/Changelog.md`, in the same PR, under `Added`, `Changed`, `Fixed`, `Removed`, `Deprecated` or `Security`. Describe the outcome for a user, not the commit.

## Commits

Short imperative subject in sentence case, no trailing period (`Add background job tools`). Explain the reason in the body when it is not obvious.

## Releases

Follow the checklist in [Versioning](Versioning.md).
