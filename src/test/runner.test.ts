import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { CommandNotFoundError, findExecutable, run } from '../runner.js';

const node = process.execPath;
const tmp = mkdtempSync(path.join(tmpdir(), 'cli-lint-runner-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A script that starts a long-lived grandchild sharing its stdio, records the grandchild's pid, and hangs. */
function spawnsGrandchild(pidFile: string): string {
  return `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
    setInterval(() => {}, 1000);`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number): Promise<void> {
  for (let i = 0; i < 40 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isAlive(pid), false, `process ${pid} is still running`);
}

async function waitForFile(file: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      const text = readFileSync(file, 'utf8');
      if (text) return text;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`${file} was never written`);
}

describe('run', () => {
  it('pipes input to stdin and captures both streams and the exit code', async () => {
    const script = `
      let s = ''; process.stdin.on('data', d => s += d);
      process.stdin.on('end', () => { process.stdout.write(s.toUpperCase()); process.stderr.write('err'); process.exit(3); });`;
    const result = await run({ command: node, args: ['-e', script], input: 'hello', timeoutMs: 5000 });
    assert.equal(result.stdout, 'HELLO');
    assert.equal(result.stderr, 'err');
    assert.equal(result.exitCode, 3);
    assert.equal(result.signal, null);
    assert.equal(result.timedOut, false);
    assert.ok(result.durationMs >= 0);
  });

  it('passes cwd and env', async () => {
    const result = await run({
      command: node,
      args: ['-e', 'process.stdout.write(process.cwd() + "|" + process.env.CLI_LINT_TEST)'],
      cwd: '/',
      env: { CLI_LINT_TEST: 'yes' },
      timeoutMs: 5000,
    });
    assert.equal(result.stdout, '/|yes');
  });

  it('does not fail when the command ignores stdin', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024);
    const result = await run({ command: node, args: ['-e', 'process.exit(0)'], input: big, timeoutMs: 5000 });
    assert.equal(result.exitCode, 0);
  });

  it('rejects with CommandNotFoundError for a missing executable', async () => {
    await assert.rejects(
      run({ command: 'cli-lint-definitely-missing', args: [], timeoutMs: 5000 }),
      CommandNotFoundError,
    );
  });

  it('kills the process on timeout', async () => {
    const result = await run({ command: node, args: ['-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 200 });
    assert.equal(result.timedOut, true);
    assert.equal(result.signal, 'SIGTERM');
  });

  it('rejects when aborted', async () => {
    const controller = new AbortController();
    const pending = run({ command: node, args: ['-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 5000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, { name: 'AbortError' });
  });

  it('rejects immediately when the signal is already aborted', async () => {
    await assert.rejects(
      run({ command: node, args: ['-e', ''], timeoutMs: 5000, signal: AbortSignal.abort() }),
      { name: 'AbortError' },
    );
  });

  it('kills grandchildren on timeout', { timeout: 10_000 }, async () => {
    const pidFile = path.join(tmp, 'timeout.pid');
    const result = await run({ command: node, args: ['-e', spawnsGrandchild(pidFile)], timeoutMs: 500 });
    assert.equal(result.timedOut, true);
    await waitUntilDead(Number(readFileSync(pidFile, 'utf8')));
  });

  it('kills grandchildren on abort', { timeout: 10_000 }, async () => {
    const pidFile = path.join(tmp, 'abort.pid');
    const controller = new AbortController();
    const pending = run({ command: node, args: ['-e', spawnsGrandchild(pidFile)], timeoutMs: 30_000, signal: controller.signal });
    const grandchild = Number(await waitForFile(pidFile));
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await waitUntilDead(grandchild);
  });

  it('escalates to SIGKILL when SIGTERM is ignored', { timeout: 10_000 }, async () => {
    const script = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
    const result = await run({ command: node, args: ['-e', script], timeoutMs: 200 });
    assert.equal(result.timedOut, true);
    assert.equal(result.signal, 'SIGKILL');
  });
});

describe('findExecutable', () => {
  const nodeDir = path.dirname(node);
  const nodeName = path.basename(node);

  it('finds a bare command on PATH', async () => {
    assert.equal(await findExecutable(nodeName, undefined, { PATH: ['/nonexistent', nodeDir].join(path.delimiter) }), node);
  });

  it('resolves paths with a separator against cwd', async () => {
    assert.equal(await findExecutable(`./${nodeName}`, nodeDir, {}), node);
    assert.equal(await findExecutable(node, '/', {}), node);
  });

  it('returns undefined when the command is missing', async () => {
    assert.equal(await findExecutable('cli-lint-definitely-missing', undefined, { PATH: nodeDir }), undefined);
    assert.equal(await findExecutable('./missing', tmp, {}), undefined);
  });

  it('ignores directories and non-executable files', { skip: process.platform === 'win32' }, async () => {
    const file = path.join(tmp, 'not-executable');
    writeFileSync(file, '');
    chmodSync(file, 0o644);
    assert.equal(await findExecutable('not-executable', undefined, { PATH: tmp }), undefined);
    assert.equal(await findExecutable(path.basename(tmp), undefined, { PATH: path.dirname(tmp) }), undefined);
  });
});
