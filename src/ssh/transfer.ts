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

interface RemoteStats {
  mode: number;
  size: number;
}

const tempName = (path: string) => `${path}.mcp-ssh-${randomBytes(6).toString('hex')}.tmp`;
const isDirectory = (mode: number) => (mode & 0o170000) === 0o040000;
const isFile = (mode: number) => (mode & 0o170000) === 0o100000;

/** Treats "does not exist" as an answer, but lets a stalled connection fail the transfer. */
function ignoreUnlessStalled(error: unknown): undefined {
  if (error instanceof StallError) throw error;
  return undefined;
}

function remoteStat(session: SFTPWrapper, path: string): Promise<RemoteStats | undefined> {
  return call<RemoteStats>((done) => session.stat(path, done)).catch(ignoreUnlessStalled);
}

/** The directory containing a remote path, or undefined when the path has no parent to create. */
function remoteParent(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash > 0 ? trimmed.slice(0, slash) : undefined;
}

/** Creates a remote directory and any missing parents, like `mkdir -p`. */
async function ensureRemoteDirectory(session: SFTPWrapper, path: string): Promise<void> {
  const existing = await remoteStat(session, path);
  if (existing) {
    if (!isDirectory(existing.mode)) throw new Error(`${path} exists on the host and is not a directory`);
    return;
  }
  const parent = remoteParent(path);
  if (parent) await ensureRemoteDirectory(session, parent);
  await call((done) => session.mkdir(path, done));
}

/** Moves a finished temporary file over its target, replacing the target if present. */
async function replaceRemote(session: SFTPWrapper, temp: string, path: string): Promise<void> {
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
 * a temporary name and renamed into place, so an interrupted transfer never
 * leaves a truncated file that a later run would mistake for a finished one.
 */
export async function upload(
  client: Client,
  localPath: string,
  remotePath: string,
  options: TransferOptions,
): Promise<TransferSummary> {
  const session = await sftp(client);
  const summary: TransferSummary = { files: 0, bytes: 0, skipped: 0 };

  const sendFile = async (local: string, remote: string, size: number) => {
    if (!options.overwrite && (await remoteStat(session, remote))) {
      summary.skipped++;
      return;
    }
    const temp = tempName(remote);
    try {
      await callWithProgress((step, done) => session.fastPut(local, temp, { step }, done));
      await replaceRemote(session, temp, remote);
    } catch (error) {
      if (error instanceof StallError) {
        error.message = `uploading ${local}: ${error.message}`;
        throw error;
      }
      await call((done) => session.unlink(temp, done)).catch(() => {});
      throw new Error(`uploading ${local}: ${(error as Error).message}`);
    }
    summary.files++;
    summary.bytes += size;
  };

  const sendDirectory = async (local: string, remote: string) => {
    await ensureRemoteDirectory(session, remote);

    for (const entry of await readdir(local, { withFileTypes: true })) {
      const from = join(local, entry.name);
      const to = `${remote.replace(/\/+$/, '')}/${entry.name}`;
      if (entry.isDirectory()) await sendDirectory(from, to);
      else if (entry.isFile()) await sendFile(from, to, (await stat(from)).size);
      else summary.skipped++;
    }
  };

  const source = await stat(localPath);
  if (source.isDirectory()) {
    await sendDirectory(localPath, remotePath);
  } else {
    const parent = remoteParent(remotePath);
    if (parent) await ensureRemoteDirectory(session, parent);
    await sendFile(localPath, remotePath, source.size);
  }
  return summary;
}

/** Copies a file or directory tree from the host to the local machine. */
export async function download(
  client: Client,
  remotePath: string,
  localPath: string,
  options: TransferOptions,
): Promise<TransferSummary> {
  const session = await sftp(client);
  const summary: TransferSummary = { files: 0, bytes: 0, skipped: 0 };

  const fetchFile = async (remote: string, local: string, size: number) => {
    if (!options.overwrite && (await stat(local).catch(() => undefined))) {
      summary.skipped++;
      return;
    }
    const temp = tempName(local);
    try {
      await callWithProgress((step, done) => session.fastGet(remote, temp, { step }, done));
      await rename(temp, local);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      if (error instanceof StallError) {
        error.message = `downloading ${remote}: ${error.message}`;
        throw error;
      }
      throw new Error(`downloading ${remote}: ${(error as Error).message}`);
    }
    summary.files++;
    summary.bytes += size;
  };

  const fetchDirectory = async (remote: string, local: string) => {
    await mkdir(local, { recursive: true });
    const entries = await call<{ filename: string; attrs: RemoteStats }[]>((done) => session.readdir(remote, done));
    for (const entry of entries) {
      const from = `${remote.replace(/\/+$/, '')}/${entry.filename}`;
      const to = join(local, entry.filename);
      if (isDirectory(entry.attrs.mode)) await fetchDirectory(from, to);
      else if (isFile(entry.attrs.mode)) await fetchFile(from, to, entry.attrs.size);
      else summary.skipped++;
    }
  };

  const source = await call<RemoteStats>((done) => session.stat(remotePath, done));
  if (isDirectory(source.mode)) await fetchDirectory(remotePath, localPath);
  else {
    await mkdir(dirname(localPath), { recursive: true });
    await fetchFile(remotePath, localPath, source.size);
  }
  return summary;
}
