// Process execution: no `vscode` import so it can be tested with node:test.
import { spawn } from 'node:child_process';

export interface RunOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Text written to the process's stdin. If undefined, stdin is closed immediately. */
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Set when the process was killed, e.g. by the timeout. */
  killedBy: NodeJS.Signals | null;
}

export class CommandNotFoundError extends Error {
  constructor(readonly command: string) {
    super(`Command not found: ${command}`);
  }
}

export function run(options: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      signal: options.signal,
      timeout: options.timeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'ENOENT' ? new CommandNotFoundError(options.command) : err);
    });
    child.on('close', (exitCode, killedBy) => {
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode,
        killedBy,
      });
    });

    // Linters that exit without reading stdin cause EPIPE; that's not our error to report.
    child.stdin.on('error', () => {});
    // Only write once the process exists; writing to the pipe of a failed spawn raises SIGPIPE,
    // which the VS Code extension host logs as an error.
    child.once('spawn', () => child.stdin.end(options.input ?? ''));
  });
}
