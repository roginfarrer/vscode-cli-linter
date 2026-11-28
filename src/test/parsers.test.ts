import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { BUILTIN_LINTERS } from '../linters.js';
import { parse } from '../parsers.js';

describe('regex parser', () => {
  it('parses gcc-style output and converts to 0-based positions', () => {
    const out = 'src/a.c:10:5: error: expected ;\nsrc/a.c:12:1: warning: unused variable\nnoise line\n';
    const diags = parse(out, {
      type: 'regex',
      pattern: '^(?<file>[^:]+):(?<line>\\d+):(?<column>\\d+): (?<severity>\\w+): (?<message>.*)$',
    });
    assert.deepEqual(diags, [
      { line: 9, column: 4, endLine: undefined, endColumn: undefined, severity: 'error', message: 'expected ;', code: undefined, file: 'src/a.c' },
      { line: 11, column: 0, endLine: undefined, endColumn: undefined, severity: 'warning', message: 'unused variable', code: undefined, file: 'src/a.c' },
    ]);
  });

  it('honours severityMap, defaultSeverity and zero-based positions', () => {
    const out = 'E 0 0 bad\nW 3 2 meh\nX 1 1 unknown\n';
    const diags = parse(out, {
      type: 'regex',
      pattern: '^(?<severity>\\w) (?<line>\\d+) (?<column>\\d+) (?<message>.*)$',
      severityMap: { E: 'error', W: 'warning' },
      defaultSeverity: 'info',
      lineBase: 0,
      columnBase: 0,
    });
    assert.deepEqual(
      diags.map((d) => [d.severity, d.line, d.column]),
      [['error', 0, 0], ['warning', 3, 2], ['info', 1, 1]],
    );
  });

  it('adds the g flag when flags omit it', () => {
    const diags = parse('1: a\n2: b\n', { type: 'regex', pattern: '^(?<line>\\d+): (?<message>.*)$', flags: 'm' });
    assert.equal(diags.length, 2);
  });

  it('parses yamllint parsable output with the built-in pattern', () => {
    const out = [
      'stdin:1:1: [warning] missing document start "---" (document-start)',
      'stdin:3:81: [error] line too long (92 > 80 characters) (line-length)',
      'stdin:5:1: [error] syntax error: could not find expected \':\'',
    ].join('\n');
    const diags = parse(out, BUILTIN_LINTERS.yamllint.parser);
    assert.deepEqual(
      diags.map((d) => [d.line, d.column, d.severity, d.code, d.message]),
      [
        [0, 0, 'warning', 'document-start', 'missing document start "---"'],
        [2, 80, 'error', 'line-length', 'line too long (92 > 80 characters)'],
        [4, 0, 'error', undefined, "syntax error: could not find expected ':'"],
      ],
    );
  });
});

