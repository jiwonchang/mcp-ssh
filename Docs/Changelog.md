# Changelog

User-visible changes to mcp-ssh. Versions follow [Versioning](Conventions/Versioning.md).

## Unreleased

## 0.1.0-dev.2 - 2026-11-29

### Added

- Jump hosts: a host's `jump` setting names another configured host to connect through. The jump connection is shared, both host keys are checked, and a list of addresses still falls back in order. `ssh_list_hosts` shows which host a connection goes through.
- `sshConfig`: a host entry can take what it leaves out from the OpenSSH client configuration (`~/.ssh/config` and the system-wide file): `HostName`, `Port`, `User`, `IdentityFile`, `IdentityAgent`, `ProxyJump` and `HostKeyAlias`. With it `username` is optional, and a host that already works with `ssh` needs only its name. Settings that relax host key checking are ignored.

### Changed

- Host keys are looked up in the same `known_hosts` files as `ssh` uses: `~/.ssh/known_hosts` and `known_hosts2`, and now also the system-wide `ssh_known_hosts` files. A key trusted for every user of the machine is therefore trusted here too.
- Wildcard and negated host patterns in `known_hosts` are now matched.

### Fixed

- A host written with capital letters in `hosts.json` is now found in `known_hosts`, where OpenSSH records names in lower case. Previously it was reported as not trusted.
- When the SSH agent cannot be reached, the error now says so instead of only "All configured authentication methods failed".

## 0.1.0-dev.1 - 2026-11-29

### Added

- MCP server over stdio with a named host registry loaded from `~/.mcp-ssh/hosts.json` or `MCP_SSH_CONFIG`.
- `ssh_list_hosts`, `ssh_exec`, `ssh_read_file`, `ssh_write_file` and `ssh_list_dir` tools.
- Pooled SSH connections with keepalive and reconnect on next use.
- Authentication by SSH agent, private key file or password, with secrets read only from the agent, key files or environment variables.
- Host key verification against a pinned fingerprint or `known_hosts`.
- Command output capped per stream, keeping the start and end.
- `ssh_upload` and `ssh_download` tools that copy files and directory trees, including binary files, directly between the local machine and a host.
- Stall protection: a file operation the host stops answering fails after 30 seconds (60 seconds without progress for a transfer), and the connection is dropped so the next call reconnects.
- Per-host `shell` setting (`posix` or `cmd`) so the `cwd` option of `ssh_exec` works on Windows hosts; `ssh_list_hosts` shows each host's shell.
- `ssh_reconnect` tool that closes a host's connection and opens a new one, so commands pick up a change in the host's environment such as a new `PATH`.
- README notes for Windows hosts: why a changed `PATH` is not seen over SSH, how to restart `sshd` safely, and why Microsoft Store programs may not run.
- Background transfers: `ssh_transfer_start`, `ssh_transfer_status` and `ssh_transfer_cancel`. A transfer runs in its own process, reconnects after a dropped connection and continues partly copied files, tries a failing file 3 times and still copies everything else, can verify SHA-256 checksums, and keeps a report of every file it could not copy. It has two time limits: `maxIdleHours` (default 12) ends it when nothing has been copied for that long, and the optional `maxHours` ends it that long after the start whatever it is doing.
- A host's `host` setting can be a list of addresses for the same machine. They are tried in order until an SSH server answers, so a host stays reachable when its name stops resolving or its address changes. Every address gets the same host key check, and an untrusted key or a refused login is reported instead of moving on to the next address. `ssh_list_hosts` shows which address an open connection is using.

- The server is published to npm and runs with `npx -y @jiwonchang/mcp-ssh`. It can also be run straight from GitHub with `npx -y github:jiwonchang/mcp-ssh`; npm builds it on install.
- macOS is tested in CI alongside Linux and Windows.

### Security

- Commits are scanned for private data (addresses, key fingerprints, tokens, home directory paths, forbidden files) by Git hooks and in CI.

### Changed

- The package is named `@jiwonchang/mcp-ssh`, because `mcp-ssh` on the npm registry is an unrelated project. The command it installs is still `mcp-ssh`.
- Node.js 22 or later is required. Node.js 20 was claimed before but never tested.
- `npm install` now also compiles the server, so a separate `npm run build` is not needed after a fresh checkout.
- `ssh_upload` and `ssh_download` copy up to 32 files at once and walk directories in parallel, which makes trees of small files several times faster. A re-run that skips existing files lists each directory once instead of checking every file.
- Each transferred file's size is checked against its source before it is moved into place; a short copy fails the transfer instead of being kept.

### Fixed

- `npm install` no longer fails on Windows when the folder is not a Git checkout (a downloaded ZIP) or Git is not installed.
- `npm install` no longer changes the hooks setting of a surrounding repository when the folder sits inside one.
- The `ssh_exec` timeout now covers the whole call. Previously it started only once the host had accepted the command, so a host that never answered could hang the call.
- `ssh_upload` and `ssh_download` now create missing parent folders of the destination. Previously an upload into a folder that did not exist failed with "No such file".
