import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { Config } from './config.js';
import { exec, type ExecResult } from './ssh/exec.js';
import type { ConnectionPool } from './ssh/pool.js';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newJobState, type JobState } from './jobs/engine.js';
import { abandoned, isJobId, listStates, newJobId, readState, requestCancel, statePath, writeState } from './jobs/store.js';
import { listDir, readFile, writeFile } from './ssh/sftp.js';
import { download, upload, type TransferSummary } from './ssh/transfer.js';

export interface ServerOptions {
  version: string;
  /** Where the host registry was loaded from, shown when no hosts are configured. */
  configPath: string;
}

const DEFAULT_TIMEOUT_SEC = 60;
const MAX_TIMEOUT_SEC = 600;
const DEFAULT_OUTPUT_BYTES = 32 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 512 * 1024;

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] };
}

/** Runs a tool body and reports any failure to the model instead of failing the request. */
async function guarded(run: () => Promise<string>) {
  try {
    return text(await run());
  } catch (error) {
    return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
  }
}

function formatExec(result: ExecResult): string {
  const status = result.timedOut
    ? 'timed out (the channel was closed; the remote process may still be running)'
    : result.signal
      ? `killed by signal ${result.signal}`
      : `exit code ${result.exitCode}`;
  const lines = [`${status} after ${result.durationMs} ms`];
  for (const [label, output] of [['stdout', result.stdout], ['stderr', result.stderr]] as const) {
    if (output.totalBytes === 0) continue;
    const note = output.truncated ? ` (truncated, ${output.totalBytes} bytes total)` : '';
    lines.push(`--- ${label}${note} ---`, output.text.replace(/\n$/, ''));
  }
  return lines.join('\n');
}

const host = z.string().describe('Name of a configured host, as returned by ssh_list_hosts');

