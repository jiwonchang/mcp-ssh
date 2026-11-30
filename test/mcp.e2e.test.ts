import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestSshServer, TEST_PASSWORD, TEST_USER, type TestSshServer } from './helpers/sshServer.js';

/**
 * Launches the built server the way an MCP client would (a child process
 * speaking over stdio) and drives it with the official MCP client.
 * Requires `npm run build` first; `npm test` does that.
 */
describe('the built server over stdio', () => {
  const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  let sshServer: TestSshServer;
  let configDir: string;
  let client: Client;

  beforeAll(async () => {
    sshServer = await startTestSshServer();
    configDir = mkdtempSync(join(tmpdir(), 'mcp-ssh-test-'));
    const configPath = join(configDir, 'hosts.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        hosts: {
          box: {
            host: '127.0.0.1',
            port: sshServer.port,
            username: TEST_USER,
            auth: { type: 'password', env: 'BOX_PASSWORD' },
            hostKeyFingerprint: sshServer.fingerprint,
            description: 'test server',
          },
          // The same server, reached through a list whose first address does not answer.
          roaming: {
            host: ['::1', '127.0.0.1'],
            port: sshServer.port,
            username: TEST_USER,
            auth: { type: 'password', env: 'BOX_PASSWORD' },
            hostKeyFingerprint: sshServer.fingerprint,
          },
          // The same server again, reached by asking it to connect onward to itself.
          inner: {
            host: '127.0.0.1',
            port: sshServer.port,
            username: TEST_USER,
            auth: { type: 'password', env: 'BOX_PASSWORD' },
            hostKeyFingerprint: sshServer.fingerprint,
            jump: 'box',
          },
        },
      }),
    );

    const env: Record<string, string> = {
      MCP_SSH_CONFIG: configPath,
      MCP_SSH_STATE_DIR: join(configDir, 'jobs'),
      BOX_PASSWORD: TEST_PASSWORD,
    };
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !(key in env)) env[key] = value;
    }
    client = new Client({ name: 'mcp-ssh-tests', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'ignore' }),
    );
  });

  afterAll(async () => {
    await client?.close();
    await sshServer?.close();
    if (configDir) rmSync(configDir, { recursive: true, force: true });
  });

  const callText = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const first = result.content[0];
    return { text: first?.type === 'text' ? first.text : '', isError: result.isError === true };
  };

  it('lists hosts without exposing credentials', async () => {
    const { text } = await callText('ssh_list_hosts', {});
    expect(text.split('\n')).toEqual([
      `box: ${TEST_USER}@127.0.0.1:${sshServer.port} (not connected, posix shell) - test server`,
      `roaming: ${TEST_USER}@::1 or 127.0.0.1:${sshServer.port} (not connected, posix shell)`,
      `inner: ${TEST_USER}@127.0.0.1:${sshServer.port} (not connected, posix shell, through box)`,
    ]);
    expect(text).not.toContain(TEST_PASSWORD);
  });

  it('falls back to a later address and shows which one is in use', async () => {
    const { text, isError } = await callText('ssh_exec', { host: 'roaming', command: 'uptime' });
    expect(isError).toBe(false);
    expect(text).toMatch(/^exit code 0 /);

    const hosts = await callText('ssh_list_hosts', {});
    expect(hosts.text).toContain('(connected via 127.0.0.1, posix shell)');
  }, 20_000);

  it('runs a command on a host behind a jump host', async () => {
    const before = sshServer.forwarded();
    const { text, isError } = await callText('ssh_exec', { host: 'inner', command: 'uptime' });
    expect(isError).toBe(false);
    expect(text).toMatch(/^exit code 0 /);
    expect(sshServer.forwarded() - before).toBe(1);
  });

  it('advertises its tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'ssh_download',
      'ssh_exec',
      'ssh_list_dir',
      'ssh_list_hosts',
      'ssh_read_file',
      'ssh_reconnect',
      'ssh_transfer_cancel',
      'ssh_transfer_start',
      'ssh_transfer_status',
      'ssh_upload',
      'ssh_write_file',
    ]);
  });

  it('transfers a file through the upload, read and download tools', async () => {
    const source = join(configDir, 'source.txt');
    writeFileSync(source, 'sent through MCP\n');

    const uploaded = await callText('ssh_upload', { host: 'box', localPath: source, remotePath: '/via-mcp.txt' });
    expect(uploaded).toEqual({ text: 'uploaded 1 file(s), 17 bytes', isError: false });

    const read = await callText('ssh_read_file', { host: 'box', path: '/via-mcp.txt' });
    expect(read.text).toBe('[bytes 0-17 of 17]\nsent through MCP\n');

    const again = await callText('ssh_upload', { host: 'box', localPath: source, remotePath: '/via-mcp.txt' });
    expect(again.text).toBe('uploaded 0 file(s), 0 bytes; skipped 1 (already present, or not a regular file)');

    const target = join(configDir, 'copy.txt');
    await callText('ssh_download', { host: 'box', remotePath: '/via-mcp.txt', localPath: target });
    expect(readFileSync(target, 'utf8')).toBe('sent through MCP\n');
  });

  it('runs a background transfer in its own process and reports on it', async () => {
    const source = join(configDir, 'background');
    mkdirSync(join(source, 'nested'), { recursive: true });
    writeFileSync(join(source, 'one.txt'), 'first');
    writeFileSync(join(source, 'nested', 'two.txt'), 'second');

    const started = await callText('ssh_transfer_start', {
      host: 'box',
      direction: 'upload',
      localPath: source,
      remotePath: '/background',
      verify: true,
    });
    expect(started.isError).toBe(false);
    const id = /^started transfer (t-[a-z0-9]+-[0-9a-f]{6})$/m.exec(started.text)?.[1];
    expect(id).toBeDefined();

    let status = await callText('ssh_transfer_status', { id });
    for (let waited = 0; waited < 15_000 && !status.text.includes(': completed'); waited += 200) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      status = await callText('ssh_transfer_status', { id });
    }
    expect(status.text).toContain(`transfer ${id}: completed`);
    expect(status.text).toContain('files: 2 copied, 0 already there, 0 failed, of 2');
    expect(readFileSync(join(sshServer.root, 'background', 'nested', 'two.txt'), 'utf8')).toBe('second');

    const listed = await callText('ssh_transfer_status', {});
    expect(listed.text).toContain(`${id}  completed  2/2 files`);

    const cancelled = await callText('ssh_transfer_cancel', { id });
    expect(cancelled.text).toContain('is not running');
  }, 30_000);

  it('refuses a transfer for an unknown host or a malformed id', async () => {
    const unknown = await callText('ssh_transfer_start', {
      host: 'nowhere',
      direction: 'upload',
      localPath: configDir,
      remotePath: '/x',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/unknown host/);

    const bad = await callText('ssh_transfer_status', { id: '../../etc/passwd' });
    expect(bad.isError).toBe(true);
  });

  it('rejects a relative local path', async () => {
    const result = await callText('ssh_upload', { host: 'box', localPath: 'relative.txt', remotePath: '/x' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/absolute path/);
  });

  it('runs a command end to end', async () => {
    const { text, isError } = await callText('ssh_exec', { host: 'box', command: 'uptime' });
    expect(isError).toBe(false);
    expect(text).toMatch(/^exit code 0 after \d+ ms\n--- stdout ---\nran: uptime$/);
  });

  it('reconnects to a host and keeps working', async () => {
    await callText('ssh_exec', { host: 'box', command: 'uptime' });

    const reconnected = await callText('ssh_reconnect', { host: 'box' });
    expect(reconnected).toEqual({ text: 'closed the connection to box and opened a new one', isError: false });

    const hosts = await callText('ssh_list_hosts', {});
    expect(hosts.text).toContain('(connected, posix shell)');

    const { text } = await callText('ssh_exec', { host: 'box', command: 'uptime' });
    expect(text).toMatch(/^exit code 0 /);
  });

  it('reports an unknown host on reconnect as a tool error', async () => {
    const { text, isError } = await callText('ssh_reconnect', { host: 'nope' });
    expect(isError).toBe(true);
    expect(text).toContain('unknown host "nope"');
  });

  it('returns failures as tool errors the model can read', async () => {
    const { text, isError } = await callText('ssh_exec', { host: 'nope', command: 'uptime' });
    expect(isError).toBe(true);
    expect(text).toContain('unknown host "nope"');
  });
});
