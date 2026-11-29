import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import type { ConnectionPool } from '../ssh/pool.js';
import { call, sftp } from '../ssh/sftp.js';
import {
  ensureRemoteDirectory,
  gate,
  isDirectory,
  isFile,
  remoteParent,
  remoteStat,
  replaceRemote,
  type RemoteStats,
} from '../ssh/transfer.js';

/** Tuning for background transfers. Exported so tests can shorten the waits. */
export const jobSettings = {
  /** Files in flight at once. */
  parallelFiles: 32,
  /** Read or write requests in flight at once, across all files. Bounds memory at this many chunks. */
  parallelChunks: 128,
  chunkBytes: 32 * 1024,
  /** How many times one file is tried, on a working connection, before it is reported as failed. */
  fileAttempts: 3,
  /** Pause before retrying when only failed files are left. */
  retryDelayMs: 10_000,
  /** First pause before reconnecting; doubles up to the maximum. */
  reconnectDelayMs: 5_000,
  reconnectDelayMaxMs: 120_000,
  /** How long the "is the connection still alive" check may take. */
  probeMs: 10_000,
  /** At most this many failures are kept in the report. */
  maxFailuresListed: 500,
};

export interface JobSpec {
  id: string;
  direction: 'upload' | 'download';
  host: string;
  localPath: string;
  remotePath: string;
  /** Replace destination files. Otherwise a file of the same size is skipped and one of a different size is reported. */
  overwrite: boolean;
  /** Read every copied file back and compare SHA-256 checksums before it is moved into place. */
  verify: boolean;
  /** Give up when nothing has been copied for this long. A copy that keeps making progress is never stopped by this. */
  maxIdleHours: number;
  /** Stop this long after the start, even in the middle of copying. Left out, there is no limit on total time. */
  maxHours?: number | undefined;
}

export interface JobFailure {
  path: string;
  error: string;
  attempts: number;
}

export interface JobState {
  spec: JobSpec;
  pid: number;
  status: 'running' | 'completed' | 'completed_with_failures' | 'failed' | 'cancelled';
  phase: 'starting' | 'scanning' | 'copying' | 'waiting to reconnect' | 'finished';
  startedAt: string;
  updatedAt: string;
  /** When data was last copied or a file last settled (to the second). The no-progress limit counts from here. */
  lastProgressAt: string;
  finishedAt?: string;
  filesTotal: number;
  filesCopied: number;
  /** Already at the destination with the same size. */
  filesSkipped: number;
  filesFailed: number;
  /** Entries that are neither files nor directories (links, devices), and leftover temporary files. */
  otherSkipped: number;
  bytesTotal: number;
  /** Bytes accounted for so far: copied, or belonging to skipped files. */
  bytesDone: number;
  bytesCopied: number;
  reconnects: number;
  /** Times a file was tried again after failing on a working connection. */
  retries: number;
  /** The most recent connection problem, while waiting to reconnect. */
  lastError?: string;
  /** Why the job ended the way it did, when that needs saying. */
  message?: string;
  failures: JobFailure[];
  failuresOmitted: number;
}

export function newJobState(spec: JobSpec): JobState {
  const now = new Date().toISOString();
  return {
    spec,
    pid: process.pid,
    status: 'running',
    phase: 'starting',
    startedAt: now,
    updatedAt: now,
    lastProgressAt: now,
    filesTotal: 0,
    filesCopied: 0,
    filesSkipped: 0,
    filesFailed: 0,
    otherSkipped: 0,
    bytesTotal: 0,
    bytesDone: 0,
    bytesCopied: 0,
    reconnects: 0,
    retries: 0,
    failures: [],
    failuresOmitted: 0,
  };
}

/** Suffix of the partial file a copy is written to before it is moved into place. */
export const PART_SUFFIX = '.mcp-ssh-part';
const isTemporary = (name: string) => name.endsWith(PART_SUFFIX) || /\.mcp-ssh-[0-9a-f]{12}\.tmp$/.test(name);

/** A failure that trying again cannot fix. */
class Final extends Error {}
class Cancelled extends Error {}

interface Entry {
  kind: 'file' | 'directory';
  src: string;
  dst: string;
  /** Path shown in reports. */
  label: string;
  size: number;
  /** Bytes of this file currently counted in `bytesDone`. */
  counted: number;
  attempts: number;
}

