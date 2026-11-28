import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { CommandNotFoundError, run } from '../runner.js';

const node = process.execPath;

describe('run', () => {
  it('pipes input to stdin and captures both streams and the exit code', async () => {
    const script = `
      let s = ''; process.stdin.on('data', d => s += d);
      process.stdin.on('end', () => { process.stdout.write(s.toUpperCase()); process.stderr.write('err'); process.exit(3); });`;
    const result = await run({ command: node, args: ['-e', script], input: 'hello', timeoutMs: 5000 });
    assert.deepEqual(result, { stdout: 'HELLO', stderr: 'err', exitCode: 3, killedBy: null });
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
    assert.equal(result.killedBy, 'SIGTERM');
  });

  it('rejects when aborted', async () => {
    const controller = new AbortController();
    const pending = run({ command: node, args: ['-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 5000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, { name: 'AbortError' });
  });
});