export function createServer(config: Config, pool: ConnectionPool, options: ServerOptions): McpServer {
  const server = new McpServer({ name: 'mcp-ssh', version: options.version });

  server.registerTool(
    'ssh_list_hosts',
    {
      title: 'List SSH hosts',
      description:
        'Lists the hosts this server can connect to and the shell each one runs commands in ' +
        '(posix, or cmd for Windows). Other tools take one of these names.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      guarded(async () => {
        const names = Object.keys(config.hosts);
        if (names.length === 0) {
          return `No hosts are configured. The user needs to add hosts to ${options.configPath}.`;
        }
        return names
          .map((name) => {
            const entry = config.hosts[name]!;
            const description = entry.description ? ` - ${entry.description}` : '';
            let target;
            try {
              target = pool.describe(name);
            } catch (error) {
              return `${name}: cannot be used: ${(error as Error).message}${description}`;
            }
            const via = target.addresses.length > 1 ? pool.connectedAddress(name) : undefined;
            const state = !pool.isConnected(name) ? 'not connected' : via ? `connected via ${via}` : 'connected';
            // A jump host that is itself configured is named; one that only the OpenSSH configuration names is not.
            const jump = entry.jump ? `, through ${entry.jump}` : target.jump ? ', through a jump host' : '';
            return `${name}: ${target.username}@${target.addresses.join(' or ')}:${target.port} (${state}, ${entry.shell} shell${jump})${description}`;
          })
          .join('\n');
      }),
  );

  server.registerTool(
    'ssh_exec',
    {
      title: 'Run a remote command',
      description:
        'Runs a shell command on a host and returns its exit code, stdout and stderr. ' +
        "Write the command for the host's shell as shown by ssh_list_hosts. " +
        'The command gets no stdin and no terminal, so it must be non-interactive. ' +
        'Each call starts a fresh shell: use cwd, or chain with &&, instead of relying on an earlier cd. ' +
        'Large output is truncated in the middle; narrow it with grep, head or tail.',
      inputSchema: z.object({
        host,
        command: z.string().min(1).describe('Shell command line to run'),
        cwd: z.string().optional().describe('Directory to run the command in'),
        timeoutSec: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMEOUT_SEC)
          .default(DEFAULT_TIMEOUT_SEC)
          .describe('Seconds to wait before giving up'),
        maxOutputBytes: z
          .number()
          .int()
          .min(1024)
          .max(MAX_OUTPUT_BYTES)
          .default(DEFAULT_OUTPUT_BYTES)
          .describe('Cap for stdout and for stderr, each'),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        const result = await pool.use(args.host, (client) =>
          exec(client, args.command, {
            cwd: args.cwd,
            shell: config.hosts[args.host]?.shell,
            timeoutMs: args.timeoutSec * 1000,
            maxOutputBytes: args.maxOutputBytes,
          }),
        );
        return formatExec(result);
      }),
  );

  server.registerTool(
    'ssh_reconnect',
    {
      title: 'Reconnect to a host',
      description:
        'Closes the connection to a host and opens a new one. A connection keeps the environment the host gave it ' +
        'when it was opened, so use this when a command still sees old state after a change on the host: ' +
        'for example PATH after installing software on a Windows host, or new group membership. ' +
        'Anything still running on the old connection is cut off. ' +
        'A connection that dropped by itself needs no reconnect; the next call opens one.',
      inputSchema: z.object({ host }),
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        const wasConnected = pool.isConnected(args.host);
        await pool.reconnect(args.host);
        return wasConnected
          ? `closed the connection to ${args.host} and opened a new one`
          : `connected to ${args.host} (there was no open connection to close)`;
      }),
  );

  server.registerTool(
    'ssh_read_file',
    {
      title: 'Read a remote file',
      description:
        'Reads a text file from a host over SFTP. Returns at most maxBytes starting at byte offset; ' +
        'the first line of the result says how much of the file was returned.',
      inputSchema: z.object({
        host,
        path: z.string().min(1).describe('Absolute path, or one relative to the login directory'),
        offset: z.number().int().min(0).default(0).describe('Byte offset to start reading at'),
        maxBytes: z.number().int().min(1).max(MAX_READ_BYTES).default(DEFAULT_READ_BYTES),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        const slice = await pool.use(args.host, (client) => readFile(client, args.path, args.offset, args.maxBytes));
        const end = slice.offset + slice.content.length;
        const more = end < slice.totalBytes ? `; continue with offset ${end}` : '';
        return `[bytes ${slice.offset}-${end} of ${slice.totalBytes}${more}]\n${slice.content.toString('utf8')}`;
      }),
  );

  server.registerTool(
    'ssh_write_file',
    {
      title: 'Write a remote file',
      description:
        'Creates or replaces a text file on a host over SFTP. The whole file is replaced with content. ' +
        'An existing file keeps its permission bits. The parent directory must exist.',
      inputSchema: z.object({
        host,
        path: z.string().min(1).describe('Absolute path, or one relative to the login directory'),
        content: z.string().describe('Full new contents of the file'),
      }),
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        await pool.use(args.host, (client) => writeFile(client, args.path, args.content));
        return `wrote ${Buffer.byteLength(args.content)} bytes to ${args.path}`;
      }),
  );

  server.registerTool(
    'ssh_list_dir',
    {
      title: 'List a remote directory',
      description: 'Lists the entries of a directory on a host over SFTP, with type, size and modification time.',
      inputSchema: z.object({
        host,
        path: z.string().min(1).describe('Absolute path, or one relative to the login directory'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        const entries = await pool.use(args.host, (client) => listDir(client, args.path));
        if (entries.length === 0) return '(empty directory)';
        return entries
          .map((entry) => `${entry.type.padEnd(9)} ${String(entry.size).padStart(12)}  ${entry.modified}  ${entry.name}`)
          .join('\n');
      }),
  );

  const localPath = z
    .string()
    .refine(isAbsolute, 'must be an absolute path')
    .describe('Absolute path on the machine running this server');
  const overwrite = z
    .boolean()
    .default(false)
    .describe('Replace files that already exist at the destination; otherwise they are skipped');
  const summarize = (verb: string, summary: TransferSummary) =>
    `${verb} ${summary.files} file(s), ${summary.bytes} bytes` +
    (summary.skipped ? `; skipped ${summary.skipped} (already present, or not a regular file)` : '');

  server.registerTool(
    'ssh_upload',
    {
      title: 'Upload files to a host',
      description:
        'Copies a file or a whole directory tree from the machine running this server to a host, over SFTP. ' +
        'Works for binary files and large trees; the content does not pass through the conversation. ' +
        'For a directory, remotePath becomes the copy of that directory. The parent of remotePath must exist.',
      inputSchema: z.object({
        host,
        localPath,
        remotePath: z.string().min(1).describe('Destination path on the host'),
        overwrite,
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        const summary = await pool.use(args.host, (client) =>
          upload(client, args.localPath, args.remotePath, { overwrite: args.overwrite }),
        );
        return summarize('uploaded', summary);
      }),
  );

  server.registerTool(
    'ssh_download',
    {
      title: 'Download files from a host',
      description:
        'Copies a file or a whole directory tree from a host to the machine running this server, over SFTP. ' +
        'Works for binary files and large trees; the content does not pass through the conversation. ' +
        'For a directory, localPath becomes the copy of that directory.',
      inputSchema: z.object({
        host,
        remotePath: z.string().min(1).describe('Source path on the host'),
        localPath,
        overwrite,
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        const summary = await pool.use(args.host, (client) =>
          download(client, args.remotePath, args.localPath, { overwrite: args.overwrite }),
        );
        return summarize('downloaded', summary);
      }),
  );

  const jobId = z.string().refine(isJobId, 'not a transfer id').describe('Id returned by ssh_transfer_start');

  server.registerTool(
    'ssh_transfer_start',
    {
      title: 'Start a background transfer',
      description:
        'Starts copying a file or directory tree in the background and returns at once with a transfer id. ' +
        'Use this instead of ssh_upload or ssh_download for anything large or long: it runs in its own process, ' +
        'reconnects and carries on after a dropped connection (continuing partly copied files), tries a failing ' +
        'file several times, and still copies everything else when a file cannot be copied. ' +
        'Check on it with ssh_transfer_status. Starting the same transfer again later copies only what is missing. ' +
        'Without overwrite, a destination file of the same size is skipped and one of a different size is reported, not replaced.',
      inputSchema: z.object({
        host,
        direction: z.enum(['upload', 'download']).describe('upload: this machine to the host. download: the host to this machine'),
        localPath,
        remotePath: z.string().min(1).describe('Path on the host'),
        overwrite,
        verify: z
          .boolean()
          .default(false)
          .describe('Read every copied file back and compare checksums before keeping it. Roughly doubles the time for large files'),
        maxIdleHours: z
          .number()
          .min(0.01)
          .max(168)
          .default(12)
          .describe('Give up when nothing has been copied for this many hours. Never stops a copy that is still making progress'),
        maxHours: z
          .number()
          .min(0.01)
          .max(720)
          .optional()
          .describe('Stop this many hours after the start, even in the middle of copying. Leave out for no limit on total time'),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (args) =>
      guarded(async () => {
        if (!config.hosts[args.host]) await pool.get(args.host); // rejects with the list of configured hosts
        const state = newJobState({ id: newJobId(), ...args });
        writeState(state);
        const worker = spawn(process.execPath, [fileURLToPath(new URL('./worker.js', import.meta.url)), state.spec.id], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        worker.unref();
        // Give it a moment, so a transfer that cannot even connect is reported here and not discovered later.
        let current = state;
        for (let waited = 0; waited < 5_000 && (current.phase === 'starting' || current.phase === 'scanning'); waited += 200) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          current = readState(state.spec.id) ?? current;
        }
        return `started transfer ${state.spec.id}\n${describeJob(current)}`;
      }),
  );

  server.registerTool(
    'ssh_transfer_status',
    {
      title: 'Check background transfers',
      description:
        'Reports the progress or final result of a background transfer, including every file that could not be copied and why. ' +
        'Without an id, lists recent transfers.',
      inputSchema: z.object({ id: jobId.optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guarded(async () => {
        if (args.id) {
          const state = readState(args.id);
          if (!state) throw new Error(`no transfer with id ${args.id}`);
          return describeJob(state);
        }
        const states = listStates().slice(0, 20);
        if (states.length === 0) return 'no transfers have been started';
        return states.map(summarizeJob).join('\n');
      }),
  );

  server.registerTool(
    'ssh_transfer_cancel',
    {
      title: 'Cancel a background transfer',
      description:
        'Stops a background transfer. Files already copied stay; the file in progress is discarded. ' +
        'The transfer can be started again later and will copy only what is missing.',
      inputSchema: z.object({ id: jobId }),
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      guarded(async () => {
        const state = readState(args.id);
        if (!state) throw new Error(`no transfer with id ${args.id}`);
        if (state.status !== 'running' || abandoned(state)) return `transfer ${args.id} is not running\n${describeJob(state)}`;
        requestCancel(args.id);
        return `asked transfer ${args.id} to stop; check ssh_transfer_status in a few seconds`;
      }),
  );

  return server;
}

const megabytes = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;

function jobStatus(state: JobState): string {
  if (abandoned(state)) return 'stopped unexpectedly (its process is gone; start it again to copy what is missing)';
  if (state.status === 'running') return `running, ${state.phase}`;
  return state.status.replaceAll('_', ' ');
}

function summarizeJob(state: JobState): string {
  const { spec } = state;
  const route = spec.direction === 'upload' ? `${spec.localPath} -> ${spec.host}:${spec.remotePath}` : `${spec.host}:${spec.remotePath} -> ${spec.localPath}`;
  return `${spec.id}  ${jobStatus(state)}  ${state.filesCopied + state.filesSkipped}/${state.filesTotal} files  ${route}  (started ${state.startedAt})`;
}

function describeJob(state: JobState): string {
  const { spec } = state;
  const elapsedSec = Math.max(1, (Date.parse(state.finishedAt ?? state.updatedAt) - Date.parse(state.startedAt)) / 1000);
  const lines = [
    `transfer ${spec.id}: ${jobStatus(state)}`,
    spec.direction === 'upload'
      ? `upload ${spec.localPath} -> ${spec.host}:${spec.remotePath}`
      : `download ${spec.host}:${spec.remotePath} -> ${spec.localPath}`,
    `files: ${state.filesCopied} copied, ${state.filesSkipped} already there, ${state.filesFailed} failed, of ${state.filesTotal}`,
    `data: ${megabytes(state.bytesDone)} of ${megabytes(state.bytesTotal)} accounted for, ${megabytes(state.bytesCopied)} copied` +
      ` (${megabytes(state.bytesCopied / elapsedSec)}/s average over ${Math.round(elapsedSec)} s)`,
  ];
  if (state.otherSkipped) lines.push(`not copied by design: ${state.otherSkipped} link(s), special file(s) or leftover temporary file(s)`);
  if (state.reconnects) lines.push(`reconnected ${state.reconnects} time(s)`);
  if (state.retries) lines.push(`retried a failing file ${state.retries} time(s)`);
  if (state.lastError) lines.push(`current problem: ${state.lastError}`);
  if (state.status === 'running' && !abandoned(state)) {
    const idleEnd = new Date(Date.parse(state.lastProgressAt) + spec.maxIdleHours * 3_600_000).toISOString();
    const hardEnd =
      spec.maxHours === undefined ? '' : `; stops in any case at ${new Date(Date.parse(state.startedAt) + spec.maxHours * 3_600_000).toISOString()}`;
    lines.push(`last progress ${state.lastProgressAt}; gives up if nothing more is copied by ${idleEnd}${hardEnd}`);
  }
  if (state.message) lines.push(state.message);
  if (state.failures.length > 0) {
    lines.push('could not be copied:');
    for (const failure of state.failures.slice(0, 50)) {
      lines.push(`  ${failure.path}: ${failure.error} (${failure.attempts} attempt(s))`);
    }
    const more = state.failures.length - 50 + state.failuresOmitted;
    if (more > 0) lines.push(`  ... and ${more} more`);
  }
  lines.push(`full report: ${statePath(spec.id)}`);
  return lines.join('\n');
}