interface Link {
  session: SFTPWrapper;
  broken: boolean;
  /** Rejects when the connection closes. A request made on a closed connection is never answered, so work is raced against this. */
  lost: Promise<never>;
  /** Limits requests in flight on this connection. Per connection, so requests stuck on a dead one cannot starve the next. */
  chunkGate: ReturnType<typeof gate>;
  probe?: Promise<boolean>;
}

class ConnectionLost extends Error {
  constructor() {
    super('the connection to the host was lost');
  }
}

/** Where a partly copied file can be continued from, as long as its source has not changed. */
interface Checkpoint {
  size: number;
  modified: number;
  offset: number;
}

type DirInfo = 'new' | { exact: Map<string, RemoteStats>; anyCase: Set<string> };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const joinRemote = (dir: string, name: string) => `${dir.replace(/\/+$/, '')}/${name}`;
const parentOf = (path: string) => remoteParent(path) ?? (path.startsWith('/') ? '/' : '.');

/** Whether the connection still answers. One check is shared by everything that asks at the same time. */
function alive(link: Link): Promise<boolean> {
  if (link.broken) return Promise.resolve(false);
  link.probe ??= call<unknown>((done) => link.session.stat('.', done), jobSettings.probeMs)
    .then(
      () => true,
      () => {
        link.broken = true;
        return false;
      },
    )
    .finally(() => {
      link.probe = undefined;
    });
  return link.probe;
}

