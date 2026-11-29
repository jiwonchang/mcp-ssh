import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { JobState } from './engine.js';

/**
 * Background transfers keep their state in one JSON file each, so that the
 * server (and a person) can read progress while a separate worker process does
 * the copying, and the final report outlives both.
 */
export function jobsDir(): string {
  return process.env.MCP_SSH_STATE_DIR ?? join(homedir(), '.mcp-ssh', 'jobs');
}

const ID = /^t-[a-z0-9]+-[0-9a-f]{6}$/;

export function newJobId(): string {
  return `t-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

/** Job ids come from tool input and are used in file names, so anything else is refused. */
export function isJobId(id: string): boolean {
  return ID.test(id);
}

export const statePath = (id: string) => join(jobsDir(), `${id}.json`);
const cancelPath = (id: string) => join(jobsDir(), `${id}.cancel`);

export function writeState(state: JobState): void {
  mkdirSync(jobsDir(), { recursive: true });
  state.updatedAt = new Date().toISOString();
  const path = statePath(state.spec.id);
  // Written beside the real file and renamed, so a reader never sees half a file.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2));
  renameSync(temp, path);
}

export function readState(id: string): JobState | undefined {
  if (!isJobId(id)) return undefined;
  try {
    return JSON.parse(readFileSync(statePath(id), 'utf8')) as JobState;
  } catch {
    return undefined;
  }
}

/** Every known job, newest first. */
export function listStates(): JobState[] {
  let names: string[];
  try {
    names = readdirSync(jobsDir());
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => readState(name.slice(0, -5)))
    .filter((state): state is JobState => state !== undefined)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function requestCancel(id: string): void {
  writeFileSync(cancelPath(id), '');
}

export function cancelRequested(id: string): boolean {
  return existsSync(cancelPath(id));
}

/** Whether the worker process of a job still exists. */
export function workerAlive(state: JobState): boolean {
  try {
    process.kill(state.pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A job whose file says "running" but whose worker has gone (killed, crashed, machine restarted). */
export function abandoned(state: JobState): boolean {
  return state.status === 'running' && Date.now() - Date.parse(state.updatedAt) > 15_000 && !workerAlive(state);
}
