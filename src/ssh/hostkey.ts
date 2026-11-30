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

/** Matches text against an OpenSSH pattern, where `*` stands for any run of characters and `?` for one. */
export function matchesPattern(pattern: string, text: string): boolean {
  if (!/[*?]/.test(pattern)) return pattern === text;
  const source = pattern
    .split('')
    .map((char) => (char === '*' ? '.*' : char === '?' ? '.' : /[A-Za-z0-9]/.test(char) ? char : `\\${char}`))
    .join('');
  return new RegExp(`^${source}$`, 's').test(text);
}

/**
 * Whether a list of OpenSSH patterns selects a name: at least one pattern must
 * match, and none of those written with a leading `!` may.
 */
export function matchesPatternList(patterns: string[], name: string): boolean {
  let matched = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (matchesPattern(pattern.slice(1), name)) return false;
    } else if (matchesPattern(pattern, name)) {
      matched = true;
    }
  }
  return matched;
}

/** Whether the host field of a known_hosts line selects a name (which is already lower case). */
function hostsMatch(hosts: string, name: string): boolean {
  const plain: string[] = [];
  for (const pattern of hosts.split(',')) {
    if (!pattern.startsWith('|1|')) {
      plain.push(pattern.toLowerCase());
      continue;
    }
    const [, , salt, hash] = pattern.split('|');
    if (!salt || !hash) continue;
    if (createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash) return true;
  }
  return matchesPatternList(plain, name);
}

/** The name a host is recorded under in known_hosts: lower case, with the port unless it is 22. */
export function knownHostsName(host: string, port: number): string {
  const lower = host.toLowerCase();
  return port === 22 ? lower : `[${lower}]:${port}`;
}

/**
 * Checks a server's host key against the text of OpenSSH `known_hosts` files.
 * `name` is the form the host is recorded under (see `knownHostsName`).
 * Supports plain, wildcard, negated and hashed host entries and `@revoked`
 * markers. Names are compared without regard to case, as OpenSSH does.
 * `@cert-authority` lines are not matched.
 */
export function checkKnownHosts(knownHosts: string, name: string, key: Buffer): KnownHostsVerdict {
  const lookup = name.toLowerCase();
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
    if (!hostsMatch(hosts, lookup)) continue;
    if (entryKey === blob) verdict = 'trusted';
    else if (entryType === type && verdict === 'unknown') verdict = 'changed';
  }
  return verdict;
}
