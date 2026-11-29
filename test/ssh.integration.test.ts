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

  it('names the configured hosts when asked for an unknown one', async () => {
    await expect(pool.get('nope')).rejects.toThrow(/unknown host "nope". Configured hosts: box/);
  });
});
