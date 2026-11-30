import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hostAddresses, parseConfig } from '../src/config.js';
import { BoundedOutput } from '../src/output.js';
import { shellQuote, withCwd } from '../src/ssh/exec.js';
import { checkKnownHosts, fingerprint, knownHostsName, matchesPattern } from '../src/ssh/hostkey.js';
import { lookupSshConfig } from '../src/ssh/sshconfig.js';
import { resolveTarget } from '../src/ssh/target.js';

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
    expect(config.hosts.web1).toEqual({ host: '192.0.2.10', username: 'deploy', shell: 'posix' });
    // The port and the way to log in are filled in when the host is resolved, so that an
    // OpenSSH configuration can supply them for a host that asks for it.
    const { target } = resolveTarget('web1', config, { sshConfigFiles: [], env: {} });
    expect(target).toMatchObject({ addresses: ['192.0.2.10'], port: 22, username: 'deploy', auth: { type: 'agent' } });
    expect(target.jump).toBeUndefined();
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
    expect(checkKnownHosts(file, knownHostsName('example.com', 22), key)).toBe('trusted');
    expect(checkKnownHosts(file, knownHostsName('192.0.2.10', 22), key)).toBe('trusted');
    expect(checkKnownHosts(file, knownHostsName('example.com', 22), other)).toBe('changed');
    expect(checkKnownHosts(file, knownHostsName('elsewhere.com', 22), key)).toBe('unknown');
  });

  it('uses the bracketed form for non-default ports', () => {
    const file = line('[example.com]:2222', key);
    expect(checkKnownHosts(file, knownHostsName('example.com', 2222), key)).toBe('trusted');
    expect(checkKnownHosts(file, knownHostsName('example.com', 22), key)).toBe('unknown');
  });

  it('matches hashed host names', () => {
    const salt = Buffer.from('0123456789abcdefghij');
    const hash = createHmac('sha1', salt).update('example.com').digest('base64');
    const file = line(`|1|${salt.toString('base64')}|${hash}`, key);
    expect(checkKnownHosts(file, knownHostsName('example.com', 22), key)).toBe('trusted');
    expect(checkKnownHosts(file, knownHostsName('other.com', 22), key)).toBe('unknown');
  });

  it('ignores the case of a host name, as OpenSSH does', () => {
    expect(checkKnownHosts(line('example.com', key), knownHostsName('Example.COM', 22), key)).toBe('trusted');
    expect(checkKnownHosts(line('Example.com', key), knownHostsName('example.com', 22), key)).toBe('trusted');
    const salt = Buffer.from('0123456789abcdefghij');
    const hash = createHmac('sha1', salt).update('[example.com]:2222').digest('base64');
    const hashed = line(`|1|${salt.toString('base64')}|${hash}`, key);
    expect(checkKnownHosts(hashed, knownHostsName('EXAMPLE.com', 2222), key)).toBe('trusted');
  });

  it('matches wildcard patterns, and lets a negated pattern exclude a host', () => {
    expect(matchesPattern('*.example.com', 'web1.example.com')).toBe(true);
    expect(matchesPattern('*.example.com', 'example.com')).toBe(false);
    expect(matchesPattern('web?', 'web1')).toBe(true);
    expect(matchesPattern('web?', 'web10')).toBe(false);
    // A dot is a dot, not "any character".
    expect(matchesPattern('*.example.com', 'web1.exampleXcom')).toBe(false);

    const file = line('*.example.com,!bad.example.com', key);
    expect(checkKnownHosts(file, knownHostsName('web1.example.com', 22), key)).toBe('trusted');
    expect(checkKnownHosts(file, knownHostsName('web1.example.com', 22), other)).toBe('changed');
    expect(checkKnownHosts(file, knownHostsName('bad.example.com', 22), key)).toBe('unknown');
    expect(checkKnownHosts(file, knownHostsName('elsewhere.org', 22), key)).toBe('unknown');
    expect(checkKnownHosts(line('[*.example.com]:2222', key), knownHostsName('web1.example.com', 2222), key)).toBe('trusted');
  });

  it('does not treat a certificate authority line as a trusted key', () => {
    expect(checkKnownHosts(`@cert-authority ${line('*', key)}`, knownHostsName('example.com', 22), key)).toBe('unknown');
  });

  it('refuses revoked keys even when the host also lists them', () => {
    const file = `${line('example.com', key)}\n@revoked ${line('*', key)}`;
    expect(checkKnownHosts(file, knownHostsName('example.com', 22), key)).toBe('revoked');
  });
});

describe('OpenSSH client configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-ssh-config-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it('gives the first value found for a setting, and every IdentityFile', () => {
    const path = file(
      'first',
      [
        '# comment',
        'Host web1 web2',
        '  HostName 192.0.2.10',
        '  Port=2222',
        '  identityfile ~/.ssh/one',
        'Host *',
        '  HostName ignored.example.com',
        '  User deploy',
        '  IdentityFile "~/.ssh/two keys"',
      ].join('\n'),
    );
    expect(lookupSshConfig('web2', [path])).toEqual({
      hostName: '192.0.2.10',
      port: 2222,
      user: 'deploy',
      identityFiles: ['~/.ssh/one', '~/.ssh/two keys'],
    });
    expect(lookupSshConfig('other', [path])).toMatchObject({ hostName: 'ignored.example.com', user: 'deploy' });
  });

  it('honours wildcards and negation in Host, without regard to case', () => {
    const path = file('patterns', 'Host *.example.com !db.example.com\n  User web\n');
    expect(lookupSshConfig('App.Example.com', [path]).user).toBe('web');
    expect(lookupSshConfig('db.example.com', [path]).user).toBeUndefined();
    expect(lookupSshConfig('example.org', [path]).user).toBeUndefined();
  });

  it('applies Match all and skips Match blocks it cannot evaluate', () => {
    const path = file('match', 'Match host web1\n  User skipped\nMatch all\n  User everyone\n');
    expect(lookupSshConfig('web1', [path]).user).toBe('everyone');
  });

  it('reads included files, in name order, only where the Include applies', () => {
    mkdirSync(join(dir, 'conf.d'));
    file(join('conf.d', 'b.conf'), 'Host web1\n  User from-b\n  Port 2200\n');
    file(join('conf.d', 'a.conf'), 'Host web1\n  User from-a\n');
    file('extra', 'Host web1\n  ProxyJump gate\n');
    const path = file('main', 'Include conf.d/*.conf\nHost other\n  Include extra\nHost web1\n  User last\n');
    expect(lookupSshConfig('web1', [path])).toEqual({ user: 'from-a', port: 2200, identityFiles: [] });
  });

  it('reads several files in order and puts up with a missing one', () => {
    const user = file('user', 'Host web1\n  User mine\n');
    const system = file('system', 'Host *\n  User theirs\n  Port 2022\n');
    expect(lookupSshConfig('web1', [join(dir, 'absent'), user, system])).toEqual({ user: 'mine', port: 2022, identityFiles: [] });
  });
});
