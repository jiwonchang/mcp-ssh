import type { Client, ClientChannel } from 'ssh2';
import type { HostConfig } from '../config.js';
import { BoundedOutput, type CapturedOutput } from '../output.js';

export interface ExecOptions {
  cwd?: string;
  /** Shell syntax used for the cwd prefix. Defaults to `posix`. */
  shell?: HostConfig['shell'];
  timeoutMs: number;
  /** Cap applied to stdout and stderr separately. */
  maxOutputBytes: number;
}

export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  stdout: CapturedOutput;
  stderr: CapturedOutput;
  timedOut: boolean;
  durationMs: number;
}

/** Quotes a string so a POSIX shell reads it as one literal word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** How long to wait for the server to acknowledge a channel close after a timeout. */
const CLOSE_GRACE_MS = 2_000;

/** Prefixes a command with a change of directory in the host shell's own syntax. */
export function withCwd(command: string, cwd: string, shell: HostConfig['shell']): string {
  if (shell === 'cmd') {
    // cmd.exe has no escape for a double quote inside a quoted path, and Windows paths cannot contain one.
    if (/["\r\n]/.test(cwd)) throw new Error('cwd for a cmd host cannot contain double quotes or line breaks');
    return `cd /d "${cwd}" && ${command}`;
  }
  return `cd -- ${shellQuote(cwd)} && ${command}`;
}

export function exec(client: Client, command: string, options: ExecOptions): Promise<ExecResult> {
  const fullCommand = options.cwd ? withCwd(command, options.cwd, options.shell ?? 'posix') : command;
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const stdout = new BoundedOutput(options.maxOutputBytes);
    const stderr = new BoundedOutput(options.maxOutputBytes);
    let channel: ClientChannel | undefined;
    let exitCode: number | null = null;
    let signal: string | null = null;
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({
        exitCode,
        signal,
        stdout: stdout.result(),
        stderr: stderr.result(),
        timedOut,
        durationMs: Date.now() - started,
      });
    };

    // Armed before the channel opens, so a host that never answers the request cannot hang the call.
    const timer = setTimeout(() => {
      timedOut = true;
      if (!channel) return finish();
      channel.close();
      graceTimer = setTimeout(finish, CLOSE_GRACE_MS);
    }, options.timeoutMs);

    client.exec(fullCommand, (error, stream) => {
      if (settled) {
        // The call already timed out; do not leave the late channel open.
        if (!error) stream.close();
        return;
      }
      if (error) {
        settled = true;
        clearTimeout(timer);
        return reject(error);
      }
      channel = stream;

      stream.on('data', (chunk: Buffer) => stdout.push(chunk));
      stream.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      stream.on('exit', (code: number | null, signalName?: string) => {
        exitCode = code;
        signal = signalName ?? null;
      });
      stream.on('close', finish);
      // No input is ever sent, so give commands that read stdin an immediate EOF.
      stream.end();
    });
  });
}
