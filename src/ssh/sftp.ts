import { randomBytes } from 'node:crypto';
import type { Client, SFTPWrapper } from 'ssh2';

/**
 * How long an operation may go without an answer or progress before it is
 * abandoned. Without these, a request the host never answers would leave the
 * tool call hanging forever. Exported so tests can shorten them.
 */
export const timeouts = {
  /** A single SFTP request such as stat, open, rename or readdir. */
  requestMs: 30_000,
  /** A file transfer that has stopped moving bytes. */
  transferIdleMs: 60_000,
};

/** An operation was abandoned because it stopped making progress. */
export class StallError extends Error {}

const sessions = new WeakMap<Client, Promise<SFTPWrapper>>();

/** Opens one SFTP session per connection and reuses it. */
export function sftp(client: Client): Promise<SFTPWrapper> {
  let session = sessions.get(client);
  if (!session) {
    session = call<SFTPWrapper>((done) => client.sftp(done));
    session.then(
      (wrapper) => wrapper.once('close', () => sessions.delete(client)),
      () => sessions.delete(client),
    );
    sessions.set(client, session);
  }
  return session;
}

type Done<T> = (error: Error | null | undefined, value?: T) => void;

/** Adapts a node-style callback API to a promise that fails if no answer arrives in time. */
export function call<T = void>(run: (done: Done<T>) => void, timeoutMs = timeouts.requestMs): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new StallError(`no response from the host for ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    run((error, value) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value as T);
    });
  });
}

/**
 * Like `call`, for transfers that report progress: `step` must be called as
 * bytes move, and the transfer fails once it has been idle for too long.
 */
export function callWithProgress(run: (step: () => void, done: Done<void>) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const idleMs = timeouts.transferIdleMs;
    const stalled = () => reject(new StallError(`the transfer made no progress for ${idleMs / 1000} s`));
    let timer = setTimeout(stalled, idleMs);
    const step = () => {
      clearTimeout(timer);
      timer = setTimeout(stalled, idleMs);
    };
    run(step, (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

export interface FileSlice {
  content: Buffer;
  totalBytes: number;
  offset: number;
}

/** Reads up to `maxBytes` of a remote file starting at byte `offset`. */
export async function readFile(client: Client, path: string, offset: number, maxBytes: number): Promise<FileSlice> {
  const session = await sftp(client);
  const stats = await call<{ size: number; isDirectory(): boolean }>((done) => session.stat(path, done));
  if (stats.isDirectory()) throw new Error(`${path} is a directory`);

  const length = Math.max(0, Math.min(maxBytes, stats.size - offset));
  if (length === 0) return { content: Buffer.alloc(0), totalBytes: stats.size, offset };

  const chunks: Buffer[] = [];
  await callWithProgress((step, done) => {
    const stream = session.createReadStream(path, { start: offset, end: offset + length - 1 });
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      step();
    });
    stream.on('error', done);
    stream.on('end', () => done(null));
  });
  return { content: Buffer.concat(chunks), totalBytes: stats.size, offset };
}

/**
 * Writes a remote file. The content goes to a temporary file that is then
 * renamed over the target, so a dropped connection cannot leave a half-written
 * file. Servers without the OpenSSH rename extension get a direct write.
 */
export async function writeFile(client: Client, path: string, content: string): Promise<void> {
  const session = await sftp(client);
  const existingMode = await call<{ mode: number }>((done) => session.stat(path, done)).then(
    (stats) => stats.mode & 0o7777,
    (error) => {
      if (error instanceof StallError) throw error;
      return undefined;
    },
  );
  const options = existingMode === undefined ? {} : { mode: existingMode };
  const temp = `${path}.mcp-ssh-${randomBytes(6).toString('hex')}.tmp`;
  const write = (target: string) =>
    call((done) => session.writeFile(target, content, options, done), timeouts.transferIdleMs);

  await write(temp);
  try {
    await call((done) => session.ext_openssh_rename(temp, path, done));
  } catch (error) {
    if (error instanceof StallError) throw error;
    await write(path);
    await call((done) => session.unlink(temp, done)).catch(() => {});
  }
}

export interface DirEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  modified: string;
}

function entryType(mode: number): DirEntry['type'] {
  switch (mode & 0o170000) {
    case 0o100000:
      return 'file';
    case 0o040000:
      return 'directory';
    case 0o120000:
      return 'symlink';
    default:
      return 'other';
  }
}

export async function listDir(client: Client, path: string): Promise<DirEntry[]> {
  const session = await sftp(client);
  const entries = await call<{ filename: string; attrs: { mode: number; size: number; mtime: number } }[]>(
    (done) => session.readdir(path, done),
  );
  return entries
    .map((entry) => ({
      name: entry.filename,
      type: entryType(entry.attrs.mode),
      size: entry.attrs.size,
      modified: new Date(entry.attrs.mtime * 1000).toISOString(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
