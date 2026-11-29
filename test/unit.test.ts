import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hostAddresses, parseConfig } from '../src/config.js';
import { BoundedOutput } from '../src/output.js';
import { shellQuote, withCwd } from '../src/ssh/exec.js';
import { checkKnownHosts, fingerprint } from '../src/ssh/hostkey.js';

describe('BoundedOutput', () => {
  it('returns everything when under the cap', () => {
    const output = new BoundedOutput(10);
    output.push(Buffer.from('hello'));
    output.push(Buffer.from('world'));
    expect(output.result()).toEqual({ text: 'helloworld', totalBytes: 10, truncated: false });
  });

  it('keeps the head and tail and drops the middle', () => {
    const output = new BoundedOutput(6);
    for (const chunk of ['ab', 'cdef', 'ghij', 'kl']) output.push(Buffer.from(chunk));
    expect(output.result()).toEqual({
      text: 'abc\n[... 6 bytes omitted ...]\njkl',
      totalBytes: 12,
      truncated: true,
    });
  });
});

describe('shellQuote', () => {
  it('quotes spaces and embedded single quotes', () => {
    expect(shellQuote('/srv/my app')).toBe(`'/srv/my app'`);
    expect(shellQuote(`it's; rm -rf /`)).toBe(`'it'\\''s; rm -rf /'`);
  });
});

describe('withCwd', () => {
  it('uses cd -- with single quotes for posix shells', () => {
    expect(withCwd('ls', '/srv/my app', 'posix')).toBe(`cd -- '/srv/my app' && ls`);
  });

  it('uses cd /d with double quotes for cmd', () => {
    expect(withCwd('dir', 'D:\\My Files', 'cmd')).toBe('cd /d "D:\\My Files" && dir');
  });

  it('rejects a cmd path that would break out of its quotes', () => {
    expect(() => withCwd('dir', 'C:\\a" & del x & "', 'cmd')).toThrow(/double quotes/);
  });
});

describe('parseConfig', () => {
  it('applies defaults', () => {
    const config = parseConfig('{"hosts":{"web1":{"host":"192.0.2.10","username":"deploy"}}}');
    expect(config.hosts.web1).toEqual({
      host: '192.0.2.10',
      port: 22,
      username: 'deploy',
      auth: { type: 'agent' },
      shell: 'posix',
    });
  });

  it('accepts a list of addresses for one host and keeps their order', () => {
    const config = parseConfig('{"hosts":{"web1":{"host":["web1.example.com","192.0.2.10"],"username":"deploy"}}}');
    expect(hostAddresses(config.hosts.web1!)).toEqual(['web1.example.com', '192.0.2.10']);
    const single = parseConfig('{"hosts":{"web1":{"host":"192.0.2.10","username":"deploy"}}}');
    expect(hostAddresses(single.hosts.web1!)).toEqual(['192.0.2.10']);
  });

  it('rejects an empty address list and an empty address', () => {
    expect(() => parseConfig('{"hosts":{"web1":{"host":[],"username":"u"}}}')).toThrow(/invalid config/);
    expect(() => parseConfig('{"hosts":{"web1":{"host":["h",""],"username":"u"}}}')).toThrow(/invalid config/);
  });

  it('rejects unknown fields, so a password cannot be put in the file', () => {
    const json = '{"hosts":{"web1":{"host":"h","username":"u","password":"hunter2"}}}';
    expect(() => parseConfig(json)).toThrow(/invalid config/);
  });

  it('rejects malformed fingerprints', () => {
    const json = '{"hosts":{"web1":{"host":"h","username":"u","hostKeyFingerprint":"aa:bb"}}}';
    expect(() => parseConfig(json)).toThrow(/fingerprint/);
  });
});

describe('host keys', () => {
  // A public key blob only needs a length-prefixed type name for these checks.
  const blob = (type: string, body: string) => {
    const name = Buffer.from(type);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(name.length);
    return Buffer.concat([length, name, Buffer.from(body)]);
  };
  const key = blob('ssh-ed25519', 'key-one');
  const other = blob('ssh-ed25519', 'key-two');
  const line = (hosts: string, k: Buffer) => `${hosts} ssh-ed25519 ${k.toString('base64')}`;

  it('formats fingerprints like OpenSSH', () => {
    expect(fingerprint(key)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('trusts a listed key and flags a changed one', () => {
    const file = `# comment\n${line('example.com,192.0.2.10', key)}\n`;
    expect(checkKnownHosts(file, 'example.com', 22, key)).toBe('trusted');
    expect(checkKnownHosts(file, '192.0.2.10', 22, key)).toBe('trusted');
    expect(checkKnownHosts(file, 'example.com', 22, other)).toBe('changed');
    expect(checkKnownHosts(file, 'elsewhere.com', 22, key)).toBe('unknown');
  });

  it('uses the bracketed form for non-default ports', () => {
    const file = line('[example.com]:2222', key);
    expect(checkKnownHosts(file, 'example.com', 2222, key)).toBe('trusted');
    expect(checkKnownHosts(file, 'example.com', 22, key)).toBe('unknown');
  });

  it('matches hashed host names', () => {
    const salt = Buffer.from('0123456789abcdefghij');
    const hash = createHmac('sha1', salt).update('example.com').digest('base64');
    const file = line(`|1|${salt.toString('base64')}|${hash}`, key);
    expect(checkKnownHosts(file, 'example.com', 22, key)).toBe('trusted');
    expect(checkKnownHosts(file, 'other.com', 22, key)).toBe('unknown');
  });

  it('refuses revoked keys even when the host also lists them', () => {
    const file = `${line('example.com', key)}\n@revoked ${line('*', key)}`;
    expect(checkKnownHosts(file, 'example.com', 22, key)).toBe('revoked');
  });
});
