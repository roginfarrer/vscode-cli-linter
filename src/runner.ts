// Process execution: no `vscode` import so it can be tested with node:test.
import { ChildProcess, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import * as path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';
/** How long a process tree gets to exit after SIGTERM before it is sent SIGKILL. */
const KILL_GRACE_MS = 2000;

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
  /** The signal that ended the process, if any. */
  signal: NodeJS.Signals | null;
  /** The process tree was killed because it ran longer than `timeoutMs`. */
  timedOut: boolean;
  durationMs: number;
}

export class CommandNotFoundError extends Error {
  constructor(readonly command: string) {
    super(`Command not found: ${command}`);
  }
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Run a command and collect its output. Timeouts and aborts kill the whole process tree,
 * not just the direct child, so wrappers like `npx` or shell scripts don't leave the real
 * linter running.
 */
export function run(options: RunOptions): Promise<RunResult> {
  if (options.signal?.aborted) return Promise.reject(abortError());

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Own process group on POSIX, so the group can be signalled as a whole.
      detached: !IS_WINDOWS,
    });

    let closed = false;
    let timedOut = false;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

    const terminate = () => {
      killTree(child, 'SIGTERM');
      setTimeout(() => {
        // 'close' only fires once every process holding the output pipes has exited.
        if (!closed) killTree(child, 'SIGKILL');
      }, KILL_GRACE_MS).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);

    const onAbort = () => {
      terminate();
      reject(abortError());
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (err: NodeJS.ErrnoException) => {
      cleanup();
      reject(err.code === 'ENOENT' ? new CommandNotFoundError(options.command) : err);
    });
    child.on('close', (exitCode, signal) => {
      closed = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - started,
      });
    });

    // Linters that exit without reading stdin cause EPIPE; that's not our error to report.
    child.stdin.on('error', () => {});
    // Only write once the process exists; writing to the pipe of a failed spawn raises SIGPIPE,
    // which the VS Code extension host logs as an error.
    child.once('spawn', () => child.stdin.end(options.input ?? ''));
  });
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (IS_WINDOWS) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
        'error',
        () => {},
      );
    } else {
      process.kill(-child.pid, signal); // negative pid: the whole process group
    }
  } catch {
    // The group has already exited.
  }
}

/**
 * Resolve a command the way spawn will: paths containing a separator are relative to `cwd`,
 * bare names are searched on PATH (with PATHEXT on Windows). Returns undefined if not found.
 */
export async function findExecutable(
  command: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const hasSeparator = command.includes('/') || (IS_WINDOWS && command.includes('\\'));
  const bases = hasSeparator
    ? [path.resolve(cwd ?? process.cwd(), command)]
    : (env.PATH ?? env.Path ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((dir) => path.join(dir, command));
  const extensions =
    IS_WINDOWS && !path.extname(command) ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')] : [''];

  for (const base of bases) {
    for (const ext of extensions) {
      const candidate = base + ext;
      try {
        await access(candidate, IS_WINDOWS ? fsConstants.F_OK : fsConstants.X_OK);
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}
