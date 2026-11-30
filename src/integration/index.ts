// Runs inside a real VS Code extension host (see scripts/integration.js).
import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import * as vscode from 'vscode';

const FAKE_LINTER = path.join(import.meta.dirname, 'fake-linter.js');
const PARSER = {
  type: 'regex',
  pattern: '^(?<file>[^:]+):(?<line>\\d+):(?<column>\\d+): (?<severity>\\w+): (?<message>.*?) \\[(?<code>\\w+)\\]$',
};
// The extension host's executable is Electron; this makes it behave as plain Node.
const AS_NODE = { ELECTRON_RUN_AS_NODE: '1' };

export async function run(): Promise<void> {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'cli-lint');
  assert.ok(ext, 'extension not found');
  await ext.activate();

  const cfg = vscode.workspace.getConfiguration('cliLint');
  const target = vscode.ConfigurationTarget.Workspace;
  await cfg.update(
    'linters',
    {
      'fake-stdin': { command: process.execPath, args: [FAKE_LINTER], stdin: true, env: AS_NODE, parser: PARSER },
      'fake-file': { command: process.execPath, args: [FAKE_LINTER, '${file}'], env: AS_NODE, parser: PARSER },
      missing: { command: 'cli-lint-missing-binary', stdin: true, parser: PARSER },
    },
    target,
  );
  await cfg.update('lintersByLanguage', { plaintext: ['fake-stdin', 'missing'], markdown: ['fake-file'] }, target);
  await cfg.update('runOn', ['open', 'save', 'change'], target);
  await cfg.update('debounceMs', 50, target);
  await cfg.update('exclude', ['excluded/**'], target);
  await cfg.update('maxFileSize', 2000, target);
  await cfg.update('debug', true, target); // exercises the debug logging path

  let failures = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      console.log(`  ✔ ${name}`);
    } catch (err) {
      failures++;
      console.log(`  ✘ ${name}\n${(err as Error).stack}`);
    }
  };

  let untitled: vscode.TextDocument;

  await test('stdin linter publishes diagnostics for an untitled buffer', async () => {
    untitled = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'hello\n  TODO: thing\nFIXME now\n' });
    const ds = await waitForDiagnostics(untitled.uri, 'fake-stdin', 2);
    assert.deepEqual(ds.map(describe), [
      'Warning 1:2-1:6 todo TODO found',
      'Error 2:0-2:5 fixme FIXME found',
    ]);
    assert.equal(diagnostics(untitled.uri, 'missing').length, 0);
  });

  await test('stdin linter re-lints on change', async () => {
    await replaceAll(untitled, 'clean\n');
    await waitForDiagnostics(untitled.uri, 'fake-stdin', 0);
    await replaceAll(untitled, 'clean\nstill TODO\n');
    const ds = await waitForDiagnostics(untitled.uri, 'fake-stdin', 1);
    assert.deepEqual(ds.map(describe), ['Warning 1:6-1:10 todo TODO found']);
  });

  await test('file-based linter runs on open and save, but not on unsaved changes', async () => {
    const [folder] = vscode.workspace.workspaceFolders ?? [];
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, 'notes.md'));
    await waitForDiagnostics(doc.uri, 'fake-file', 1);

    await replaceAll(doc, '# Notes\nTODO write\nFIXME too\n');
    await sleep(500);
    assert.equal(diagnostics(doc.uri, 'fake-file').length, 1, 'should not have re-linted unsaved content');

    await doc.save();
    await waitForDiagnostics(doc.uri, 'fake-file', 2);
  });

  await test('clear command removes diagnostics', async () => {
    await vscode.commands.executeCommand('cliLint.clear');
    assert.equal(diagnostics(untitled.uri, 'fake-stdin').length, 0);
  });

  await test('files matching cliLint.exclude are not linted', async () => {
    const [folder] = vscode.workspace.workspaceFolders ?? [];
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, 'excluded', 'notes.md'));
    await sleep(1000);
    assert.equal(diagnostics(doc.uri, 'fake-file').length, 0);
  });

  await test('documents over cliLint.maxFileSize are not linted', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'plaintext', content: `TODO\n${'x'.repeat(3000)}\n` });
    await sleep(1000);
    assert.equal(diagnostics(doc.uri, 'fake-stdin').length, 0);
  });

  await test('check configuration finds commands and reports missing ones', async () => {
    const results = await vscode.commands.executeCommand<
      { name: string; executable?: string; problems: string[]; languages: string[] }[]
    >('cliLint.checkConfiguration');
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.deepEqual(Object.keys(byName), ['fake-file', 'fake-stdin', 'missing']);
    for (const name of ['fake-file', 'fake-stdin']) {
      assert.deepEqual(byName[name].problems, [], name);
      assert.equal(byName[name].executable, process.execPath, name);
    }
    assert.deepEqual(byName['fake-file'].languages, ['markdown']);
    assert.match(byName.missing.problems.join('\n'), /"cli-lint-missing-binary" was not found/);
  });

  if (failures > 0) throw new Error(`${failures} integration test(s) failed`);
}

function diagnostics(uri: vscode.Uri, source: string): vscode.Diagnostic[] {
  return vscode.languages
    .getDiagnostics(uri)
    .filter((d) => d.source === source)
    .sort((a, b) => a.range.start.compareTo(b.range.start));
}

async function waitForDiagnostics(uri: vscode.Uri, source: string, count: number): Promise<vscode.Diagnostic[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const ds = diagnostics(uri, source);
    if (ds.length === count) return ds;
    if (Date.now() > deadline) {
      throw new Error(`expected ${count} ${source} diagnostic(s), got ${ds.length}: ${ds.map(describe).join('; ')}`);
    }
    await sleep(50);
  }
}

function describe(d: vscode.Diagnostic): string {
  const r = d.range;
  return `${vscode.DiagnosticSeverity[d.severity]} ${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character} ${d.code} ${d.message}`;
}

async function replaceAll(doc: vscode.TextDocument, text: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
  assert.ok(await vscode.workspace.applyEdit(edit));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
