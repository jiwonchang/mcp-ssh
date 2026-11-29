import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client, type ConnectConfig } from 'ssh2';
import { expandHome, type Config, type HostConfig } from '../config.js';
import { checkKnownHosts, fingerprint } from './hostkey.js';
import { StallError } from './sftp.js';

export interface PoolOptions {
  env?: NodeJS.ProcessEnv;
  knownHostsPath?: string;
  readyTimeoutMs?: number;
}

/**
 * Keeps one SSH connection per configured host. Connections open on first use,
 * stay alive between tool calls, and are re-opened on the next call after a drop.
 */
export class ConnectionPool {
  private readonly connections = new Map<string, Promise<Client>>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly knownHostsPath: string;
  private readonly readyTimeoutMs: number;

  constructor(
    private readonly config: Config,
    options: PoolOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.knownHostsPath = options.knownHostsPath ?? join(homedir(), '.ssh', 'known_hosts');
    this.readyTimeoutMs = options.readyTimeoutMs ?? 20_000;
  }

  get(name: string): Promise<Client> {
    const existing = this.connections.get(name);
    if (existing) return existing;

    const host = this.config.hosts[name];
    if (!host) {
      const known = Object.keys(this.config.hosts).join(', ') || '(none configured)';
      return Promise.reject(new Error(`unknown host "${name}". Configured hosts: ${known}`));
    }

    const connection = this.connect(name, host);
    this.connections.set(name, connection);
    const forget = () => {
      if (this.connections.get(name) === connection) this.connections.delete(name);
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
    const existing = this.connections.get(name);
    if (existing) {
      this.connections.delete(name);
      existing.then((client) => client.destroy(), () => {});
    }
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

  async closeAll(): Promise<void> {
    const pending = [...this.connections.values()];
    this.connections.clear();
    for (const connection of pending) {
      connection.then((client) => client.end(), () => {});
    }
  }

  private connect(name: string, host: HostConfig): Promise<Client> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let hostKeyError: string | undefined;

      const connectConfig: ConnectConfig = {
        host: host.host,
        port: host.port,
        username: host.username,
        readyTimeout: this.readyTimeoutMs,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) => {
          hostKeyError = this.verifyHostKey(name, host, key);
          return hostKeyError === undefined;
        },
        ...this.authOptions(name, host),
      };

      client.once('ready', () => {
        client.removeAllListeners('error');
        // Errors after the handshake surface as a close; without a listener they would crash the process.
        client.on('error', () => {});
        resolve(client);
      });
      client.once('error', (error) => {
        client.end();
        reject(new Error(hostKeyError ?? `could not connect to "${name}": ${error.message}`));
      });
      client.connect(connectConfig);
    });
  }

  /** Returns an error message when the host key must not be trusted. */
  private verifyHostKey(name: string, host: HostConfig, key: Buffer): string | undefined {
    const actual = fingerprint(key);
    if (host.hostKeyFingerprint) {
      if (host.hostKeyFingerprint.replace(/=+$/, '') === actual) return undefined;
      return `host key for "${name}" does not match the pinned hostKeyFingerprint (server presented ${actual}). Connection refused.`;
    }

    let knownHosts = '';
    try {
      knownHosts = readFileSync(this.knownHostsPath, 'utf8');
    } catch {
      // No known_hosts file: every host is unknown.
    }
    switch (checkKnownHosts(knownHosts, host.host, host.port, key)) {
      case 'trusted':
        return undefined;
      case 'changed':
        return `host key for "${name}" differs from the one in known_hosts (server presented ${actual}). This can mean the server was reinstalled or the connection is being intercepted. Connection refused.`;
      case 'revoked':
        return `host key for "${name}" is marked @revoked in known_hosts. Connection refused.`;
      case 'unknown':
        return `host key for "${name}" is not trusted yet (server presented ${actual}). The user must verify it and either connect once with \`ssh\` to record it in known_hosts or set hostKeyFingerprint in the mcp-ssh config.`;
    }
  }

  private authOptions(name: string, host: HostConfig): Partial<ConnectConfig> {
    const auth = host.auth;
    switch (auth.type) {
      case 'agent': {
        const agent =
          this.env.SSH_AUTH_SOCK ??
          (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
        if (!agent) throw new Error(`host "${name}" uses agent auth but SSH_AUTH_SOCK is not set`);
        return { agent };
      }
      case 'key': {
        const passphrase = auth.passphraseEnv ? this.env[auth.passphraseEnv] : undefined;
        if (auth.passphraseEnv && passphrase === undefined) {
          throw new Error(`environment variable ${auth.passphraseEnv} for host "${name}" is not set`);
        }
        return { privateKey: readFileSync(expandHome(auth.path)), passphrase };
      }
      case 'password': {
        const password = this.env[auth.env];
        if (password === undefined) {
          throw new Error(`environment variable ${auth.env} for host "${name}" is not set`);
        }
        return { password };
      }
    }
  }
}
