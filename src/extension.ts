import * as path from 'node:path';
import * as vscode from 'vscode';
import { belongsToFile, LinterDefinition, resolveLinter, substitute, variablesFor } from './linters.js';
import { parse, RawDiagnostic, Severity } from './parsers.js';
import { CommandNotFoundError, run } from './runner.js';

type Trigger = 'open' | 'save' | 'change' | 'manual';

const SECTION = 'cliLint';
const DEFAULT_TIMEOUT_MS = 10_000;
const SEVERITIES: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('CLI Lint', { log: true });
  const manager = new LintManager(log);

  context.subscriptions.push(
    log,
    manager,
    vscode.workspace.onDidOpenTextDocument((doc) => manager.trigger(doc, 'open')),
    vscode.workspace.onDidSaveTextDocument((doc) => manager.trigger(doc, 'save')),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0) manager.trigger(e.document, 'change');
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => manager.clear(doc)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) manager.reload();
    }),
    vscode.commands.registerCommand('cliLint.lint', () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc) return;
      const names = lintersFor(doc);
      if (names.length === 0) {
        void vscode.window.showInformationMessage(
          `CLI Lint: no linters configured for language "${doc.languageId}" in cliLint.lintersByLanguage.`,
        );
        return;
      }
      manager.trigger(doc, 'manual');
    }),
    vscode.commands.registerCommand('cliLint.clear', () => manager.clearAll()),
    vscode.commands.registerCommand('cliLint.showOutput', () => log.show()),
  );

  for (const doc of vscode.workspace.textDocuments) manager.trigger(doc, 'open');
}

export function deactivate(): void {}

function config(doc: vscode.TextDocument): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION, doc.uri);
}

function lintersFor(doc: vscode.TextDocument): string[] {
  return config(doc).get<Record<string, string[]>>('lintersByLanguage', {})[doc.languageId] ?? [];
}

class LintManager implements vscode.Disposable {
  /** One collection per linter, like nvim-lint's per-linter namespaces. */
  private readonly collections = new Map<string, vscode.DiagnosticCollection>();
  /** Running processes keyed by `${uri}\0${linter}`; a new run aborts the previous one. */
  private readonly inFlight = new Map<string, AbortController>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  /** Problems already surfaced as a notification this session, to avoid nagging. */
  private readonly notified = new Set<string>();

  constructor(private readonly log: vscode.LogOutputChannel) {}

  trigger(doc: vscode.TextDocument, trigger: Trigger): void {
    if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') return;
    const cfg = config(doc);
    if (!cfg.get<boolean>('enable', true)) return;
    if (trigger !== 'manual' && !cfg.get<string[]>('runOn', ['open', 'save']).includes(trigger)) return;

    const key = doc.uri.toString();
    clearTimeout(this.debounceTimers.get(key));
    this.debounceTimers.delete(key);

    if (trigger === 'change') {
      const timer = setTimeout(() => {
        this.debounceTimers.delete(key);
        void this.lintDocument(doc, trigger);
      }, cfg.get<number>('debounceMs', 300));
      this.debounceTimers.set(key, timer);
    } else {
      void this.lintDocument(doc, trigger);
    }
  }

  clear(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    clearTimeout(this.debounceTimers.get(key));
    this.debounceTimers.delete(key);
    for (const [flightKey, controller] of this.inFlight) {
      if (flightKey.startsWith(`${key}\0`)) controller.abort();
    }
    for (const collection of this.collections.values()) collection.delete(doc.uri);
  }

  clearAll(): void {
    for (const collection of this.collections.values()) collection.clear();
  }

  /** Settings changed: forget past notifications, drop stale results, and re-lint open documents. */
  reload(): void {
    this.notified.clear();
    for (const controller of this.inFlight.values()) controller.abort();
    this.clearAll();
    for (const doc of vscode.workspace.textDocuments) this.trigger(doc, 'manual');
  }

  dispose(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    for (const controller of this.inFlight.values()) controller.abort();
    for (const collection of this.collections.values()) collection.dispose();
  }

  private async lintDocument(doc: vscode.TextDocument, trigger: Trigger): Promise<void> {
    if (doc.isClosed) return;
    const names = lintersFor(doc);
    for (const [name, collection] of this.collections) {
      if (!names.includes(name)) collection.delete(doc.uri);
    }
    const userLinters = config(doc).get<Record<string, Partial<LinterDefinition>>>('linters', {});
    await Promise.all(names.map((name) => this.runLinter(doc, name, userLinters, trigger)));
  }