describe('json parser', () => {
  it('parses shellcheck json1 with the built-in definition', () => {
    const out = JSON.stringify({
      comments: [
        { file: '-', line: 3, endLine: 3, column: 6, endColumn: 10, level: 'info', code: 2086, message: 'Double quote to prevent globbing.', fix: null },
        { file: '-', line: 5, endLine: 5, column: 1, endColumn: 4, level: 'style', code: 2006, message: 'Use $(...) notation.', fix: null },
        { file: '-', line: 7, endLine: 7, column: 1, endColumn: 2, level: 'error', code: 1072, message: 'Unexpected.', fix: null },
      ],
    });
    const diags = parse(out, BUILTIN_LINTERS.shellcheck.parser);
    assert.deepEqual(diags[0], {
      line: 2, column: 5, endLine: 2, endColumn: 9, severity: 'info', message: 'Double quote to prevent globbing.', code: '2086', file: '-',
    });
    assert.deepEqual(diags.map((d) => d.severity), ['info', 'hint', 'error']);
  });

  it('parses ruff json with nested location fields', () => {
    const out = JSON.stringify([
      {
        cell: null,
        code: 'F401',
        end_location: { column: 10, row: 1 },
        filename: '/proj/a.py',
        fix: null,
        location: { column: 8, row: 1 },
        message: '`os` imported but unused',
        noqa_row: 1,
        url: 'https://docs.astral.sh/ruff/rules/unused-import',
      },
      {
        code: null,
        end_location: { column: 1, row: 3 },
        filename: '/proj/a.py',
        location: { column: 5, row: 2 },
        message: 'SyntaxError: Expected an expression',
      },
    ]);
    const diags = parse(out, BUILTIN_LINTERS.ruff.parser);
    assert.deepEqual(diags, [
      { line: 0, column: 7, endLine: 0, endColumn: 9, severity: 'warning', message: '`os` imported but unused', code: 'F401', file: '/proj/a.py' },
      { line: 1, column: 4, endLine: 2, endColumn: 0, severity: 'warning', message: 'SyntaxError: Expected an expression', code: undefined, file: '/proj/a.py' },
    ]);
  });

  it('parses hadolint json with the built-in definition', () => {
    const out = JSON.stringify([
      { code: 'DL3006', column: 1, file: '-', level: 'warning', line: 1, message: 'Always tag the version of an image explicitly' },
      { code: 'SC2046', column: 1, file: '-', level: 'warning', line: 4, message: 'Quote this to prevent word splitting.' },
      { code: 'DL3020', column: 1, file: '-', level: 'error', line: 5, message: 'Use COPY instead of ADD for files and folders' },
    ]);
    const diags = parse(out, BUILTIN_LINTERS.hadolint.parser);
    assert.deepEqual(
      diags.map((d) => [d.line, d.severity, d.code, d.file]),
      [[0, 'warning', 'DL3006', undefined], [3, 'warning', 'SC2046', undefined], [4, 'error', 'DL3020', undefined]],
    );
  });

  it('flattens a wildcard root and maps numeric severities (eslint-style)', () => {
    const out = JSON.stringify([
      { filePath: '/p/a.js', messages: [{ ruleId: 'no-unused-vars', severity: 2, message: "'x' is unused.", line: 1, column: 7, endLine: 1, endColumn: 8 }] },
      { filePath: '/p/b.js', messages: [{ ruleId: 'semi', severity: 1, message: 'Missing semicolon.', line: 2, column: 10 }] },
    ]);
    const diags = parse(out, {
      type: 'json',
      root: '*.messages',
      fields: { code: 'ruleId' },
      severityMap: { '1': 'warning', '2': 'error' },
    });
    assert.deepEqual(diags.map((d) => [d.code, d.severity, d.line, d.column]), [
      ['no-unused-vars', 'error', 0, 6],
      ['semi', 'warning', 1, 9],
    ]);
  });

  it('supports JSON Lines and bracket paths', () => {
    const out = '{"pos":[4,2],"msg":"a"}\n\n{"pos":[9,1],"msg":"b"}\n';
    const diags = parse(out, {
      type: 'json',
      jsonLines: true,
      fields: { line: 'pos[0]', column: 'pos[1]', message: 'msg' },
    });
    assert.deepEqual(diags.map((d) => [d.line, d.column, d.message]), [[3, 1, 'a'], [8, 0, 'b']]);
  });

  it('returns nothing for empty output and skips items without a message', () => {
    assert.deepEqual(parse('  \n', { type: 'json' }), []);
    assert.deepEqual(parse('[{"line": 1}]', { type: 'json' }), []);
  });

  it('puts diagnostics without a line on the first line', () => {
    const [d] = parse('[{"message": "file-level problem"}]', { type: 'json' });
    assert.equal(d.line, 0);
    assert.equal(d.column, undefined);
  });

  it('throws on malformed JSON so the caller can report it', () => {
    assert.throws(() => parse('not json', { type: 'json' }), SyntaxError);
  });
});
