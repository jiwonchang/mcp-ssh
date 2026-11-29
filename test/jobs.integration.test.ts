import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { jobSettings, newJobState, runJob, type JobSpec, type JobState } from '../src/jobs/engine.js';
import { ConnectionPool } from '../src/ssh/pool.js';
import { startTestSshServer, TEST_PASSWORD, TEST_USER, type TestSshServer } from './helpers/sshServer.js';

/** Runs the background transfer engine against the in-process SSH server, with failures injected. */
describe('background transfer engine', () => {
  let server: TestSshServer;
  let pool: ConnectionPool;
  let local: string;
  const defaults = { ...jobSettings };

  beforeAll(async () => {
    server = await startTestSshServer();
    const config: Config = {
      hosts: {
        box: {
          host: '127.0.0.1',
          port: server.port,
          username: TEST_USER,
          auth: { type: 'password', env: 'TEST_PASSWORD' },
          hostKeyFingerprint: server.fingerprint,
          shell: 'posix',
        },
      },
    };
    pool = new ConnectionPool(config, { env: { TEST_PASSWORD }, knownHostsPath: '/nonexistent/known_hosts' });
    local = mkdtempSync(join(tmpdir(), 'mcp-ssh-jobs-'));
    Object.assign(jobSettings, { retryDelayMs: 20, reconnectDelayMs: 20, reconnectDelayMaxMs: 100 });
  });

  afterEach(() => {
    server.hooks.onWrite = undefined;
  });

  afterAll(async () => {
    Object.assign(jobSettings, defaults);
    await pool.closeAll();
    await server.close();
    rmSync(local, { recursive: true, force: true });
  });

  const remote = (...parts: string[]) => join(server.root, ...parts);
  let serial = 0;
  const run = async (spec: Partial<JobSpec> & Pick<JobSpec, 'direction' | 'localPath' | 'remotePath'>, cancelled = () => false) => {
    const state: JobState = newJobState({
      id: `t-test-${String(serial++).padStart(6, '0')}`,
      host: 'box',
      overwrite: false,
      verify: false,
      maxIdleHours: 1,
      ...spec,
    });
    await runJob(state, pool, cancelled);
    return state;
  };
  const leftovers = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.includes('.mcp-ssh-'));

  const makeTree = (name: string) => {
    const source = join(local, name);
    const files = new Map<string, Buffer>();
    for (let d = 0; d < 4; d++) {
      mkdirSync(join(source, `d${d}`, 'inner'), { recursive: true });
      for (let f = 0; f < 10; f++) {
        const body = randomBytes(f * 5000);
        writeFileSync(join(source, `d${d}`, 'inner', `f${f}.bin`), body);
        files.set(`d${d}/inner/f${f}.bin`, body);
      }
    }
    mkdirSync(join(source, 'empty'));
    return { source, files };
  };

  it('uploads a tree and downloads it back with checksums verified', async () => {
    const { source, files } = makeTree('tree');
    const up = await run({ direction: 'upload', localPath: source, remotePath: '/tree', verify: true });
    expect(up).toMatchObject({ status: 'completed', filesTotal: 40, filesCopied: 40, filesSkipped: 0, filesFailed: 0, retries: 0 });
    expect(up.bytesDone).toBe(up.bytesTotal);
    for (const [path, body] of files) expect(readFileSync(remote('tree', ...path.split('/'))).equals(body)).toBe(true);
    expect(existsSync(remote('tree', 'empty'))).toBe(true);
    expect(leftovers(server.root)).toEqual([]);

    const back = join(local, 'tree-back');
    const down = await run({ direction: 'download', localPath: back, remotePath: '/tree', verify: true });
    expect(down).toMatchObject({ status: 'completed', filesCopied: 40, filesFailed: 0, retries: 0 });
    for (const [path, body] of files) expect(readFileSync(join(back, ...path.split('/'))).equals(body)).toBe(true);
    expect(existsSync(join(back, 'empty'))).toBe(true);
    expect(leftovers(back)).toEqual([]);

    const again = await run({ direction: 'upload', localPath: source, remotePath: '/tree' });
    expect(again).toMatchObject({ status: 'completed', filesCopied: 0, filesSkipped: 40 });
  });

  it('copies everything else when one file cannot be copied, and reports that file', async () => {
    const source = join(local, 'partial');
    mkdirSync(source);
    for (let f = 0; f < 12; f++) writeFileSync(join(source, `f${f}.txt`), `file ${f}`);
    writeFileSync(join(source, 'deny-me.txt'), 'the host refuses this one');

    const state = await run({ direction: 'upload', localPath: source, remotePath: '/partial' });
    expect(state).toMatchObject({ status: 'completed_with_failures', filesTotal: 13, filesCopied: 12, filesFailed: 1 });
    expect(state.failures).toEqual([{ path: 'deny-me.txt', error: expect.any(String), attempts: jobSettings.fileAttempts }]);
    expect(readdirSync(remote('partial')).sort()).toEqual(Array.from({ length: 12 }, (_, f) => `f${f}.txt`).sort());
  });

  it('reconnects after the connection is cut and continues a large file where it stopped', async () => {
    const source = join(local, 'big.bin');
    const body = randomBytes(6 * 1024 * 1024);
    writeFileSync(source, body);

    const offsets: number[] = [];
    let cut = false;
    server.hooks.onWrite = (_path, offset) => {
      offsets.push(offset);
      if (!cut && offset >= 3 * 1024 * 1024) {
        cut = true;
        server.dropConnections();
      }
    };

    const state = await run({ direction: 'upload', localPath: source, remotePath: '/resumed/big.bin', verify: true });
    expect(state).toMatchObject({ status: 'completed', filesCopied: 1, filesFailed: 0, retries: 0 });
    expect(state.reconnects).toBeGreaterThanOrEqual(1);
    expect(readFileSync(remote('resumed', 'big.bin')).equals(body)).toBe(true);
    // The start of the file was sent once only: the second attempt continued instead of starting over.
    expect(offsets.filter((offset) => offset === 0)).toHaveLength(1);
    expect(leftovers(server.root)).toEqual([]);
  });

  it('leaves a destination file of a different size alone and reports it', async () => {
    const source = join(local, 'conflict');
    mkdirSync(source);
    writeFileSync(join(source, 'same.txt'), 'identical');
    writeFileSync(join(source, 'differs.txt'), 'the local version');
    mkdirSync(remote('conflict'));
    writeFileSync(remote('conflict', 'same.txt'), 'identical');
    writeFileSync(remote('conflict', 'differs.txt'), 'host');

    const kept = await run({ direction: 'upload', localPath: source, remotePath: '/conflict' });
    expect(kept).toMatchObject({ status: 'completed_with_failures', filesSkipped: 1, filesFailed: 1 });
    expect(kept.failures[0]).toMatchObject({ path: 'differs.txt', attempts: 1 });
    expect(kept.failures[0]!.error).toMatch(/different size/);
    expect(readFileSync(remote('conflict', 'differs.txt'), 'utf8')).toBe('host');

    const replaced = await run({ direction: 'upload', localPath: source, remotePath: '/conflict', overwrite: true });
    expect(replaced).toMatchObject({ status: 'completed', filesCopied: 2 });
    expect(readFileSync(remote('conflict', 'differs.txt'), 'utf8')).toBe('the local version');
  });

  it('stops when cancelled and cleans up the file in progress', async () => {
    const source = join(local, 'cancel.bin');
    writeFileSync(source, randomBytes(4 * 1024 * 1024));
    let cancelled = false;
    server.hooks.onWrite = (_path, offset) => {
      if (offset >= 1024 * 1024) cancelled = true;
    };

    const state = await run({ direction: 'upload', localPath: source, remotePath: '/cancel.bin' }, () => cancelled);
    expect(state.status).toBe('cancelled');
    expect(existsSync(remote('cancel.bin'))).toBe(false);
    expect(leftovers(server.root)).toEqual([]);
  });

  it('gives up when nothing has been copied for the no-progress limit', async () => {
    const source = join(local, 'stuck.bin');
    writeFileSync(source, randomBytes(2 * 1024 * 1024));
    // The host accepts the connection but drops it at every write, so no byte is ever acknowledged.
    server.hooks.onWrite = () => server.dropConnections();

    const state = await run({ direction: 'upload', localPath: source, remotePath: '/stuck.bin', maxIdleHours: 0.5 / 3600 });
    expect(state.status).toBe('failed');
    expect(state.message).toMatch(/no progress/);
    expect(state.reconnects).toBeGreaterThanOrEqual(1);
    expect(existsSync(remote('stuck.bin'))).toBe(false);
    // The host could not be reached to tidy up, so the partial file stays, under its temporary name only.
    expect(leftovers(server.root)).toEqual(['stuck.bin.mcp-ssh-part']);
    rmSync(remote('stuck.bin.mcp-ssh-part'));
  });

  it('stops a healthy copy at the total time limit, and only when one is set', async () => {
    const source = join(local, 'long.bin');
    writeFileSync(source, randomBytes(4 * 1024 * 1024));
    const state = newJobState({
      id: 't-test-limit0',
      host: 'box',
      direction: 'upload',
      localPath: source,
      remotePath: '/long.bin',
      overwrite: false,
      verify: false,
      maxIdleHours: 1,
      maxHours: 1,
    });
    // Part way through, move the recorded start two hours back: the copy is now past its limit while still working.
    server.hooks.onWrite = (_path, offset) => {
      if (offset >= 1024 * 1024) state.startedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    };
    await runJob(state, pool, () => false);
    expect(state.status).toBe('failed');
    expect(state.message).toMatch(/total time limit/);
    expect(existsSync(remote('long.bin'))).toBe(false);
    expect(leftovers(server.root)).toEqual([]);

    // Without a total limit the same late start changes nothing.
    const unlimited = newJobState({ ...state.spec, id: 't-test-limit1', maxHours: undefined });
    unlimited.startedAt = new Date(Date.now() - 200 * 3_600_000).toISOString();
    server.hooks.onWrite = undefined;
    await runJob(unlimited, pool, () => false);
    expect(unlimited).toMatchObject({ status: 'completed', filesCopied: 1 });
  });

  it('fails at once when the source does not exist or the host is unknown', async () => {
    const missing = await run({ direction: 'upload', localPath: join(local, 'nope'), remotePath: '/nope' });
    expect(missing.status).toBe('failed');
    expect(missing.message).toMatch(/cannot read the source/);

    const unknown = await run({ direction: 'upload', localPath: local, remotePath: '/x', host: 'elsewhere' });
    expect(unknown.status).toBe('failed');
    expect(unknown.message).toMatch(/unknown host/);
  });
});
