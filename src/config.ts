import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod';

const authSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('agent') }),
  z.strictObject({
    type: z.literal('key'),
    path: z.string().min(1),
    /** Name of the environment variable holding the key's passphrase. */
    passphraseEnv: z.string().min(1).optional(),
  }),
  z.strictObject({
    type: z.literal('password'),
    /** Name of the environment variable holding the password. */
    env: z.string().min(1),
  }),
]);

const hostSchema = z.strictObject({
  /** One address, or several for the same machine, tried in order until one is reachable. */
  host: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(8)]),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1),
  auth: authSchema.default({ type: 'agent' }),
  /** Pins the server's host key, in the `SHA256:...` form `ssh-keygen -lf` prints. */
  hostKeyFingerprint: z
    .string()
    .regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/, 'expected a SHA256:<base64> fingerprint')
    .optional(),
  /** The shell the host runs commands in: `posix` (sh, bash, zsh) or `cmd` (Windows OpenSSH default). */
  shell: z.enum(['posix', 'cmd']).default('posix'),
  description: z.string().optional(),
});

const configSchema = z.strictObject({
  hosts: z.record(
    z.string().regex(/^[A-Za-z0-9._-]+$/, 'host names may use letters, digits, ".", "_" and "-"'),
    hostSchema,
  ),
});

export type HostConfig = z.infer<typeof hostSchema>;
export type Config = z.infer<typeof configSchema>;

/** The addresses to try for a host, in order. */
export function hostAddresses(host: HostConfig): string[] {
  return typeof host.host === 'string' ? [host.host] : host.host;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.MCP_SSH_CONFIG ?? join(homedir(), '.mcp-ssh', 'hosts.json');
}

export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

export function parseConfig(json: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new Error(`config is not valid JSON: ${(error as Error).message}`);
  }
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new Error(`invalid config:\n${z.prettifyError(result.error)}`);
  return result.data;
}

/** Loads the host registry. A missing file yields an empty registry so the server can still start. */
export function loadConfig(path: string): Config {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hosts: {} };
    throw error;
  }
  return parseConfig(json);
}
