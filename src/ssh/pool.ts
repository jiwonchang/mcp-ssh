import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import ssh2, { type AnyAuthMethod, type Client as SshClient, type ConnectConfig } from 'ssh2';
import { expandHome, type Config } from '../config.js';
import { checkKnownHosts, fingerprint, knownHostsName } from './hostkey.js';
import { StallError } from './sftp.js';
import { resolveTarget, type Target } from './target.js';

const { Client, utils } = ssh2;
type Client = SshClient;

export interface PoolOptions {
  env?: NodeJS.ProcessEnv;
  /** The only known_hosts file to consult, in place of the user's and the system's. */
  knownHostsPath?: string;
  /** The only OpenSSH client configuration to read, in place of the user's and the system's. */
  sshConfigPath?: string;
  readyTimeoutMs?: number;
}

interface Connected {
  client: Client;
  address: string;
}

const WINDOWS_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent';

/** Where the system-wide OpenSSH files live. */
function systemSshDir(env: NodeJS.ProcessEnv): string {
  return process.platform === 'win32' ? join(env.PROGRAMDATA ?? 'C:\\ProgramData', 'ssh') : '/etc/ssh';
}

/**
 * Keeps one SSH connection per configured host. Connections open on first use,
 * stay alive between tool calls, and are re-opened on the next call after a drop.
 * A host reached through a jump host shares that jump host's connection.
 */
export class ConnectionPool {
  private readonly connections = new Map<string, Promise<Client>>();
  /** The address each open connection was made to. */
  private readonly addresses = new Map<string, string>();
  /** Jump hosts that only the OpenSSH configuration names, by hop key. */
  private readonly hops = new Map<string, Target>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly knownHostsPaths: string[];
  private readonly sshConfigPaths: string[];
  private readonly readyTimeoutMs: number;

  constructor(
    private readonly config: Config,
    options: PoolOptions = {},
  ) {
    this.env = options.env ?? process.env;
    const user = join(homedir(), '.ssh');
    const system = systemSshDir(this.env);
    // The same files, in the same order, that the OpenSSH client reads.
    this.knownHostsPaths = options.knownHostsPath
      ? [options.knownHostsPath]
      : [join(user, 'known_hosts'), join(user, 'known_hosts2'), join(system, 'ssh_known_hosts'), join(system, 'ssh_known_hosts2')];
    this.sshConfigPaths = options.sshConfigPath ? [options.sshConfigPath] : [join(user, 'config'), join(system, 'ssh_config')];
    this.readyTimeoutMs = options.readyTimeoutMs ?? 20_000;
  }

  /** The connection to a configured host, opened if need be. */
  get(name: string): Promise<Client> {
    // Only configured names are accepted, so a caller cannot reach a jump host that is not one.
    if (!Object.hasOwn(this.config.hosts, name)) {
      const known = Object.keys(this.config.hosts).join(', ') || '(none configured)';
      return Promise.reject(new Error(`unknown host "${name}". Configured hosts: ${known}`));
    }
    return this.open(name);
  }

  /** How a configured host would be reached right now. Throws when its settings cannot be worked out. */
  describe(name: string): Target {
    return this.resolve(name);
  }

  private open(key: string): Promise<Client> {
    const existing = this.connections.get(key);
    if (existing) return existing;

    this.addresses.delete(key);
    const attempt = this.connect(key);
    const connection = attempt.then((connected) => connected.client);
    this.connections.set(key, connection);
    attempt.then(
      (connected) => {
        if (this.connections.get(key) === connection) this.addresses.set(key, connected.address);
      },
      () => {},
    );
    const forget = () => {
      if (this.connections.get(key) === connection) this.connections.delete(key);
    };
    connection.then((client) => client.once('close', forget), forget);
    return connection;
  }

  /**
   * Runs work on a host's connection. If the work stalls, the connection is
   * dropped at once, so the next call opens a fresh one instead of queueing
   * behind a request that will never be answered.
   */
  async use<T>(name: string, work: (client: Client) => Promise<T>): Promise<T> {
    const connection = this.get(name);
    const client = await connection;
    try {
      return await work(client);
    } catch (error) {
      if (error instanceof StallError) {
        if (this.connections.get(name) === connection) this.connections.delete(name);
        client.destroy();
        error.message += '; the connection was dropped and the next call will reconnect';
      }
      throw error;
    }
  }

