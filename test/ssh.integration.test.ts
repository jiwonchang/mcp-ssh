import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { exec } from '../src/ssh/exec.js';
import { ConnectionPool } from '../src/ssh/pool.js';
import { startTestSshServer, TEST_PASSWORD, TEST_USER, type TestSshServer } from './helpers/sshServer.js';

/** Runs the pool and exec code against a real SSH server started in-process. */
describe('against an in-process SSH server', () => {
  let server: TestSshServer;
  let pool: ConnectionPool;
  const options = { env: { TEST_PASSWORD }, knownHostsPath: '/nonexistent/known_hosts' };

  const configFor = (hostKeyFingerprint?: string): Config => ({
    hosts: {
      box: {
        host: '127.0.0.1',
        port: server.port,
        username: TEST_USER,
        auth: { type: 'password', env: 'TEST_PASSWORD' },
        hostKeyFingerprint,
        shell: 'posix',
      },
    },
  });

  beforeAll(async () => {
    server = await startTestSshServer();
    pool = new ConnectionPool(configFor(server.fingerprint), options);
  });

  afterAll(async () => {
    await pool.closeAll();
    await server.close();
  });

  const run = async (command: string, timeoutMs = 5_000, cwd?: string) =>
    exec(await pool.get('box'), command, { timeoutMs, maxOutputBytes: 1024, cwd });

  it('runs a command and captures stdout and the exit code', async () => {
    const result = await run('uptime');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.text).toBe('ran: uptime\n');
    expect(result.timedOut).toBe(false);
  });

  it('reports a non-zero exit code and stderr', async () => {
    const result = await run('fail');
    expect(result.exitCode).toBe(3);
    expect(result.stderr.text).toBe('boom\n');
  });

  it('prefixes a quoted cd when cwd is given', async () => {
    const result = await run('ls', 5_000, "/srv/it's here");
    expect(result.stdout.text).toBe(`ran: cd -- '/srv/it'\\''s here' && ls\n`);
  });

  it('reuses one connection across calls', async () => {
    expect(await pool.get('box')).toBe(await pool.get('box'));
    expect(pool.isConnected('box')).toBe(true);
  });

  it('replaces the connection on reconnect and closes the old one', async () => {
    const before = await pool.get('box');
    const closed = new Promise<void>((resolve) => before.once('close', () => resolve()));

    const after = await pool.reconnect('box');
    expect(after).not.toBe(before);
    await closed;

    // The old connection closing must not make the pool forget the new one.
    expect(await pool.get('box')).toBe(after);
    expect((await run('uptime')).stdout.text).toBe('ran: uptime\n');
  });

  it('connects on reconnect when no connection is open', async () => {
    const fresh = new ConnectionPool(configFor(server.fingerprint), options);
    expect(fresh.isConnected('box')).toBe(false);
    await fresh.reconnect('box');
    expect(fresh.isConnected('box')).toBe(true);
    await fresh.closeAll();
  });

  it('names the configured hosts when asked to reconnect to an unknown one', async () => {
    await expect(pool.reconnect('nope')).rejects.toThrow(/unknown host "nope"/);
  });

  it('gives up on a command that outlives its timeout', async () => {
    const result = await run('hang', 200);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it('times out when the host never answers the request to run a command', async () => {
    const result = await run('noreply', 200);
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(2_000);
  });

  it('refuses a host whose key does not match the pinned fingerprint', async () => {
    const wrong = `SHA256:${'A'.repeat(43)}`;
    const strict = new ConnectionPool(configFor(wrong), options);
    await expect(strict.get('box')).rejects.toThrow(/does not match the pinned hostKeyFingerprint/);
  });

  it('refuses a host that is neither pinned nor in known_hosts', async () => {
    const unpinned = new ConnectionPool(configFor(), options);
    await expect(unpinned.get('box')).rejects.toThrow(/not trusted yet/);
  });

  it('rejects a wrong password', async () => {
    const badEnv = { ...options, env: { TEST_PASSWORD: 'wrong' } };
    const denied = new ConnectionPool(configFor(server.fingerprint), badEnv);
    await expect(denied.get('box')).rejects.toThrow(/could not connect to "box"/);
  });

  describe('with several addresses for one host', () => {
    // Two addresses that fail at once on every system: the test server listens on IPv4 only, so the
    // IPv6 loopback refuses the connection, and a name under .invalid never resolves. Other IPv4
    // loopback addresses such as 127.0.0.2 will not do: macOS does not answer on them, so a
    // connection there waits for the whole timeout.
    const dead = '::1';
    const alsoDead = 'no-such-host.invalid';
    const live = '127.0.0.1';

    const poolFor = (addresses: string[], fingerprint = server.fingerprint, poolOptions = options) => {
      const config = configFor(fingerprint);
      config.hosts.box!.host = addresses;
      return new ConnectionPool(config, poolOptions);
    };

    it('uses the next address when the first does not answer', async () => {
      const fallback = poolFor([dead, live]);
      const result = await exec(await fallback.get('box'), 'uptime', { timeoutMs: 5_000, maxOutputBytes: 1024 });
      expect(result.stdout.text).toBe('ran: uptime\n');
      expect(fallback.connectedAddress('box')).toBe(live);
      await fallback.closeAll();
      expect(fallback.connectedAddress('box')).toBeUndefined();
    }, 20_000);

    it('uses the first address when it answers', async () => {
      const first = poolFor([live, dead]);
      await first.get('box');
      expect(first.connectedAddress('box')).toBe(live);
      await first.closeAll();
    });

    it('lists every address and its failure when none answers', async () => {
      const none = poolFor([dead, alsoDead]);
      const error = await none.get('box').then(
        () => undefined,
        (reason: Error) => reason,
      );
      expect(error?.message).toMatch(/^could not connect to "box": no address answered: /);
      expect(error?.message).toContain(`${dead} (`);
      expect(error?.message).toContain(`${alsoDead} (`);
      expect(none.isConnected('box')).toBe(false);
    }, 30_000);

    it('does not move on from an address whose host key is not trusted', async () => {
      const wrong = `SHA256:${'A'.repeat(43)}`;
      const error = await poolFor([live, dead], wrong)
        .get('box')
        .then(
          () => undefined,
          (reason: Error) => reason,
        );
      expect(error?.message).toMatch(/host key for "box" \(at 127\.0\.0\.1\) does not match the pinned/);
      expect(error?.message).not.toContain(dead);
    });

    it('does not move on from an address that refuses the login', async () => {
      const badEnv = { ...options, env: { TEST_PASSWORD: 'wrong' } };
      const error = await poolFor([live, dead], server.fingerprint, badEnv)
        .get('box')
        .then(
          () => undefined,
          (reason: Error) => reason,
        );
      expect(error?.message).toMatch(/^could not connect to "box" \(at 127\.0\.0\.1\): /);
      expect(error?.message).not.toContain(dead);
    });
  });

  it('names the configured hosts when asked for an unknown one', async () => {
    await expect(pool.get('nope')).rejects.toThrow(/unknown host "nope". Configured hosts: box/);
  });
});