async function hashLocal(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Copies a file or directory tree in a way that is meant to be left alone for
 * hours. It keeps going through dropped connections (reconnecting and
 * continuing partly copied files), tries each failing file several times, and
 * finishes the rest of the tree when a file cannot be copied. `state` is
 * updated as it goes, for the caller to save and show.
 */
export async function runJob(state: JobState, pool: ConnectionPool, cancelRequested: () => boolean): Promise<void> {
  const { spec } = state;
  // Two separate limits. The first moves forward with every sign of progress, so it only ends a transfer
  // that is stuck. The second is optional and ends the transfer whatever it is doing.
  let lastProgress = Date.now();
  let progressStamped = lastProgress;
  const progressed = () => {
    lastProgress = Date.now();
    if (lastProgress - progressStamped >= 1000) {
      progressStamped = lastProgress;
      state.lastProgressAt = new Date(lastProgress).toISOString();
    }
  };
  const idleDeadline = () => lastProgress + spec.maxIdleHours * 3_600_000;
  // Read from the state each time, so the limit follows the recorded start.
  const outOfTime = () => spec.maxHours !== undefined && Date.now() >= Date.parse(state.startedAt) + spec.maxHours * 3_600_000;
  /** Whether work in progress should be abandoned: the user cancelled, or the total time limit passed. */
  const isCancelled = () => cancelRequested() || outOfTime();
  const checkpoints = new Map<string, Checkpoint>();
  const directories = new Map<string, Promise<DirInfo>>();
  let uploadBase = '.';

  const finish = (status: JobState['status'], why?: string) => {
    state.status = status;
    state.phase = 'finished';
    state.message = why;
    state.lastError = undefined;
    state.finishedAt = new Date().toISOString();
  };

  const fail = (entry: Entry | { label: string; attempts: number }, error: unknown) => {
    state.filesFailed++;
    if (state.failures.length < jobSettings.maxFailuresListed) {
      state.failures.push({ path: entry.label, error: message(error), attempts: entry.attempts });
    } else {
      state.failuresOmitted++;
    }
  };

  /** Waits, waking early if the job is cancelled or reaches one of its limits. */
  const pause = async (ms: number) => {
    const until = Math.min(Date.now() + ms, idleDeadline());
    while (Date.now() < until && !isCancelled()) await new Promise((resolve) => setTimeout(resolve, Math.min(250, ms)));
  };

  const count = (entry: Entry, bytes: number) => {
    entry.counted += bytes;
    state.bytesDone += bytes;
    if (bytes > 0) progressed();
  };

  // ---- scanning the source ----

  const scanLocal = async (): Promise<Entry[]> => {
    const entries: Entry[] = [];
    const root = await stat(spec.localPath);
    if (!root.isDirectory()) {
      uploadBase = parentOf(spec.remotePath);
      entries.push({ kind: 'file', src: spec.localPath, dst: spec.remotePath, label: basename(spec.localPath), size: root.size, counted: 0, attempts: 0 });
      return entries;
    }
    uploadBase = spec.remotePath;
    const walk = async (local: string, remote: string, label: string) => {
      entries.push({ kind: 'directory', src: local, dst: remote, label: label || '.', size: 0, counted: 0, attempts: 0 });
      let listed;
      try {
        listed = await readdir(local, { withFileTypes: true });
      } catch (error) {
        fail({ label: label || '.', attempts: 1 }, error);
        return;
      }
      for (const item of listed) {
        const from = join(local, item.name);
        const to = joinRemote(remote, item.name);
        const name = label ? `${label}/${item.name}` : item.name;
        if (item.isDirectory()) {
          await walk(from, to, name);
        } else if (item.isFile() && !isTemporary(item.name)) {
          try {
            entries.push({ kind: 'file', src: from, dst: to, label: name, size: (await stat(from)).size, counted: 0, attempts: 0 });
          } catch (error) {
            fail({ label: name, attempts: 1 }, error);
          }
        } else {
          state.otherSkipped++;
        }
      }
    };
    await walk(spec.localPath, spec.remotePath, '');
    return entries;
  };

  const scanRemote = async (link: Link): Promise<Entry[]> => {
    const entries: Entry[] = [];
    const root = await call<RemoteStats>((done) => link.session.stat(spec.remotePath, done));
    if (!isDirectory(root.mode)) {
      entries.push({ kind: 'file', src: spec.remotePath, dst: spec.localPath, label: basename(spec.localPath), size: root.size, counted: 0, attempts: 0 });
      return entries;
    }
    const listGate = gate(8);
    const walk = async (remote: string, local: string, label: string): Promise<void> => {
      entries.push({ kind: 'directory', src: remote, dst: local, label: label || '.', size: 0, counted: 0, attempts: 0 });
      let listed;
      try {
        listed = await listGate(() =>
          call<{ filename: string; attrs: RemoteStats }[]>((done) => link.session.readdir(remote, done)),
        );
      } catch (error) {
        // A dead connection means the whole scan is redone; anything else is this directory's problem.
        if (!(await alive(link))) throw error;
        fail({ label: label || '.', attempts: 1 }, error);
        return;
      }
      const below: Promise<void>[] = [];
      for (const item of listed) {
        const from = joinRemote(remote, item.filename);
        const to = join(local, item.filename);
        const name = label ? `${label}/${item.filename}` : item.filename;
        if (isDirectory(item.attrs.mode)) below.push(walk(from, to, name));
        else if (isFile(item.attrs.mode) && !isTemporary(item.filename)) {
          entries.push({ kind: 'file', src: from, dst: to, label: name, size: item.attrs.size, counted: 0, attempts: 0 });
        } else state.otherSkipped++;
      }
      const failed = (await Promise.allSettled(below)).find((result) => result.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
    };
    await walk(spec.remotePath, spec.localPath, '');
    return entries;
  };

  // ---- destination directories on the host (uploads) ----

  /** Makes sure a remote directory exists and returns what is already in it. Remembered for the whole job. */
  const remoteDirectory = (link: Link, dir: string): Promise<DirInfo> => {
    let known = directories.get(dir);
    if (!known) {
      known = loadRemoteDirectory(link, dir);
      directories.set(dir, known);
      known.catch(() => directories.delete(dir));
    }
    return known;
  };

  const loadRemoteDirectory = async (link: Link, dir: string): Promise<DirInfo> => {
    const { session } = link;
    if (dir !== uploadBase) {
      // Inside a directory this job created, nothing can exist yet.
      if ((await remoteDirectory(link, parentOf(dir))) === 'new') {
        await call((done) => session.mkdir(dir, done));
        return 'new';
      }
    }
    if (dir !== '.' && dir !== '/' && (await ensureRemoteDirectory(session, dir))) return 'new';
    const listed = await call<{ filename: string; attrs: RemoteStats }[]>((done) => session.readdir(dir, done));
    return {
      exact: new Map(listed.map((item) => [item.filename, item.attrs])),
      anyCase: new Set(listed.map((item) => item.filename.toLowerCase())),
    };
  };

  // ---- copying one file ----

  /** Decides what an existing destination file means. Returns true when the file should be left as it is. */
  const settled = (entry: Entry, existing: { size: number; directory: boolean } | undefined, sourceSize: number) => {
    if (!existing) return false;
    if (existing.directory) throw new Final('the destination is a directory');
    if (spec.overwrite) return false;
    if (existing.size === sourceSize) return true;
    throw new Final(
      `already at the destination with a different size (${existing.size} bytes there, ${sourceSize} in the source); left as it is`,
    );
  };

  const resumePoint = (entry: Entry, size: number, modified: number, partSize: number | undefined): number => {
    const saved = checkpoints.get(entry.dst);
    const offset =
      saved && saved.size === size && saved.modified === modified && partSize !== undefined && partSize >= saved.offset
        ? saved.offset
        : 0;
    checkpoints.set(entry.dst, { size, modified, offset });
    // Bytes counted by an earlier attempt beyond the point we continue from will be sent again.
    count(entry, offset - entry.counted);
    return offset;
  };

  /** Reads `length` bytes of a remote file at `start`, however the host splits them up. */
  const readRemote = async (link: Link, handle: Buffer, start: number, length: number): Promise<Buffer> => {
    const { session } = link;
    const buffer = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const read = await link.chunkGate(() =>
        call<number>((done) =>
          session.read(handle, buffer, got, length - got, start + got, (error, bytesRead) => done(error, bytesRead)),
        ),
      );
      if (!read) throw new Error('the file on the host is shorter than expected; it may have changed during the copy');
      got += read;
    }
    return buffer;
  };

  /** Reads a remote file in order, with many requests in flight, handing each chunk to `use`. */
  const streamRemote = async (
    link: Link,
    handle: Buffer,
    from: number,
    size: number,
    use: (chunk: Buffer, position: number) => Promise<void> | void,
  ) => {
    const queue: { position: number; chunk: Promise<Buffer> }[] = [];
    const drain = async () => {
      const next = queue.shift()!;
      await use(await next.chunk, next.position);
    };
    for (let position = from; position < size; position += jobSettings.chunkBytes) {
      if (isCancelled()) throw new Cancelled();
      if (link.broken) throw new ConnectionLost();
      const chunk = readRemote(link, handle, position, Math.min(jobSettings.chunkBytes, size - position));
      chunk.catch(() => {}); // reported when its turn comes; must not count as unhandled before then
      queue.push({ position, chunk });
      if (queue.length >= 64) await drain();
    }
    while (queue.length > 0) await drain();
  };

  const hashRemote = async (link: Link, handle: Buffer, size: number): Promise<string> => {
    const hash = createHash('sha256');
    await streamRemote(link, handle, 0, size, (chunk) => void hash.update(chunk));
    return hash.digest('hex');
  };

  const closeRemote = (link: Link, handle: Buffer) =>
    link.broken ? Promise.resolve() : call((done) => link.session.close(handle, done), jobSettings.probeMs).catch(() => {});

  const uploadFile = async (link: Link, entry: Entry): Promise<'copied' | 'skipped'> => {
    const { session } = link;
    const source = await stat(entry.src);
    const dir = parentOf(entry.dst);
    const info = await remoteDirectory(link, dir);
    if (info !== 'new') {
      const short = entry.dst.slice(entry.dst.lastIndexOf('/') + 1);
      // The same name in another case: only the host knows whether those are one file.
      const existing =
        info.exact.get(short) ?? (info.anyCase.has(short.toLowerCase()) ? await remoteStat(session, entry.dst) : undefined);
      if (settled(entry, existing && { size: existing.size, directory: isDirectory(existing.mode) }, source.size)) {
        return 'skipped';
      }
    }

    const part = entry.dst + PART_SUFFIX;
    const saved = checkpoints.get(entry.dst);
    const partSize = saved && saved.offset > 0 ? (await remoteStat(session, part))?.size : undefined;
    const offset = resumePoint(entry, source.size, source.mtimeMs, partSize);
    const checkpoint = checkpoints.get(entry.dst)!;

    // Opened for reading too, so the copy can be read back and checked through the same handle.
    const handle = await call<Buffer>((done) => session.open(part, offset > 0 ? 'r+' : 'w+', done));
    const file = await open(entry.src, 'r');
    try {
      // Chunks are sent in order with many in flight. `acknowledged` only ever
      // covers a gap-free prefix, so it is always a safe place to continue from.
      const finished = new Map<number, number>();
      const inFlight = new Set<Promise<void>>();
      let acknowledged = offset;
      let failure: unknown;
      for (let position = offset; position < source.size && failure === undefined; ) {
        if (isCancelled()) throw new Cancelled();
        if (link.broken) throw new ConnectionLost();
        const start = position;
        const length = Math.min(jobSettings.chunkBytes, source.size - start);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await file.read(buffer, 0, length, start);
        if (bytesRead !== length) throw new Error('the file changed while it was being copied');
        position += length;
        const sent: Promise<void> = link.chunkGate(() => call((done) => session.write(handle, buffer, 0, length, start, done)))
          .then(
            () => {
              finished.set(start, start + length);
              for (let end = finished.get(acknowledged); end !== undefined; end = finished.get(acknowledged)) {
                finished.delete(acknowledged);
                count(entry, end - acknowledged);
                acknowledged = end;
              }
              checkpoint.offset = acknowledged;
            },
            (error: unknown) => {
              failure ??= error;
            },
          )
          .finally(() => inFlight.delete(sent));
        inFlight.add(sent);
        if (inFlight.size >= 64) await Promise.race(inFlight);
      }
      await Promise.all(inFlight);
      if (failure !== undefined) throw failure;

      const written = await call<RemoteStats>((done) => session.fstat(handle, done));
      if (written.size !== source.size) {
        checkpoints.delete(entry.dst);
        throw new Error(`the host has ${written.size} of ${source.size} bytes`);
      }
      if (spec.verify && (await hashLocal(entry.src)) !== (await hashRemote(link, handle, source.size))) {
        checkpoints.delete(entry.dst);
        throw new Error('checksum mismatch after copying');
      }
    } finally {
      await file.close().catch(() => {});
      await closeRemote(link, handle);
    }
    await replaceRemote(session, part, entry.dst);
    checkpoints.delete(entry.dst);
    return 'copied';
  };

  const downloadFile = async (link: Link, entry: Entry): Promise<'copied' | 'skipped'> => {
    const { session } = link;
    const existing = await stat(entry.dst).catch(() => undefined);
    const handle = await call<Buffer>((done) => session.open(entry.src, 'r', done));
    const part = entry.dst + PART_SUFFIX;
    try {
      const source = await call<RemoteStats>((done) => session.fstat(handle, done));
      if (settled(entry, existing && { size: existing.size, directory: existing.isDirectory() }, source.size)) {
        return 'skipped';
      }
      await mkdir(dirname(entry.dst), { recursive: true });
      const partSize = (await stat(part).catch(() => undefined))?.size;
      const offset = resumePoint(entry, source.size, source.mtime, partSize);
      const checkpoint = checkpoints.get(entry.dst)!;

      const file = await open(part, offset > 0 ? 'r+' : 'w');
      try {
        await streamRemote(link, handle, offset, source.size, async (chunk, position) => {
          await file.write(chunk, 0, chunk.length, position);
          checkpoint.offset = position + chunk.length;
          count(entry, chunk.length);
        });
      } finally {
        await file.close().catch(() => {});
      }

      const received = (await stat(part)).size;
      if (received !== source.size) {
        checkpoints.delete(entry.dst);
        throw new Error(`received ${received} of ${source.size} bytes`);
      }
      if (spec.verify && (await hashLocal(part)) !== (await hashRemote(link, handle, source.size))) {
        checkpoints.delete(entry.dst);
        throw new Error('checksum mismatch after copying');
      }
    } finally {
      await closeRemote(link, handle);
    }
    await rename(part, entry.dst);
    checkpoints.delete(entry.dst);
    return 'copied';
  };

  const removePart = async (link: Link, entry: Entry) => {
    checkpoints.delete(entry.dst);
    const part = entry.dst + PART_SUFFIX;
    if (spec.direction === 'download') await rm(part, { force: true }).catch(() => {});
    else if (!link.broken) await call((done) => link.session.unlink(part, done), jobSettings.probeMs).catch(() => {});
  };

  // ---- one pass over everything still to do, on one connection ----

  const pass = async (link: Link, todo: Entry[]): Promise<Entry[]> => {
    const again: Entry[] = [];
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const entry = todo[next++]!;
        if (link.broken || isCancelled()) {
          again.push(entry);
          continue;
        }
        try {
          if (entry.kind === 'directory') {
            if (spec.direction === 'upload') await Promise.race([remoteDirectory(link, entry.dst), link.lost]);
            else await mkdir(entry.dst, { recursive: true });
            continue;
          }
          // Raced against the connection closing: see Link.lost.
          const outcome = await Promise.race([
            spec.direction === 'upload' ? uploadFile(link, entry) : downloadFile(link, entry),
            link.lost,
          ]);
          progressed();
          if (outcome === 'copied') {
            state.filesCopied++;
            state.bytesCopied += entry.counted;
          } else {
            state.filesSkipped++;
            count(entry, entry.size - entry.counted);
          }
        } catch (error) {
          if (error instanceof Cancelled || isCancelled()) {
            await removePart(link, entry);
            again.push(entry);
          } else if (!(await alive(link))) {
            // The connection went, not the file: no attempt is used up, and the partial copy is kept to continue from.
            again.push(entry);
          } else {
            entry.attempts++;
            if (error instanceof Final || entry.attempts >= jobSettings.fileAttempts) {
              await removePart(link, entry);
              if (entry.kind === 'file') fail(entry, error);
              else fail({ label: `${entry.label}/ (directory)`, attempts: entry.attempts }, error);
            } else {
              state.retries++;
              again.push(entry);
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobSettings.parallelFiles, todo.length) }, worker));
    return again;
  };

  // ---- the job ----

  let todo: Entry[] | undefined;
  let everConnected = false;
  let delay = jobSettings.reconnectDelayMs;

  for (;;) {
    const left = todo ? `${todo.filter((entry) => entry.kind === 'file').length} file(s)` : 'the transfer';
    if (cancelRequested()) return finish('cancelled', todo ? `${left} were not copied` : undefined);
    if (outOfTime()) {
      return finish('failed', `stopped at its total time limit of ${spec.maxHours} hour(s) with ${left} not copied. Start it again to copy what is missing`);
    }
    if (Date.now() >= idleDeadline()) {
      return finish(
        'failed',
        `gave up after ${spec.maxIdleHours} hour(s) with no progress and ${left} not copied. Last problem: ${state.lastError ?? 'none recorded'}`,
      );
    }

    let link: Link;
    try {
      const client = await pool.get(spec.host);
      const session = await sftp(client);
      let lose = () => {};
      const lost = new Promise<never>((_, reject) => {
        lose = () => reject(new ConnectionLost());
      });
      lost.catch(() => {});
      const opened: Link = { session, broken: false, lost, chunkGate: gate(jobSettings.parallelChunks) };
      client.once('close', () => {
        opened.broken = true;
        lose();
      });
      link = opened;
    } catch (error) {
      // If it has never connected, the setup is wrong (unknown host, key, login) and waiting will not help.
      if (!everConnected) return finish('failed', message(error));
      state.phase = 'waiting to reconnect';
      state.lastError = message(error);
      await pause(delay);
      delay = Math.min(delay * 2, jobSettings.reconnectDelayMaxMs);
      continue;
    }
    everConnected = true;
    delay = jobSettings.reconnectDelayMs;
    state.lastError = undefined;

    try {
      if (!todo) {
        state.phase = 'scanning';
        const failuresBefore = state.failures.length;
        const failedBefore = state.filesFailed;
        const skippedBefore = state.otherSkipped;
        try {
          todo = spec.direction === 'upload' ? await scanLocal() : await Promise.race([scanRemote(link), link.lost]);
        } catch (error) {
          // A scan that is redone must not leave its findings counted twice.
          state.failures.length = failuresBefore;
          state.filesFailed = failedBefore;
          state.otherSkipped = skippedBefore;
          if (spec.direction === 'upload' || (await alive(link))) return finish('failed', `cannot read the source: ${message(error)}`);
          throw error;
        }
        const files = todo.filter((entry) => entry.kind === 'file');
        state.filesTotal = files.length + state.filesFailed;
        state.bytesTotal = files.reduce((sum, entry) => sum + entry.size, 0);
        progressed();
      }
      state.phase = 'copying';
      todo = await pass(link, todo);
    } catch (error) {
      state.lastError = message(error);
    }

    if (todo && todo.length === 0) break;
    if (isCancelled()) continue;
    if (!(await alive(link))) {
      state.reconnects++;
      state.phase = 'waiting to reconnect';
      state.lastError ??= 'the connection to the host was lost';
      pool.drop(spec.host);
      await pause(delay);
      delay = Math.min(delay * 2, jobSettings.reconnectDelayMaxMs);
    } else {
      // Only files that failed on a working connection are left; give whatever blocks them a moment.
      await pause(jobSettings.retryDelayMs);
    }
  }

  if (state.filesFailed > 0) {
    finish('completed_with_failures', `${state.filesFailed} file(s) could not be copied; everything else was`);
  } else {
    finish('completed');
  }
}
