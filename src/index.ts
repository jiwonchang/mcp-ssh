#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { defaultConfigPath, loadConfig } from './config.js';
import { createServer } from './server.js';
import { ConnectionPool } from './ssh/pool.js';

// stdout carries the MCP protocol, so all diagnostics go to stderr.
const log = (message: string) => process.stderr.write(`mcp-ssh: ${message}\n`);

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const configPath = defaultConfigPath();
let config;
try {
  config = loadConfig(configPath);
} catch (error) {
  log(`cannot load ${configPath}: ${(error as Error).message}`);
  process.exit(1);
}

const pool = new ConnectionPool(config);
const server = createServer(config, pool, { version, configPath });

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await pool.closeAll();
  await server.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Open SSH connections keep the process alive, so exit explicitly when the client goes away.
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);

await server.connect(new StdioServerTransport());
log(`v${version} ready, ${Object.keys(config.hosts).length} host(s) from ${configPath}`);
