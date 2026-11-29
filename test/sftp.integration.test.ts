import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { ConnectionPool } from '../src/ssh/pool.js';
import { listDir, readFile, timeouts, writeFile } from '../src/ssh/sftp.js';
import { download, upload } from '../src/ssh/transfer.js';
import { startTestSshServer, TEST_PASSWORD, TEST_USER, type TestSshServer } from './helpers/sshServer.js';

/** Runs the file tools' code against the in-process SSH server's SFTP subsystem. */
describe('SFTP against an in-process SSH server', () => {
  let server: TestSshServer;
  let pool: ConnectionPool;
  let local: string;
  const defaults = { ...timeouts };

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
    local = mkdtempSync(join(tmpdir(), 'mcp-ssh-local-'));
  });

  afterEach(() => Object.assign(timeouts, defaults));

  afterAll(async () => {
    await pool.closeAll();
    await server.close();
    rmSync(local, { recursive: true, force: true });
  });

  const box = () => pool.get('box');
  const remote = (...parts: string[]) => join(server.root, ...parts);

  it('writes a file and reads it back', async () => {
    await writeFile(await box(), '/notes.txt', 'first line\nsecond line\n');
    expect(readFileSync(remote('notes.txt'), 'utf8')).toBe('first line\nsecond line\n');

    const slice = await readFile(await box(), '/notes.txt', 0, 1024);
    expect(slice.content.toString()).toBe('first line\nsecond line\n');
    expect(slice.totalBytes).toBe(23);
  });

  it('replaces an existing file and leaves no temporary file behind', async () => {
    await writeFile(await box(), '/replace.txt', 'old');
    await writeFile(await box(), '/replace.txt', 'new contents');
    expect(readFileSync(remote('replace.txt'), 'utf8')).toBe('new contents');
    expect(readdirSync(server.root).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('reads a byte range and reports the full size', async () => {
    writeFileSync(remote('range.txt'), '0123456789');
    const slice = await readFile(await box(), '/range.txt', 4, 3);
    expect(slice).toMatchObject({ offset: 4, totalBytes: 10 });
    expect(slice.content.toString()).toBe('456');

    const past = await readFile(await box(), '/range.txt', 50, 3);
    expect(past.content.length).toBe(0);
  });

  it('fails clearly for a missing file and for a directory', async () => {
    await expect(readFile(await box(), '/missing.txt', 0, 10)).rejects.toThrow(/No such file/);
    mkdirSync(remote('adir'));
    await expect(readFile(await box(), '/adir', 0, 10)).rejects.toThrow(/is a directory/);
  });

  it('lists a directory with types and sizes, sorted by name', async () => {
    mkdirSync(remote('listing', 'sub'), { recursive: true });
    writeFileSync(remote('listing', 'b.txt'), 'bb');
    writeFileSync(remote('listing', 'a.txt'), 'a');
    const entries = await listDir(await box(), '/listing');
    expect(entries.map((entry) => [entry.name, entry.type, entry.type === 'file' ? entry.size : 0])).toEqual([
      ['a.txt', 'file', 1],
      ['b.txt', 'file', 2],
      ['sub', 'directory', 0],
    ]);
  });

  it('uploads a directory tree, including empty and binary files, and downloads it back', async () => {
    const source = join(local, 'tree');
    mkdirSync(join(source, 'nested', 'deeper'), { recursive: true });
    const binary = Buffer.from(Array.from({ length: 100_000 }, (_, index) => index % 251));
    writeFileSync(join(source, 'top.txt'), 'top');
    writeFileSync(join(source, 'empty.txt'), '');
    writeFileSync(join(source, 'nested', 'data.bin'), binary);
    writeFileSync(join(source, 'nested', 'deeper', 'leaf.txt'), 'leaf');

    const sent = await upload(await box(), source, '/tree', { overwrite: false });
    expect(sent).toEqual({ files: 4, bytes: 100_007, skipped: 0 });
    expect(readFileSync(remote('tree', 'nested', 'data.bin')).equals(binary)).toBe(true);
    expect(readFileSync(remote('tree', 'empty.txt')).length).toBe(0);

    const back = join(local, 'back');
    const fetched = await download(await box(), '/tree', back, { overwrite: false });
    expect(fetched).toEqual({ files: 4, bytes: 100_007, skipped: 0 });
    expect(readFileSync(join(back, 'nested', 'data.bin')).equals(binary)).toBe(true);
    expect(readFileSync(join(back, 'nested', 'deeper', 'leaf.txt'), 'utf8')).toBe('leaf');
  });

  it('skips existing files unless told to overwrite', async () => {
    const source = join(local, 'again');
    mkdirSync(source);
    writeFileSync(join(source, 'one.txt'), 'local version');
    await upload(await box(), source, '/again', { overwrite: false });
    writeFileSync(remote('again', 'one.txt'), 'changed on the host');
    writeFileSync(join(source, 'two.txt'), 'new file');

    const kept = await upload(await box(), source, '/again', { overwrite: false });
    expect(kept).toEqual({ files: 1, bytes: 8, skipped: 1 });
    expect(readFileSync(remote('again', 'one.txt'), 'utf8')).toBe('changed on the host');

    const replaced = await upload(await box(), source, '/again', { overwrite: true });
    expect(replaced.files).toBe(2);
    expect(readFileSync(remote('again', 'one.txt'), 'utf8')).toBe('local version');
    expect(readdirSync(remote('again')).sort()).toEqual(['one.txt', 'two.txt']);
  });

  it('creates missing parent folders at the destination', async () => {
    const tree = join(local, 'parents');
    mkdirSync(tree);
    writeFileSync(join(tree, 'in-tree.txt'), 'tree');
    await upload(await box(), tree, '/made/for/tree', { overwrite: false });
    expect(readFileSync(remote('made', 'for', 'tree', 'in-tree.txt'), 'utf8')).toBe('tree');

    await upload(await box(), join(tree, 'in-tree.txt'), '/made/for/file/single.txt', { overwrite: false });
    expect(readFileSync(remote('made', 'for', 'file', 'single.txt'), 'utf8')).toBe('tree');

    const back = join(local, 'not', 'yet', 'there.txt');
    await download(await box(), '/made/for/file/single.txt', back, { overwrite: false });
    expect(readFileSync(back, 'utf8')).toBe('tree');

    writeFileSync(remote('plain-file'), 'x');
    await expect(upload(await box(), tree, '/plain-file/sub', { overwrite: false })).rejects.toThrow(/not a directory/);
  });

  it('copies many files side by side without losing or altering any', async () => {
    const source = join(local, 'many');
    const expected = new Map<string, string>();
    for (let d = 0; d < 6; d++) {
      const dir = join(source, `d${d}`, 'inner');
      mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 25; f++) {
        const body = `${d}-${f}-`.repeat(f * 40);
        writeFileSync(join(dir, `f${f}.txt`), body);
        expected.set(`d${d}/inner/f${f}.txt`, body);
      }
    }
    const sent = await upload(await box(), source, '/many', { overwrite: false });
    expect(sent.files).toBe(150);
    for (const [path, body] of expected) expect(readFileSync(remote('many', ...path.split('/')), 'utf8')).toBe(body);

    const back = join(local, 'many-back');
    const fetched = await download(await box(), '/many', back, { overwrite: false });
    expect(fetched).toEqual({ ...sent });
    for (const [path, body] of expected) expect(readFileSync(join(back, ...path.split('/')), 'utf8')).toBe(body);

    expect(await upload(await box(), source, '/many', { overwrite: false })).toEqual({ files: 0, bytes: 0, skipped: 150 });
  });

  it('reports a file that cannot be placed and leaves no temporary files behind', async () => {
    const source = join(local, 'blocked');
    mkdirSync(source);
    for (let f = 0; f < 20; f++) writeFileSync(join(source, `f${f}.txt`), `file ${f}`);
    mkdirSync(remote('blocked', 'f7.txt'), { recursive: true });

    await expect(upload(await box(), source, '/blocked', { overwrite: true })).rejects.toThrow(/uploading .*f7\.txt/);
    expect(readdirSync(remote('blocked')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('gives up on a request the host never answers and reconnects afterwards', async () => {
    timeouts.requestMs = 150;
    const stuck = await box();
    await expect(pool.use('box', (client) => listDir(client, '/stall-here'))).rejects.toThrow(/no response from the host .* connection was dropped/);

    const fresh = await box();
    expect(fresh).not.toBe(stuck);
    expect((await readFile(fresh, '/notes.txt', 0, 5)).content.toString()).toBe('first');
  });
});
