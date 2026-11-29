# Versioning

mcp-ssh uses [Semantic Versioning](https://semver.org). The canonical version is the `version` field in `package.json`; the server reports it to MCP clients.

## Phases before 1.0

| Phase | Versions | Meaning |
|---|---|---|
| Setup | `0.1.0-dev.N` | Scaffold and core tools. Anything may change. |
| Testing | `0.2.0-alpha.N` | Core tools used daily against real hosts; SFTP covered by tests. |
| MVP | `0.5.0-beta.N` | Background jobs, policy and audit log in place. Config format settling. |
| Post-MVP | `0.6.0-beta.N` to `0.9.x` | Remaining roadmap items. |
| Release candidate | `1.0.0-rc.N` | Feature complete; fixes only. |
| Stable | `1.0.0` | Tool names, tool inputs and config format are the compatibility contract. |

Moving to the next phase is the maintainer's decision, not an automatic consequence of a change.

## After 1.0

- **Major**: removing or renaming a tool or tool input, or a config change that breaks existing files.
- **Minor**: new tools, new optional inputs, new optional config fields.
- **Patch**: fixes that do not change the contract.

## Tags

Git tags and GitHub Releases use a `v` prefix (`v0.1.0-dev.1`). Changelog headings omit it (`## 0.1.0-dev.1 - 2026-11-29`). A published tag is never moved; a correction gets a new version.

## Release checklist

1. Start `release/<version>` from an up-to-date `main`.
2. Set `version` in `package.json` and run `npm install` to update the lockfile.
3. Move the `Unreleased` entries in `Docs/Changelog.md` under `## <version> - YYYY-MM-DD` and leave `Unreleased` empty.
4. Run `npm run typecheck` and `npm test`.
5. Open a PR, wait for CI, and merge.
6. Tag the merged commit `v<version>` (annotated) and push the tag.
7. Create a draft GitHub Release from the changelog section. Mark `dev`, `alpha`, `beta` and `rc` versions as pre-releases. Publish after review.
