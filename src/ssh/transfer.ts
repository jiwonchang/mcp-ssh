import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Client, SFTPWrapper } from 'ssh2';
import { call, callWithProgress, sftp, StallError } from './sftp.js';

export interface TransferOptions {
  /** Replace files that already exist at the destination. Otherwise they are left alone and counted as skipped. */
  overwrite: boolean;
}

export interface TransferSummary {
  files: number;
  bytes: number;
  /** Files left alone because they already existed, plus entries that are neither files nor directories. */
  skipped: number;
}

export interface RemoteStats {
  mode: number;
  size: number;
  mtime: number;
}

/** Tuning for transfers. Exported so tests and benchmarks can change it. */
export const transferSettings = {
  /** How many files are in flight at once. Small files are dominated by round trips, so they gain the most. */
  parallelFiles: 32,
  /** How many directories are created or listed at once while walking a tree. */
  parallelDirectories: 8,
};

const tempName = (path: string) => `${path}.mcp-ssh-${randomBytes(6).toString('hex')}.tmp`;
export const isDirectory = (mode: number) => (mode & 0o170000) === 0o040000;
export const isFile = (mode: number) => (mode & 0o170000) === 0o100000;

/**
 * Runs file copies side by side, up to a limit. After the first failure no
 * new copy starts; the ones in flight finish (each cleans up after itself)
 * and `finish` reports the failure.
 */
class Parallel {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly running = new Set<Promise<void>>();
  private failure: unknown;

  constructor(private readonly limit: number) {}

  private fail(error: unknown): void {
    // A stall must win: it is what tells the pool to drop the connection.
    if (this.failure === undefined || (error instanceof StallError && !(this.failure instanceof StallError))) {
      this.failure = error;
    }
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }

  /** Waits for a free slot, then starts the work without waiting for it to end. */
  async start(work: () => Promise<void>): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    if (this.failure !== undefined) {
      this.release();
      throw this.failure;
    }
    const task: Promise<void> = work()
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.running.delete(task);
        this.release();
      });
    this.running.add(task);
  }

  /** Waits for everything started, then throws the failure if there was one. */
  async finish(walkError?: unknown): Promise<void> {
    if (walkError !== undefined) this.fail(walkError);
    while (this.running.size > 0) await Promise.all(this.running);
    if (this.failure !== undefined) throw this.failure;
  }
}

/** Lets a limited number of callers through at a time. Callers must not wait for another caller while inside. */
export function gate(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Waits for every subdirectory walk to end, then reports the first failure, preferring a stall. */
async function together(walks: Promise<void>[]): Promise<void> {
  const failures = (await Promise.allSettled(walks)).flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : [],
  );
  if (failures.length > 0) throw failures.find((failure) => failure instanceof StallError) ?? failures[0];
}

/** Runs the directory walk and returns what it threw, so in-flight copies can be awaited before failing. */
const caught = (walk: Promise<void>): Promise<unknown> =>
  walk.then(
    () => undefined,
    (error: unknown) => error ?? new Error('transfer failed'),
  );

/** Treats "does not exist" as an answer, but lets a stalled connection fail the transfer. */
function ignoreUnlessStalled(error: unknown): undefined {
  if (error instanceof StallError) throw error;
  return undefined;
}

export function remoteStat(session: SFTPWrapper, path: string): Promise<RemoteStats | undefined> {
  return call<RemoteStats>((done) => session.stat(path, done)).catch(ignoreUnlessStalled);
}

/** The directory containing a remote path, or undefined when the path has no parent to create. */
export function remoteParent(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash > 0 ? trimmed.slice(0, slash) : undefined;
}

/** Creates a remote directory and any missing parents, like `mkdir -p`. Returns true if it had to create it. */
export async function ensureRemoteDirectory(session: SFTPWrapper, path: string): Promise<boolean> {
  const existing = await remoteStat(session, path);
  if (existing) {
    if (!isDirectory(existing.mode)) throw new Error(`${path} exists on the host and is not a directory`);
    return false;
  }
  const parent = remoteParent(path);
  if (parent) await ensureRemoteDirectory(session, parent);
  await call((done) => session.mkdir(path, done));
  return true;
}

/** Moves a finished temporary file over its target, replacing the target if present. */
export async function replaceRemote(session: SFTPWrapper, temp: string, path: string): Promise<void> {
  try {
    await call((done) => session.ext_openssh_rename(temp, path, done));
  } catch (error) {
    ignoreUnlessStalled(error);
    // Plain SFTP rename refuses to replace a file, so remove the target first.
    await call((done) => session.unlink(path, done)).catch(ignoreUnlessStalled);
    await call((done) => session.rename(temp, path, done));
  }
}

/**
 * Copies a local file or directory tree to the host. Each file is sent under
 * a temporary name, its size checked, and only then renamed into place, so an
 * interrupted or short transfer never leaves a file that a later run would
 * mistake for a finished one. Several files are sent side by side.
 */
