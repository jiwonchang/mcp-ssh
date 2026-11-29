import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  it('advertises its tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'ssh_exec',
      'ssh_list_dir',
      'ssh_list_hosts',
      'ssh_read_file',
      'ssh_write_file',
    ]);
  });

  it('lists hosts without exposing credentials', async () => {
    const { text } = await callText('ssh_list_hosts', {});
    expect(text).toBe(`box: ${TEST_USER}@127.0.0.1:${sshServer.port} (not connected, posix shell) - test server`);
    expect(text).not.toContain(TEST_PASSWORD);
  });

  it('runs a command end to end', async () => {
    const { text, isError } = await callText('ssh_exec', { host: 'box', command: 'uptime' });
    expect(isError).toBe(false);
    expect(text).toMatch(/^exit code 0 after \d+ ms\n--- stdout ---\nran: uptime$/);
  });

  it('returns failures as tool errors the model can read', async () => {
    const { text, isError } = await callText('ssh_exec', { host: 'nope', command: 'uptime' });
    expect(isError).toBe(true);
    expect(text).toContain('unknown host "nope"');
  });
});
