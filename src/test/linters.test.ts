import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { belongsToFile, resolveLinter, substitute, variablesFor } from '../linters.js';

describe('substitute', () => {
  const vars = variablesFor({ file: '/ws/src/main.py', workspaceFolder: '/ws', env: {} });

  it('expands file and workspace variables', () => {
    assert.equal(substitute('${file}', vars, {}), '/ws/src/main.py');
    assert.equal(substitute('${fileBasename}', vars, {}), 'main.py');
    assert.equal(substitute('${fileBasenameNoExtension}${fileExtname}', vars, {}), 'main.py');
    assert.equal(substitute('${fileDirname}', vars, {}), '/ws/src');
    assert.equal(substitute('--root=${workspaceFolder}', vars, {}), '--root=/ws');
    assert.equal(substitute('${relativeFile}', vars, {}), 'src/main.py');
  });

  it('expands env variables, defaulting to empty', () => {
    assert.equal(substitute('${env:HOME}/x', vars, { HOME: '/home/u' }), '/home/u/x');
    assert.equal(substitute('${env:NOPE}', vars, {}), '');
  });

  it('returns undefined when a variable is unavailable', () => {
    const untitled = variablesFor({ workspaceFolder: '/ws', env: {} });
    assert.equal(substitute('--stdin-filename=${file}', untitled, {}), undefined);
    assert.equal(substitute('-', untitled, {}), '-');
  });
});

describe('resolveLinter', () => {
  it('returns a built-in unchanged', () => {
    const def = resolveLinter('shellcheck', {});
    assert.equal(typeof def, 'object');
    assert.equal((def as { command: string }).command, 'shellcheck');
  });

  it('shallow-merges user overrides over a built-in', () => {
    const def = resolveLinter('shellcheck', { shellcheck: { args: ['-f', 'json1', '-S', 'warning', '-'] } });
    assert.deepEqual((def as { args: string[] }).args, ['-f', 'json1', '-S', 'warning', '-']);
    assert.equal((def as { stdin: boolean }).stdin, true);
  });

  it('accepts a fully user-defined linter', () => {
    const def = resolveLinter('mine', { mine: { command: 'mine', parser: { type: 'regex', pattern: '(?<message>.*)' } } });
    assert.equal(typeof def, 'object');
  });

  it('explains invalid definitions', () => {
    assert.match(resolveLinter('nope', {}) as string, /No linter named "nope"/);
    assert.match(resolveLinter('x', { x: { parser: { type: 'json' } } }) as string, /no "command"/);
    assert.match(resolveLinter('x', { x: { command: 'x' } }) as string, /needs a "parser"/);
    assert.match(
      resolveLinter('x', { x: { command: 'x', parser: { type: 'regex' } as never } }) as string,
      /no "pattern"/,
    );
  });
});

describe('belongsToFile', () => {
  it('keeps diagnostics with no file or a stdin marker', () => {
    assert.equal(belongsToFile(undefined, '/ws/a.py', '/ws'), true);
    assert.equal(belongsToFile('-', '/ws/a.py', '/ws'), true);
    assert.equal(belongsToFile('stdin', '/ws/a.py', '/ws'), true);
  });

  it('matches absolute and cwd-relative paths', () => {
    assert.equal(belongsToFile('/ws/a.py', '/ws/a.py', '/ws'), true);
    assert.equal(belongsToFile('a.py', '/ws/a.py', '/ws'), true);
    assert.equal(belongsToFile('./src/../a.py', '/ws/a.py', '/ws'), true);
  });

  it('drops diagnostics for other files', () => {
    assert.equal(belongsToFile('/ws/b.py', '/ws/a.py', '/ws'), false);
    assert.equal(belongsToFile('b.py', '/ws/a.py', '/ws'), false);
  });
});
