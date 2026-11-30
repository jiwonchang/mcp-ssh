import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { expandHome, hostAddresses, type Config, type HostConfig } from '../config.js';
import { lookupSshConfig, type SshConfigSettings } from './sshconfig.js';

/**
 * How to authenticate. The first three are what a host entry asks for by name.
 * `ssh` is what OpenSSH does when left to itself: the agent, then key files.
 */
export type AuthPlan =
  | NonNullable<HostConfig['auth']>
  | { type: 'ssh'; agent?: string; identityFiles: string[] };

/** Everything needed to open one connection, after the host entry and any OpenSSH configuration are combined. */
export interface Target {
  /** How messages refer to this connection: `"name"` for a configured host. */
  label: string;
  addresses: string[];
  port: number;
  username: string;
  auth: AuthPlan;
  hostKeyFingerprint?: string;
  /** The name to look the host key up under in known_hosts, in place of the address. */
  hostKeyAlias?: string;
  /** Key of the connection to go through: a configured host's name, or a hop key. */
  jump?: string;
}

export interface Resolved {
  target: Target;
  /**
   * Jump hosts named only by `ProxyJump` in the OpenSSH configuration. Their
   * keys start with `hop:`, which no configured host name can, so a tool call
   * cannot address them.
   */
  hops: Map<string, Target>;
}

export interface ResolveOptions {
  sshConfigFiles: string[];
  env: NodeJS.ProcessEnv;
  /** The agent to fall back on when the environment names none (the OpenSSH agent pipe on Windows). */
  defaultAgent?: string;
}

const MAX_HOPS = 8;

/** The local account name, which is what `ssh` logs in as when nothing names a user. */
function localUser(env: NodeJS.ProcessEnv): string {
  try {
    return userInfo().username;
  } catch {
    // Some containers run under an account with no entry in the user database.
    const name = env.USER ?? env.USERNAME;
    if (name) return name;
    throw new Error('cannot work out the local user name; set "username" for the host');
  }
}
const DEFAULT_IDENTITIES = ['id_ed25519', 'id_ecdsa', 'id_rsa'];

/** Expands the tokens OpenSSH allows in a path: `~`, `%d` (home), `%u` (local user), `%h` (host), `%r` (remote user). */
function expandTokens(path: string, host: string, username: string, env: NodeJS.ProcessEnv): string {
  const expanded = path.replace(/%([%dhur])/g, (_, token: string) => {
    if (token === 'd') return homedir();
    if (token === 'h') return host;
    if (token === 'r') return username;
    if (token === 'u') return localUser(env);
    return '%';
  });
  return expandHome(expanded);
}

function sshAuth(settings: SshConfigSettings, host: string, username: string, options: ResolveOptions): AuthPlan {
  const named = settings.identityAgent;
  const agent =
    named === undefined
      ? (options.env.SSH_AUTH_SOCK ?? options.defaultAgent)
      : named.toLowerCase() === 'none'
        ? undefined
        : named === 'SSH_AUTH_SOCK'
          ? options.env.SSH_AUTH_SOCK
          : expandTokens(named, host, username, options.env);
  const identityFiles = settings.identityFiles.length
    ? settings.identityFiles.map((file) => expandTokens(file, host, username, options.env))
    : DEFAULT_IDENTITIES.map((file) => join(homedir(), '.ssh', file));
  return { type: 'ssh', agent, identityFiles };
}

/**
 * Works out how to reach a configured host. With `sshConfig`, whatever the
 * entry leaves out comes from the OpenSSH client configuration, looked up
 * under the entry's first address; a value written in the entry always wins.
 */
export function resolveTarget(name: string, config: Config, options: ResolveOptions): Resolved {
  const entry = config.hosts[name]!;
  const hops = new Map<string, Target>();
  const label = `"${name}"`;
  const listed = hostAddresses(entry);

  if (!entry.sshConfig) {
    return {
      target: {
        label,
        addresses: listed,
        port: entry.port ?? 22,
        username: entry.username!,
        auth: entry.auth ?? { type: 'agent' },
        hostKeyFingerprint: entry.hostKeyFingerprint,
        jump: entry.jump,
      },
      hops,
    };
  }

  const lookup = (alias: string) => lookupSshConfig(alias, options.sshConfigFiles);
  const hostNameOf = (alias: string, settings: SshConfigSettings) =>
    (settings.hostName ?? alias).replace(/%([%h])/g, (_, token: string) => (token === 'h' ? alias : '%'));

  /** Adds the hops of a `ProxyJump` value (`[user@]host[:port]`, comma separated) and returns the last one's key. */
  const addHops = (proxyJump: string, depth: number): string | undefined => {
    if (proxyJump.toLowerCase() === 'none') return undefined;
    let via: string | undefined;
    for (const spec of proxyJump.split(',').map((part) => part.trim()).filter(Boolean)) {
      if (depth + hops.size >= MAX_HOPS) throw new Error(`${label}: ProxyJump in the OpenSSH configuration is more than ${MAX_HOPS} hosts deep (a loop?)`);
      const parts = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(spec);
      if (!parts) throw new Error(`${label}: cannot read ProxyJump "${spec}" in the OpenSSH configuration`);
      const alias = parts[2]!.replace(/^\[|\]$/g, '');
      const settings = lookup(alias);
      const address = hostNameOf(alias, settings);
      const username = parts[1] ?? settings.user ?? localUser(options.env);
      // The first hop of a list may itself need a jump host; later hops go through the one before them.
      const before = via ?? (settings.proxyJump ? addHops(settings.proxyJump, depth + 1) : undefined);
      const key = `hop:${via ?? ''}>${spec}`;
      hops.set(key, {
        label: `jump host "${alias}"`,
        addresses: [address],
        port: parts[3] ? Number(parts[3]) : (settings.port ?? 22),
        username,
        auth: sshAuth(settings, address, username, options),
        hostKeyAlias: settings.hostKeyAlias,
        jump: before,
      });
      via = key;
    }
    return via;
  };

  const settings = lookup(listed[0]!);
  const addresses = listed.map((alias, index) => hostNameOf(alias, index === 0 ? settings : lookup(alias)));
  const username = entry.username ?? settings.user ?? localUser(options.env);
  return {
    target: {
      label,
      addresses,
      port: entry.port ?? settings.port ?? 22,
      username,
      auth: entry.auth ?? sshAuth(settings, addresses[0]!, username, options),
      hostKeyFingerprint: entry.hostKeyFingerprint,
      hostKeyAlias: settings.hostKeyAlias,
      jump: entry.jump ?? (settings.proxyJump ? addHops(settings.proxyJump, 0) : undefined),
    },
    hops,
  };
}
