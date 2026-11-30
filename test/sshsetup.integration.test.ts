import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../src/config.js';
import { exec } from '../src/ssh/exec.js';
import { ConnectionPool } from '../src/ssh/pool.js';
import { startTestSshServer, TEST_PASSWORD, TEST_USER, type TestSshServer } from './helpers/sshServer.js';

/**
 * Jump hosts and hosts described by an OpenSSH client configuration, against
 * the in-process server. One server plays both parts of a jump: it is asked to
 * connect onward to itself, and counts those requests.
 */
describe('with an existing SSH setup', () => {
  let server: TestSshServer;
  let dir: string;
  let knownHostsPath: string;
  const pools: ConnectionPool[] = [];

  beforeAll(async () => {
    server = await startTestSshServer();
    dir = mkdtempSync(join(tmpdir(), 'mcp-ssh-setup-'));
    knownHostsPath = join(dir, 'known_hosts');
    writeFileSync(knownHostsPath, `${server.knownHostsLine('127.0.0.1')}\n`);
  });

  afterEach(async () => {
    for (const pool of pools.splice(0)) await pool.closeAll();
  });

  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const uptime = async (pool: ConnectionPool, name: string) =>
    (await exec(await pool.get(name), 'uptime', { timeoutMs: 5_000, maxOutputBytes: 1024 })).stdout.text;

  const until = async (condition: () => boolean) => {
    for (let waited = 0; !condition() && waited < 3_000; waited += 20) await new Promise((done) => setTimeout(done, 20));
    return condition();
  };

  describe('and a jump host from the host registry', () => {
    const direct = (extra: Partial<Config['hosts'][string]> = {}) => ({
      host: '127.0.0.1' as string | string[],
      port: server.port,
      username: TEST_USER,
      auth: { type: 'password' as const, env: 'TEST_PASSWORD' },
      hostKeyFingerprint: server.fingerprint,
      shell: 'posix' as const,
      ...extra,
    });
    const poolFor = (hosts: Config['hosts']) => {
      const pool = new ConnectionPool({ hosts }, { env: { TEST_PASSWORD }, knownHostsPath: join(dir, 'none') });
      pools.push(pool);
      return pool;
    };

    it('reaches a host through its jump host and shares the jump connection', async () => {
      const pool = poolFor({ gate: direct(), inner: direct({ jump: 'gate' }), other: direct({ jump: 'gate' }) });
      const before = server.forwarded();
      expect(await uptime(pool, 'inner')).toBe('ran: uptime\n');
      expect(await uptime(pool, 'other')).toBe('ran: uptime\n');
      expect(server.forwarded() - before).toBe(2);
      expect(pool.isConnected('gate')).toBe(true);
      expect(await pool.get('gate')).toBe(await pool.get('gate'));
    });

    it('tries the next address when the jump host cannot reach the first', async () => {
      const pool = poolFor({ gate: direct(), inner: direct({ host: ['::1', '127.0.0.1'], jump: 'gate' }) });
      expect(await uptime(pool, 'inner')).toBe('ran: uptime\n');
      expect(pool.connectedAddress('inner')).toBe('127.0.0.1');
    });

    it('still checks the host key of a host reached through a jump host', async () => {
      const wrong = `SHA256:${'A'.repeat(43)}`;
      const pool = poolFor({ gate: direct(), inner: direct({ jump: 'gate', hostKeyFingerprint: wrong }) });
      await expect(pool.get('inner')).rejects.toThrow(/host key for "inner" does not match the pinned hostKeyFingerprint/);
    });

    it('says so when the jump host is the part that failed', async () => {
      const wrong = `SHA256:${'A'.repeat(43)}`;
      const pool = poolFor({ gate: direct({ hostKeyFingerprint: wrong }), inner: direct({ jump: 'gate' }) });
      await expect(pool.get('inner')).rejects.toThrow(
        /could not connect to "inner" because its jump host "gate" failed: host key for "gate" does not match/,
      );
    });

    it('loses the connection when the jump host connection goes', async () => {
      const pool = poolFor({ gate: direct(), inner: direct({ jump: 'gate' }) });
      await pool.get('inner');
      pool.drop('gate');
      expect(await until(() => !pool.isConnected('inner'))).toBe(true);
      // The next call opens both again.
      expect(await uptime(pool, 'inner')).toBe('ran: uptime\n');
    });

    it('refuses a jump host that is not configured, and a loop', () => {
      const host = (jump: string) => ({ host: 'h', username: 'u', jump });
      expect(() => parseConfig(JSON.stringify({ hosts: { a: host('missing') } }))).toThrow(/jump host "missing" is not a configured host/);
      expect(() => parseConfig(JSON.stringify({ hosts: { a: host('b'), b: host('a') } }))).toThrow(/jump hosts form a loop/);
      expect(() => parseConfig(JSON.stringify({ hosts: { a: host('a') } }))).toThrow(/jump hosts form a loop/);
    });
  });

  describe('and hosts described in an OpenSSH configuration', () => {
    /** A quoted path, so a space or a backslash in it survives. */
    const quoted = (path: string) => `"${path}"`;
    const block = (name: string, lines: string[]) => [`Host ${name}`, ...lines.map((line) => `  ${line}`)].join('\n');
    const settings = (extra: string[] = []) => [
      'HostName 127.0.0.1',
      `Port ${server.port}`,
      `User ${TEST_USER}`,
      `IdentityFile ${quoted(server.clientKeyPath)}`,
      'IdentityAgent none',
      ...extra,
    ];
    const usesConfig = { host: 'box', sshConfig: true };

    let files = 0;
    const poolFor = (sshConfig: string, hosts: unknown, options: { env?: NodeJS.ProcessEnv; knownHosts?: string } = {}) => {
      const sshConfigPath = join(dir, `config-${files++}`);
      writeFileSync(sshConfigPath, `${sshConfig}\n`);
      const pool = new ConnectionPool(parseConfig(JSON.stringify({ hosts })), {
        env: options.env ?? {},
        knownHostsPath: options.knownHosts ?? knownHostsPath,
        sshConfigPath,
      });
      pools.push(pool);
      return pool;
    };

    it('takes the address, port, user and key from the configuration', async () => {
      const pool = poolFor(block('box', settings()), { box: usesConfig });
      expect(pool.describe('box')).toMatchObject({ addresses: ['127.0.0.1'], port: server.port, username: TEST_USER });
      expect(await uptime(pool, 'box')).toBe('ran: uptime\n');
    });

    it('lets the host entry override the configuration', async () => {
      const sshConfig = block('box', ['HostName 127.0.0.1', 'Port 1', 'User somebody-else']);
      const entry = { ...usesConfig, port: server.port, username: TEST_USER, auth: { type: 'password', env: 'TEST_PASSWORD' } };
      const pool = poolFor(sshConfig, { box: entry }, { env: { TEST_PASSWORD } });
      expect(await uptime(pool, 'box')).toBe('ran: uptime\n');
    });

    it('ignores the configuration for a host that did not ask for it', () => {
      const pool = poolFor(block('box', settings()), { box: { host: 'box', username: 'me' } });
      expect(pool.describe('box')).toMatchObject({ addresses: ['box'], port: 22, username: 'me' });
    });

    it('requires a user name only when the configuration is not used', () => {
      expect(() => parseConfig('{"hosts":{"box":{"host":"box"}}}')).toThrow(/username is required unless sshConfig is true/);
    });

    it('follows ProxyJump without making the jump host reachable by name', async () => {
      const sshConfig = [block('inner', settings(['ProxyJump gate'])), block('gate', settings())].join('\n');
      const pool = poolFor(sshConfig, { inner: { host: 'inner', sshConfig: true } });
      const before = server.forwarded();
      expect(await uptime(pool, 'inner')).toBe('ran: uptime\n');
      expect(server.forwarded() - before).toBe(1);
      await expect(pool.get('gate')).rejects.toThrow(/unknown host "gate"/);
      await expect(pool.get('hop:>gate')).rejects.toThrow(/unknown host/);
    });

    it('stops at a ProxyJump loop', async () => {
      const sshConfig = [block('a', settings(['ProxyJump b'])), block('b', settings(['ProxyJump a']))].join('\n');
      const pool = poolFor(sshConfig, { a: { host: 'a', sshConfig: true } });
      await expect(pool.get('a')).rejects.toThrow(/ProxyJump .* deep/);
    });

    it('looks the host key up under HostKeyAlias', async () => {
      const knownHosts = join(dir, 'known_hosts_alias');
      writeFileSync(knownHosts, `${server.knownHostsLine('127.0.0.1').replace(/^\S+/, 'box-key')}\n`);
      const pool = poolFor(block('box', settings(['HostKeyAlias Box-Key'])), { box: usesConfig }, { knownHosts });
      expect(await uptime(pool, 'box')).toBe('ran: uptime\n');
    });

    it('never trusts a host key because the configuration says to', async () => {
      const sshConfig = block('box', settings(['StrictHostKeyChecking no', 'UserKnownHostsFile /dev/null']));
      const pool = poolFor(sshConfig, { box: usesConfig }, { knownHosts: join(dir, 'none') });
      await expect(pool.get('box')).rejects.toThrow(/not trusted yet/);
    });

    it('goes on to a key file when the agent cannot be used', async () => {
      const noAgent = `IdentityAgent ${quoted(join(dir, 'no-agent.sock'))}`;
      const lines = settings().map((line) => (line === 'IdentityAgent none' ? noAgent : line));
      const pool = poolFor(block('box', lines), { box: usesConfig });
      expect(await uptime(pool, 'box')).toBe('ran: uptime\n');
    });

    it('passes over a key file that needs a passphrase', async () => {
      const locked = join(dir, 'id_locked');
      writeFileSync(locked, ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'not-used', cipher: 'aes256-ctr', rounds: 16 }).private);
      const lines = ['HostName 127.0.0.1', `Port ${server.port}`, `User ${TEST_USER}`, 'IdentityAgent none', `IdentityFile ${quoted(locked)}`];
      const onlyLocked = poolFor(block('box', lines), { box: usesConfig });
      await expect(onlyLocked.get('box')).rejects.toThrow(/no way to log in to "box"/);

      const both = poolFor(block('box', [...lines, `IdentityFile ${quoted(server.clientKeyPath)}`]), { box: usesConfig });
      expect(await uptime(both, 'box')).toBe('ran: uptime\n');
    });
  });
});
