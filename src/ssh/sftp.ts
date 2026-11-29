import { randomBytes } from 'node:crypto';
import type { Client, SFTPWrapper } from 'ssh2';

const sessions = new WeakMap<Client, Promise<SFTPWrapper>>();

/** Opens one SFTP session per connection and reuses it. */
function sftp(client: Client): Promise<SFTPWrapper> {
  let session = sessions.get(client);
  if (!session) {
    session = new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((error, wrapper) => {
        if (error) return reject(error);
        wrapper.once('close', () => sessions.delete(client));
        resolve(wrapper);
      });
    });
    session.catch(() => sessions.delete(client));
    sessions.set(client, session);
  }
  return session;
}

/** Adapts a node-style callback API to a promise. */
function call<T = void>(run: (done: (error: Error | null | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, value) => (error ? reject(error) : resolve(value as T)));
  });
}

export interface FileSlice {
  content: Buffer;
  totalBytes: number;
  offset: number;
}

/** Reads up to `maxBytes` of a remote file starting at byte `offset`. */
export async function readFile(
  client: Client,
  path: string,
  offset: number,
  maxBytes: number,
): Promise<FileSlice> {
  const session = await sftp(client);
  const stats = await call<{ size: number; isDirectory(): boolean }>((done) => session.stat(path, done));
  if (stats.isDirectory()) throw new Error(`${path} is a directory`);

  const length = Math.max(0, Math.min(maxBytes, stats.size - offset));
  if (length === 0) return { content: Buffer.alloc(0), totalBytes: stats.size, offset };

  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const stream = session.createReadStream(path, { start: offset, end: offset + length - 1 });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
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
    () => undefined,
  );
  const options = existingMode === undefined ? {} : { mode: existingMode };
  const temp = `${path}.mcp-ssh-${randomBytes(6).toString('hex')}.tmp`;

  await call((done) => session.writeFile(temp, content, options, done));
  try {
    await call((done) => session.ext_openssh_rename(temp, path, done));
  } catch {
    await call((done) => session.writeFile(path, content, options, done));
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