  /**
   * Closes a host's connection, if one is open, and opens a new one. A host
   * fixes parts of a session's environment when the connection is made, so this
   * is how a later change on the host (PATH after an install, for example) is
   * picked up.
   */
  reconnect(name: string): Promise<Client> {
    this.drop(name);
    return this.get(name);
  }

  /** Closes a host's connection without opening a new one. The next `get` connects afresh. */
  drop(name: string): void {
    const existing = this.connections.get(name);
    if (!existing) return;
    this.connections.delete(name);
    existing.then((client) => client.destroy(), () => {});
  }

  isConnected(name: string): boolean {
    return this.connections.has(name);
  }

  /** The address the host's open connection was made to, if it has one. */
  connectedAddress(name: string): string | undefined {
    return this.connections.has(name) ? this.addresses.get(name) : undefined;
  }

  async closeAll(): Promise<void> {
    const pending = [...this.connections.values()];
    this.connections.clear();
    for (const connection of pending) {
      connection.then((client) => client.end(), () => {});
    }
  }

  /** Works out how to reach a configured host, and notes any jump hosts its OpenSSH configuration names. */
  private resolve(name: string): Target {
    const { target, hops } = resolveTarget(name, this.config, {
      sshConfigFiles: this.sshConfigPaths,
      env: this.env,
      // Checked each time, because the agent service can be started later.
      defaultAgent: process.platform === 'win32' && existsSync(WINDOWS_AGENT_PIPE) ? WINDOWS_AGENT_PIPE : undefined,
    });
    for (const [key, hop] of hops) this.hops.set(key, hop);
    return target;
  }

  /**
   * Tries the target's addresses in order. The next address is tried only when
   * no SSH server answered at the current one. Once a server has presented its
   * host key, the outcome at that address is final: a key that is not trusted
   * or a refused login is reported, never passed over.
   */
  private async connect(key: string): Promise<Connected> {
    const target = this.hops.get(key) ?? this.resolve(key);
    const auth = this.authOptions(target);

    let via: Client | undefined;
    if (target.jump !== undefined) {
      const jump = this.hops.get(target.jump)?.label ?? `"${target.jump}"`;
      try {
        via = await this.open(target.jump);
      } catch (error) {
        throw new Error(`could not connect to ${target.label} because its jump host ${jump} failed: ${(error as Error).message}`);
      }
    }

    const unreachable: string[] = [];
    for (const address of target.addresses) {
      // With several addresses, messages say which one they are about.
      const label = target.addresses.length > 1 ? `${target.label} (at ${address})` : target.label;
      const attempt = await this.connectTo(label, target, address, auth, via);
      if ('client' in attempt) return { client: attempt.client, address };
      if (attempt.answered || target.addresses.length === 1) throw new Error(attempt.message);
      unreachable.push(`${address} (${attempt.reason})`);
    }
    throw new Error(`could not connect to ${target.label}: no address answered: ${unreachable.join('; ')}`);
  }

