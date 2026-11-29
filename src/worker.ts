#!/usr/bin/env node
// Runs one background transfer. The MCP server starts this as a separate,
// detached process so that a transfer lasting hours does not depend on a tool
// call, or on the server itself, staying alive.
//
//   node dist/worker.js <job id>
import { defaultConfigPath, loadConfig } from './config.js';
import { runJob, type JobState } from './jobs/engine.js';
import { cancelRequested, readState, writeState } from './jobs/store.js';
import { ConnectionPool } from './ssh/pool.js';

const id = process.argv[2] ?? '';
const loaded = readState(id);
if (!loaded) {
  process.stderr.write(`mcp-ssh worker: no job "${id}"\n`);
  process.exit(2);
}
const state: JobState = loaded;
state.pid = process.pid;

const save = () => {
  try {
    writeState(state);
  } catch {
    // A failed save must not stop the copy; the next one will try again.
  }
};

const end = (why: string) => {
  if (state.status === 'running') {
    state.status = 'failed';
    state.phase = 'finished';
    state.message = why;
    state.finishedAt = new Date().toISOString();
  }
  save();
  process.exit(state.status === 'failed' ? 1 : 0);
};
process.on('uncaughtException', (error) => end(`the worker crashed: ${error.message}`));
process.on('unhandledRejection', (error) => end(`the worker crashed: ${error instanceof Error ? error.message : String(error)}`));

// Checking the cancel flag touches the disk, so the answer is reused for a moment.
let cancelled = false;
let checked = 0;
const isCancelled = () => {
  if (!cancelled && Date.now() - checked > 500) {
    checked = Date.now();
    cancelled = cancelRequested(id);
  }
  return cancelled;
};

save();
const heartbeat = setInterval(save, 2_000);

let pool: ConnectionPool | undefined;
try {
  pool = new ConnectionPool(loadConfig(defaultConfigPath()));
  await runJob(state, pool, isCancelled);
} catch (error) {
  state.status = 'failed';
  state.phase = 'finished';
  state.message = error instanceof Error ? error.message : String(error);
  state.finishedAt = new Date().toISOString();
}
clearInterval(heartbeat);
save();
await pool?.closeAll();
process.exit(0);
