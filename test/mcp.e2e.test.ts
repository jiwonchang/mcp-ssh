import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
        },
      }),
    );

    const env: Record<string, string> = { MCP_SSH_CONFIG: configPath, BOX_PASSWORD: TEST_PASSWORD };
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
    expect(text).toBe(`box: ${TEST_USER}@127.0.0.1:${sshServer.port} (not connected, posix shell) - test server`);
    expect(text).not.toContain(TEST_PASSWORD);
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
