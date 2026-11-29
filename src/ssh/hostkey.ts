import { createHash, createHmac } from 'node:crypto';

/** The fingerprint OpenSSH prints for a public key blob: `SHA256:<unpadded base64>`. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export type KnownHostsVerdict = 'trusted' | 'changed' | 'revoked' | 'unknown';

/** Reads the algorithm name (e.g. `ssh-ed25519`) from the front of a public key blob. */
function keyType(key: Buffer): string {
  if (key.length < 4) return '';
  return key.subarray(4, 4 + key.readUInt32BE(0)).toString('ascii');
}

function hostMatches(pattern: string, name: string): boolean {
  if (pattern.startsWith('|1|')) {
    const [, , salt, hash] = pattern.split('|');
    if (!salt || !hash) return false;
    const expected = createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64');
    return expected === hash;
  }
  return pattern === name;
}

/**
 * Checks a server's host key against the text of an OpenSSH `known_hosts` file.
 * Supports plain and hashed host entries and `@revoked` markers. Wildcard and
 * negated patterns and `@cert-authority` lines are not matched.
 */
export function checkKnownHosts(
  knownHosts: string,
  host: string,
  port: number,
  key: Buffer,
): KnownHostsVerdict {
  const name = port === 22 ? host : `[${host}]:${port}`;
  const type = keyType(key);
  const blob = key.toString('base64');
  let verdict: KnownHostsVerdict = 'unknown';

  for (const rawLine of knownHosts.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    const marker = fields[0]!.startsWith('@') ? fields.shift() : undefined;
    const [hosts, entryType, entryKey] = fields;
    if (!hosts || !entryType || !entryKey) continue;
    if (marker === '@cert-authority') continue;

    if (marker === '@revoked') {
      if (entryKey === blob) return 'revoked';
      continue;
    }
    if (!hosts.split(',').some((pattern) => hostMatches(pattern, name))) continue;
    if (entryKey === blob) verdict = 'trusted';
    else if (entryType === type && verdict === 'unknown') verdict = 'changed';
  }
  return verdict;
}