export async function upload(
  client: Client,
  localPath: string,
  remotePath: string,
  options: TransferOptions,
): Promise<TransferSummary> {
  const session = await sftp(client);
  const summary: TransferSummary = { files: 0, bytes: 0, skipped: 0 };
  const parallel = new Parallel(transferSettings.parallelFiles);
  const directoryGate = gate(transferSettings.parallelDirectories);

  const sendFile = async (local: string, remote: string) => {
    const temp = tempName(remote);
    try {
      const before = await stat(local);
      await callWithProgress((step, done) => session.fastPut(local, temp, { step }, done));
      const sent = await call<RemoteStats>((done) => session.stat(temp, done));
      if (sent.size !== before.size) {
        // A source that changed while it was being read is copied as it was read; anything else is a short write.
        const after = await stat(local);
        if (after.size === before.size && after.mtimeMs === before.mtimeMs) {
          throw new Error(`the host received ${sent.size} of ${before.size} bytes`);
        }
      }
      await replaceRemote(session, temp, remote);
      summary.files++;
      summary.bytes += sent.size;
    } catch (error) {
      if (error instanceof StallError) {
        error.message = `uploading ${local}: ${error.message}`;
        throw error;
      }
      await call((done) => session.unlink(temp, done)).catch(() => {});
      throw new Error(`uploading ${local}: ${(error as Error).message}`);
    }
  };

  const sendDirectory = async (local: string, remote: string, parentIsNew: boolean): Promise<void> => {
    // One listing per directory replaces one existence check per file.
    let present: Set<string> | undefined;
    let presentAnyCase: Set<string> | undefined;
    const created = await directoryGate(async () => {
      // Inside a directory this run just created nothing can exist yet, so there is nothing to look up.
      if (parentIsNew) {
        await call((done) => session.mkdir(remote, done));
        return true;
      }
      if (await ensureRemoteDirectory(session, remote)) return true;
      if (!options.overwrite) {
        const listed = await call<{ filename: string }[]>((done) => session.readdir(remote, done));
        present = new Set(listed.map((entry) => entry.filename));
        presentAnyCase = new Set(listed.map((entry) => entry.filename.toLowerCase()));
      }
      return false;
    });

    const subdirectories: Promise<void>[] = [];
    try {
      for (const entry of await readdir(local, { withFileTypes: true })) {
        const from = join(local, entry.name);
        const to = `${remote.replace(/\/+$/, '')}/${entry.name}`;
        if (entry.isDirectory()) {
          subdirectories.push(sendDirectory(from, to, created));
        } else if (entry.isFile()) {
          let exists = present?.has(entry.name) ?? false;
          // Same name in another case: only the host knows whether its file system treats them as one file.
          if (!exists && presentAnyCase?.has(entry.name.toLowerCase())) exists = Boolean(await remoteStat(session, to));
          if (exists) summary.skipped++;
          else await parallel.start(() => sendFile(from, to));
        } else {
          summary.skipped++;
        }
      }
    } catch (error) {
      subdirectories.push(Promise.reject(error));
    }
    await together(subdirectories);
  };

  const walk = async () => {
    if ((await stat(localPath)).isDirectory()) {
      await sendDirectory(localPath, remotePath, false);
      return;
    }
    const parent = remoteParent(remotePath);
    if (parent) await ensureRemoteDirectory(session, parent);
    if (!options.overwrite && (await remoteStat(session, remotePath))) summary.skipped++;
    else await parallel.start(() => sendFile(localPath, remotePath));
  };

  await parallel.finish(await caught(walk()));
  return summary;
}

/** Copies a file or directory tree from the host to the local machine, with the same safeguards as `upload`. */
export async function download(
  client: Client,
  remotePath: string,
  localPath: string,
  options: TransferOptions,
): Promise<TransferSummary> {
  const session = await sftp(client);
  const summary: TransferSummary = { files: 0, bytes: 0, skipped: 0 };
  const parallel = new Parallel(transferSettings.parallelFiles);
  const directoryGate = gate(transferSettings.parallelDirectories);

  const fetchFile = async (remote: string, local: string, listed: RemoteStats) => {
    const temp = tempName(local);
    try {
      await callWithProgress((step, done) => session.fastGet(remote, temp, { step }, done));
      const received = (await stat(temp)).size;
      if (received !== listed.size) {
        // As in upload: a source that changed mid-copy is accepted, a short read is not.
        const now = await call<RemoteStats>((done) => session.stat(remote, done));
        if (now.size === listed.size && now.mtime === listed.mtime) {
          throw new Error(`received ${received} of ${listed.size} bytes`);
        }
      }
      await rename(temp, local);
      summary.files++;
      summary.bytes += received;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      if (error instanceof StallError) {
        error.message = `downloading ${remote}: ${error.message}`;
        throw error;
      }
      throw new Error(`downloading ${remote}: ${(error as Error).message}`);
    }
  };

  const fetchUnlessPresent = async (remote: string, local: string, listed: RemoteStats) => {
    if (!options.overwrite && (await stat(local).catch(() => undefined))) summary.skipped++;
    else await parallel.start(() => fetchFile(remote, local, listed));
  };

  const fetchDirectory = async (remote: string, local: string): Promise<void> => {
    await mkdir(local, { recursive: true });
    const entries = await directoryGate(() =>
      call<{ filename: string; attrs: RemoteStats }[]>((done) => session.readdir(remote, done)),
    );
    const subdirectories: Promise<void>[] = [];
    try {
      for (const entry of entries) {
        const from = `${remote.replace(/\/+$/, '')}/${entry.filename}`;
        const to = join(local, entry.filename);
        if (isDirectory(entry.attrs.mode)) subdirectories.push(fetchDirectory(from, to));
        else if (isFile(entry.attrs.mode)) await fetchUnlessPresent(from, to, entry.attrs);
        else summary.skipped++;
      }
    } catch (error) {
      subdirectories.push(Promise.reject(error));
    }
    await together(subdirectories);
  };

  const walk = async () => {
    const source = await call<RemoteStats>((done) => session.stat(remotePath, done));
    if (isDirectory(source.mode)) {
      await fetchDirectory(remotePath, localPath);
      return;
    }
    await mkdir(dirname(localPath), { recursive: true });
    await fetchUnlessPresent(remotePath, localPath, source);
  };

  await parallel.finish(await caught(walk()));
  return summary;
}
