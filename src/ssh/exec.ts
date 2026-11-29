import type { Client } from 'ssh2';
import { BoundedOutput, type CapturedOutput } from '../output.js';

export interface ExecOptions {
  cwd?: string;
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

export function exec(client: Client, command: string, options: ExecOptions): Promise<ExecResult> {
  const fullCommand = options.cwd ? `cd -- ${shellQuote(options.cwd)} && ${command}` : command;
  const started = Date.now();

  return new Promise((resolve, reject) => {
    client.exec(fullCommand, (error, stream) => {
      if (error) return reject(error);

      const stdout = new BoundedOutput(options.maxOutputBytes);
      const stderr = new BoundedOutput(options.maxOutputBytes);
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

      const timer = setTimeout(() => {
        timedOut = true;
        stream.close();
        graceTimer = setTimeout(finish, CLOSE_GRACE_MS);
      }, options.timeoutMs);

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