  private async runLinter(
    doc: vscode.TextDocument,
    name: string,
    userLinters: Record<string, Partial<LinterDefinition>>,
    trigger: Trigger,
  ): Promise<void> {
    const def = resolveLinter(name, userLinters);
    if (typeof def === 'string') {
      this.report(`config:${name}`, def);
      return;
    }
    // File-based linters read from disk, so they can't see unsaved or untitled content.
    if (!def.stdin && (doc.isUntitled || trigger === 'change')) return;

    const file = doc.isUntitled ? undefined : doc.uri.fsPath;
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    const vars = variablesFor({ file, workspaceFolder, env: process.env });
    const sub = (s: string) => substitute(s, vars, process.env);

    const args: string[] = [];
    for (const arg of def.args ?? []) {
      const value = sub(arg);
      if (value === undefined) {
        this.log.debug(`[${name}] skipped for ${doc.uri.toString()}: "${arg}" is unavailable`);
        return;
      }
      args.push(value);
    }
    const cwd = (def.cwd && sub(def.cwd)) || workspaceFolder || (file && path.dirname(file)) || undefined;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(def.env ?? {})) env[k] = sub(v) ?? v;

    const key = `${doc.uri.toString()}\0${name}`;
    this.inFlight.get(key)?.abort();
    const controller = new AbortController();
    this.inFlight.set(key, controller);

    const timeoutMs = def.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log.debug(`[${name}] ${def.command} ${args.join(' ')}  (cwd: ${cwd ?? '-'})`);
    let result;
    try {
      result = await run({
        command: def.command,
        args,
        cwd,
        env,
        input: def.stdin ? doc.getText() : undefined,
        timeoutMs,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) return; // superseded by a newer run
      if (err instanceof CommandNotFoundError) {
        this.report(`missing:${name}`, `Linter "${name}": command "${def.command}" was not found on PATH.`);
      } else {
        this.report(`spawn:${name}`, `Linter "${name}" failed to start: ${(err as Error).message}`);
      }
      return;
    } finally {
      if (this.inFlight.get(key) === controller) this.inFlight.delete(key);
    }
    if (controller.signal.aborted || doc.isClosed) return;

    if (result.killedBy) {
      this.report(`killed:${name}`, `Linter "${name}" was killed (${result.killedBy}); timeout is ${timeoutMs} ms.`);
      return;
    }

    const stream = def.stream ?? 'stdout';
    const output =
      stream === 'stdout' ? result.stdout : stream === 'stderr' ? result.stderr : `${result.stdout}\n${result.stderr}`;

    let raw: RawDiagnostic[];
    try {
      raw = parse(output, def.parser);
    } catch (err) {
      this.report(`parse:${name}`, `Linter "${name}": could not parse output: ${(err as Error).message}`, output);
      return;
    }
    if (result.exitCode !== 0 && raw.length === 0 && !def.ignoreExitCode) {
      this.report(`exit:${name}`, `Linter "${name}" exited with code ${result.exitCode}.`, result.stderr);
    }

    const source = def.source ?? name;
    const diagnostics = raw
      .filter((d) => belongsToFile(d.file, file, cwd))
      .map((d) => toVscodeDiagnostic(d, doc, source));
    this.collection(name).set(doc.uri, diagnostics);
    this.log.debug(`[${name}] ${diagnostics.length} diagnostic(s), exit code ${result.exitCode}`);
  }

  private collection(name: string): vscode.DiagnosticCollection {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = vscode.languages.createDiagnosticCollection(`${SECTION}.${name}`);
      this.collections.set(name, collection);
    }
    return collection;
  }

  /** Always log; show a notification only the first time a given problem occurs. */
  private report(key: string, message: string, detail?: string): void {
    this.log.error(detail?.trim() ? `${message}\n${detail.trim()}` : message);
    if (this.notified.has(key)) return;
    this.notified.add(key);
    void vscode.window.showWarningMessage(`CLI Lint: ${message}`, 'Show Output').then((choice) => {
      if (choice) this.log.show();
    });
  }
}

function toVscodeDiagnostic(d: RawDiagnostic, doc: vscode.TextDocument, source: string): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(toRange(d, doc), d.message, SEVERITIES[d.severity]);
  diagnostic.source = source;
  if (d.code !== undefined) diagnostic.code = d.code;
  return diagnostic;
}

function toRange(d: RawDiagnostic, doc: vscode.TextDocument): vscode.Range {
  const line = doc.lineAt(Math.min(d.line, doc.lineCount - 1));

  // No column: underline the line's content.
  if (d.column === undefined) {
    return new vscode.Range(line.lineNumber, line.firstNonWhitespaceCharacterIndex, line.lineNumber, line.range.end.character);
  }

  const start = doc.validatePosition(new vscode.Position(line.lineNumber, d.column));
  if (d.endLine !== undefined) {
    const end =
      d.endColumn !== undefined
        ? new vscode.Position(d.endLine, d.endColumn)
        : doc.lineAt(Math.min(d.endLine, doc.lineCount - 1)).range.end;
    const range = doc.validateRange(new vscode.Range(start, end));
    if (!range.isEmpty) return range;
  }

  // Only a start position: underline the word there, or a single character.
  return (
    doc.getWordRangeAtPosition(start) ??
    doc.validateRange(new vscode.Range(start, start.translate(0, 1)))
  );
}