  /** Asks a jump host for a channel to an address. Bounded, because a host can leave the request unanswered. */
  private forward(via: Client, address: string, port: number): Promise<Readable> {
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('the jump host did not answer the request to connect onward'));
      }, this.readyTimeoutMs);
      try {
        via.forwardOut('127.0.0.1', 0, address, port, (error, stream) => {
          clearTimeout(timer);
          if (timedOut) stream?.destroy();
          else if (error) reject(error);
          else resolve(stream);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  private async connectTo(
    label: string,
    target: Target,
    address: string,
    auth: Partial<ConnectConfig>,
    via: Client | undefined,
  ): Promise<{ client: Client } | { answered: boolean; message: string; reason: string }> {
    let sock: Readable | undefined;
    if (via) {
      try {
        sock = await this.forward(via, address, target.port);
      } catch (error) {
        const reason = `through the jump host: ${(error as Error).message}`;
        return { answered: false, message: `could not connect to ${label} ${reason}`, reason };
      }
    }

    return new Promise((resolve) => {
      const client = new Client();
      let answered = false;
      let hostKeyError: string | undefined;
      let agentError: string | undefined;

      const connectConfig: ConnectConfig = {
        ...(sock ? { sock } : { host: address, port: target.port }),
        username: target.username,
        readyTimeout: this.readyTimeoutMs,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) => {
          answered = true;
          hostKeyError = this.verifyHostKey(label, target, address, key);
          return hostKeyError === undefined;
        },
        ...auth,
      };

      const onError = (error: Error & { level?: string }) => {
        // An agent that cannot be used is not the end: ssh2 goes on to the next way of logging in.
        if (error.level === 'agent') {
          agentError = error.message;
          return;
        }
        client.removeListener('error', onError);
        client.on('error', () => {});
        client.end();
        sock?.destroy();
        const reason = agentError ? `${error.message} (SSH agent: ${agentError})` : error.message;
        resolve({ answered, message: hostKeyError ?? `could not connect to ${label}: ${reason}`, reason });
      };
      client.on('error', onError);
      client.once('ready', () => {
        client.removeListener('error', onError);
        // Errors after the handshake surface as a close; without a listener they would crash the process.
        client.on('error', () => {});
        resolve({ client });
      });
      client.connect(connectConfig);
    });
  }

  /** Returns an error message when the host key must not be trusted. */
  private verifyHostKey(label: string, target: Target, address: string, key: Buffer): string | undefined {
    const actual = fingerprint(key);
    if (target.hostKeyFingerprint) {
      if (target.hostKeyFingerprint.replace(/=+$/, '') === actual) return undefined;
      return `host key for ${label} does not match the pinned hostKeyFingerprint (server presented ${actual}). Connection refused.`;
    }

    // A file that is missing or unreadable contributes nothing, so its hosts are unknown.
    const knownHosts = this.knownHostsPaths
      .map((path) => {
        try {
          return readFileSync(path, 'utf8');
        } catch {
          return '';
        }
      })
      .join('\n');
    const name = target.hostKeyAlias ?? knownHostsName(address, target.port);
    switch (checkKnownHosts(knownHosts, name, key)) {
      case 'trusted':
        return undefined;
      case 'changed':
        return `host key for ${label} differs from the one in known_hosts (server presented ${actual}). This can mean the server was reinstalled or the connection is being intercepted. Connection refused.`;
      case 'revoked':
        return `host key for ${label} is marked @revoked in known_hosts. Connection refused.`;
      case 'unknown':
        return `host key for ${label} is not trusted yet (server presented ${actual}). The user must verify it and either connect once with \`ssh\` to record it in known_hosts or set hostKeyFingerprint in the mcp-ssh config.`;
    }
  }

  private authOptions(target: Target): Partial<ConnectConfig> {
    const auth = target.auth;
    switch (auth.type) {
      case 'agent': {
        const agent = this.env.SSH_AUTH_SOCK ?? (process.platform === 'win32' ? WINDOWS_AGENT_PIPE : undefined);
        if (!agent) throw new Error(`host ${target.label} uses agent auth but SSH_AUTH_SOCK is not set`);
        return { agent };
      }
      case 'key': {
        const passphrase = auth.passphraseEnv ? this.env[auth.passphraseEnv] : undefined;
        if (auth.passphraseEnv && passphrase === undefined) {
          throw new Error(`environment variable ${auth.passphraseEnv} for host ${target.label} is not set`);
        }
        return { privateKey: readFileSync(expandHome(auth.path)), passphrase };
      }
      case 'password': {
        const password = this.env[auth.env];
        if (password === undefined) {
          throw new Error(`environment variable ${auth.env} for host ${target.label} is not set`);
        }
        return { password };
      }
      case 'ssh': {
        // What `ssh` tries by itself: the agent's keys, then each key file that needs no passphrase.
        const methods: AnyAuthMethod[] = [];
        if (auth.agent) methods.push({ type: 'agent', agent: auth.agent, username: target.username });
        for (const path of auth.identityFiles) {
          let key: Buffer;
          try {
            key = readFileSync(path);
          } catch {
            continue;
          }
          // A key with a passphrase cannot be opened here; it works when the agent holds it.
          if (utils.parseKey(key) instanceof Error) continue;
          methods.push({ type: 'publickey', username: target.username, key });
        }
        if (methods.length === 0) {
          throw new Error(
            `no way to log in to ${target.label}: no SSH agent is running and no key file without a passphrase was found. ` +
              'The user needs to start an SSH agent and add a key to it, or set "auth" for the host.',
          );
        }
        return { authHandler: methods as ConnectConfig['authHandler'] };
      }
    }
  }
}
