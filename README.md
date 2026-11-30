# mcp-ssh

[![CI](https://github.com/jiwonchang/mcp-ssh/actions/workflows/ci.yml/badge.svg)](https://github.com/jiwonchang/mcp-ssh/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40jiwonchang%2Fmcp-ssh)](https://www.npmjs.com/package/@jiwonchang/mcp-ssh)

An [MCP](https://modelcontextprotocol.io) server that gives AI agents SSH access to remote hosts.

An agent with a shell can already run `ssh host "command"`. This server adds what that lacks:

- **Pooled connections.** One connection per host stays open between tool calls, so a call costs milliseconds instead of a new handshake. Dropped connections re-open on the next call.
- **Bounded output.** Command output is capped, keeping the start and end and dropping the middle, so a large log cannot flood the model's context.
- **Credential isolation.** The model refers to hosts by name. Keys, passwords and passphrases never appear in tool input or output, and cannot be placed in the config file.
- **Strict host key checking.** A host must match a pinned fingerprint or your `known_hosts`. The model has no way to accept a new key.
- **File operations over SFTP.** Reading and writing files does not depend on shell quoting, and writes are atomic. Whole directory trees and binary files transfer directly, without passing through the model. Files are copied in parallel, and each one is size-checked before it replaces anything.
- **No call hangs forever.** Commands have a timeout that covers the whole call, and a file operation the host stops answering is abandoned, the connection dropped, and the next call reconnects.

> **Status: early development (`0.1.0-dev`).** The tools below work and are tested. See [Roadmap](#roadmap) for what is not built yet.

## Tools

| Tool | What it does |
|---|---|
| `ssh_list_hosts` | Lists configured hosts and whether each is connected. |
| `ssh_exec` | Runs a non-interactive command. Returns exit code, stdout and stderr. Takes `cwd`, `timeoutSec` and `maxOutputBytes`. |
| `ssh_reconnect` | Closes the connection to a host and opens a new one, to pick up a change in the host's environment. |
| `ssh_read_file` | Reads a file, or a byte range of one. |
| `ssh_write_file` | Creates or replaces a file atomically, keeping an existing file's permissions. |
| `ssh_list_dir` | Lists a directory with type, size and modification time. |
| `ssh_upload` | Copies a local file or directory tree to a host. Existing files are skipped unless `overwrite` is set. |
| `ssh_download` | Copies a file or directory tree from a host to the local machine, with the same `overwrite` rule. |
| `ssh_transfer_start` | Starts a large or long copy in the background and returns a transfer id. See [Background transfers](#background-transfers). |
| `ssh_transfer_status` | Reports progress or the final result of a background transfer, or lists recent ones. |
| `ssh_transfer_cancel` | Stops a background transfer. |

## Setup

Requires Node.js 22 or later, on Linux, macOS or Windows.

There are two ways to get the server. Both end with a command your MCP client runs (step 3).

**Run it from npm, without a checkout.** npm downloads the server the first time and reuses that copy afterwards:

```sh
npx -y @jiwonchang/mcp-ssh
```

To run the latest unreleased code instead, use `npx -y github:jiwonchang/mcp-ssh`. That needs Git and builds the server on your machine, which takes a minute the first time.

**Or build it from source**, which is also the way to work on it. A downloaded ZIP of the repository works the same as a clone:

```sh
git clone https://github.com/jiwonchang/mcp-ssh.git
cd mcp-ssh
npm install
```

`npm install` compiles the server to `dist/`. Run `npm run build` after changing the source.

Use the full name. Plain `mcp-ssh` on the npm registry is an unrelated project.

### 1. Describe your hosts

Create `~/.mcp-ssh/hosts.json` (or point the `MCP_SSH_CONFIG` environment variable at another path). See [examples/hosts.example.json](examples/hosts.example.json).

```json
{
  "hosts": {
    "web1": {
      "host": "192.0.2.10",
      "username": "deploy",
      "description": "Production web server"
    }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `host` | required | Hostname or IP address, or a list of them for one machine (below). |
| `username` | required | Login user. Optional with `sshConfig`. |
| `port` | `22` | SSH port. |
| `auth` | `{ "type": "agent" }` | How to authenticate (below). |
| `jump` | none | Name of another host in this file to connect through (below). |
| `sshConfig` | `false` | Take what this entry leaves out from your `~/.ssh/config` (below). |
| `hostKeyFingerprint` | none | Pins the host key, e.g. `SHA256:...` as printed by `ssh-keygen -lf`. |
| `shell` | `posix` | The shell the host runs commands in: `posix`, or `cmd` for Windows. |
| `description` | none | Shown to the model by `ssh_list_hosts`. |

Authentication methods:

- `{ "type": "agent" }` uses your SSH agent (`SSH_AUTH_SOCK`, or the OpenSSH agent service on Windows).
- `{ "type": "key", "path": "~/.ssh/id_ed25519", "passphraseEnv": "VAR" }` reads a private key file. `passphraseEnv` is optional and names an environment variable.
- `{ "type": "password", "env": "VAR" }` reads the password from an environment variable.

#### Several addresses for one host

`host` can be a list of up to 8 addresses for the same machine, tried in order:

```json
"host": ["laptop.local", "192.0.2.20"]
```

This suits a machine whose address can change, or one reached by a different address from another network. Put the address that follows the machine first (usually its name) and a fixed address after it.

- The next address is tried only when no SSH server answers at the current one: the name does not resolve, the connection is refused, or it times out. Each address can take up to 20 seconds to give up.
- Once a server answers, that address is final. If its host key is not trusted or it refuses the login, the connection fails and the remaining addresses are not tried.
- Every address is held to the same host key check. Without `hostKeyFingerprint`, each address needs its own entry in `known_hosts`, so pinning the fingerprint is the simpler choice here.
- `ssh_list_hosts` shows which address an open connection is using.

#### Hosts behind a jump host

A host that can only be reached through another machine names that machine with `jump`:

```json
{
  "hosts": {
    "bastion": { "host": "bastion.example.com", "username": "deploy" },
    "db1": { "host": "db1.internal", "username": "deploy", "jump": "bastion" }
  }
}
```

- The jump host is an entry like any other, with its own login and host key check, and it can have a jump host of its own.
- The address of the host behind it is resolved by the jump host, so a name that only exists on the inner network works.
- The connection to the jump host is shared by every host that goes through it. If it drops, those connections drop with it and the next call opens them again.
- Both host keys are checked. Being reached through a jump host does not relax anything.

#### Hosts already set up in `~/.ssh/config`

If `ssh web1` already works on your machine, the entry can be this short:

```json
"web1": { "host": "web1", "sshConfig": true }
```

With `sshConfig`, `host` is the name you would give to `ssh`, and what the entry leaves out comes from your OpenSSH client configuration (`~/.ssh/config`, then the system-wide file). Anything written in the entry wins.

| From the configuration | Used for |
|---|---|
| `HostName`, `Port`, `User` | Where to connect and as whom. Without `User`, your local account name, as with `ssh`. |
| `IdentityFile`, `IdentityAgent` | Logging in, when the entry has no `auth`: the agent's keys first, then each key file. Without `IdentityFile`, the usual `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa`. |
| `ProxyJump` | Jump hosts, when the entry has no `jump`. Each one is looked up in the configuration too. |
| `HostKeyAlias` | The name the host key is looked up under in `known_hosts`. |

- `Host` blocks with wildcards and `!` exclusions, `Match all` and `Include` are understood. Other `Match` blocks are skipped.
- A key file that needs a passphrase is passed over, because nothing here can ask for it. Add the key to your SSH agent instead.
- Every other setting is ignored. In particular `StrictHostKeyChecking` and `UserKnownHostsFile` have no effect: host keys are always checked as described in step 2.
- Only hosts listed in `hosts.json` can be used. Other hosts in your configuration stay out of reach, and a `ProxyJump` host is only passed through, never offered to the model by name.
- The configuration is read again at each new connection, so a change takes effect after `ssh_reconnect`.

#### Windows hosts

Windows hosts running the built-in OpenSSH server work with `"shell": "cmd"`, which is that server's default shell. Commands are then written for `cmd.exe`. File tools take paths in SFTP form, either relative to the user's home directory or absolute like `/C:/Users/name/file.txt`. A host whose default SSH shell was changed to PowerShell is not supported by the `cwd` option.

Things to know when installing software on a Windows host over SSH:

- **A new `PATH` is not seen straight away.** An installer that changes the system `PATH` does not change it for SSH sessions. Two things hold the old value, and both need refreshing:
  1. The `sshd` service keeps the environment it started with and hands it to every new connection. Restart the service, or reboot the host.
  2. The pooled connection keeps the environment it was opened with, even after the service restarts. Call `ssh_reconnect` afterwards.

  Until then, run the new program by its full path.
- **Restart `sshd` from a scheduled task, not from the session.** A restart run inside an SSH session can be cut off after the stop and before the start, which leaves the host unreachable. A one-off task run by the system account finishes regardless of the session. This needs an administrator account:

  ```bat
  schtasks /create /tn RestartSshdOnce /tr "cmd /c net stop sshd & net start sshd" /sc once /st 23:59 /ru SYSTEM /f
  schtasks /run /tn RestartSshdOnce
  ```

  Then check that `sc query sshd` reports `RUNNING`, delete the task with `schtasks /delete /tn RestartSshdOnce /f`, and call `ssh_reconnect`. If the service does not come back, someone has to start it at the machine, so get the owner's agreement first.
- **Programs installed from the Microsoft Store may not run.** Their commands are app execution aliases under `AppData\Local\Microsoft\WindowsApps`, and starting one over SSH can fail with `Access is denied` (seen with the Store version of PowerShell 7). Install the regular installer version, which puts a real executable under `Program Files`.

### 2. Trust each host key

The server connects only when the host key is trusted. Either:

- connect once yourself with `ssh user@host` so the key is recorded in `~/.ssh/known_hosts`, or
- set `hostKeyFingerprint` for the host.

The same `known_hosts` files are read as by `ssh`: yours (`~/.ssh/known_hosts`) and the system-wide one (`/etc/ssh/ssh_known_hosts`, or `%PROGRAMDATA%\ssh\ssh_known_hosts` on Windows). Plain, hashed and wildcard entries are supported, and upper and lower case in a host name do not matter. Host certificates (`@cert-authority` lines) are not supported: pin the fingerprint for such a host.

### 3. Register the server with your MCP client

The server speaks MCP over stdio: the client starts it on demand, so there is nothing to host or keep running.

Claude Code:

```sh
claude mcp add ssh -- npx -y @jiwonchang/mcp-ssh
```

or, for a build from source:

```sh
claude mcp add ssh -- node /absolute/path/to/mcp-ssh/dist/index.js
```

Other clients (Claude Desktop and similar) take an entry like this in their MCP configuration:

```json
{
  "mcpServers": {
    "ssh": {
      "command": "npx",
      "args": ["-y", "@jiwonchang/mcp-ssh"],
      "env": { "LAB_PASSWORD": "..." }
    }
  }
}
```

## Background transfers

`ssh_upload` and `ssh_download` run inside one tool call and stop at the first failure, which suits small copies. For a copy that takes a long time or must finish unattended, `ssh_transfer_start` runs it in a separate process and returns at once.

A background transfer:

- **Outlives the tool call and the server.** The copy runs in its own process, so it carries on if the MCP client or this server exits.
- **Reconnects.** When the connection drops it waits (5 seconds, doubling up to 2 minutes) and tries again. It gives up only when nothing has been copied for `maxIdleHours` (default 12).
- **Continues large files.** A file that was partly sent when the connection dropped is continued from the last acknowledged byte, not restarted.
- **Does not let one file stop the rest.** A file that fails on a working connection is tried 3 times, then recorded, and everything else is still copied.
- **Never leaves a partial file under a real name.** Each file is written as `<name>.mcp-ssh-part`, size-checked, and then moved into place.
- **Is not stopped for being slow.** The `maxIdleHours` limit restarts with every piece of data copied, so a copy that is still making progress runs for as long as it needs. To cap the total running time as well, set `maxHours`; it is off by default, and when set it stops the transfer even in the middle of a file.
- **Can verify contents.** With `verify`, every copied file is read back and its SHA-256 checksum compared with the source before it is kept.
- **Reports.** `ssh_transfer_status` shows progress and lists every file that could not be copied, with the reason. The same report is kept as JSON in `~/.mcp-ssh/jobs/` (or `MCP_SSH_STATE_DIR`).

Without `overwrite`, a destination file of the same size as its source is skipped, and one of a different size is reported and left alone. Starting the same transfer again therefore copies only what is missing.

Limits to know about:

- A partly copied file is continued only within one transfer. If the worker process itself dies (for example the machine restarts), start the transfer again: finished files are skipped, and the files that were in progress are sent again from the beginning.
- Neither machine is kept awake. A machine that goes to sleep pauses the transfer until it wakes; a host that stays asleep past `maxIdleHours` ends it.
- The worker is started detached, but a client that kills its whole process tree on exit could still stop it.

## Security model

This server lets a model run commands on your machines. Treat it accordingly.

- The model can run **any command the configured user can run**. There is no command filtering yet. Use a least-privilege account on each host.
- Only hosts in the config file are reachable. The model cannot supply an address, user or credential. A jump host named only by `ProxyJump` in your OpenSSH configuration is passed through on the way to a configured host, and cannot be used by itself.
- With `sshConfig`, where a host name leads is decided by your OpenSSH configuration files, so anyone who can edit those can redirect the connection. The host key check still applies.
- `ssh_upload`, `ssh_download` and `ssh_transfer_start` read and write files on the machine running this server, with the permissions of the user running it. The model chooses the local path.
- Secrets are read from the SSH agent, key files or environment variables. The config schema rejects unknown fields, so a password cannot be stored in it by mistake.
- Host keys are always verified. An unknown or changed key refuses the connection and tells the model to ask you.
- Keep your MCP client's per-call approval on for `ssh_exec`, `ssh_write_file`, `ssh_upload`, `ssh_download` and `ssh_transfer_start` unless you fully trust the task.

## Roadmap

- Background commands: start, poll, tail and stop long-running commands that survive a disconnect. (Background file transfers exist.)
- Interactive sessions (PTY) for prompts and REPLs.
- Per-host policy: read-only mode, command allow and deny lists.
- Audit log of every command and file change.
- Port forwarding.
- Line-based file reads and in-place string edits.
- Host certificates (`@cert-authority`).
- Streamable HTTP transport for remote clients.

### To revisit

Open questions about background transfers, recorded so they are not lost:

- **Resolving a failed file instead of only reporting it.** Today a file that fails 3 times is recorded and skipped. Work out what could be tried first, and who tries it. Candidates for the server: wait longer for a locked file, retry under the Windows long-path form, fall back to a single-stream copy. Candidates for the agent: read the failure from `ssh_transfer_status`, fix the cause on the host with `ssh_exec` (close the program holding the file, fix permissions, free disk space), then start the transfer again. A failure should be left in the report only when every applicable remedy has been tried.
- **Keeping both machines awake for the length of a transfer.** The host should not need its power settings changed beforehand. Options to evaluate: hold a wake request on the host for as long as the transfer runs (`powercfg /requestsoverride` or a process calling `SetThreadExecutionState` on Windows, `systemd-inhibit` on Linux, `caffeinate` on macOS), released when the transfer ends or its connection is gone; and the same on the machine running the worker. Needs care that a crashed transfer cannot leave a machine awake for good.
- **Whether a transfer should outlive the MCP client, and how to guarantee it.** Recommendation: yes. A copy meant to run unattended should not depend on a client window staying open. That is acceptable only within these bounds, which should all hold: the worker exits by itself when the copy ends; it ends when it has made no progress for `maxIdleHours`, and at `maxHours` when that is set; it touches nothing but the source and destination it was given; and any session can see it with `ssh_transfer_status` and stop it with `ssh_transfer_cancel`. Still to do: confirm whether the worker survives a client that kills its whole process tree on exit (it survives the server exiting), and if it does not, start it through the operating system's scheduler (Task Scheduler, `systemd-run`, `launchd`) so it is fully independent.
- **Resuming automatically after the machine restarts.** Today a transfer whose worker died (shutdown, crash) stays stopped until someone starts it again. Evaluate an option set per transfer, off by default, that restarts it at sign-in. Bounds to keep: only transfers that asked for it; never one that was cancelled or that ended in failure; still subject to the transfer's time limit, counted from the original start; and it must cope with credentials that are not available at sign-in (an SSH agent that is not running yet, a password in an environment variable). Needs something registered with the operating system to run at sign-in, which must be removed when the transfer ends and documented as part of uninstalling. Related: continuing a partly copied file across worker runs, which today works only within one run.
- **Helping a new session find a transfer that is already running or was interrupted.** A session that did not start a transfer has to connect "my copy from last night" with `ssh_transfer_status`. Options, cheapest first: say so in that tool's description (no extra context, but clients that load tool descriptions on demand may show only the name); MCP server instructions (shown in every session that has the server connected, so they cost a little context even when the server is not used); a client skill shipped in this repository with install and uninstall steps (the most room for a procedure, such as asking which transfer is meant, but specific to one client and one more thing to remove). Start with the tool description and move up only if a session fails to find a transfer.
- **Testing reconnection against a real host.** Reconnecting and continuing a partly copied file are covered by automated tests against the in-process server only. A live test means cutting the connection mid-transfer on a real machine (stopping its SSH service briefly, or pulling the network), which needs the owner's agreement because a service that does not come back has to be started at the machine.
- **Cleaning up old transfer records.** The state files in `~/.mcp-ssh/jobs/` are never removed. Decide on a rule (by age, by count, or a tool to clear finished ones), and make sure it never removes the record of a transfer that is still running.
- **Listing more than the 20 most recent transfers.** `ssh_transfer_status` without an id shows only the newest 20. Consider a filter (running only, by host) or paging.

## Development

```sh
npm run typecheck   # type-check src and test
npm test            # build, then run all tests
```

Tests start a real SSH server in-process (using `ssh2`), with an SFTP subsystem served from a temporary directory, and drive the built MCP server over stdio with the official MCP client. No external host is needed.

See [CLAUDE.md](CLAUDE.md) for the code layout, [Docs/Changelog.md](Docs/Changelog.md) for changes, and [Docs/Conventions](Docs/Conventions) for versioning and workflow.

## License

[MIT](LICENSE)
